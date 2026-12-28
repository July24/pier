/** What pier checks about a worker by itself: silence (D185), files changed during a run (D186), and
 * the acceptance command (D187). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changesSince, formatRunChanges, parseStatusPaths, readCheckout } from '../src/run-changes.ts';
import { createGitIo } from '../src/subagent-spawn.ts';
import { createVerifier, outputTail } from '../src/verify.ts';
import { buildStallNotice, createActivityTracker, isStalled, parseWorkerActivity } from '../src/worker-activity.ts';
import { subEntry, withCleanup } from './test-utils.ts';

/* ── silence ────────────────────────────────────────────────────── */

test('activity tracker: any event resets the silence; the oldest running tool is named', () => {
  let now = 1_000;
  const tracker = createActivityTracker(() => now);
  tracker.onEvent('tool_execution_start', { toolCallId: 'a', toolName: 'bash', args: { command: 'mvn  test\n -q' } });
  now += 5_000;
  tracker.onEvent('tool_execution_start', { toolCallId: 'b', toolName: 'read', args: { path: 'x.ts' } });
  now += 2_000;
  assert.deepEqual(tracker.read(false), { idleMs: 2_000, tool: { name: 'bash', detail: 'mvn test -q', ageMs: 7_000 }, compacting: false });
  tracker.onEvent('tool_execution_end', { toolCallId: 'a' });
  assert.equal(tracker.read(false).tool?.name, 'read');
  tracker.onSettled(); // an aborted call may never report its end
  now += 1_000;
  assert.deepEqual(tracker.read(true), { idleMs: 1_000, tool: null, compacting: true });
});

test('isStalled: a running tool gets twice the silence, a compaction is never a stall', () => {
  const tool = { name: 'bash', detail: '', ageMs: 0 };
  assert.equal(isStalled({ idleMs: 299, tool: null, compacting: false }, 300), false);
  assert.equal(isStalled({ idleMs: 300, tool: null, compacting: false }, 300), true);
  assert.equal(isStalled({ idleMs: 599, tool, compacting: false }, 300), false);
  assert.equal(isStalled({ idleMs: 600, tool, compacting: false }, 300), true);
  assert.equal(isStalled({ idleMs: 9_999, tool: null, compacting: true }, 300), false);
});

test('parseWorkerActivity: survives JSON, and an older worker\'s answer is no evidence', () => {
  const activity = { idleMs: 5, tool: { name: 'bash', detail: 'ls', ageMs: 9 }, compacting: false };
  assert.deepEqual(parseWorkerActivity(JSON.parse(JSON.stringify(activity))), activity);
  for (const bad of [undefined, null, 'x', {}, { idleMs: 'soon' }]) assert.equal(parseWorkerActivity(bad), null);
});

test('buildStallNotice: names the silent command and the worker to interrupt', () => {
  const text = buildStallNotice({ ref: 'fix@t5', description: 'fix', activity: { idleMs: 720_000, tool: { name: 'bash', detail: 'mvn test', ageMs: 800_000 }, compacting: false } });
  assert.match(text, /agentId: fix@t5/);
  assert.match(text, /bash call has printed nothing for 12 min \(mvn test\)/);
  assert.match(buildStallNotice({ ref: 't5', description: 'fix', activity: { idleMs: 300_000, tool: null, compacting: false } }), /model request has streamed nothing for 5 min/);
});

/* ── files changed during a run ─────────────────────────────────── */

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
const { runGit } = createGitIo();

/** A repository with committed a/b/c/d and, uncommitted before the run: b edited, `old.txt` untracked. */
function repo(root: string): string {
  mkdirSync(join(root, 'sub'), { recursive: true });
  git(root, 'init', '-q');
  for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(root, name), `${name}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  writeFileSync(join(root, 'b'), 'edited before\n');
  writeFileSync(join(root, 'old.txt'), 'before\n');
  return root;
}

test('changesSince: earlier uncommitted work is not blamed on the run', withCleanup(async (cleanup) => {
  const cwd = repo(cleanup.tempDir('changes').path);
  const before = (await readCheckout(join(cwd, 'sub'), runGit))!;
  const none = (await changesSince(before, join(cwd, 'sub'), runGit))!;
  assert.deepEqual(none, { paths: [], headMoved: false, untouched: 2 });
  assert.equal(formatRunChanges(none), 'git: no file changed in this checkout during the run; 2 other uncommitted file(s) were already there');

  writeFileSync(join(cwd, 'a'), 'edited by the run\n');
  writeFileSync(join(cwd, 'sub', '新 文件.txt'), 'new\n');
  rmSync(join(cwd, 'c'));
  git(cwd, 'checkout', '--', 'b'); // throwing away someone's uncommitted edit is a change too
  const changes = (await changesSince(before, cwd, runGit))!;
  assert.deepEqual(changes.paths, ['a', 'b', 'c', 'sub/新 文件.txt']);
  assert.equal(changes.untouched, 1);
  assert.match(formatRunChanges(changes), /4 file\(s\) changed in this checkout during the run \(by anyone working in it\): a, b, c, sub\/新 文件\.txt; 1 other/);
}));

test('changesSince: committed work is still listed, and a second edit of a dirty file counts', withCleanup(async (cleanup) => {
  const cwd = repo(cleanup.tempDir('commits').path);
  const before = (await readCheckout(cwd, runGit))!;
  writeFileSync(join(cwd, 'd'), 'committed by the run\n');
  git(cwd, 'commit', '-qm', 'run', '--', 'd');
  writeFileSync(join(cwd, 'b'), 'edited again, longer\n');
  const changes = (await changesSince(before, cwd, runGit))!;
  assert.deepEqual([changes.paths, changes.headMoved, changes.untouched], [['b', 'd'], true, 1]);
  assert.match(formatRunChanges(changes), /HEAD moved: b, d/);
}));

test('formatRunChanges: long lists are cut', () => {
  const paths = Array.from({ length: 10 }, (_, i) => `f${i}`);
  assert.match(formatRunChanges({ paths, headMoved: false, untouched: 0 }), /10 file\(s\).*f7, \+2 more$/);
});

test('parseStatusPaths: a rename names both files', () => {
  assert.deepEqual(parseStatusPaths(' M a b\0R  new\0old\0?? x\0'), ['a b', 'new', 'old', 'x']);
});

test('worktreeStatLine: with a recorded start only the run counts; without one the line says it covers everything', withCleanup(async (cleanup) => {
  const cwd = repo(cleanup.tempDir('statline').path);
  const io = createGitIo();
  const entry = subEntry({ taskId: 'T', cwd });
  assert.match((await io.worktreeStatLine(entry))!, /^git \(all uncommitted work, older changes included\): 1 file changed/);
  await io.beginRun(entry);
  assert.match((await io.worktreeStatLine(entry))!, /^git: no file changed/);
  const outside = cleanup.tempDir('nogit').path;
  await io.beginRun({ taskId: 'N', cwd: outside });
  assert.equal(await io.worktreeStatLine(subEntry({ taskId: 'N', cwd: outside })), null);
}));

/* ── acceptance command ─────────────────────────────────────────── */

const logPath = (text: string): string | undefined => /Full log: (.+)$/.exec(text)?.[1];

test('verify: exit 0 passes in one line; a failure carries the last output and the full log', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('verify').path;
  writeFileSync(join(cwd, 'marker'), 'here');
  const verify = createVerifier();
  const pass = await verify({ taskId: 'pass', cwd, command: 'cat marker' });
  assert.equal(pass.ok, true);
  assert.match(pass.text, /^Verify PASSED .*exit 0, \d+s\): cat marker$/);

  const fail = await verify({ taskId: 'fail', cwd, command: 'for i in $(seq 1 2000); do echo "line $i"; done; echo boom >&2; exit 3' });
  assert.equal(fail.ok, false);
  assert.match(fail.text, /^Verify FAILED .*exit 3/);
  assert.match(fail.text, /line 2000\nboom\nFull log: /);
  assert.ok(fail.text.length < 3_500, 'only the tail reaches the master');
  const log = logPath(fail.text)!;
  assert.match(readFileSync(log, 'utf8'), /^line 1\n/, 'the log keeps the start');
  rmSync(log);

  const silent = await verify({ taskId: 'silent', cwd, command: 'exit 1' });
  assert.match(silent.text, /It printed nothing\.$/);
  assert.equal(readdirSync(tmpdir()).some((name) => name.startsWith('pier-verify-silent-')), false, 'no empty log is left behind');
}));

test('verify: without a writable temp directory the result still comes back', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('verify-nolog').path;
  const env = cleanup.env();
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) env.set(key, join(cwd, 'missing')); // Windows reads TEMP
  // The pause lets the log stream fail and close long before the command ends.
  const verify = createVerifier();
  const fail = await verify({ taskId: 'nolog', cwd, command: 'echo one; sleep 0.3; echo two; exit 2' });
  assert.match(fail.text, /exit 2[\s\S]*one\ntwo$/);
  assert.doesNotMatch(fail.text, /Full log/);
  assert.equal((await verify({ taskId: 'nolog2', cwd, command: 'sleep 0.3' })).ok, true, 'the next one in the directory is not blocked');
}));

test('verify: a hung command is stopped at the limit, and on abort', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('verify-stop').path;
  const slow = await createVerifier(undefined, 1)({ taskId: 'slow', cwd, command: 'echo started; sleep 30' });
  assert.equal(slow.ok, false);
  assert.match(slow.text, /stopped after 1s/);
  rmSync(logPath(slow.text)!);
  const aborted = await createVerifier()({ taskId: 'aborted', cwd, command: 'sleep 30' }, AbortSignal.timeout(100));
  assert.match(aborted.text, /stopped before it finished/);
}));

test('verify: commands in one directory never overlap, and a failed one does not block the next', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('verify-queue').path;
  const verify = createVerifier();
  const command = 'mkdir lock || exit 9; sleep 0.2; rmdir lock; exit 1';
  const results = await Promise.all(['1', '2', '3'].map((taskId) => verify({ taskId, cwd, command })));
  assert.deepEqual(results.map((r) => /exit (\d)/.exec(r.text)?.[1]), ['1', '1', '1']);
  assert.equal(existsSync(join(cwd, 'lock')), false);
}));

test('outputTail: colors and progress-bar rewrites are dropped', () => {
  assert.equal(outputTail('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\n'), 'red\n100%');
});
