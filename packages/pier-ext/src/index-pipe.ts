/** Common-segment pipe request handler (prompt / interrupt / reply) over the subagent port and notice buffer. */
import { formatSettlementNotice } from './vocab.ts';
import type { PipeRequest, PipeResponse } from './pipe-channel.ts';
import type { SubagentPortBox } from './subagent-core.ts';
import type { WorkerActivity } from './worker-activity.ts';

export interface MachineRequest {
  id: string;
  from: string | null;
  push: boolean;
  sinceTs: number;
}

export interface PipeHandlerSession {
  paneId: string;
  port: SubagentPortBox;
  claimSettleNotice: (key: string) => boolean;
  deliverNotice: (content: string, paneId?: string) => Promise<void>;
  sendUserMessageIn: (content: string) => Promise<void>;
  sendUserMessageAs: (content: string, mode: 'steer' | 'followUp') => Promise<void>;
  abort: () => void;
  setPendingMachineRequest: (req: MachineRequest | null) => void;
  /** Worker side only; absent on a master. */
  activity?: () => WorkerActivity;
  /** D113 (RFC rfc-unified-widget): worker → master full todo push; updates the widget cache. */
  applyWorkerTodos: (workerPaneId: string, items: Array<{ content: string; status: string; blocker?: string }>, summary: string) => void;
}

export async function handlePipeRequest(
  req: PipeRequest,
  s: PipeHandlerSession,
): Promise<PipeResponse> {
  switch (req.type) {
    case 'ping':
      return { type: 'ok', id: req.id, detail: s.paneId };
    case 'prompt':
    case 'follow_up': {
      s.setPendingMachineRequest({
        id: req.id,
        from: req.from ?? null,
        push: req.push === true,
        sinceTs: Date.now(),
      });
      // follow_up + steer → deliver between tool calls (B3). Initial prompt
      // stays followUp so an idle worker starts a new run (D96).
      if (req.steer === true) await s.sendUserMessageAs(req.text, 'steer');
      else await s.sendUserMessageIn(req.text);
      return { type: 'ok', id: req.id };
    }
    case 'interrupt':
      s.abort();
      s.setPendingMachineRequest(null);
      return { type: 'ok', id: req.id };
    case 'activity':
      return s.activity
        ? { type: 'ok', id: req.id, activity: s.activity() }
        : { type: 'error', id: req.id, message: 'not a worker' };
    case 'todo_sync': {
      s.applyWorkerTodos(req.paneId, req.items, req.summary);
      return { type: 'ok', id: req.id };
    }
    case 'reply': {
      s.port.current?.applyReplySession(req.paneId, req.sessionFile);
      // A task with an acceptance command is not finished yet: its poller runs the command and then
      // delivers report and result together, while the row stays running.
      if (s.port.current?.verifiesOnSettle(req.paneId)) return { type: 'ok', id: req.id };
      // Consume before the finish notice: otherwise listRunningSubs still reports the pane and the
      // next master settle injects "still running" for an agent just announced finished.
      s.port.current?.consumeReply(req.paneId, req.text);
      // B8: the claim key `${paneId}:${requestId}` must match the poll loop's (subagent-poller.ts):
      // a child echoes the id of the pipe request it answered (`id: req.id` in index.ts's settle
      // push) and the parent hands that same id to startPoller (`prompt-<taskId>` / `fu-<ts>`).
      // A mismatch surfaces as two "finished" notices for one settlement.
      if (s.claimSettleNotice(`${req.paneId}:${req.id}`)) {
        const notes = s.port.current?.reconcileOnReply(req.paneId) ?? [];
        const statLine = await s.port.current?.settleStatLine(req.paneId) ?? null;
        const head = formatSettlementNotice(`${req.paneId}`, req.text);
        const body = (req.sessionFile ? `${head}\nSession: ${req.sessionFile}` : head)
          + (statLine ? `\n${statLine}` : '')
          + (notes.length ? `\n${notes.join('\n')}` : '');
        await s.deliverNotice(body, req.paneId);
      }
      return { type: 'ok', id: req.id };
    }
    default: {
      // PipeRequest is closed; parsePipeLine may still forward an unknown type.
      const unknownReq: { type: string; id: string } = req;
      return { type: 'error', id: unknownReq.id, message: `unknown type ${unknownReq.type}` };
    }
  }
}
