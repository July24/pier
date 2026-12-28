/** jev decision layer (RFC docs/rfc-jev-integration.md): the pure core (parsing, the three call-site
 *  decisions, the P0-3 placeholder guard) plus the direct HTTP client and its fail-open surfaces. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTIC_OUTPUT_MIN_NOUL, NOTICE_RANK_MIN_CONFIDENCE, buildExcerptWindows, composeNoticeRanking,
  diagnosticGateRequest, evaluateDiagnosticGate, evaluateSettleVerdict, evaluateExcerptPick, excerptAskIsSafe,
  excerptPickRequest, isDiagnosticGateUnanswered, noticeRankRequest, parseJevAnswers, planExcerptAsks, type JevAnswer, type JevQuestion,
} from '../src/jev-core.ts';
import { createJevRuntime, JEV_BREAKER_OPEN_MS, JEV_STALE_PROCESS, toClassifierQuestions, type JevRegistry } from '../src/jev-client.ts';
import type { UsageRecord } from '../src/subagent-usage.ts';
import type { JevConfig } from '../src/efficiency-config-core.ts';
import { formatObservationPlaceholder } from '../src/observation-core.ts';
import { withCleanup } from './test-utils.ts';
const VALID_RAW = {
  model: 'jev-1.13.0',
  answers: {
    kind: { type: 'choice', choice: 'build_test_run', probabilities: { build_test_run: 0.9, other: 0.1 }, confidence: 0.9 },
    urgent: { type: 'noul', noul: 0.8 },
    grade: { type: 'score', score: 1.5, probabilities: { '0': 0.2, '1': 0.3, '2': 0.5 }, confidence: 0.7 },
  },
  usage: { input_tokens: 120, output_tokens: 12 },
};

test('parseJevAnswers: a valid response parses into typed answers', () => {
  const parsed = parseJevAnswers(VALID_RAW, ['kind', 'urgent', 'grade']);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.model, 'jev-1.13.0');
  assert.equal(parsed.usage.inputTokens, 120);
  assert.equal(parsed.answers.kind!.type, 'choice');
  assert.equal(parsed.answers.urgent!.type, 'noul');
});

/** [case, raw response, requested keys] — every malformed shape must be rejected outright. */
const PARSE_REJECTS: Array<[string, unknown, string[]]> = [
  ['an answer missing from the response', VALID_RAW, ['kind', 'missing']],
  ['noul out of range', { ...VALID_RAW, answers: { ...VALID_RAW.answers, urgent: { type: 'noul', noul: 1.5 } } }, ['urgent']],
  ['negative usage tokens', { ...VALID_RAW, usage: { input_tokens: -1, output_tokens: 0 } }, ['kind']],
  ['a response that is not an object', 'nope', ['kind']],
];

test('parseJevAnswers: rejects missing answers, out-of-range noul, bad usage and non-objects', () => {
  for (const [name, raw, keys] of PARSE_REJECTS) assert.equal(parseJevAnswers(raw, keys).ok, false, name);
});

/* P0-1: diagnostic gate */
test('diagnosticGateRequest: state carries only the command line, questions are a closed set', () => {
  const request = diagnosticGateRequest('deno test --allow-read');
  assert.deepEqual(request.state, { command: 'deno test --allow-read' });
  assert.deepEqual(Object.keys(request.questions).sort(), ['cmd_kind', 'diagnostic_output']);
});

function gateAnswers(choice: string, confidence: number, noul: number): Record<string, JevAnswer> {
  return {
    cmd_kind: { type: 'choice', choice, probabilities: { [choice]: 1 }, confidence },
    diagnostic_output: { type: 'noul', noul },
  };
}

/** [case, answers, verdict] — the reason string is what jev.jsonl records. */
const GATE_CASES: Array<[string, Record<string, JevAnswer>, { hit: boolean; reason: string }]> = [
  ['a diagnostic command with diagnostic output hits', gateAnswers('build_test_run', 0.9, 0.95), { hit: true, reason: 'hit' }],
  ['a non-target command kind does not hit', gateAnswers('install_deps', 0.99, 0.99), { hit: false, reason: 'not-build-test:install_deps' }],
  ['confidence below the gate does not hit', gateAnswers('build_test_run', 0.5, 0.99), { hit: false, reason: 'low-confidence' }],
  // Regression: an unconfident rejection must not outrank the regex list (jev.jsonl showed 0.37).
  ['an unconfident non-target kind falls open instead of rejecting', gateAnswers('install_deps', 0.37, 0.99), { hit: false, reason: 'low-confidence' }],
  ['non-diagnostic output does not hit', gateAnswers('build_test_run', 0.9, DIAGNOSTIC_OUTPUT_MIN_NOUL - 0.01), { hit: false, reason: 'non-diagnostic-output' }],
  ['no answers at all does not hit', {}, { hit: false, reason: 'missing-answer' }],
];

test('evaluateDiagnosticGate: hit / not-build-test / low-confidence / non-diagnostic-output', () => {
  for (const [name, answers, expected] of GATE_CASES) {
    const verdict = evaluateDiagnosticGate(answers, 0.6);
    assert.equal(verdict.hit, expected.hit, name);
    assert.equal(verdict.reason, expected.reason, name);
    if (!expected.hit) continue;
    assert.deepEqual({ reason: verdict.reason, confidence: verdict.confidence, choice: verdict.choice, noul: verdict.noul },
      { reason: 'hit', confidence: 0.9, choice: 'build_test_run', noul: 0.95 });
  }
});

/** [case, answers, unanswered] — unanswered means the regex list decides. */
const UNANSWERED_CASES: Array<[string, Record<string, JevAnswer>, boolean]> = [
  ['no answers', {}, true],
  ['low confidence', gateAnswers('build_test_run', 0.5, 0.99), true],
  ['an unconfident rejection', gateAnswers('install_deps', 0.37, 0.99), true],
  ['a confident rejection', gateAnswers('install_deps', 0.99, 0.99), false],
  ['a confident hit with non-diagnostic output', gateAnswers('build_test_run', 0.9, 0.2), false],
  ['a confident hit', gateAnswers('build_test_run', 0.9, 0.95), false],
];

test('isDiagnosticGateUnanswered: missing and low-confidence fall back, confident answers do not', () => {
  for (const [name, answers, expected] of UNANSWERED_CASES) {
    assert.equal(isDiagnosticGateUnanswered(evaluateDiagnosticGate(answers, 0.6)), expected, name);
  }
});

/* P0-2: settlement ranking */
function rankAnswers(scores: Array<[number, number, number]>): Record<string, JevAnswer> {
  const answers: Record<string, JevAnswer> = {};
  scores.forEach(([score, confidence, noul], i) => {
    answers[`notice_${i}_rank`] = { type: 'score', score, confidence };
    answers[`notice_${i}_fail`] = { type: 'noul', noul };
  });
  return answers;
}

test('noticeRankRequest: state carries the todo texts (D1: sent as-is) and the settlements; instructions bind by index', () => {
  const request = noticeRankRequest({ inProgressTodos: ['wire gate'], notices: ['a', 'b'] });
  assert.deepEqual(request.state, { in_progress_todos: ['wire gate'], settlements: ['a', 'b'] });
  assert.deepEqual(Object.keys(request.questions), ['notice_0_rank', 'notice_0_fail', 'notice_1_rank', 'notice_1_fail']);
  // Regression guard: keys are invisible to the model, so the instructions must reference
  // settlements[i] explicitly or all notices collapse into one question.
  assert.match((request.questions.notice_1_rank as { instructions: string }).instructions, /settlements\[1\]/);
  assert.match((request.questions.notice_0_fail as { instructions: string }).instructions, /settlements\[0\]/);
});

/** [case, notice count, [[score, confidence, noul]], min confidence, expected order (null = fail-open)] */
const RANK_CASES: Array<[string, number, Array<[number, number, number]>, number, number[] | null]> = [
  // Ordering is 0.6×score + 0.4×noul on normalized scores (0→0, 1→0.5, 2→1).
  ['scores and noul decide the order', 3, [[0, 0.9, 0.1], [2, 0.9, 0.9], [0, 0.9, 0.1]], 0.7, [1, 0, 2]],
  ['equal scores keep arrival order', 2, [[1, 0.9, 0.5], [1, 0.9, 0.5]], 0.7, [0, 1]],
  ['one low-confidence answer sinks without voiding the batch', 2, [[1, 0.9, 0.5], [2, 0.5, 0.5]], NOTICE_RANK_MIN_CONFIDENCE, [0, 1]],
  ['all answers low-confidence fails open', 2, [[1, 0.5, 0.5], [1, 0.5, 0.5]], NOTICE_RANK_MIN_CONFIDENCE, null],
  ['a missing answer fails open', 2, [[1, 0.9, 0.5]], 0.7, null],
  ['a low-score failure outranks a high-score routine notice', 2, [[2, 0.9, 0.1], [0, 0.9, 0.9]], 0.7, [1, 0]],
  ['noul exactly at the threshold pins', 2, [[2, 0.9, 0.1], [0, 0.9, 0.7]], 0.7, [1, 0]],
];

test('composeNoticeRanking: score/noul ordering, failure pinning and the fail-open fallbacks', () => {
  for (const [name, count, scores, min, expected] of RANK_CASES) {
    assert.deepEqual(composeNoticeRanking(count, rankAnswers(scores), min), expected, name);
  }
});

/* P0-3: excerpt windows */
function logWithMiddleFailure(): string {
  const head = Array.from({ length: 60 }, (_, i) => `setup line ${i}`).join('\n');
  const tail = Array.from({ length: 60 }, (_, i) => `cleanup noise ${i}`).join('\n');
  const middle = ['ok case 1', 'ok case 2', 'Error: assertion failed in test_deep', '  at deep.ts:42', 'ok case 3'].join('\n');
  return `${head}\n${middle}\n${tail}`;
}

test('buildExcerptWindows: the first signal line gets a window; signal-free logs get only the mid window', () => {
  const windows = buildExcerptWindows(logWithMiddleFailure(), 512);
  assert.ok(windows.length >= 1);
  assert.equal(windows[0]!.id, 'first_signal');
  assert.ok(windows[0]!.text.includes('Error: assertion failed'));
  assert.equal(windows[0]!.startLine, 60, 'window offsets point two lines above the first signal line');
  const plain = Array.from({ length: 100 }, (_, i) => `plain ${i}`).join('\n');
  const midOnly = buildExcerptWindows(plain, 512);
  assert.deepEqual(midOnly.map((w) => w.id), ['mid']);
  assert.ok(midOnly[0]!.text.startsWith('plain 50'), 'mid window anchors at the middle line');
  assert.equal(midOnly[0]!.startLine, 50);
});

test('planExcerptAsks: only outputs with a failure-signal window are asked, credential shapes stay local, indexes survive', () => {
  const plain = Array.from({ length: 100 }, (_, i) => `plain ${i}`).join('\n');
  const secret = `${logWithMiddleFailure()}\napi_key=sk-abcdefghij123456`;
  const asks = planExcerptAsks([
    { obsId: 'obs_plain', text: plain },
    { obsId: 'obs_fail', text: logWithMiddleFailure() },
    { obsId: 'obs_secret', text: secret },
  ], 1024);
  assert.deepEqual(asks.map((a) => [a.index, a.obsId]), [[1, 'obs_fail']]);
});

/** [case, model choice, confidence, expected pick (null = keep the mechanical excerpt)] */
const PICK_CASES: Array<[string, string, number, string | null]> = [
  ['first_signal wins over head/tail', 'first_signal', 0.8, 'first_signal'],
  ['keep_head_tail means no pick', 'keep_head_tail', 0.9, null],
  ['the mid window is pickable', 'mid', 0.8, 'mid'],
  ['low confidence means no pick', 'first_signal', 0.4, null],
];

test('excerptPickRequest/evaluateExcerptPick: one question per output; keep_head_tail and low confidence yield null', () => {
  const windows = buildExcerptWindows(logWithMiddleFailure(), 512);
  const midOnly = buildExcerptWindows(Array.from({ length: 100 }, (_, i) => `plain ${i}`).join('\n'), 512);
  const request = excerptPickRequest([
    { windows, headExcerpt: 'head', tailExcerpt: 'tail' },
    { windows: midOnly, headExcerpt: 'h2', tailExcerpt: 't2' },
  ]);
  assert.ok(request !== null);
  assert.deepEqual(Object.keys(request!.questions), ['excerpt_0_window', 'excerpt_1_window']);
  const criteriaOf = (key: string) => (request!.questions[key] as { criteria: Record<string, string> }).criteria;
  assert.ok('keep_head_tail' in criteriaOf('excerpt_0_window') && 'first_signal' in criteriaOf('excerpt_0_window'));
  assert.ok(!('first_signal' in criteriaOf('excerpt_1_window')), 'each output offers only its own windows');
  const outputs = (request!.state as { outputs: Array<Record<string, string>> }).outputs;
  assert.deepEqual(outputs.map((o) => o.head_excerpt), ['head', 'h2']);
  for (const [name, choice, confidence, expected] of PICK_CASES) {
    const answers: Record<string, JevAnswer> = { excerpt_1_window: { type: 'choice', choice, probabilities: {}, confidence } };
    assert.equal(evaluateExcerptPick(answers, 1, 0.6), expected, name);
    assert.equal(evaluateExcerptPick(answers, 0, 0.6), null, `${name}: another output's answer is not used`);
  }
  assert.equal(excerptPickRequest([]), null);
});

/** [case, head excerpt, tail excerpt, safe] — every pack is sent out, so the key never leaves the machine. */
const ASK_SAFE_CASES: Array<[string, string, string, boolean]> = [
  ['clean windows and excerpts', 'head', 'tail', true],
  ['a credential in the head excerpt', 'Authorization: Bearer sk-abcdefghijklmnop12', 'tail', false],
  ['a credential in the tail excerpt', 'head', 'api_key=sk-abcdefghij123456', false],
];

test('excerptAskIsSafe: a credential shape in any part of the state stays local', () => {
  const clean = buildExcerptWindows(Array.from({ length: 100 }, (_, i) => `plain ${i}`).join('\n'), 256);
  assert.equal(clean.length > 0, true);
  for (const [name, head, tail, expected] of ASK_SAFE_CASES) assert.equal(excerptAskIsSafe(clean, head, tail), expected, name);
  const secretWindow = [{ id: 'mid' as const, label: 'm', text: 'password: sk-abcdefghij123456789012', startLine: 0 }];
  assert.equal(excerptAskIsSafe(secretWindow, 'head', 'tail'), false);
});

/* P0-3: placeholder layout — a missing middle must equal the old bytes */
const PLACEHOLDER_INPUT = { id: 'obs_abc123def456abc123def456', toolName: 'bash', bytes: 65536, lines: 900,
  tokens: 16384, text: logWithMiddleFailure(), fullSends: 2, excerptBudget: 1024 };

// Independent byte-math recomputation (not a call into completeLineExcerpt):
// head lines are 13/14 bytes -> lines 0..36 fit in the 512 budget (508B);
// tail lines are 16/17 bytes -> lines 30..59 fit (509B).
const EXPECTED_HEAD = `${Array.from({ length: 37 }, (_, i) => `setup line ${i}`).join('\n')}\n`;
const EXPECTED_TAIL = Array.from({ length: 30 }, (_, i) => `cleanup noise ${i + 30}`).join('\n');

const LEGACY_PLACEHOLDER = [
  '[large tool result replaced after its first 2 provider requests]',
  'id: obs_abc123def456abc123def456',
  'tool: bash',
  'original_bytes: 65536',
  'original_lines: 900',
  'estimated_tokens: 16384',
  'retrieve: call obs_recall with {"id":"obs_abc123def456abc123def456","offset":0}; continue with returned next_offset',
  '[first complete lines, up to 512 bytes]',
  EXPECTED_HEAD,
  '[middle omitted; last complete lines, up to 512 bytes]',
  EXPECTED_TAIL,
  '[65536 original bytes omitted; recall via obs_recall]',
].join('\n');

test('formatObservationPlaceholder: a missing middle reproduces the legacy layout byte for byte', () => {
  assert.equal(formatObservationPlaceholder(PLACEHOLDER_INPUT), LEGACY_PLACEHOLDER);
});

test('formatObservationPlaceholder: a middle excerpt replaces the lower-signal half and says so', () => {
  const withMiddle = formatObservationPlaceholder({
    ...PLACEHOLDER_INPUT,
    middle: { text: 'Error: assertion failed in test_deep\n  at deep.ts:42', label: 'first failure-signal region' },
  });
  assert.ok(withMiddle.includes('selected excerpt — first failure-signal region'));
  assert.ok(withMiddle.includes('Error: assertion failed in test_deep'));
  // The head window (setup lines, no signal) is the one that yields.
  assert.ok(!withMiddle.includes('[first complete lines'));
  assert.ok(withMiddle.includes('[middle omitted; last complete lines'));
});

test('evaluateSettleVerdict: the attribution/answer pair yields three states, unparsed answers yield null', () => {
  const noul = (v: number) => ({ type: 'noul' as const, noul: v });
  /** [case, answers, expected verdict (null = the caller keeps its old wording)] */
  const CASES: Array<[string, Record<string, JevAnswer>, string | null]> = [
    ['the tail is another task', { tail_matches_task: noul(0.1), tail_has_final_answer: noul(0.2) }, 'attribution-suspect'],
    ['same task with a complete report', { tail_matches_task: noul(0.9), tail_has_final_answer: noul(0.9) }, 'extraction-failed'],
    ['same task without a final answer', { tail_matches_task: noul(0.9), tail_has_final_answer: noul(0.1) }, 'silent'],
    ['the attribution answer is missing', { tail_has_final_answer: noul(0.9) }, null],
    ['no answers at all', {}, null],
  ];
  for (const [name, answers, expected] of CASES) assert.equal(evaluateSettleVerdict(answers), expected, name);
});

/* ── transport through pi's classifier models: createJevRuntime (D177) ── */
const QUESTIONS: Record<string, JevQuestion> = { kind: { type: 'noul', instructions: 'Is this a test?' } };
const config = (overrides: Partial<JevConfig> = {}): JevConfig =>
  ({ enabled: true, logEnabled: true, model: 'openrouter/typesafe/jev-1.13', timeoutMs: 500, minConfidence: 0.6, ...overrides });
const readLog = (root: string): Promise<string> => readFile(join(root, 'efficiency-logs', 'jev.jsonl'), 'utf8');
const JEV_MODEL = { type: 'classifier', provider: 'openrouter', id: 'typesafe/jev-1.13' };
const okResult = (over: Record<string, unknown> = {}) => ({
  api: 'typesafe-system-one', provider: 'openrouter', model: 'typesafe/jev-1.13-20260917',
  answers: { kind: { type: 'bool', probability: 0.9 } },
  usage: { input: 42, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 45, cost: { input: 0.0001, output: 0.00002, cacheRead: 0, cacheWrite: 0, total: 0.00012 } },
  stopReason: 'stop', timestamp: 0, ...over,
});
type Classify = (context: { state: unknown; questions: Record<string, unknown> }, signal: AbortSignal | undefined) => Promise<unknown>;
/** pi's registry with one known classifier; `auth` toggles provider credentials. */
function fakeRegistry(classify: Classify, opts: { known?: boolean; auth?: () => boolean } = {}) {
  let calls = 0;
  const registry = {
    findOfType: (type: string, provider: string, id: string) =>
      (opts.known !== false && type === 'classifier' && `${provider}/${id}` === 'openrouter/typesafe/jev-1.13' ? JEV_MODEL : undefined),
    getProviderAuthStatus: () => ({ configured: opts.auth?.() ?? true }),
    classify: async (_model: unknown, context: { state: unknown; questions: Record<string, unknown> }, options?: { signal?: AbortSignal }) => {
      calls++;
      return classify(context, options?.signal);
    },
  } as unknown as JevRegistry;
  return { registry, calls: () => calls };
}

test('disabled / no registry / unknown model / no credentials: nothing is sent, each fails open with a reason', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  const ask = async (cfg: JevConfig, registry: JevRegistry | undefined) => {
    const runtime = createJevRuntime(() => cfg, { getRegistry: () => registry, getSessionRoot: () => root });
    assert.equal(runtime.available, false);
    const r = await runtime.ask({ state: { command: 'x' }, questions: QUESTIONS }, { questionId: 'q' });
    return r.ok ? 'ok' : r.reason;
  };
  const live = fakeRegistry(async () => okResult());
  assert.equal(await ask(config({ enabled: false }), live.registry), 'disabled');
  assert.equal(await ask(config(), undefined), 'no-registry');
  assert.equal(await ask(config({ model: 'jev-1.13.0' }), live.registry), 'unknown-model', 'a bare id is not a pi provider/model');
  assert.equal(await ask(config(), fakeRegistry(async () => okResult(), { auth: () => false }).registry), 'no-auth');
  assert.equal(live.calls(), 0);
  assert.match(await readLog(root), /"reason":"disabled"/);
}));

test('enrich hook: failure paths see empty answers, and the decision lands in telemetry', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  const outcomes: string[] = [];
  const { registry } = fakeRegistry(async () => okResult({ answers: {} }));
  const runtime = createJevRuntime(() => config(), { getRegistry: () => registry, getSessionRoot: () => root });
  const failed = await runtime.ask({ state: 's', questions: QUESTIONS }, {
    questionId: 'q',
    enrich: ({ ok, answers }) => { outcomes.push(`${ok}:${answers === null}`); return { verdict: 'unparsed' }; },
  });
  assert.deepEqual(failed.ok ? null : failed.reason, 'missing-answer:kind');
  assert.deepEqual(outcomes, ['false:true']);
  assert.match(await readLog(root), /"verdict":"unparsed"/);
}));

test('success path: noul goes out as pi bool and comes back as noul; cost is logged and booked, the body never is', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  let sent: Record<string, unknown> = {};
  const booked: UsageRecord[] = [];
  const { registry } = fakeRegistry(async (context) => { sent = context.questions; return okResult(); });
  const runtime = createJevRuntime(() => config(), { getRegistry: () => registry, getSessionRoot: () => root, appendUsage: (r) => booked.push(r) });
  assert.equal(runtime.available, true);
  const result = await runtime.ask({ state: { command: 'SECRET-CMD-XYZ' }, questions: QUESTIONS }, { questionId: 'epr-gate' });
  assert.deepEqual(sent.kind, { type: 'bool', instructions: 'Is this a test?', criteria: { true: 'Yes', false: 'No' } });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.answers.kind, { type: 'noul', noul: 0.9 });
    assert.equal(result.model, 'typesafe/jev-1.13-20260917');
    assert.deepEqual(result.usage, { inputTokens: 42, outputTokens: 3 });
  }
  assert.equal(booked.length, 1);
  assert.deepEqual({ ...booked[0], usage: undefined }, { kind: 'jev', provider: 'openrouter', model: 'typesafe/jev-1.13-20260917', usage: undefined, note: 'epr-gate' });
  const log = await readLog(root);
  assert.match(log, /"questionId":"epr-gate"/); assert.match(log, /"verdict":"answered"/); assert.match(log, /"stateHash":"/); assert.match(log, /"cost":0\.00012/);
  assert.ok(!log.includes('SECRET-CMD-XYZ'), 'telemetry discipline: no request bodies');
}));

test('choice and score questions pass through unchanged', async () => {
  assert.deepEqual(toClassifierQuestions({
    pick: { type: 'choice', instructions: 'Which?', criteria: { a: 'A', b: 'B' } },
    hard: { type: 'score', instructions: 'How hard?', criteria: ['easy', 'hard'] },
    gate: { type: 'noul', instructions: 'Gate?', criteria: { true: 'open' } },
  }), {
    pick: { type: 'choice', instructions: 'Which?', criteria: { a: 'A', b: 'B' } },
    hard: { type: 'score', instructions: 'How hard?', criteria: ['easy', 'hard'] },
    gate: { type: 'bool', instructions: 'Gate?', criteria: { true: 'open', false: 'No' } },
  });
});

test('telemetry sessionId: meta wins, the runtime dep is the fallback (obs-excerpt rows)', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  const { registry } = fakeRegistry(async () => okResult());
  const mk = (getSessionId?: () => string) => createJevRuntime(() => config(), { getRegistry: () => registry, getSessionRoot: () => root, getSessionId });
  await mk(() => 'sess-dep').ask({ state: 's', questions: QUESTIONS }, { questionId: 'obs-excerpt-window' });
  await mk(() => 'sess-dep').ask({ state: 's', questions: QUESTIONS }, { questionId: 'epr-diagnostic-gate', sessionId: 'sess-meta' });
  await mk().ask({ state: 's', questions: QUESTIONS }, { questionId: 'q' });
  const rows = (await readLog(root)).trim().split('\n').map((line) => JSON.parse(line) as { sessionId: string; mechanism: string });
  assert.ok(rows.every((r) => r.mechanism === 'jev'), 'every row keeps its mechanism tag');
  assert.deepEqual(rows.map((r) => r.sessionId), ['sess-dep', 'sess-meta', 'unknown']);
}));

test('breaker: two transport failures in a row skip jev for the open window, then it is retried', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  let clock = 1_000;
  let healthy = false;
  const fake = fakeRegistry(async () => (healthy ? okResult() : okResult({ stopReason: 'error', errorMessage: '502 Bad Gateway', answers: {} })));
  const runtime = createJevRuntime(() => config(), { now: () => clock, getRegistry: () => fake.registry, getSessionRoot: () => root });
  const ask = () => runtime.ask({ state: 's', questions: QUESTIONS }, { questionId: 'q' });
  assert.equal((await ask()).ok, false);
  assert.equal((await ask()).ok, false);
  assert.deepEqual(await ask(), { ok: false, reason: 'breaker-open', latencyMs: 0 });
  assert.equal(fake.calls(), 2, 'an open breaker sends no request');
  const rows = (await readLog(root)).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, 2, 'skipped asks write no rows; the tripping row carries the window');
  assert.equal(rows[0]!.error, '502 Bad Gateway');
  assert.equal(rows[1]!.breakerOpenedMs, JEV_BREAKER_OPEN_MS);
  clock += JEV_BREAKER_OPEN_MS;
  healthy = true;
  assert.equal((await ask()).ok, true, 'the window elapsed: jev is asked again');
  assert.equal(fake.calls(), 3);
}));

test('a provider module lost to a pi upgrade turns jev off for the process and is announced once', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  let announced = 0;
  const message = "Cannot find module '/opt/pi/dist/bundle/system-one-a1b2.js' imported from /opt/pi/dist/bundle/cli.js";
  for (const classify of [async () => { throw new Error(message); }, async () => okResult({ stopReason: 'error', errorMessage: message, answers: {} })] as Classify[]) {
    announced = 0;
    const fake = fakeRegistry(classify);
    const runtime = createJevRuntime(() => config(), { getRegistry: () => fake.registry, getSessionRoot: () => root, onStaleProcess: () => { announced++; } });
    const ask = () => runtime.ask({ state: 's', questions: QUESTIONS }, { questionId: 'q' });
    const first = await ask();
    assert.equal(first.ok ? 'ok' : first.reason, JEV_STALE_PROCESS);
    assert.equal(runtime.available, false);
    assert.deepEqual(await ask(), { ok: false, reason: JEV_STALE_PROCESS, latencyMs: 0 });
    assert.equal(fake.calls(), 1);
    assert.equal(announced, 1);
  }
}));

/** [case, classify impl, reason the ask fails open with] */
const FAILURE_CASES: Array<[string, Classify, string]> = [
  ['rate limited', async () => okResult({ stopReason: 'error', errorMessage: '429 Too Many Requests', answers: {} }), 'rate-limited'],
  ['provider error', async () => okResult({ stopReason: 'error', errorMessage: 'upstream failed', answers: {} }), 'provider-error'],
  ['thrown', async () => { throw new Error('ECONNRESET'); }, 'provider-error'],
  ['timeout', async (_context, signal) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    signal?.addEventListener('abort', () => resolve(okResult({ stopReason: 'aborted', answers: {} })));
    return promise;
  }, 'timeout'],
];

test('429 / provider error / throw / timeout: every one resolves with a fail-open reason', withCleanup(async (cleanup) => {
  const root = cleanup.tempDir('jev').path;
  for (const [name, classify, expected] of FAILURE_CASES) {
    const { registry } = fakeRegistry(classify);
    const runtime = createJevRuntime(() => config(), { getRegistry: () => registry, getSessionRoot: () => root });
    const result = await runtime.ask({ state: 's', questions: QUESTIONS }, { questionId: 'q' });
    assert.equal(result.ok ? 'ok' : result.reason, expected, name);
  }
  assert.match(await readLog(root), /"reason":"rate-limited"/);
}));

test('the available getter follows config reloads and pi logins', () => {
  const mutable = config();
  let loggedIn = true;
  const { registry } = fakeRegistry(async () => okResult(), { auth: () => loggedIn });
  const runtime = createJevRuntime(() => mutable, { getRegistry: () => registry });
  assert.equal(runtime.available, true);
  mutable.enabled = false;
  assert.equal(runtime.available, false, 'config reload must propagate');
  mutable.enabled = true;
  loggedIn = false;
  assert.equal(runtime.available, false, 'a logout must propagate');
});
