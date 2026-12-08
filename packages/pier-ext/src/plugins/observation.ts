/**
 * D101 ObservationPack plugin: the `obs_recall` tool plus the `context` interceptor projecting
 * placeholders for large tool results after their first fullSends requests (JSONL stays intact).
 * Cache-aware packing decisions, role visibility gates, append-only telemetry.
 */
import type {
  ContextEvent,
  ContextEventResult,
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { containsReducerReceipt, countLines, deriveObservationId, estimateTokens, formatObservationPlaceholder, isObservationId, sha256Hex, shouldPackForCache } from '../observation-core.ts';
import { appendEfficiencyLog, efficiencyLogPath, observationObjectExists, observationObjectPath, readStoredObjectChunk, resolveSessionRoot, storeContentAddressedObject } from '../efficiency-store.ts';
import { resolveEfficiencyConfig, type EfficiencyConfig, type ObservationPackConfig } from '../efficiency-config-core.ts';
import { resolveCacheRatioFromCost } from '../compact-economics-core.ts';
import { toolError } from '../tool-error.ts';

export const RECALL_TOOL_NAME = 'obs_recall';
const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_MAX_LINES = 400;
const MAX_MEMO_ENTRIES = 256;
const MAX_BATCH_PACK_ITEMS = 20;
const MAX_BATCH_PACK_BYTES = 10 * 1024 * 1024;

const loggedPackedObsIds = new Set<string>();

interface MemoizedPlaceholder { placeholder: string; obsId: string }

const placeholderMemo = new Map<string, MemoizedPlaceholder>();
/** Memo keys a cancelled compaction's batch pack handed back: their stored objects stay on disk for
 *  recall, but the projection must not resurrect them through the resume path. */
const revokedMemoKeys = new Set<string>();

/** Subset of pi context messages this plugin reads; anything else is left untouched. */
interface ContextMessage { role?: unknown; isError?: unknown; toolName?: unknown; toolCallId?: unknown; content?: unknown }

/** Text blocks of a non-error, text-only tool result plus the joined-content length (blocks are
 * joined with newlines). Null leaves the message untouched. Shared by the projection fast path and
 * the compaction batch path so eligibility cannot drift. */
function toolResultContent(msg: unknown): { texts: string[]; charLength: number } | null {
  const m = msg as ContextMessage | undefined;
  if (!m || m.role !== 'toolResult' || m.isError) return null;
  const content = m.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  if (!content.every((b) => b && b.type === 'text' && typeof b.text === 'string')) return null;
  const texts = (content as Array<{ text: string }>).map((b) => b.text);
  return { texts, charLength: texts.length - 1 + texts.reduce((n, text) => n + text.length, 0) };
}

function buildPlaceholder(
  toolName: string,
  toolCallId: string,
  text: string,
  textBytes: number,
  contentHash: string,
  obsConfig: ObservationPackConfig,
  middle?: ExcerptMiddlePick,
): { id: string; placeholder: string } {
  const id = deriveObservationId(toolName, toolCallId, contentHash);
  return {
    id,
    placeholder: formatObservationPlaceholder({
      id,
      toolName,
      bytes: textBytes,
      lines: countLines(text),
      tokens: estimateTokens(text),
      text,
      fullSends: obsConfig.fullSends,
      excerptBudget: obsConfig.excerptBytes,
      middle,
    }),
  };
}

function memoKeyFor(sessionRoot: string, toolCallId: string, charLength: number): string {
  return `${sessionRoot}:${toolCallId}:${charLength}`;
}

function rememberPlaceholder(
  sessionRoot: string,
  toolCallId: string,
  charLength: number,
  placeholder: string,
  obsId: string,
): void {
  if (placeholderMemo.size >= MAX_MEMO_ENTRIES) {
    const oldest = placeholderMemo.keys().next().value;
    if (oldest) placeholderMemo.delete(oldest);
  }
  const key = memoKeyFor(sessionRoot, toolCallId, charLength);
  revokedMemoKeys.delete(key);
  placeholderMemo.set(key, { placeholder, obsId });
}

/** Tokens the provider re-reads for one message: text, thinking and tool-call arguments. Counting
 *  text blocks alone missed most of an assistant turn. */
function messageTokens(msg: unknown): number {
  if (!msg || typeof msg !== 'object' || !('content' in msg)) return 0;
  const content = msg.content;
  if (typeof content === 'string') return estimateTokens(content);
  if (!Array.isArray(content)) return 0;
  let tokens = 0;
  for (const block of content as unknown[]) {
    if (!block || typeof block !== 'object') continue;
    if ('text' in block && typeof block.text === 'string') tokens += estimateTokens(block.text);
    else if ('thinking' in block && typeof block.thinking === 'string') tokens += estimateTokens(block.thinking);
    else if ('arguments' in block) tokens += estimateTokens(JSON.stringify(block.arguments ?? null));
  }
  return tokens;
}

/** Append one observation.jsonl record; telemetry is always best-effort. */
async function logObservation(sessionRoot: string, fields: Record<string, unknown>): Promise<void> {
  try {
    await appendEfficiencyLog(efficiencyLogPath(sessionRoot, 'observation'), {
      schema: 'pier-efficiency/1',
      mechanism: 'observationPack',
      ts: new Date().toISOString(),
      ...fields,
    });
  } catch {
  }
}

export function clearObservationMemoForTest(): void {
  placeholderMemo.clear();
  loggedPackedObsIds.clear();
  revokedMemoKeys.clear();
}

interface ExcerptMiddlePick {
  text: string;
  label: string;
}

/** P0-3 seam: batched middle-window picker (jev-backed), one result per item in order; null keeps
 *  the legacy head+tail halves. A whole compaction batch is one call. */
export type PickMiddleExcerpts = (
  items: ReadonlyArray<{ obsId: string; text: string }>,
  excerptBudgetBytes: number,
) => Promise<ReadonlyArray<ExcerptMiddlePick | null>>;

/** Build the OCC `onBeforeCompact` hook: role-gated, config-gated batch packing of the branch's
 * large tool results before `ctx.compact()` rewrites the prefix. Resolves to an undo that hands the
 * packed outputs back in full when the compaction does not commit (cancel or failure): otherwise the
 * model had to recall what a compaction that never happened folded. Exported so the gate behaviour
 * is unit-testable without index.ts. */
export function createCompactionBatchPackHook(deps: {
  getObsConfig: () => ObservationPackConfig;
  getSessionId?: () => string | undefined;
  pickMiddleExcerpts?: PickMiddleExcerpts;
}): (sessionRoot: string, ctx: unknown) => Promise<(() => void) | void> {
  return async (sessionRoot: string, ctx: unknown): Promise<(() => void) | void> => {
    const obsConfig = deps.getObsConfig();
    if (!obsConfig.enabled) return;

    const branch = (ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } })
      ?.sessionManager?.getBranch?.() ?? [];
    const messages = branch.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const e = entry as { type?: unknown; message?: unknown };
      return e.type === 'message' && e.message ? [e.message] : [];
    });

    const packedKeys: string[] = [];
    await batchPackObservations({
      sessionRoot,
      sessionId: deps.getSessionId?.(),
      messages,
      obsConfig,
      pickMiddleExcerpts: deps.pickMiddleExcerpts,
      packedKeys,
    });
    if (packedKeys.length === 0) return;
    return () => {
      for (const key of packedKeys) {
        placeholderMemo.delete(key);
        revokedMemoKeys.add(key);
      }
    };
  };
}

/** Shared packing primitive: memo + telemetry live here so the projection and batch paths cannot
 * diverge. Returns the placeholder, or null when the object could not be stored. */
async function packOneMessage(opts: {
  sessionRoot: string;
  toolName: string;
  toolCallId: string;
  text: string;
  textBytes: number;
  charLength: number;
  contentHash: string;
  obsId: string;
  obsConfig: ObservationPackConfig;
  /** `extra` carries audit fields such as `source: 'compaction'`, `sendCount`, `rewriteTokens`. */
  log?: { logEnabled: boolean; event: 'packed' | 'packed-batch'; sessionId?: string; extra?: Record<string, unknown> };
  pickMiddleExcerpts?: PickMiddleExcerpts;
  /** Prefetched middle excerpt (the batch path picks for all items in one call); null/undefined = none. */
  middle?: ExcerptMiddlePick | null;
  /** Receives the memo key of a stored placeholder (batch undo). */
  packedKeys?: string[];
}): Promise<string | null> {
  const { sessionRoot, toolName, toolCallId, text, textBytes, charLength, contentHash, obsConfig, log, pickMiddleExcerpts } = opts;
  const middle = opts.middle !== undefined
    ? (opts.middle ?? undefined)
    : pickMiddleExcerpts
      ? (await pickMiddleExcerpts([{ obsId: opts.obsId, text }], obsConfig.excerptBytes))[0] ?? undefined
      : undefined;
  const { id: obsId, placeholder } = buildPlaceholder(toolName, toolCallId, text, textBytes, contentHash, obsConfig, middle);
  const originalTokens = estimateTokens(text);
  const placeholderTokens = estimateTokens(placeholder);

  try {
    await storeContentAddressedObject(observationObjectPath(sessionRoot, obsId), text, {
      bytes: textBytes,
      hash: contentHash,
      lines: countLines(text),
    });
  } catch {
    return null;
  }

  rememberPlaceholder(sessionRoot, toolCallId, charLength, placeholder, obsId);
  opts.packedKeys?.push(memoKeyFor(sessionRoot, toolCallId, charLength));

  if (log?.logEnabled && !loggedPackedObsIds.has(obsId)) {
    loggedPackedObsIds.add(obsId);
    await logObservation(sessionRoot, {
      event: log.event,
      sessionId: log.sessionId ?? 'unknown',
      obsId,
      toolName,
      originalBytes: textBytes,
      originalTokens,
      placeholderTokens,
      grossSavedTokens: Math.max(0, originalTokens - placeholderTokens),
      ...(log.extra ?? {}),
    });
  }

  return placeholder;
}

/** One packable message: a non-error, text-only tool result over the size threshold. */
interface PackCandidate {
  toolName: string;
  toolCallId: string;
  text: string;
  textBytes: number;
  charLength: number;
  contentHash: string;
  obsId: string;
}

function packCandidateAt(
  messages: readonly unknown[],
  index: number,
  sessionRoot: string,
  minBytes: number,
): PackCandidate | null {
  const msg = messages[index] as ContextMessage | undefined;
  const content = toolResultContent(msg);
  if (!content) return null;
  const { texts, charLength } = content;
  const text = texts.join('\n');
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes < minBytes) return null;
  const toolName = typeof msg?.toolName === 'string' ? msg.toolName : 'tool';
  const toolCallId = typeof msg?.toolCallId === 'string' ? msg.toolCallId : `call_${index}`;
  if (placeholderMemo.has(memoKeyFor(sessionRoot, toolCallId, charLength))) return null;
  if (containsReducerReceipt(text)) return null;
  const contentHash = sha256Hex(text);
  return {
    toolName,
    toolCallId,
    text,
    textBytes,
    charLength,
    contentHash,
    obsId: deriveObservationId(toolName, toolCallId, contentHash),
  };
}

/** Results the model re-reads across many steps, kept out of the send-count projection: a recalled
 *  chunk (packing it again just forces another recall), a skill's SKILL.md (operating instructions),
 *  and a subagent's report (the deliverable the master waited for; one 29 KB report took two recalls
 *  to read). The compaction batch still packs them. */
function staysFullWhileLive(messages: readonly unknown[], index: number): boolean {
  const msg = messages[index] as ContextMessage | undefined;
  if (msg?.toolName === RECALL_TOOL_NAME || msg?.toolName === 'subagent') return true;
  if (msg?.toolName !== 'read' || typeof msg.toolCallId !== 'string') return false;
  for (let i = index - 1; i >= 0; i--) {
    const prior = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (prior?.role !== 'assistant' || !Array.isArray(prior.content)) continue;
    for (const block of prior.content as Array<{ type?: unknown; id?: unknown; arguments?: unknown }>) {
      if (block?.type !== 'toolCall' || block.id !== msg.toolCallId) continue;
      const path = (block.arguments as { path?: unknown } | null | undefined)?.path;
      return typeof path === 'string' && /(^|[\\/])SKILL\.md$/.test(path);
    }
  }
  return false;
}

/** A resumed process starts with an empty memo, but the content-addressed object is still on disk.
 *  Rebuild the deterministic placeholder from it instead of asking jev again, rewriting the object,
 *  and logging the same saving twice. Returns null when the object is not (verifiably) there. */
async function reusePackedObservation(
  candidate: PackCandidate,
  sessionRoot: string,
  obsConfig: ObservationPackConfig,
): Promise<string | null> {
  if (!(await observationObjectExists(sessionRoot, candidate.obsId, candidate.textBytes))) return null;
  const { placeholder } = buildPlaceholder(
    candidate.toolName,
    candidate.toolCallId,
    candidate.text,
    candidate.textBytes,
    candidate.contentHash,
    obsConfig,
  );
  rememberPlaceholder(sessionRoot, candidate.toolCallId, candidate.charLength, placeholder, candidate.obsId);
  return placeholder;
}

export async function batchPackObservations(opts: {
  sessionRoot: string;
  sessionId?: string;
  messages: readonly unknown[];
  obsConfig: ObservationPackConfig;
  limits?: { maxItems?: number; maxBytes?: number };
  pickMiddleExcerpts?: PickMiddleExcerpts;
  /** Receives the memo key of every newly packed output. */
  packedKeys?: string[];
}): Promise<number> {
  const { sessionRoot, sessionId, messages, obsConfig } = opts;
  if (!obsConfig.enabled || !sessionRoot || !Array.isArray(messages)) return 0;

  const maxItems = opts.limits?.maxItems ?? MAX_BATCH_PACK_ITEMS;
  const maxBytes = opts.limits?.maxBytes ?? MAX_BATCH_PACK_BYTES;

  // Pass 1 — select with the deterministic checks (memo, receipt, size, existing store object, soft
  // byte cap). A reused object is memoized here, so no jev ask, write, or telemetry follows for it.
  const candidates: PackCandidate[] = [];
  let selectedBytes = 0;
  for (let i = 0; i < messages.length && candidates.length < maxItems; i++) {
    const candidate = packCandidateAt(messages, i, sessionRoot, obsConfig.thresholdBytes);
    if (!candidate) continue;
    if (await reusePackedObservation(candidate, sessionRoot, obsConfig)) continue;
    if (selectedBytes + candidate.textBytes > maxBytes && candidates.length > 0) break;
    selectedBytes += candidate.textBytes;
    candidates.push(candidate);
  }
  if (candidates.length === 0) return 0;

  // Pass 2 — one batched pick for every selected output: per-item asks were a 6-20-way burst that
  // all failed together when jev was down.
  const picker = opts.pickMiddleExcerpts;
  const middles = picker
    ? await picker(candidates.map((c) => ({ obsId: c.obsId, text: c.text })), obsConfig.excerptBytes)
    : [];

  let packedCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const packed = await packOneMessage({
      sessionRoot,
      ...candidate,
      obsConfig,
      log: { logEnabled: obsConfig.logEnabled, event: 'packed-batch', sessionId, extra: { source: 'compaction' } },
      middle: picker ? (middles[i] ?? null) : undefined,
      packedKeys: opts.packedKeys,
    });
    if (packed) packedCount++;
  }
  return packedCount;
}

async function runRecall(
  params: { id?: unknown; offset?: unknown } | undefined,
  ctx: ExtensionContext,
  getConfig?: (ctx: ExtensionContext) => EfficiencyConfig,
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }> {
  const rawId = params?.id;
  if (typeof rawId !== 'string' || !isObservationId(rawId)) {
    // A1: hard failures throw so pi flags isError for the model.
    return toolError(`invalid observation id format: "${String(rawId)}"`);
  }
  const id = rawId;
  const rawOffset = params?.offset;
  if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0)) {
    return toolError(`invalid observation offset: "${String(rawOffset)}"`);
  }
  const offset = rawOffset ?? 0;

  const sessionDir = ctx?.sessionManager?.getSessionDir?.();
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const sessionRoot = resolveSessionRoot(sessionDir, sessionId);
  if (!sessionRoot) return toolError('session storage is unavailable for observation recall.');

  const startMs = Date.now();
  const effConfig = getConfig ? getConfig(ctx) : resolveEfficiencyConfig();
  try {
    const chunk = await readStoredObjectChunk(observationObjectPath(sessionRoot, id), offset, {
      maxBytes: effConfig.observationPack.recallChunkBytes ?? RECALL_MAX_BYTES,
      maxLines: RECALL_MAX_LINES,
    });
    // Mid-line offsets are advanced to the next line start by the reader; the header and telemetry
    // report the offset the returned chunk actually starts at.
    const alignedOffset = chunk.offset;

    const header = [
      `[obs_recall id=${id} offset=${alignedOffset} next_offset=${chunk.nextOffset} eof=${chunk.eof}]`,
      `[chunk_bytes=${chunk.bytes} chunk_lines=${chunk.lines}; use next_offset to continue]`,
    ].join('\n');

    if (effConfig.observationPack.logEnabled) {
      void logObservation(sessionRoot, {
        event: 'recall',
        sessionId: sessionId ?? 'unknown',
        obsId: id,
        offset: alignedOffset,
        chunkBytes: chunk.bytes,
        lines: chunk.lines,
        nextOffset: chunk.nextOffset,
        eof: chunk.eof,
        durationMs: Date.now() - startMs,
      });
    }

    return {
      content: [{ type: 'text', text: `${header}\n${chunk.text}` }],
      details: {
        id,
        offset: alignedOffset,
        bytes: chunk.bytes,
        lines: chunk.lines,
        nextOffset: chunk.nextOffset,
        eof: chunk.eof,
      },
    };
  } catch (err) {
    // Missing/corrupted object: drop the memo so a later send can repack this observation.
    for (const [k, v] of placeholderMemo.entries()) {
      if (v.obsId === id) placeholderMemo.delete(k);
    }
    return {
      content: [
        {
          type: 'text',
          text: `Error: failed to recall observation ${id}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      details: {},
    };
  }
}

/** All deps optional: the plugin must work without efficiency config or jev. */
interface ObservationPackDeps {
  getConfig?: (ctx: ExtensionContext) => EfficiencyConfig;
  getRemainingHorizon?: () => number;
  pickMiddleExcerpts?: PickMiddleExcerpts;
}

async function projectPlaceholders(
  event: ContextEvent,
  ctx: ExtensionContext,
  deps: ObservationPackDeps,
): Promise<ContextEventResult | undefined> {
  if (!event || !Array.isArray(event.messages)) return undefined;

  const effConfig = deps.getConfig ? deps.getConfig(ctx) : resolveEfficiencyConfig();
  const obsConfig: ObservationPackConfig = effConfig.observationPack;
  if (!obsConfig.enabled) return undefined;

  const sessionDir = ctx?.sessionManager?.getSessionDir?.();
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const sessionRoot = resolveSessionRoot(sessionDir, sessionId);
  if (!sessionRoot) return undefined; // Fail-open if session directory is absent.

  // Only the projection fields are read; AgentMessage is structurally wider than ContextMessage.
  const projected = [...event.messages] as unknown as ContextMessage[];
  const len = projected.length;
  // What replacing message i makes the provider write again, computed on the first candidate. With a
  // cache-write price (Anthropic-style breakpoints) the read falls back to the last breakpoint before
  // the edit — in practice the system prompt — so the whole conversation is rewritten: 54 mid-session
  // packs modeled 64K rewrite tokens where providers billed 3.8M (median 71×), $20 of cache writes
  // for ~$0.04 saved per request. Implicit prefix caches rewrite only from the edit on.
  const breakpointCache = (ctx.model?.cost?.cacheWrite ?? 0) > 0;
  let suffixTokens: number[] | null = null;

  // Assistant responses following each message = its send count.
  const priorAssistantCounts = new Array<number>(len);
  let assistantCount = 0;
  for (let i = len - 1; i >= 0; i--) {
    priorAssistantCounts[i] = assistantCount;
    if (projected[i]?.role === 'assistant') assistantCount++;
  }

  for (let i = 0; i < len; i++) {
    const msg = projected[i];
    const content = toolResultContent(msg);
    if (!content || !msg) continue;

    const toolCallId = typeof msg.toolCallId === 'string' ? msg.toolCallId : `call_${i}`;
    // N1' fast path: the memo is keyed by session+call+content length, so it answers before the text
    // join, the receipt scan, and the byte count — once packed, a message stays packed until eviction.
    const memoKey = memoKeyFor(sessionRoot, toolCallId, content.charLength);
    const memoized = placeholderMemo.get(memoKey);
    if (memoized) {
      placeholderMemo.delete(memoKey); // refresh LRU position
      placeholderMemo.set(memoKey, memoized);
      projected[i] = { ...msg, content: [{ type: 'text', text: memoized.placeholder }] };
      continue;
    }

    const sendCount = priorAssistantCounts[i] ?? 0;
    if (sendCount < obsConfig.fullSends) continue;

    const candidate = packCandidateAt(projected, i, sessionRoot, obsConfig.thresholdBytes);
    if (!candidate) continue;
    if (staysFullWhileLive(projected, i)) continue;

    // Resume: the object survived the restart even though the memo did not. Project the same
    // deterministic placeholder without re-asking jev or re-logging the saving.
    const reused = revokedMemoKeys.has(memoKey) ? null : await reusePackedObservation(candidate, sessionRoot, obsConfig);
    if (reused) {
      projected[i] = { ...msg, content: [{ type: 'text', text: reused }] };
      continue;
    }

    if (!suffixTokens) {
      suffixTokens = new Array<number>(len + 1).fill(0);
      for (let j = len - 1; j >= 0; j--) suffixTokens[j] = suffixTokens[j + 1]! + messageTokens(projected[j]);
    }
    const rewriteTokens = breakpointCache ? suffixTokens[0]! : suffixTokens[i + 1]!;

    // Projected saving of the legacy placeholder drives the economic decision; packOneMessage
    // recomputes the same placeholder when the answer is yes.
    const originalTokens = estimateTokens(candidate.text);
    const estimate = buildPlaceholder(candidate.toolName, candidate.toolCallId, candidate.text, candidate.textBytes, candidate.contentHash, obsConfig);
    const removedTokens = Math.max(0, originalTokens - estimateTokens(estimate.placeholder));
    // Same resolution as OCC (provider family / token-account fallback): passing a raw 'auto' would
    // let shouldPackForCache fall back on its own hardcoded ratio and diverge from compaction.
    const cacheRatio = resolveCacheRatioFromCost(
      effConfig.onlineContextCompact.cacheWriteReadRatio,
      ctx.model?.cost,
      { provider: ctx.model?.provider, modelId: ctx.model?.id },
    );
    const canPack = shouldPackForCache({
      removedTokens,
      rewriteTokens,
      expectedRemainingRequests: deps.getRemainingHorizon ? deps.getRemainingHorizon() : 4,
      cacheWriteReadRatio: cacheRatio,
    });
    if (!canPack) continue;

    const packed = await packOneMessage({
      sessionRoot,
      ...candidate,
      obsConfig,
      log: {
        logEnabled: obsConfig.logEnabled,
        event: 'packed',
        sessionId,
        extra: { sendCount, rewriteTokens },
      },
      pickMiddleExcerpts: deps.pickMiddleExcerpts,
    });
    if (!packed) continue;
    projected[i] = { ...msg, content: [{ type: 'text', text: packed }] };
  }

  // Projection only replaces whole text blocks, so the messages stay valid AgentMessages.
  return { messages: projected as unknown as ContextEvent['messages'] };
}

export function registerObservationPack(deps: ObservationPackDeps & { pi: ExtensionAPI }): void {
  const { pi } = deps;

  pi.registerTool({
    name: RECALL_TOOL_NAME,
    label: 'Recall Observation',
    description:
      'Recall a paged slice of a previously replaced large tool result by observation id and byte offset; page on with the returned next_offset until eof.',
    parameters: Type.Object({
      id: Type.String({ description: 'Observation ID from placeholder (e.g. obs_...)' }),
      offset: Type.Optional(
        Type.Integer({ minimum: 0, description: 'Byte offset to recall from (default 0)' }),
      ),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      void toolCallId;
      return runRecall(params, ctx, deps.getConfig);
    },
  });

  pi.on('context', (event, ctx) => projectPlaceholders(event, ctx, deps));
}
