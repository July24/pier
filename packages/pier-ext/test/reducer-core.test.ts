/** D102 Evidence-Preserving Reducer core: the diagnostic-command list, credential shapes, receipt
 * validation, the receipt text the model reads, truncation-notice parsing and usage merging. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  containsLikelySecret, extractLikelySecretMatch, formatReceiptText, fullOutputPathFromNotice,
  isDiagnosticCommand, mergeUsage, REDUCER_RECEIPT_PREFIX, REDUCER_RECEIPT_SCHEMA, sha256Hex, validateReceipt,
} from '../src/reducer-core.ts';
/** Every top-level alternation plus a leading separator: ; & | ( ) whitespace. */
const DIAGNOSTIC_COMMANDS = [
  'npm test', 'pnpm test --run', 'cargo test --all', 'pytest tests/', 'node --test "test/*.test.ts"',
  'vitest run', 'make build', 'lake build', 'lake env lean Foo.lean', 'lean --run Main.lean', 'coq top',
  'cargo build --release', 'cargo check', 'zig build -Doptimize=ReleaseFast', 'python -m pytest tests',
  'python3 -m unittest discover', 'python3 -m py_compile main.py', 'ctest --output-on-failure',
  'cmake --build build', 'ninja all', 'go test ./...', 'bazel test //pkg:all', 'yarn test --watch=false',
  'make test', 'echo hi && cargo test', 'true; pytest -q', '(npm test)', 'a | jest', 'x&vitest run',
];
const NON_DIAGNOSTIC_COMMANDS = [
  'ls -la', 'git status', 'echo "done"',
  // A diagnostic word must not match inside a longer word.
  'makefile targets', 'makeup kit', 'leaning tower', 'coqtop -q', 'golist all', 'jesting around', 'npm run test',
];

test('isDiagnosticCommand: pins every alternation, separator and word boundary', () => {
  for (const cmd of DIAGNOSTIC_COMMANDS) assert.equal(isDiagnosticCommand(cmd), true, cmd);
  for (const cmd of NON_DIAGNOSTIC_COMMANDS) assert.equal(isDiagnosticCommand(cmd), false, cmd);
});

/** The value shape gates, never the bare keyword. */
const SECRET_TEXTS = [
  'Authorization: Bearer secret_token_12345', 'const api_key = "sk-1234567890abcdef"',
  'access_token: ghp_abcdef123456', '"api_key": "sk-1234567890abcdef123456"',
  // Quoted JSON forms: the opening quote must not shield the value shape.
  '"Authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"',
];
const NON_SECRET_TEXTS = [
  'Test failed at line 42: assert.equal(1, 2)', 'Standard compilation output ok',
  // 2026-09-17 trial false positives.
  'containsLikelySecret: detects credential patterns', '"Authorization":[]',
  'secret = require_app_credentials(settings)', 'authorization": "/oauth/v1/device_authorization",',
  'AccessToken      string `json:"accessToken"`',
];

test('containsLikelySecret: detects credential-shaped values, ignores prose shapes', () => {
  for (const text of SECRET_TEXTS) assert.equal(containsLikelySecret(text), true, text);
  for (const text of NON_SECRET_TEXTS) assert.equal(containsLikelySecret(text), false, text);
});

test('extractLikelySecretMatch: masks the value, keeps the keyword shape and a sha8', () => {
  const snippet = extractLikelySecretMatch('Error in run: api_key = "sk-supersecretkey1234567890"');
  assert.ok(snippet);
  assert.ok(snippet!.startsWith('api_key =')); assert.ok(snippet!.includes('<redacted:'));
  assert.ok(/sha8=[0-9a-f]{8}/.test(snippet!)); assert.ok(!snippet!.includes('supersecretkey'));
  // Same secret → same sha8 (correlatable across runs).
  const again = extractLikelySecretMatch('other line\napi_key = sk-supersecretkey1234567890 done');
  assert.ok(again); assert.equal(again!.slice(again!.indexOf('sha8=')), snippet!.slice(snippet!.indexOf('sha8=')));
  assert.equal(extractLikelySecretMatch('nothing here'), undefined);
});

const TEST_LOG = [
  'Running test suite...', 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '+ actual - expected', '+ 404', '- 200', '    at Context.<anonymous> (test/api.test.ts:45:12)',
  '1 failed, 12 passed',
].join('\n');

/** [name, source log, receipt fields, isError, expected reason (absent = accepted), fenced?, evidence lines] */
const RECEIPT_CASES: Array<[string, string, Record<string, unknown>, boolean, string?, boolean?, Array<number | undefined>?]> = [
  ['verifies byte-for-byte quotations and reports their line numbers', TEST_LOG,
    { status: 'failure', evidence: [
      { kind: 'failure', quote: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:' },
      { kind: 'summary', quote: '1 failed, 12 passed' },
    ] }, true, undefined, undefined, [2, 7]],
  ['rejects a slightly altered (hallucinated) quote', TEST_LOG,
    { status: 'failure', evidence: [{ kind: 'failure', quote: 'AssertionError: Expected values to be strictly equal:' }] },
    true, 'unverifiable-quote'],
  // The 2026-09-17 trial lost 3/8 workbench attempts to fenced output.
  ['accepts a receipt wrapped in a Markdown json fence', 'Error: boom\n1 failed, 0 passed',
    { status: 'failure', evidence: [{ kind: 'fatal', quote: 'Error: boom' }] }, true, undefined, true, [1]],
  ['an errored log needs failure evidence whatever status the model claims', 'Error: connection refused at port 8080',
    { status: 'success', evidence: [] }, true, 'missing-failure-evidence'],
  // Only summary evidence is provided for a panic.
  ['demands failure evidence when failure signals are present', 'panic: runtime error in thread main',
    { status: 'failure', evidence: [{ kind: 'summary', quote: 'panic: runtime error' }] }, true, 'missing-failure-evidence'],
];

test('validateReceipt: verifies quotations, accepts fenced output, and names every rejection reason', () => {
  for (const [name, log, fields, isError, reason, fenced, lines] of RECEIPT_CASES) {
    const receipt = JSON.stringify({ schema: REDUCER_RECEIPT_SCHEMA, source_sha256: sha256Hex(log), uncertain: false, ...fields });
    const res = validateReceipt(fenced ? `\`\`\`json\n${receipt}\n\`\`\`` : receipt, sha256Hex(log), log, isError);
    assert.equal(res.ok, !reason, name);
    if (!res.ok) assert.equal(res.reason, reason, name);
    else assert.deepEqual([res.value.status, ...res.value.evidence.map((e) => e.line)], ['failure', ...lines!], name);
  }
});

/** `mvn test | tail -30` on a failing run exits 0: the receipt must still carry the failure. */
const PIPED_JUNIT_FAILURE = [
  '[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.8 s <<< FAILURE! - in com.acme.OrderTest',
  '[ERROR] com.acme.OrderTest.totals  Time elapsed: 0.02 s  <<< FAILURE!',
  'org.opentest4j.AssertionFailedError: expected: <42> but was: <41>',
  '\tat com.acme.OrderTest.totals(OrderTest.java:31)',
  '[INFO] BUILD FAILURE',
].join('\n');
const CLEAN_BUILD = [
  '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0',
  '[INFO] 0 errors, no failures',
  '[INFO] BUILD SUCCESS',
].join('\n');

test('validateReceipt: a zero exit does not exempt a failing log from failure evidence', () => {
  const check = (log: string, evidence: unknown[]) => validateReceipt(
    JSON.stringify({ schema: REDUCER_RECEIPT_SCHEMA, source_sha256: sha256Hex(log), status: 'success', uncertain: false, evidence }),
    sha256Hex(log), log, false,
  );
  const summary = { kind: 'summary', quote: '[INFO] BUILD FAILURE' };
  const hidden = check(PIPED_JUNIT_FAILURE, [summary]);
  assert.equal(hidden.ok, false);
  if (!hidden.ok) assert.equal(hidden.reason, 'missing-failure-evidence');

  const quoted = check(PIPED_JUNIT_FAILURE, [summary, { kind: 'failure', quote: 'org.opentest4j.AssertionFailedError: expected: <42> but was: <41>' }]);
  assert.equal(quoted.ok, true);
  if (quoted.ok) assert.equal(quoted.value.status, 'success', 'status stays tied to the exit code');

  // `mvn …; echo exit $?` exits 0 on a failed build: the model's own reading of the status is ignored.
  const claimed = validateReceipt(JSON.stringify({
    schema: REDUCER_RECEIPT_SCHEMA, source_sha256: sha256Hex(PIPED_JUNIT_FAILURE), status: 'failure', uncertain: false,
    evidence: [{ kind: 'failure', quote: '[INFO] BUILD FAILURE' }],
  }), sha256Hex(PIPED_JUNIT_FAILURE), PIPED_JUNIT_FAILURE, false);
  assert.equal(claimed.ok && claimed.value.status, 'success');

  assert.equal(check(CLEAN_BUILD, [{ kind: 'summary', quote: '[INFO] BUILD SUCCESS' }]).ok, true, 'zero-count forms are not failure signals');
  assert.equal(check(CLEAN_BUILD.replace('Errors: 0', 'Errors: 10'), []).ok, false, 'a non-zero count still is');
  // Verbose passing runs name their tests after the failures they cover.
  for (const passing of [
    'running 2 tests\ntest parse_error_returns_none ... ok\ntest rejects_panic_payload ... ok\n\ntest result: ok. 2 passed; 0 failed; 0 ignored',
    '=== RUN   TestTimeout\n--- PASS: TestTimeout (0.00s)\nPASS\nok  \tacme/net\t0.012s',
    'tests/test_api.py::test_raises_exception PASSED\ntests/test_api.py::test_assert_message PASSED\n2 passed in 0.03s',
    '[INFO] Running com.acme.ErrorHandlerTest\n[INFO] Tests run: 4, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS',
    '✔ rejects timeout errors (1.2ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0',
  ]) assert.equal(check(passing, []).ok, true, passing.split('\n')[0]);
  for (const failing of [
    'test parse ... FAILED\nthread \'parse\' panicked at src/lib.rs:9:5',
    '--- FAIL: TestTimeout (0.00s)',
    'error[E0308]: mismatched types',
    'AssertionError: expected 1 to equal 2\n1 failed, 3 passed',
    TEST_LOG.split('\n').slice(0, 2).join('\n'), // `AssertionError [ERR_ASSERTION]:` header alone
    'ℹ pass 12\nℹ fail 1',
    'ok 1 - parses\nnot ok 2 - rejects\n# fail 1',
    '  12 passing (40ms)\n  1 failing',
  ]) assert.equal(check(failing, []).ok, false, failing.split('\n')[0]);
});

test('validateReceipt: a schema mismatch names the fields', () => {
  const res = validateReceipt(JSON.stringify({ schema: REDUCER_RECEIPT_SCHEMA, source_sha256: 'other', evidence: {} }), sha256Hex('log'), 'log', false);
  assert.deepEqual(res, { ok: false, reason: 'schema-mismatch', fields: ['source_sha256', 'uncertain', 'evidence'] });
});

test('formatReceiptText: banner, per-evidence lines and the readback/authority footer', () => {
  const base = {
    command: 'npm test', sourceHash: 'a'.repeat(64), sourceBytes: 15000, sourceLines: 200,
    sourceArtifactPath: '/tmp/session/objects/a.txt', model: 'gemini-3.8-flash-high',
  };
  const receipt = formatReceiptText({
    ...base,
    totalTokens: 520,
    validated: {
      status: 'failure', uncertain: false,
      evidence: [
        { kind: 'fatal', line: undefined, quote: 'boom', quoteSha256: 'b'.repeat(64) },
        { kind: 'failure', line: 42, quote: 'AssertionError: expected 1 to equal 2', quoteSha256: 'c'.repeat(64) },
      ],
    },
  });
  const lines = receipt.split('\n');
  assert.equal(lines[0], REDUCER_RECEIPT_PREFIX); assert.ok(lines.every((line) => !line.includes('\r')), 'receipt stays LF-joined');
  assert.match(receipt, /- kind=fatal line=\? /, 'an unknown line number renders as ?'); assert.match(receipt, /- kind=failure line=42 /);
  assert.match(receipt, /source_artifact=\/tmp\/session\/objects\/a\.txt/); assert.match(receipt, /reducer_model=gemini-3\.8-flash-high/);
  assert.match(receipt, /readback=use bash with explicit range on \/tmp\/session\/objects\/a\.txt/);
  // The receipt is evidence, not a verdict: the model must keep adjudicating.
  assert.match(receipt, /authority=this receipt is verified evidence only.*pass\/fail adjudication/);
  // A known provider is recorded for cost attribution; an unknown one is omitted, not faked.
  assert.equal(receipt.includes('reducer_provider='), false);
  const withProvider = formatReceiptText({ ...base, provider: 'cliproxy', validated: { status: 'success', uncertain: false, evidence: [] } });
  assert.match(withProvider, /reducer_provider=cliproxy/);
});

/** [name, text, expected path] — the first four are the shapes pi appends to a large bash result. */
const NOTICE_CASES: Array<[string, string, string | undefined]> = [
  ['plain notice', '[Showing lines 1-2000 of 5000. Full output: /tmp/pi-bash-a1.log]', '/tmp/pi-bash-a1.log'],
  ['byte-limit notice', '[Showing lines 1-2000 of 5000 (50KB limit). Full output: /tmp/pi-bash-b2.log]', '/tmp/pi-bash-b2.log'],
  ['long-line notice', '[Showing last 50KB of line 12 (line is 80KB). Full output: /tmp/pi-bash-c3.log]', '/tmp/pi-bash-c3.log'],
  ['notice after an exit line', 'Command exited with code 1\n\n[Output truncated. Full output: /tmp/pi-bash-d4.log]', '/tmp/pi-bash-d4.log'],
  // The notice is the only source consulted; anything else must yield nothing.
  ['no notice at all', 'plain log without a truncation footer', undefined],
  ['notice without a path', '[Showing lines 1-5 of 10]', undefined],
  ['empty path', 'Full output:   ', undefined],
  ['unbracketed phrase in the log', 'Full output: /tmp/pi-bash-decoy.log\nstill running', undefined],
  // When several bracketed notices appear, the trailing one (pi's own) wins.
  ['trailing notice wins', '[Showing lines 1-2 of 9. Full output: /tmp/pi-bash-early.log]\nmore log\n[Showing lines 1-2 of 90. Full output: /tmp/pi-bash-late.log]', '/tmp/pi-bash-late.log'],
];

test('fullOutputPathFromNotice: recovers the path from every pi truncation notice shape', () => {
  for (const [name, text, expected] of NOTICE_CASES) assert.equal(fullOutputPathFromNotice(text), expected, name);
});

test('mergeUsage: always returns a COMPLETE pi Usage (footer reads cost.total unguarded)', () => {
  // Regression guard: a partial object crashed pi's footer renderer (2026-09-13, subagent pane).
  const empty = mergeUsage();
  assert.deepEqual(Object.keys(empty).sort(), ['cacheRead', 'cacheWrite', 'cost', 'input', 'output', 'totalTokens']);
  assert.deepEqual(Object.keys(empty.cost).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'total']);
  for (const [k, v] of Object.entries(empty)) if (k !== 'cost') assert.equal(typeof v, 'number', `${k} must be numeric`);
  for (const v of Object.values(empty.cost)) assert.equal(typeof v, 'number');
});

test('mergeUsage: sums both sides field by field and tolerates missing cost', () => {
  const merged = mergeUsage(
    { input: 100, output: 10, totalTokens: 110 },
    { input: 5, output: 7, cacheRead: 3, cacheWrite: 2, totalTokens: 17, cost: { total: 0.25, input: 0.1 } },
  );
  assert.deepEqual(merged, {
    input: 105, output: 17, cacheRead: 3, cacheWrite: 2, totalTokens: 127,
    cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
  });
});
