// Watch mode: does one chosen folder, normally ignored, reach the main agent,
// and nothing else? Feeds the hook the JSON Claude Code would send, with a
// throwaway HOME. A fake `ps` decides whether the owning claude has a terminal.
//   skills/stable/pair-programming/tests/run.sh

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, '..', '..', '..', '..', 'claude', 'hooks', 'pair-programming.mjs');
const base = realpathSync(mkdtempSync(join(tmpdir(), 'pp-watch-')));
const home = join(base, 'home');
const config = join(home, '.claude');
const bin = join(base, 'bin');
const repo = join(home, 'repo');
const ex = join(repo, 'tmp', 'teaching-exercises', 'topic', '01-first');
const plain = join(base, 'no repo', "it's [a] (té) #1");
const envFile = join(base, 'env.sh');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stateOf = (sid) => JSON.parse(readFileSync(join(config, 'pair-programming', 'sessions', `${sid}.json`), 'utf8'));
const snapshotOf = (sid) => join(config, 'pair-programming', 'watch', sid);

function script(path, text) { writeFileSync(path, text); chmodSync(path, 0o755); }

for (const dir of [config, bin, join(ex, '.grade'), plain]) mkdirSync(dir, { recursive: true });
script(join(bin, 'ps'), '#!/bin/sh\nprintf "%s\\n" "$FAKE_PS"\n');
// Stands in for ty: logs what it is sent, then asks for its configuration.
script(join(bin, 'ty'), `#!/bin/sh
exec "${process.execPath}" "${join(HERE, 'fake-lsp.mjs')}" "${join(base, 'ty.log')}"
`);
writeFileSync(join(repo, '.gitignore'), 'tmp/\n');
writeFileSync(join(repo, 'app.py'), 'a = 1\n');
writeFileSync(join(ex, 'ex.py'), 'x = 1\n');
writeFileSync(join(ex, '.grade', 'solution.py'), 'SECRET = 1\n');
writeFileSync(join(plain, 'ex.py'), 'x = 1\n');
execSync('git init -q -b main && git config user.email t@t && git config user.name t && git add -A && git commit -qm init', { cwd: repo });

const PS = {
  terminal: `${process.pid} 1 pts/3 claude`,
  headless: `${process.pid} 50 ? claude\n50 1 pts/3 claude`,
  missing: `${process.pid} 1 pts/3 node x.mjs`,
};

function fire(event, { sid = 's1', ps = 'terminal', watch, cwd = ex, env = {}, ...extra } = {}) {
  const vars = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config, PATH: `${bin}:${process.env.PATH}`, FAKE_PS: PS[ps], PAIR_PROGRAMMING_DEBUG: '1', ...env };
  delete vars.PAIR_PROGRAMMING_WATCH;
  if (watch !== undefined) vars.PAIR_PROGRAMMING_WATCH = watch;
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: event, session_id: sid, cwd, ...extra }), encoding: 'utf8', env: vars });
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}
const start = (source, opts) => fire('SessionStart', { source, watch: ex, ...opts });
const prompt = (text, opts) => fire('UserPromptSubmit', { prompt: text, ...opts });
const off = (sid) => prompt('/pair-programming off', { sid });

test.after(() => {
  for (const sid of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9']) fire('SessionEnd', { sid });
  rmSync(base, { recursive: true, force: true });
});

test('without the variable a resumed session stays off', () => {
  assert.equal(start('resume', { watch: undefined }), '');
  assert.ok(!existsSync(join(config, 'pair-programming')));
});

test('a resumed session with no saved state turns on for the folder, as a tutor', () => {
  const out = start('resume', { env: { CLAUDE_ENV_FILE: envFile } });
  assert.match(out, /pair-programming is on for .*01-first \(this folder only\)/);
  assert.match(out, /you are their tutor/);
  assert.match(out, /`ty server`: started/);
  assert.equal(readFileSync(envFile, 'utf8'), 'unset PAIR_PROGRAMMING_WATCH\n');
  assert.equal(stateOf('s1').root, ex);
});

test('a gitignored edit arrives; grader files, secrets and edits elsewhere do not', () => {
  appendFileSync(join(ex, 'ex.py'), 'y = 2\n');
  writeFileSync(join(ex, '.grade', 'attempts.jsonl'), 'SECRET\n');
  writeFileSync(join(ex, '.env'), 'SECRET\n');
  mkdirSync(join(ex, '.solution-check-1'));
  writeFileSync(join(ex, '.solution-check-1', 'ex.py'), 'SECRET\n');
  appendFileSync(join(repo, 'app.py'), 'OUTSIDE = 1\n');
  const out = prompt('look');
  assert.match(out, /\+y = 2/);
  assert.match(out, /changed by the user/);
  assert.doesNotMatch(out, /SECRET|OUTSIDE|\.grade|\.env|solution-check/);
  assert.equal(prompt('again'), '');
  writeFileSync(join(ex, '.grade', 'attempts.jsonl'), 'SECRET again\n');
  assert.equal(prompt('only the grader wrote'), '');
});

test('deleting, nested repositories and odd file names are reported', () => {
  const nested = join(ex, 'nested');
  mkdirSync(nested);
  execSync('git init -q', { cwd: nested });
  writeFileSync(join(nested, 'in [x] é.txt'), 'inner\n');
  assert.match(prompt('new'), /\+inner/);
  rmSync(nested, { recursive: true });
  assert.match(prompt('gone'), /-inner/);
});

test("the agent's own edit is absorbed, a subagent's is labelled", () => {
  appendFileSync(join(ex, 'ex.py'), 'own = 1\n');
  const input = { tool_name: 'Edit', tool_input: { file_path: join(ex, 'ex.py') } };
  assert.equal(fire('PostToolUse', input), '');
  assert.equal(prompt('next'), '');
  appendFileSync(join(ex, 'ex.py'), 'sub = 1\n');
  fire('PostToolUse', { ...input, agent_id: 'a1', agent_type: 'Explore' });
  assert.match(prompt('next'), /edited by subagent Explore[\s\S]*\+sub = 1/);
});

test('ty gets settings that include the ignored folder, and errors arrive', () => {
  appendFileSync(join(ex, 'ex.py'), 'BAD\n');
  prompt('changed');
  let out = '';
  for (let i = 0; i < 40 && !out; i++) { pause(100); out = prompt('wait'); }
  assert.match(out, /\+ ex\.py:\d+:1 error bad thing/);
  const src = { 'respect-ignore-files': false, include: [ex.replace(/[^\p{L}\p{N}/._-]/gu, '\\$&')] };
  const log = readFileSync(join(base, 'ty.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.find((m) => m.method === 'initialize').params.initializationOptions, { configuration: { src } });
  assert.deepEqual(log.find((m) => m.id === 'config').result, [{ configuration: { src } }, null]);
});

test('nothing was written to the user repository', () => {
  assert.equal(execSync('git count-objects', { cwd: repo, encoding: 'utf8' }).split(' ')[0], '4');
});

test('compact and resume keep the saved state and its baseline', () => {
  assert.match(start('compact'), /resumed for .*this folder only[\s\S]*tutor/);
  fire('SessionEnd');
  appendFileSync(join(ex, 'ex.py'), 'while_closed = 1\n');
  assert.match(start('resume'), /resumed for[\s\S]*`ty server`: restarted/);
  assert.match(prompt('back'), /\+while_closed = 1/);
});

test('a continued session with a new id takes the state over, baseline included', () => {
  const from = '11111111-1111-4111-8111-111111111111';
  const transcript = join(base, 't.jsonl');
  writeFileSync(transcript, `{"session_id":"${from}"}\n`);
  start('startup', { sid: from });
  appendFileSync(join(ex, 'ex.py'), 'between = 1\n');
  assert.equal(start('resume', { sid: 's8', watch: undefined, ps: 'headless', transcript_path: transcript }), '', 'not by a headless run');
  assert.match(start('resume', { sid: 's8', transcript_path: transcript }), /carried over from session 11111111/);
  assert.match(prompt('x', { sid: 's8' }), /\+between = 1/);
  off(from);
  assert.match(start('resume', { sid: 's9', transcript_path: transcript }), /stays off/);
});

test('off removes the snapshot and the server; resume and compact stay off; /clear turns on', () => {
  const pid = JSON.parse(readFileSync(join(config, 'pair-programming', 'lsp', 's1', 'ty', 'state.json'), 'utf8')).pid;
  assert.match(off('s1'), /is off/);
  assert.ok(!existsSync(snapshotOf('s1')));
  assert.ok(!existsSync(join(config, 'pair-programming', 'lsp', 's1')));
  for (let i = 0; i < 40 && existsSync(`/proc/${pid}`); i++) pause(100);
  assert.throws(() => process.kill(pid, 0));
  assert.match(start('resume'), /stays off/);
  assert.equal(start('compact'), '');
  assert.ok(!existsSync(snapshotOf('s1')));
  assert.match(start('clear'), /is on for/);
  assert.match(start('clear', { sid: 's2' }), /is on for/);
  assert.match(start('startup', { sid: 's3' }), /is on for/);
});

test('a headless or unidentified claude ignores the variable', () => {
  for (const source of ['startup', 'resume', 'clear']) assert.equal(start(source, { sid: 's4', ps: 'headless' }), '');
  assert.match(start('startup', { sid: 's4', ps: 'missing' }), /could not find the claude process/);
  assert.ok(!existsSync(join(config, 'pair-programming', 'sessions', 's4.json')));
});

test('leaked agent variables alone do not block it', () => {
  assert.match(start('startup', { sid: 's4', env: { CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1' } }), /is on for/);
});

test('unusable folders say why and turn nothing on', () => {
  const cases = [
    ['repo/tmp', /not an absolute path/], [join(base, 'nope'), /does not exist/], [join(ex, 'ex.py'), /not a folder/],
    ['/', /whole filesystem/], [home, /home folder/], [base, /home folder/], [join(ex, '.grade'), /grader folder/], [config, /own state/],
  ];
  for (const [watch, why] of cases) {
    assert.match(start('startup', { sid: 's5', watch }), why);
    assert.match(prompt(`/pair-programming on --watch ${watch}`, { sid: 's5' }), watch === 'repo/tmp' ? /does not exist/ : why);
  }
  assert.match(prompt('/pair-programming on --watch', { sid: 's5' }), /needs a folder/);
  assert.ok(!existsSync(join(config, 'pair-programming', 'sessions', 's5.json')));
});

test('by hand: a folder outside any repository, quoted, escaped, relative, or through a link', () => {
  const link = join(base, 'link');
  symlinkSync(plain, link);
  const bash = (command, cwd) => fire('PreToolUse', { sid: 's6', cwd, tool_name: 'Bash', tool_input: { command } });
  for (const out of [
    prompt(`/x:pair-programming on --watch ${plain}`, { sid: 's6' }), bash(`: pair-programming on --watch "${plain}"`),
    bash(`: pair-programming on --watch ${plain.replace(/[^\w/é]/g, '\\$&')}`), bash(': pair-programming on --watch .', plain), bash(`: pair-programming on --watch ${link}`),
  ]) assert.ok(out.includes(`is on for ${plain} (`), out);
  appendFileSync(join(plain, 'ex.py'), 'z = 3\n');
  assert.match(prompt('look', { sid: 's6' }), /\+z = 3/);
});

test('a session saved for the whole repository keeps that scope and still ignores exercises', () => {
  const mine = join(repo, 'teaching-exercises');
  mkdirSync(mine);
  assert.match(prompt('/pair-programming on', { sid: 's7', cwd: repo }), /is on for .*repo \(branch main/);
  assert.match(start('resume', { sid: 's7' }), /resumed for .*branch main[\s\S]*keeps the scope saved/);
  writeFileSync(join(mine, 'ex.py'), 'ignored = 1\n'); // not gitignored, so only the exclusion hides it
  assert.equal(prompt('look', { sid: 's7' }), '');
});

// The real `ps`, with a node process named claude, in and out of a terminal.
test('the terminal check works on real processes', { skip: spawnSync('script', ['--version']).status !== 0 && 'needs util-linux script' }, () => {
  const runner = join(base, 'claude-runner.mjs');
  writeFileSync(runner, `import { spawnSync } from 'node:child_process';
const r = spawnSync(process.execPath, [${JSON.stringify(HOOK)}], { encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: process.argv[2], cwd: '/' }) });
console.log(r.stdout.includes('is on for') ? 'TURNED ON' : 'STAYED OFF');
`);
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config, PAIR_PROGRAMMING_WATCH: ex };
  const run = (sid) => `exec -a claude '${process.execPath}' '${runner}' ${sid}`;
  const inTerminal = spawnSync('script', ['-qec', `bash -c "${run('s5')}"`, '/dev/null'], { env, encoding: 'utf8' });
  assert.match(inTerminal.stdout, /TURNED ON/);
  const nested = spawnSync('setsid', ['-w', 'bash', '-c', run('s4x')], { env, encoding: 'utf8' });
  assert.match(nested.stdout, /STAYED OFF/);
});
