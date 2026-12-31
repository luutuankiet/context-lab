#!/usr/bin/env node
// Pair programming's language-server helper. The pair-programming hook starts
// one per language server, detached, when the agent runs `: pair-programming lsp <cmd>`.
// It runs <cmd> (a language server such as `ty server`) over stdio, tells it
// about every file the hook says changed, and writes the type errors the server
// reports to a state file the hook reads. The hook decides what is new.
//
//   node pair-programming-lsp.mjs <dir> <root> <exts|*> -- <cmd> [args...]
//
//   <dir>/queue.jsonl   in:  {"path": "<abs>"} per changed file, appended by the hook
//   <dir>/state.json    out: {pid, cmd, ready, error, diags: {"<abs>": [...]}}
//   <dir>/server.log    the server's stderr, for when it will not start
//
// It exits, stopping the server, on SIGTERM, when <dir> is removed, when its session is turned off or its state file is
// gone (the session ended or pair programming was turned off), or when the
// server exits.

import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const [dir, root, extArg, dashes, ...cmd] = process.argv.slice(2);
if (!dir || !root || dashes !== '--' || !cmd.length) {
  process.stderr.write('usage: pair-programming-lsp.mjs <dir> <root> <exts|*> -- <cmd> [args...]\n');
  process.exit(2);
}
const exts = extArg === '*' ? null : new Set(extArg.split(',').map((e) => e.replace(/^\./, '')));
const sessionFile = process.env.PP_SESSION_FILE || '';
const ownerFile = process.env.PP_OWNER_FILE || '';
/** True once the claude process named in the owner file is gone, e.g. its terminal was closed. */
function orphaned() {
  try {
    const pid = Number(readFileSync(ownerFile, 'utf8'));
    if (!pid) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
  } catch { return false; }
}
// Settings by section name, e.g. {"ty": {...}}, for servers that need some.
let settings = {};
try { settings = JSON.parse(process.env.PP_LSP_SETTINGS || '{}'); } catch { /* defaults */ }
const QUEUE = join(dir, 'queue.jsonl');
const STATE = join(dir, 'state.json');
const MAX_OPEN = 500;

const LANG = {
  py: 'python', pyi: 'python', ts: 'typescript', tsx: 'typescriptreact', mts: 'typescript',
  cts: 'typescript', js: 'javascript', jsx: 'javascriptreact', mjs: 'javascript', cjs: 'javascript',
  go: 'go', rs: 'rust', rb: 'ruby', java: 'java', kt: 'kotlin', c: 'c', h: 'c', cpp: 'cpp',
  hpp: 'cpp', cs: 'csharp', php: 'php', lua: 'lua', sh: 'shellscript', bash: 'shellscript',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', sql: 'sql', vue: 'vue', svelte: 'svelte',
  jsonc: 'jsonc', dockerfile: 'dockerfile', tf: 'terraform', tfvars: 'terraform-vars', html: 'html',
  htm: 'html', css: 'css', scss: 'scss', less: 'less', pl: 'perl', pm: 'perl', t: 'perl', psgi: 'perl',
  phtml: 'php', cc: 'cpp', cxx: 'cpp', hh: 'cpp', m: 'objective-c', mm: 'objective-cpp', cu: 'cuda-cpp',
};

const state = { pid: process.pid, cmd: cmd.join(' '), root, ready: false, error: '', started: Date.now(), diags: {} };
let writeTimer = null;
function writeState(now = false) {
  const flush = () => {
    writeTimer = null;
    const tmp = STATE + '.tmp';
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, STATE);
  };
  if (now) { clearTimeout(writeTimer); flush(); } else if (!writeTimer) writeTimer = setTimeout(flush, 100);
}

function fail(msg) {
  state.error = msg;
  state.ready = false;
  writeState(true);
  stop(1);
}

// ---------- the server ----------

const server = spawn(cmd[0], cmd.slice(1), {
  cwd: root, stdio: ['pipe', 'pipe', 'pipe'],
});
const logFd = openSync(join(dir, 'server.log'), 'a');
let logged = 0;
server.stderr.on('data', (b) => { // cap the log; a chatty server must not fill the disk
  if (logged > 1 << 20) return;
  logged += b.length;
  try { writeFileSync(logFd, b); } catch { /* log is best effort */ }
});
server.on('error', (e) => fail(e.code === 'ENOENT' ? `command not found: ${cmd[0]}` : `could not start ${cmd[0]}: ${e.message}`));
server.on('exit', (code, sig) => {
  if (!stopping) fail(`the server exited (${sig || `code ${code}`}); its stderr is in ${join(dir, 'server.log')}`);
});
server.stdin.on('error', () => { /* server gone; exit handler reports it */ });

let nextId = 1;
const pending = new Map();
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  server.stdin.write(body);
}
function request(method, params, timeout = 30000) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
  });
}
const notify = (method, params) => send({ method, params });

let buf = Buffer.alloc(0);
server.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const m = /content-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('ascii'));
    if (!m) { buf = buf.subarray(end + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < end + 4 + len) return;
    const body = buf.subarray(end + 4, end + 4 + len).toString('utf8');
    buf = buf.subarray(end + 4 + len);
    try { onMessage(JSON.parse(body)); } catch { /* one bad message must not stop the rest */ }
  }
});

function onMessage(msg) {
  if (msg.id != null && !msg.method) { // a response to us
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || 'error')); else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'textDocument/publishDiagnostics') {
    setDiags(msg.params.uri, msg.params.diagnostics || []);
    return;
  }
  if (msg.id != null) { // a request from the server: answer so it never waits on us
    let result = null;
    if (msg.method === 'workspace/configuration') result = (msg.params?.items || []).map((i) => settings[i.section] ?? null);
    else if (msg.method === 'workspace/workspaceFolders') result = [folder];
    else if (msg.method === 'workspace/diagnostic/refresh') { pullAll(); }
    send({ id: msg.id, result });
  }
}

function setDiags(uri, list) {
  let path;
  try { path = fileURLToPath(uri); } catch { return; }
  const keep = list
    .filter((d) => !d.severity || d.severity <= 2)
    .map((d) => ({
      line: (d.range?.start?.line ?? 0) + 1,
      col: (d.range?.start?.character ?? 0) + 1,
      severity: d.severity === 2 ? 'warning' : 'error',
      message: String(d.message || '').split('\n')[0],
      code: d.code == null ? '' : String(typeof d.code === 'object' ? d.code.value : d.code),
    }));
  if (keep.length) state.diags[path] = keep; else delete state.diags[path];
  writeState();
}

// ---------- documents ----------

const folder = { uri: pathToFileURL(root).href, name: basename(root) };
const open = new Map(); // abs path -> version
let pullCapable = false;

// By extension or by whole file name, so `Dockerfile` and `go.mod` match too.
function wanted(path) {
  return exts ? exts.has(extname(path).slice(1)) || exts.has(basename(path)) : true;
}
const languageOf = (path) => {
  const base = basename(path);
  if (/^(Dockerfile|Containerfile)$/.test(base)) return 'dockerfile';
  if (base === 'go.mod') return 'go.mod';
  return LANG[extname(base).slice(1)] || 'plaintext';
};

function touch(path) {
  if (!wanted(path)) return;
  const uri = pathToFileURL(path).href;
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { text = null; }
  if (text == null) { // deleted
    if (open.has(path)) { notify('textDocument/didClose', { textDocument: { uri } }); open.delete(path); }
    delete state.diags[path];
    writeState();
    return;
  }
  if (!open.has(path)) {
    if (open.size >= MAX_OPEN) return;
    open.set(path, 1);
    const languageId = languageOf(path);
    notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } });
  } else {
    const version = open.get(path) + 1;
    open.set(path, version);
    notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    notify('textDocument/didSave', { textDocument: { uri }, text });
  }
}

let pulling = false;
let pullAgain = false;
async function pullAll() {
  if (!pullCapable) return;
  if (pulling) { pullAgain = true; return; }
  pulling = true;
  try {
    for (const path of open.keys()) {
      const uri = pathToFileURL(path).href;
      try {
        const r = await request('textDocument/diagnostic', { textDocument: { uri } }, 15000);
        if (r && r.kind === 'full') setDiags(uri, r.items || []);
      } catch { /* the server may decline; push still works */ }
    }
  } finally {
    pulling = false;
    if (pullAgain) { pullAgain = false; pullAll(); }
  }
}

// ---------- queue ----------

let offset = 0;
function drainQueue() {
  let size;
  try { size = statSync(QUEUE).size; } catch { return; }
  if (size < offset) offset = 0; // truncated by the hook
  if (size === offset) return;
  const fd = openSync(QUEUE, 'r');
  const chunk = Buffer.alloc(size - offset);
  try { readSync(fd, chunk, 0, chunk.length, offset); } finally { closeSync(fd); }
  const text = chunk.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return;
  offset += Buffer.byteLength(text.slice(0, lastNl + 1));
  const paths = new Set();
  for (const l of text.slice(0, lastNl).split('\n')) {
    try { const p = JSON.parse(l).path; if (p) paths.add(p); } catch { /* skip */ }
  }
  for (const p of paths) touch(p);
  if (paths.size) pullAll();
}

// ---------- lifecycle ----------

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  const kill = () => { try { server.kill('SIGKILL'); } catch { /* gone */ } process.exit(code); };
  if (state.ready) {
    request('shutdown', null, 2000).catch(() => {}).finally(() => { try { notify('exit'); } catch { /* gone */ } setTimeout(kill, 300); });
  } else { try { server.kill('SIGTERM'); } catch { /* gone */ } setTimeout(kill, 300); }
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

writeState(true);

(async () => {
  try {
    const init = await request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'pair-programming' },
      rootUri: folder.uri,
      rootPath: root,
      workspaceFolders: [folder],
      ...(Object.keys(settings).length ? { initializationOptions: Object.values(settings)[0] } : {}),
      capabilities: {
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: { relatedInformation: false },
        },
        workspace: { configuration: true, workspaceFolders: true },
      },
    }, 30000);
    pullCapable = Boolean(init?.capabilities?.diagnosticProvider);
    notify('initialized', {});
    state.ready = true;
    writeState(true);
  } catch (e) {
    if (!stopping) fail(`the server did not answer initialize: ${e.message}`);
    return;
  }
  setInterval(() => {
    drainQueue();
  }, 150);
  setInterval(() => { // the session ended or this server was stopped (the hook removes <dir>)
    if (!existsSync(dir) || orphaned() || (sessionFile && !existsSync(sessionFile))) stop(0);
    else if (sessionFile && existsSync(sessionFile)) { // turned off leaves {off: true}
      try { if (JSON.parse(readFileSync(sessionFile, 'utf8')).off) stop(0); } catch { /* mid-write */ }
    }
  }, 2000);
})();
