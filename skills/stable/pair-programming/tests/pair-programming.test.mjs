// Plays one session against a scratch repo by feeding the hook the JSON
// Claude Code would send, and checks what the main agent is told.
//   skills/stable/pair-programming/tests/run.sh

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'claude', 'hooks', 'pair-programming.mjs');
const config = mkdtempSync(join(tmpdir(), 'pp-config-'));
const repo = mkdtempSync(join(tmpdir(), 'pp-repo-'));
const sh = (cmd) => execSync(cmd, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const file = (p) => join(repo, p);
const edit = (p, from, to) => writeFileSync(file(p), readFileSync(file(p), 'utf8').replace(from, to));

/** Sends one hook event; returns the additionalContext the agent would get, or ''. */
function fire(event, extra = {}) {
  const ev = { hook_event_name: event, session_id: 's1', cwd: repo, ...extra };
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify(ev), encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: config },
  });
  assert.equal(r.status, 0);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}
// Every prompt while on opens with a one-line "pair-programming is on" note; tests of it use fire().
const ON_NOTE = /^pair-programming is on, watching [^\n]*\n*/;
const prompt = (text) => fire('UserPromptSubmit', { prompt: text }).replace(ON_NOTE, '');
const sub = { agent_id: 'a1', agent_type: 'Explore' };

sh('git init -q -b main && git config user.email t@t && git config user.name t');
writeFileSync(file('app.py'), 'a = 1\nb = 2\nc = 3\n');
writeFileSync(file('lib.py'), 'x = 1\n');
writeFileSync(file('.gitignore'), 'tmp/\n');
sh('git add -A && git commit -qm init && mkdir tmp');

test.after(() => { if (process.env.PP_KEEP) { console.error("KEEP", config, repo); return; } rmSync(config, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); });

test('off by default: edits are not reported', () => {
  edit('app.py', 'a = 1', 'a = 0');
  assert.equal(prompt('hello'), '');
  edit('app.py', 'a = 0', 'a = 1');
});

test('turning on outside a git repo watches that folder directly', () => {
  const bare = mkdtempSync(join(tmpdir(), 'pp-nogit-'));
  writeFileSync(join(bare, 'a.py'), 'n = 1\n');
  const out = fire('UserPromptSubmit', { session_id: 'nogit', prompt: '/pair-programming on', cwd: bare });
  assert.match(out, /is on for .*pp-nogit-\w+ \(this folder only, watched directly because it is not inside a git repository\)/);
  assert.doesNotMatch(out, /exercise/i); // not a teaching folder: no tutor text
  fire('UserPromptSubmit', { session_id: 'nogit', prompt: '/pair-programming off', cwd: bare });
  rmSync(bare, { recursive: true, force: true });
});

test('turning on, plugin-qualified command', () => {
  const on = prompt('/skills-utils:pair-programming on');
  assert.match(on, /pair-programming is on .*branch main/);
  assert.match(on, /Language servers for this repo/);
  assert.match(on, /- Python \(2 files\): `ty`, (found\. Start|not found\. Install `uv tool install ty`)/);
  assert.match(on, /: pair-programming lsp ty server/);
});

test('a user edit and a new file arrive as a diff labelled the user', () => {
  edit('app.py', 'b = 2', 'b = 20');
  writeFileSync(file('notes.md'), 'hello\n');
  const out = prompt('what do you think');
  assert.match(out, /### changed by the user/);
  assert.match(out, /-b = 2\n\+b = 20/);
  assert.match(out, /\+hello/);
  assert.equal(prompt('again, no edits'), '', 'reported once only');
});

test("the main agent's own edit is never reported back", () => {
  assert.equal(fire('PreToolUse', { tool_name: 'Edit' }), '');
  edit('app.py', 'c = 3', 'c = 30');
  assert.equal(fire('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file('app.py') } }), '');
  assert.equal(prompt('next'), '');
});

test("a subagent's edit is labelled with the subagent, at the main agent's next tool call", () => {
  edit('lib.py', 'x = 1', 'x = 2');
  fire('PostToolUse', { ...sub, tool_name: 'Edit', tool_input: { file_path: file('lib.py') } });
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /### edited by subagent Explore/);
  assert.match(out, /\+x = 2/);
  assert.doesNotMatch(out, /changed by the user/);
});

test('the user and a subagent in the same file is labelled mixed', () => {
  edit('lib.py', 'x = 2', 'x = 3');
  fire('PostToolUse', { ...sub, tool_name: 'Edit', tool_input: { file_path: file('lib.py') } });
  edit('lib.py', 'x = 3', 'x = 4');
  assert.match(prompt('next'), /### mixed: the user and subagent Explore/);
});

test('gitignored files are not tracked', () => {
  writeFileSync(file('tmp/scratch.txt'), 'secret\n');
  assert.equal(prompt('next'), '');
});

test('changes inside a teaching-exercises folder are not reported', () => {
  mkdirSync(file('teaching-exercises/pydantic/01-loud-typo/.grade'), { recursive: true });
  writeFileSync(file('teaching-exercises/pydantic/01-loud-typo/ex.py'), 'x = 1\n');
  writeFileSync(file('teaching-exercises/pydantic/01-loud-typo/.grade/attempts.jsonl'), '{}\n');
  mkdirSync(file('docs/teaching-exercises/sql'), { recursive: true });
  writeFileSync(file('docs/teaching-exercises/sql/ex.sql'), 'select 1\n');
  assert.equal(prompt('next'), '');
  edit('lib.py', 'x = 4', 'x = 5');
  const out = prompt('next');
  assert.match(out, /lib\.py/);
  assert.doesNotMatch(out, /teaching-exercises/);
});

test('a commit is one summary line with no diff', () => {
  sh('git add -A && git commit -qm "user work"');
  const out = prompt('next');
  assert.match(out, /HEAD changed: the user moved main/);
  assert.match(out, /user work/);
  assert.match(out, /No uncommitted changes/);
  assert.doesNotMatch(out, /```diff/);
});

test('a branch switch by a subagent is a summary labelled with it', () => {
  sh('git switch -q -c other && git switch -q main');
  writeFileSync(file('feature.py'), 'f = 1\n');
  sh('git switch -q other && git add -A && git commit -qm feature && git switch -q main');
  edit('app.py', 'a = 1', 'a = 9'); // uncommitted, carried over the switch
  sh('git switch -q other');
  fire('PostToolUse', { ...sub, tool_name: 'Bash', tool_input: { command: 'git switch other' } });
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /HEAD changed: subagent Explore switched branch main → other/);
  assert.match(out, /app\.py/);
  assert.doesNotMatch(out, /```diff/);
});

test("the user's real index is never touched", () => {
  writeFileSync(file('untracked.txt'), 'u\n');
  prompt('next');
  assert.match(sh('git status --short'), /\?\? untracked\.txt/);
});

test('turning off stops reports; the shell fallback turns it back on', () => {
  assert.match(prompt('/pair-programming off'), /is off/);
  edit('lib.py', 'x = 4', 'x = 5');
  assert.equal(prompt('next'), '');
  assert.match(fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: ': pair-programming on' } }), /is on/);
});

// ---------- garbage collection ----------

const sessions = () => join(config, 'pair-programming', 'sessions');
const ledger = () => join(config, 'pair-programming', 'ledger.jsonl');
const ledgerLines = () => { try { return readFileSync(ledger(), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };

// ---------- resume ----------

// A continued session can get a new id; its transcript names the old one, as
// in a real `claude -c` transcript: copied rows and the compact summary's path.
const PARENT = '11111111-2222-3333-4444-555555555555';
const CHILD = '66666666-7777-8888-9999-000000000000';
const transcript = (name, parent) => {
  const p = join(config, `${name}.jsonl`);
  writeFileSync(p, [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: name }),
    JSON.stringify({ type: 'user', isCompactSummary: true, message: `read the full transcript at: /x/projects/r/${parent}.jsonl` }),
    `{"type":"assistant","requestSessionId":"${parent}","cwd":"${repo}"}`,
  ].join('\n') + '\n');
  return p;
};

test('closing the session keeps its state; resuming it reports what changed while it was closed', () => {
  assert.ok(existsSync(join(sessions(), 's1.json')));
  fire('SessionEnd', { reason: 'prompt_input_exit' });
  assert.ok(existsSync(join(sessions(), 's1.json')), 'state survives the close');
  edit('lib.py', 'x = 5', 'x = 6');
  assert.match(fire('SessionStart', { source: 'resume' }), /pair-programming resumed for .*branch other/);
  const out = prompt('next');
  assert.match(out, /### changed by the user/);
  assert.match(out, /-x = 5\n\+x = 6/);
});

test('a continued session with a new id inherits the state its transcript names', () => {
  assert.match(fire('UserPromptSubmit', { session_id: PARENT, prompt: '/pair-programming on' }), /is on/);
  fire('SessionEnd', { session_id: PARENT, reason: 'other' });
  edit('lib.py', 'x = 6', 'x = 7');
  const out = fire('SessionStart', { session_id: CHILD, source: 'resume', transcript_path: transcript(CHILD, PARENT) });
  assert.match(out, /resumed for .*carried over from session 11111111/);
  assert.match(fire('UserPromptSubmit', { session_id: CHILD, prompt: 'next' }), /-x = 6\n\+x = 7/);
});

test('turning off in the continued session is not undone by its parent', () => {
  assert.match(fire('UserPromptSubmit', { session_id: CHILD, prompt: '/pair-programming off' }), /is off/);
  assert.equal(fire('SessionStart', { session_id: CHILD, source: 'resume', transcript_path: transcript(CHILD, PARENT) }), '');
  edit('lib.py', 'x = 7', 'x = 8');
  assert.equal(fire('UserPromptSubmit', { session_id: CHILD, prompt: 'next', transcript_path: transcript(CHILD, PARENT) }), '');
});

test('a session named in the transcript but on another repo is not a parent', () => {
  const other = mkdtempSync(join(tmpdir(), 'pp-other-'));
  execSync('git init -q', { cwd: other });
  const id = 'aaaaaaaa-0000-0000-0000-000000000001';
  assert.equal(fire('SessionStart', { session_id: id, cwd: other, source: 'resume', transcript_path: transcript(id, PARENT) }), '');
  rmSync(other, { recursive: true, force: true });
});

test('if the transcript is not written yet at start, the first prompt finds the parent', () => {
  const id = 'bbbbbbbb-0000-0000-0000-000000000002';
  assert.equal(fire('SessionStart', { session_id: id, source: 'resume', transcript_path: join(config, 'none.jsonl') }), '');
  const out = fire('UserPromptSubmit', { session_id: id, prompt: 'next', transcript_path: transcript(id, PARENT) });
  assert.match(out, /resumed for .*carried over from session 11111111/);
  assert.match(out, /-x = 6\n\+x = 8/, 'from where the parent last reported');
});

test('a crashed session older than a day stops subagent logging', () => {
  prompt('/pair-programming on');
  const files = readdirSync(sessions()).map((f) => join(sessions(), f)); // every session, closed ones too
  const old = new Date(Date.now() - 2 * 864e5);
  for (const f of files) utimesSync(f, old, old);
  const before = ledgerLines();
  fire('PostToolUse', { ...sub, tool_name: 'Edit', tool_input: { file_path: file('lib.py') } });
  assert.equal(ledgerLines(), before, 'nothing logged while nobody is listening');
});

test('turning on removes week-old state, day-old log lines and stray temp indexes', () => {
  const stale = join(sessions(), 'dead.json');
  writeFileSync(stale, '{}');
  const weekAgo = new Date(Date.now() - 8 * 864e5);
  utimesSync(stale, weekAgo, weekAgo);
  writeFileSync(ledger(), JSON.stringify({ ts: Date.now() - 2 * 864e5, kind: 'edit' }) + '\n');
  const idx = join(tmpdir(), 'pair-programming-1-1.idx');
  writeFileSync(idx, '');
  const hourAgo = new Date(Date.now() - 2 * 3600e3);
  utimesSync(idx, hourAgo, hourAgo);
  prompt('/pair-programming on');
  assert.ok(!existsSync(stale));
  assert.equal(ledgerLines(), 0);
  assert.ok(!existsSync(idx));
});
