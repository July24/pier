/**
 * Compaction summaries from a dedicated model (`onlineContextCompact.summaryModel`): pi summarizes
 * with the session model, and on Opus the 58 compactions of two weeks took a median 55 s (max 296 s)
 * while the user waited. The `session_before_compact` hook runs pi's own `compact()` — same prompt,
 * same cut point, same file-operation details — with the configured model and returns its result.
 * Any miss (unknown model, no auth, request failure) falls back to pi's summarizer by returning
 * nothing; an aborted compaction is passed through as a cancel.
 */

import { compact, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from '@earendil-works/pi-coding-agent';
import { SUMMARY_THINKING_LEVELS, type OnlineContextCompactConfig } from './efficiency-config-core.ts';
import { appendEfficiencyLog, efficiencyLogPath, resolveSessionRoot } from './efficiency-store.ts';

type ThinkingLevel = Exclude<(typeof SUMMARY_THINKING_LEVELS)[number], 'inherit'>;
const LEVELS = SUMMARY_THINKING_LEVELS.filter((l): l is ThinkingLevel => l !== 'inherit');

interface SummaryModelInfo {
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: Readonly<Record<string, unknown>>;
}

/**
 * The summary's thinking level: the cap (or the session level for `inherit`), never above the
 * session's, moved up to the nearest level the model maps (pi marks unsupported levels `null`).
 */
export function summaryThinkingLevel(cap: OnlineContextCompactConfig['summaryThinkingLevel'], session: string, model: SummaryModelInfo): ThinkingLevel {
  if (!model.reasoning) return 'off';
  const sessionIdx = Math.max(0, LEVELS.indexOf(session as ThinkingLevel));
  let idx = cap === 'inherit' ? sessionIdx : Math.min(LEVELS.indexOf(cap), sessionIdx);
  if (LEVELS[idx] === 'off') return 'off';
  while (idx < LEVELS.length - 1 && model.thinkingLevelMap?.[LEVELS[idx]!] === null) idx++;
  return LEVELS[idx]!;
}

export interface SummaryModelDeps {
  readonly getConfig: () => OnlineContextCompactConfig;
  readonly getThinkingLevel: () => string;
  /** Told whether the configured model wrote the summary (`lasting`: it cannot until the setup changes);
   *  not called for an aborted compaction. */
  readonly onOutcome?: (summaryModel: string, completed: boolean, lasting?: boolean) => void;
  /** Test seam for pi's `compact()`. */
  readonly compactImpl?: typeof compact;
}

export function createSummaryModelHandler(deps: SummaryModelDeps) {
  return async (event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<SessionBeforeCompactResult | undefined> => {
    const config = deps.getConfig();
    const id = config.summaryModel?.trim();
    if (!id) return undefined;
    const slash = id.indexOf('/');
    const model = slash > 0 ? ctx.modelRegistry?.find?.(id.slice(0, slash), id.slice(slash + 1)) : undefined;
    const log = (fields: Record<string, unknown>): void => {
      if (!config.logEnabled) return;
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const root = resolveSessionRoot(ctx.sessionManager?.getSessionDir?.(), sessionId);
      if (!root) return;
      void appendEfficiencyLog(efficiencyLogPath(root, 'compact'), {
        schema: 'pier-efficiency/1',
        mechanism: 'onlineContextCompact',
        ts: new Date().toISOString(),
        sessionId: sessionId ?? 'unknown',
        event: 'summary-model',
        summaryModel: id,
        reason: event.reason,
        ...fields,
      }).catch(() => {});
    };
    const fallback = (fields: Record<string, unknown>, lasting = false): undefined => {
      deps.onOutcome?.(id, false, lasting);
      log({ outcome: 'fallback', ...fields });
      return undefined;
    };
    if (!model) return fallback({ error: 'model not found' }, true);
    if (event.signal.aborted) return { cancel: true };

    const startMs = Date.now();
    try {
      const registry = ctx.modelRegistry;
      const auth = await registry.getApiKeyAndHeaders(model);
      if (!auth.ok) return fallback({ error: auth.error }, true);
      const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
      const thinking = summaryThinkingLevel(config.summaryThinkingLevel, deps.getThinkingLevel(), model);
      const result = await (deps.compactImpl ?? compact)(
        event.preparation,
        requestModel,
        auth.apiKey,
        withoutDeletedHeaders(auth.headers),
        event.customInstructions,
        event.signal,
        thinking,
        // Without it compact() knows only pi's built-in APIs and fails for a model whose extension brings
        // its own streamSimple. Called on the registry (it needs `this`); older pi versions lack it.
        typeof registry.streamSimple === 'function' ? (m, context, options) => registry.streamSimple(m, context, options) : undefined,
        auth.env,
      );
      deps.onOutcome?.(id, true);
      log({ outcome: 'completed', thinking, durationMs: Date.now() - startMs, outputTokens: result.usage?.output });
      return { compaction: result };
    } catch (err) {
      if (event.signal.aborted) return { cancel: true };
      return fallback({ durationMs: Date.now() - startMs, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

/** pi's auth may mark a header `null` (delete); `compact()` takes plain string headers. */
function withoutDeletedHeaders(headers: Readonly<Record<string, string | null>> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== null) out[name] = value;
  return out;
}
