/**
 * D178: model spend a worker's session file holds but the master's session does not. Read once at
 * settlement from the last counted line; the poller reports each per-model sum via `appendUsage`.
 */
import { readFileSync } from 'node:fs';
import { isPlainObject } from './guards.ts';
import { bareSessionId } from './session-tail.ts';
import type { SubEntry } from './subagent-core.ts';

/** Structural twin of pi-ai's `Usage` (no new package dependency for a type). */
export interface WorkerUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface UsageRecord {
  kind: string;
  provider: string;
  model: string;
  usage: WorkerUsage;
  note?: string;
}

export interface WorkerUsageBucket {
  provider: string;
  model: string;
  usage: WorkerUsage;
}

export interface WorkerUsageRead {
  buckets: WorkerUsageBucket[];
  /** Complete lines consumed so far (the next read's `fromLine`); a trailing partial line is excluded. */
  linesCounted: number;
}

const FALLBACK_BUCKET = { provider: 'unknown', model: 'tools' } as const;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' && v ? v : '');

function emptyUsage(): WorkerUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function addUsage(into: WorkerUsage, raw: Record<string, unknown>): void {
  into.input += num(raw.input);
  into.output += num(raw.output);
  into.cacheRead += num(raw.cacheRead);
  into.cacheWrite += num(raw.cacheWrite);
  into.totalTokens += num(raw.totalTokens);
  const c = raw.cost;
  if (isPlainObject(c)) {
    into.cost.input += num(c.input);
    into.cost.output += num(c.output);
    into.cost.cacheRead += num(c.cacheRead);
    into.cost.cacheWrite += num(c.cacheWrite);
    into.cost.total += num(c.total);
  }
}

/**
 * Sum usage per `provider/model` over the complete lines from `fromLine`. Sources: assistant
 * messages, toolResult messages carrying usage (a worker's own EPR calls), `usage` entries, and
 * compaction/branch_summary entries. A toolResult/compaction/branch_summary has no model of its own;
 * it is charged to the latest assistant message's model in the same read (the worker's own model ran
 * it), else to `unknown/tools`. Returns null when the file cannot be read.
 */
export function readWorkerUsage(file: string, fromLine: number): WorkerUsageRead | null {
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch {
    return null;
  }
  const buckets = new Map<string, WorkerUsageBucket>();
  const add = (provider: string, model: string, raw: Record<string, unknown>): void => {
    const key = `${provider}/${model}`;
    let b = buckets.get(key);
    if (!b) { b = { provider, model, usage: emptyUsage() }; buckets.set(key, b); }
    addUsage(b.usage, raw);
  };

  let lastModel: { provider: string; model: string } | null = null;
  let line = 0;
  let pos = 0;
  // Skip counted lines on raw bytes: a multi-MB transcript is never decoded for lines already reported.
  while (line < fromLine) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    pos = nl + 1;
    line++;
  }
  while (true) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break; // no terminator: a partial trailing line, counted once complete
    const start = pos;
    pos = nl + 1;
    line++;
    if (nl === start || (nl === start + 1 && buf[start] === 13)) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(buf.toString('utf8', start, nl));
    } catch {
      continue; // a corrupt complete line is consumed, never retried
    }
    if (!isPlainObject(entry)) continue;
    const type = entry.type;
    if (type === 'message' && isPlainObject(entry.message)) {
      const msg = entry.message;
      if (msg.role === 'assistant') {
        const provider = str(msg.provider) || FALLBACK_BUCKET.provider;
        const model = str(msg.responseModel) || str(msg.model) || FALLBACK_BUCKET.model;
        lastModel = { provider, model };
        if (isPlainObject(msg.usage)) add(provider, model, msg.usage);
      } else if (msg.role === 'toolResult' && isPlainObject(msg.usage)) {
        add(lastModel?.provider ?? FALLBACK_BUCKET.provider, lastModel?.model ?? FALLBACK_BUCKET.model, msg.usage);
      }
    } else if (type === 'usage' && isPlainObject(entry.usage)) {
      add(str(entry.provider) || FALLBACK_BUCKET.provider, str(entry.model) || FALLBACK_BUCKET.model, entry.usage);
    } else if ((type === 'compaction' || type === 'branch_summary') && isPlainObject(entry.usage)) {
      add(lastModel?.provider ?? FALLBACK_BUCKET.provider, lastModel?.model ?? FALLBACK_BUCKET.model, entry.usage);
    }
  }
  const nonZero = [...buckets.values()].filter(({ usage: u }) =>
    u.input !== 0 || u.output !== 0 || u.cacheRead !== 0 || u.cacheWrite !== 0 || u.totalTokens !== 0 || u.cost.total !== 0);
  // A file shorter than the stored count (rewritten?) keeps the old count: never re-report.
  return { buckets: nonZero, linesCounted: Math.max(line, fromLine) };
}

/**
 * D178, every settle path (poller, pipe reply, foreground): report the worker's spend since the
 * stored count and advance it. Returns true when the count moved (caller persists). The count is
 * bound to the file it was taken from: a revive into a fresh session or a reattributed file starts
 * over instead of skipping lines of an unrelated file. A file that is the master's own transcript
 * (a known mis-attribution) is never billed: its spend is already on the master's books.
 * Never throws. A throwing `appendUsage` for one bucket does not stop the others and the count still
 * advances: a retry would double-record the buckets that did land, worse than dropping one record.
 */
export function countWorkerUsage(
  entry: Pick<SubEntry, 'sessionFile' | 'usageCountedLines' | 'usageCountedFile' | 'slug' | 'description'>,
  appendUsage: (record: UsageRecord) => void,
  masterSessionId: string,
): boolean {
  const file = entry.sessionFile;
  if (!file) return false;
  if (bareSessionId(file) === masterSessionId) return false;
  const from = entry.usageCountedFile === file ? entry.usageCountedLines ?? 0 : 0;
  const read = readWorkerUsage(file, from);
  if (!read || read.linesCounted === from) return false;
  const note = entry.slug || entry.description;
  for (const b of read.buckets) {
    try {
      appendUsage({ kind: 'subagent', provider: b.provider, model: b.model, usage: b.usage, note });
    } catch { /* one rejected record must not block the rest */ }
  }
  entry.usageCountedLines = read.linesCounted;
  entry.usageCountedFile = file;
  return true;
}
