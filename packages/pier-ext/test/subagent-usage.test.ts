/** D178: worker session spend is summed per provider/model and reported once per line range. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countWorkerUsage, readWorkerUsage, type UsageRecord } from '../src/subagent-usage.ts';

const usage = (input: number, output: number, total: number) => ({
  input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
  cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
});
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const assistant = (model: string, u: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: 'message', message: { role: 'assistant', provider: 'anthropic', model, usage: u, ...extra } });

function sessionFile(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'pier-usage-')), 'worker.jsonl');
  writeFileSync(file, content);
  return file;
}

test('readWorkerUsage: per-model sums over assistant, toolResult, usage and compaction entries', () => {
  const file = sessionFile(
    line({ type: 'session', id: 's1' })
    + assistant('opus', usage(100, 10, 1))
    + line({ type: 'message', message: { role: 'toolResult', usage: usage(5, 1, 0.5) } })
    + assistant('opus-alias', usage(20, 2, 0.2), { responseModel: 'opus' })
    + line({ type: 'usage', kind: 'cache_warm', provider: 'openrouter', model: 'jev', usage: usage(7, 0, 0.07) })
    + line({ type: 'compaction', summary: 's', usage: usage(30, 3, 0.3) })
    + line({ type: 'message', message: { role: 'user', content: 'hi' } }),
  );
  const read = readWorkerUsage(file, 0)!;
  assert.equal(read.linesCounted, 7);
  const byKey = new Map(read.buckets.map((b) => [`${b.provider}/${b.model}`, b.usage]));
  assert.deepEqual([...byKey.keys()].sort(), ['anthropic/opus', 'openrouter/jev']);
  // responseModel wins over model; toolResult and compaction ride on the preceding assistant's model.
  assert.equal(byKey.get('anthropic/opus')!.input, 155);
  assert.equal(byKey.get('anthropic/opus')!.output, 16);
  assert.ok(Math.abs(byKey.get('anthropic/opus')!.cost.total - 2) < 1e-9);
  assert.equal(byKey.get('openrouter/jev')!.input, 7);
});

test('readWorkerUsage: a toolResult with no assistant in the read window goes to unknown/tools', () => {
  const file = sessionFile(line({ type: 'message', message: { role: 'toolResult', usage: usage(4, 0, 0.1) } }));
  assert.deepEqual(readWorkerUsage(file, 0)!.buckets.map((b) => `${b.provider}/${b.model}`), ['unknown/tools']);
});

type CountEntry = Parameters<typeof countWorkerUsage>[0];
const MASTER = 'master-session-id';

test('countWorkerUsage: a second settlement reports only the delta; a partial trailing line waits', () => {
  const file = sessionFile(assistant('opus', usage(100, 10, 1)));
  const entry: CountEntry = { sessionFile: file, slug: 'fix-bug', description: 'fix the bug' };
  const records: UsageRecord[] = [];
  const append = (r: UsageRecord) => { records.push(r); };

  assert.equal(countWorkerUsage(entry, append, MASTER), true);
  assert.equal(entry.usageCountedLines, 1);
  assert.equal(entry.usageCountedFile, file);
  assert.equal(records.length, 1);
  assert.deepEqual({ ...records[0]!, usage: records[0]!.usage.input }, { kind: 'subagent', provider: 'anthropic', model: 'opus', usage: 100, note: 'fix-bug' });

  // A revived worker appends to the same file; half its next line is flushed so far.
  const next = assistant('opus', usage(40, 4, 0.4));
  appendFileSync(file, line({ type: 'message', message: { role: 'user', content: 'go on' } }) + next.slice(0, 20));
  records.length = 0;
  assert.equal(countWorkerUsage(entry, append, MASTER), true, 'the complete user line still advances the count');
  assert.equal(entry.usageCountedLines, 2);
  assert.equal(records.length, 0, 'no spend yet: the assistant line is partial');

  appendFileSync(file, next.slice(20));
  assert.equal(countWorkerUsage(entry, append, MASTER), true);
  assert.equal(entry.usageCountedLines, 3);
  assert.deepEqual(records.map((r) => r.usage.input), [40], 'only the delta, never the first 100 again');

  records.length = 0;
  assert.equal(countWorkerUsage(entry, append, MASTER), false, 'nothing new: no append, nothing to persist');
  assert.equal(records.length, 0);
});

test('countWorkerUsage: a different session file (fresh revive, reattribution) starts at line zero', () => {
  const first = sessionFile(assistant('opus', usage(100, 0, 1)) + assistant('opus', usage(50, 0, 1)));
  const entry: CountEntry = { sessionFile: first, description: 'd' };
  const records: number[] = [];
  countWorkerUsage(entry, (r) => { records.push(r.usage.input); }, MASTER);
  assert.equal(entry.usageCountedLines, 2);
  entry.sessionFile = sessionFile(assistant('opus', usage(7, 0, 1)));
  assert.equal(countWorkerUsage(entry, (r) => { records.push(r.usage.input); }, MASTER), true);
  assert.deepEqual(records, [150, 7], 'the old count would have skipped the new file\'s only line');
  assert.equal(entry.usageCountedLines, 1);
});

test('countWorkerUsage: no session file, a missing file or the master\'s own transcript is a no-op', () => {
  const records: UsageRecord[] = [];
  const append = (r: UsageRecord) => { records.push(r); };
  assert.equal(countWorkerUsage({ sessionFile: null, description: 'd' }, append, MASTER), false);
  const missing: CountEntry = { sessionFile: join(tmpdir(), 'pier-usage-missing', 'nope.jsonl'), description: 'd' };
  assert.equal(countWorkerUsage(missing, append, MASTER), false);
  assert.equal(missing.usageCountedLines, undefined);
  // A row mis-attributed to the master's transcript: its spend is already on the master's books.
  const dir = mkdtempSync(join(tmpdir(), 'pier-usage-'));
  const masterFile = join(dir, `2026-12-08T10-00-00-000Z_${MASTER}.jsonl`);
  writeFileSync(masterFile, assistant('opus', usage(9, 9, 9)));
  const self: CountEntry = { sessionFile: masterFile, description: 'd' };
  assert.equal(countWorkerUsage(self, append, MASTER), false);
  assert.equal(self.usageCountedLines, undefined);
  assert.equal(records.length, 0);
});

test('countWorkerUsage: a throwing appendUsage does not block other buckets and the count still advances', () => {
  const file = sessionFile(assistant('a', usage(1, 0, 0.1)) + assistant('b', usage(2, 0, 0.2)));
  const seen: string[] = [];
  const entry: CountEntry = { sessionFile: file, description: 'd' };
  countWorkerUsage(entry, (r) => { seen.push(r.model); if (r.model === 'a') throw new Error('boom'); }, MASTER);
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(entry.usageCountedLines, 2);
});
