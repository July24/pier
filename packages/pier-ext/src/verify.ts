/**
 * `subagent spawn verify`: pier runs the task's acceptance command itself once the worker is done. In 56
 * of 84 delegated changes the master ran the tests again, because "tests pass" was only the worker's word.
 */
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalBashOperations, type BashOperations } from '@earendil-works/pi-coding-agent';

export interface VerifyOutcome {
  readonly ok: boolean;
  /** Ready to append to the worker's report. */
  readonly text: string;
}

export interface VerifyTask {
  readonly taskId: string;
  readonly cwd: string;
  readonly command: string;
}

export type Verifier = (task: VerifyTask, signal?: AbortSignal) => Promise<VerifyOutcome>;

const VERIFY_TIMEOUT_S = 900;
const TAIL_CHARS = 2_500;
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;

export function outputTail(raw: string): string {
  const text = raw.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/[^\n]*\r/g, '').trimEnd();
  if (text.length <= TAIL_CHARS) return text;
  const tail = text.slice(-TAIL_CHARS);
  const lineStart = tail.indexOf('\n') + 1;
  return `…\n${tail.slice(lineStart > 0 && lineStart < TAIL_CHARS / 2 ? lineStart : 0)}`;
}

export function createVerifier(operations: BashOperations = createLocalBashOperations(), timeoutS = VERIFY_TIMEOUT_S): Verifier {
  /** One command per directory at a time: two builds in one checkout break each other. */
  const queues = new Map<string, Promise<unknown>>();

  async function run({ taskId, cwd, command }: VerifyTask, signal?: AbortSignal): Promise<VerifyOutcome> {
    const startedAt = Date.now();
    const logPath = join(tmpdir(), `pier-verify-${taskId.slice(0, 8)}-${startedAt}.log`);
    const log = createWriteStream(logPath, { mode: 0o600 });
    let logged = true;
    log.on('error', () => { logged = false; });
    let tail = Buffer.alloc(0);
    let exitCode: number | null = null;
    let stopped: string | null = null;
    try {
      ({ exitCode } = await operations.exec(command, cwd, {
        timeout: timeoutS,
        ...(signal ? { signal } : {}),
        onData: (data) => {
          log.write(data);
          tail = Buffer.concat([tail, data]).subarray(-TAIL_CHARS * 8);
        },
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stopped = signal?.aborted ? 'stopped before it finished' : message.startsWith('timeout') ? `stopped after ${timeoutS}s` : message;
    }
    log.end();
    // Also returns for a stream that already failed and closed (disk full, no temp directory).
    await finished(log).catch(() => { logged = false; });
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    if (exitCode === 0) {
      await rm(logPath, { force: true });
      return { ok: true, text: `Verify PASSED (run by pier after the worker finished, exit 0, ${seconds}s): ${command}` };
    }
    const output = outputTail(tail.toString('utf8'));
    if (!output) await rm(logPath, { force: true });
    return {
      ok: false,
      text: [
        `Verify FAILED (run by pier after the worker finished, ${stopped ?? `exit ${exitCode ?? 'by signal'}`}, ${seconds}s): ${command}`,
        output ? `Last output:\n${output}` : 'It printed nothing.',
        ...(logged && output ? [`Full log: ${logPath}`] : []),
      ].join('\n'),
    };
  }

  return (task, signal) => {
    const result = (queues.get(task.cwd) ?? Promise.resolve()).then(() => run(task, signal));
    const settled = result.catch(() => undefined);
    queues.set(task.cwd, settled);
    void settled.then(() => { if (queues.get(task.cwd) === settled) queues.delete(task.cwd); });
    return result;
  };
}

/** Added to the prompt, so the worker runs the same check before it reports. */
export function verifyInstruction(command: string): string {
  return `Acceptance check: when you finish, pier runs this command in your directory and sends its result to the master with your report:\n${command}\nMake it pass before you finish, or say why it cannot.`;
}
