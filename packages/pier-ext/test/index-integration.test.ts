/**
 * index.ts composition root: process-mode mounting, the ask-gate status report, and the session
 * lifecycle (notice buffering, session-object pruning, todo folding on resume).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import pier from '../src/index.ts';
import { pipeNameFor, pipeRequestTo, startPipeServer, type PipeRequest } from '../src/pipe-channel.ts';
import { sessionDirName } from '../src/storage-layout.ts';
import { fakePi, fire, jsonl, subEntry, transcriptMessage, withCleanup, type CleanupContext, type FakePi } from './test-utils.ts';
import { readWorkerMarker, writeWorkerMarker } from '../src/worker-marker.ts';

type IndexMode = 'worker' | 'core-worker' | 'bare' | 'master';

/** OSC 7501 sequences pier writes itself (captured, never forwarded): status belongs to pi's reporter, so none. */
const statusWrites: string[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
  if (typeof chunk === 'string' && chunk.startsWith('\x1b]7501;')) {
    statusWrites.push(chunk);
    return true;
  }
  return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

/**
 * Boots the real composition root on one process-mode branch. `extra` lands on top of the mode
 * baseline (`undefined` deletes), so a test names only the variables it cares about.
 */
async function mountIndex(
  cleanup: CleanupContext,
  mode: IndexMode,
  extra: Record<string, string | undefined> = {},
): Promise<FakePi> {
  const env = cleanup.env();
  for (const key of ['PI_HERDR_SUBAGENT', 'HC_TERMINAL_SOCKET', 'HC_TERMINAL_ID']) {
    env.delete(key);
  }
  if (mode === 'worker' || mode === 'core-worker') env.set('PI_HERDR_SUBAGENT', '1');
  if (mode === 'master' || mode === 'core-worker') {
    env.set('HC_TERMINAL_SOCKET', '/tmp/pier-test-core.sock');
    env.set('HC_TERMINAL_ID', mode === 'master' ? 't1' : 't2');
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) env.delete(key);
    else env.set(key, value);
  }
  statusWrites.length = 0;
  const pi = fakePi();
  await pier(pi as never);
  return pi;
}

/** Mounts a worker inside a core terminal and returns the registered ask tool's execute. */
async function workerAsk(cleanup: CleanupContext) {
  const pi = await mountIndex(cleanup, 'core-worker');
  const exec = pi.tools.get('ask_user_question')?.execute;
  assert.ok(exec, 'ask_user_question must be registered');
  return { pi, exec };
}

/** A `ui` whose `ui.custom` records the options of every dialog it opens and answers `Redis`. */
function recordingDialogUi() {
  const opened: unknown[] = [];
  const ui = {
    input: async () => { throw new Error('typed prompt must not run when ui.custom answers'); },
    custom: async (_factory: unknown, options?: unknown) => {
      opened.push(options);
      return { kind: 'selected', labels: ['Redis'] };
    },
  };
  return { ui, opened };
}

/* ── mount surface per process mode ─────────────────────────────── */

test('index mount surface: worker and bare pi stay todo-only', async (t) => {
  for (const mode of ['worker', 'bare'] as const) await t.test(mode, withCleanup(async (cleanup) => {
    const pi = await mountIndex(cleanup, mode);
    assert.ok(pi.tools.has('todo_write'), `${mode} mounts todo_write`);
    assert.ok(pi.tools.has('ask_user_question'), 'common tool still registered');
    for (const tool of ['subagent', 'terminal', 'list_agents', 'terminal_open']) assert.ok(!pi.tools.has(tool), `${mode} must not register ${tool}`);
    assert.ok(pi.commands.has('todos'));
    assert.ok(!pi.commands.has('locks'), 'write locks need a core terminal');
    assert.ok(!pi.commands.has('dashboard'), '/dashboard is gone');

    // A full session lifecycle must not throw, and outside a core terminal nothing is reported.
    const ctx = { sessionManager: { getBranch: () => [] } };
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    await fire(pi, 'turn_start');
    await fire(pi, 'tool_execution_start', { toolCallId: 'c1', toolName: 'read' });
    await fire(pi, 'tool_execution_end', { toolCallId: 'c1' });
    await fire(pi, 'agent_settled', {}, ctx);
    await fire(pi, 'session_shutdown');
    assert.deepEqual(statusWrites, [], `${mode} never writes a status report`);
  }));
});

test('index core master: mounts subagent + terminal + locks + /pier-tree', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'master');
  for (const tool of ['todo_write', 'subagent', 'terminal']) assert.ok(pi.tools.has(tool), `core master mounts ${tool}`);
  for (const command of ['todos', 'locks', 'pier-tree']) assert.ok(pi.commands.has(command), `core master mounts /${command}`);
  assert.ok(!pi.commands.has('dashboard'), '/dashboard is gone');
  await fire(pi, 'session_shutdown');
}));

/* ── ask gate: pi ≥ 1.5 reports ui.custom dialogs as blocked; pier writes no status ── */

test('ask_user_question opens every dialog as blocked kind=question for pi\'s reporter and writes no status itself', withCleanup(async (cleanup) => {
  const { exec } = await workerAsk(cleanup);
  const { ui, opened } = recordingDialogUi();
  const result = await exec!({}, {
    questions: [
      { question: 'Cache?', options: [{ label: 'Redis', description: 'mem' }, { label: 'Memcached', description: 'dist' }] },
      { question: 'Store?', options: [{ label: 'Redis', description: 'mem' }, { label: 'Postgres', description: 'rel' }] },
    ],
  }, undefined, undefined, { ui }) as { content: Array<{ text: string }> };
  assert.match(result.content[0]?.text ?? '', /"Store\?"="Redis"/);
  assert.deepEqual(opened, [
    { blocked: { kind: 'question', message: 'Cache?' } },
    { blocked: { kind: 'question', message: 'Store?' } },
  ]);
  assert.deepEqual(statusWrites, [], 'status is pi\'s alone: no second OSC 7501 writer');
}));

test('ask_user_question rejections never open a dialog', async (t) => {
  const CASES: Array<[string, Record<string, unknown>, string]> = [
    ['empty question', { question: '   ' }, 'empty_question'],
    ['reserved Other', { question: 'Which database?', options: [{ label: 'Redis', description: 'mem' }, { label: 'Other', description: 'typed' }] }, 'reserved_label'],
  ];
  for (const [name, params, error] of CASES) await t.test(name, withCleanup(async (cleanup) => {
    const { exec } = await workerAsk(cleanup);
    const { ui, opened } = recordingDialogUi();
    const result = await exec!({}, params, undefined, undefined, { ui }) as { details: { error?: string } };
    assert.equal(result.details.error, error);
    assert.deepEqual(opened, []);
  }));
});

/* ── session lifecycle ──────────────────────────────────────────── */

test('index session lifecycle: derives the session object root and prunes it on shutdown', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: undefined, PI_SESSION_ID: undefined });
  const sessionDir = cleanup.tempDir('index-prune').path;

  const sessionId = 'sess_idx_prune';
  const dirs = ['observation-pack', 'evidence-preserving-reducer'].map((plane) => join(sessionDir, 'herdr-pi', sessionId, plane, 'objects'));
  // One file above the default cap (300) per directory, so the shutdown prune must act.
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 301; i++) await writeFile(join(dir, `f${i}.txt`), `content ${i}`);
  }

  const ctx = { sessionManager: { getSessionDir: () => sessionDir, getSessionId: () => sessionId, getBranch: () => [] } };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  await fire(pi, 'session_shutdown');

  for (const dir of dirs) {
    const files = await readdir(dir);
    assert.equal(files.length, 300, `${dir} must be pruned to the default cap on shutdown`);
  }
}));

test('index: /pier-config reports configuration and hands a guided change to the agent', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker');

  assert.ok(pi.commands.has('pier-config'), 'D104 command is registered');
  assert.equal(pi.commands.has('efficiency'), false, '/efficiency was superseded by /pier-config (not yet released)');

  const notes: Array<{ text: string; level?: string }> = [];
  const cwd = cleanup.tempDir('pier-config-ws').path;
  const ctx = { cwd, ui: { notify: (text: string, level?: string) => { notes.push({ text, level }); } }, isProjectTrusted: () => false };
  const run = pi.commands.get('pier-config')!.handler as (...a: unknown[]) => Promise<void>;
  /** Runs the command and returns the notify text it produced. */
  const runNotes = async (args: string) => { notes.length = 0; await run(args, ctx); return notes.map((n) => n.text).join('\n'); };

  const showOutput = await runNotes('show efficiency');
  for (const re of [/efficiency — Efficiency mechanisms/, /observationPack\.enabled = /, /evidencePreservingReducer\.timeoutMs = /]) {
    assert.match(showOutput, re);
  }

  assert.match(await runNotes('show bogus'), /unknown plane "bogus"/);
  assert.equal(notes[0]?.level, 'warning');

  assert.match(await runNotes('check'), /pier config check \(workspace trusted: false\)/);

  assert.match(await runNotes('doc'), /config report written:/);
  assert.equal(existsSync(join(cwd, '.pi-herdr', 'config-report.md')), true, 'report file is written into the workspace');

  assert.match(await runNotes(''), /asking the agent to guide the change/);
  assert.equal(pi.sent.length, 1, 'bare invocation injects exactly one guidance message');
  const injected = pi.sent[0]!.msg;
  assert.equal(injected.customType, 'pi-herdr.config-guide');
  assert.equal(injected.display, false);
  assert.match(String(injected.content), /^\[PIER-CONFIG\]/);
  assert.deepEqual(pi.sent[0]!.opts, { triggerTurn: true });
}));

test('index: a prompt after the cache expired is held for a compaction, and a second one cannot overtake it', withCleanup(async (cleanup) => {
  const home = cleanup.tempDir('pier-cold').path;
  await mkdir(join(home, '.pi-herdr'), { recursive: true });
  await writeFile(join(home, '.pi-herdr', 'config.json'), JSON.stringify({
    version: 1, onlineContextCompact: { enabled: true, summaryModel: 'gw/haiku' },
    routing: { enabled: true, spawnModels: [{ id: 'gw/gone', tier: 'heavy', description: 'x' }, { id: 'gw/haiku', tier: 'cheap', description: 'y' }] },
  }));
  const pi = await mountIndex(cleanup, 'bare');
  const text = 'long log content exceeding the threshold...\n'.repeat(200);
  const branch: unknown[] = Array.from({ length: 25 }, (_, i) => ({
    type: 'message', id: `m${i}`, parentId: i ? `m${i - 1}` : null, message: { role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text }] },
  }));
  branch.push({
    type: 'message', id: 'last', parentId: 'm24', timestamp: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    message: { role: 'assistant', content: [], model: 'opus', usage: { input: 1, cacheRead: 298_000, cacheWrite: 2000, cacheWrite1h: 2000 } },
  });
  const compactions: Array<{ onComplete: (r: unknown) => void }> = [];
  const compacting = Promise.withResolvers<void>();
  const warnings: string[] = [];
  const ctx = {
    cwd: home, isProjectTrusted: () => true, hasUI: true, ui: { notify: (m: string) => { warnings.push(m); }, setWidget: () => undefined },
    model: { id: 'opus', provider: 'gw', contextWindow: 1_000_000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
    modelRegistry: { find: (_provider: string, id: string) => (id === 'haiku' ? { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } } : undefined) }, isIdle: () => true, hasPendingMessages: () => false, getSystemPrompt: () => '',
    getContextUsage: () => ({ tokens: 300_000, contextWindow: 1_000_000 }),
    sessionManager: { getBranch: () => branch }, compact: (o: { onComplete: (r: unknown) => void }) => { compactions.push(o); compacting.resolve(); },
  };
  await fire(pi, 'session_start', { reason: 'resume' }, ctx);
  assert.match(warnings.join('\n'), /skips models pi does not know: gw\/gone/);

  const order: string[] = [];
  const prompt = fire(pi, 'input', { text: 'go on', source: 'interactive' }, ctx).then(() => { order.push('held'); });
  await compacting.promise;
  assert.equal(order.length, 0);
  compactions[0]!.onComplete({ summary: 'ok', estimatedTokensAfter: 60_000 });
  const second = fire(pi, 'input', { text: 'and this', source: 'interactive', streamingBehavior: 'steer' }, ctx).then(() => order.push('second'));
  await prompt;
  await nextTick(); // drains every microtask the second message could have run on
  assert.deepEqual(order, ['held'], 'the second message waits for the held prompt to start its run');
  await fire(pi, 'before_agent_start', {}, ctx);
  await second;
  assert.deepEqual(order, ['held', 'second']);
  assert.equal(compactions.length, 1);
  await fire(pi, 'session_shutdown');
}));

test('index: turn_start resets lastStopReason (A11) so a stale abort cannot swallow the next settlement', withCleanup(async (cleanup) => {
  const paneId = 'p_a11_test';
  const pi = await mountIndex(cleanup, 'master', { HC_TERMINAL_SOCKET: '/tmp/pier-test-sock-a11', HC_TERMINAL_ID: paneId });
  const cwd = cleanup.tempDir('pier-a11-ws').path;
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };

  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);

    // Turn 1 was aborted by the user (ESC), so the abort latch is set on purpose: a child settling
    // right after must NOT wake the agent (D92).
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'aborted' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);

    // Turn 2 ends without a stopReason (the narrow window A11 is about): pre-fix the stale
    // "aborted" survives and the notice arriving in the settle gap is buffered forever.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', {}, ctx);
    const res = await pipeRequestTo(cwd, paneId, { type: 'reply', id: 'r-a11', paneId: 'p_child', text: 'child finished', sessionFile: null });
    assert.equal(res.type, 'ok');
    assert.equal(pi.userSent.length, 0, 'a notice arriving mid-settle is buffered, not injected');

    await fire(pi, 'agent_settled', {}, ctx);
    assert.equal(pi.userSent.length, 1, 'the buffered notice must reach the user when the turn settles');
    assert.match(pi.userSent[0]!.content, /child finished/);
    assert.deepEqual(pi.userSent[0]!.opts, { deliverAs: 'followUp', triggerTurn: true });
  } finally {
    await fire(pi, 'session_shutdown'); // close the pipe server even when an assertion fails
  }
}));

test('index: before_agent_start marks the run busy so settlement notices enter the D92 buffer', withCleanup(async (cleanup) => {
  const paneId = 'p_busy_start';
  const pi = await mountIndex(cleanup, 'master', { HC_TERMINAL_SOCKET: '/tmp/pier-test-sock-busy', HC_TERMINAL_ID: paneId });
  const cwd = cleanup.tempDir('pier-busy-ws').path;
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };
  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    // pi 1.2 counts the run as busy here, before turn_start fires.
    await fire(pi, 'before_agent_start', { messageType: 'user', prompt: 'start', systemPromptOptions: { sections: {} } });
    const res = await pipeRequestTo(cwd, paneId, { type: 'reply', id: 'r-busy-start', paneId: 'p_child', text: 'child finished', sessionFile: null });
    assert.equal(res.type, 'ok');
    assert.equal(pi.userSent.length, 0, 'a notice arriving during the start window is buffered');
    await fire(pi, 'agent_settled', {}, ctx);
    assert.equal(pi.userSent.length, 1, 'the buffered notice flushes once the run settles');
  } finally {
    await fire(pi, 'session_shutdown');
  }
}));

test('settle fast-path (D49): an aborted settle keeps the machine request armed; the genuine settle pushes the reply', withCleanup(async (cleanup) => {
  const childPane = 'p_settle_child';
  // Own transcript under the temp agent home so the genuine settle finds its closing text.
  const home = cleanup.tempDir('pier-settle-home').path;
  const cwd = cleanup.tempDir('pier-settle-ws').path;
  const parentCwd = cleanup.tempDir('pier-settle-parent').path;
  const pi = await mountIndex(cleanup, 'master', {
    HC_TERMINAL_SOCKET: '/tmp/pier-test-sock-settle',
    HC_TERMINAL_ID: childPane,
    PI_CODING_AGENT_DIR: home,
    PI_SESSION_FILE: 'smoke-sess-0001',
  });
  const ctx = { cwd, sessionManager: { getBranch: () => [] }, isIdle: () => true };
  const replies: PipeRequest[] = [];
  const replyArrived = Promise.withResolvers<void>();
  const parent = startPipeServer(pipeNameFor(parentCwd, 'p_settle_parent'), (req) => {
    replies.push(req);
    replyArrived.resolve();
    return Promise.resolve({ type: 'ok', id: req.id });
  });

  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    const prompted = await pipeRequestTo(cwd, childPane, {
      type: 'prompt', id: 'prompt-smoke', text: 'go', from: pipeNameFor(parentCwd, 'p_settle_parent'), push: true,
    });
    assert.equal(prompted.type, 'ok');

    // The run "settles" on an abort (user ESC here; OCC's abort lands on the same guard via
    // intentionalAbort/compactionInFlight): pre-fix this consumed the request with a null-text
    // reply, so the worker's real closing message could never be delivered.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'aborted' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);
    assert.equal(replies.length, 0, 'an aborted settle must not answer the machine request');

    // A provider error is retried by pi: it is not a settlement either, and answering would consume
    // the one-shot request with a null-text reply before the retry delivers the real closing message.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'error' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);
    assert.equal(replies.length, 0, 'an error stop must keep the machine request armed');

    // The continuation run genuinely settles: the still-armed request now carries the real text.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    const sessDir = join(home, 'sessions', sessionDirName(process.cwd()));
    await mkdir(sessDir, { recursive: true });
    await writeFile(
      join(sessDir, '2026-09-22T00-00-00-000Z_smoke-sess-0001.jsonl'),
      jsonl(
        { type: 'session', id: 'smoke-sess-0001' },
        transcriptMessage('assistant', '服务已停、环境干净；报告全文写入 /tmp/report.md', Date.now() + 1000),
      ),
    );
    await fire(pi, 'agent_settled', {}, ctx);
    // pushSettleReply is fire-and-forget, and the reply crosses a real unix socket: await the
    // arrival signal with a deadline (deterministic time control cannot cross a socket).
    const deadline = setTimeout(() => replyArrived.reject(new Error('settle reply did not arrive within 2s')), 2000);
    deadline.unref?.();
    await replyArrived.promise;
    clearTimeout(deadline);
    assert.equal(replies.length, 1, 'exactly one settle reply, from the genuine settle');
    const reply = replies[0]!;
    assert.ok(reply.type === 'reply', `expected a reply, got ${reply.type}`);
    assert.equal(reply.id, 'prompt-smoke');
    assert.match(reply.text ?? '', /报告全文写入/);
    assert.equal(reply.paneId, childPane);
  } finally {
    parent.close();
    await fire(pi, 'session_shutdown'); // close the child's pipe server even when an assertion fails
  }
}));

test('P2-5: resume (session_start) folds todos from branch — kill+resume no longer starts empty', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'bare');

  // A branch carrying the last todo_write toolResult snapshot (the fold source).
  const items = [
    { content: 'Fix bug 19801 in isolated worktree', status: 'completed' },
    { content: 'Push to origin + update ZenTao', status: 'pending' },
  ];
  const branch = [{ type: 'message', message: { role: 'toolResult', toolName: 'todo_write', details: { 'pi-herdr.todo': { version: 1, items } } } }];
  await fire(pi, 'session_start', { reason: 'resume' }, { sessionManager: { getBranch: () => branch } });

  const notified: string[] = [];
  const todosHandler = pi.commands.get('todos')?.handler;
  assert.ok(todosHandler, 'todos command registered');
  await todosHandler([], { ui: { notify: (t: string) => { notified.push(t); } } });
  const out = notified.join('\n');
  assert.match(out, /Fix bug 19801 in isolated worktree/, `fold must restore items, got: ${out}`);
  assert.match(out, /Push to origin \+ update ZenTao/);
  assert.doesNotMatch(out, /todo list is empty/);

  await fire(pi, 'session_shutdown');
}));

test('OCC end-to-end: the intentional abort settles into ctx.compact (not swallowed by the abort gate)', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'bare', { HOME: cleanup.tempDir('pier-occ-home').path });
  const cwd = cleanup.tempDir('pier-occ-ws').path;
  await mkdir(join(cwd, '.pi-herdr'), { recursive: true });
  await writeFile(join(cwd, '.pi-herdr', 'config.json'), JSON.stringify({ version: 1, onlineContextCompact: { enabled: true } }));

  // 25 long messages: enough history for pi's native compaction to cut (nativeCompactionFeasible).
  const branch = Array.from({ length: 25 }, (_, i) => ({
    type: 'message', id: `m${i}`, parentId: i > 0 ? `m${i - 1}` : null,
    message: { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: 'log line\n'.repeat(2000) }] },
  }));
  let aborts = 0;
  const compacts: unknown[] = [];
  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    // Near the window: window protection selects a compaction regardless of pacing samples.
    getContextUsage: () => ({ tokens: 125_000, contextWindow: 128_000 }),
    getSystemPrompt: () => '',
    hasPendingMessages: () => false,
    isIdle: () => true,
    sessionManager: { getBranch: () => branch, getSessionDir: () => undefined, getSessionId: () => 'occ' },
    abort: () => { aborts++; },
    compact: (opts: unknown) => { compacts.push(opts); },
  };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  await fire(pi, 'turn_start');
  await fire(pi, 'before_provider_request', {}, ctx);
  const todoWrite = pi.tools.get('todo_write')!.execute!;
  await todoWrite('c1', { todos: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] }, undefined, undefined, ctx);
  await todoWrite('c2', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] }, undefined, undefined, ctx);
  await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'toolUse' } }, ctx);
  assert.equal(aborts, 1, 'the boundary turn is aborted on purpose');
  // pi checks the signal only inside the next request: the aborted run still opens a turn first,
  // and that request fails as an 'error' stop ("This operation was aborted").
  await fire(pi, 'turn_start');
  await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'error' } }, ctx);
  await fire(pi, 'agent_settled', {}, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(compacts.length, 1, 'the settled OCC abort must reach ctx.compact');
  await fire(pi, 'session_shutdown');
}));

test('/new: a fresh session does not inherit the previous session\'s todos', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'bare');
  const items = [{ content: 'Old session task', status: 'pending' }];
  const branch = [{ type: 'message', message: { role: 'toolResult', toolName: 'todo_write', details: { 'pi-herdr.todo': { version: 1, items } } } }];
  await fire(pi, 'session_start', { reason: 'resume' }, { sessionManager: { getBranch: () => branch } });
  await fire(pi, 'session_start', { reason: 'new' }, { sessionManager: { getBranch: () => [] } });

  const notified: string[] = [];
  await pi.commands.get('todos')!.handler!([], { ui: { notify: (t: string) => { notified.push(t); } } });
  assert.doesNotMatch(notified.join('\n'), /Old session task/);
  await fire(pi, 'session_shutdown');
}));

/* ── worker marker: delegation identity next to the session file ── */

test('worker session_start writes the restore marker next to its session file', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: undefined, PI_SESSION_ID: undefined });
  const dir = cleanup.tempDir('wmark');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  await fire(pi, 'session_start', { reason: 'new' }, {
    sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path },
    cwd: dir.path,
  });
  assert.equal(existsSync(join(dir.path, 'herdr-pi', 'a1b2c3d4', 'worker.json')), true, 'marker keyed by bare session id');
  await fire(pi, 'session_shutdown');
}));

/* ── delegation identity chain (RFC rfc-delegation-identity §2): env > marker > branch fold ── */

const DELEGATION_ENV_JSON = JSON.stringify({
  parentPaneId: 'wD:p1',
  parentSessionId: 'e5f6a7b8',
  taskId: 't-42',
  description: 'harden pipe channel',
});

/** Fires one before_agent_start and returns the sections map the handler mutated. */
async function delegationSections(pi: FakePi): Promise<Record<string, string>> {
  const sections: Record<string, string> = {};
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections } });
  return sections;
}

test('worker session_start: delegation env writes the first-frame entry, the prompt section, and the marker', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('delegation-env');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  const pi = await mountIndex(cleanup, 'worker', {
    PI_SESSION_FILE: sessionFile,
    PI_HERDR_DELEGATION: DELEGATION_ENV_JSON,
  });
  const ctx = { sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path } };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  const entry = pi.entries.find(([type]) => type === 'pi-herdr.delegation');
  assert.ok(entry, 'first-frame delegation entry written');
  assert.deepEqual(entry![1], { version: 1, parentPaneId: 'wD:p1', parentSessionId: 'e5f6a7b8', taskId: 't-42', description: 'harden pipe channel', ts: (entry![1] as { ts: number }).ts });
  const sections = await delegationSections(pi);
  assert.match(sections['pier-delegation'] ?? '', /delegated subagent of the master pane wD:p1/);
  assert.match(sections['pier-delegation'] ?? '', /Task: harden pipe channel/);
  assert.deepEqual(readWorkerMarker(sessionFile)!.delegation, JSON.parse(DELEGATION_ENV_JSON));
  await fire(pi, 'session_shutdown');
}));

test('restored worker: no env — the marker and the branch entry each re-arm the delegation identity', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('delegation-restore');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  writeWorkerMarker(sessionFile, JSON.parse(DELEGATION_ENV_JSON));
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: sessionFile });
  await fire(pi, 'session_start', { reason: 'resume' }, {
    sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path },
  });
  assert.match((await delegationSections(pi))['pier-delegation'] ?? '', /master pane wD:p1/, 'marker alone re-arms the section');

  const pi2 = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: sessionFile });
  await mkdir(join(dir.path, 'herdr-pi'), { recursive: true });
  await fire(pi2, 'session_start', { reason: 'resume' }, {
    sessionManager: {
      getBranch: () => [{ type: 'custom', customType: 'pi-herdr.delegation', data: JSON.parse(DELEGATION_ENV_JSON) }],
      getSessionFile: () => sessionFile,
      getSessionDir: () => dir.path,
    },
  });
  assert.match((await delegationSections(pi2))['pier-delegation'] ?? '', /master pane wD:p1/, 'branch entry alone re-arms the section');
  assert.equal(pi2.entries.filter(([type]) => type === 'pi-herdr.delegation').length, 0, 'an existing branch entry is not duplicated');
  await fire(pi, 'session_shutdown');
  await fire(pi2, 'session_shutdown');
}));

test('master and delegation-less workers never grow a pier-delegation section', withCleanup(async (cleanup) => {
  const master = await mountIndex(cleanup, 'master', { PI_HERDR_DELEGATION: DELEGATION_ENV_JSON });
  // mountIndex only clears its baseline keys: unset the delegation env explicitly for the worker mount.
  const worker = await mountIndex(cleanup, 'worker', { PI_HERDR_DELEGATION: undefined });
  try {
    assert.equal('pier-delegation' in (await delegationSections(master)), false, 'master ignores the delegation env');
    await fire(worker, 'session_start', { reason: 'new' }, { sessionManager: { getBranch: () => [] } });
    assert.equal('pier-delegation' in (await delegationSections(worker)), false, 'no delegation → no section');
    assert.equal(worker.entries.filter(([type]) => type === 'pi-herdr.delegation').length, 0);
  } finally {
    // Shutdown must run even on assertion failure, or the mounted cordis handles hang the runner.
    await fire(master, 'session_shutdown');
    await fire(worker, 'session_shutdown');
  }
}));

test('tool_execution_end.durationMs (pi ≥ 1.1) lands in the tools efficiency ledger', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: undefined, PI_SESSION_ID: undefined });
  const dir = cleanup.tempDir('tools-ledger');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  const ctx = { sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path }, cwd: dir.path };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  await fire(pi, 'tool_execution_start', { toolCallId: 't1', toolName: 'bash' });
  await fire(pi, 'tool_execution_end', { toolCallId: 't1', durationMs: 1234 });
  const ledger = join(dir.path, 'herdr-pi', 'a1b2c3d4', 'efficiency-logs', 'tools.jsonl');
  const row = JSON.parse((await readFile(ledger, 'utf8')).trim());
  assert.equal(row.tool, 'bash', 'tool name recovered from the start event');
  assert.equal(row.durationMs, 1234);
  assert.equal(row.sessionId, 'a1b2c3d4');
  // Old-pi shape (no durationMs on the event) logs nothing — no estimated wall-clock either.
  await fire(pi, 'tool_execution_start', { toolCallId: 't2', toolName: 'read' });
  await fire(pi, 'tool_execution_end', { toolCallId: 't2' });
  const lines = (await readFile(ledger, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1, 'a tool without a recorded duration stays out of the ledger');
  await fire(pi, 'session_shutdown');
}));

test('F6 reconcile: a pipe settlement auto-completes the todo and refreshes the resident widget', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('pier-reconcile-ws').path;
  const items = [
    { content: 'harden pipe channel', status: 'in_progress' },
    { content: 'collect results', status: 'pending' },
  ];
  const branch = [
    { type: 'custom', customType: 'pi-herdr.subs', data: { version: 2, subs: [subEntry({
      paneId: 'w2', slug: 'harden-pipe', description: 'harden pipe channel',
    })] } },
  ];
  const widgets: string[][] = [];
  const pi = await mountIndex(cleanup, 'master', {
    HC_TERMINAL_SOCKET: '/tmp/pier-test-sock-reconcile', HC_TERMINAL_ID: 'p1',
  });
  try {
    const ctx = {
      cwd,
      ui: { setWidget: (_id: string, lines: string[]) => { widgets.push(lines); } },
      sessionManager: { getBranch: () => branch },
    };
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    // Seed through the real tool so the widget has a line to refresh (session_start renders before rebuild).
    const todoWrite = pi.tools.get('todo_write')!.execute!;
    await todoWrite('c1', { todos: items }, undefined, undefined, ctx);
    assert.deepEqual(widgets.at(-1)?.slice(0, 1), ['▶ harden pipe channel ✓0/2'], 'widget starts on the open item');

    const res = await pipeRequestTo(cwd, 'p1', { type: 'reply', id: 'reply-1', paneId: 'w2', text: 'done', sessionFile: null });
    assert.equal(res.type, 'ok');
    assert.deepEqual(widgets.at(-1)?.slice(0, 1), ['▶ collect results ✓1/2'],
      'M17 reconcile must re-render the widget, not leave the stale pre-settle line');
  } finally {
    await fire(pi, 'session_shutdown');
  }
}));

test('D113 unified widget: worker todo_write pushes todo_sync to the master pipe; widget + /pier-tree render live worker state', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('widget-e2e');
  const masterCwd = dir.path;
  // A running registry row for pane w2: the tree/widget render REGISTRY rows joined with the push cache.
  const branch = [
    { type: 'custom', customType: 'pi-herdr.subs', data: { version: 2, subs: [{
      taskId: 't-88', kind: 'task', paneId: 'w2', slug: 'harden-pipe', tabId: 't0', tabName: 'task',
      cwd: masterCwd, description: 'harden pipe channel', background: true, status: 'running',
      sessionFile: null, launchCommand: [], createdAt: Date.now() - 60_000,
    }] } },
  ];
  const masterWidgets: string[][] = [];
  const master = await mountIndex(cleanup, 'master');
  try {
    await fire(master, 'session_start', { reason: 'new' }, {
      cwd: masterCwd,
      ui: { setWidget: (_id: string, lines: string[]) => { masterWidgets.push(lines); } },
      sessionManager: {
        getBranch: () => branch,
        getSessionFile: () => join(masterCwd, '2026-10-20T01-00-00Z_m1m1m1m1.jsonl'),
        getSessionDir: () => masterCwd,
      },
    });
    const parentPipe = pipeNameFor(masterCwd, 't1');

    // Worker in its own core terminal, so its push keys the same id the registry row uses.
    const worker = await mountIndex(cleanup, 'core-worker', {
      HC_TERMINAL_SOCKET: '/tmp/pier-test-sock-dead', HC_TERMINAL_ID: 'w2',
      PI_HERDR_DELEGATION: JSON.stringify({
        parentPaneId: 't1', parentSessionId: 'm1m1m1m1', parentPipe,
        taskId: 't-88', description: 'harden pipe channel',
      }),
    });
    try {
      const workerWidgets: string[][] = [];
      const workerCtx = { ui: { setWidget: (_id: string, lines: string[]) => { workerWidgets.push(lines); } } };
      await fire(worker, 'session_start', { reason: 'new' }, { ...workerCtx, sessionManager: { getBranch: () => [] } });
      const todoWrite = worker.tools.get('todo_write')?.execute!;
      await todoWrite('t1', { todos: [
        { content: 'extract auth middleware', status: 'completed' },
        { content: 'auth module tests', status: 'in_progress' },
        { content: 'token refresh', status: 'pending' },
      ] }, undefined, undefined, workerCtx);
      assert.deepEqual(workerWidgets.at(-1), ['▶ auth module tests ✓1/3'], 'worker widget = one self line');

      // The push arrived and re-rendered the MASTER widget with the live worker row.
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(masterWidgets.some((lines) => lines.includes('↳ harden-pipe ▶ auth module tests ✓1/3')),
        `master widget shows the worker line: ${JSON.stringify(masterWidgets.at(-1))}`);

      // /pier-tree renders the full delegation tree with the worker's COMPLETE list.
      const notified: string[] = [];
      const tree = master.commands.get('pier-tree');
      assert.ok(tree, '/pier-tree registers on master');
      assert.equal(typeof tree!.handler, 'function');
      await (tree!.handler as (args: unknown, ctx: unknown) => Promise<void>)([], { ui: { notify: (text: string) => { notified.push(text); } } });
      const text = notified.join('\n');
      assert.ok(text.includes('Delegation tree · 1 running'));
      assert.ok(text.includes('harden-pipe (w2 · running)'));
      assert.ok(text.includes('auth module tests'), 'worker current item reaches the tree');
      assert.ok(text.includes('extract auth middleware') && text.includes('token refresh'), 'worker FULL list is cached and rendered');

      // With ui.custom the tree opens as an overlay inside pi; a worker push repaints it live.
      type TreeFactory = (tui: unknown, theme: unknown, keys: unknown, done: (v: unknown) => void) => { render(w: number): string[]; handleInput(d: string): void };
      const opened: { factory?: TreeFactory } = {};
      const { promise: repainted, resolve: repaint } = Promise.withResolvers<void>();
      const { promise: closed, resolve: close } = Promise.withResolvers<unknown>();
      const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
      const opening = (tree!.handler as (args: unknown, ctx: unknown) => Promise<void>)('', {
        ui: { custom: (f: TreeFactory) => { opened.factory = f; return closed; } },
      });
      assert.ok(opened.factory, '/pier-tree opens a ui.custom component');
      const view = opened.factory({ requestRender: () => repaint() }, theme, undefined, close);
      assert.ok(view.render(100).some((line) => line.includes('auth module tests')), 'overlay renders the worker list');
      await todoWrite('t2', { todos: [{ content: 'auth module tests', status: 'completed' }, { content: 'ship refresh', status: 'in_progress' }] },
        undefined, undefined, workerCtx);
      await repainted; // the pipe push from the worker lands, and the open overlay is asked to repaint
      assert.ok(view.render(100).some((line) => line.includes('ship refresh')), 'the repaint shows the new worker item');
      view.handleInput('\x1b');
      await opening;
    } finally {
      await fire(worker, 'session_shutdown');
    }
  } finally {
    await fire(master, 'session_shutdown');
  }
}));
