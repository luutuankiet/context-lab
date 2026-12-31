// Forks, dead servers, Esc and rewind: a fork leaves its parent's language
// servers alone, a dead server comes back, and edits keep the right author.
//   skills/stable/pair-programming/tests/run.sh

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, '..', '..', '..', '..', 'claude', 'hooks', 'pair-programming.mjs');
const FAKE = join(HERE, 'fake-lsp.mjs');
const PARENT = '11111111-1111-4111-8111-111111111111';
const FORK = '22222222-2222-4222-8222-222222222222';
const config = mkdtempSync(join(tmpdir(), 'pp-fork-config-'));
const repo = mkdtempSync(join(tmpdir(), 'pp-fork-repo-'));
const jobs = [];
const file = (p) => join(repo, p);

function fire(sid, event, extra = {}, vars = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config };
  for (const k of ['CLAUDE_JOB_DIR', 'PAIR_PROGRAMMING_WATCH']) delete env[k];
  Object.assign(env, vars);
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ hook_event_name: event, session_id: sid, cwd: repo, ...extra }), encoding: 'utf8', env,
  });
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}
const prompt = (sid, text, extra = {}) => fire(sid, 'UserPromptSubmit', { prompt: text, ...extra });
const bash = (sid, command) => fire(sid, 'PreToolUse', { tool_name: 'Bash', tool_input: { command } });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function pidOf(sid) {
  try { return JSON.parse(readFileSync(join(config, 'pair-programming', 'lsp', sid, 'fake-lsp', 'state.json'), 'utf8')).pid; } catch { return 0; }
}
function running(sid) {
  const pid = pidOf(sid);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

execSync('git init -q -b main && git config user.email t@t && git config user.name t', { cwd: repo });
writeFileSync(file('a.py'), 'x = 1\n');
execSync('git add -A && git commit -qm init', { cwd: repo });
test.after(() => {
  for (const sid of [PARENT, FORK, ...jobs]) fire(sid, 'SessionEnd');
  rmSync(config, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test('a fork that finds its parent at its first prompt leaves the parent\'s server running', () => {
  prompt(PARENT, '/pair-programming on');
  bash(PARENT, `: pair-programming lsp node ${FAKE}`);
  assert.ok(running(PARENT));
  const pid = pidOf(PARENT);

  const transcript = join(config, `${FORK}.jsonl`);
  fire(FORK, 'SessionStart', { source: 'fork', transcript_path: transcript });
  const rows = [
    { type: 'derived-from', sessionId: FORK, sessions: [{ id: PARENT, via: 'background' }] },
    { type: 'user', sessionId: PARENT, cwd: repo },
  ];
  writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  prompt(FORK, 'hello', { transcript_path: transcript });

  assert.ok(running(FORK), 'the fork has its own server');
  assert.ok(running(PARENT), 'the parent still has one');
  assert.equal(pidOf(PARENT), pid);
});

test('both sessions get the same user edit, and off in the fork leaves the parent on', () => {
  writeFileSync(file('a.py'), 'x = 1\ny = 2\n');
  assert.match(prompt(PARENT, 'hi'), /changed by the user[\s\S]*\+y = 2/);
  assert.match(prompt(FORK, 'hi'), /changed by the user[\s\S]*\+y = 2/);
  prompt(FORK, '/pair-programming off');
  assert.ok(running(PARENT));
  assert.match(prompt(PARENT, 'hi'), /pair-programming is on/);
});

test('a killed server is running again after the next prompt', () => {
  const pid = pidOf(PARENT);
  assert.ok(pid > 0, 'a server to kill'); // kill(0) would hit this test's own process group
  process.kill(pid, 'SIGKILL');
  sleep(300);
  prompt(PARENT, 'hi');
  assert.ok(running(PARENT));
  assert.notEqual(pidOf(PARENT), pid);
});

test('files a rewind puts back are not called the user\'s typing; a user edit beside them is', () => {
  const call = { tool_name: 'Write', tool_use_id: 't1', tool_input: { file_path: file('a.py') } };
  fire(PARENT, 'PreToolUse', call);
  writeFileSync(file('a.py'), 'agent = 1\n');
  fire(PARENT, 'PostToolUse', call);
  writeFileSync(file('a.py'), 'x = 1\ny = 2\n'); // the rewind; it fires no event
  writeFileSync(file('typed.py'), 'typed = 1\n');
  const text = prompt(PARENT, 'a changed prompt');
  assert.match(text, /### back to an earlier version: a rewind restored it, or the user undid the change\n[\s\S]*-agent = 1/);
  assert.match(text, /### changed by the user \(or a shell command\)\n[\s\S]*\+typed = 1/);
  const again = prompt(PARENT, '/pair-programming resend');
  assert.match(again, /changed by the user[\s\S]*\+typed = 1/);
  assert.doesNotMatch(prompt(PARENT, 'next'), /typed = 1/, 'reported once');
});

test('Esc during a command: what it left may be the agent\'s own, and the note says so', () => {
  fire(PARENT, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'make' } });
  writeFileSync(file('half.txt'), 'half\n'); // no PostToolUse follows an Esc
  assert.match(prompt(PARENT, 'stop'), /changed by the user, or by your own Bash call that was interrupted/);
});

/** A session run by the daemon, whose record names its parent; its transcript is not written yet. */
function job(digit, record) {
  const sid = PARENT.replaceAll('1', digit);
  const dir = join(config, 'jobs', sid.slice(0, 8));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ sessionId: sid, ...record }));
  jobs.push(sid);
  return { sid, vars: { CLAUDE_JOB_DIR: dir }, transcript_path: join(config, `${sid}.jsonl`) };
}

for (const [digit, how, key] of [['3', 'the first left arrow', 'movedFromSessionId'], ['4', '/fork', 'forkParentSessionId']]) {
  test(`${how}: pairing is on from the start, before the transcript names a parent`, () => {
    prompt(PARENT, 'hi');
    const { sid, vars, transcript_path } = job(digit, { [key]: PARENT });
    assert.match(fire(sid, 'SessionStart', { source: 'fork', transcript_path }, vars), /carried over from session 11111111/);
    assert.ok(running(sid));
    writeFileSync(file(`typed${digit}.py`), 'typed = 1\n');
    assert.match(fire(sid, 'UserPromptSubmit', { prompt: 'hi', transcript_path }, vars), /changed by the user[\s\S]*\+typed = 1/);
  });
}

test('the record of another session is not followed, as after /clear in a background session', () => {
  const { vars } = job('5', { movedFromSessionId: PARENT });
  const cleared = PARENT.replaceAll('1', '6');
  jobs.push(cleared);
  assert.equal(fire(cleared, 'SessionStart', { source: 'clear', transcript_path: join(config, 'none.jsonl') }, vars), '');
  assert.equal(fire(cleared, 'UserPromptSubmit', { prompt: 'hi', transcript_path: join(config, 'none.jsonl') }, vars), '');
});

test('a fork of a session that is off stays off, though its transcript names an older one that is on', () => {
  const { sid, vars, transcript_path } = job('7', { forkParentSessionId: FORK });
  writeFileSync(transcript_path, JSON.stringify({ type: 'assistant', requestSessionId: PARENT }) + '\n');
  assert.equal(fire(sid, 'SessionStart', { source: 'fork', transcript_path }, vars), '');
  assert.equal(fire(sid, 'UserPromptSubmit', { prompt: 'hi', transcript_path }, vars), '');
});

/** A session with these transcript rows, sent one prompt: '' means it did not take over a parent. */
function firstPrompt(digit, rows) {
  const sid = PARENT.replaceAll('1', digit);
  const transcript_path = join(config, `${sid}.jsonl`);
  jobs.push(sid);
  writeFileSync(transcript_path, rows(sid).map((r) => JSON.stringify(r)).join('\n') + '\n');
  return prompt(sid, 'hi', { transcript_path });
}

test('after /clear, replies that still carry the old session_id do not make it a parent', () => {
  assert.equal(firstPrompt('8', (sid) => [{ type: 'assistant', sessionId: sid, session_id: PARENT, requestSessionId: sid }]), '');
});

test('a derived-from row that says clear ends the search, whatever other rows name', () => {
  assert.equal(firstPrompt('9', (sid) => [
    { type: 'derived-from', sessionId: sid, sessions: [{ id: PARENT, via: 'clear' }] },
    { type: 'assistant', sessionId: sid, requestSessionId: PARENT },
  ]), '');
});

test('a session started by /clear stays off, even when a later row names the old one', () => {
  const sid = PARENT.replaceAll('1', 'a');
  fire(sid, 'SessionStart', { source: 'clear', transcript_path: join(config, `${sid}.jsonl`) });
  assert.equal(firstPrompt('a', () => [{ type: 'assistant', sessionId: sid, requestSessionId: PARENT }]), '');
});

test('without any record, the replies copied from the parent name it', () => {
  assert.match(firstPrompt('b', (sid) => [{ type: 'assistant', sessionId: sid, session_id: PARENT, requestSessionId: PARENT }]), /carried over from session 11111111/);
});

test('a copy of a session that is off stays off, when only copied replies name it and an older one that is on', () => {
  assert.equal(firstPrompt('c', (sid) => [PARENT, FORK].map((id) => ({ type: 'assistant', sessionId: sid, requestSessionId: id }))), '');
});

test('a daemon session ignores the watch variable, and still keeps it from the agent\'s shells', () => {
  const { sid, vars, transcript_path } = job('d', {});
  const envFile = join(config, 'env-file');
  writeFileSync(envFile, '');
  const out = fire(sid, 'SessionStart', { source: 'startup', transcript_path }, { ...vars, PAIR_PROGRAMMING_WATCH: repo, CLAUDE_ENV_FILE: envFile });
  assert.equal(out, '');
  assert.equal(readFileSync(envFile, 'utf8'), 'unset PAIR_PROGRAMMING_WATCH\n');
});

test('SessionEnd stops the servers and keeps pairing on for a resume', () => {
  const pid = pidOf(PARENT);
  fire(PARENT, 'SessionEnd', { reason: 'prompt_input_exit' });
  sleep(1000);
  assert.throws(() => process.kill(pid, 0));
  assert.ok(existsSync(join(config, 'pair-programming', 'sessions', `${PARENT}.json`)));
});
