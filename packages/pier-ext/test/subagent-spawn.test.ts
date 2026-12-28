/** Spawn domain: isolate/worktree planning, readiness failures, the spawn tool (piped prompt
 * injection, foreground/background settlement, rollback) and the injectable git adapter. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_EFFICIENCY_CONFIG } from '../src/efficiency-config-core.ts';
import type { CoreClientLike } from '../src/core-client.ts';
import { pipeNameFor, startPipeServer, type PipeRequest } from '../src/pipe-channel.ts';
import { appendHistory, readHistory } from '../src/history-store.ts';
import { preferredHistoryFile } from '../src/storage-layout.ts';
import {
  buildIsolatePreamble, evaluateRelease, formatWorktreeStat, parseWorktreePorcelain, planIsolateWorktree, type SubagentPortBox,
} from '../src/subagent-core.ts';
import { NodeGitAdapter, createSpawner, type GitExecFile } from '../src/subagent-spawn.ts';
import {
  TempHome, fakeCore, fakeWatch, jsonl, mountSubagent, runSubagent, runSubagentRejects, subsSnapshot, terminalInfo, transcriptMessage, type FakePi,
} from './test-utils.ts';

/* ── isolate/worktree planning (pure) ──────────────────────────── */

test('planIsolateWorktree: ascii fold, dedupe suffix, non-ascii fallback', () => {
  const base = planIsolateWorktree({ description: 'Fix Auth Flow!', taskHex: 'a1b2c3', existingPierBranches: new Set() });
  assert.equal(base.slug, 'fix-auth-flow');
  assert.equal(base.branch, 'pier/fix-auth-flow');
  assert.equal(base.worktreeDirName, 'pier-fix-auth-flow');

  const again = planIsolateWorktree({ description: 'Fix Auth Flow!', taskHex: 'a1b2c3', existingPierBranches: new Set(['fix-auth-flow']) });
  assert.equal(again.slug, 'fix-auth-flow-2');
  const third = planIsolateWorktree({
    description: 'Fix Auth Flow!',
    taskHex: 'a1b2c3',
    existingPierBranches: new Set(['fix-auth-flow', 'fix-auth-flow-2']),
  });
  assert.equal(third.slug, 'fix-auth-flow-3');

  const nonAscii = planIsolateWorktree({ description: '纯中文描述', taskHex: 'deadbe', existingPierBranches: new Set() });
  assert.equal(nonAscii.slug, 'task-deadbe');
  assert.equal(nonAscii.worktreeDirName, 'pier-task-deadbe');
  const collided = planIsolateWorktree({ description: '另一个', taskHex: 'deadbe', existingPierBranches: new Set(['task-deadbe']) });
  assert.equal(collided.slug, 'task-deadbe-2');
});

test('buildIsolatePreamble: named path/branch/base plus commit discipline', () => {
  const text = buildIsolatePreamble({ worktreePath: 'C:/wt/pier-x', branch: 'pier/x', baseShort: 'abc1234' });
  assert.match(text, /C:\/wt\/pier-x/);
  assert.match(text, /branch pier\/x/);
  assert.match(text, /base abc1234/);
  assert.match(text, /NEVER push/);
  assert.match(text, /git add -A && git commit/);
  assert.match(text, /Do not touch the main checkout/);
});

test('formatWorktreeStat: isolate rows, lightweight shared-checkout row, null on missing input', () => {
  assert.equal(
    formatWorktreeStat({ branch: 'pier/x', commits: 2, statLine: '3 files changed, 10 insertions(+)', dirtyCount: 0 }),
    'Worktree pier/x: 2 commit(s) since base; 3 files changed, 10 insertions(+); uncommitted: 0 file(s)',
  );
  assert.match(
    formatWorktreeStat({ branch: 'pier/x', commits: 1, statLine: '1 file changed', dirtyCount: 2 })!,
    /uncommitted: 2 file\(s\) \(worker should have committed\)/,
  );
  assert.equal(formatWorktreeStat({ branch: 'pier/x', commits: 1, statLine: null, dirtyCount: 0 }), null);
  assert.equal(formatWorktreeStat({ branch: 'pier/x', commits: 1, statLine: 'x', dirtyCount: null }), null);
  assert.equal(
    formatWorktreeStat({ branch: null, commits: null, statLine: '2 files changed, 5 insertions(+)', dirtyCount: 3 }),
    'git (all uncommitted work, older changes included): 2 files changed, 5 insertions(+); uncommitted: 3 file(s)',
  );
  assert.equal(formatWorktreeStat({ branch: null, commits: null, statLine: null, dirtyCount: 0 }), null);
});

test('evaluateRelease: only merged and clean releases; everything else retains with a reason', () => {
  assert.deepEqual(evaluateRelease({ merged: true, dirtyCount: 0 }), { action: 'release' });
  assert.deepEqual(evaluateRelease({ merged: false, dirtyCount: 0 }), { action: 'retain', reason: 'unmerged' });
  assert.deepEqual(evaluateRelease({ merged: true, dirtyCount: 4 }), { action: 'retain', reason: 'dirty' });
  assert.deepEqual(evaluateRelease({ merged: null, dirtyCount: 0 }), { action: 'retain', reason: 'unknown' });
  assert.deepEqual(evaluateRelease({ merged: true, dirtyCount: null }), { action: 'retain', reason: 'unknown' });
});

test('parseWorktreePorcelain: multi-block POSIX output, Windows CRLF, detached and bare blocks', () => {
  const posix = parseWorktreePorcelain([
    'worktree /home/dev/proj',
    'HEAD 1234567890abcdef',
    'branch refs/heads/master',
    '',
    'worktree /home/dev/.herdr/worktrees/proj/pier-fix-auth',
    'HEAD fedcba0987654321',
    'branch refs/heads/pier/fix-auth',
    '',
    'worktree /Users/Shared/proj2',
    'branch refs/heads/feature/x',
    '',
  ].join('\n'));
  assert.equal(posix.size, 3);
  assert.equal(posix.get('master'), '/home/dev/proj');
  assert.equal(posix.get('pier/fix-auth'), '/home/dev/.herdr/worktrees/proj/pier-fix-auth');

  const windows = parseWorktreePorcelain([
    'worktree F:/herdr-pi',
    'HEAD 1234567890abcdef',
    'branch refs/heads/master',
    '',
    'worktree C:/Users/Some Name/.herdr/worktrees/herdr-pi/pier-d98-iso-x',
    'branch refs/heads/pier/d98-iso-x',
    '',
  ].join('\r\n'));
  assert.equal(windows.size, 2);
  assert.equal(windows.get('pier/d98-iso-x'), 'C:/Users/Some Name/.herdr/worktrees/herdr-pi/pier-d98-iso-x');

  const odd = parseWorktreePorcelain([
    'worktree /repo', 'HEAD abc', 'branch refs/heads/main', '',
    'worktree /tmp/detached-wt', 'HEAD def', 'detached', '',
    'worktree /tmp/bare-repo.git', 'bare', '',
    'worktree /tmp/orphan-block', '',
  ].join('\n'));
  assert.deepEqual([...odd.entries()], [['main', '/repo']]);
});

/* ── readiness failures ─────────────────────────────────────────── */

const spawnerFor = (client: Partial<CoreClientLike>, over: Record<string, unknown> = {}) => createSpawner({
  client: fakeCore(client),
  env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' },
  runtime: { nodePath: '/usr/bin/node', cliPath: '/cli.js', extPath: '/ext.ts' },
  git: { listWorktrees: async () => [], runGit: async () => null, worktreeStatLine: async () => null, beginRun: async () => undefined, invalidateWorktreesCache: () => undefined },
  ...over,
} as Parameters<typeof createSpawner>[0]);

test('waitSubReady: a gone terminal and a live-but-unregistered one are distinguished', async (t) => {
  await t.test('a gone terminal fails fast with its last output instead of waiting out the timeout', async () => {
    const spawner = spawnerFor({
      getTerminal: async () => null,
      read: async () => ({ text: 'TypeError: boom at footer.render', complete: true }),
    });
    const started = Date.now();
    const out = await spawner.waitSubReady('/tmp/pier-a14-nonexistent', 'tA14');
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.message, /exited before its pipe became ready/);
    assert.match(out.message, /TypeError: boom at footer\.render/);
    assert.ok(Date.now() - started < 10_000, 'a gone terminal must not wait for the readiness timeout');
  });

  await t.test('a live terminal that never opened its pipe is alive-but-not-ready, not gone', async () => {
    const terminalId = 'tH';
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'unknown' }),
      read: async () => ({ text: 'booting', complete: true }),
    }, { readinessTimeoutMs: 50 });
    const out = await spawner.waitSubReady('/tmp/pier-unknown-shell', terminalId);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.message, /pipe not ready within/);
    assert.match(out.message, /never registered its pipe/, 'a live terminal means "still booting", not "gone"');
  });
});

/* ── spawn tool: loopback pipe harness ──────────────────────────── */

const SUB_TEXT = 'REPORT: all channel-fee contact points mapped';
const PROMPT = '你在 apnv3-backend 仓库探查渠道费用触点（只读）。输出完整报告。';

interface PipeEnv {
  cwd: string;
  home: TempHome;
  pi: FakePi;
  port: SubagentPortBox;
  frames: PipeRequest[];
  /** Terminals retired after a failed spawn (kill), in call order. */
  retired: string[];
  /** env blocks handed to `terminal.run` in spawn order. */
  spawnEnvs: Array<Record<string, string>>;
  /** `herdr.*` label blocks handed to `terminal.run` in spawn order. */
  spawnLabels: Array<Record<string, string>>;
  /** argv handed to `terminal.run` in spawn order. */
  spawnArgv: string[][];
  /** Uncancellable poll loop: make the children watch's `changed` never resolve, so a row it holds
   *  stays `running` for the rest of the test. */
  parkPollers(): void;
  /** Flipped per subtest: the next prompt frame is answered with an error. */
  rejectPrompt: boolean;
}

/** Mounts the plugin with a loopback pipe server standing in for the worker pane (p2): it records
 * the frames pier sends and answers ok, so the real `pipeRequestTo` path is exercised end to end.
 * `paneSeq` hands out p2, p3, … (one pipe server per id) for multi-worker tests. */
async function withPipeEnv(
  fn: (env: PipeEnv) => Promise<void>,
  opts: { childCwd?: string; paneSeq?: boolean; deps?: Record<string, unknown> } = {},
): Promise<void> {
  const home = new TempHome('pier-spawn-home-');
  const cwd = mkdtempSync(join(tmpdir(), 'pier-spawn-cwd-'));
  const sessionFile = join(cwd, 'sub-session.jsonl');
  let parked = false;
  const env: PipeEnv = {
    cwd, home, pi: undefined as never, port: undefined as never, frames: [], retired: [], spawnEnvs: [], spawnLabels: [], spawnArgv: [],
    parkPollers: () => { parked = true; }, rejectPrompt: false,
  };
  let paneCounter = 0;
  const nextPaneId = (): string => (opts.paneSeq ? `p${2 + paneCounter++}` : 'p2');
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  const ensureServer = (paneId: string): void => {
    const server = startPipeServer(pipeNameFor(opts.childCwd ?? cwd, paneId), async (req) => {
      const isPrompt = req.type === 'prompt' || req.type === 'follow_up';
      if (isPrompt) {
        env.frames.push(req);
        writeFileSync(sessionFile, jsonl(transcriptMessage('assistant', SUB_TEXT, Date.now())));
        if (env.rejectPrompt) return { type: 'error', id: req.id, message: 'sim rejected' };
      }
      return { type: 'ok', id: req.id };
    });
    servers.push(server);
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    server.unref();
  };
  ensureServer('p2');
  if (opts.paneSeq) { ensureServer('p3'); ensureServer('p4'); }
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.once('listening', resolve))));
  const { root, pi, port } = await mountSubagent({
    client: {
      getTerminal: async (id: string) => terminalInfo({
        id,
        labels: ['p2', 'p3', 'p4'].includes(id) ? { 'pier.session': sessionFile } : {},
      }),
      // The poller parks on the children watch: while parked, `changed` never resolves and the
      // snapshot reports the worker as working, so the row stays running with no polling.
      watchChildren: () => fakeWatch({
        terminals: () => ['p2', 'p3', 'p4'].map((id) => terminalInfo({
          id,
          status: parked ? 'working' : 'idle',
          labels: { 'pier.session': sessionFile },
        })),
        park: () => (parked ? new Promise<never>(() => {}) : false),
      }),
      read: async () => ({ text: '', complete: true }),
      run: async (o) => {
        env.spawnEnvs.push(o.env ?? {});
        env.spawnArgv.push([...(o.argv ?? [])]);
        env.spawnLabels.push(o.labels ?? {});
        return terminalInfo({ id: nextPaneId(), cwd: o.cwd, labels: o.labels });
      },
      kill: async (id) => { env.retired.push(id); },
    },
    ...(opts.deps ? { deps: opts.deps } : {}),
  });
  env.pi = pi;
  env.port = port;
  try {
    await fn(env);
  } finally {
    await root.fiber.dispose();
    // Destroying the live connections first: a lingering client would keep close() pending forever.
    for (const sock of sockets) sock.destroy();
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    home.dispose();
  }
}
test('spawn action: piped prompt injection, settlement and rollback', async (t) => {
  await withPipeEnv(async (env) => {
    await t.test('a foreground run injects the prompt once and settles with the closing text', async () => {
      const result = await runSubagent(env.pi, { description: '探查', prompt: PROMPT }, env.cwd);
      const text = result.content[0]!.text;
      assert.ok(!/failed to spawn/.test(text), `no spawn failure: ${text}`);
      assert.match(text, /REPORT: all channel-fee contact points mapped/);
      assert.equal(env.frames.length, 1, 'the prompt is injected exactly once');
      assert.equal((env.frames[0] as { text?: string }).text, PROMPT, 'the whole prompt reaches the worker');
      assert.equal((env.frames[0] as { push?: boolean }).push, false, 'a foreground run does not ask for a settlement push');
      assert.deepEqual(env.port.current?.listRunningSubs() ?? [], [], 'no ghost running row survives the foreground run');
    });

    await t.test('run_in_background returns immediately and keeps the row running', async () => {
      env.parkPollers();
      const result = await runSubagent(env.pi, { description: '后台探查', prompt: PROMPT, run_in_background: true }, env.cwd);
      assert.match(result.content[0]!.text, /^started subagent [a-z0-9-]+@p2 \(task [0-9a-f-]+\)$/);
      assert.equal(result.details?.background, true);
      assert.equal(result.details?.paneId, 'p2');
      assert.equal((env.frames[1] as { push?: boolean }).push, true, 'a background run asks for the settlement push');
      const running = env.port.current?.listRunningSubs() ?? [];
      assert.deepEqual(running.map((s) => s.paneId), ['p2']);
      assert.equal(running[0]!.description, '后台探查');
    });

    await t.test('a rejected prompt injection rolls back the ledger and retires its terminal', async () => {
      env.rejectPrompt = true;
      const text = await runSubagentRejects(env.pi, { description: '探查', prompt: PROMPT }, env.cwd);
      assert.match(text, /failed to spawn/);
      assert.match(text, /sim rejected/);
      assert.deepEqual(env.retired, ['p2'], 'the failed terminal is killed');
      assert.ok(!(env.port.current?.listRunningSubs() ?? []).some((s) => s.paneId === 'p2'), 'no ghost running row in the ledger');
      assert.ok(!subsSnapshot(env.pi)?.subs.some((s) => s.paneId === 'p2'), 'the final snapshot no longer lists the pane');
    });
  });
});

test('spawn env: the worker gets the spawn contract on top of the caller environment', async () => {
  await withPipeEnv(async (env) => {
    await runSubagent(env.pi, { description: '探查', prompt: PROMPT }, env.cwd);
    assert.equal(env.spawnEnvs.length, 1, 'one terminal created for the worker');
    assert.equal('PI_PROGRAM_STATUS' in env.spawnEnvs[0]!, false, 'pier never writes or silences the status source');
    assert.equal(env.spawnEnvs[0]!.PI_HERDR_SUBAGENT, '1');
    // Delegation identity (RFC rfc-delegation-identity §2.1): the worker learns parent/task.
    const delegation = JSON.parse(env.spawnEnvs[0]!.PI_HERDR_DELEGATION ?? 'null') as Record<string, unknown>;
    assert.equal(delegation.parentPaneId, 't0', 'parent terminal is the master terminal');
    assert.equal(delegation.description, '探查');
    assert.equal(typeof delegation.taskId, 'string');
    assert.equal('role' in delegation, false);
    assert.equal(delegation.parentPipe, pipeNameFor(env.cwd, 't0'), 'the worker can dial the master pipe for todo_sync');
    // D140: no `tab` means no placement labels — the app lists it under its parent, not as a pane.
    assert.deepEqual(env.spawnLabels[0], { 'pier.task': delegation.taskId }, 'only the task label GC checks before closing it');
    const execute = env.pi.tools.get('subagent')!.execute!;
    await execute('tc', { description: '探查', prompt: PROMPT, tab: 'research' }, undefined, undefined, { cwd: env.cwd, model: { provider: 'opencode-go', id: 'kimi-k2.7-code' } });
    const argv = env.spawnArgv[1]!;
    assert.deepEqual(argv.slice(argv.indexOf('--provider'), argv.indexOf('--provider') + 4), ['--provider', 'opencode-go', '--model', 'kimi-k2.7-code'], 'the worker runs the master\'s current model');
    assert.equal(env.spawnArgv[0]!.includes('--model'), false, 'no master model known → pi\'s own default');
    assert.equal(env.spawnLabels[1]!['herdr.space'], 'sp0', 'an explicit tab still lands in this terminal\'s space');
    assert.equal(env.spawnLabels[1]!['herdr.tab'], 'tbpier-research', 'the named tab is joined or created');
  });
});

test('spawn/send: the reply pipe is scoped by the master session cwd, not the worker cwd', async () => {
  const other = mkdtempSync(join(tmpdir(), 'pier-spawn-other-'));
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: '跨仓库任务', prompt: PROMPT, run_in_background: true, cwd: other }, env.cwd);
    assert.match(spawned.content[0]!.text, /^started subagent [a-z0-9-]+@p2 /);
    const expected = pipeNameFor(env.cwd, 't0');
    assert.equal((env.frames[0] as { from?: string }).from, expected, 'spawn replies to the master session pipe');
    assert.notEqual((env.frames[0] as { from?: string }).from, pipeNameFor(other, 't0'));

    const sent = await runSubagent(env.pi, { action: 'send', agentId: 'p2', message: 'wrap up and report' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent [a-z0-9-]+@p2/);
    assert.equal((env.frames[1] as { from?: string }).from, expected, 'follow_up replies to the same master pipe');
  }, { childCwd: other });
});

test('send/resume: short prefixes resolve at four characters and report ambiguity or misses', async () => {
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: '后台任务', prompt: PROMPT, run_in_background: true }, env.cwd);
    const fullTaskId = spawned.details?.taskId as string;
    assert.ok(typeof fullTaskId === 'string' && fullTaskId.length >= 8);
    const short8 = fullTaskId.slice(0, 8);
    const short4 = fullTaskId.slice(0, 4);

    const sent8 = await runSubagent(env.pi, { action: 'send', agentId: short8, message: '8-char prefix message' }, env.cwd);
    assert.match(sent8.content[0]!.text, /Message sent to subagent [a-z0-9-]+@p2/);
    assert.equal((env.frames[1] as { text?: string }).text, '8-char prefix message');

    await runSubagent(env.pi, { action: 'send', agentId: short4, message: '4-char prefix message' }, env.cwd);
    assert.equal(env.frames.length, 3);

    assert.match(await runSubagentRejects(env.pi, { action: 'send', agentId: fullTaskId.slice(0, 3), message: 'x' }, env.cwd), /too short \(minimum 4 characters\)/);
    assert.match(await runSubagentRejects(env.pi, { action: 'send', agentId: '00000000', message: 'x' }, env.cwd), /unknown subagent id "00000000"/);

    const live = await runSubagent(env.pi, { action: 'resume', taskId: short8 }, env.cwd);
    assert.match(live.content[0]!.text, /already running as pane/);
    assert.equal(live.details?.taskId, fullTaskId);
    env.port.current?.consumeReply('p2', 'done');
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId: short8 }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    assert.equal(resumed.details?.taskId, fullTaskId, 'resume reports the full taskId');
    assert.match(await runSubagentRejects(env.pi, { action: 'resume', taskId: fullTaskId.slice(0, 3) }, env.cwd), /too short \(minimum 4 characters\)/);
    assert.match(await runSubagentRejects(env.pi, { action: 'resume', taskId: 'ffffffff' }, env.cwd), /no history for task "ffffffff"/);

    // A second generation sharing the prefix makes the four-character prefix ambiguous.
    const ambiguousTaskId = `${short4}9999-0000-1111-2222-333344445555`;
    appendHistory(preferredHistoryFile(env.home.path, env.cwd), {
      taskId: ambiguousTaskId, kind: 'task', paneId: 'p3', tabId: 't0', workspaceId: 'w1', cwd: env.cwd,
      description: '歧义冲突任务', sessionFile: null, launchCommand: ['node', 'cli.js'],
      status: 'settled', createdAt: Date.now() + 10,
    });
    env.port.current?.consumeReply(String(resumed.details?.paneId), 'done');
    const ambiguous = await runSubagentRejects(env.pi, { action: 'resume', taskId: short4 }, env.cwd);
    assert.match(ambiguous, /ambiguous task id/);
    assert.match(ambiguous, new RegExp(fullTaskId));
    assert.match(ambiguous, new RegExp(ambiguousTaskId));
  });
});

test('resume: a task spawned into another checkout is found after it is consumed', async () => {
  const other = mkdtempSync(join(tmpdir(), 'pier-resume-other-'));
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, {
      description: '跨仓库任务', prompt: PROMPT, run_in_background: true, cwd: other,
    }, env.cwd);
    const taskId = spawned.details?.taskId as string;
    const paneId = spawned.details?.paneId as string;
    assert.match(await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd).then((r) => r.content[0]!.text), /already running as pane/);
    env.port.current?.consumeReply(paneId, 'done');
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    assert.equal(resumed.details?.taskId, taskId);
    const row = subsSnapshot(env.pi)?.subs.find((s) => s.taskId === taskId);
    assert.equal(row?.cwd, other, 'revive keeps the checkout the task was spawned into');
  }, { childCwd: other });
});

/* ── D178 worker spend at the plugin surface ────────────────────── */

const usageLine = (input: number) => jsonl({
  type: 'message',
  message: { role: 'assistant', provider: 'anthropic', model: 'opus', usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input / 100 } } },
});

test('usage: a pipe-reply settlement records worker spend and writes the count to registry and ledger', async () => {
  const records: Array<{ input: number; note?: string }> = [];
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'usage task', prompt: PROMPT, run_in_background: true }, env.cwd);
    const taskId = spawned.details?.taskId as string;
    const file = join(env.cwd, 'sub-session.jsonl');
    appendFileSync(file, usageLine(100)); // the fake worker already wrote one closing line
    // index-pipe order on a reply: the worker's session report lands, then the row is consumed.
    env.port.current?.applyReplySession(String(spawned.details?.paneId), file);
    env.port.current?.consumeReply(String(spawned.details?.paneId), 'done');
    assert.deepEqual(records.map((r) => r.input), [100]);
    assert.equal(records[0]!.note, spawned.details?.slug, 'the task slug labels the record');
    const row = subsSnapshot(env.pi)?.subs.find((s) => s.taskId === taskId);
    assert.equal(row?.usageCountedLines, 2);
    const ledger = readHistory(preferredHistoryFile(env.home.path, env.cwd)).filter((h) => h.taskId === taskId).at(-1);
    assert.equal(ledger?.usageCountedLines, 2, 'the ledger carries the count for resume-from-history');
    assert.equal(ledger?.usageCountedFile, file);
  }, { deps: { appendUsage: (r: { usage: { input: number }; note?: string }) => { records.push({ input: r.usage.input, note: r.note }); } } });
});

test('usage: a task resumed from the ledger reports only lines after the ledger count', async () => {
  const records: number[] = [];
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const file = join(env.cwd, 'sub-session.jsonl');
    writeFileSync(file, usageLine(100) + usageLine(40));
    const taskId = 'abcd1234-0000-1111-2222-333344445555';
    appendHistory(preferredHistoryFile(env.home.path, env.cwd), {
      taskId, kind: 'task', paneId: 'p9', tabId: 't0', workspaceId: '', cwd: env.cwd,
      description: 'ledger usage task', sessionFile: file, launchCommand: ['node', 'cli.js'],
      status: 'consumed', createdAt: Date.now(), usageCountedLines: 1, usageCountedFile: file,
    });
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    env.port.current?.consumeReply(String(resumed.details?.paneId), 'done');
    assert.deepEqual(records, [40], 'the 100 counted before the ledger snapshot is not billed again');
  }, { deps: { appendUsage: (r: { usage: { input: number } }) => { records.push(r.usage.input); } } });
});

/* ── D187 acceptance command at the tool surface ───────────────── */

test('spawn verify: the worker is told the command, and a foreground result carries its outcome', async () => {
  const verified: Array<{ cwd: string; command: string }> = [];
  await withPipeEnv(async (env) => {
    const result = await runSubagent(env.pi, { description: 'fix', prompt: PROMPT, verify: ' npm test ' }, env.cwd);
    assert.match((env.frames[0] as { text: string }).text, /^你在[\s\S]*Acceptance check: [\s\S]*\nnpm test\n/);
    assert.match(result.content[0]!.text, /REPORT: all channel-fee contact points mapped\nVerify FAILED: exit 1/);
    assert.equal(result.details?.verified, false);
    assert.deepEqual(verified.map((v) => [v.cwd, v.command]), [[env.cwd, 'npm test']]);

    env.parkPollers();
    const bg = await runSubagent(env.pi, { description: 'bg', prompt: PROMPT, verify: 'npm test', run_in_background: true }, env.cwd);
    const paneId = String(bg.details?.paneId);
    assert.equal(env.port.current?.verifiesOnSettle(paneId), true, 'its poller, not the pipe reply, settles it');
    assert.equal(subsSnapshot(env.pi)?.subs.find((s) => s.paneId === paneId)?.verify, 'npm test', 'survives a master restart');
  }, { deps: { verifier: async (task: { cwd: string; command: string }) => { verified.push(task); return { ok: false, text: 'Verify FAILED: exit 1' }; } } });
});

/* ── isolate at the tool surface ────────────────────────────────── */

test('isolate: a failed launch is a tool error and leaves no worktree or branch behind', async () => {
  const home = new TempHome('pier-iso-home-');
  const cwd = mkdtempSync(join(tmpdir(), 'pier-iso-fail-'));
  const run = (...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  run('init', '-q');
  run('commit', '-qm', 'base', '--allow-empty');
  const { root, pi } = await mountSubagent({ client: { run: async () => { throw new Error('core refused'); } } });
  try {
    const message = await runSubagentRejects(pi, { description: `iso fail ${process.pid}`, prompt: 'x', isolate: true }, cwd);
    assert.match(message, /failed to spawn subagent .*core refused/);
    assert.equal(run('worktree', 'list').trim().split('\n').length, 1);
    assert.equal(run('branch', '--list', 'pier/*').trim(), '');
  } finally {
    await root.fiber.dispose();
    home.dispose();
  }
});

test('isolate: mutually exclusive with cwd, and outside a git repo it fails instead of degrading', async () => {
  const { root, pi } = await mountSubagent({ client: { available: true } });
  try {
    assert.match(
      await runSubagentRejects(pi, { description: 'x', prompt: 'do x', isolate: true, cwd: 'F:/somewhere' }, process.cwd()),
      /`isolate` and `cwd` are mutually exclusive — isolate creates a new worktree, cwd delegates into an existing one/,
    );
    const nonGit = mkdtempSync(join(tmpdir(), 'd98-nogit-'));
    assert.match(
      await runSubagentRejects(pi, { description: 'x', prompt: 'do x', isolate: true }, nonGit),
      /isolate requires a git repository with at least one commit/,
    );
  } finally {
    await root.fiber.dispose();
  }
});

/* ── git adapter (folded from git-adapter.test.ts) ──────────────── */

test('run: prefixes git -C cwd, forwards the timeout, and the wrappers build their own argv', async () => {
  const calls: Array<{ file: string; args: readonly string[]; timeout: number }> = [];
  const exec: GitExecFile = async (file, args, opts) => {
    calls.push({ file, args, timeout: opts.timeout });
    return { stdout: 'ok\n', stderr: '' };
  };
  const result = await new NodeGitAdapter('git', 1234, exec).run('/repo', ['rev-parse', 'HEAD']);
  assert.equal(result.stdout, 'ok\n');
  assert.deepEqual(calls, [{ file: 'git', args: ['-C', '/repo', 'rev-parse', 'HEAD'], timeout: 1234 }]);

  const seen: string[][] = [];
  const git = new NodeGitAdapter('git', 1000, async (_file, args) => { seen.push([...args]); return { stdout: 'out', stderr: '' }; });
  await git.listWorktrees('/wt');
  await git.status('/wt');
  assert.deepEqual(seen[0], ['-C', '/wt', 'worktree', 'list', '--porcelain']);
  assert.deepEqual(seen[1], ['-C', '/wt', 'status', '--short']);
});

const GIT_FAILURES: Array<{ name: string; args: string[]; thrown: () => unknown; expected: RegExp }> = [
  { name: 'Error carrying a code', args: ['status', '--porcelain'], thrown: () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), expected: /^Git status failed: ENOENT/ },
  { name: 'non-Error throw', args: ['diff'], thrown: () => 'boom', expected: /^Git diff failed: boom$/ },
];

test('run: every failure becomes a GitError naming the operation', async () => {
  for (const c of GIT_FAILURES) {
    const exec: GitExecFile = async () => { throw c.thrown(); };
    await assert.rejects(
      () => new NodeGitAdapter('git', 1000, exec).run('/repo', c.args),
      (err: Error) => {
        assert.match(err.message, c.expected, c.name);
        return true;
      },
    );
  }
});

test('slugs: spawn allocates and dedupes; list/send accept slug, slug@paneId, and bare paneId', async () => {
  await withPipeEnv(async (env) => {
    env.parkPollers();
    const first = await runSubagent(env.pi, { description: 'fix auth flow', prompt: PROMPT, run_in_background: true }, env.cwd);
    assert.equal(first.details?.slug, 'fix-auth-flow');
    assert.equal(first.details?.paneId, 'p2');

    const second = await runSubagent(env.pi, { description: 'Fix Auth Flow!', prompt: PROMPT, run_in_background: true }, env.cwd);
    assert.equal(second.details?.slug, 'fix-auth-flow-2', 'a repeated description gets a numbered slug');
    assert.equal(second.details?.paneId, 'p3');

    const listed = await runSubagent(env.pi, { action: 'list' }, env.cwd);
    const text = listed.content[0]!.text as string;
    assert.match(text, /fix-auth-flow@p2/, 'list prints slug@paneId');
    assert.match(text, /fix-auth-flow-2@p3/);

    // Bare slug, combined ref, and bare paneId all resolve to the SAME worker.
    for (const ref of ['fix-auth-flow', `fix-auth-flow@p2`, 'p2']) {
      env.frames.length = 0;
      const sent = await runSubagent(env.pi, { action: 'send', agentId: ref, message: `ping ${ref}` }, env.cwd);
      assert.match(sent.content[0]!.text, /Message sent to subagent fix-auth-flow@p2/, `ref "${ref}" resolves`);
      assert.equal((env.frames[0] as { text?: string }).text, `ping ${ref}`);
    }
    // A stale combined ref (revived row changed its paneId) still resolves through the slug part.
    const stale = await runSubagent(env.pi, { action: 'send', agentId: 'fix-auth-flow@pOld', message: 'still me' }, env.cwd);
    assert.match(stale.content[0]!.text, /Message sent to subagent fix-auth-flow@p2/);
  }, { paneSeq: true });
});

/* ── D159 spawn model routing ──────────────────────────────────── */

const ROUTING_POOL = [
  { id: 'magpie/remote-magpie/claude/claude-opus-5-5', tier: 'heavy' as const, description: 'hard work' },
  { id: 'magpie/cloudflareaigateway/claude-sonnet-5-5', tier: 'balanced' as const, description: 'single fixes' },
  { id: 'magpie/mistral/deepseek-v4-1-flash-1017', tier: 'cheap' as const, description: 'mechanical steps', efforts: ['max' as const] },
];

function routingDeps(answer: (request: { questions: Record<string, unknown> }) => unknown, asked: unknown[], enriched: unknown[] = []): Record<string, unknown> {
  return {
    routing: {
      getConfig: () => ({ ...DEFAULT_EFFICIENCY_CONFIG.routing, enabled: true, spawnModels: ROUTING_POOL }),
      getMinConfidence: () => 0.6,
      jev: {
        available: true,
        ask: async (request: { questions: Record<string, unknown> }, meta: { enrich?: (o: { ok: boolean; answers: unknown }) => unknown }) => {
          asked.push(request);
          const answers = answer(request);
          if (!answers) {
            meta.enrich?.({ ok: false, answers: null });
            return { ok: false, reason: 'timeout', latencyMs: 2000 };
          }
          enriched.push(meta.enrich?.({ ok: true, answers }));
          return { ok: true, answers, model: 'jev-1.13.0', usage: {}, latencyMs: 5 };
        },
      },
    },
  };
}

const MASTER_CTX = (cwd: string) => ({ cwd, model: { provider: 'opencode-go', id: 'kimi-k2.7-code' } });
const flagValue = (argv: readonly string[], flag: string): string | undefined => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);

test('spawn routing: jev picks the pool model, the pool pins its effort, and the result names the route', async () => {
  const asked: unknown[] = [];
  const deps = routingDeps(() => ({
    model: { type: 'choice', choice: 'magpie/mistral/deepseek-v4-1-flash-1017', probabilities: {}, confidence: 0.98 },
    difficulty: { type: 'score', score: 0.3, probabilities: {}, confidence: 0.95 },
  }), asked);
  await withPipeEnv(async (env) => {
    const execute = env.pi.tools.get('subagent')!.execute!;
    const result = await execute('tc', { description: 'rename', prompt: PROMPT }, undefined, undefined, MASTER_CTX(env.cwd)) as { content: Array<{ text: string }> };
    const argv = env.spawnArgv[0]!;
    assert.equal(flagValue(argv, '--provider'), 'magpie');
    assert.equal(flagValue(argv, '--model'), 'mistral/deepseek-v4-1-flash-1017');
    assert.equal(flagValue(argv, '--thinking'), 'max', 'low difficulty maps to low, then the max-only pool entry pins max');
    assert.match(result.content[0]!.text, /model deepseek-v4-1-flash-1017 · thinking max · via jev/);
    assert.equal(asked.length, 1);
  }, { deps });
});

test('spawn routing: a failed jev ask runs the master model exactly as before', async () => {
  const deps = routingDeps(() => null, []);
  await withPipeEnv(async (env) => {
    const execute = env.pi.tools.get('subagent')!.execute!;
    const result = await execute('tc', { description: 'fix', prompt: PROMPT }, undefined, undefined, MASTER_CTX(env.cwd)) as { content: Array<{ text: string }> };
    const argv = env.spawnArgv[0]!;
    assert.equal(flagValue(argv, '--model'), 'kimi-k2.7-code');
    assert.equal(argv.includes('--thinking'), false);
    assert.match(result.content[0]!.text, /routing fell back \(jev timeout\)/);
  }, { deps });
});

const MASTER_MEDIUM_CTX = (cwd: string) => ({ ...MASTER_CTX(cwd), thinkingLevel: 'medium' });

test('spawn routing: a fallback launch inherits the master thinking level instead of pi\'s default', async () => {
  const enriched: unknown[] = [];
  const deps = routingDeps(() => ({
    model: { type: 'choice', choice: 'openai/gpt-6', probabilities: {}, confidence: 0.9 },
    difficulty: { type: 'score', score: 3.5, probabilities: {}, confidence: 0.95 },
  }), [], enriched);
  await withPipeEnv(async (env) => {
    const execute = env.pi.tools.get('subagent')!.execute!;
    const result = await execute('tc', { description: 'fix', prompt: PROMPT }, undefined, undefined, MASTER_MEDIUM_CTX(env.cwd)) as { content: Array<{ text: string }> };
    const argv = env.spawnArgv[0]!;
    assert.equal(flagValue(argv, '--model'), 'kimi-k2.7-code');
    assert.equal(flagValue(argv, '--thinking'), 'medium');
    assert.match(result.content[0]!.text, /thinking medium \(master\) · routing fell back \(jev answer unusable: model pick openai\/gpt-6 is not in the pool\)/);
    assert.deepEqual(enriched, [{ route: null, unusableReason: 'model pick openai/gpt-6 is not in the pool' }]);

    await execute('tc', { description: 'review', prompt: PROMPT, model: 'claude-opus-5-5' }, undefined, undefined, MASTER_MEDIUM_CTX(env.cwd));
    assert.equal(flagValue(env.spawnArgv[1]!, '--model'), 'remote-magpie/claude/claude-opus-5-5');
    assert.equal(flagValue(env.spawnArgv[1]!, '--thinking'), 'high', 'a pinned pool model takes its routed effort, not the master level');
  }, { deps });
});

test('spawn routing off: no effort inherits the master level; an explicit effort wins', async () => {
  await withPipeEnv(async (env) => {
    const execute = env.pi.tools.get('subagent')!.execute!;
    const ctx = { ...MASTER_CTX(env.cwd), thinkingLevel: 'low' };
    const result = await execute('tc', { description: 'fix', prompt: PROMPT }, undefined, undefined, ctx) as { content: Array<{ text: string }> };
    assert.equal(flagValue(env.spawnArgv[0]!, '--model'), 'kimi-k2.7-code');
    assert.equal(flagValue(env.spawnArgv[0]!, '--thinking'), 'low');
    assert.match(result.content[0]!.text, /thinking low \(master\)/);

    await execute('tc', { description: 'fix2', prompt: PROMPT, effort: 'high' }, undefined, undefined, ctx);
    assert.equal(flagValue(env.spawnArgv[1]!, '--thinking'), 'high');
  });
});

test('spawn routing: explicit model/effort skip jev; out-of-pool and disallowed values fail before any terminal', async () => {
  const asked: unknown[] = [];
  const deps = routingDeps(() => null, asked);
  await withPipeEnv(async (env) => {
    const execute = env.pi.tools.get('subagent')!.execute!;
    await execute('tc', { description: 'review', prompt: PROMPT, model: 'claude-opus-5-5', effort: 'xhigh' }, undefined, undefined, MASTER_CTX(env.cwd));
    assert.equal(flagValue(env.spawnArgv[0]!, '--model'), 'remote-magpie/claude/claude-opus-5-5');
    assert.equal(flagValue(env.spawnArgv[0]!, '--thinking'), 'xhigh');
    assert.equal(asked.length, 0, 'both fields fixed → no jev ask');

    const rejects = async (params: Record<string, unknown>): Promise<string> => {
      try {
        await execute('tc', { description: 'x', prompt: PROMPT, ...params }, undefined, undefined, MASTER_CTX(env.cwd));
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected the spawn to be rejected');
    };
    assert.match(await rejects({ model: 'gpt-6' }), /not in the model pool/);
    assert.match(await rejects({ model: 'deepseek-v4-1-flash-1017', effort: 'low' }), /not allowed .* \(allowed: max\)/);
    assert.equal(env.spawnArgv.length, 1, 'rejected spawns create no terminal');
  }, { deps });
});
