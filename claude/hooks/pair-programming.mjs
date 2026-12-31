#!/usr/bin/env node
// Pair programming: once the user turns it on in a git repo, tell the main
// agent which lines changed since it last looked, and who changed them: the
// user, or one of the agent's subagents. Off by default; off costs one stat.
//
//   UserPromptSubmit  "/pair-programming on|off" turns it on or off for this
//                     session, "resend" repeats the last report; otherwise,
//                     while on, open with a one-line "pair-programming is on"
//                     note, then report changes and move the baseline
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
// Watch mode, an explicit opt-in for one folder that is otherwise ignored (an
// exercise under teaching-exercises/): `on --watch <folder>`, or a launcher
// that sets PAIR_PROGRAMMING_WATCH=<absolute folder> on the claude process. See
// "watch mode" below. Plain `on` picks watch mode by itself when cwd is
// gitignored, under teaching-exercises/, or not in a git repository. The
// variable is trusted unless the claude process is found and provably has no
// terminal; when it cannot be found, that is logged to debug.log and it is
// trusted anyway.
//
// Reports are numbered and survive a rewind: see "surviving a rewind" below.
//
// Any failure prints nothing and exits 0: a nudge must never break a session.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, appendFileSync, closeSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 200;
const STATE = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'pair-programming');
const SESSIONS = join(STATE, 'sessions');
const LEDGER = join(STATE, 'ledger.jsonl');
const CAN_WRITE = /^(Bash|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$/;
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
// `on --watch <folder>`: the folder is the rest of the line. `on` is optional in the typed command.
const COMMAND_WATCH = /^\s*\/(?:[\w.-]+:)?pair-programming\s+(?:on\s+)?--watch(?:[ \t=]+([^\r\n]*))?(?:[\r\n]|$)/i;
const MARKER_WATCH = /^\s*:\s*pair-programming\s+on\s+--watch(?:[ \t=]+([^\r\n]*))?\s*$/;
const LSP_MARKER = /^\s*:\s*pair-programming\s+lsp\s+(.+?)\s*$/;
// `resend`: the last change report again. Matched before COMMAND, which would read it as `on`.
const COMMAND_RESEND = /^\s*\/(?:[\w.-]+:)?pair-programming\s+resend\s*(?:[\r\n]|$)/i;
const MARKER_RESEND = /^\s*:\s*pair-programming\s+resend\s*$/;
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

function git(cwd, args, env, input) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 8000, maxBuffer: 32 << 20,
    env: env ? { ...process.env, ...env } : process.env,
    input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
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
  if (s.watch) return { tree: watchTree(s), head: '', ref: '' };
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
/** The state as saved, off markers included. */
const rawSession = (sid) => readJson(sessionFile(sid));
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
    return readdirSync(SESSIONS).some((f) => f.endsWith('.json') && now - statSync(join(SESSIONS, f)).mtimeMs < DAY);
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
  try { // snapshots of watch sessions that are gone; a new one exists briefly before its state file
    for (const f of readdirSync(WATCHES)) {
      const p = join(WATCHES, f);
      if (!existsSync(sessionFile(f)) && now - statSync(p).mtimeMs > 3600e3) rmSync(p, { recursive: true, force: true });
    }
  } catch { /* nothing watched yet */ }
  pruneLedger(now);
}

function pruneLedger(now = Date.now()) {
  try {
    const keep = readFileSync(LEDGER, 'utf8').split('\n')
      .filter((l) => { try { return now - JSON.parse(l).ts < DAY; } catch { return false; } });
    writeFileSync(LEDGER, keep.length ? keep.join('\n') + '\n' : '');
  } catch { /* no ledger yet */ }
}

/**
 * Why repository mode would report nothing for edits in cwd, or '' when it works:
 * cwd is gitignored, or under the always-skipped exercise folder.
 */
function repoHides(root, cwd) {
  const rel = relative(root, realDir(cwd) || cwd);
  if (!rel || rel.startsWith('..')) return '';
  if (skipped(rel)) return `it is under ${SKIP_DIR}/, which the repository mode leaves out`;
  try { git(root, ['check-ignore', '-q', '--', rel]); return `it is gitignored in ${root}`; } catch { return ''; }
}

/**
 * Plain `on`. Repository mode when cwd is a tracked part of a repository; else
 * watch mode on PAIR_PROGRAMMING_WATCH or on cwd itself, so an editor opened on
 * an ignored or git-less folder still gets the user's edits reported.
 */
function turnOn(sid, cwd) {
  const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  const asked = process.env[WATCH_VAR];
  const away = root ? repoHides(root, cwd) : 'it is not inside a git repository';
  if (asked || away) {
    const folder = asked && isAbsolute(asked) ? asked : cwd;
    const { root: w, why } = checkFolder(folder);
    if (why) {
      return `pair-programming: not turned on. ${away ? `${cwd} cannot use the repository mode (${away}), and watching ` : 'Watching '}` +
        `it directly is refused: ${why}. Run \`/pair-programming on --watch <smaller folder>\`, or cd into a git repository.`;
    }
    const tutor = Boolean(asked) || w.split('/').includes(SKIP_DIR);
    return turnOnWatch(sid, w, { tutor, why: asked ? `${WATCH_VAR} names it` : away });
  }
  mkdirSync(SESSIONS, { recursive: true });
  stopLsp(sid, null); // turning on again starts clean
  rmSync(watchDir(sid), { recursive: true, force: true });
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
  const was = rawSession(sid);
  // The folder is kept so a continued session can tell this "off" is about it.
  saveSession(sid, { off: true, since: Date.now(), ...(was?.watch ? { watch: true, root: was.root } : {}) });
  rmSync(watchDir(sid), { recursive: true, force: true });
  return 'pair-programming is off for this session. Changes are no longer reported.';
}

const USER_BINS = [join(homedir(), '.local', 'bin'), join(homedir(), 'go', 'bin'), join(homedir(), '.cargo', 'bin')];
/** Is this binary on PATH, or in a per-user bin folder an install may not have added to PATH? No subprocess. */
function onPath(bin) {
  return [...(process.env.PATH || '').split(':'), ...USER_BINS].some((d) => d && existsSync(join(d, bin)));
}

/** The repo's languages, by tracked-file count, as rows of SERVERS with a `count`. */
function detectServers(root) {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.error || r.status !== 0) return [];
  return countLanguages(r.stdout.split('\0', 200000));
}

function countLanguages(files) {
  const byName = new Map();
  SERVERS.forEach((row, i) => { for (const x of row[4].split(',')) byName.set(x, i); });
  const counts = new Array(SERVERS.length).fill(0);
  for (const f of files) {
    const base = basename(f);
    const i = byName.get(base) ?? byName.get(extname(base).slice(1));
    if (i !== undefined) counts[i]++;
  }
  return SERVERS.map((row, i) => ({ row, count: counts[i] })).filter((x) => x.count).sort((a, b) => b.count - a.count);
}

const startLine = (bin, start, root) => (bin === 'jdtls' ? `jdtls -data ${join(homedir(), '.cache', 'jdtls', basename(root))}` : start);

/** The "start these language servers" part of the on note. */
function serverNote(root) {
  const found = detectServers(root);
  if (!found.length) return '';
  const lines = found.map(({ row: [lang, bin, start0, install], count }) => {
    const start = startLine(bin, start0, root);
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

// ---------- watch mode ----------
//
// One folder, chosen by the user, is the whole scope. Snapshots go to a private
// git folder in STATE/watch/<sid>, never to the user's repository, so a
// gitignored folder or one outside any repository works too. Because ignore
// files do not apply, hidden() decides what must never be read or reported.

const WATCH_VAR = 'PAIR_PROGRAMMING_WATCH';
const WATCHES = join(STATE, 'watch');
const watchDir = (sid) => join(WATCHES, sid);
const WATCH_MAX_FILES = 5000;
const WATCH_MAX_BYTES = 1 << 20; // a bigger file is left out of the diffs
const HIDDEN = new Set(['.git', '.grade', '.venv', 'venv', 'node_modules', '__pycache__', '.mypy_cache',
  '.pytest_cache', '.ruff_cache', '.ipynb_checkpoints', '.ds_store']);
/** Grader files and answers, secrets, and folders that tools fill. */
const hidden = (rel) => rel.split('/').some((part) => {
  const p = part.toLowerCase();
  return HIDDEN.has(p) || /^\.?solution/.test(p) || /^\.env(\.|$)/.test(p) || /(\.sw[a-p]|~)$/.test(p);
});
const ignoredPath = (s, rel) => (s.watch ? rel.startsWith('..') || hidden(rel) : skipped(rel));
const inside = (path, root) => Boolean(path) && (path === root || path.startsWith(root === '/' ? '/' : `${root}/`));
const realDir = (p) => { try { const r = realpathSync(p); return statSync(r).isDirectory() ? r : ''; } catch { return ''; } };

const TUTOR_SHORT = 'This is the learner\'s exercise: tutor, do not hand over the solution.';
const TUTOR = 'The user is practising in this folder and you are their tutor. Respond to what they changed: ' +
  'ask what they expect to happen, point at the line worth a second look, give the smallest useful hint. ' +
  'Do not volunteer the solution, and do not edit the exercise for them, unless they ask. ' +
  'Do not open or quote `.grade/` or any solution file.';

/** Run git for this session: on the private snapshot repository in watch mode, else on the user's. */
function gitFor(s, args, env, input) {
  if (!s.watch) return git(s.root, args, env, input);
  const clean = Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith('GIT_')).map((k) => [k, undefined]));
  return git(s.root, args, {
    ...clean, GIT_DIR: s.gitDir, GIT_WORK_TREE: s.root, GIT_LITERAL_PATHSPECS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...env,
  }, input);
}

/** Every file to watch, and those held at their last snapshot: too big, unreadable or not a plain file. */
function watchFiles(root) {
  const files = [];
  const held = [];
  const visit = (dir) => {
    let entries = [];
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (hidden(rel)) continue;
      if (e.isDirectory()) { visit(rel); continue; }
      let ok = false;
      try { accessSync(join(root, rel), constants.R_OK); ok = e.isFile() && statSync(join(root, rel)).size <= WATCH_MAX_BYTES; } catch { /* held */ }
      (ok ? files : held).push(rel);
      if (files.length > WATCH_MAX_FILES) throw new Error(`more than ${WATCH_MAX_FILES} files`);
    }
  };
  visit('');
  return { files, held };
}

/** Tree id of the watched files. Not `git add`: that stops at nested repositories and obeys ignore files. */
function watchTree(s) {
  const idx = join(s.gitDir, `pp-index.${process.pid}`);
  if (existsSync(s.index)) { // keep the mtime, for the reason given in snapshotTree
    copyFileSync(s.index, idx);
    const st = statSync(s.index);
    utimesSync(idx, st.atime, st.mtime);
  }
  try {
    const env = { GIT_INDEX_FILE: idx };
    const { files, held } = watchFiles(s.root);
    const present = new Set([...files, ...held]);
    const gone = gitFor(s, ['ls-files', '-z'], env).split('\0').filter((p) => p && !present.has(p));
    const list = (paths) => paths.join('\0') + '\0';
    if (gone.length) gitFor(s, ['update-index', '--force-remove', '-z', '--stdin'], env, list(gone));
    if (files.length) gitFor(s, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], env, list(files));
    const tree = gitFor(s, ['write-tree'], env).trim();
    if (existsSync(idx)) renameSync(idx, s.index);
    return tree;
  } finally { rmSync(idx, { force: true }); }
}

/** {root} for a folder that may be watched, else {why}. */
function checkFolder(path) {
  if (!isAbsolute(path)) return { why: `\`${path}\` is not an absolute path` };
  if (!existsSync(path)) return { why: `\`${path}\` does not exist` };
  const root = realDir(path);
  if (!root) return { why: `\`${path}\` is not a folder` };
  if (root === '/') return { why: 'the whole filesystem is too wide to watch' };
  if (inside(realDir(homedir()), root)) return { why: `\`${path}\` is or holds the home folder, which is too wide to watch` };
  const state = realDir(STATE) || STATE;
  if (inside(state, root) || inside(root, state)) return { why: `\`${path}\` holds pair programming's own state` };
  if (root.split('/').some((p) => p.toLowerCase() === '.grade')) return { why: `\`${path}\` is a grader folder` };
  try { watchFiles(root); } catch (e) { return { why: `\`${path}\` has ${e.message}; pick a smaller folder` }; }
  return { root };
}

/** `on --watch <folder>`, typed or run as the shell fallback: quotes, `\ ` and ~ are understood, relative is from cwd. */
function watchByHand(sid, arg, cwd) {
  let path = (arg || '').trim();
  const quoted = /^(["'])(.*)\1$/.exec(path);
  path = quoted ? quoted[2] : path.replace(/\\(.)/g, '$1');
  if (!path) return 'pair-programming: not turned on. `--watch` needs a folder: `/pair-programming on --watch <folder>`.';
  path = path.replace(/^~(?=\/|$)/, homedir());
  const { root, why } = checkFolder(resolve(cwd, path));
  return why ? `pair-programming: not turned on, ${why}.` : turnOnWatch(sid, root);
}

/** Watch one folder. tutor: it is an exercise (the default for --watch and the variable); why: shown when chosen for the user. */
function turnOnWatch(sid, root, { tutor = true, why = '' } = {}) {
  stopLsp(sid, null);
  prune();
  const gitDir = watchDir(sid);
  rmSync(gitDir, { recursive: true, force: true });
  mkdirSync(SESSIONS, { recursive: true });
  mkdirSync(gitDir, { recursive: true, mode: 0o700 }); // it holds copies of the user's files
  const s = { root, watch: true, gitDir, index: join(gitDir, 'pp-index'), since: Date.now(), ...(tutor ? {} : { plain: true }) };
  gitFor(s, ['init', '-q', '--template=']);
  Object.assign(s, snapshot(s));
  saveSession(sid, s); // before the helpers start: they stop when it is missing or off
  return `pair-programming is on for ${root} (this folder only${why ? `, watched directly because ${why}` : ''}). ` +
    'From now on, edits the user makes there and edits your subagents make reach you as diffs, labelled by who made them, ' +
    'gitignored files included. Grader files, solutions, `.env` files and files over 1 MB are left out. ' +
    `Your own edits are never reported back. It stays on when this session is closed and resumed.${tutorNote(s, TUTOR)}` + startInstalled(sid, s);
}

/** The tutor text for an exercise folder; nothing for a folder watched only because git cannot see it. */
const tutorNote = (s, text) => (s.watch && !s.plain ? `\n\n${text}` : '');

/** Start the language servers that are installed; only name the others. */
function startInstalled(sid, s) {
  const { files } = watchFiles(s.root);
  const found = countLanguages(files);
  if (!found.length) return '';
  const entries = found.filter(({ row }) => onPath(row[1]))
    .map(({ row }) => [row[1], { cmd: startLine(row[1], row[2], s.root), exts: row[4] }]);
  const lines = [];
  for (const r of spawnHelpers(sid, s, entries)) {
    if (r.ok) {
      s.lsp = { ...lspServers(s), [r.key]: r.srv };
      s.lspSeen = s.lspSeen || [];
      enqueue(sid, s, files, [r.key]);
      lines.push(`- \`${r.srv.cmd}\`: started.`);
    } else lines.push(`- \`${r.srv.cmd}\`: not started, ${r.why}.`);
  }
  saveSession(sid, s);
  for (const { row: [lang, bin] } of found.filter(({ row }) => !onPath(row[1]))) {
    lines.push(`- ${lang}: \`${bin}\` is not installed. Do not install it unless the user asks.`);
  }
  return '\n\nLanguage servers, already handled; type errors arrive as notes:\n' + lines.join('\n');
}

/** What a helper needs in watch mode: the per-user bin folders, and settings for servers that skip ignored files. */
function watchLspEnv(s, key) {
  const env = { PATH: [s.path, process.env.PATH, ...USER_BINS].filter(Boolean).join(delimiter) };
  if (key === 'ty') {
    // ty takes the nearest parent pyproject.toml as its project and skips what
    // git ignores there. `include` is a glob, so the folder is escaped; a
    // backslash cannot be, and `?` matches it.
    const include = s.root.replace(/[^\p{L}\p{N}/._-]/gu, (c) => (c === '\\' ? '?' : `\\${c}`));
    env.PP_LSP_SETTINGS = JSON.stringify({ ty: { configuration: { src: { 'respect-ignore-files': false, include: [include] } } } });
  }
  return env;
}

/**
 * Does the claude process this hook belongs to have a terminal? false for a
 * headless run and for one started from an agent's shell; null when it cannot be
 * found. CLAUDECODE and friends prove nothing: a server started from an agent's
 * shell passes them to every chat it opens. A `claude -p` typed in a real
 * terminal does have one, and looks like any other session here.
 */
function claudeHasTerminal() { return findClaude().terminal; }

/** {terminal, chain, ps}: the verdict above, the ancestry walked, and how ps went. */
function findClaude() {
  const r = spawnSync('ps', ['-eo', 'pid=,ppid=,tty=,args='], { encoding: 'utf8', timeout: 3000, maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  const table = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], args: m[4].split(/\s+/) });
  }
  const chain = [];
  let p = table.get(process.ppid);
  for (let hops = 0; p && hops < 50; hops++, p = table.get(p.ppid)) {
    chain.push(`${p.pid} ${p.ppid} ${p.tty} ${p.args.join(' ').slice(0, 160)}`);
    const [bin, script = ''] = p.args;
    const isClaude = /(^|\/)claude(\.exe)?$/.test(bin) || /\/claude\/versions\//.test(bin) ||
      (/(^|\/)(node|bun)$/.test(bin) && /(^|\/)claude$|\/claude-code\//.test(script));
    if (isClaude) return { terminal: !/^[?-]+$/.test(p.tty), pid: p.pid, chain };
  }
  return { terminal: null, chain, ps: { status: r.status, error: r.error ? String(r.error) : null, rows: table.size, ppid: process.ppid } };
}

/** Append one JSON line to STATE/debug.log, kept under 256 KB, for a case worth diagnosing later. */
function debugLog(record) {
  const path = join(STATE, 'debug.log');
  try {
    mkdirSync(STATE, { recursive: true });
    try { if (statSync(path).size > 256 << 10) rmSync(path, { force: true }); } catch { /* no log yet */ }
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
  } catch { /* diagnosis only */ }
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

const WENT_BACK = 'back to an earlier version: a rewind restored it, or the user undid the change';

/**
 * Which of these [path, blob] now hold content the file had at an earlier
 * baseline. A rewind that restores files fires no event, so this is the only
 * sign of it, and it looks the same as the user undoing the change by hand.
 */
function wentBack(s, files) {
  const back = new Set();
  const trees = [...new Set((s.past || []).map((b) => b.tree))].filter((t) => t !== s.tree);
  if (!trees.length || files.length > 200) return back;
  const ask = trees.flatMap((t) => [t, ...files.map(([path]) => `${t}:${path}`)]);
  let ids;
  try { ids = gitFor(s, ['cat-file', '--batch-check=%(objectname)'], undefined, ask.join('\n') + '\n').split('\n'); } catch { return back; }
  trees.forEach((tree, t) => {
    const row = t * (files.length + 1);
    if (ids[row] !== tree) return; // git has cleaned this snapshot up
    files.forEach(([path, blob], f) => {
      const then = ids[row + 1 + f];
      if (then === blob || (/^0+$/.test(blob) && / missing$/.test(then))) back.add(path);
    });
  });
  return back;
}

/** Report what changed between the stored baseline and now, then move it. */
function report(s, now, cut, again = false) {
  const maybeYou = cut?.length ? `changed by the user, or by your own ${[...new Set(cut)].join(' or ')} call that was interrupted` : '';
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
    const raw = gitFor(s, ['diff', '--raw', '--no-renames', '--no-abbrev', '-z', s.tree, now.tree]).split('\0');
    const groups = new Map();
    const files = [];
    for (let i = 0; i + 1 < raw.length; i += 2) files.push([raw[i + 1], raw[i].split(' ')[3]]);
    const back = again ? new Set() : wentBack(s, files); // a resend starts from an old baseline itself
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const meta = raw[i].split(' ');
      const path = raw[i + 1];
      const blob = meta[3];
      const abs = join(s.root, path);
      const hits = log.filter((e) => e.kind === 'edit' && e.path === abs);
      const match = hits.filter((e) => e.blob === blob).map((e) => e.agent);
      const label = match.length ? `edited by subagent ${[...new Set(match)].join(', ')}`
        : hits.length ? `mixed: the user and subagent ${[...new Set(hits.map((e) => e.agent))].join(', ')}`
          : back.has(path) ? WENT_BACK + (maybeYou && `, or ${maybeYou}`)
            : maybeYou || 'changed by the user (or a shell command)';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(path);
    }
    for (const [label, paths] of groups) {
      const d = gitFor(s, ['diff', '--no-color', '--no-ext-diff', '-U1', s.tree, now.tree, '--', ...paths]);
      out.push(`### ${label}\n` + fence(d));
    }
  }
  Object.assign(s, now, { since: Date.now() });
  if (!out.length) return '';
  return `pair-programming: changes in ${s.root} since you last looked. ` +
    'These are exact diffs; no need to re-read the files for them.' + (s.watch && !s.plain ? ` ${TUTOR_SHORT}` : '') + '\n\n' + out.join('\n\n');
}

// ---------- type errors ----------
//
// s.lsp is { <key>: {cmd, exts} }, one entry per language server, each run by
// its own helper in STATE/lsp/<sid>/<key>/. The key is the server's command
// name (`ty`, `gopls`), or the script's when the command is a runner such as
// `node fake-lsp.mjs`. Older state held a single {cmd, exts}; lspServers()
// converts it on read.

const lspRoot = (sid) => join(STATE, 'lsp', sid);
const ownerFile = (sid) => join(lspRoot(sid), 'owner');
/** Name the claude process these helpers belong to; they exit when it is gone. */
function setOwner(sid) {
  const { pid } = findClaude();
  mkdirSync(lspRoot(sid), { recursive: true });
  writeFileSync(ownerFile(sid), String(pid || ''));
}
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
const dirtyFiles = (s) => (s.watch ? watchFiles(s.root).files : tryGit(s.root, ['ls-files', '-m', '-o', '--exclude-standard']).split('\n').filter(Boolean).slice(0, 50));

/**
 * Start one helper per [key, {cmd, exts}] and wait, all in parallel, up to 10 s
 * in total, for each server to answer initialize or fail. Returns [{key, ok, why}].
 * Watch mode runs inside SessionStart, so it waits only for the helper itself
 * to come up; a server that fails later is reported by lspDelta.
 */
function spawnHelpers(sid, s, entries, wait = s.watch ? 2000 : 0) {
  const out = [];
  setOwner(sid);
  const path = [...new Set([s.path, process.env.PATH].filter(Boolean).join(delimiter).split(delimiter))].join(delimiter);
  for (const [key, srv] of entries) {
    const dir = lspDir(sid, key);
    mkdirSync(dir, { recursive: true });
    const child = spawnSync('node', ['-e', `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, process.argv.slice(1), { cwd: ${JSON.stringify(s.root)}, detached: true, stdio: 'ignore' });
      c.unref();`, LSP_HELPER, dir, s.root, srv.exts, '--', ...srv.cmd.split(/\s+/)], {
      env: { ...process.env, PATH: path, PP_OWNER_FILE: ownerFile(sid), PP_SESSION_FILE: sessionFile(sid), ...(s.watch ? watchLspEnv(s, key) : {}) }, stdio: 'ignore', timeout: 5000,
    });
    out.push({ key, srv, dir, ok: false, why: child.error ? `could not start the helper: ${child.error.message}` : '' });
  }
  const deadline = Date.now() + (wait || 10000);
  for (;;) {
    let waiting = false;
    for (const r of out) {
      if (r.why || r.ok) continue;
      const st = readJson(join(r.dir, 'state.json'));
      if (st && (st.ready || (wait && st.pid && !st.error))) r.ok = true;
      else if (st && st.error) r.why = st.error;
      else waiting = true;
    }
    if (!waiting) break;
    if (Date.now() > deadline) {
      for (const r of out) if (!r.ok && !r.why) r.why = wait ? 'its helper did not start' : 'the server did not answer within 10 seconds';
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
  if (!process.env.CLAUDE_JOB_DIR || !s.path) s.path = process.env.PATH; // a fork in the background may lack it
  if (s.lspTries) delete s.lspTries[key];
  const [r] = spawnHelpers(sid, s, [[key, srv]]);
  if (!r.ok) {
    saveSession(sid, s);
    return `pair-programming: type errors NOT on: ${r.why} (from \`${srv.cmd}\`). Install the server or fix the command, then run it again.`;
  }
  s.lsp = { ...lspServers(s), [key]: srv };
  s.lspSeen = s.lspSeen || [];
  enqueue(sid, s, dirtyFiles(s), [key]);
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
      if (s.watch && ignoredPath(s, relative(s.root, path))) continue; // a server may report files nobody sent it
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
// the old one is found in the daemon's job record, or in the first bytes of the
// new transcript: its `derived-from` row, else the replies copied from the old
// session, else the path to <id>.jsonl in the compact summary. The baseline is never moved here, so edits made while the
// session was closed arrive as the usual diff with the next note.

const PARENT_SCAN = 256 << 10;
const TRANSCRIPT_PATH = /\/([0-9a-f-]{36})\.jsonl/g;

/** The first PARENT_SCAN bytes of a transcript, or ''. */
function headOf(path) {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(PARENT_SCAN);
      return buf.toString('utf8', 0, readSync(fd, buf, 0, PARENT_SCAN, 0));
    } finally { closeSync(fd); }
  } catch { return ''; }
}

/**
 * The direct parent Claude Code recorded for this session: the last entry of
 * its last `derived-from` row. '' when there is no such row, null after /clear,
 * which starts fresh on purpose.
 */
function derivedParent(sid, path) {
  let entry = null;
  for (const line of headOf(path).split('\n')) {
    if (!line.includes('"derived-from"')) continue;
    try {
      const row = JSON.parse(line);
      if (row.type === 'derived-from' && row.sessionId === sid) entry = (row.sessions || []).at(-1) || entry;
    } catch { /* a row cut at the scan limit, or a quote of one */ }
  }
  if (entry?.via === 'clear') return null;
  return String(entry?.id || '');
}

/**
 * Sessions this one was copied from, nearest first: the replies copied from a
 * parent carry its id as `requestSessionId`, and a compact summary names its
 * transcript. Not `session_id`: after /clear new replies keep the old one there.
 */
function transcriptIds(path) {
  const ids = [];
  for (const line of headOf(path).split('\n')) {
    if (!line.includes('"requestSessionId"') && !line.includes('"isCompactSummary"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // cut at the scan limit
    if (row.type === 'assistant' && row.requestSessionId) ids.unshift(String(row.requestSessionId));
    else if (row.isCompactSummary) ids.unshift(...[...line.matchAll(TRANSCRIPT_PATH)].map((m) => m[1]));
  }
  return [...new Set(ids)];
}

/**
 * The parent the daemon recorded for a background session, or ''. The first
 * left arrow in a chat moves it to a new session id, and nothing else names the
 * old one until after the first prompt. The folder is named after the session
 * it was made for: after /clear, or in a claude started from that session's
 * shell, the id differs and the record is not about this session.
 */
function jobParent(sid) {
  const dir = process.env.CLAUDE_JOB_DIR;
  if (!dir || basename(dir) !== sid.slice(0, 8)) return '';
  const job = readJson(join(dir, 'state.json'));
  return String(job?.movedFromSessionId || job?.forkParentSessionId || '');
}

/**
 * The session this one continues: named in its job record or transcript, pair programming on,
 * and on the same repository. The repo check matters: a transcript also names
 * the session that made a worktree, and that one is not a parent.
 */
function findParent(sid, transcript, cwd) {
  let root = null;
  if (existsSync(clearFile(sid))) return '';
  const direct = jobParent(sid) || derivedParent(sid, transcript);
  if (direct === null) return '';
  // A direct parent with saved state decides alone: turned off there means off here.
  for (const id of direct && rawSession(direct) ? [direct] : transcriptIds(transcript)) {
    if (id === sid) continue;
    const s = loadSession(id);
    if (!s && (rawSession(id) || existsSync(clearFile(id)))) return ''; // off there means off here
    if (!s) continue;
    if (s.watch) { // the folder need not be a repository; a headless run must not take it over
      if (inside(realDir(cwd), s.root) && claudeHasTerminal() !== false) return id; // null: trusted, see sessionStart
      continue;
    }
    if (root === null) root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
    if (root && s.root === root) return id;
  }
  return '';
}

/** Save a parent's state under this session id, with its own copy of a watch snapshot. */
function adopt(sid, parent, s) {
  for (const k of ['lspSeen', 'lspTries', 'running']) delete s[k];
  mkdirSync(SESSIONS, { recursive: true });
  rewindToFork(sid, s);
  if (s.watch) {
    cpSync(watchDir(parent), watchDir(sid), { recursive: true, force: true });
    Object.assign(s, { gitDir: watchDir(sid), index: join(watchDir(sid), 'pp-index') });
  }
  saveSession(sid, s);
}

/** Copy the parent's state to this session id. Returns the parent id, or ''. */
function inherit(sid, ev) {
  const parent = findParent(sid, ev.transcript_path, ev.cwd || process.cwd());
  if (!parent) return '';
  const s = loadSession(parent);
  adopt(sid, parent, s);
  return parent;
}

/** Restart any language server whose helper is gone; return the resumed note. */
function resume(sid, s, parent) {
  if (s.watch && !realDir(s.root)) return `pair-programming: the watched folder ${s.root} is gone, so nothing is reported.`;
  if (s.watch && !existsSync(s.gitDir)) return turnOnWatch(sid, s.root, { tutor: !s.plain }); // snapshot lost: start over
  setOwner(sid);
  const dead = Object.entries(lspServers(s)).filter(([key]) => !serverAlive(sid, key));
  const lines = [];
  if (dead.length) {
    for (const [key] of dead) stopLsp(sid, null, key);
    s.lspSeen = dead.reduce((l, [key]) => dropSeen(l, key), s.lspSeen || []);
    for (const r of spawnHelpers(sid, s, dead)) {
      if (r.ok) {
        if (s.lspTries) delete s.lspTries[r.key];
        lines.push(`- \`${r.srv.cmd}\`: restarted${s.watch ? '' : ', ready'}.`);
        enqueue(sid, s, dirtyFiles(s), [r.key]);
      } else {
        s.lspTries = { ...s.lspTries, [r.key]: { n: HEAL_TRIES, at: Date.now() } };
        lines.push(`- \`${r.srv.cmd}\` did not restart: ${r.why}. Fix it, then run \`: pair-programming lsp ${r.srv.cmd}\`.`);
      }
    }
  }
  saveSession(sid, s);
  const ref = s.watch ? '' : tryGit(s.root, ['symbolic-ref', '-q', '--short', 'HEAD']) || '(detached)';
  return `pair-programming resumed for ${s.root} (${s.watch ? 'this folder only' : `branch ${ref}`}` +
    `${parent ? `, carried over from session ${parent.slice(0, 8)}` : ''}). ` +
    'Edits since it last reported, including any made while the session was closed, ' +
    'arrive as diffs with your next note.' + tutorNote(s, TUTOR) +
    (lines.length ? '\nLanguage servers:\n' + lines.join('\n') : '');
}

function sessionStart(sid, ev) {
  const asked = process.env[WATCH_VAR];
  if (!asked) return startSaved(sid, ev);
  // The agent's own shells must not hand the variable to a claude they start.
  if (process.env.CLAUDE_ENV_FILE) {
    try { appendFileSync(process.env.CLAUDE_ENV_FILE, `unset ${WATCH_VAR}\n`); } catch { /* the terminal check remains */ }
  }
  // A background session has the environment of whichever terminal started the
  // daemon, so the variable is not about it.
  if (process.env.CLAUDE_JOB_DIR) return startSaved(sid, ev);
  // false = a claude proven to have no terminal: headless, or started from an
  // agent's shell, which inherits the variable. Not meant for it. null = the
  // owner was not found in ps; the variable is trusted then, because a launcher
  // set it on purpose, and the ancestry is logged so the miss can be diagnosed.
  // GMD_TERM_ID (set by the gh-md-editor IDE on every terminal it opens) is
  // logged but not trusted: an agent's shell inside an IDE chat inherits it too.
  const found = findClaude();
  const terminal = found.terminal;
  if (terminal === false) return startSaved(sid, ev);
  if (terminal === null) {
    debugLog({ event: 'SessionStart', source: ev.source, sid, why: 'claude process not found; trusting the variable',
      watch: asked, ide: process.env.GMD_TERM_ID ? `gh-md-editor terminal ${process.env.GMD_TERM_ID}` : '', ...found });
  }
  const both = (a, b) => [a, b].filter(Boolean).join('\n\n');
  const { root, why } = checkFolder(asked);
  if (why) return both(`pair-programming: ${WATCH_VAR} ignored, ${why}.`, startSaved(sid, ev));
  const byHand = `The user can turn it on with \`/pair-programming on --watch ${root}\`.`;
  if (ev.source === 'resume' || ev.source === 'compact' || ev.source === 'fork') {
    let saved = rawSession(sid);
    let parent = '';
    if (!saved) {
      parent = transcriptIds(ev.transcript_path || '').find((id) => {
        const p = id !== sid && rawSession(id);
        return p && p.watch && p.root === root;
      }) || '';
      saved = parent ? rawSession(parent) : null;
      if (saved?.off) saveSession(sid, saved);
    }
    if (saved?.off) {
      return ev.source === 'compact' ? '' : `pair-programming stays off: it was turned off in this session. ${byHand}`;
    }
    if (saved) {
      if (parent) adopt(sid, parent, saved);
      const other = saved.root !== root && ev.source !== 'compact' ? `It keeps the scope saved with this session, not ${root}. ${byHand}` : '';
      return both(resume(sid, saved, parent), other);
    }
  }
  return turnOnWatch(sid, root); // startup, /clear, or a resumed session that never had it
}

/** Re-arm what this session, or the one it continues, had saved. */
function startSaved(sid, ev) {
  let parent = '';
  if (ev.source === 'clear') { // nothing written later may tie it to the old session
    mkdirSync(SESSIONS, { recursive: true });
    writeFileSync(clearFile(sid), '');
  }
  if (!existsSync(sessionFile(sid))) { // an "off" marker counts: it blocks inheriting
    if (ev.source === 'fork') {
      mkdirSync(SESSIONS, { recursive: true });
      writeFileSync(forkFile(sid), JSON.stringify({ at: Date.now() }));
    }
    parent = inherit(sid, ev);
    if (!parent) return '';
  }
  const s = loadSession(sid);
  return s ? resume(sid, s, parent) : '';
}

// ---------- forks ----------
//
// A fork's parent is usually still open, so nothing here ever stops a parent's
// servers: SessionEnd does that for a session that ends, and each helper exits
// by itself once the claude process that owns it is gone.

const BASELINES = 40;
const forkFile = (sid) => join(SESSIONS, `${sid}.fork`);
const clearFile = (sid) => join(SESSIONS, `${sid}.clear`);

/** Remember the baseline before it moves, so a fork can start from the one its context had. */
function keepBaseline(s, before) {
  if (before.tree === s.tree && before.head === s.head) return;
  s.past = [...(s.past || []), { ...before, until: Date.now() }].slice(-BASELINES);
}

/**
 * A fork finds its parent only at its first prompt, and the parent may have
 * been told about edits in between. Start from the baseline at the fork.
 */
function rewindToFork(sid, s) {
  const at = readJson(forkFile(sid))?.at;
  const then = at && (s.past || []).find((b) => b.until > at);
  if (then) Object.assign(s, { tree: then.tree, head: then.head, ref: then.ref, since: then.since });
  delete s.past;
  rmSync(forkFile(sid), { force: true });
}

// ---------- restarting a dead server ----------
//
// A live session has no SessionStart to restart a server that died, so every
// prompt and tool call checks. Three tries, then one every HEAL_EVERY: a server
// that keeps crashing must not slow each call. The statusline reads lspTries.

const HEAL_TRIES = 3;
const HEAL_EVERY = 600e3;

const serverAlive = (sid, key) => {
  const st = readJson(join(lspDir(sid, key), 'state.json'));
  return Boolean(st && st.pid && !st.error && alive(st.pid));
};

function heal(sid, s) {
  const now = Date.now();
  const due = [];
  for (const [key, srv] of Object.entries(lspServers(s))) {
    const t = s.lspTries?.[key];
    if (serverAlive(sid, key)) {
      if (t && now - t.at > HEAL_EVERY) delete s.lspTries[key];
      continue;
    }
    if (t && t.n >= HEAL_TRIES && now - t.at < HEAL_EVERY) continue;
    s.lspTries = { ...s.lspTries, [key]: { n: (t?.n || 0) + 1, at: now } };
    due.push([key, srv]);
  }
  if (!due.length) return;
  saveSession(sid, s); // counted before trying: a hook killed at its timeout still counts
  for (const [key] of due) killHelper(lspDir(sid, key));
  for (const r of spawnHelpers(sid, s, due, 2000)) if (r.ok) enqueue(sid, s, dirtyFiles(s), [r.key]);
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
      if (s && s.lsp && path0.startsWith(s.root + '/') && !ignoredPath(s, relative(s.root, path0))) enqueue(sid, s, [relative(s.root, path0)]);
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
    if (COMMAND_RESEND.test(ev.prompt || '')) return resend(sid);
    const w = COMMAND_WATCH.exec(ev.prompt || '');
    if (w) return watchByHand(sid, w[1], ev.cwd || process.cwd());
    const m = COMMAND.exec(ev.prompt || '');
    if (m) return (m[1] || 'on').toLowerCase() === 'off' ? turnOff(sid) : turnOn(sid, ev.cwd || process.cwd());
  }
  if (event === 'PreToolUse' && tool === 'Bash') {
    if (MARKER_RESEND.test(input.command || '')) return resend(sid);
    const w = MARKER_WATCH.exec(input.command || '');
    if (w) return watchByHand(sid, w[1], ev.cwd || process.cwd());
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
  if (s.lsp && event !== 'PostToolUse') heal(sid, s);
  const before = { tree: s.tree, head: s.head, ref: s.ref, since: s.since };
  const cut = event === 'PostToolUseFailure' && ev.is_interrupt; // Esc: the next prompt reports what it left
  if (cut) return '';
  const now = snapshot(s);
  if (s.lsp && now.tree !== s.tree) { // anyone's edit, the main agent's included, gets checked
    const changed = s.watch
      ? gitFor(s, ['diff', '--name-only', '--no-renames', '-z', s.tree, now.tree]).split('\0').filter(Boolean)
      : tryGit(s.root, ['diff', '--name-only', '--no-renames', s.tree, now.tree]).split('\n').filter(Boolean);
    enqueue(sid, s, changed);
  }
  let text = '';
  let note = '';
  if (event === 'UserPromptSubmit' || event === 'PreToolUse') {
    text = numbered(s, now, event === 'UserPromptSubmit' && Object.values(s.running || {}));
    if (event === 'UserPromptSubmit') delete s.running;
    else if (CAN_WRITE.test(tool) && ev.tool_use_id) s.running = { ...s.running, [ev.tool_use_id]: tool };
    if (event === 'UserPromptSubmit') note = onNote(s, Boolean(text));
    if (s.lsp) {
      const [errs, seen] = lspDelta(sid, s, s.lspSeen || []);
      s.lspSeen = seen;
      if (errs) text = text ? `${text}\n\n${errs}` : errs;
    }
  } else { // PostToolUse, or a tool that failed: absorb own edit
    Object.assign(s, now, { since: Date.now() });
    if (s.running) delete s.running[ev.tool_use_id];
  }
  keepBaseline(s, before);
  saveSession(sid, s);
  return [note, resumed, text].filter(Boolean).join('\n\n');
}

// ---------- surviving a rewind ----------
//
// A rewind (Esc Esc, or /rewind) drops turns from the agent's context, and a
// change report delivered in a dropped turn goes with them, while the baseline
// has already moved past it. So every report is numbered and the baseline it
// started from is kept in s.last; each prompt opens with a one-line note naming
// the last report, and `resend` diffs from that saved baseline again. Known
// limit: resend shows everything since report N started, so an edit the agent
// itself made after report N comes back labelled as the user's.

/** report(), numbered, keeping the baseline it started from for `resend`. */
function numbered(s, now, cut) {
  const before = { tree: s.tree, head: s.head, ref: s.ref, since: s.since };
  const text = report(s, now, cut);
  if (!text) return '';
  const n = (s.reports || 0) + 1;
  s.reports = n;
  s.last = { ...before, n, files: changedNames(s, before, now) };
  return text.replace(/^pair-programming: changes in/, `pair-programming report #${n}: changes in`);
}

/** Up to 4 changed file names, for the one-line note. */
function changedNames(s, before, now) {
  if (now.head !== before.head) return 'HEAD moved';
  let names = [];
  try {
    names = gitFor(s, ['diff', '--name-only', '--no-renames', '-z', before.tree, now.tree]).split('\0').filter(Boolean);
  } catch { return ''; }
  return names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');
}

/** The first line of every prompt's note while on. */
function onNote(s, hasReport) {
  const line = `pair-programming is on, watching ${s.root}${s.watch ? ' (this folder only)' : ''}.`;
  if (hasReport || !s.last) return line;
  return `${line} Last change report: #${s.last.n}${s.last.files ? ` (${s.last.files})` : ''}; ` +
    'if it is not in your context (a rewind drops it), run `: pair-programming resend`.';
}

/** `resend`: report again from the baseline the last report started from. */
function resend(sid) {
  const s = loadSession(sid);
  if (!s) return 'pair-programming is off; there is no change report to resend.';
  if (!s.last) return 'pair-programming: no change report has been sent in this session yet, so there is nothing to resend.';
  const { n } = s.last;
  Object.assign(s, { tree: s.last.tree, head: s.last.head, ref: s.last.ref, since: s.last.since });
  const now = snapshot(s);
  const text = report(s, now, null, true);
  saveSession(sid, s);
  if (!text) return `pair-programming: report #${n} has nothing left to show; the files are back where they were before it.`;
  return text.replace(/^pair-programming: changes in/, `pair-programming report #${n}, sent again: changes in`) +
    `\n\nThis covers everything since report #${n} started, so an edit you made yourself after it shows up here as the user's.`;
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
