// Type errors in pair programming: starts the language-server helper against
// a fake server (any line containing BAD is an error) and checks what the main
// agent and a subagent are told.   skills/stable/pair-programming/tests/run.sh

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, '..', '..', '..', '..', 'claude', 'hooks', 'pair-programming.mjs');
const FAKE = join(HERE, 'fake-lsp.mjs');
const config = mkdtempSync(join(tmpdir(), 'pp-config-'));
const repo = mkdtempSync(join(tmpdir(), 'pp-repo-'));
const sh = (cmd) => execSync(cmd, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const file = (p) => join(repo, p);
const stateFile = join(config, 'pair-programming', 'lsp', 's2', 'fake-lsp', 'state.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fire(event, extra = {}) {
  const ev = { hook_event_name: event, session_id: 's2', cwd: repo, ...extra };
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify(ev), encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: config },
  });
  assert.equal(r.status, 0);
  if (r.stderr) process.stderr.write(r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}
const bash = (command) => fire('PreToolUse', { tool_name: 'Bash', tool_input: { command } });
const sub = { agent_id: 'a1', agent_type: 'Explore' };
const errorsIn = (p) => { try { return (JSON.parse(readFileSync(stateFile, 'utf8')).diags[file(p)] || []).length; } catch { return -1; } };
/** The helper works in the background: wait until it has caught up. */
async function until(cond) {
  for (let i = 0; i < 50 && !cond(); i++) await sleep(100);
  assert.ok(cond(), 'helper did not catch up within 5s');
}

sh('git init -q -b main && git config user.email t@t && git config user.name t');
writeFileSync(file('app.py'), 'a = 1\nb = 2\n');
writeFileSync(file('lib.py'), 'x = 1\n');
sh('git add -A && git commit -qm init');

test.after(() => {
  fire('SessionEnd');
  rmSync(config, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test('type errors need pair programming on first', () => {
  assert.match(bash(`: pair-programming lsp node ${FAKE}`), /need pair programming on first/);
});

test('a missing server says so and stays off', () => {
  assert.match(fire('UserPromptSubmit', { prompt: '/pair-programming on' }), /is on/);
  assert.match(bash(': pair-programming lsp no-such-server-xyz'), /NOT on: command not found: no-such-server-xyz/);
});

test('starting the server', () => {
  assert.match(bash(`: pair-programming lsp --ext py node ${FAKE}`), /type errors are on.*files: py/);
});

test("a user's new error arrives with file:line at a later note", async () => {
  writeFileSync(file('app.py'), 'a = 1\nb = BAD\n');
  const first = fire('UserPromptSubmit', { prompt: 'look' });
  assert.match(first, /changed by the user/);
  await until(() => errorsIn('app.py') === 1);
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /\+ app\.py:2:5 error bad thing \[bad\]/);
  assert.match(out, /1 error open/);
  assert.equal(fire('PreToolUse', { tool_name: 'Read' }), '', 'reported once only');
});

test('an edit that only moves the error to another line is not re-reported', async () => {
  writeFileSync(file('app.py'), '# top\na = 1\nb = BAD\n');
  fire('PreToolUse', { tool_name: 'Read' });
  await until(() => JSON.parse(readFileSync(stateFile, 'utf8')).diags[file('app.py')]?.[0]?.line === 3);
  assert.doesNotMatch(fire('PreToolUse', { tool_name: 'Read' }), /type errors/);
});

test('a subagent gets its own note, starting with the errors open now', () => {
  assert.match(fire('PreToolUse', { ...sub, tool_name: 'Read' }), /\+ app\.py:3:5 error bad thing/);
  assert.equal(fire('PreToolUse', { ...sub, tool_name: 'Read' }), '');
});

test("the main agent's own fix is checked and reported as fixed", async () => {
  writeFileSync(file('app.py'), '# top\na = 1\nb = 2\n');
  fire('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file('app.py') } });
  await until(() => errorsIn('app.py') === 0);
  assert.match(fire('PreToolUse', { tool_name: 'Read' }), /- app\.py:3:5 error bad thing/);
});

test("a subagent's edit is checked; files outside --ext are not", async () => {
  writeFileSync(file('lib.py'), 'x = BAD\n');
  writeFileSync(file('notes.md'), 'BAD\n');
  fire('PostToolUse', { ...sub, tool_name: 'Edit', tool_input: { file_path: file('lib.py') } });
  await until(() => errorsIn('lib.py') === 1);
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /\+ lib\.py:1:5 error/);
  assert.doesNotMatch(out, /notes\.md:/);
});

test('a note lists at most 20 errors', async () => {
  writeFileSync(file('app.py'), 'BAD\n'.repeat(25));
  fire('PreToolUse', { tool_name: 'Read' });
  await until(() => errorsIn('app.py') === 25);
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /… 5 more not shown/);
  assert.match(out, /26 errors open/);
});

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a closed then resumed session restarts its server, and lists open errors afresh', async () => {
  const { pid } = JSON.parse(readFileSync(stateFile, 'utf8'));
  fire('SessionEnd', { reason: 'prompt_input_exit' });
  await until(() => !isAlive(pid));
  assert.ok(!existsSync(stateFile), 'helper stopped');
  assert.match(fire('SessionStart', { source: 'resume' }), /resumed for [\s\S]*`node .*fake-lsp\.mjs`: restarted, ready/);
  const next = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.ok(next.pid !== pid && isAlive(next.pid));
  writeFileSync(file('app.py'), 'BAD\n'.repeat(25) + '\n'); // touch it so the new server sees it
  fire('PreToolUse', { tool_name: 'Read' });
  await until(() => errorsIn('app.py') === 25);
  assert.match(fire('PreToolUse', { tool_name: 'Read' }), /\+ app\.py:1:1 error/);
});

test('two servers at once, each told only about its own files', async () => {
  const md = join(config, 'fake-md.mjs');
  writeFileSync(md, readFileSync(FAKE));
  assert.match(bash(`: pair-programming lsp --ext md node ${md}`), /type errors are on.*files: md.*beside 1 other server/);
  writeFileSync(file('notes.md'), 'ok\nBAD\n');
  fire('PreToolUse', { tool_name: 'Read' });
  const mdState = join(config, 'pair-programming', 'lsp', 's2', 'fake-md', 'state.json');
  await until(() => (readJson(mdState)?.diags?.[file('notes.md')] || []).length === 1);
  const out = fire('PreToolUse', { tool_name: 'Read' });
  assert.match(out, /\+ notes\.md:2:1 error bad thing \[bad\] \(fake-md\)/);
  assert.ok(!readJson(stateFile).diags[file('notes.md')], 'the py server never saw the md file');
});

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

test('closing the session stops the helper and its server', async () => {
  const { pid } = JSON.parse(readFileSync(stateFile, 'utf8'));
  fire('SessionEnd');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await until(() => !alive());
  assert.ok(!existsSync(stateFile));
});
