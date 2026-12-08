/** Master-process plugin mount (cordis loader + terminal/todo/subagent), dynamically imported from
 *  the master branch of index.ts only: a worker must never load bootstrap/subagent-poller (C3). */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { Server } from 'node:net';
import { PiSurface } from './pi-surface.ts';
import { createCordisApp } from './bootstrap.ts';
import { baseTodoDeps, cordisProvide } from './cordis-services.ts';
import { disposeSessionRoot } from './subagent-poller.ts';
import terminalPlugin from './plugins/terminal.ts';
import todoPlugin from './plugins/todo.ts';
import subagentPlugin from './plugins/subagent.ts';
import type { CoreClientLike, CoreEnv } from './core-client.ts';
import type { JevRuntime } from './jev-client.ts';
import type { UsageRecord } from './subagent-usage.ts';
import type { SpawnRouting } from './subagent-spawn.ts';
import type { TodosService } from './todos-service.ts';
import type { TodoUiSlot } from './plugins/todo.ts';
import type { SubagentPortBox } from './subagent-core.ts';
import type { WorkerWidgetRow } from './tree-view.ts';
import type { NoticeBuffer } from './index-notices.ts';

export interface MasterPluginMount {
  pi: ExtensionAPI;
  client: CoreClientLike;
  env: CoreEnv | null;
  todos: TodosService;
  todoUi: TodoUiSlot;
  mirrorTodos: () => void;
  extPath: string;
  port: SubagentPortBox;
  pipeServerBox: { current: Server | null };
  deliverNotice: (content: string, paneId?: string) => Promise<void>;
  noticePending: () => ReadonlySet<string>;
  takeNotices: NoticeBuffer['takeNotices'];
  awaitNotice: NoticeBuffer['awaitNotice'];
  getSessionId: () => string;
  getBlockedDepth: () => number;
  reconcileOnSettlement: (description: string, outcome: 'settled' | 'failed') => string[];
  withReconcileNotes: (base: string, notes: readonly string[]) => string;
  claimSettleNotice: (key: string) => boolean;
  isCompactionInFlight?: () => boolean;
  isIntentionalAbort?: () => boolean;
  /** Optional jev seam for subagent settle attribution (fail-open when absent). */
  jev?: { ask: JevRuntime['ask']; getMinConfidence: () => number };
  /** D159 spawn model routing (pool + jev); absent = workers run the master's model. */
  routing?: SpawnRouting;
  /** D178: books each settled worker's spend in the master session (pi ≥ 1.8.0; absent = not recorded). */
  appendUsage?: (record: UsageRecord) => void;
  /** D113: running subagent rows joined with their cached todos — feeds the unified widget. */
  getWorkers?: () => readonly WorkerWidgetRow[];
}

async function loadEntry(
  sessionRoot: Context,
  useLoader: boolean,
  name: string,
  plugin: (ctx: Context) => void,
): Promise<void> {
  if (useLoader) {
    const withLoader = sessionRoot as typeof sessionRoot & {
      loader?: { create: (o: { name: string }) => Promise<unknown> };
    };
    await withLoader.loader?.create({ name });
    return;
  }
  await sessionRoot.plugin(plugin);
}

export async function mountMasterPlugins(m: MasterPluginMount): Promise<void> {
  const cordisApp = await createCordisApp();
  const sessionRoot = cordisApp.root;
  // loader.create re-imports .ts via Node ESM — fails under node_modules (npm:pi-pier
  // strip-types) and misses pi's typebox alias. HMR-only; production uses plugin().
  const useLoader = cordisApp.loaderReady && cordisApp.hmrActive;

  // Pipe server is created in the common segment; closing it from a core plugin would kill it on hmr reload (d87).
  sessionRoot.effect(() => () => {
    if (m.pipeServerBox.current) {
      try { m.pipeServerBox.current.close(); } catch { /* already closed */ }
      m.pipeServerBox.current = null;
    }
  }, 'pipe-server');

  const surface = new PiSurface(m.pi as unknown as object, cordisApp.ledger);
  cordisProvide(sessionRoot, 'pi-herdr.surface', surface);
  const terminalDeps = {
    client: m.client,
    env: m.env,
    state: { activePaneIds: (): Set<string> => new Set() },
  };
  cordisProvide(sessionRoot, 'pi-herdr.terminal-deps', terminalDeps);

  await loadEntry(sessionRoot, useLoader, './plugins/terminal.ts', terminalPlugin);

  cordisProvide(sessionRoot, 'pi-herdr.todo-deps', {
    ...baseTodoDeps(m),
    ...(m.getWorkers ? { getWorkers: m.getWorkers } : {}),
    getBlockedDepth: m.getBlockedDepth,
    stopReminder: {
      getBlockedDepth: m.getBlockedDepth,
      getRunningSubs: () => m.port.current?.listRunningSubs().length ?? 0,
      isCompactionInFlight: m.isCompactionInFlight,
      isIntentionalAbort: m.isIntentionalAbort,
    },
  });
  await loadEntry(sessionRoot, useLoader, './plugins/todo.ts', todoPlugin);

  // Dropped keys fail here: cordisProvide checks the bag against PierCordisServices (fe99252).
  cordisProvide(sessionRoot, 'pi-herdr.subagent-deps', {
    client: m.client,
    env: m.env,
    extPath: m.extPath,
    sessionRoot,
    port: m.port,
    deliverNotice: m.deliverNotice,
    noticePending: m.noticePending,
    takeNotices: m.takeNotices,
    awaitNotice: m.awaitNotice,
    getSessionId: m.getSessionId,
    reconcileOnSettlement: m.reconcileOnSettlement,
    withReconcileNotes: m.withReconcileNotes,
    claimSettleNotice: m.claimSettleNotice,
    terminalState: terminalDeps.state,
    ...(m.jev ? { jev: m.jev } : {}),
    ...(m.routing ? { routing: m.routing } : {}),
    ...(m.appendUsage ? { appendUsage: m.appendUsage } : {}),
  });
  await loadEntry(sessionRoot, useLoader, './plugins/subagent.ts', subagentPlugin);

  m.pi.on('session_shutdown', () => {
    void disposeSessionRoot(sessionRoot);
  });
}
