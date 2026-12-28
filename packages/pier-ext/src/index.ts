/**
 * pi-herdr extension entry point and composition root.
 *
 * Layout: index-runtime.ts picks the process mode (worker / bare pi / herdr master);
 * index-gates.ts human-gate reporting, index-pipe.ts the
 * pipe protocol handler, index-notices.ts the notice buffer, index-locks.ts write locks;
 * index-master.ts / index-worker.ts are the dynamic master / todo-only mounts.
 *
 * pi contract: onUpdate must have AgentToolResult shape (a string crashes the TUI); tool-result
 * details persist in session JSONL and getBranch() replay implements branch rollback.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  ASK_PARAMETERS,
  ASK_PROMPT_GUIDELINES,
  ASK_TOOL_DESCRIPTION,
  ASK_TOOL_NAME,
  hasAskUi,
  noUiResult,
  prepareAsk,
  prepareAskArguments,
  runAsk,
} from './ask-user.ts';
import { pipeNameFor, pipeRequest, startPipeServer } from './pipe-channel.ts';
import { TODO_EDIT_CUSTOM_TYPE } from './todo-core.ts';
import { installRenderers } from './renderers.ts';
import { createCoreClient } from './core-client.ts';
import { bareSessionId, lastAssistantText, readSessionFile, resolveSessionFileValue } from './session-tail.ts';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { platformPaths } from './platform-paths.ts';
import { TodosService, type TodoCompletionSource } from './todos-service.ts';
import { reconcileTodos } from './reconcile-core.ts';
import type { TodoUiSlot } from './plugins/todo.ts';
import { estimateEta, formatProgressSuffix, progressOf } from './progress-core.ts';
import { WRITE_LOCK_ENV } from './lock-core.ts';
import { ABORT_STOP_REASON, planSettleWake, shouldPushSettleReply } from './settle-wake-core.ts';
import { TODO_LABEL, formatPaneTitle } from './pane-title.ts';
import { registerSlimFrame, updateSlimFrame } from './slim-frame.ts';
import { planIndexMode } from './index-runtime.ts';
import { emptySubagentPortBox, sleepWhileSubsRunningNote } from './subagent-core.ts';
import { sleepPollsFileNote } from './terminal-core.ts';
import { writeWorkerMarker, readWorkerMarker } from './worker-marker.ts';
import { openTreeOverlay, type TreeOverlayHandle } from './tree-overlay.ts';
import {
  DELEGATION_CUSTOM_TYPE,
  applyWorkerTag,
  buildDelegationSection,
  foldDelegation,
  parseDelegationContext,
  type DelegationContext,
} from './delegation-core.ts';
import { formatDelegationTree, type WorkerTodoSnapshot, type WorkerWidgetRow } from './tree-view.ts';
import { createNoticeBuffer } from './index-notices.ts';
import { handlePipeRequest, type MachineRequest } from './index-pipe.ts';
import { installWriteLocks } from './index-locks.ts';
import { registerObservationPack, createCompactionBatchPackHook, type PickMiddleExcerpts } from './plugins/observation.ts';
import { createSummaryModelHandler } from './summary-model.ts';
import { createJevRuntime, type JevRegistry } from './jev-client.ts';
import type { UsageRecord } from './subagent-usage.ts';
import {
  NOTICE_RANK_MIN_CONFIDENCE,
  composeNoticeRanking,
  evaluateExcerptPick,
  excerptPickRequest,
  noticeRankRequest,
  planExcerptAsks,
} from './jev-core.ts';
import { installConfigCommand } from './config-command.ts';
import { CompactCoordinator } from './compact-coordinator.ts';
import { ACTIVITY_EVENTS, createActivityTracker } from './worker-activity.ts';
import { registryModelProbe, unknownPoolModels } from './spawn-routing-core.ts';
import { handleReducerToolResult, type ToolResultEventLike } from './reducer-invoker.ts';
import { appendEfficiencyLog, efficiencyLogPath, pruneSessionObjects, resolveSessionRoot } from './efficiency-store.ts';
import { loadEfficiencyConfigFromDisk, resolveEfficiencyConfig, type EfficiencyConfig } from './efficiency-config-core.ts';
import { createGateRuntime } from './index-gates.ts';

function agentSessionsDir(): string {
  return process.env.PI_CODING_AGENT_DIR ? join(process.env.PI_CODING_AGENT_DIR, 'sessions') : platformPaths.sessionsDir;
}

/** How long after a pre-prompt compaction other messages wait for the held prompt's run to start. */
const COLD_RESUME_RELEASE_MS = 10_000;

export default async function (pi: ExtensionAPI) {
  const mode = planIndexMode();
  const isSubagent = mode.isSubagent;

  let sessionId: string = process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? '';
  let sessionRoot: string | null = null;
  let effConfig: EfficiencyConfig = resolveEfficiencyConfig();
  const coordinator = new CompactCoordinator();
  const { client, env } = createCoreClient();
  /** RFC rfc-delegation-identity §2.1: resolved env → marker → branch fold; worker panes only. */
  let delegation: DelegationContext | null = parseDelegationContext(process.env.PI_HERDR_DELEGATION);
  const todos = new TodosService();

  /* ── Jev decision layer (D177): System One questions through pi's classifier models, pier's own
   * total-budget abort, fail-open at every site. Disabled, unknown model or no pi credentials → behavior identical to before. ── */
  /** D178: books model spend the session messages do not carry (pi ≥ 1.8.0; absent → not recorded). */
  const appendUsage = 'appendUsage' in pi && typeof pi.appendUsage === 'function'
    ? (record: UsageRecord): void => { (pi.appendUsage as (r: UsageRecord) => void)(record); }
    : undefined;
  let jevRegistry: JevRegistry | undefined;
  const jevRuntime = createJevRuntime(() => effConfig.jev, {
    getRegistry: () => jevRegistry,
    appendUsage,
    getSessionRoot: () => sessionRoot,
    getSessionId: () => sessionId || null,
    onStaleProcess: () => notifyWarning('pier: pi was upgraded while this session was running, so jev (subagent routing, notice ranking) is off here. Restart pi to get it back.'),
  });
  let notifyWarning: (text: string) => void = () => {};
  /** P0-3: candidate windows are generated in code; jev only picks (rerank pattern), one request per batch. */
  const pickMiddleExcerpts: PickMiddleExcerpts = async (items, excerptBudgetBytes) => {
    const picks: Array<{ text: string; label: string } | null> = items.map(() => null);
    if (!jevRuntime.available) return picks;
    const asked = planExcerptAsks(items, excerptBudgetBytes);
    const request = excerptPickRequest(asked);
    if (!request) return picks;
    const result = await jevRuntime.ask(request, {
      questionId: 'obs-excerpt-window',
      extra: {
        site: 'obs-excerpt',
        items: asked.map((a) => ({ obsId: a.obsId, windows: a.windows.map((w) => ({ id: w.id, startLine: w.startLine })) })),
      },
      enrich: ({ answers }) => {
        if (!answers) return {};
        return {
          picked: asked.map((_, i) => {
            const answer = answers[`excerpt_${i}_window`];
            return answer?.type === 'choice' ? { choice: answer.choice, confidence: answer.confidence } : null;
          }),
        };
      },
    });
    if (!result.ok) return picks;
    for (let i = 0; i < asked.length; i++) {
      const { index, windows } = asked[i]!;
      const picked = evaluateExcerptPick(result.answers, i, effConfig.jev.minConfidence);
      const window = picked === null ? undefined : windows.find((w) => w.id === picked);
      if (window) picks[index] = { text: window.text, label: window.label };
    }
    return picks;
  };

  const compactionBatchPack = createCompactionBatchPackHook({
    getObsConfig: () => effConfig.observationPack,
    getSessionId: () => sessionId,
    pickMiddleExcerpts,
  });

  const rendererTypes = installRenderers(pi);
  if (process.env.PI_HERDR_TRACE) {
    console.error(`[pi-herdr] transcript renderers: ${rendererTypes.length ? rendererTypes.join(', ') : 'none'}`);
  }

  let agentActive = false;
  let lastStopReason: string | null = null;
  let latestCtx: { abort?: () => void } | null = null;
  const completedStamps: number[] = [];
  const subagentPort = emptySubagentPortBox();
  let d96NoticeKey: string | null = null;
  let d96NoticeAt = 0;

  const todoUi: TodoUiSlot = { renderWidget: () => { /* filled after plugin mounting */ } };
  const gates = createGateRuntime({
    pi,
    rerenderWidget: () => todoUi.rerenderWidget?.(),
  });

  /** Session identity: sessionManager is authoritative (env may be unset in print/RPC mode). */
  function resolveSessionId(ctx: unknown): string {
    try {
      const sm = (ctx as {
        sessionManager?: { getSessionFile?: () => string | undefined; getSessionId?: () => string };
      }).sessionManager;
      return bareSessionId(
        sm?.getSessionFile?.() ?? sm?.getSessionId?.() ?? process.env.PI_SESSION_FILE ?? process.env.PI_SESSION_ID ?? '',
      );
    } catch {
      return bareSessionId(process.env.PI_SESSION_FILE ?? '');
    }
  }

  /** Branch reconstruction: todos + OCC debt state (branch correctness from the last snapshot on the branch). */
  function rebuildFromBranch(ctx: unknown): void {
    try {
      const entries = (ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } })
        ?.sessionManager?.getBranch?.() ?? [];
      todos.rebuild(entries);
      coordinator.rebuildFromBranch(entries);
    } catch {
      /* A reconstruction failure must not disrupt the main flow; the next todo_write re-anchors. */
    }
  }

  function mirrorTodos(): void {
    if (!client.available) return;
    const p = progressOf(todos.items);
    const eta = estimateEta({ completedAt: completedStamps, total: p.total, now: Date.now() });
    const suffix = formatProgressSuffix({ completed: p.completed, total: p.total, eta });
    const title = applyWorkerTag(
      formatPaneTitle(todos.items, null, { progressSuffix: suffix, lastWriteAt: todos.lastWriteAt }),
      delegation?.description ?? null,
    );
    updateSlimFrame({ title, items: todos.items, lastWriteAt: todos.lastWriteAt });
    // The master's resync folds worker summaries from this label after a master resume.
    void client.setLabels({ [TODO_LABEL]: title });
    // D113: delegated workers also push the full list to the master's pipe so its resident widget
    // and /pier-tree stay live without polling. Best effort — a lost push self-heals on the next write.
    if (isSubagent && delegation?.parentPipe) {
      void pipeRequest(delegation.parentPipe, {
        type: 'todo_sync',
        id: `tsync-${Date.now()}`,
        paneId: env?.terminalId ?? '',
        items: todos.items.map((it) => ({ content: it.content, status: it.status, ...(it.blocker ? { blocker: it.blocker } : {}) })),
        summary: title ?? delegation.description,
      }, 3000).catch(() => {});
    }
  }

  /** D113: per-worker todo cache (pipe pushes; summary fallback after a master resume). */
  const workerTodos = new Map<string, WorkerTodoSnapshot>();
  function applyWorkerTodos(workerPaneId: string, items: WorkerTodoSnapshot['items'], summary: string): void {
    if (!workerPaneId) return;
    workerTodos.set(workerPaneId, { items, summary, ts: Date.now() });
    todoUi.rerenderWidget?.();
    treeView?.refresh();
  }
  /** Running rows joined with their cached todos — feeds the unified widget and /pier-tree. */
  function widgetWorkers(): WorkerWidgetRow[] {
    return (subagentPort.current?.listRunningSubs() ?? []).map((s) => ({
      ...s,
      todos: workerTodos.get(s.paneId) ?? null,
    }));
  }

  /* ── /pier-tree overlay: rendered inside pi; open views repaint on todo/worker updates. ── */
  let treeView: TreeOverlayHandle | null = null;

  function renderTreeLines(): string[] {
    const rows = subagentPort.current?.listRows() ?? [];
    return formatDelegationTree({
      selfItems: todos.items,
      workers: widgetWorkers(),
      settled: rows
        .filter((r) => r.status === 'settled' || r.status === 'consumed')
        .map((r) => ({ paneId: r.paneId, slug: r.slug, description: r.description, settledAt: r.settledAt })),
      now: Date.now(),
    });
  }

  todos.on('todo.updated', () => treeView?.refresh());

  /** M17 settlement reconciliation: auto-complete settled todos / unblock on failure notes (idempotent). */
  function reconcileOnSettlement(description: string, outcome: 'settled' | 'failed'): string[] {
    if (!description) return [];
    try {
      const plan = reconcileTodos(todos.items, { description, outcome });
      if (plan.edits.length > 0) {
        try {
          (pi as { appendEntry?: (customType: string, data: unknown) => void }).appendEntry?.(
            TODO_EDIT_CUSTOM_TYPE,
            { version: 1, edits: plan.edits, ts: Date.now() },
          );
        } catch {
        }
        todos.applyEdits(plan.edits, { source: 'reconcile' });
        mirrorTodos();
        // Reconcile is not a tool call, so nothing else refreshes the resident widget after an edit.
        todoUi.rerenderWidget?.();
      }
      return plan.noteLines;
    } catch {
      return [];
    }
  }

  const withReconcileNotes = (base: string, notes: readonly string[]): string =>
    notes.length ? `${base}\n${notes.join('\n')}` : base;

  todos.on('todo.completed', (e: { count: number; at: number; source?: TodoCompletionSource }) => {
    for (let i = 0; i < e.count; i++) completedStamps.push(e.at);
    coordinator.recordBoundaryCompleted(e.count, e.source);
    mirrorTodos();
  });

  /** Tool names by call id: the end event may omit the name the tools ledger records. */
  const runningTools = new Map<string, string>();
  pi.on('tool_execution_start', async (event: { toolCallId?: string; toolName?: string }) => {
    if (typeof event?.toolCallId === 'string' && typeof event?.toolName === 'string') runningTools.set(event.toolCallId, event.toolName);
  });
  pi.on('tool_execution_end', async (event: { toolCallId?: string; toolName?: string; durationMs?: number }) => {
    if (typeof event?.toolCallId !== 'string') return;
    const tool = typeof event.toolName === 'string' ? event.toolName : runningTools.get(event.toolCallId) ?? null;
    runningTools.delete(event.toolCallId);
    // pi ≥ 1.1 records the real execution time on the event; the tools ledger replaces wall-clock
    // estimates in the efficiency trial with measured numbers. Absent on older pi — nothing logged.
    // The ask picker's duration is the human's answer time (observed up to 4 h), not tool latency.
    if (typeof event.durationMs === 'number' && sessionRoot && tool !== ASK_TOOL_NAME) {
      try {
        await appendEfficiencyLog(efficiencyLogPath(sessionRoot, 'tools'), {
          sessionId: sessionId || 'unknown',
          ts: Date.now(),
          tool,
          durationMs: event.durationMs,
        });
      } catch {
        /* ledger is observability only */
      }
    }
  });

  /* ── D102 evidence-preserving reducer (registered before append-handlers like write-locks) ── */
  pi.on('tool_result', async (event, ctx) => {
    if (!effConfig.evidencePreservingReducer.enabled) return;
    if (!event || typeof event !== 'object') return;
    return handleReducerToolResult(event as unknown as ToolResultEventLike, ctx, effConfig.evidencePreservingReducer, {
      epoch: coordinator.state.epoch,
      jev: { ask: jevRuntime.ask, getMinConfidence: () => effConfig.jev.minConfidence },
    });
  });

  /* ── Masters sleep-polled background workers (sleep 120…840) instead of trusting the settlement
   *    notice, and sleep-polled job logs instead of waiting on them in a terminal; workers (no
   *    terminal tool) guessed fixed sleeps in front of build logs too. ── */
  pi.on('tool_result', async (event: unknown) => {
    const rec = (event ?? {}) as { toolName?: unknown; input?: { command?: unknown }; content?: unknown };
    if (rec.toolName !== 'bash' || typeof rec.input?.command !== 'string') return;
    const note = isSubagent
      ? sleepPollsFileNote(rec.input.command, false)
      : sleepWhileSubsRunningNote(rec.input.command, subagentPort.current?.listRunningSubs() ?? [])
        ?? (env ? sleepPollsFileNote(rec.input.command) : null);
    if (!note) return;
    const content = Array.isArray(rec.content) ? rec.content as Array<{ type: 'text'; text: string }> : [];
    return { content: [...content, { type: 'text' as const, text: note }] };
  });

  if (env) installWriteLocks(pi, { client, env, hard: process.env[WRITE_LOCK_ENV] === '1' });

  /** pi's sendUserMessage is fire-and-forget (void); callers of this wrapper still get a promise. */
  const sendUserMessageAs = (content: string, mode: 'steer' | 'followUp'): Promise<void> => {
    (pi as unknown as { sendUserMessage?: (content: string, opts?: { deliverAs?: string; triggerTurn?: boolean }) => void })
      .sendUserMessage?.(content, { deliverAs: mode, triggerTurn: true });
    return Promise.resolve();
  };

  const notices = createNoticeBuffer({
    // pi core rejects prompts while it is compacting (and drops fire-and-forget sends), so a
    // settlement landing inside the compaction window must stay buffered until the continuation
    // run settles — otherwise the result is lost with nobody left to retry it.
    isBusy: () => agentActive || lastStopReason === ABORT_STOP_REASON || coordinator.compactionInFlight,
    send: sendUserMessageAs,
    // P0-2: rank collapsed batches by relevance to the master's in-progress work.
    rank: async (contents) => {
      if (!jevRuntime.available) return null;
      const inProgressTodos = todos.items.filter((item) => item.status === 'in_progress').map((item) => item.content);
      let rankedOrder: number[] | null | undefined;
      const result = await jevRuntime.ask(
        noticeRankRequest({ inProgressTodos, notices: [...contents] }),
        {
          questionId: 'notice-rank',
          sessionId,
          extra: { site: 'notice-rank', noticeCount: contents.length },
          enrich: ({ answers }) => {
            if (!answers) return {};
            rankedOrder = composeNoticeRanking(
              contents.length,
              answers,
              Math.max(effConfig.jev.minConfidence, NOTICE_RANK_MIN_CONFIDENCE),
            );
            const values = Array.from({ length: contents.length }, (_, i) => {
              const rank = answers[`notice_${i}_rank`];
              const fail = answers[`notice_${i}_fail`];
              return rank !== undefined && fail !== undefined && rank.type === 'score' && fail.type === 'noul'
                ? `${rank.score.toFixed(2)}:${rank.confidence.toFixed(2)}:${fail.noul.toFixed(2)}`
                : '?';
            });
            return { order: rankedOrder === null ? 'fallback' : rankedOrder.join(','), values };
          },
        },
      );
      if (!result.ok) return null;
      return rankedOrder === undefined || rankedOrder === null ? null : rankedOrder.map((index) => contents[index]!);
    },
  });
  const deliverNotice = notices.deliverNotice;

  /* ── pipe channel: this pane's NDJSON server + the settle fast-path push (D48/D49/D50) ── */
  /** D185: answers the master's "how long have you been silent". */
  const activityTracker = isSubagent ? createActivityTracker() : null;
  if (activityTracker) {
    const listen = pi.on as (event: string, handler: (event: unknown) => void) => void;
    for (const type of ACTIVITY_EVENTS) listen.call(pi, type, (event) => { activityTracker.onEvent(type, event); });
    pi.on('agent_settled', () => { activityTracker.onSettled(); });
  }
  const pipeServerBox: { current: ReturnType<typeof startPipeServer> | null } = { current: null };
  let pendingMachineRequest: MachineRequest | null = null;
  /** Dedup latch for settle notices: one per paneId+request id per round. */
  const settleNoticeLatch = new Set<string>();
  function claimSettleNotice(key: string): boolean {
    if (settleNoticeLatch.has(key)) return false;
    settleNoticeLatch.add(key);
    return true;
  }

  function startPipeServerFor(cwd: string): void {
    const paneId = env?.terminalId ?? '';
    if (!paneId) return;
    if (pipeServerBox.current) {
      try { pipeServerBox.current.close(); } catch { /* Previous instance. */ }
      pipeServerBox.current = null;
    }
    try {
      pipeServerBox.current = startPipeServer(pipeNameFor(cwd, paneId), async (req) => handlePipeRequest(req, {
        paneId,
        port: subagentPort,
        claimSettleNotice,
        deliverNotice,
        sendUserMessageIn: (content) => sendUserMessageAs(content, 'followUp'),
        sendUserMessageAs,
        abort: () => { latestCtx?.abort?.(); },
        setPendingMachineRequest: (next) => { pendingMachineRequest = next; },
        applyWorkerTodos,
        ...(activityTracker ? { activity: () => activityTracker.read(coordinator.compactionInFlight) } : {}),
      }));
    } catch {
      /* Pipe name collision (rare): this session has no channel; callers report after ping timeout. */
    }
  }

  async function pushSettleReply(aborted = false): Promise<void> {
    const req = pendingMachineRequest;
    if (!req || !req.push || !req.from) return;
    // An aborted settle is not a settlement: OCC's abort means the continuation turn is coming, and
    // answering now would burn the one-shot request + the parent's claim latch on a null-text reply
    // ("left no closing message") — the real closing message then never gets delivered. Keep the
    // request armed; the post-compaction settle pushes it (settle-wake-core.ts).
    if (!shouldPushSettleReply({
      intentionalAbort: coordinator.intentionalAbort,
      aborted,
      compactionInFlight: coordinator.compactionInFlight,
      lastStopReason,
    })) {
      return;
    }
    pendingMachineRequest = null;
    try {
      const ownFile = sessionId ? resolveSessionFileValue(process.cwd(), agentSessionsDir(), sessionId) : null;
      let text: string | null = null;
      if (ownFile) {
        const entries = readSessionFile(ownFile);
        if (entries) text = lastAssistantText(entries, { sinceTs: req.sinceTs })?.text ?? null;
      }
      await pipeRequest(req.from, {
        type: 'reply',
        id: req.id,
        paneId: env?.terminalId ?? '',
        text,
        // Push the resolved PATH when readable; fall back to the bare id for the master-side mapping.
        sessionFile: ownFile ?? (sessionId || null),
      }, 5000);
    } catch (err) {
      /* The requester's pollLoop is the fallback; surface the dead letter for triage. */
      console.error(`pier: settle reply push to ${req.from} failed: ${(err as Error)?.message ?? err}`);
    }
  }

  pi.on('session_start', async (event, ctx) => {
    sessionId = resolveSessionId(ctx);
    latestCtx = ctx as { abort?: () => void } | null;
    jevRegistry = ctx.modelRegistry;
    if (ctx.hasUI) notifyWarning = (text) => ctx.ui.notify(text, 'warning');
    const cwd = (ctx as { cwd?: string }).cwd ?? process.cwd();
    const isTrusted =
      typeof (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted === 'function'
        ? (ctx as { isProjectTrusted: () => boolean }).isProjectTrusted()
        : false;
    effConfig = loadEfficiencyConfigFromDisk({ cwd, isProjectTrusted: isTrusted });
    const modelExists = isSubagent || !effConfig.routing.enabled ? null : registryModelProbe(ctx);
    const unknownPool = modelExists ? unknownPoolModels(effConfig.routing, modelExists) : [];
    if (unknownPool.length > 0) {
      notifyWarning(`pier: subagent routing skips models pi does not know: ${unknownPool.join(', ')}. Update routing.spawnModels (pi --list-models lists the current ids).`);
    }
    sessionRoot = resolveSessionRoot(
      (ctx as { sessionManager?: { getSessionDir?: () => string | undefined } })?.sessionManager?.getSessionDir?.(),
      sessionId,
    );
    // On resume pi restores widget state from the session; calling setWidget again
    // breaks the TUI '/' command-panel route (v1.3 M9).
    if ((event as { reason?: string } | undefined)?.reason !== 'resume') todoUi.renderWidget(ctx);
    // D97: narrow-frame overlay is meaningful only inside a core terminal; re-register (session switching resets it).
    if (env) registerSlimFrame(ctx);
    // P2-5: resume folds todos/compaction state from the branch like session_tree; a fresh session folds nothing.
    rebuildFromBranch(ctx);
    mirrorTodos();
    if (isSubagent) {
      // The worker marker keeps the delegation identity next to the session file, so a /resume of
      // this session (which carries no spawn env) still knows who delegated it.
      const sm = typeof ctx === 'object' && ctx !== null && 'sessionManager' in ctx ? ctx.sessionManager : undefined;
      const sessionFile = (typeof sm?.getSessionFile === 'function' ? sm.getSessionFile() : undefined)
        ?? process.env.PI_SESSION_FILE ?? null;
      // RFC rfc-delegation-identity §2.1: env (spawn) > marker > branch fold (/resume).
      if (!delegation) delegation = readWorkerMarker(sessionFile)?.delegation ?? null;
      const branchEntries = (ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } })
        ?.sessionManager?.getBranch?.() ?? [];
      const folded = foldDelegation(branchEntries as Parameters<typeof foldDelegation>[0]);
      if (!delegation && folded) delegation = folded;
      if (delegation && !folded) {
        // First-frame card: write once — the entry doubles as the /resume replay source.
        try {
          pi.appendEntry(DELEGATION_CUSTOM_TYPE, { version: 1, ...delegation, ts: Date.now() });
        } catch {
          /* Best effort; the marker already carries the identity. */
        }
      }
      // The master reads the worker's session file from this label.
      if (sessionFile) void client.setLabels({ 'pier.session': sessionFile });
      if (sessionRoot) writeWorkerMarker(sessionFile, delegation ?? undefined);
    }

    startPipeServerFor(cwd);
  });

  /* RFC rfc-delegation-identity §2.2: worker identity + delivery contract ride the prompt
   * sections each turn (pi diffs sections; removal cleans up). */
  if (isSubagent) {
    pi.on('before_agent_start', async (event) => {
      const sections = event.systemPromptOptions?.sections;
      if (!sections) return;
      if (delegation) {
        const text = buildDelegationSection(delegation, env?.terminalId ?? '');
        if (sections['pier-delegation'] !== text) sections['pier-delegation'] = text;
      } else {
        delete sections['pier-delegation'];
      }
    });
  }

  pi.on('session_tree', async (_event, ctx) => {
    sessionId = resolveSessionId(ctx);
    rebuildFromBranch(ctx);
    todoUi.renderWidget(ctx);
    mirrorTodos();
  });

  /* pi 1.2 counts the run as busy from `before_agent_start`, not `turn_start`: a settlement
   * notice arriving in that window must enter the D92 buffer instead of being sent immediately. */
  pi.on('before_agent_start', async () => {
    agentActive = true;
    releaseColdResume?.();
  });

  pi.on('turn_start', async () => {
    agentActive = true;
    // A11: reset so a previous turn's abort cannot taint this one.
    lastStopReason = null;
    // Safety fallback: pi core prohibits prompts while compaction is active.
    coordinator.compactionInFlight = false;
    // OCC aborts at turn_end, but pi checks the signal only inside the next request, so the aborted
    // run still opens one turn: keep the selection for its agent_settled (dropping it parked the
    // session on "This operation was aborted"). Any later turn_start drops a selection that never
    // became startable, so it cannot latch every later decision and the settle-wake hold.
    if (!coordinator.intentionalAbort) coordinator.selectedCompaction = null;
    coordinator.intentionalAbort = false;
  });

  pi.on('before_provider_request', (_event: unknown, ctx: unknown) => {
    const usage = (ctx as { getContextUsage?: () => { tokens?: number | null } })?.getContextUsage?.();
    // pi reports no size for the first request after a compaction; it still counts as a request.
    coordinator.onBeforeProviderRequest(typeof usage?.tokens === 'number' ? usage.tokens : 0);
  });

  /** Set while a prompt waits for the compaction before it; resolves when that prompt's run starts. */
  let coldResume: Promise<void> | null = null;
  let releaseColdResume: (() => void) | null = null;

  pi.on('input', async (event: unknown, ctx) => {
    if (!event || typeof event !== 'object') return;
    const input = event as { text?: string; source?: string; streamingBehavior?: string };
    // pi sends messages typed during a compaction as soon as it ends; one overtaking the held prompt
    // would start the run first and make pi reject the held one.
    if (coldResume) await coldResume;
    coordinator.onInput(input);
    if (agentActive || input.source === 'extension' || !ctx?.sessionManager) return;
    const gate = Promise.withResolvers<void>();
    const release = (): void => {
      if (releaseColdResume === release) coldResume = releaseColdResume = null;
      gate.resolve();
    };
    let held = false;
    try {
      await coordinator.compactBeforeColdResume({
        ctx,
        todos: todos.items,
        pi,
        config: effConfig.onlineContextCompact,
        onStart: () => { held = true; coldResume = gate.promise; releaseColdResume = release; },
        onBeforeCompact: compactionBatchPack,
      });
    } finally {
      // The prompt can still die before its run starts (no credentials): do not hold others forever.
      if (held) setTimeout(release, COLD_RESUME_RELEASE_MS).unref();
    }
  });

  pi.on('session_before_tree', () => (coordinator.compactionInFlight ? { cancel: true } : undefined));
  pi.on('session_before_compact', createSummaryModelHandler({
    getConfig: () => effConfig.onlineContextCompact,
    getThinkingLevel: () => pi.getThinkingLevel(),
    onOutcome: (summaryModel, completed, lasting) => coordinator.recordSummaryOutcome(summaryModel, completed, lasting),
  }));

  pi.on('turn_end', async (event: unknown, ctx) => {
    // Master registered this twice: the lifecycle handler skipped malformed events, the notice
    // flush ran regardless. The merged handler keeps both semantics.
    const msg = event !== null && typeof event === 'object' && 'message' in event ? (event as { message: unknown }).message : null;
    if (msg !== null && typeof msg === 'object') {
      const { role, stopReason, usage } = msg as { role?: unknown; stopReason?: unknown; usage?: unknown };
      if (role === 'assistant' && typeof stopReason === 'string') {
        lastStopReason = stopReason;
      }
      if (role === 'assistant' && usage !== null && typeof usage === 'object') {
        coordinator.onAssistantUsage(usage as { input?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number });
      }
      if (ctx && typeof ctx === 'object') {
        coordinator.onTurnEnd({
          ctx,
          todos: todos.items,
          config: effConfig.onlineContextCompact,
          pi,
          lastStopReason: typeof stopReason === 'string' ? stopReason : null,
          cancelReminder: todoUi.cancelReminder,
          waitsForUser: !isSubagent && ctx.hasUI === true && (subagentPort.current?.listRunningSubs() ?? []).length === 0,
        });
      }
    }
    void notices.flush('steer');
  });

  pi.on('agent_settled', async (event: unknown, ctx) => {
    agentActive = false;
    // pi ≥ 1.1 stamps cancelled runs on the event itself; stopReason tracking misses ESC mid-tool
    // (no final assistant message), so the event field is authoritative when present.
    const aborted = event !== null && typeof event === 'object' && 'aborted' in event && event.aborted === true;
    const plan = planSettleWake({
      lastStopReason,
      intentionalAbort: coordinator.intentionalAbort,
      aborted,
      compactionPending: coordinator.selectedCompaction !== null || coordinator.compactionInFlight,
      running: subagentPort.current?.listRunningSubs() ?? [],
      lastNoticeKey: d96NoticeKey,
      lastNoticeAt: d96NoticeAt,
      now: Date.now(),
    });
    d96NoticeKey = plan.noticeKey;
    d96NoticeAt = plan.noticeAt;
    // D96: master settled while background subagents still run → remind (worker port is unbound).
    if (plan.wake && plan.notice && !isSubagent) {
      const running = subagentPort.current?.listRunningSubs() ?? [];
      const brief = running.map((s) => `${s.paneId} (${s.description})`).join(', ');
      const notice = `Note: ${running.length} background subagent(s) still running: ${brief}. If your task depends on them, wait for their settlement (subagent list to check status); if you will not wait, state why you are abandoning them.`;
      void sendUserMessageAs(notice, 'followUp');
    }
    if (plan.compact && ctx && typeof ctx === 'object') {
      // Settlement notices that land inside the compaction window stay buffered (isBusy includes
      // compactionInFlight). The continuation run flushes them at its own agent_settled; a cancelled,
      // rejected or after-the-run compaction sends no continuation, so release the buffer and the
      // held-back reply once the coordinator is done and no run has started.
      const flushAfterCompaction = (): void => {
        if (coordinator.compactionInFlight || agentActive) return;
        void notices.flush('followUp');
        void pushSettleReply(aborted);
      };
      void coordinator.onAgentSettled({
        ctx,
        todos: todos.items,
        pi,
        config: effConfig.onlineContextCompact,
        cancelReminder: todoUi.cancelReminder,
        onBeforeCompact: compactionBatchPack,
      }).then(flushAfterCompaction, flushAfterCompaction);
    }
    if (lastStopReason !== ABORT_STOP_REASON && !aborted && !coordinator.compactionInFlight) void notices.flush('followUp');
    void pushSettleReply(aborted);
  });

  /* ── D101 ObservationPack (obs_recall tool & context projector) ── */
  registerObservationPack({
    pi,
    getConfig: () => effConfig,
    pickMiddleExcerpts,
    getRemainingHorizon: () => {
      const usage = (latestCtx as { getContextUsage?: () => { contextWindow?: number } })?.getContextUsage?.();
      return coordinator.getRemainingHorizon(3, usage?.contextWindow ?? null);
    },
  });

  installConfigCommand({ pi, routingHealth: { getConfig: () => effConfig, jev: jevRuntime } });

  /* ── ask_user_question (v1.3 M8 human gate; master and subagents) ── */
  pi.registerTool({
    name: ASK_TOOL_NAME,
    label: 'Ask User',
    description: ASK_TOOL_DESCRIPTION,
    promptGuidelines: ASK_PROMPT_GUIDELINES,
    parameters: ASK_PARAMETERS,
    // Models sometimes send options/questions as a JSON string; repair them before pi validates.
    prepareArguments: prepareAskArguments,
    async execute(_tc, params, signal, _upd, ctx) {
      const prepared = prepareAsk(params);
      if (!prepared.ok) return prepared.result;
      const ui = ctx && typeof ctx === 'object' && 'ui' in ctx ? ctx.ui : undefined;
      if (!hasAskUi(ui)) return noUiResult();
      // pi's reporter shows each ask dialog as blocked (ui.custom `blocked`); the gate only collapses the widget.
      gates.hold(true);
      try {
        return await runAsk(prepared.spec, ui, signal instanceof AbortSignal ? signal : undefined);
      } finally {
        gates.hold(false);
      }
    },
  });

  pi.on('session_shutdown', async () => {
    coordinator.compactionInFlight = false;
    coordinator.intentionalAbort = false;
    if (pipeServerBox.current) {
      try { pipeServerBox.current.close(); } catch { /* Already closed. */ }
      pipeServerBox.current = null;
    }
    if (sessionRoot) {
      try {
        await pruneSessionObjects(sessionRoot);
      } catch {
      }
    }
    treeView = null;
  });

  /* ── master vs worker mount (dynamic: workers never load the cordis tree, C3) ── */
  if (mode.composeMaster) {
    const { mountMasterPlugins } = await import('./index-master.ts');
    await mountMasterPlugins({
      pi,
      client,
      env,
      todos,
      todoUi,
      mirrorTodos,
      extPath: fileURLToPath(import.meta.url),
      port: subagentPort,
      pipeServerBox,
      deliverNotice,
      noticePending: notices.noticePending,
      takeNotices: notices.takeNotices,
      awaitNotice: notices.awaitNotice,
      getSessionId: () => sessionId,
      getBlockedDepth: () => gates.depth(),
      getWorkers: widgetWorkers,
      reconcileOnSettlement,
      withReconcileNotes,
      claimSettleNotice,
      isCompactionInFlight: () => coordinator.compactionInFlight,
      isIntentionalAbort: () => coordinator.intentionalAbort,
      jev: { ask: (request, meta) => jevRuntime.ask(request, meta), getMinConfidence: () => effConfig.jev.minConfidence },
      routing: { getConfig: () => effConfig.routing, getMinConfidence: () => effConfig.jev.minConfidence, jev: jevRuntime },
      appendUsage,
    });

    /* ── /pier-tree (D113): full todo × subagent delegation tree; the resident widget is minimal ── */
    pi.registerCommand('pier-tree', {
      description: 'Show the full delegation tree: your todos plus every subagent\'s todos and settled nodes',
      handler: async (_args: unknown, ctx: unknown) => {
        const ui = (ctx as { ui?: { notify?: (text: string, level?: string) => void; custom?: (factory: unknown, options?: unknown) => Promise<unknown> } }).ui;
        const custom = typeof ui?.custom === 'function' ? ui.custom.bind(ui) : undefined;
        const opened = openTreeOverlay(custom, renderTreeLines, (handle) => { treeView = handle; });
        if (opened) {
          await opened;
          treeView = null;
          return;
        }
        // RPC mode / no custom components: one-shot text view.
        ui?.notify?.(renderTreeLines().join('\n'), 'info');
      },
    });

    /** D113 resync: a resumed master rebuilds worker summaries from its children's `pier.todo`
     * labels until the next live push replaces them with full lists. */
    const resyncWorkerTodos = async (): Promise<void> => {
      if (!env) return;
      try {
        for (const t of await client.listTerminals()) {
          const summary = t.labels[TODO_LABEL];
          if (t.parent === env.terminalId && summary && !workerTodos.has(t.id)) {
            workerTodos.set(t.id, { summary, ts: Date.now() });
          }
        }
        todoUi.rerenderWidget?.();
      } catch {
        /* core unreachable: live pushes remain the source */
      }
    };
    pi.on('session_start', () => { void resyncWorkerTodos(); });
  } else {
    const { mountTodoOnly } = await import('./index-worker.ts');
    await mountTodoOnly({
      pi,
      todos,
      todoUi,
      mirrorTodos,
      getBlockedDepth: () => gates.depth(),
      ...(isSubagent
        ? {}
        : {
            stopReminder: {
              getBlockedDepth: () => gates.depth(),
              getRunningSubs: () => subagentPort.current?.listRunningSubs().length ?? 0,
              isCompactionInFlight: () => coordinator.compactionInFlight,
              isIntentionalAbort: () => coordinator.intentionalAbort,
            },
          }),
    });
  }
}
