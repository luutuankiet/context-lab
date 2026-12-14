#!/usr/bin/env node
// Pair programming: once the user turns it on in a git repo, tell the main
// agent which lines changed since it last looked, and who changed them: the
// user, or one of the agent's subagents. Off by default; off costs one stat.
//
//   UserPromptSubmit  "/pair-programming on|off" turns it on or off for this
//                     session; otherwise, report changes and move the baseline
//   PreToolUse        main agent only: report changes and move the baseline
//   PostToolUse       main agent's Write/Edit/Bash: move the baseline silently,
//                     so the agent's own edits are never reported back to it.
//                     A subagent's Write/Edit: log the file's new content hash,
//                     so the change is labelled with that subagent later.
//   SessionEnd        stop the language servers; keep the state, so it is still
//                     on after `claude -c`, `--resume`, or a killed session
//   SessionStart      re-arm it: same session id, or the parent session named in
//                     the new transcript (see "resume" below)
//
// Type errors, optional: `: pair-programming lsp <cmd>` (run by the agent as a
// shell no-op) starts pair-programming-lsp.mjs, a detached helper that runs a
// language server such as `ty server`; one helper per server, several at once.
// Every file any agent or the user changes is passed to the servers that handle
// its extension; each agent, subagents included, then gets the errors that
// appeared or went away since its last note. Turning on lists the servers for
// the repo's languages, and the agent starts them. They stop with the session
// and restart when it resumes.
//
// The baseline is a git tree of the working tree (tracked and untracked files,
// .gitignore respected), written with a throwaway index: the user's real index
// is never touched. HEAD is stored with it, so a branch switch, pull or commit
// is reported as one summary line, not as a diff of every file it touched.
//
// Any failure prints nothing and exits 0: a nudge must never break a session.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 200;
const STATE = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'pair-programming');
const SESSIONS = join(STATE, 'sessions');
const LEDGER = join(STATE, 'ledger.jsonl');
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Exercise folders (the teach-ide skill) are the user's practice, the grader's
// runs and chat agents' scratch work: none of it is news for the main agent.
const SKIP_DIR = 'teaching-exercises';
const SKIP_PATHSPEC = `:(exclude,glob)**/${SKIP_DIR}/**`;
const skipped = (rel) => rel.split('/').includes(SKIP_DIR);
const GIT_MOVES =/\bgit\s+(?:-C\s+\S+\s+)?(checkout|switch|pull|rebase|reset|merge|commit|cherry-pick|revert|stash)\b/;
// The typed command (plugin-qualified or not), or the fallback the skill tells
// the agent to run when the prompt hook did not answer.
const COMMAND = /^\s*\/(?:[\w.-]+:)?pair-programming\b\s*(on|off)?/i;
const MARKER = /^\s*:\s*pair-programming\s+(on|off)\s*$/;
const LSP_MARKER = /^\s*:\s*pair-programming\s+lsp\s+(.+?)\s*$/;
const LSP_HELPER = join(dirname(fileURLToPath(import.meta.url)), 'pair-programming-lsp.mjs');
const LSP_MAX = 20; // error lines per note
// The default language server per language, offered when pair programming is
// turned on: [language, binary, start command, per-user install ('' = none:
// start only if present), file extensions or whole file names]. Every route
// installs without sudo; "release" rows download a binary into ~/.local.
const JS_EXTS = 'ts,tsx,mts,cts,js,jsx,mjs,cjs';
const SERVERS = [
  ['TypeScript/JavaScript', 'tsgo', 'tsgo --lsp --stdio', 'npm i -g @typescript/native-preview', JS_EXTS],
  ['Python', 'ty', 'ty server', 'uv tool install ty', 'py,pyi'],
  ['YAML', 'yaml-language-server', 'yaml-language-server --stdio', 'npm i -g yaml-language-server', 'yaml,yml'],
  ['JSON', 'vscode-json-language-server', 'vscode-json-language-server --stdio', 'npm i -g vscode-langservers-extracted', 'json,jsonc'],
  ['Dockerfile', 'docker-langserver', 'docker-langserver --stdio', 'npm i -g dockerfile-language-server-nodejs', 'dockerfile,Dockerfile,Containerfile'],
  ['Shell', 'bash-language-server', 'bash-language-server start', 'npm i -g bash-language-server', 'sh,bash'],
  ['Go', 'gopls', 'gopls', 'go install golang.org/x/tools/gopls@latest', 'go,go.mod,go.work'],
  ['Rust', 'rust-analyzer', 'rust-analyzer', 'rustup component add rust-analyzer', 'rs'],
  ['Svelte', 'svelteserver', 'svelteserver --stdio', 'npm i -g svelte-language-server', 'svelte'],
  ['HTML', 'vscode-html-language-server', 'vscode-html-language-server --stdio', 'npm i -g vscode-langservers-extracted', 'html,htm'],
  ['CSS', 'vscode-css-language-server', 'vscode-css-language-server --stdio', 'npm i -g vscode-langservers-extracted', 'css,scss,less'],
  ['PHP', 'intelephense', 'intelephense --stdio', 'npm i -g intelephense', 'php,phtml'],
  ['Lua', 'lua-language-server', 'lua-language-server', 'release: unpack the linux-x64 tarball from github.com/LuaLS/lua-language-server/releases into ~/.local/share/lua-language-server and put a wrapper in ~/.local/bin that execs its bin/lua-language-server', 'lua'],
  ['C/C++', 'clangd', 'clangd', 'release: unzip clangd-linux from github.com/clangd/clangd/releases into ~/.local/share and symlink its bin/clangd into ~/.local/bin', 'c,h,cc,cpp,cxx,hpp,hh,m,mm,cu'],
  ['Java', 'jdtls', 'jdtls -data <workspace>', '', 'java'],
  ['TOML', 'taplo', 'taplo lsp stdio', 'release: gunzip taplo-linux-x86_64.gz from github.com/tamasfe/taplo/releases into ~/.local/bin, or `cargo install taplo-cli --locked` (the npm package has no language server)', 'toml'],
  ['Terraform', 'terraform-ls', 'terraform-ls serve', 'release: unzip the linux_amd64 zip from releases.hashicorp.com/terraform-ls into ~/.local/bin', 'tf,tfvars'],
  ['Perl', 'perlnavigator', 'perlnavigator --stdio', 'npm i -g perlnavigator-server (needs perl)', 'pl,pm,t,psgi'],
];
// Which files a server is told about, by its key (command name). Anything
// else: every file, unless the agent passes --ext.
const LSP_EXTS = {
  pyright: 'py,pyi', 'pyright-langserver': 'py,pyi', basedpyright: 'py,pyi', 'basedpyright-langserver': 'py,pyi',
  pylsp: 'py,pyi', 'jedi-language-server': 'py,pyi', pyrefly: 'py,pyi', 'typescript-language-server': JS_EXTS, tsc: JS_EXTS,
  ...Object.fromEntries(SERVERS.map((r) => [r[1], r[4]])),
};

// ---------- git ----------

function git(cwd, args, env) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 8000, maxBuffer: 32 << 20,
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout;
}

const tryGit = (cwd, args) => { try { return git(cwd, args).trim(); } catch { return ''; } };

/** Tree id of the working tree as `git add -A` would see it. */
function snapshotTree(root, indexPath) {
  const idx = join(tmpdir(), `pair-programming-${process.pid}-${Date.now()}.idx`);
  if (existsSync(indexPath)) {
    // Copying keeps git's stat cache, so a snapshot stays fast. The copy must
    // keep the index's own mtime too: git re-hashes any file modified no
    // earlier than its index (the "racy git" check), and a fresh mtime would
    // switch that off and hide a same-size edit made in the same second.
    copyFileSync(indexPath, idx);
    const st = statSync(indexPath);
    utimesSync(idx, st.atime, st.mtime);
  }
  try {
    const env = { GIT_INDEX_FILE: idx };
    git(root, ['add', '-A', '--', '.', SKIP_PATHSPEC], env);
    return git(root, ['write-tree'], env).trim();
  } finally { rmSync(idx, { force: true }); }
}

function snapshot(s) {
  return {
    tree: snapshotTree(s.root, s.index),
    head: tryGit(s.root, ['rev-parse', '--verify', '-q', 'HEAD']),
    ref: tryGit(s.root, ['symbolic-ref', '-q', '--short', 'HEAD']) || '(detached)',
  };
}

/** The blob id git gives this content, so a log entry matches `git diff --raw`. */
function blobId(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

// ---------- session state ----------

const sessionFile = (sid) => join(SESSIONS, `${sid}.json`);
// Turning off leaves {off: true}, not nothing: a file that exists, on or off,
// is what stops a resumed session inheriting its parent's state.
const loadSession = (sid) => {
  try { const s = JSON.parse(readFileSync(sessionFile(sid), 'utf8')); return s && !s.off && s.root ? s : null; } catch { return null; }
};
const saveSession = (sid, s) => writeFileSync(sessionFile(sid), JSON.stringify(s));

// Garbage collection. State files outlive their session on purpose, so a
// resume can pick them up; the 7-day prune is what removes them. These run on every
// `on`, and the ledger trim also runs whenever the ledger passes LEDGER_MAX.
// Snapshot trees and blobs in .git are unreachable objects: git gc owns them.
const DAY = 864e5;
const LEDGER_MAX = 1 << 20;

/** True while some session has used pair programming in the last day. */
function anyoneListening() {
  try {
    const now = Date.now();
    return readdirSync(SESSIONS).some((f) => now - statSync(join(SESSIONS, f)).mtimeMs < DAY);
  } catch { return false; }
}

function prune() {
  const now = Date.now();
  try {
    for (const f of readdirSync(SESSIONS)) {
      const p = join(SESSIONS, f);
      if (now - statSync(p).mtimeMs > 7 * DAY) rmSync(p, { force: true });
    }
  } catch { /* nothing to prune */ }
  try { // throwaway indexes left by a hook killed at its timeout
    for (const f of readdirSync(tmpdir())) {
      if (!/^pair-programming-\d+-\d+\.idx$/.test(f)) continue;
      const p = join(tmpdir(), f);
      if (now - statSync(p).mtimeMs > 3600e3) rmSync(p, { force: true });
    }
  } catch { /* nothing to prune */ }
  try { // helpers of sessions that are gone exit on their own; their folders stay
    for (const f of readdirSync(join(STATE, 'lsp'))) {
      if (!existsSync(sessionFile(f))) rmSync(join(STATE, 'lsp', f), { recursive: true, force: true });
    }
  } catch { /* no helpers yet */ }
  pruneLedger(now);
}

function pruneLedger(now = Date.now()) {
  try {
    const keep = readFileSync(LEDGER, 'utf8').split('\n')
      .filter((l) => { try { return now - JSON.parse(l).ts < DAY; } catch { return false; } });
    writeFileSync(LEDGER, keep.length ? keep.join('\n') + '\n' : '');
  } catch { /* no ledger yet */ }
}

function turnOn(sid, cwd) {
  const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) return `pair-programming: not turned on. ${cwd} is not inside a git repository; cd into one and run it again.`;
  mkdirSync(SESSIONS, { recursive: true });
  stopLsp(sid, null); // turning on again starts clean
  prune();
  const index = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
  const s = { root, index, since: Date.now() };
  Object.assign(s, snapshot(s));
  saveSession(sid, s);
  return `pair-programming is on for ${root} (branch ${s.ref}, ${s.head.slice(0, 7) || 'no commits'}). ` +
    'From now on, edits the user makes and edits your subagents make reach you as diffs, ' +
    'labelled by who made them. Gitignored files are not tracked. Your own edits are never reported back. ' +
    'It stays on when this session is closed and resumed.' + serverNote(root);
}

function turnOff(sid) {
  stopLsp(sid, null);
  mkdirSync(SESSIONS, { recursive: true });
  saveSession(sid, { off: true, since: Date.now() });
  return 'pair-programming is off for this session. Changes are no longer reported.';
}

/** Is this binary on PATH, or in a per-user bin folder an install may not have added to PATH? No subprocess. */
function onPath(bin) {
  const dirs = [...(process.env.PATH || '').split(':'),
    join(homedir(), '.local', 'bin'), join(homedir(), 'go', 'bin'), join(homedir(), '.cargo', 'bin')];
  return dirs.some((d) => d && existsSync(join(d, bin)));
}

/** The repo's languages, by tracked-file count, as rows of SERVERS with a `count`. */
function detectServers(root) {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.error || r.status !== 0) return [];
  const byName = new Map();
  SERVERS.forEach((row, i) => { for (const x of row[4].split(',')) byName.set(x, i); });
  const counts = new Array(SERVERS.length).fill(0);
  for (const f of r.stdout.split('\0', 200000)) {
    const base = basename(f);
    const i = byName.get(base) ?? byName.get(extname(base).slice(1));
    if (i !== undefined) counts[i]++;
  }
  return SERVERS.map((row, i) => ({ row, count: counts[i] })).filter((x) => x.count).sort((a, b) => b.count - a.count);
}

/** The "start these language servers" part of the on note. */
function serverNote(root) {
  const found = detectServers(root);
  if (!found.length) return '';
  const lines = found.map(({ row: [lang, bin, start0, install], count }) => {
    const start = bin === 'jdtls' ? `jdtls -data ${join(homedir(), '.cache', 'jdtls', basename(root))}` : start0;
    const head = `- ${lang} (${count} file${count === 1 ? '' : 's'}): \`${bin}\``;
    const run = `\`: pair-programming lsp ${start}\``;
    if (onPath(bin)) return `${head}, found. Start ${run}`;
    if (!install) return `${head}, not found. It has no per-user install: start it only if present, else skip it.`;
    if (install.startsWith('release: ')) return `${head}, not found. Install it for this user if you can (else skip it): ${install.slice(9)}. Then start ${run}`;
    return `${head}, not found. Install \`${install}\`, then start ${run}`;
  });
  return '\n\nLanguage servers for this repo, most files first. Start each now without asking: ' +
    'if `command -v <binary>` finds nothing, install it for this user (never with sudo), then run its ' +
    'start line as its own shell command. If an install fails, skip that server and say so in one line.\n' +
    lines.join('\n');
}

// ---------- reporting ----------

function readLedger(root, since) {
  try {
    return readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.ts >= since && (e.root === root || (e.path || '').startsWith(root + '/')));
  } catch { return []; }
}

function fence(text) {
  const lines = text.trimEnd().split('\n');
  const body = lines.length > MAX_LINES
    ? lines.slice(0, MAX_LINES).join('\n') + `\n… cut at ${MAX_LINES} of ${lines.length} lines`
    : lines.join('\n');
  return '```diff\n' + body + '\n```';
}

/** Report what changed between the stored baseline and now, then move it. */
function report(s, now) {
  const out = [];
  const log = readLedger(s.root, s.since);
  const short = (x) => (x ? x.slice(0, 7) : 'none');

  if (now.head !== s.head) {
    // A commit, switch, pull or rebase: one summary, never a diff of it all.
    const gitBy = log.filter((e) => e.kind === 'git').map((e) => e.agent);
    const who = gitBy.length ? `subagent ${[...new Set(gitBy)].join(', ')}` : 'the user';
    const what = now.ref !== s.ref
      ? `switched branch ${s.ref} → ${now.ref} (${short(s.head)} → ${short(now.head)})`
      : `moved ${now.ref} ${short(s.head)} → ${short(now.head)}`;
    out.push(`HEAD changed: ${who} ${what}.`);
    const commits = s.head ? tryGit(s.root, ['log', '--oneline', '-10', `${s.head}..${now.head}`]) : '';
    if (commits) out.push('New commits:\n' + commits);
    const dirty = tryGit(s.root, ['diff', '--stat', now.head || '4b825dc642cb6eb9a060e54bf8d69288fbee4904', now.tree]);
    out.push(dirty ? 'Uncommitted changes now (vs the new HEAD):\n' + dirty
      : 'No uncommitted changes against the new HEAD.');
  } else if (now.tree !== s.tree) {
    // Who made each file's change: the ledger knows the content each subagent
    // left; a file whose content matches nothing there was changed by the user.
    const raw = git(s.root, ['diff', '--raw', '--no-renames', '--no-abbrev', '-z', s.tree, now.tree]).split('\0');
    const groups = new Map();
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const meta = raw[i].split(' ');
      const path = raw[i + 1];
      const blob = meta[3];
      const abs = join(s.root, path);
      const hits = log.filter((e) => e.kind === 'edit' && e.path === abs);
      const match = hits.filter((e) => e.blob === blob).map((e) => e.agent);
      const label = match.length ? `edited by subagent ${[...new Set(match)].join(', ')}`
        : hits.length ? `mixed: the user and subagent ${[...new Set(hits.map((e) => e.agent))].join(', ')}`
          : 'changed by the user (or a shell command)';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(path);
    }
    for (const [label, paths] of groups) {
      const d = git(s.root, ['diff', '--no-color', '--no-ext-diff', '-U1', s.tree, now.tree, '--', ...paths]);
      out.push(`### ${label}\n` + fence(d));
    }
  }
  Object.assign(s, now, { since: Date.now() });
  if (!out.length) return '';
  return `pair-programming: changes in ${s.root} since you last looked. ` +
    'These are exact diffs; no need to re-read the files for them.\n\n' + out.join('\n\n');
}

// ---------- type errors ----------
//
// s.lsp is { <key>: {cmd, exts} }, one entry per language server, each run by
// its own helper in STATE/lsp/<sid>/<key>/. The key is the server's command
// name (`ty`, `gopls`), or the script's when the command is a runner such as
// `node fake-lsp.mjs`. Older state held a single {cmd, exts}; lspServers()
// converts it on read.

const lspRoot = (sid) => join(STATE, 'lsp', sid);
const lspDir = (sid, key) => join(lspRoot(sid), key);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RUNNERS = new Set(['node', 'npx', 'bunx', 'bun', 'deno', 'uvx', 'python', 'python3']);

function lspKey(words) {
  let w = words[0];
  if (RUNNERS.has(basename(w))) w = words.slice(1).find((x) => !x.startsWith('-')) || w;
  return basename(w).replace(/\.(?:m?js|cjs|py)$/, '').replace(/[^\w.-]/g, '_') || 'server';
}

function lspServers(s) {
  if (!s.lsp) return {};
  if (typeof s.lsp.cmd === 'string') s.lsp = { [lspKey(s.lsp.cmd.split(/\s+/))]: s.lsp };
  return s.lsp;
}

/** Does this path belong to a server with these exts? Matches the extension or the whole file name. */
function matchExt(exts, path) {
  if (exts === '*') return true;
  const set = new Set(exts.split(','));
  const base = basename(path);
  return set.has(extname(base).slice(1)) || set.has(base);
}

function killHelper(dir) {
  const st = readJson(join(dir, 'state.json'));
  if (st && st.pid && alive(st.pid)) { try { process.kill(st.pid, 'SIGTERM'); } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true });
}

const seenFiles = (sid) => {
  try { return readdirSync(SESSIONS).filter((f) => f.startsWith(`${sid}.seen.`)).map((f) => join(SESSIONS, f)); } catch { return []; }
};
/** Forget what was reported from one server, so its first note after a restart starts fresh. */
const dropSeen = (list, key) => (list || []).filter((e) => (typeof e === 'object' ? e.srv !== key : e !== `!error:${key}`));

/**
 * Stop one server (key), or all of them. With `s`, its config goes too; without
 * (SessionEnd), the config stays in the state file so a resume can restart it.
 */
function stopLsp(sid, s, key) {
  if (key) {
    killHelper(lspDir(sid, key));
    for (const f of seenFiles(sid)) { const l = readJson(f); if (l) writeFileSync(f, JSON.stringify(dropSeen(l, key))); }
    if (s) {
      delete lspServers(s)[key];
      s.lspSeen = dropSeen(s.lspSeen, key);
      if (!Object.keys(s.lsp || {}).length) { delete s.lsp; delete s.lspSeen; }
    }
    return;
  }
  try {
    for (const f of readdirSync(lspRoot(sid), { withFileTypes: true })) if (f.isDirectory()) killHelper(join(lspRoot(sid), f.name));
  } catch { /* none running */ }
  killHelper(lspRoot(sid)); // a helper from before several servers: its state.json sat here
  for (const f of seenFiles(sid)) rmSync(f, { force: true });
  if (s) { delete s.lsp; delete s.lspSeen; }
}

/** Tell each server's helper which of these repo-relative paths changed. */
function enqueue(sid, s, paths, only) {
  if (!paths.length) return;
  for (const [key, srv] of Object.entries(lspServers(s))) {
    if (only && !only.includes(key)) continue;
    const dir = lspDir(sid, key);
    const mine = paths.filter((p) => matchExt(srv.exts, p)).slice(0, 200);
    if (!mine.length || !existsSync(dir)) continue;
    appendFileSync(join(dir, 'queue.jsonl'), mine.map((p) => JSON.stringify({ path: join(s.root, p) })).join('\n') + '\n');
  }
}

/** Files already changed against HEAD, so work in progress is checked too. */
const dirtyFiles = (root) => tryGit(root, ['ls-files', '-m', '-o', '--exclude-standard']).split('\n').filter(Boolean).slice(0, 50);

/**
 * Start one helper per [key, {cmd, exts}] and wait, all in parallel, up to 10 s
 * in total, for each server to answer initialize or fail. Returns [{key, ok, why}].
 */
function spawnHelpers(sid, s, entries) {
  const out = [];
  for (const [key, srv] of entries) {
    const dir = lspDir(sid, key);
    mkdirSync(dir, { recursive: true });
    const child = spawnSync('node', ['-e', `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, process.argv.slice(1), { cwd: ${JSON.stringify(s.root)}, detached: true, stdio: 'ignore' });
      c.unref();`, LSP_HELPER, dir, s.root, srv.exts, '--', ...srv.cmd.split(/\s+/)], {
      env: { ...process.env, PP_SESSION_FILE: sessionFile(sid) }, stdio: 'ignore', timeout: 5000,
    });
    out.push({ key, srv, dir, ok: false, why: child.error ? `could not start the helper: ${child.error.message}` : '' });
  }
  const deadline = Date.now() + 10000;
  for (;;) {
    let waiting = false;
    for (const r of out) {
      if (r.why || r.ok) continue;
      const st = readJson(join(r.dir, 'state.json'));
      if (st && st.ready) r.ok = true;
      else if (st && st.error) r.why = st.error;
      else waiting = true;
    }
    if (!waiting) break;
    if (Date.now() > deadline) {
      for (const r of out) if (!r.ok && !r.why) r.why = 'the server did not answer within 10 seconds';
      break;
    }
    pause(150);
  }
  for (const r of out) if (!r.ok) killHelper(r.dir);
  return out;
}

/** `: pair-programming lsp [--ext py,pyi] <command...>`, or `lsp off`. */
function startLsp(sid, spec) {
  const s = loadSession(sid);
  if (!s) return 'pair-programming: type errors need pair programming on first: run `: pair-programming on`, then this again.';
  lspServers(s);
  if (/^off$/i.test(spec)) {
    stopLsp(sid, s);
    saveSession(sid, s);
    return 'pair-programming: type errors are off; every language server is stopped.';
  }
  const words = spec.split(/\s+/);
  let exts = '';
  if (words[0] === '--ext') { exts = words[1] || ''; words.splice(0, 2); }
  if (!words.length) return 'pair-programming: no language server command given, e.g. `: pair-programming lsp ty server`.';
  const key = lspKey(words);
  exts = exts || LSP_EXTS[key] || '*';
  stopLsp(sid, s, key); // starting a server again replaces it
  const srv = { cmd: words.join(' '), exts };
  const [r] = spawnHelpers(sid, s, [[key, srv]]);
  if (!r.ok) {
    saveSession(sid, s);
    return `pair-programming: type errors NOT on: ${r.why} (from \`${srv.cmd}\`). Install the server or fix the command, then run it again.`;
  }
  s.lsp = { ...lspServers(s), [key]: srv };
  s.lspSeen = s.lspSeen || [];
  enqueue(sid, s, dirtyFiles(s.root), [key]);
  saveSession(sid, s);
  const others = Object.keys(s.lsp).length - 1;
  return `pair-programming: type errors are on, from \`${srv.cmd}\` (files: ${exts === '*' ? 'all' : exts})` +
    `${others ? `, beside ${others} other server${others === 1 ? '' : 's'}` : ''}. ` +
    'From now on, every file you, the user or a subagent changes is checked, and notes list errors that ' +
    'appeared (+) or went away (-) since the last note. Results can lag one note behind an edit.';
}

const errKey = (e) => `${e.srv}\0${e.path}\0${e.severity}\0${e.code}\0${e.message}`;

/**
 * Errors that appeared or went away since `seen`, as note text. Errors are
 * matched by server, file, code and message, not line, so an edit that only
 * shifts lines does not re-report them. Returns [text, nowSeen].
 */
function lspDelta(sid, s, seen) {
  const servers = Object.entries(lspServers(s));
  const notes = [];
  const markers = [];
  const now = [];
  for (const [key, srv] of servers) {
    const st = readJson(join(lspDir(sid, key), 'state.json'));
    if (!st) { now.push(...seen.filter((e) => typeof e === 'object' && e.srv === key)); continue; } // not running: hold its errors
    if (st.error && !(st.pid && alive(st.pid))) {
      markers.push(`!error:${key}`);
      if (!seen.includes(`!error:${key}`)) {
        notes.push(`pair-programming: the language server \`${srv.cmd}\` stopped: ${st.error}. ` +
          `Its type errors are no longer checked; run \`: pair-programming lsp ${srv.cmd}\` to restart it.`);
      }
      now.push(...seen.filter((e) => typeof e === 'object' && e.srv === key));
      continue;
    }
    for (const [path, list] of Object.entries(st.diags || {})) {
      for (const d of list) now.push({ srv: key, path: relative(s.root, path), ...d });
    }
  }
  const count = (list) => {
    const m = new Map();
    for (const e of list) { const k = errKey(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); }
    return m;
  };
  const before = count(seen.filter((e) => typeof e === 'object'));
  const after = count(now);
  const added = [];
  const gone = [];
  for (const [k, list] of after) added.push(...list.slice((before.get(k) || []).length));
  for (const [k, list] of before) gone.push(...list.slice((after.get(k) || []).length));
  const nowSeen = [...now, ...markers];
  if (added.length || gone.length) {
    const many = servers.length > 1;
    const line = (sign, e) => `${sign} ${e.path}:${e.line}:${e.col} ${e.severity} ${e.message}` +
      `${e.code ? ` [${e.code}]` : ''}${many ? ` (${e.srv})` : ''}`;
    const lines = [...added.map((e) => line('+', e)), ...gone.map((e) => line('-', e))];
    const shown = lines.slice(0, LSP_MAX);
    if (lines.length > LSP_MAX) shown.push(`… ${lines.length - LSP_MAX} more not shown`);
    const total = now.filter((e) => e.severity === 'error').length;
    const from = many ? '' : ` from \`${servers[0][1].cmd}\``;
    notes.push(`pair-programming: type errors${from}, + new, - fixed ` +
      `(${total} error${total === 1 ? '' : 's'} open in checked files):\n` + shown.join('\n'));
  }
  return [notes.join('\n\n'), nowSeen];
}

// ---------- resume ----------
//
// A session that is closed, killed, continued (`claude -c`) or resumed keeps
// pair programming on. SessionEnd stops the helpers but keeps the state file;
// SessionStart re-arms it. A continued session can get a new session id: then
// the old one is found in the first bytes of the new transcript, which carries
// it as "session_id":"<id>" in copied rows and as a path to <id>.jsonl in the
// compact summary. The baseline is never moved here, so edits made while the
// session was closed arrive as the usual diff with the next note.

const PARENT_SCAN = 256 << 10;
const SESSION_ID = /"session_?[iI]d"\s*:\s*"([0-9a-f-]{36})"|\/([0-9a-f-]{36})\.jsonl/g;

/** Session ids named in the first PARENT_SCAN bytes of a transcript, in order. */
function transcriptIds(path) {
  let text = '';
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(PARENT_SCAN);
      text = buf.toString('utf8', 0, readSync(fd, buf, 0, PARENT_SCAN, 0));
    } finally { closeSync(fd); }
  } catch { return []; }
  const ids = [];
  for (const m of text.matchAll(SESSION_ID)) {
    const id = m[1] || m[2];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * The session this one continues: named in its transcript, pair programming on,
 * and on the same repository. The repo check matters: a transcript also names
 * the session that made a worktree, and that one is not a parent.
 */
function findParent(sid, transcript, cwd) {
  if (!transcript) return '';
  let root = null;
  for (const id of transcriptIds(transcript)) {
    if (id === sid) continue;
    const s = loadSession(id);
    if (!s) continue;
    if (root === null) root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
    if (root && s.root === root) return id;
  }
  return '';
}

/** Copy the parent's state to this session id. Returns the parent id, or ''. */
function inherit(sid, ev) {
  const parent = findParent(sid, ev.transcript_path, ev.cwd || process.cwd());
  if (!parent) return '';
  const s = loadSession(parent);
  delete s.lspSeen;
  mkdirSync(SESSIONS, { recursive: true });
  saveSession(sid, s);
  if (ev.source !== 'fork') stopLsp(parent, null); // a fork's parent may still be running
  return parent;
}

/** Restart any language server whose helper is gone; return the resumed note. */
function resume(sid, s, parent) {
  const dead = Object.entries(lspServers(s)).filter(([key]) => {
    const st = readJson(join(lspDir(sid, key), 'state.json'));
    return !(st && st.pid && !st.error && alive(st.pid));
  });
  const lines = [];
  if (dead.length) {
    for (const [key] of dead) stopLsp(sid, null, key);
    s.lspSeen = dead.reduce((l, [key]) => dropSeen(l, key), s.lspSeen || []);
    for (const r of spawnHelpers(sid, s, dead)) {
      if (r.ok) {
        lines.push(`- \`${r.srv.cmd}\`: restarted, ready.`);
        enqueue(sid, s, dirtyFiles(s.root), [r.key]);
      } else {
        delete s.lsp[r.key];
        lines.push(`- \`${r.srv.cmd}\` did not restart: ${r.why}. Fix it, then run \`: pair-programming lsp ${r.srv.cmd}\`.`);
      }
    }
    if (!Object.keys(s.lsp).length) { delete s.lsp; delete s.lspSeen; }
  }
  saveSession(sid, s);
  const ref = tryGit(s.root, ['symbolic-ref', '-q', '--short', 'HEAD']) || '(detached)';
  return `pair-programming resumed for ${s.root} (branch ${ref}` +
    `${parent ? `, carried over from session ${parent.slice(0, 8)}` : ''}). ` +
    'Edits since it last reported, including any made while the session was closed, ' +
    'arrive as diffs with your next note.' +
    (lines.length ? '\nLanguage servers:\n' + lines.join('\n') : '');
}

function sessionStart(sid, ev) {
  let parent = '';
  if (!existsSync(sessionFile(sid))) { // an "off" marker counts: it blocks inheriting
    parent = inherit(sid, ev);
    if (!parent) return '';
  }
  const s = loadSession(sid);
  return s ? resume(sid, s, parent) : '';
}

// ---------- events ----------

function handle(ev) {
  const event = ev.hook_event_name;
  const sid = String(ev.session_id || '').replace(/[^\w.-]/g, '_');
  if (!sid) return '';
  const isSub = Boolean(ev.agent_id);
  const tool = ev.tool_name || '';
  const input = ev.tool_input || {};

  if (event === 'SessionEnd') { // stop the servers, keep the state: a resume picks it up
    stopLsp(sid, null);
    return '';
  }
  if (event === 'SessionStart') return sessionStart(sid, ev);

  // A subagent never gets diffs; it logs what it left, if anyone is listening,
  // and, while type errors are on, gets its own error notes.
  if (isSub) {
    if (event === 'PreToolUse') {
      const s = loadSession(sid);
      if (!s || !s.lsp) return '';
      const seenFile = join(SESSIONS, `${sid}.seen.${String(ev.agent_id).replace(/[^\w.-]/g, '_')}.json`);
      const [text, seen] = lspDelta(sid, s, readJson(seenFile) || []);
      writeFileSync(seenFile, JSON.stringify(seen));
      return text;
    }
    if (event !== 'PostToolUse' || !anyoneListening()) return '';
    const path0 = input.file_path || input.notebook_path;
    if (EDIT_TOOLS.has(tool) && path0) {
      const s = loadSession(sid);
      if (s && s.lsp && path0.startsWith(s.root + '/') && !skipped(relative(s.root, path0))) enqueue(sid, s, [relative(s.root, path0)]);
    }
    try { if (statSync(LEDGER).size > LEDGER_MAX) pruneLedger(); } catch { /* no ledger yet */ }
    const agent = ev.agent_type || ev.agent_id;
    const path = input.file_path || input.notebook_path;
    if (EDIT_TOOLS.has(tool) && path) {
      appendFileSync(LEDGER, JSON.stringify({ ts: Date.now(), kind: 'edit', agent, path, blob: blobId(readFileSync(path)) }) + '\n');
    } else if (tool === 'Bash' && GIT_MOVES.test(input.command || '')) {
      appendFileSync(LEDGER, JSON.stringify({ ts: Date.now(), kind: 'git', agent, root: ev.cwd }) + '\n');
    }
    return '';
  }

  if (event === 'UserPromptSubmit') {
    const m = COMMAND.exec(ev.prompt || '');
    if (m) return (m[1] || 'on').toLowerCase() === 'off' ? turnOff(sid) : turnOn(sid, ev.cwd || process.cwd());
  }
  if (event === 'PreToolUse' && tool === 'Bash') {
    const m = MARKER.exec(input.command || '');
    if (m) return m[1] === 'off' ? turnOff(sid) : turnOn(sid, ev.cwd || process.cwd());
    const l = LSP_MARKER.exec(input.command || '');
    if (l) return startLsp(sid, l[1]);
  }

  // SessionStart can run before a continued session's transcript is written,
  // so the first prompt looks for the parent again. Only while some session
  // used pair programming in the last day; otherwise this costs one stat.
  let resumed = '';
  if (event === 'UserPromptSubmit' && ev.transcript_path && !existsSync(sessionFile(sid)) && anyoneListening()) {
    const parent = inherit(sid, ev);
    const p = parent && loadSession(sid);
    if (p) resumed = resume(sid, p, parent);
  }

  const s = loadSession(sid);
  if (!s) return '';
  const now = snapshot(s);
  if (s.lsp && now.tree !== s.tree) { // anyone's edit, the main agent's included, gets checked
    const changed = tryGit(s.root, ['diff', '--name-only', '--no-renames', s.tree, now.tree]).split('\n').filter(Boolean);
    enqueue(sid, s, changed);
  }
  let text = '';
  if (event === 'UserPromptSubmit' || event === 'PreToolUse') {
    text = report(s, now);
    if (s.lsp) {
      const [errs, seen] = lspDelta(sid, s, s.lspSeen || []);
      s.lspSeen = seen;
      if (errs) text = text ? `${text}\n\n${errs}` : errs;
    }
  } else Object.assign(s, now, { since: Date.now() }); // PostToolUse: absorb own edit
  saveSession(sid, s);
  return resumed && text ? `${resumed}\n\n${text}` : resumed || text;
}

function main() {
  let ev = {};
  try { ev = JSON.parse(readFileSync(0, 'utf8') || '{}') || {}; } catch { return; }
  const text = handle(ev);
  if (!text) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: ev.hook_event_name, additionalContext: text },
  }));
}

try { main(); } catch (e) {
  // Never fail the session. PAIR_PROGRAMMING_DEBUG=1 shows what was swallowed.
  if (process.env.PAIR_PROGRAMMING_DEBUG) process.stderr.write(`pair-programming: ${e.stack}\n`);
}
process.exit(0);
