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
//   SessionEnd        delete this session's state: closing the session is
//                     enough, nobody has to remember "/pair-programming off"
//
// Type errors, optional: `: pair-programming lsp <cmd>` (run by the agent as a
// shell no-op) starts pair-programming-lsp.mjs, a detached helper that runs a
// language server such as `ty server`. Every file any agent or the user changes
// is passed to it; each agent, subagents included, then gets the errors that
// appeared or went away since its last note. It stops with the session.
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
  appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync,
  readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 200;
const STATE = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'pair-programming');
const SESSIONS = join(STATE, 'sessions');
const LEDGER = join(STATE, 'ledger.jsonl');
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const GIT_MOVES = /\bgit\s+(?:-C\s+\S+\s+)?(checkout|switch|pull|rebase|reset|merge|commit|cherry-pick|revert|stash)\b/;
// The typed command (plugin-qualified or not), or the fallback the skill tells
// the agent to run when the prompt hook did not answer.
const COMMAND = /^\s*\/(?:[\w.-]+:)?pair-programming\b\s*(on|off)?/i;
const MARKER = /^\s*:\s*pair-programming\s+(on|off)\s*$/;
const LSP_MARKER = /^\s*:\s*pair-programming\s+lsp\s+(.+?)\s*$/;
const LSP_HELPER = join(dirname(fileURLToPath(import.meta.url)), 'pair-programming-lsp.mjs');
const LSP_MAX = 20; // error lines per note
// Which files a server is told about, by its command name. Anything else: every
// file, unless the agent passes --ext.
const LSP_EXTS = {
  ty: 'py,pyi', pyright: 'py,pyi', 'pyright-langserver': 'py,pyi', basedpyright: 'py,pyi',
  'basedpyright-langserver': 'py,pyi', pylsp: 'py,pyi', 'jedi-language-server': 'py,pyi', pyrefly: 'py,pyi',
  tsgo: 'ts,tsx,mts,cts,js,jsx,mjs,cjs', 'typescript-language-server': 'ts,tsx,mts,cts,js,jsx,mjs,cjs',
  gopls: 'go', 'rust-analyzer': 'rs', 'lua-language-server': 'lua', clangd: 'c,h,cpp,hpp,cc',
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
    git(root, ['add', '-A'], env);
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
const loadSession = (sid) => {
  try { return JSON.parse(readFileSync(sessionFile(sid), 'utf8')); } catch { return null; }
};
const saveSession = (sid, s) => writeFileSync(sessionFile(sid), JSON.stringify(s));

// Garbage collection. A session closed normally deletes its own state file
// (SessionEnd). One that crashed, or was killed, leaves it; these run on every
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
    'labelled by who made them. Gitignored files are not tracked. Your own edits are never reported back.';
}

function turnOff(sid) {
  stopLsp(sid, null);
  rmSync(sessionFile(sid), { force: true });
  return 'pair-programming is off for this session. Changes are no longer reported.';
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

const lspDir = (sid) => join(STATE, 'lsp', sid);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function stopLsp(sid, s) {
  const st = readJson(join(lspDir(sid), 'state.json'));
  if (st && st.pid && alive(st.pid)) { try { process.kill(st.pid, 'SIGTERM'); } catch { /* gone */ } }
  rmSync(lspDir(sid), { recursive: true, force: true });
  try { for (const f of readdirSync(SESSIONS)) if (f.startsWith(`${sid}.seen.`)) rmSync(join(SESSIONS, f), { force: true }); } catch { /* none */ }
  if (s) { delete s.lsp; delete s.lspSeen; }
}

/** Tell the helper these repo-relative paths changed. */
function enqueue(sid, root, paths) {
  if (!paths.length) return;
  appendFileSync(join(lspDir(sid), 'queue.jsonl'), paths.map((p) => JSON.stringify({ path: join(root, p) })).join('\n') + '\n');
}

/** `: pair-programming lsp [--ext py,pyi] <command...>`, or `lsp off`. */
function startLsp(sid, spec) {
  const s = loadSession(sid);
  if (!s) return 'pair-programming: type errors need pair programming on first: run `: pair-programming on`, then this again.';
  stopLsp(sid, s);
  if (/^off$/i.test(spec)) {
    saveSession(sid, s);
    return 'pair-programming: type errors are off; the language server is stopped.';
  }
  const words = spec.split(/\s+/);
  let exts = '';
  if (words[0] === '--ext') { exts = words[1] || ''; words.splice(0, 2); }
  if (!words.length) return 'pair-programming: no language server command given, e.g. `: pair-programming lsp ty server`.';
  exts = exts || LSP_EXTS[basename(words[0])] || '*';
  const dir = lspDir(sid);
  mkdirSync(dir, { recursive: true });
  const child = spawnSync('node', ['-e', `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, process.argv.slice(1), { cwd: ${JSON.stringify(s.root)}, detached: true, stdio: 'ignore' });
    c.unref();`, LSP_HELPER, dir, s.root, exts, '--', ...words], {
    env: { ...process.env, PP_SESSION_FILE: sessionFile(sid) }, stdio: 'ignore', timeout: 5000,
  });
  if (child.error) return `pair-programming: could not start the helper: ${child.error.message}`;
  // Wait for the server to answer initialize or fail, so the agent hears which.
  let st = null;
  for (let i = 0; i < 50; i++) {
    st = readJson(join(dir, 'state.json'));
    if (st && (st.ready || st.error)) break;
    pause(200);
  }
  if (!st || st.error) {
    const why = st ? st.error : 'the server did not answer within 10 seconds';
    stopLsp(sid, s);
    saveSession(sid, s);
    return `pair-programming: type errors NOT on: ${why}. Install the server or fix the command, then run it again.`;
  }
  s.lsp = { cmd: words.join(' '), exts };
  s.lspSeen = [];
  // Work already in progress gets checked too: files changed against HEAD.
  const dirty = tryGit(s.root, ['ls-files', '-m', '-o', '--exclude-standard']).split('\n').filter(Boolean);
  enqueue(sid, s.root, lspFilter(s, dirty).slice(0, 50));
  saveSession(sid, s);
  return `pair-programming: type errors are on, from \`${s.lsp.cmd}\` (files: ${exts === '*' ? 'all' : exts}). ` +
    'From now on, every file you, the user or a subagent changes is checked, and notes list errors that ' +
    'appeared (+) or went away (-) since the last note. Results can lag one note behind an edit.';
}

function lspFilter(s, paths) {
  if (s.lsp.exts === '*') return paths;
  const set = new Set(s.lsp.exts.split(','));
  return paths.filter((p) => set.has(extname(p).slice(1)));
}

const errKey = (e) => `${e.path}\0${e.severity}\0${e.code}\0${e.message}`;

/**
 * Errors that appeared or went away since `seen`, as note text. Errors are
 * matched by file, code and message, not line, so an edit that only shifts
 * lines does not re-report them. Returns [text, nowSeen].
 */
function lspDelta(sid, s, seen) {
  const st = readJson(join(lspDir(sid), 'state.json'));
  if (!st) return ['', seen];
  if (st.error && !(st.pid && alive(st.pid))) {
    if (seen.includes('!error')) return ['', seen];
    return [`pair-programming: the language server \`${s.lsp.cmd}\` stopped: ${st.error}. ` +
      'Type errors are no longer checked; run `: pair-programming lsp <command>` to restart it.', [...seen, '!error']];
  }
  const now = [];
  for (const [path, list] of Object.entries(st.diags || {})) {
    for (const d of list) now.push({ path: relative(s.root, path), ...d });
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
  if (!added.length && !gone.length) return ['', now]; // keep line numbers current
  const line = (sign, e) => `${sign} ${e.path}:${e.line}:${e.col} ${e.severity} ${e.message}${e.code ? ` [${e.code}]` : ''}`;
  const lines = [...added.map((e) => line('+', e)), ...gone.map((e) => line('-', e))];
  const shown = lines.slice(0, LSP_MAX);
  if (lines.length > LSP_MAX) shown.push(`… ${lines.length - LSP_MAX} more not shown`);
  const total = now.filter((e) => e.severity === 'error').length;
  const text = `pair-programming: type errors from \`${s.lsp.cmd}\`, + new, - fixed ` +
    `(${total} error${total === 1 ? '' : 's'} open in checked files):\n` + shown.join('\n');
  return [text, now];
}

// ---------- events ----------

function handle(ev) {
  const event = ev.hook_event_name;
  const sid = String(ev.session_id || '').replace(/[^\w.-]/g, '_');
  if (!sid) return '';
  const isSub = Boolean(ev.agent_id);
  const tool = ev.tool_name || '';
  const input = ev.tool_input || {};

  if (event === 'SessionEnd') {
    stopLsp(sid, null);
    rmSync(sessionFile(sid), { force: true });
    return '';
  }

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
      if (s && s.lsp && path0.startsWith(s.root + '/')) enqueue(sid, s.root, lspFilter(s, [relative(s.root, path0)]));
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

  const s = loadSession(sid);
  if (!s) return '';
  const now = snapshot(s);
  if (s.lsp && now.tree !== s.tree) { // anyone's edit, the main agent's included, gets checked
    const changed = tryGit(s.root, ['diff', '--name-only', '--no-renames', s.tree, now.tree]).split('\n').filter(Boolean);
    enqueue(sid, s.root, lspFilter(s, changed).slice(0, 200));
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
  return text;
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
