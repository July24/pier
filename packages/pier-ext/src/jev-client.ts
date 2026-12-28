/**
 * Jev decision layer — transport through pi's classifier models (D177, replacing D116's direct HTTP).
 * `jev.model` is a pi `provider/model` (e.g. `openrouter/typesafe/jev-1.13`): pi resolves it, owns its
 * credentials and relay `baseUrl`, and prices the call. pier keeps its own total budget (an
 * AbortController per ask), its circuit breaker and its telemetry.
 *
 * Every ask() resolves (never throws): errors, timeouts, 429s and low confidence at the call site
 * all mean unanswered, and the caller fails open.
 */
import type { ClassifierApi, ClassifierContext, ClassifierModel as PiClassifierModel, ClassifierQuestion, ClassifierResult } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { sha256Hex } from './observation-core.ts';
import { appendEfficiencyLog, efficiencyLogPath } from './efficiency-store.ts';
import { parseJevAnswers, type JevAnswer, type JevQuestion, type JevUsage } from './jev-core.ts';
import type { UsageRecord } from './subagent-usage.ts';
import type { JevConfig } from './efficiency-config-core.ts';

type ClassifierModel = PiClassifierModel<ClassifierApi>;

/** Consecutive transport failures (timeout / provider error) that open the breaker. */
export const JEV_BREAKER_FAILURES = 2;
/** While open, asks fail open locally without a request or a telemetry row; the tripping row says so. */
export const JEV_BREAKER_OPEN_MS = 60_000;

/** Reason for a provider module that no longer resolves: pi was upgraded under this running process. */
export const JEV_STALE_PROCESS = 'stale-process';
const MISSING_MODULE = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/;

export interface JevAskMeta {
  /** Stable question-set id for telemetry rows (e.g. 'epr-diagnostic-gate'). */
  questionId: string;
  /** Total-budget override in ms; defaults to the config timeoutMs. */
  timeoutMs?: number;
  sessionId?: string;
  /** Site-specific static fields for telemetry; must never contain request bodies. */
  extra?: Record<string, unknown>;
  /**
   * Post-answer decision fields for telemetry (choices/scores/final verdicts — what threshold tuning
   * needs; still never request bodies). Called exactly once per ask, with null answers on failure.
   */
  enrich?: (outcome: { ok: boolean; answers: Record<string, JevAnswer> | null }) => Record<string, unknown>;
}

export type JevAskResult =
  | { readonly ok: true; readonly answers: Record<string, JevAnswer>; readonly model: string; readonly usage: JevUsage; readonly latencyMs: number }
  | { readonly ok: false; readonly reason: string; readonly latencyMs: number };

/** The slice of pi's `ctx.modelRegistry` jev uses. Classifier models carry no chat auth check, so
 *  credentials are read per provider. */
export type JevRegistry = Pick<ExtensionContext['modelRegistry'], 'findOfType' | 'getProviderAuthStatus' | 'classify'>;

export interface JevRuntimeDeps {
  /** pi's model registry of the current session; undefined before session_start. */
  getRegistry?: () => JevRegistry | undefined;
  /** D178: books each answered call's cost in the session (absent on pi < 1.8.0). */
  appendUsage?: (record: UsageRecord) => void;
  now?: () => number;
  /** Session root for jev.jsonl; telemetry is skipped when absent. */
  getSessionRoot?: () => string | null;
  /** Session id fallback for telemetry rows; sites that know it pass meta.sessionId instead. */
  getSessionId?: () => string | null | undefined;
  /** Called once when this process can no longer load pi's provider code (pi was upgraded in place). */
  onStaleProcess?: () => void;
}

export interface JevRuntime {
  readonly available: boolean;
  ask(request: { state: unknown; questions: Record<string, JevQuestion> }, meta: JevAskMeta): Promise<JevAskResult>;
}

/** pi's public `bool` is System One's `noul` on the wire (pi rewrites it), so the mapping is one-to-one;
 *  pi requires both criteria where jev made them optional. */
export function toClassifierQuestions(questions: Record<string, JevQuestion>): Record<string, ClassifierQuestion> {
  const out: Record<string, ClassifierQuestion> = {};
  for (const [id, q] of Object.entries(questions)) {
    out[id] = q.type === 'noul'
      ? { type: 'bool', instructions: q.instructions, criteria: { true: q.criteria?.true ?? 'Yes', false: q.criteria?.false ?? 'No' } }
      : q.type === 'choice'
        ? { type: 'choice', instructions: q.instructions, criteria: q.criteria }
        : { type: 'score', instructions: q.instructions, criteria: [...q.criteria] };
  }
  return out;
}

/** pi's answers in System One's response shape, so jev-core's strict per-id validation stays the gate. */
function systemOneShape(result: ClassifierResult): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const [id, a] of Object.entries(result.answers)) answers[id] = a.type === 'bool' ? { type: 'noul', noul: a.probability } : a;
  return {
    model: result.model,
    usage: { input_tokens: result.usage?.input ?? 0, output_tokens: result.usage?.output ?? 0 },
    answers,
  };
}

export function createJevRuntime(getConfig: () => JevConfig, deps: JevRuntimeDeps = {}): JevRuntime {
  const now = deps.now ?? Date.now;
  // A run of 12 back-to-back network failures and 2.5s timeout stalls showed every site paying
  // the full budget during an outage; the breaker makes an outage cost one tripping ask.
  let transportFailures = 0;
  let breakerOpenUntil = 0;
  // pi loads provider modules on first use; after an in-place upgrade their hashed file names are gone
  // and every ask fails until a restart. One session lost jev for six days without a word.
  let staleProcess = false;

  /** The configured classifier with pi credentials, or why not. */
  function resolve(config: JevConfig): { ok: true; registry: JevRegistry; model: ClassifierModel } | { ok: false; reason: string } {
    const registry = deps.getRegistry?.();
    if (!registry) return { ok: false, reason: 'no-registry' };
    const slash = config.model.indexOf('/');
    const model = slash > 0 ? registry.findOfType('classifier', config.model.slice(0, slash), config.model.slice(slash + 1)) : undefined;
    if (!model) return { ok: false, reason: 'unknown-model' };
    if (!registry.getProviderAuthStatus(model.provider).configured) return { ok: false, reason: 'no-auth' };
    return { ok: true, registry, model };
  }

  async function logAsk(
    config: JevConfig,
    meta: JevAskMeta,
    outcome: { ok: true; model: string; usage: JevUsage; cost: number | undefined } | { ok: false; reason: string; extra?: Record<string, unknown> },
    latencyMs: number,
    state: unknown,
    enriched: Record<string, unknown>,
  ): Promise<void> {
    if (!config.logEnabled) return;
    const sessionRoot = deps.getSessionRoot?.() ?? null;
    if (!sessionRoot) return;
    const serialized = JSON.stringify(state) ?? '';
    const record: Record<string, unknown> = {
      schema: 'pier-efficiency/1',
      mechanism: 'jev',
      sessionId: meta.sessionId ?? deps.getSessionId?.() ?? 'unknown',
      ts: new Date(now()).toISOString(),
      questionId: meta.questionId,
      model: outcome.ok ? outcome.model : config.model,
      latencyMs,
      verdict: outcome.ok ? 'answered' : 'fallback',
      fallback: !outcome.ok,
      reason: outcome.ok ? null : outcome.reason,
      stateBytes: Buffer.byteLength(serialized, 'utf8'),
      stateHash: sha256Hex(serialized),
      ...(outcome.ok ? { usage: { input_tokens: outcome.usage.inputTokens, output_tokens: outcome.usage.outputTokens }, cost: outcome.cost } : {}),
      ...(meta.extra ?? {}),
      ...(outcome.ok ? {} : outcome.extra ?? {}),
      ...enriched,
    };
    try {
      await appendEfficiencyLog(efficiencyLogPath(sessionRoot, 'jev'), record);
    } catch {
      /* Never surfaced to the caller. */
    }
  }

  return {
    // Getter: config reloads (session_start re-resolves from disk) and logins propagate.
    get available(): boolean {
      const config = getConfig();
      return config.enabled && !staleProcess && resolve(config).ok;
    },
    async ask(request, meta): Promise<JevAskResult> {
      const startedAt = now();
      const config = getConfig();
      const fail = async (reason: string, extra?: Record<string, unknown>): Promise<JevAskResult> => {
        const latencyMs = now() - startedAt;
        const enriched = meta.enrich?.({ ok: false, answers: null }) ?? {};
        await logAsk(config, meta, { ok: false, reason, extra }, latencyMs, request.state, enriched);
        return { ok: false, reason, latencyMs };
      };
      const transportFail = (reason: string, extra: Record<string, unknown> = {}): Promise<JevAskResult> => {
        transportFailures += 1;
        if (transportFailures < JEV_BREAKER_FAILURES) return fail(reason, extra);
        transportFailures = 0;
        breakerOpenUntil = now() + JEV_BREAKER_OPEN_MS;
        return fail(reason, { ...extra, breakerOpenedMs: JEV_BREAKER_OPEN_MS });
      };
      const providerFail = (message: string): Promise<JevAskResult> => {
        const extra = { error: message.slice(0, 200) };
        if (!MISSING_MODULE.test(message)) return transportFail('provider-error', extra);
        const first = !staleProcess;
        staleProcess = true;
        if (first) deps.onStaleProcess?.();
        return fail(JEV_STALE_PROCESS, extra);
      };
      if (!config.enabled) return fail('disabled');
      if (staleProcess) {
        meta.enrich?.({ ok: false, answers: null });
        return { ok: false, reason: JEV_STALE_PROCESS, latencyMs: 0 };
      }
      const resolved = resolve(config);
      if (!resolved.ok) return fail(resolved.reason);
      if (now() < breakerOpenUntil) {
        meta.enrich?.({ ok: false, answers: null });
        return { ok: false, reason: 'breaker-open', latencyMs: 0 };
      }

      const timeoutMs = meta.timeoutMs ?? config.timeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let result: ClassifierResult;
      try {
        // jev-core builds every state as a plain JSON object.
        const state = request.state as ClassifierContext['state'];
        result = await resolved.registry.classify(
          resolved.model,
          { state, questions: toClassifierQuestions(request.questions) },
          { signal: controller.signal },
        );
      } catch (error) {
        if (controller.signal.aborted) return transportFail('timeout');
        return providerFail(error instanceof Error ? error.message : String(error));
      } finally {
        clearTimeout(timer);
      }
      if (result.stopReason !== 'stop') {
        if (controller.signal.aborted || result.stopReason === 'aborted') return transportFail('timeout');
        const message = result.errorMessage ?? 'unknown error';
        // 429 fails open without tripping the breaker: limits move upstream and every pier call is droppable.
        if (/\b429\b|rate.?limit/i.test(message)) {
          transportFailures = 0;
          return fail('rate-limited');
        }
        return providerFail(message);
      }
      transportFailures = 0;
      const parsed = parseJevAnswers(systemOneShape(result), Object.keys(request.questions));
      if (!parsed.ok) return fail(parsed.reason);
      if (result.usage) {
        try {
          deps.appendUsage?.({ kind: 'jev', provider: result.provider, model: result.model, usage: result.usage, note: meta.questionId });
        } catch {
          /* Accounting never fails an answered ask. */
        }
      }
      const latencyMs = now() - startedAt;
      const enriched = meta.enrich?.({ ok: true, answers: parsed.answers }) ?? {};
      await logAsk(config, meta, { ok: true, model: parsed.model, usage: parsed.usage, cost: result.usage?.cost.total }, latencyMs, request.state, enriched);
      return { ok: true, answers: parsed.answers, model: parsed.model, usage: parsed.usage, latencyMs };
    },
  };
}
