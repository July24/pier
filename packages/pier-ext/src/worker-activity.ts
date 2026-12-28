/**
 * Stall detection for background workers. A worker stuck inside a model stream keeps its terminal at
 * `working` (the spinner still turns), so the terminal status cannot tell it from one that is busy.
 * The worker's own pi events can: every stream delta, tool update and request passes through its
 * extension. The worker keeps the time of the last one, and the master asks for it over the pipe.
 */

export interface WorkerActivity {
  /** Time since the worker's last pi event. A duration, so the two clocks never have to agree. */
  readonly idleMs: number;
  /** The oldest tool call still running, if any. */
  readonly tool: { readonly name: string; readonly detail: string; readonly ageMs: number } | null;
  /** A compaction streams no events of its own. */
  readonly compacting: boolean;
}

/** pi events that prove the worker is moving. Raw provider events are left out: keep-alives are not progress. */
export const ACTIVITY_EVENTS = [
  'agent_start', 'turn_start', 'before_provider_request', 'message_start', 'message_update', 'message_end',
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end',
] as const;

const DETAIL_MAX = 120;

function toolDetail(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const { command, path } = args as { command?: unknown; path?: unknown };
  const text = typeof command === 'string' ? command : typeof path === 'string' ? path : '';
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX)}…` : line;
}

export interface ActivityTracker {
  /** Record one of ACTIVITY_EVENTS. */
  onEvent(type: string, event: unknown): void;
  /** The run is over: no tool can still be running. */
  onSettled(): void;
  read(compacting: boolean): WorkerActivity;
}

export function createActivityTracker(now: () => number = Date.now): ActivityTracker {
  let lastEventAt = now();
  const tools = new Map<string, { name: string; detail: string; startedAt: number }>();
  return {
    onEvent(type, event) {
      lastEventAt = now();
      if (type !== 'tool_execution_start' && type !== 'tool_execution_end') return;
      const { toolCallId, toolName, args } = (event ?? {}) as { toolCallId?: unknown; toolName?: unknown; args?: unknown };
      if (typeof toolCallId !== 'string') return;
      if (type === 'tool_execution_end') tools.delete(toolCallId);
      else tools.set(toolCallId, { name: typeof toolName === 'string' ? toolName : 'tool', detail: toolDetail(args), startedAt: lastEventAt });
    },
    onSettled: () => tools.clear(),
    read(compacting) {
      const at = now();
      const [oldest] = tools.values(); // insertion order = start order
      return {
        idleMs: Math.max(0, at - lastEventAt),
        tool: oldest ? { name: oldest.name, detail: oldest.detail, ageMs: Math.max(0, at - oldest.startedAt) } : null,
        compacting,
      };
    },
  };
}

/** Validates the pipe answer; null for anything else (a worker from before this protocol). */
export function parseWorkerActivity(value: unknown): WorkerActivity | null {
  if (!value || typeof value !== 'object') return null;
  const { idleMs, tool, compacting } = value as Record<string, unknown>;
  if (typeof idleMs !== 'number' || !Number.isFinite(idleMs)) return null;
  const t = tool && typeof tool === 'object' ? tool as Record<string, unknown> : null;
  return {
    idleMs,
    tool: t && typeof t.name === 'string' && typeof t.ageMs === 'number'
      ? { name: t.name, detail: typeof t.detail === 'string' ? t.detail : '', ageMs: t.ageMs }
      : null,
    compacting: compacting === true,
  };
}

/** Builds and tests print nothing for longer than a model stays silent. */
const TOOL_SILENCE_FACTOR = 2;

export function isStalled(activity: WorkerActivity, stallMs: number): boolean {
  if (activity.compacting) return false;
  return activity.idleMs >= (activity.tool ? stallMs * TOOL_SILENCE_FACTOR : stallMs);
}

export function buildStallNotice(opts: { ref: string; description: string; activity: WorkerActivity }): string {
  const { ref, description, activity } = opts;
  const minutes = Math.max(1, Math.round(activity.idleMs / 60_000));
  const { tool } = activity;
  const what = tool
    ? `its ${tool.name} call has printed nothing for ${minutes} min${tool.detail ? ` (${tool.detail})` : ''}`
    : `its model request has streamed nothing for ${minutes} min`;
  return [
    `Subagent "${description}" (agentId: ${ref}) may be stuck: ${what}.`,
    'It was not stopped, and you are told once per silence.',
    tool
      ? 'If that command is expected to be slow, keep waiting. Otherwise use subagent(action: "interrupt"), then action "send" to tell it how to go on.'
      : 'If it stays silent, use subagent(action: "interrupt"), then action "send" with "continue".',
  ].join(' ');
}
