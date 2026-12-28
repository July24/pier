/** D100 Online Context Compact: the pure economics/feasibility/cache-ratio core, then the
 * CompactCoordinator lifecycle (sampling, guards, abort→compact→continue, backoff) over a mock pi. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { CompactionResult, ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent, SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  billedCacheWritePrices, decideCompaction, estimateRemainingRequests, MAX_HORIZON_REQUESTS, nativeCompactionFeasible, resolveCacheRatioFromCost,
  summaryCostTokens, type CompactionDecision,
} from '../src/compact-economics-core.ts';
import {
  CompactCoordinator, COMPACT_STATE_CUSTOM_TYPE, COMPACTION_CONTINUE_TEXT, COMPACTION_CONTINUE_TYPE, COMPACTION_INFLIGHT_TYPE,
  CACHE_HIT_PRIOR_TOKENS, COMPACTION_SETTLED_TYPE, DEFERRED_REEVALUATION_REQUESTS, horizonTodos, prefixCacheHitRate, restoreCoordinatorState,
  stallCostTokens,
} from '../src/compact-coordinator.ts';
import { createSummaryModelHandler, summaryThinkingLevel } from '../src/summary-model.ts';
import type { TodoItem } from '../src/todo-core.ts';
import { fakePi, type FakePi } from './test-utils.ts';
/* economics / feasibility core */
/** Baseline horizon: 5 requests per boundary, ample window. */
const horizonBase = {
  completedBoundaryRequestCounts: [4, 6], remainingBoundaries: 3, scale: 1.0,
  contextTokens: 10000, contextWindowTokens: 100000, averageContextTokenIncrement: 1000,
  observedRequestsSinceBoundary: 0,
};
const estimate = (over: Partial<typeof horizonBase> = {}) => estimateRemainingRequests({ ...horizonBase, ...over });

/** Baseline decision: 40K context / 21K compressible / ratio 12.5 (increment 11.5) / 3 boundaries left. */
const decideBase = {
  writeTokens: 40000, archiveTokens: 22000, memoTokens: 1000, contextTokens: 40000,
  completedBoundaryRequestCounts: [10], remainingBoundaries: 3, averageContextTokenIncrement: null,
  contextWindowTokens: 200000, priorCompactionCount: 0, carriedDebtTokens: 0, cacheDebtRepaymentTokens: 0,
  cacheWriteReadRatio: 12.5,
};
const decide = (over: Partial<typeof decideBase> = {}) => decideCompaction({ ...decideBase, ...over });

test('estimateRemainingRequests: mean × remaining boundaries, capped by the context window', () => {
  // damped mean = (5 × 2 + 5 × 2) / 4 = 5 → unbounded = 1 + floor(5 * 3) = 16;
  // window cap = floor((100000 - 10000) / 1000) = 90
  const wide = estimate();
  assert.equal(wide.requestsPerBoundaryMean, 5);
  assert.equal(wide.requestsPerBoundaryEstimate, 5);
  assert.equal(wide.windowRequestUpperBound, 90);
  assert.equal(wide.expectedRemainingRequests, 16);
  // Tight window: damped mean 6.67 over 5 boundaries = 34, cap = floor((100000 - 90000) / 2000) = 5
  const tight = estimate({ completedBoundaryRequestCounts: [10], remainingBoundaries: 5, contextTokens: 90000, averageContextTokenIncrement: 2000 });
  assert.ok(Math.abs(tight.requestsPerBoundaryEstimate - 20 / 3) < 1e-9);
  assert.deepEqual([tight.windowRequestUpperBound, tight.expectedRemainingRequests], [5, 5]);
});

test('estimateRemainingRequests: sparse samples shrink toward the prior, the horizon is capped, and visible work floors it', () => {
  // One 127-request boundary projected over ten todos used to predict 509 remaining requests.
  const sparse = estimate({ completedBoundaryRequestCounts: [127], remainingBoundaries: 10, contextTokens: 0, averageContextTokenIncrement: 0 });
  assert.ok(sparse.requestsPerBoundaryEstimate < 127, 'a single long sample must not extrapolate linearly');
  assert.equal(sparse.expectedRemainingRequests, MAX_HORIZON_REQUESTS);
  // An empty todo list while the agent keeps issuing requests must not collapse the horizon to 1.
  const working = estimate({ completedBoundaryRequestCounts: [], remainingBoundaries: 0, contextTokens: 0, averageContextTokenIncrement: 0, observedRequestsSinceBoundary: 24 });
  assert.equal(working.expectedRemainingRequests, 24);
  const stalled = estimate({ completedBoundaryRequestCounts: [], remainingBoundaries: 0, contextTokens: 0, averageContextTokenIncrement: 0 });
  assert.equal(stalled.expectedRemainingRequests, 1);
});

test('horizonTodos: blocked work waits outside the agent and does not pace the remaining horizon', () => {
  const todos: TodoItem[] = [
    { content: 'done', status: 'completed' },
    { content: 'abandoned', status: 'abandoned' },
    { content: 'blocked', status: 'blocked', blocker: 'awaiting approval' },
    { content: 'open', status: 'pending' },
  ];
  assert.deepEqual(horizonTodos(todos).map((todo) => todo.content), ['open']);
});

/** [case, overrides, compacts, reason, extra assertions on the decision] */
const DECIDE_CASES: Array<[string, Partial<typeof decideBase>, boolean, string, ((d: CompactionDecision) => void)?]> = [
  // breakeven = 45000 * 11.5 / 21000 = 24.64; damped mean 7.5 × 3 boundaries + 1 = 23, first compaction ×2 → 46
  ['breakeven met is economic', { writeTokens: 45000, completedBoundaryRequestCounts: [10, 10] }, true, 'economic', (d) => {
    assert.ok(Math.abs(d.breakevenRequests! - 24.642857) < 0.001);
    assert.equal(d.incrementalCacheCostRatio, 11.5);
  }],
  ['archiveTokens ≤ memoTokens is non_positive_saving', { writeTokens: 20000, archiveTokens: 1000, memoTokens: 1000, contextTokens: 20000 }, false, 'non_positive_saving'],
  // reserve 16384 → window cutoff 83616 ≤ 95000
  ['window protection compacts below breakeven', { writeTokens: 90000, archiveTokens: 15000, contextTokens: 95000, completedBoundaryRequestCounts: [1], remainingBoundaries: 1, contextWindowTokens: 100000, priorCompactionCount: 1 }, true, 'window_protection'],
  // ratio 2.0 (increment 1.0): single breakeven 30000/19000 = 1.57 ≤ 14, combined (500000+30000)/19000 = 27.89 > 14
  ['unpaid debt raises the combined breakeven', { writeTokens: 30000, archiveTokens: 20000, contextTokens: 30000, completedBoundaryRequestCounts: [10], remainingBoundaries: 2, contextWindowTokens: 100000, priorCompactionCount: 1, carriedDebtTokens: 500000, cacheDebtRepaymentTokens: 19000, cacheWriteReadRatio: 2.0 }, false, 'deferred_carried_debt'],
  // increment 2.0 → breakeven 40000 * 2 / 10000 = 8.0 ≤ 9, but 8.0 × 1.5 = 12.0 > 9
  ['a later compaction needs a 1.5× margin', { writeTokens: 40000, archiveTokens: 11000, contextTokens: 40000, completedBoundaryRequestCounts: [15], remainingBoundaries: 1, contextWindowTokens: 100000, priorCompactionCount: 1, cacheWriteReadRatio: 3.0 }, false, 'deferred_subsequent_margin'],
  // ratio 2 → increment 1 → breakeven 40000/21000 ≈ 1.905; horizon = 1, the old ×2.0 invented a 2
  ['the last boundary gets no first-compaction boost', { writeTokens: 40000, contextTokens: 40000, completedBoundaryRequestCounts: [10, 10], remainingBoundaries: 0, contextWindowTokens: 1000000, cacheWriteReadRatio: 2.0 }, false, 'deferred_economic', (d) => {
    assert.equal(d.effectiveHorizonRequests, 1);
    assert.equal(d.remainingBoundaries, 0);
  }],
];

test('decideCompaction: one named reason per decision shape', () => {
  for (const [name, over, compact, reason, check] of DECIDE_CASES) {
    const decision = decide(over);
    assert.equal(decision.compact, compact, name);
    assert.equal(decision.reason, reason, name);
    check?.(decision);
  }
});

test('decideCompaction: a compaction that pays back still waits until carrying the archive has cost as much as compacting', () => {
  // ratio 12.5 → compacting costs 40000 × 11.5 = 460000 cache-read tokens
  const early = decideCompaction({ ...decideBase, heldExcessTokenRequests: 400000 });
  assert.equal(early.compact, false); assert.equal(early.reason, 'deferred_holding_cost');
  // … and the archive must have cost three times that before the summary is worth it.
  assert.equal(decideCompaction({ ...decideBase, heldExcessTokenRequests: 1_379_999 }).reason, 'deferred_holding_cost');
  assert.equal(decideCompaction({ ...decideBase, heldExcessTokenRequests: 1_380_000 }).reason, 'economic');
  // Misses bill the carried archive at the write price: 650000 × (0.9 + 0.1 × 12.5) = 1397500
  assert.equal(decideCompaction({ ...decideBase, heldExcessTokenRequests: 650000, prefixCacheHitRate: 0.9 }).compact, true);
  // A context about to overflow is compacted whatever the timing says.
  const full = decideCompaction({ ...decideBase, contextTokens: 195000, heldExcessTokenRequests: 0 });
  assert.equal(full.compact, true); assert.equal(full.reason, 'window_protection');
});

test('decideCompaction: prefix cache misses raise the expected saving and can open the decision', () => {
  // ratio 10 → increment 9 → all-hit breakeven 40000 × 9 / 21000 ≈ 17.1 exceeds the first-compaction horizon.
  const shape = { ...decideBase, remainingBoundaries: 1, cacheWriteReadRatio: 10 };
  const allHits = decideCompaction(shape);
  assert.equal(allHits.compact, false);
  assert.equal(allHits.savingTokensPerRequest, 21000);
  // 5% of requests bill the archived prefix at 10× → expected saving × (0.95 + 0.05 × 10) = × 1.45.
  const missing = decideCompaction({ ...shape, prefixCacheHitRate: 0.95 });
  assert.ok(Math.abs(missing.savingTokensPerRequest - 30450) < 1e-6);
  assert.ok(Math.abs(missing.breakevenRequests! - allHits.breakevenRequests! / 1.45) < 1e-9);
  assert.equal(missing.compact, true);
  assert.equal(missing.reason, 'economic');
  // A sub-1 ratio must not turn misses into a discount.
  assert.equal(decideCompaction({ ...shape, cacheWriteReadRatio: 0.5, prefixCacheHitRate: 0 }).savingTokensPerRequest, 21000);
});

test('resolveCacheRatioFromCost: explicit config > cost metadata > provider family > token account', () => {
  assert.equal(resolveCacheRatioFromCost(10), 10);
  assert.equal(resolveCacheRatioFromCost('auto', { cacheRead: 0.1, cacheWrite: 1.25 }), 12.5); assert.equal(resolveCacheRatioFromCost('auto', { cacheRead: 0.25, cacheWrite: 1.0 }), 4.0);
  // Implicit caching: no write SKU, so the rewritten prefix is billed as input.
  assert.equal(resolveCacheRatioFromCost('auto', { input: 0.3, cacheRead: 0.03, cacheWrite: 0 }), 10);
  // A zero price table resolves by provider family and never returns null (null once disabled OCC for
  // every model in use).
  const free = { input: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(resolveCacheRatioFromCost('auto', free, { provider: 'cliproxy', modelId: 'gemini-3.8-flash-high' }), 4);
  assert.equal(resolveCacheRatioFromCost('auto', free, { provider: 'xai', modelId: 'grok-4.6' }), 10);
  assert.equal(resolveCacheRatioFromCost('auto', free, { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash' }), 10);
  // Unknown family / missing metadata → the token account 2.0 (a compaction re-reads writeTokens once).
  assert.equal(resolveCacheRatioFromCost('auto', null), 2); assert.equal(resolveCacheRatioFromCost('auto', { cacheRead: 0, cacheWrite: 0 }), 2);
  assert.equal(resolveCacheRatioFromCost('auto', { cacheRead: 0, cacheWrite: 0.5 }, { provider: 'other', modelId: 'm1' }), 2);
});

test('nativeCompactionFeasible: an empty or small branch is not compactable', () => {
  assert.equal(nativeCompactionFeasible([], 20000), false);
  const smallBranch = [{
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  }] as unknown as SessionEntry[];
  assert.equal(nativeCompactionFeasible(smallBranch, 20000), false);
});

test('nativeCompactionFeasible: a persisted system prompt is not history pi can summarize', () => {
  const msg = (id: string, parentId: string | null, message: unknown) => ({ type: 'message', id, parentId, timestamp: new Date().toISOString(), message });
  // The keep window fills exactly at the first user message: only the system entry precedes the cut.
  const branch = [
    msg('sys', null, { role: 'system', content: '', sections: { preamble: 'You are a coding assistant.' } }),
    msg('u1', 'sys', { role: 'user', content: [{ type: 'text', text: 'fix\n'.repeat(12_500) }] }),
    msg('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: 'log line\n'.repeat(5_000) }] }),
  ] as unknown as SessionEntry[];
  assert.equal(nativeCompactionFeasible(branch, 20000), false);
});

/** The subset of `ctx.compact()` the coordinator passes. */
interface CompactCall {
  customInstructions: string;
  onComplete: (compaction: Partial<CompactionResult>) => void;
  onError: (error: Error) => void;
}

/** The coordinator reads only these fields of OnlineContextCompactConfig. */
const configBase = { enabled: true, logEnabled: false, cacheWriteReadRatio: 2.0, firstCompactionRequestScale: 2.0, subsequentCompactionMargin: 1.5 };
const CONFIG = configBase as never;
const turnPi = (): ExtensionAPI => fakePi() as unknown as ExtensionAPI;

function mockContext(opts: { tokens?: number; hasPending?: boolean; branch?: unknown[]; model?: unknown }): {
  ctx: ExtensionContext; abortCalls: () => number; compactCalls: CompactCall[];
} {
  let abortCalls = 0;
  const compactCalls: CompactCall[] = [];
  const ctx = {
    model: opts.model,
    getContextUsage: () => ({ tokens: opts.tokens ?? 50000, contextWindow: 128000 }),
    getSystemPrompt: () => 'System prompt text', hasPendingMessages: () => opts.hasPending ?? false, isIdle: () => true,
    sessionManager: { getBranch: () => opts.branch ?? [], getSessionDir: () => '/tmp/sessions', getSessionId: () => 'test_sess_01' },
    abort: () => { abortCalls++; }, compact: (options: CompactCall) => { compactCalls.push(options); },
  } as unknown as ExtensionContext;
  return { ctx, abortCalls: () => abortCalls, compactCalls };
}

/** 25 long messages, enough for nativeCompactionFeasible (> keepRecentTokens). */
const bigBranch = () => Array.from({ length: 25 }, (_, i) => ({
  type: 'message', id: `msg_${i}`, parentId: i > 0 ? `msg_${i - 1}` : null,
  message: { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: 'long log content exceeding the threshold...\n'.repeat(200) }] },
}));

/** A real decision (the formula is covered above), only used to drive the settled branch. */
const economicDecision = () => decide({ writeTokens: 60000, archiveTokens: 40000, contextTokens: 60000,
  completedBoundaryRequestCounts: [10], remainingBoundaries: 1, contextWindowTokens: 128000, priorCompactionCount: 1, cacheWriteReadRatio: 2.0 });
/** A coordinator whose requests since the last compaction have long carried a large archive. */
const longHeld = (coordinator: CompactCoordinator): void => {
  coordinator.state.heldRequests = 1000;
  coordinator.state.heldContextTokens = 1000 * 200000;
};

test('CompactCoordinator: a write completing several items samples each of them', () => {
  const coordinator = new CompactCoordinator();
  for (let i = 0; i < 118; i++) coordinator.onBeforeProviderRequest(1000);
  coordinator.recordBoundaryCompleted(6, 'tool');
  assert.equal(coordinator.state.completedBoundaryRequestCounts.length, 6);
  assert.equal(coordinator.state.currentBoundaryRequestCount, 0);
  // A single 118-request sample predicted 43 requests for the one item left; 1 was.
  assert.equal(coordinator.getRemainingHorizon(1), 17);
});

test('CompactCoordinator: only tool-sourced boundaries are sampled, extension input changes nothing', () => {
  const coordinator = new CompactCoordinator();
  assert.equal(coordinator.getRemainingHorizon(), 4, 'no samples yet → conservative default');
  coordinator.recordBoundaryCompleted(1, 'reconcile');
  coordinator.recordBoundaryCompleted(1, 'human');
  assert.equal(coordinator.pendingBoundaryCompleted, false, 'non-tool sources are ignored');
  coordinator.onBeforeProviderRequest(1000);
  coordinator.onBeforeProviderRequest(1200);
  coordinator.recordBoundaryCompleted(1, 'tool');
  assert.equal(coordinator.pendingBoundaryCompleted, true); assert.deepEqual(coordinator.state.completedBoundaryRequestCounts, [2]);
  coordinator.state.completedBoundaryRequestCounts = [5, 5]; coordinator.state.carriedDebtTokens = 10000; coordinator.pendingBoundaryCompleted = true;
  coordinator.onInput({ text: 'Note: 1 background subagent(s) still running', source: 'extension' });
  assert.deepEqual(coordinator.state.completedBoundaryRequestCounts, [5, 5]); assert.equal(coordinator.state.carriedDebtTokens, 10000);
  assert.equal(coordinator.pendingBoundaryCompleted, true);
  // The samples measure requests-per-boundary, which holds across human turns; clearing them would
  // pin the mean at 1 and hide every horizon worth compacting.
  coordinator.onInput({ text: 'Wait, change the direction', source: 'interactive', streamingBehavior: 'steer' });
  assert.deepEqual(coordinator.state.completedBoundaryRequestCounts, [5, 5]); assert.equal(coordinator.state.carriedDebtTokens, 0);
  assert.equal(coordinator.pendingBoundaryCompleted, false);
});

test('CompactCoordinator.getRemainingHorizon: empty fallback, sample-derived mean, and the window cap', () => {
  // 1. No samples yet: the conservative default keeps the decision off a zero horizon.
  const coordinator = new CompactCoordinator();
  assert.equal(coordinator.getRemainingHorizon(), 4, 'no samples → fallback 4');

  // 2. Two tool boundaries that each took 5 requests: mean 5 → 1 + floor(5 × 2) = 11.
  for (const _boundary of [0, 1]) {
    for (let i = 0; i < 5; i++) coordinator.onBeforeProviderRequest(1000 + i);
    coordinator.recordBoundaryCompleted(1, 'tool');
  }
  assert.deepEqual(coordinator.state.completedBoundaryRequestCounts, [5, 5]);
  assert.equal(coordinator.getRemainingHorizon(2), 11, 'mean 5 over 2 boundaries');

  // 3. A nearly full window caps the same state: samples still say 11, the window says
  //    floor((100000 - 90000) / 2000) = 5, so the smaller bound wins.
  const tight = new CompactCoordinator();
  tight.onBeforeProviderRequest(88000);
  tight.onBeforeProviderRequest(90000); // the only growth: avg increment = 2000
  for (let i = 0; i < 3; i++) tight.onBeforeProviderRequest(90000); // boundary 1 = 5 requests
  tight.recordBoundaryCompleted(1, 'tool');
  for (let i = 0; i < 5; i++) tight.onBeforeProviderRequest(90000); // boundary 2 = 5 requests
  tight.recordBoundaryCompleted(1, 'tool');
  assert.deepEqual(tight.state.completedBoundaryRequestCounts, [5, 5]);
  assert.equal(tight.getRemainingHorizon(2), 11, 'without a window the sample bound stands');
  assert.equal(tight.getRemainingHorizon(2, 100000), 5, 'the window bound wins');
});

test('CompactCoordinator: turn_end does not abort when disabled, with a queued message, or without usage', () => {
  const todos: TodoItem[] = [{ content: 'Task 1', status: 'pending' }];
  const coordinator = new CompactCoordinator();
  coordinator.pendingBoundaryCompleted = true;
  const disabled = mockContext({});
  coordinator.onTurnEnd({ ctx: disabled.ctx, todos, config: { ...configBase, enabled: false } as never, pi: turnPi(), lastStopReason: null });
  assert.equal(disabled.abortCalls(), 0);
  coordinator.pendingBoundaryCompleted = true;
  const pending = mockContext({ hasPending: true });
  coordinator.onTurnEnd({ ctx: pending.ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null });
  assert.equal(pending.abortCalls(), 0, 'queued-message guard');
  // usage.tokens null/0 falls back to the last known context instead of polluting the state.
  coordinator.state.lastContextTokens = 35000; coordinator.pendingBoundaryCompleted = true;
  const stale = mockContext({});
  stale.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 128000, percent: 0 }) as never;
  coordinator.onTurnEnd({ ctx: stale.ctx, todos: [{ content: 'test', status: 'completed' }], config: CONFIG, pi: turnPi(), lastStopReason: null });
  assert.equal(coordinator.state.lastContextTokens, 35000);
});

test('CompactCoordinator: a boundary right after the last compaction defers; the same context carried for many requests compacts', () => {
  const todos: TodoItem[] = [{ content: 'Remaining task', status: 'in_progress' }];
  const arm = (requests: number): { coordinator: CompactCoordinator; aborts: () => number } => {
    const coordinator = new CompactCoordinator();
    for (let i = 0; i < requests; i++) coordinator.onBeforeProviderRequest(60000);
    coordinator.state.completedBoundaryRequestCounts = [10];
    coordinator.pendingBoundaryCompleted = true;
    const mock = mockContext({ tokens: 60000, branch: bigBranch() });
    coordinator.onTurnEnd({ ctx: mock.ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null });
    return { coordinator, aborts: mock.abortCalls };
  };
  const early = arm(1);
  assert.equal(early.aborts(), 0); assert.equal(early.coordinator.selectedCompaction, null);
  assert.equal(arm(200).aborts(), 1);
});

test('CompactCoordinator: abort → compact → markers → silent continuation', async () => {
  const coordinator = new CompactCoordinator();
  coordinator.state.completedBoundaryRequestCounts = [10];
  coordinator.pendingBoundaryCompleted = true;
  longHeld(coordinator);
  const todos: TodoItem[] = [
    { content: 'Done item', status: 'completed' },
    { content: 'Remaining task', status: 'in_progress', blocker: 'awaiting approval' },
  ];
  const mock = mockContext({ tokens: 60000, branch: bigBranch() });
  let reminderCancelled = false;
  coordinator.onTurnEnd({ ctx: mock.ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null, cancelReminder: () => { reminderCancelled = true; } });
  assert.equal(mock.abortCalls(), 1); assert.equal(coordinator.intentionalAbort, true);
  assert.equal(reminderCancelled, true, 'cancel the pending reminder before aborting');
  assert.ok(coordinator.selectedCompaction !== null);
  const pi = fakePi();
  const beforeCompact = Promise.withResolvers<void>();
  const settle = coordinator.onAgentSettled({
    ctx: mock.ctx, todos, pi: pi as unknown as ExtensionAPI, config: CONFIG,
    onBeforeCompact: async () => beforeCompact.resolve(),
  });
  await beforeCompact.promise;
  assert.equal(mock.compactCalls.length, 1);
  assert.match(mock.compactCalls[0]!.customInstructions, /Remaining task/); assert.match(mock.compactCalls[0]!.customInstructions, /awaiting approval/);
  // The inflight marker must land while the summary request is still running: a supervising master
  // polls it and defers settling on it.
  assert.deepEqual(pi.entries.map(([type]) => type), [COMPACTION_INFLIGHT_TYPE]);
  mock.compactCalls[0]!.onComplete({ summary: 'Compacted history summary' });
  await settle;
  assert.equal(coordinator.compactionInFlight, false); assert.equal(coordinator.intentionalAbort, false); assert.equal(coordinator.state.priorCompactionCount, 1);
  const markers = pi.entries.map(([type]) => type);
  assert.deepEqual(markers, [COMPACTION_INFLIGHT_TYPE, COMPACT_STATE_CUSTOM_TYPE, COMPACTION_SETTLED_TYPE], 'write order is the protocol the poller depends on');
  assert.equal((pi.entries[2]?.[1] as { outcome?: string })?.outcome, 'completed');
  assert.equal(pi.sent.length, 1); assert.equal(pi.sent[0]!.msg.customType, COMPACTION_CONTINUE_TYPE); assert.equal(pi.sent[0]!.opts!.triggerTurn, true);
  assert.equal(pi.sent[0]!.msg.content, COMPACTION_CONTINUE_TEXT);
  assert.match(COMPACTION_CONTINUE_TEXT, /not a model failure/);
});

test('CompactCoordinator: a cancelled compaction stays cancelled, a failed one wakes the task', async () => {
  const setup = () => {
    const coordinator = new CompactCoordinator();
    coordinator.selectedCompaction = economicDecision();
    coordinator.intentionalAbort = true;
    const mock = mockContext({});
    const pi = fakePi();
    const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: CONFIG });
    return { coordinator, mock, pi, settle };
  };
  const outcome = (pi: FakePi) => (pi.entries.find(([type]) => type === COMPACTION_SETTLED_TYPE)?.[1] as { outcome?: string } | undefined)?.outcome;
  // 1. A user cancel (exactly the error pi throws) must not revive the turn it just stopped, but must
  // release the cross-session hold.
  const cancelled = setup();
  cancelled.mock.compactCalls[0]!.onError(new Error('Compaction cancelled'));
  await cancelled.settle;
  assert.equal(cancelled.pi.sent.length, 0); assert.equal(cancelled.coordinator.compactionInFlight, false); assert.equal(outcome(cancelled.pi), 'cancelled');
  // 2. A real failure leaves the session on an aborted turn → the continuation must carry a visible notice.
  const failed = setup();
  failed.mock.compactCalls[0]!.onError(new Error('Summarization failed: generation hit the token cap'));
  await failed.settle;
  assert.equal(failed.pi.sent.length, 1);
  assert.equal(failed.pi.sent[0]!.opts!.triggerTurn, true);
  assert.equal(failed.pi.sent[0]!.msg.display, true, 'a silent failure left a 209K-token session aware of nothing');
  assert.match(String(failed.pi.sent[0]!.msg.content), /compaction failed/i);
  assert.equal(failed.coordinator.compactionInFlight, false); assert.equal(failed.coordinator.intentionalAbort, false); assert.equal(outcome(failed.pi), 'failed');
  // 3. AbortError (ESC pressed during compaction) counts as a cancel, not a failure.
  const aborted = setup();
  const abortError = new Error('aborted');
  abortError.name = 'AbortError';
  aborted.mock.compactCalls[0]!.onError(abortError);
  await aborted.settle;
  assert.equal(aborted.pi.sent.length, 0);
  assert.equal(outcome(aborted.pi), 'cancelled');
});

test('CompactCoordinator: the summary runs at the capped thinking level and the session level comes back', async () => {
  const run = (sessionLevel: string, summaryThinkingLevel: string) => {
    const coordinator = new CompactCoordinator();
    coordinator.selectedCompaction = economicDecision();
    coordinator.intentionalAbort = true;
    const mock = mockContext({});
    const pi = fakePi();
    pi.thinkingLevel = sessionLevel;
    const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: { ...configBase, summaryThinkingLevel } as never });
    return { mock, pi, settle, atCompact: pi.thinkingSets.slice() };
  };
  // A failed summary still restores the session's level.
  const lowered = run('max', 'low');
  assert.deepEqual(lowered.atCompact, ['low'], 'the summary request sees the cap');
  lowered.mock.compactCalls[0]!.onError(new Error('Summarization failed'));
  await lowered.settle;
  assert.deepEqual(lowered.pi.thinkingSets, ['low', 'max']);
  // The cap never raises a lower session level, and `inherit` leaves it alone.
  for (const [session, cap] of [['minimal', 'low'], ['max', 'inherit']] as const) {
    const kept = run(session, cap);
    kept.mock.compactCalls[0]!.onComplete({ summary: 'ok' });
    await kept.settle;
    assert.deepEqual(kept.pi.thinkingSets, [], `${session}/${cap}: no level change`);
  }
});

test('CompactCoordinator: a summary model keeps the session level, and a level picked during the summary is not overwritten', async () => {
  const run = (config: Record<string, unknown>) => {
    const coordinator = new CompactCoordinator();
    coordinator.selectedCompaction = economicDecision();
    coordinator.intentionalAbort = true;
    const mock = mockContext({});
    const pi = fakePi();
    pi.thinkingLevel = 'max';
    const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: { ...configBase, summaryThinkingLevel: 'low', ...config } as never });
    return { mock, pi, settle };
  };
  const dedicated = run({ summaryModel: 'gw/haiku' });
  dedicated.mock.compactCalls[0]!.onComplete({ summary: 'ok' } as CompactionResult);
  await dedicated.settle;
  assert.deepEqual(dedicated.pi.thinkingSets, [], 'the summary hook sets its own level');
  const userPick = run({});
  userPick.pi.thinkingLevel = 'medium'; // the user cycled the level while the summary ran
  userPick.mock.compactCalls[0]!.onComplete({ summary: 'ok' } as CompactionResult);
  await userPick.settle;
  assert.equal(userPick.pi.thinkingLevel, 'medium');
});

test('CompactCoordinator: a compaction that does not commit undoes the pre-compaction pack; a committed one keeps it', async () => {
  const run = () => {
    const coordinator = new CompactCoordinator();
    coordinator.selectedCompaction = economicDecision();
    coordinator.intentionalAbort = true;
    const mock = mockContext({});
    let undone = 0;
    const settle = coordinator.onAgentSettled({
      ctx: mock.ctx, todos: [], pi: turnPi(), config: CONFIG,
      onBeforeCompact: async () => () => { undone++; },
    });
    return { mock, settle, undone: () => undone };
  };
  for (const error of [new Error('Compaction cancelled'), new Error('Summarization failed')]) {
    const r = run();
    await nextTick();
    r.mock.compactCalls[0]!.onError(error);
    await r.settle;
    assert.equal(r.undone(), 1, error.message);
  }
  const done = run();
  await nextTick();
  done.mock.compactCalls[0]!.onComplete({ summary: 'ok' } as CompactionResult);
  await done.settle;
  assert.equal(done.undone(), 0);
});

test('CompactCoordinator: the first request after a compaction counts even before pi knows its size', () => {
  const coordinator = new CompactCoordinator();
  coordinator.onBeforeProviderRequest(90000);
  coordinator.onBeforeProviderRequest(0); // pi: tokens null right after a compaction
  assert.equal(coordinator.state.currentBoundaryRequestCount, 2);
  assert.equal(coordinator.state.lastContextTokens, 90000, 'an unknown size is not a context of 0');
  coordinator.onBeforeProviderRequest(95000);
  assert.equal(coordinator.state.positiveContextDeltaTotal, 5000);
  // A todo completed in the unknown-size request still yields its sample.
  const fresh = new CompactCoordinator();
  fresh.onBeforeProviderRequest(0);
  fresh.recordBoundaryCompleted(1, 'tool');
  assert.deepEqual(fresh.state.completedBoundaryRequestCounts, [1]);
});

test('decideCompaction: the wait for the summary adds to the fixed cost the carried archive must reach', () => {
  // ratio 12.5 → the write costs 460000; a holding cost of 3 × 460000 opens the gate without a stall price
  const stalled = decideCompaction({ ...decideBase, heldExcessTokenRequests: 1_380_000, stallCostTokens: 200000 });
  assert.equal(stalled.reason, 'deferred_holding_cost'); assert.equal(stalled.stallCostTokens, 200000);
  assert.equal(decideCompaction({ ...decideBase, heldExcessTokenRequests: 1_980_000, stallCostTokens: 200000 }).reason, 'economic');
  // Window protection ignores timing.
  assert.equal(decideCompaction({ ...decideBase, contextTokens: 195000, heldExcessTokenRequests: 0, stallCostTokens: 1e9 }).reason, 'window_protection');
});

test('stallCostTokens: minutes × USD/min in cache-read tokens of the session model; unpriced is free', () => {
  // 60 s at $0.5/min with cache reads at $0.2/M = 2.5M tokens
  assert.equal(stallCostTokens(60_000, 0.5, 0.2), 2_500_000);
  assert.equal(stallCostTokens(0, 0.5, 0.2), 0, 'no compaction measured yet');
  assert.equal(stallCostTokens(60_000, 0, 0.2), 0);
  assert.equal(stallCostTokens(60_000, 0.5, undefined), 0);
});

test('CompactCoordinator: completed compactions smooth their duration, persisted with the state', async () => {
  const coordinator = new CompactCoordinator();
  coordinator.state.compactionDurationMsEma = 60_000;
  coordinator.selectedCompaction = economicDecision();
  coordinator.intentionalAbort = true;
  const mock = mockContext({});
  const pi = fakePi();
  const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: CONFIG });
  mock.compactCalls[0]!.onComplete({ summary: 'ok' } as CompactionResult);
  await settle;
  assert.ok(coordinator.state.compactionDurationMsEma < 31_000, 'halfway toward a near-instant summary');
  assert.equal(restoreCoordinatorState(pi.entries.map(([customType, data]) => ({ type: 'custom', customType, data }))).compactionDurationMsEma, coordinator.state.compactionDurationMsEma);
});

/* ── D179: real compaction cost, settled runs, expired caches ── */

const OPUS = { id: 'opus', provider: 'gw', cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } };
const HAIKU_COST = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const REAL = { ...configBase, cacheWriteReadRatio: 'auto', summaryModel: 'gw/haiku', stallCostPerMinute: 0.5 } as never;

test('decideCompaction: only the retained context is rewritten at the session price; the summary has its own', () => {
  // 354K context, 290K archived, 1-hour writes at 40× reads, a Haiku summary: about $0.5, not the $2.8 of
  // rewriting all of it.
  const summary = summaryCostTokens(291_000, HAIKU_COST, OPUS.cost.cacheRead)!;
  const shape = { ...decideBase, writeTokens: 354_000, contextTokens: 354_000, archiveTokens: 291_000, contextWindowTokens: 1_000_000, cacheWriteReadRatio: 40 };
  const priced = decideCompaction({ ...shape, summaryCostTokens: summary });
  assert.equal(priced.rewriteCostTokens, 64_000 * 39);
  assert.equal(priced.fixedCostTokens, 64_000 * 39 + summary);
  const usd = (tokens: number) => tokens * OPUS.cost.cacheRead / 1e6;
  assert.ok(usd(priced.fixedCostTokens!) > 0.5 && usd(priced.fixedCostTokens!) < 0.6);
  assert.equal(decideCompaction(shape).fixedCostTokens, 354_000 * 39, 'an unpriced summary keeps the whole-context estimate');
  assert.equal(summaryCostTokens(1000, HAIKU_COST, 0), undefined);
  assert.equal(summaryCostTokens(1000, undefined, 0.2), undefined);
});

test('decideCompaction: a compaction that frees less than half the context is deferred, unless the window is full', () => {
  const small = { ...decideBase, archiveTokens: 20_000, cacheWriteReadRatio: 2, heldExcessTokenRequests: 1e9 };
  assert.equal(decideCompaction(small).reason, 'deferred_small_saving');
  assert.equal(decideCompaction({ ...small, archiveTokens: 21_000 }).reason, 'economic');
  assert.equal(decideCompaction({ ...small, contextTokens: 195_000 }).reason, 'window_protection');
});

test('billedCacheWritePrices: 1-hour writes cost twice the input price, in the observed proportion', () => {
  assert.equal(billedCacheWritePrices(OPUS.cost, 1)!.cacheWrite, 8);
  assert.equal(billedCacheWritePrices(OPUS.cost, 0.5)!.cacheWrite, 6.5);
  assert.equal(billedCacheWritePrices(OPUS.cost, 0)!.cacheWrite, 5);
  assert.equal(billedCacheWritePrices({ input: 0.3, cacheRead: 0.007, cacheWrite: 0 }, 1)!.cacheWrite, 0, 'an implicit cache has no write price');
});

/** A coordinator of a long session on Opus: 1-hour writes, a 300K context carried for many requests. */
function longSession(tokens = 300_000) {
  const coordinator = new CompactCoordinator();
  const mock = mockContext({ tokens, branch: bigBranch(), model: OPUS });
  mock.ctx.getContextUsage = () => ({ tokens, contextWindow: 1_000_000 }) as never;
  (mock.ctx as { modelRegistry?: unknown }).modelRegistry = { find: () => ({ cost: HAIKU_COST }) };
  for (let i = 0; i < 120; i++) coordinator.onBeforeProviderRequest(tokens);
  coordinator.onAssistantUsage({ input: 0, cacheRead: tokens, cacheWrite: 1000, cacheWrite1h: 1000 });
  coordinator.recordBoundaryCompleted(1, 'tool'); // the last todo: pacing resets to 0 requests
  const done: TodoItem[] = [{ content: 'Done', status: 'completed' }];
  return { coordinator, mock, done };
}

test('CompactCoordinator: closing the last todo does not interrupt the run; the settled session compacts without a continuation', async () => {
  const { coordinator, mock, done } = longSession();
  coordinator.onTurnEnd({ ctx: mock.ctx, todos: done, config: REAL, pi: turnPi(), lastStopReason: 'toolUse', waitsForUser: true });
  assert.equal(mock.abortCalls(), 0, 'only the closing message is left in this run');
  coordinator.onBeforeProviderRequest(300_000);
  coordinator.onTurnEnd({ ctx: mock.ctx, todos: done, config: REAL, pi: turnPi(), lastStopReason: 'stop', waitsForUser: true });
  assert.equal(mock.abortCalls(), 0, 'nothing is aborted');
  assert.ok(coordinator.selectedCompaction);
  assert.equal(coordinator.intentionalAbort, false);
  const pi = fakePi();
  const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: done, pi: pi as unknown as ExtensionAPI, config: REAL });
  assert.equal(coordinator.compactionInFlight, true, 'in flight before the first await: the caller holds its notices on it');
  await nextTick();
  mock.compactCalls[0]!.onComplete({ summary: 'ok' });
  await settle;
  assert.equal(pi.sent.length, 0, 'a finished run must not be told to continue');
  assert.equal(coordinator.state.priorCompactionCount, 1);
});

test('CompactCoordinator: no settled compaction for workers, open todos, aborted runs or short sessions; a failed one stays silent', async () => {
  const select = (over: { waitsForUser?: boolean; todos?: TodoItem[]; stop?: string }) => {
    const { coordinator, mock, done } = longSession();
    coordinator.pendingBoundaryCompleted = false;
    coordinator.onTurnEnd({ ctx: mock.ctx, todos: over.todos ?? done, config: REAL, pi: turnPi(), lastStopReason: over.stop ?? 'stop', waitsForUser: over.waitsForUser ?? true });
    return coordinator.selectedCompaction !== null;
  };
  assert.equal(select({}), true);
  assert.equal(select({ waitsForUser: false }), false);
  assert.equal(select({ todos: [{ content: 'next', status: 'pending' }] }), false);
  assert.equal(select({ stop: 'aborted' }), false);

  const short = new CompactCoordinator();
  const { mock, done } = longSession();
  for (let i = 0; i < 6; i++) short.onBeforeProviderRequest(300_000);
  longHeld(short);
  short.onTurnEnd({ ctx: mock.ctx, todos: done, config: REAL, pi: turnPi(), lastStopReason: 'stop', waitsForUser: true });
  assert.equal(short.selectedCompaction, null, '6 requests so far predict 2 more');

  const failed = longSession();
  failed.coordinator.onTurnEnd({ ctx: failed.mock.ctx, todos: failed.done, config: REAL, pi: turnPi(), lastStopReason: 'stop', waitsForUser: true });
  const pi = fakePi();
  const settle = failed.coordinator.onAgentSettled({ ctx: failed.mock.ctx, todos: failed.done, pi: pi as unknown as ExtensionAPI, config: REAL });
  await nextTick();
  failed.mock.compactCalls[0]!.onError(new Error('Summarization failed'));
  await settle;
  assert.equal(pi.sent.length, 0, 'no run was interrupted, so a failure starts none');
  assert.equal(failed.coordinator.compactionInFlight, false);
});

/** A session whose last request ended at `lastAt`; returns whether a prompt at `now` compacts first. */
async function coldResume(opts: { gapMinutes: number; tokens?: number; write1h?: boolean; model?: unknown; extra?: unknown[]; lastModel?: string; outcome?: 'fail' }) {
  const lastAt = Date.parse('2026-12-23T10:00:00Z');
  const { coordinator, mock, done } = longSession(opts.tokens);
  const write = { cacheWrite: 2000, cacheWrite1h: opts.write1h === false ? 0 : 2000 };
  const branch = [
    ...bigBranch(),
    { type: 'message', id: 'last', parentId: 'msg_24', timestamp: new Date(lastAt).toISOString(), message: { role: 'assistant', content: [], model: opts.lastModel ?? 'opus', usage: { input: 1, cacheRead: 298_000, ...write } } },
    ...(opts.extra ?? []),
  ];
  mock.ctx.sessionManager.getBranch = () => branch as never;
  (mock.ctx as { model?: unknown }).model = opts.model ?? OPUS;
  const pi = fakePi();
  let started = 0;
  const pending = coordinator.compactBeforeColdResume({
    ctx: mock.ctx, todos: done, pi: pi as unknown as ExtensionAPI, config: REAL, now: lastAt + opts.gapMinutes * 60_000, onStart: () => { started++; },
  });
  await nextTick();
  const call = mock.compactCalls[0];
  if (opts.outcome === 'fail') call?.onError(new Error('Summarization failed'));
  else call?.onComplete({ summary: 'ok', estimatedTokensAfter: 60_000, usage: { cost: { total: 0.03 } } as never });
  await pending;
  assert.equal(started, call ? 1 : 0);
  assert.equal(pi.sent.length, 0, 'the held prompt continues the session, not a continuation');
  assert.equal(coordinator.compactionInFlight, false);
  return { compacted: call !== undefined, coordinator };
}

test('compactBeforeColdResume: an expired cache compacts before the prompt; a live, small or implicit one does not', async () => {
  const cold = await coldResume({ gapMinutes: 61 });
  assert.equal(cold.compacted, true);
  assert.ok(Math.abs(cold.coordinator.state.carriedDebtTokens - 150_000) < 1, 'the rewrite was due anyway: only the $0.03 summary is owed');
  assert.equal((await coldResume({ gapMinutes: 59 })).compacted, false, '1-hour cache still alive');
  assert.equal((await coldResume({ gapMinutes: 6, write1h: false })).compacted, true, 'a 5-minute cache is gone');
  assert.equal((await coldResume({ gapMinutes: 4, write1h: false })).compacted, false);
  assert.equal((await coldResume({ gapMinutes: 600, tokens: 60_000 })).compacted, false, 'little to free');
  assert.equal((await coldResume({ gapMinutes: 600, lastModel: 'sonnet' })).compacted, false, 'the lifetime is known only for the model that wrote it');
  assert.equal((await coldResume({ gapMinutes: 600, model: { ...OPUS, cost: { input: 0.3, output: 1.2, cacheRead: 0.007, cacheWrite: 0 } } })).compacted, false, 'implicit cache');
  const warmed = { type: 'usage', kind: 'cache_warm', timestamp: '2026-12-23T10:50:00Z' };
  assert.equal((await coldResume({ gapMinutes: 80, extra: [warmed] })).compacted, false, 'a cache refresh extends the lifetime');
  const compactedAlready = { type: 'compaction', timestamp: '2026-12-23T10:01:00Z' };
  assert.equal((await coldResume({ gapMinutes: 80, extra: [compactedAlready] })).compacted, false, 'already compacted since the last request');
});

test('compactBeforeColdResume: a failed summary lets the prompt through and backs off', async () => {
  const { compacted, coordinator } = await coldResume({ gapMinutes: 61, outcome: 'fail' });
  assert.equal(compacted, true);
  assert.ok(coordinator.state.compactBackoffTurnEnds > 0);
});

/* ── summary model (session_before_compact) ── */

const summaryEvent = (aborted = false) => {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return { type: 'session_before_compact', preparation: { firstKeptEntryId: 'k1' }, branchEntries: [], customInstructions: 'keep todos', reason: 'manual', willRetry: false, signal: controller.signal } as unknown as SessionBeforeCompactEvent;
};
const HAIKU = { provider: 'gw', id: 'haiku', reasoning: true, thinkingLevelMap: { minimal: null, low: 'low' } };
const summaryCtx = (opts: { auth?: unknown } = {}) => ({
  modelRegistry: {
    find: (provider: string, id: string) => (provider === 'gw' && id === 'haiku' ? HAIKU : undefined),
    getApiKeyAndHeaders: async () => opts.auth ?? { ok: true, apiKey: 'k', headers: { a: '1', drop: null }, baseUrl: 'http://relay' },
  },
  sessionManager: { getSessionDir: () => undefined, getSessionId: () => 's' },
}) as unknown as ExtensionContext;

test('summary model: pi compact() runs on the configured model at the capped level, with pi auth', async () => {
  const calls: unknown[][] = [];
  const handler = createSummaryModelHandler({
    getConfig: () => ({ ...configBase, summaryThinkingLevel: 'low', summaryModel: 'gw/haiku' }) as never,
    getThinkingLevel: () => 'medium',
    compactImpl: (async (...args: unknown[]) => { calls.push(args); return { summary: 'S', firstKeptEntryId: 'k1', tokensBefore: 9 }; }) as never,
  });
  const result = await handler(summaryEvent(), summaryCtx());
  assert.deepEqual(result, { compaction: { summary: 'S', firstKeptEntryId: 'k1', tokensBefore: 9 } });
  const [prep, model, apiKey, headers, instructions, , thinking] = calls[0]!;
  assert.deepEqual(prep, { firstKeptEntryId: 'k1' });
  assert.equal((model as { baseUrl?: string }).baseUrl, 'http://relay');
  assert.equal(apiKey, 'k'); assert.deepEqual(headers, { a: '1' }); assert.equal(instructions, 'keep todos'); assert.equal(thinking, 'low');
});

test('summary model: unset, unknown, unauthenticated or failing falls back to pi; an abort cancels', async () => {
  const failing = (async () => { throw new Error('502'); }) as never;
  const make = (summaryModel: string | undefined, compactImpl?: never) => createSummaryModelHandler({
    getConfig: () => ({ ...configBase, summaryThinkingLevel: 'low', summaryModel }) as never,
    getThinkingLevel: () => 'medium',
    compactImpl,
  });
  assert.equal(await make(undefined)(summaryEvent(), summaryCtx()), undefined);
  assert.equal(await make('gw/nope')(summaryEvent(), summaryCtx()), undefined);
  assert.equal(await make('gw/haiku')(summaryEvent(), summaryCtx({ auth: { ok: false, error: 'no key' } })), undefined);
  assert.equal(await make('gw/haiku', failing)(summaryEvent(), summaryCtx()), undefined);
  assert.deepEqual(await make('gw/haiku', failing)(summaryEvent(true), summaryCtx()), { cancel: true });
});

test('summary model: the request goes through pi\'s registry, so a model with its own streamSimple works', async () => {
  const outcomes: unknown[] = [];
  // Like pi's: a prototype method that needs its `this`.
  class Registry {
    private readonly runtime = { stream: (id: string) => `summary by ${id}` };
    find() { return HAIKU; }
    async getApiKeyAndHeaders() { return { ok: true, apiKey: 'k' }; }
    streamSimple(model: { id: string }) { return this.runtime.stream(model.id); }
  }
  const handler = createSummaryModelHandler({
    getConfig: () => ({ ...configBase, summaryThinkingLevel: 'low', summaryModel: 'gw/haiku' }) as never,
    getThinkingLevel: () => 'medium',
    onOutcome: (id, completed, lasting) => { outcomes.push(lasting ? [id, completed, 'lasting'] : [id, completed]); },
    compactImpl: (async (...args: unknown[]) => ({ summary: (args[7] as (m: unknown) => string)(args[1]), firstKeptEntryId: 'k1', tokensBefore: 9 })) as never,
  });
  const ctx = { ...summaryCtx(), modelRegistry: new Registry() } as unknown as ExtensionContext;
  const result = await handler(summaryEvent(), ctx);
  assert.equal(result?.compaction?.summary, 'summary by haiku');
  assert.deepEqual(outcomes, [['gw/haiku', true]]);
  assert.equal(await handler(summaryEvent(), summaryCtx({ auth: { ok: false, error: 'no key' } })), undefined);
  assert.deepEqual(outcomes.at(-1), ['gw/haiku', false, 'lasting']);
  await handler(summaryEvent(true), ctx);
  assert.equal(outcomes.length, 2, 'an abort says nothing about the model');
});

test('CompactCoordinator: after a failed summary the session model\'s price applies until the configured one works again', () => {
  const cost = (outcomes: Array<[string, boolean]>): number => {
    const { coordinator, mock, done } = longSession();
    coordinator.pendingBoundaryCompleted = false;
    for (const [id, completed] of outcomes) coordinator.recordSummaryOutcome(id, completed);
    coordinator.onTurnEnd({ ctx: mock.ctx, todos: done, config: REAL, pi: turnPi(), lastStopReason: 'stop', waitsForUser: true });
    return coordinator.selectedCompaction!.fixedCostTokens!;
  };
  const haiku = cost([]);
  // Opus lists 40 times Haiku's prices here: over 250K archived tokens at $4/M is at least $0.9 more.
  assert.ok((cost([['gw/haiku', false]]) - haiku) * OPUS.cost.cacheRead / 1e6 > 0.9);
  assert.equal(cost([['gw/haiku', false], ['gw/haiku', true]]), haiku);
  assert.equal(cost([['gw/other', false]]), haiku, 'another model configured since is not blamed');

  const at = (minutesAgo: number, lasting: boolean): number => {
    const { coordinator, mock, done } = longSession();
    coordinator.pendingBoundaryCompleted = false;
    coordinator.recordSummaryOutcome('gw/haiku', false, lasting, Date.now() - minutesAgo * 60_000);
    coordinator.onTurnEnd({ ctx: mock.ctx, todos: done, config: REAL, pi: turnPi(), lastStopReason: 'stop', waitsForUser: true });
    return coordinator.selectedCompaction!.fixedCostTokens!;
  };
  assert.ok(at(14, false) > haiku);
  assert.equal(at(16, false), haiku, 'one rate limit does not price every later compaction');
  assert.ok(at(600, true) > haiku, 'missing credentials do not heal by waiting');
});

test('summaryThinkingLevel: capped by the session, moved up past levels the model does not map', () => {
  assert.equal(summaryThinkingLevel('low', 'max', HAIKU), 'low');
  assert.equal(summaryThinkingLevel('low', 'off', HAIKU), 'off', 'never above the session');
  assert.equal(summaryThinkingLevel('minimal', 'high', HAIKU), 'low', 'minimal is unmapped on this model');
  assert.equal(summaryThinkingLevel('inherit', 'high', HAIKU), 'high');
  assert.equal(summaryThinkingLevel('low', 'high', { reasoning: false }), 'off');
});

test('restoreCoordinatorState: the last marker wins and missing fields keep their defaults', () => {
  const branch = [
    { type: 'message', id: 'm1' },
    {
      type: 'custom', customType: COMPACT_STATE_CUSTOM_TYPE,
      data: {
        version: 1, epoch: 3, completedBoundaryRequestCounts: [4, 6], carriedDebtTokens: 12000,
        cacheDebtRepaymentTokens: 5000, priorCompactionCount: 2, positiveContextDeltaTotal: 8000,
        positiveContextDeltaCount: 4, lastContextTokens: 45000, currentBoundaryRequestCount: 1,
      },
    },
  ];
  const restored = restoreCoordinatorState(branch);
  assert.equal(restored.epoch, 3); assert.deepEqual(restored.completedBoundaryRequestCounts, [4, 6]);
  assert.equal(restored.carriedDebtTokens, 12000); assert.equal(restored.priorCompactionCount, 2); assert.equal(restored.lastContextTokens, 45000);
  // Fields missing from an old marker must not pollute the state (shallow merge onto defaults).
  assert.equal(restored.consecutiveCompactionFailures, 0); assert.equal(restored.compactBackoffTurnEnds, 0); assert.equal(restored.version, 1);
  assert.equal(restored.lastEvaluationRequestCount, -1); assert.equal(restored.retainedTokensAfterCompaction, 0);
});

test('CompactCoordinator: every provider request repays the cache debt, clearing the rate at zero', () => {
  const coordinator = new CompactCoordinator();
  coordinator.state.carriedDebtTokens = 1000;
  coordinator.state.cacheDebtRepaymentTokens = 300;
  for (const tokens of [10000, 10500, 11000]) coordinator.onBeforeProviderRequest(tokens);
  assert.equal(coordinator.state.carriedDebtTokens, 100);
  coordinator.onBeforeProviderRequest(11500);
  assert.equal(coordinator.state.carriedDebtTokens, 0); assert.equal(coordinator.state.cacheDebtRepaymentTokens, 0);
});

test('P1-3: a failed compaction backs off, pays no abort during the window, and resets on success', async () => {
  const coordinator = new CompactCoordinator();
  const todos: TodoItem[] = [{ content: 'Remaining task', status: 'in_progress' }];
  const { ctx, abortCalls, compactCalls } = mockContext({ tokens: 60000, branch: bigBranch() });
  const rearm = (): void => {
    coordinator.state.completedBoundaryRequestCounts = [1];
    coordinator.pendingBoundaryCompleted = true;
    longHeld(coordinator);
  };
  rearm();
  coordinator.onTurnEnd({ ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null });
  assert.equal(abortCalls(), 1, 'the first decision takes the normal OCC path');
  const pi = fakePi();
  const settled = coordinator.onAgentSettled({ ctx, todos, pi: pi as unknown as ExtensionAPI, config: CONFIG });
  compactCalls[0]!.onError(new Error('Summarization failed: generation hit the token cap and the summary is incomplete'));
  await settled;
  assert.ok(coordinator.state.compactBackoffTurnEnds >= 2, 'backoff window ≥2');
  // The failure must persist the bumped counters (restore reads the last state marker), or a
  // restart inside the window would retry the doomed compaction immediately.
  const asBranch = pi.entries.map(([customType, data]) => ({ type: 'custom', customType, data })) as never[];
  const restored = restoreCoordinatorState(asBranch);
  assert.equal(restored.consecutiveCompactionFailures, 1);
  assert.equal(restored.compactBackoffTurnEnds, coordinator.state.compactBackoffTurnEnds);
  assert.equal(pi.sent[0]!.msg.display, true, 'the failure notice must be visible'); assert.match(String(pi.sent[0]!.msg.content), /FAILED/);
  rearm();
  coordinator.onTurnEnd({ ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null });
  assert.equal(abortCalls(), 1, 'no second abort inside the backoff window');
  rearm();
  coordinator.onTurnEnd({ ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null }); // window 2 → 1
  rearm();
  coordinator.onTurnEnd({ ctx, todos, config: CONFIG, pi: turnPi(), lastStopReason: null }); // window 0 → normal decisions
  assert.equal(abortCalls(), 2, 'aborting resumes once the backoff is exhausted');
  const settled2 = coordinator.onAgentSettled({ ctx, todos, pi: pi as unknown as ExtensionAPI, config: CONFIG });
  compactCalls.at(-1)!.onComplete({ summary: 'ok' });
  await settled2;
  assert.equal(coordinator.state.consecutiveCompactionFailures, 0, 'the failure count resets on success');
  assert.equal(coordinator.state.compactBackoffTurnEnds, 0, 'the backoff resets on success');
});

test('CompactCoordinator: without any todo boundary, a human turn still gets evaluated every N requests', () => {
  const coordinator = new CompactCoordinator();
  const config = { ...configBase, keepRecentTokens: 48000 } as never;
  const mock = mockContext({ tokens: 50000, branch: bigBranch() });
  const turn = (): void => {
    coordinator.onBeforeProviderRequest(50000);
    coordinator.onTurnEnd({ ctx: mock.ctx, todos: [], config, pi: turnPi(), lastStopReason: 'toolUse' });
  };
  for (let i = 0; i < DEFERRED_REEVALUATION_REQUESTS - 1; i++) turn();
  assert.equal(coordinator.state.lastEvaluationRequestCount, -1, 'not due before N requests');
  turn();
  assert.equal(coordinator.state.lastEvaluationRequestCount, DEFERRED_REEVALUATION_REQUESTS, 'a session that never calls todo_write is evaluated');
  // A human message restarts the clock from the current count; it no longer disables re-evaluation.
  coordinator.onInput({ text: 'next', source: 'interactive' });
  for (let i = 0; i < DEFERRED_REEVALUATION_REQUESTS; i++) turn();
  assert.equal(coordinator.state.lastEvaluationRequestCount, DEFERRED_REEVALUATION_REQUESTS * 2);
});

test('CompactCoordinator: a deferred decision is re-evaluated every N requests without a new boundary', () => {
  const coordinator = new CompactCoordinator();
  const todos: TodoItem[] = [{ content: 'Done', status: 'completed' }];
  // A 28995-token saving carried for 5 requests is just short of three 50000-token rewrites.
  const config = CONFIG;
  const mock = mockContext({ tokens: 50000, branch: bigBranch() });
  for (let i = 0; i < 5; i++) coordinator.onBeforeProviderRequest(50000);
  coordinator.pendingBoundaryCompleted = true;
  coordinator.onTurnEnd({ ctx: mock.ctx, todos, config, pi: turnPi(), lastStopReason: 'toolUse' });
  assert.equal(mock.abortCalls(), 0, 'only 5 observed requests: not yet repayable');
  assert.equal(coordinator.state.lastEvaluationRequestCount, 5);
  // Only a tool-call turn proves the work continues: a final stop must not summarize.
  for (let i = 0; i < DEFERRED_REEVALUATION_REQUESTS; i++) coordinator.onBeforeProviderRequest(50000);
  coordinator.onTurnEnd({ ctx: mock.ctx, todos, config, pi: turnPi(), lastStopReason: 'stop' });
  assert.equal(mock.abortCalls(), 0, 'a settled final turn is not work continuing');
  // The stale all-completed todo list produces no further boundary; the per-request re-evaluation
  // must still fire once enough visible work clears the breakeven.
  for (let step = 0; step < DEFERRED_REEVALUATION_REQUESTS * 5; step++) {
    coordinator.onBeforeProviderRequest(50000);
    coordinator.onTurnEnd({ ctx: mock.ctx, todos, config, pi: turnPi(), lastStopReason: 'toolUse' });
  }
  assert.equal(mock.abortCalls(), 1, 'the accumulated work floor clears the breakeven');
  assert.ok(coordinator.selectedCompaction !== null);
});

test('CompactCoordinator: a selected compaction that cannot start is dropped instead of latching', async () => {
  const coordinator = new CompactCoordinator();
  coordinator.selectedCompaction = economicDecision();
  coordinator.intentionalAbort = true;
  const nonIdle = mockContext({});
  nonIdle.ctx.isIdle = () => false;
  await coordinator.onAgentSettled({ ctx: nonIdle.ctx, todos: [], pi: turnPi(), config: CONFIG });
  assert.equal(nonIdle.compactCalls.length, 0);
  assert.equal(coordinator.selectedCompaction, null, 'the stale selection must not latch OCC off');
  assert.equal(coordinator.intentionalAbort, false);
  // A later boundary still selects a compaction: dropping the stale one did not disable OCC.
  const idle = mockContext({ branch: bigBranch() });
  coordinator.state.completedBoundaryRequestCounts = [10];
  coordinator.state.currentBoundaryRequestCount = 10;
  coordinator.pendingBoundaryCompleted = true;
  longHeld(coordinator);
  coordinator.onTurnEnd({ ctx: idle.ctx, todos: [], config: CONFIG, pi: turnPi(), lastStopReason: null });
  assert.equal(idle.abortCalls(), 1);
});

test('CompactCoordinator: compaction usage sets the debt and the retained floor', async () => {
  const coordinator = new CompactCoordinator();
  coordinator.selectedCompaction = economicDecision();
  coordinator.state.carriedDebtTokens = 700; // unpaid remainder from an earlier compaction
  const mock = mockContext({ model: { cost: { cacheRead: 0.003 } } });
  const pi = fakePi();
  const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: CONFIG });
  const usage = {
    input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  };
  mock.compactCalls[0]!.onComplete({ summary: 'ok', usage, tokensBefore: 90000, estimatedTokensAfter: 30000 });
  await settle;
  // $0.03 at $0.003 per million cache-read tokens = 10M read-token equivalents, plus writing the 21000
  // retained tokens once more (ratio 2), plus the remainder.
  assert.ok(Math.abs(coordinator.state.carriedDebtTokens - 10_021_700) < 1e-3);
  assert.equal(coordinator.state.retainedTokensAfterCompaction, 30000);
});

test('CompactCoordinator: prefix cache hits are measured per request, reset by a compaction, and survive resume', async () => {
  const coordinator = new CompactCoordinator();
  assert.equal(prefixCacheHitRate(coordinator.state), 1, 'no evidence prices every request as a hit');
  coordinator.onAssistantUsage({ input: 50000 }); // session start: no reusable prefix yet
  coordinator.onAssistantUsage({ input: 1000, cacheRead: 50000 });
  coordinator.onAssistantUsage({ input: 52000, cacheRead: 0 }); // TTL miss on a 51000-token prefix
  coordinator.onAssistantUsage(undefined);
  coordinator.onAssistantUsage({ input: 0, cacheRead: 0 }); // errored request: measures nothing
  assert.equal(coordinator.state.cachePrefixTokens, 101000);
  assert.equal(coordinator.state.cacheReadTokens, 50000);
  assert.equal(prefixCacheHitRate(coordinator.state), (50000 + CACHE_HIT_PRIOR_TOKENS) / (101000 + CACHE_HIT_PRIOR_TOKENS));

  coordinator.selectedCompaction = economicDecision();
  const mock = mockContext({});
  const pi = fakePi();
  const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: CONFIG });
  mock.compactCalls[0]!.onComplete({ summary: 'ok' });
  await settle;
  assert.equal(coordinator.state.cacheDebtRepaymentTokens, economicDecision().savingTokensPerRequest);
  // The first request after the summary is a cold rewrite the debt already prices, not a cache miss.
  coordinator.onAssistantUsage({ input: 30000, cacheRead: 0 });
  assert.equal(coordinator.state.cachePrefixTokens, 101000);
  const restored = restoreCoordinatorState(pi.entries.map(([customType, data]) => ({ type: 'custom', customType, data })));
  assert.equal(restored.cachePrefixTokens, 101000);
  assert.equal(restored.cacheReadTokens, 50000);
});

test('CompactCoordinator: the retained floor from the previous compaction replaces the fixed-overhead estimate', () => {
  const coordinator = new CompactCoordinator();
  coordinator.state.retainedTokensAfterCompaction = 59000;
  coordinator.state.currentBoundaryRequestCount = 10;
  coordinator.pendingBoundaryCompleted = true;
  const mock = mockContext({ tokens: 60000, branch: bigBranch() });
  coordinator.onTurnEnd({ ctx: mock.ctx, todos: [{ content: 'Done', status: 'completed' }], config: CONFIG, pi: turnPi(), lastStopReason: null });
  // Calibrated archive = 60000 − 59000 + 1000 = 2000 → saving 1000 → breakeven 60 > 10 visible
  // requests. The fixedTokens/keepRecent estimate would have claimed ~39K saved and compacted.
  assert.equal(mock.abortCalls(), 0);
  assert.equal(coordinator.selectedCompaction, null);
});

test('debt ledger: repayment persists across resume and unpaid debt carries into the next compaction', async () => {
  const coordinator = new CompactCoordinator();
  coordinator.state.carriedDebtTokens = 500;
  coordinator.state.cacheDebtRepaymentTokens = 100;
  const pi = fakePi();
  for (const tokens of [10000, 10500, 11000]) coordinator.onBeforeProviderRequest(tokens);
  assert.equal(coordinator.state.carriedDebtTokens, 200);
  // Persist the repayment: restore otherwise resurrects the marker's pre-repayment debt.
  coordinator.onTurnEnd({ ctx: mockContext({}).ctx, todos: [], config: CONFIG, pi: pi as unknown as ExtensionAPI, lastStopReason: 'stop' });
  const restored = restoreCoordinatorState(pi.entries.map(([customType, data]) => ({ type: 'custom', customType, data })));
  assert.equal(restored.carriedDebtTokens, 200);
  // The next compaction adds its real cost to the unpaid remainder instead of overwriting it.
  coordinator.selectedCompaction = economicDecision();
  const mock = mockContext({});
  const settle = coordinator.onAgentSettled({ ctx: mock.ctx, todos: [], pi: pi as unknown as ExtensionAPI, config: CONFIG });
  mock.compactCalls[0]!.onComplete({ summary: 'ok' });
  await settle;
  assert.equal(coordinator.state.carriedDebtTokens, 200 + 60000);
});
