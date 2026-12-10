// Plays one session against a scratch repo by feeding the hook the JSON
// Claude Code would send, and checks what the main agent is told.
//   skills/stable/pair-programming/tests/run.sh

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
const prompt = (text) => fire('UserPromptSubmit', { prompt: text });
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

test('turning on outside a git repo says so', () => {
  const out = fire('UserPromptSubmit', { prompt: '/pair-programming on', cwd: tmpdir() });
  assert.match(out, /not inside a git repository/);
});

test('turning on, plugin-qualified command', () => {
  assert.match(prompt('/skills-utils:pair-programming on'), /pair-programming is on .*branch main/);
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

test('closing the session deletes its state, without turning it off first', () => {
  assert.ok(existsSync(join(sessions(), 's1.json')));
  fire('SessionEnd', { reason: 'prompt_input_exit' });
  assert.ok(!existsSync(join(sessions(), 's1.json')));
  edit('lib.py', 'x = 5', 'x = 6');
  assert.equal(prompt('next'), '', 'a resumed session starts off');
});

test('a crashed session older than a day stops subagent logging', () => {
  prompt('/pair-programming on');
  const f = join(sessions(), 's1.json');
  const old = new Date(Date.now() - 2 * 864e5);
  utimesSync(f, old, old);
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
