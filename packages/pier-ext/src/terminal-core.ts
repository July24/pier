import { pierOption } from './pier-options.ts';
import { basename } from 'node:path';

export const TERMINALS_CUSTOM_TYPE = 'pi-herdr.terminals';
export const MAX_TERMINALS = 8;
export const READ_MAX_CHARS = 8000;

/** Shell family that determines which history-expansion init line and exit-status spelling are safe. */
export interface PromptStrategy {
  readonly family: 'posix' | 'powershell' | 'fish';
}

export const POSIX_PROMPT: PromptStrategy = { family: 'posix' };

export const POWERSHELL_PROMPT: PromptStrategy = { family: 'powershell' };

/** fish rejects the POSIX fragments (`if … then … fi`, `"$?"`) as syntax errors. */
export const FISH_PROMPT: PromptStrategy = { family: 'fish' };

/** Shell name (lowercased basename from $SHELL, or a PIER_TERMINAL_PROMPT value) → strategy. */
const PROMPT_STRATEGIES: Record<string, PromptStrategy> = {
  bash: POSIX_PROMPT,
  zsh: POSIX_PROMPT,
  fish: FISH_PROMPT,
  'fish.exe': FISH_PROMPT,
  pwsh: POWERSHELL_PROMPT,
  'pwsh.exe': POWERSHELL_PROMPT,
  powershell: POWERSHELL_PROMPT,
  'powershell.exe': POWERSHELL_PROMPT,
};

/** Explicit `PIER_TERMINAL_PROMPT` wins over `$SHELL`; the default stays POSIX (bash/zsh init
 *  syntax), so a Windows shell with no `$SHELL` needs `powershell`/`pwsh` set explicitly. */
export function promptStrategyFor(env: NodeJS.ProcessEnv = process.env): PromptStrategy {
  // B10: canonical PIER_TERMINAL_PROMPT, legacy PI_HERDR_TERMINAL_PROMPT alias.
  const prompt = pierOption('PIER_TERMINAL_PROMPT', env)?.trim().toLowerCase();
  const shell = prompt || basename((env.SHELL ?? '').replace(/\\/g, '/')).toLowerCase();
  return PROMPT_STRATEGIES[shell] ?? POSIX_PROMPT;
}

export const SIGNAL_KEYS = ['ctrl+c', 'ctrl+d', 'ctrl+z', 'esc', 'enter'] as const;
export type SignalKey = (typeof SIGNAL_KEYS)[number];

const FULLSCREEN_SEQUENCES = [
  '\x1b[?1049h',
  '\x1b[?47h',
  '\x1b[2J\x1b[H',
] as const;

export const RESET_MARKER = '…[buffer reset — earlier output scrolled away or cleared]…';
export const TRUNCATE_MARKER = '…[truncated]…';

export interface TerminalEntry {
  terminalId: string;
  paneId: string;
  tabId: string;
  cwd: string;
  label: string | null;
  createdAt: number;
  lastActivityAt: number;
  /** Nudges delivered for this terminal (0..TERM_REMINDERS_MAX), persisted. */
  nudges: number;
  /** Timestamp of the last nudge; kept alongside `nudges` for legacy records and debugging. */
  nudgedAt: number | null;
  status: 'open' | 'closed';
  closedAt: number | null;
  readLen?: number;
  readTail?: string;
  readTextLen?: number;
  readTextHash?: number;
  initialized?: boolean;
}

export interface TerminalsRegistry {
  version: 1;
  terminals: TerminalEntry[];
}

export function nextTerminalId(existingIds: readonly string[]): string {
  let max = 0;
  for (const id of existingIds) {
    const m = /^term-(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `term-${max + 1}`;
}

export function registerTerminal(
  entries: readonly TerminalEntry[],
  opts: {
    paneId: string;
    tabId: string;
    cwd: string;
    label?: string | null;
    /** Caller-requested id; when omitted (or unusable per validateTerminalId) a term-N id is assigned. */
    terminalId?: string | null;
    createdAt: number;
  },
): { ok: true; entries: TerminalEntry[]; entry: TerminalEntry } | { ok: false; error: string } {
  const openCount = entries.filter((e) => e.status === 'open').length;
  if (openCount >= MAX_TERMINALS) {
    return {
      ok: false,
      error: `terminal limit reached (max ${MAX_TERMINALS} open terminals); close one with terminal(action: "close") before opening another`,
    };
  }
  const requested = validateTerminalId(opts.terminalId, entries.map((e) => e.terminalId));
  if (requested != null && !requested.ok) return { ok: false, error: requested.error };
  const entry: TerminalEntry = {
    terminalId: requested != null && requested.ok ? requested.id : nextTerminalId(entries.map((e) => e.terminalId)),
    paneId: opts.paneId,
    tabId: opts.tabId,
    cwd: opts.cwd,
    label: opts.label ?? (opts.cwd ? basename(opts.cwd.replace(/\\/g, '/')) || opts.cwd : null),
    createdAt: opts.createdAt,
    lastActivityAt: opts.createdAt,
    nudges: 0,
    nudgedAt: null,
    status: 'open',
    closedAt: null,
    readLen: 0,
    readTail: '',
    readTextLen: 0,
    readTextHash: 0,
  };
  return { ok: true, entries: [...entries, entry], entry };
}

/** A requested terminal id must be a short single-token string that no existing terminal (open or
 *  closed) already uses — ids stay addressable after close for `close`/`list`, so reuse would
 *  retarget actions at the wrong pane. Returns null when no id was requested. */
export function validateTerminalId(
  id: string | null | undefined,
  existingIds: readonly string[],
): { ok: true; id: string } | { ok: false; error: string } | null {
  const trimmed = (id ?? '').trim();
  if (trimmed.length === 0) return null; // blank means "not provided" → auto-assigned term-N
  if (trimmed.length > 64 || /\s/.test(trimmed)) {
    return { ok: false, error: `invalid terminal_id "${trimmed.slice(0, 40)}": use 1-64 characters without whitespace, or omit it to get an auto-assigned term-N id` };
  }
  if (existingIds.includes(trimmed)) {
    return { ok: false, error: `terminal_id "${trimmed}" is already used (open or closed); ids stay reserved for addressing — pick another or omit it` };
  }
  return { ok: true, id: trimmed };
}

export function closeTerminal(
  entries: readonly TerminalEntry[],
  terminalId: string,
  now: number,
): { entries: TerminalEntry[] } {
  return {
    entries: entries.map((e) =>
      e.terminalId === terminalId && e.status === 'open'
        ? { ...e, status: 'closed' as const, closedAt: now }
        : e,
    ),
  };
}

export function activeTerminalPaneIds(entries: readonly TerminalEntry[]): Set<string> {
  return new Set(entries.filter((e) => e.status === 'open').map((e) => e.paneId));
}

export function validateSendText(text: string): { ok: true; text: string } | { ok: false; error: string } {
  if (text.includes('\x1b')) {
    return {
      ok: false,
      error: 'unsupported input: ANSI escape sequences cannot be sent as text; use terminal(action: "signal") for control keys, or plain commands only',
    };
  }

  const stripped = text.replace(/[\r\n]+$/, '');
  const bad = stripped.match(/[\x00-\x08\x0b-\x1f\x7f]/);
  if (bad) {
    return {
      ok: false,
      error: `unsupported input: control character 0x${bad[0].charCodeAt(0).toString(16)}; terminal send accepts plain text commands only (use terminal(action: "signal") for ctrl+c etc.)`,
    };
  }
  return { ok: true, text: stripped };
}

export function validateSignal(key: string): { ok: true; key: SignalKey } | { ok: false; error: string } {
  const k = (SIGNAL_KEYS as readonly string[]).includes(key) ? (key as SignalKey) : null;
  if (!k) {
    return {
      ok: false,
      error: `unsupported signal "${key}"; allowed: ${SIGNAL_KEYS.join(', ')} (complex key sequences are outside the terminal seam — use the Herdr app for interactive programs)`,
    };
  }
  return { ok: true, key: k };
}

/** Compile a wait pattern with line semantics: `^`/`$` anchors must bind to line starts/ends, not
 *  only the start/end of the whole screen text. */
export function compilePattern(pattern: string): RegExp {
  return new RegExp(pattern, 'm');
}

/** The literal prefix of a regex source (leading `^` ignored, stops at the first metacharacter).
 *  Lets the echo guard notice `DONE_[0-9]` in a command that echoes `DONE_$?`, which the full regex
 *  cannot match even though the sentinel is plainly present in the typed text. */
export function regexLiteralPrefix(pattern: string): string {
  let prefix = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '^' && prefix.length === 0) continue;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next == null || /[dDwWsSbBAZzG]/.test(next)) break;
      prefix += next;
      i += 1;
      continue;
    }
    if ('.*+?^${}()|[]'.includes(ch)) break;
    prefix += ch;
  }
  return prefix;
}

/** A concrete, echo-safe wait pattern derived from the literal prefix: anchored at a line start and
 *  expecting the numeric sentinel suffix (`APN_BUILD2_EXIT_$?` → `^APN_BUILD2_EXIT_[0-9]`). Trailing
 *  digits after a separator are dropped so a literal `..._0` still derives `..._[0-9]`; digits glued
 *  to a name (`step2`) stay, because they are part of the marker. */
export function echoSafeWaitSuggestion(literal: string): string | null {
  const base = literal.replace(/([^A-Za-z0-9])\d+$/, '$1');
  if (!base) return null;
  return `^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9]`;
}

/** How the shell spells the last exit status in a sentinel (`echo DONE_$?`): fish rejects `$?` as a
 *  syntax error and uses `$status`. */
export function exitStatusVar(strategy: PromptStrategy): string {
  return strategy.family === 'fish' ? '$status' : '$?';
}

/** A typed exit-status reference, either spelling (`$?` or fish's `$status`). */
const EXIT_STATUS_REF = /\$(?:\?|status\b)/g;

/**
 * A `cmd; echo RUN_EXIT_$? >> /tmp/run.log` sentinel (fish: `$status`) lands in the log file, never
 * in the pane a plain wait watches: one session slept 240-420 s at a time polling such a log with
 * bash. Returns the sentinel's literal prefix and the file it is redirected into, or null.
 */
export function redirectedSentinel(text: string): { prefix: string; file: string } | null {
  const m = /\becho\s+["']?([A-Za-z][A-Za-z0-9_]*?)\$(?:\?|status\b)["']?\s*>>?\s*(["']?)([^\s;&|"']+)\2/.exec(text);
  return m ? { prefix: m[1]!, file: m[3]! } : null;
}

/** A hand-written exit sentinel printed to the pane (`make; echo BUILD_EXIT=$?`): the job `send`
 *  with `wait: true` does in one call. Returns the sentinel's literal prefix, or null. */
export function paneSentinel(text: string): string | null {
  if (redirectedSentinel(text)) return null;
  return /\becho\s+["']?([A-Za-z][A-Za-z0-9_]*[=_:-]?)\$(?:\?|status\b)["']?\s*$/.exec(text.trimEnd())?.[1] ?? null;
}

/** From a minute up, a bash sleep in front of a file read is a poll on a background job. */
const SLEEP_POLL_MIN_SECONDS = 60;

/** The read segment with quoted strings blanked and `$(…)`/backtick substitutions dropped: a quoted
 *  `grep -E 'a\|b'` pattern must not cut the segment at its `\|`, and `monitor.sh $(cat /tmp/id.txt)`
 *  reads the file into an argument, it does not poll it. */
function shellWordsOnly(segment: string): string {
  let s = segment.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ' ');
  for (let prev = ''; prev !== s;) {
    prev = s;
    s = s.replace(/\$\([^()]*\)|`[^`]*`/g, ' ');
  }
  return s;
}

/**
 * Note for a bash call that sleeps and then reads a file (`sleep 240; cat /tmp/job.out`): one session
 * spent 1165 s this way, a blind interval per call, although a terminal wait returns the moment the
 * job is done. Null for short sleeps and for sleeps not followed by a file read.
 */
export function sleepPollsFileNote(command: string, hasTerminal = true): string | null {
  for (const m of command.matchAll(/\bsleep\s+(\d+)s?\s*(?:;|&&)([^\n]*)/g)) {
    if (Number(m[1]) < SLEEP_POLL_MIN_SECONDS) continue;
    // Absolute/relative paths, or bare log-like names (`ai.log`) — quotes are already blanked, so a
    // bare word after grep is a file, not its pattern.
    const file = /\b(?:cat|tail|head|grep)\b[^;|&]*?\s((?:~|\.{1,2})?\/[^\s;|&"'()]+|[\w.-]*\w\.(?:log|out|err|txt)(?=[\s;|&]|$))/
      .exec(shellWordsOnly(m[2]!))?.[1];
    if (!file) continue;
    // Workers have no terminal tool: point them at a condition wait in one bash call instead of a
    // fixed sleep (a worker guessed `sleep 60; cat build.log` after `mvn … &`).
    if (!hasTerminal) {
      return `[pier] this call slept ${m[1]}s before reading ${file}, a guess at how long the job takes. Wait on the outcome in one call instead: `
        + `timeout 900 sh -c 'until grep -qE "<done marker>|<failure marker>" ${file}; do sleep 5; done'; tail -40 ${file} returns the moment either marker appears.`;
    }
    return `[pier] this call slept ${m[1]}s before reading ${file}. To wait on a long job without polling, run it in a terminal: `
      + 'terminal(action: "send", wait: true) returns its exit code and output the moment it exits, and '
      + `terminal(action: "wait", file: "${file}", pattern: …) returns as soon as that file shows a marker.`;
  }
  return null;
}

/** `send` with `wait: true`: the command plus an exit sentinel the model never has to write. The
 *  sentinel line is `__PIER_<nonce>_<exit>__` on a line of its own; the typed form shows `%s` / `$(…)`
 *  where the digits go, so the shell's echo of the command can never match it. */
export function withExitSentinel(text: string, nonce: string, strategy: PromptStrategy): string {
  const sentinel = strategy.family === 'powershell'
    ? `"\`n__PIER_${nonce}_$(if ($?) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 })__"`
    : `printf '\\n__PIER_${nonce}_%s__\\n' "${exitStatusVar(strategy)}"`;
  const body = text.replace(/[\s;]+$/, '');
  // Joining with `;` keeps the sentinel out of the command's stdin. A trailing comment would swallow
  // it and `cmd &;` is a syntax error, so those (and multi-line text) put it on its own line.
  const ownLine = body.includes('\n') || / #/.test(body) || /[^&]&$/.test(body);
  return `${body}${ownLine ? '\n' : '; '}${sentinel}`;
}

/** The sentinel line in pane text: exit status (null when PowerShell had none) and the output before
 *  it, minus the typed lines that carry the nonce. Null until the sentinel has printed. */
export function parseExitSentinel(paneText: string, nonce: string): { exitCode: number | null; output: string } | null {
  const hit = new RegExp(`^__PIER_${nonce}_([0-9]*)__$`, 'm').exec(paneText);
  if (!hit) return null;
  const output = paneText.slice(0, hit.index).split('\n').filter((line) => !line.includes(`__PIER_${nonce}_`)).join('\n');
  return { exitCode: hit[1] ? Number(hit[1]) : null, output: output.replace(/\n+$/, '') };
}

/**
 * Whether a wait pattern would match the terminal's own echoed input: the shell echoes typed
 * commands into the pane, so a pattern contained in the last sent text (`…; echo TERM_DONE_$?`
 * waited on as literal `TERM_DONE_`) matches its own echo and returns "matched" before the job
 * has produced anything. A regex whose literal prefix occurs in the echo is also a hazard: the
 * sentinel `DONE_$?` becomes `DONE_<status>` only after the command runs.
 * Detection is per terminal and best-effort: no send in this process lifetime → no hazard known →
 * the wait proceeds unchanged.
 */
export function sentinelEchoHazard(opts: {
  pattern: string;
  regex?: boolean;
  lastSentText?: string | null;
}): boolean {
  const sent = opts.lastSentText;
  if (!sent) return false;
  if (opts.regex) {
    try {
      const re = compilePattern(opts.pattern);
      if (re.test(sent)) return true;
      // An anchored pattern is already safe when the echo cannot start a line with its literal
      // prefix (`^DONE_[0-9]` vs `cmd; echo DONE_$?`); only unanchored patterns need the substring check.
      const prefix = regexLiteralPrefix(opts.pattern);
      if (!opts.pattern.startsWith('^') && prefix.length >= 3 && sent.includes(prefix)) return true;
      const zeroed = sent.replace(EXIT_STATUS_REF, '0');
      return zeroed !== sent && re.test(zeroed);
    } catch {
      return false; // invalid regex is rejected by the caller before this runs
    }
  }
  return sent.includes(opts.pattern);
}

export function detectFullscreenTUI(raw: string): { detected: boolean; sequence: string | null } {
  for (const seq of FULLSCREEN_SEQUENCES) {
    if (raw.includes(seq)) return { detected: true, sequence: seq };
  }
  return { detected: false, sequence: null };
}

export function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** Secondary prompts (`dquote>`, `heredoc>`, `cmdand>`, …) mean the shell is still collecting input:
 *  the command was incomplete (unbalanced quote, open block, …) and every later line types into it.
 *  Only the last non-empty line is inspected, so `>` in ordinary output cannot trip the check. */
const CONTINUATION_PROMPT_RE = /^(?:quote|dquote|bquote|heredoc|cmdand|cmdor|cmdsubst|subsh|then|else|elif|do|done|for|while|if|fi|case|esac|select|repeat|function|math|brace|foreach|cond)>$/i;

export function detectContinuationPrompt(text: string): string | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    return CONTINUATION_PROMPT_RE.test(line) ? line : null;
  }
  return null;
}

export interface ReadCursor {
  len: number;
  tail: string;
  /** Full screen-text length and FNV-1a hash: a terminal screen can rewrite earlier lines while
   *  the last characters stay identical, so a tail comparison alone is not a change detector. */
  textLen: number;
  textHash: number;
}

export interface ReadIncrement {
  mode: 'none' | 'append' | 'reset';
  text: string;
  cursor: ReadCursor;
  hardCapped: boolean;
}

const CURSOR_TAIL_CHARS = 64;

/** FNV-1a 32-bit: change detection for the read cursor, not a security primitive. */
export function hashPaneText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function computeIncrement(
  prev: ReadCursor | null,
  next: { text: string },
  maxChars: number,
): ReadIncrement {
  const stableLen = next.text.lastIndexOf('\n') + 1;
  const textHash = hashPaneText(next.text);
  const cursor: ReadCursor = {
    len: stableLen,
    tail: next.text.slice(Math.max(0, stableLen - CURSOR_TAIL_CHARS), stableLen),
    textLen: next.text.length,
    textHash,
  };
  if (prev && prev.textLen === next.text.length && prev.textHash === textHash) {
    return { mode: 'none', text: '', cursor: prev, hardCapped: false };
  }
  if (
    prev &&
    next.text.length > prev.textLen &&
    next.text.slice(Math.max(0, prev.len - prev.tail.length), prev.len).trimEnd() === prev.tail.trimEnd()
  ) {
    const suffix = next.text.slice(prev.len);
    const bounded = boundText(suffix, maxChars);
    return { mode: 'append', text: bounded.text, cursor, hardCapped: bounded.capped };
  }

  const bounded = boundText(next.text, maxChars);
  const text = prev ? `${RESET_MARKER}\n${bounded.text}` : bounded.text;
  return { mode: 'reset', text, cursor, hardCapped: bounded.capped };
}

/** Window around the first hit so a later capped read cannot hide the match behind earlier lines. */
export function excerptAroundMatch(text: string, pattern: string, regex: boolean, radius = 1500): string {
  let index = -1;
  let hitLen = pattern.length;
  if (regex) {
    const found = compilePattern(pattern).exec(text);
    index = found?.index ?? -1;
    hitLen = found?.[0].length ?? pattern.length;
  } else {
    index = text.indexOf(pattern);
  }
  if (index < 0) return text.slice(-radius);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + hitLen + radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * A wait polls the screen, including text a prior read already returned. A hit is fresh only when
 * it sits in the unread increment; a hit only in consumed text is stale.
 */
export function classifyWaitMatch(
  prev: ReadCursor | null,
  paneText: string,
  pattern: string,
  regex: boolean,
): { kind: 'fresh'; excerpt: string } | { kind: 'stale' } | { kind: 'absent' } {
  const match = (text: string) => regex ? compilePattern(pattern).test(text) : text.includes(pattern);
  const inc = computeIncrement(prev, { text: paneText }, paneText.length + 1);
  const unread = inc.mode === 'append' ? inc.text : inc.mode === 'reset' ? paneText : '';
  if (match(unread)) return { kind: 'fresh', excerpt: excerptAroundMatch(unread, pattern, regex) };
  if (inc.mode !== 'reset' && match(paneText)) return { kind: 'stale' };
  return { kind: 'absent' };
}

function boundText(text: string, maxChars: number): { text: string; capped: boolean } {
  if (text.length <= maxChars) return { text, capped: false };
  return { text: `${text.slice(text.length - maxChars)}\n${TRUNCATE_MARKER}`, capped: true };
}

export interface TerminalSummary {
  terminalId: string;
  paneId: string;
  cwd: string;
  label: string | null;
  status: 'open' | 'closed';
  live: boolean;
  lastActivityAt: number;
}

export function summarizeSessions(
  entries: readonly TerminalEntry[],
  livePaneIds: readonly string[],
): { terminals: TerminalSummary[]; stalePaneIds: string[] } {
  const live = new Set(livePaneIds);
  const terminals: TerminalSummary[] = entries.map((e) => ({
    terminalId: e.terminalId,
    paneId: e.paneId,
    cwd: e.cwd,
    label: e.label,
    status: e.status,
    live: e.status === 'open' && live.has(e.paneId),
    lastActivityAt: e.lastActivityAt,
  }));
  const stalePaneIds = terminals.filter((t) => t.status === 'open' && !t.live).map((t) => t.paneId);
  return { terminals, stalePaneIds };
}

export function makeTerminalsRegistry(terminals: TerminalEntry[] = []): TerminalsRegistry {
  return { version: 1, terminals };
}

/** Shell names that own the PTY foreground while a persistent terminal is idle. */
const SHELL_PROCESS_NAMES: Record<string, true> = {
  sh: true, bash: true, zsh: true, fish: true, dash: true, ksh: true, mksh: true, tcsh: true,
  csh: true, nu: true, login: true, pwsh: true, powershell: true, cmd: true,
};

/**
 * Core's `foreground` is the PTY foreground process-group leader: while the shell is idle that is
 * the shell itself, and anything else is a running job (dev server, REPL, load test) whose
 * terminal must not be nudged. A missing foreground (probe unavailable, terminal finished) counts
 * as idle so a nudge is at most an extra reminder.
 */
export function foregroundIsShell(
  foreground: { name?: string | null; argv?: readonly string[] | null } | null | undefined,
): boolean {
  if (!foreground) return false;
  return [foreground.name, foreground.argv?.[0]].some((value) => {
    const base = String(value ?? '').replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
    return SHELL_PROCESS_NAMES[base.replace(/^-/, '').replace(/\.exe$/, '')] === true;
  });
}

export interface ShellInitPlan {
  readonly shouldInit: boolean;
  readonly command: string | null;
}

/** History expansion off in both managed shells: bash honours `set +H`, zsh requires
 *  `setopt NO_BANG_HIST` (`set +H` leaves `!` expansion on and an unbalanced `"…$!"` wedges the
 *  shell at `dquote>`). Both shells parse this one-liner; only the matching branch runs. */
export const SHELL_INIT_COMMAND = 'if [ -n "$ZSH_VERSION" ]; then setopt NO_BANG_HIST; else set +H; fi';

/**
 * Plan the shell init command: disable history expansion, where `!` in ordinary commands (`!|`,
 * `if [ ! -f ... ]`, `!$`) otherwise triggers `zsh: event not found: \|` and wedges the shell.
 * PowerShell and fish reject the syntax; neither has `!` history expansion, so both are skipped.
 * Limit: the top-level shell only — a nested `bash -i` re-enables its own defaults; init is sent
 * once per terminal unless the send failed.
 */
export function planShellInit(opts: {
  strategy?: PromptStrategy;
  initialized?: boolean;
}): ShellInitPlan {
  if (opts.initialized) return { shouldInit: false, command: null };
  const family = (opts.strategy ?? POSIX_PROMPT).family;
  if (family === 'powershell' || family === 'fish') return { shouldInit: false, command: null };
  return { shouldInit: true, command: SHELL_INIT_COMMAND };
}

export function foldTerminalsRegistry(
  entries: readonly { type?: string; customType?: string; data?: unknown }[],
): TerminalEntry[] {
  let found: TerminalEntry[] = [];
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== TERMINALS_CUSTOM_TYPE) continue;
    const data = entry.data as { terminals?: Array<Partial<TerminalEntry> & { paneId: string }> } | undefined;
    if (!data || !Array.isArray(data.terminals)) continue;
    found = data.terminals
      .filter((t) => typeof t?.paneId === 'string')
      .map((t) => ({
        terminalId: typeof t.terminalId === 'string' ? t.terminalId : `term-${t.paneId}`,
        paneId: t.paneId,
        tabId: typeof t.tabId === 'string' ? t.tabId : '',
        cwd: typeof t.cwd === 'string' ? t.cwd : '',
        label: typeof t.label === 'string' ? t.label : null,
        createdAt: typeof t.createdAt === 'number' ? t.createdAt : 0,
        lastActivityAt: typeof t.lastActivityAt === 'number' ? t.lastActivityAt : 0,
        nudges: typeof t.nudges === 'number'
          ? Math.max(0, Math.min(TERM_REMINDERS_MAX, Math.floor(t.nudges)))
          : (typeof t.nudgedAt === 'number' ? 1 : 0),
        nudgedAt: typeof t.nudgedAt === 'number' ? t.nudgedAt : null,
        status: t.status === 'closed' ? ('closed' as const) : ('open' as const),
        closedAt: typeof t.closedAt === 'number' ? t.closedAt : null,
        readLen: typeof t.readLen === 'number' ? t.readLen : 0,
        readTail: typeof t.readTail === 'string' ? t.readTail : '',
        readTextLen: typeof t.readTextLen === 'number' ? t.readTextLen : 0,
        readTextHash: typeof t.readTextHash === 'number' ? t.readTextHash : 0,
        initialized: t.initialized === true,
      }));
  }
  return found;
}

/* ── Terminal nudge: turn-end self-cleanup for shells the model forgot to close ──
 * Terminals persist by design, so a finished shell lingers as a dead pane. Two notices per terminal:
 *   1. at the end of the turn that used it ("used this turn") — or the first turn that finds it idle
 *      past the threshold, for a shell nobody touched recently;
 *   2. on a later settle once it has been idle past PIER_TERM_IDLE_MS.
 * Delivery wiring mirrors the todo stop-reminder in plugins/terminal. */

/** Per-terminal nudge cap: one after use, one after the idle threshold (goodbye-loop guard). */
export const TERM_REMINDERS_MAX = 2;

/** Idle threshold for the second nudge; the env var is read per call so tests can use small values. */
export function terminalIdleMs(): number {
  // B10: canonical PIER_TERM_IDLE_MS, legacy PI_HERDR_TERM_IDLE_MS.
  return Number(pierOption('PIER_TERM_IDLE_MS') ?? 5 * 60_000) || 5 * 60_000;
}

/** Grace from agent_settled to injection, letting the user read the answer and intervene; cancel on agent_start. */
export function terminalReminderGraceMs(): number {
  return Number(pierOption('PIER_TERM_GRACE_MS') ?? 30_000) || 30_000;
}

export const TERM_REMINDER_CUSTOM_TYPE = 'pi-herdr.term-reminder';

export interface TerminalNudgeInput {
  terminalId: string;
  cwd: string;
  label: string | null;
  lastActivityAt: number;
  /** Nudges already delivered; when absent, legacy `nudgedAt` counts as one. */
  nudges?: number;
  nudgedAt?: number | null;
  /** A non-shell foreground process owns the pane (dev server / running job); never nudge it. */
  busy?: boolean;
}

export interface TerminalReminderPlan {
  due: boolean;
  content: string | null;
  /** Terminals covered by this notice; the caller bumps each one's `nudges` when the notice is
   *  actually delivered (a cancelled grace timer must not consume a nudge). */
  ids: string[];
}

function noTerminalInject(): TerminalReminderPlan {
  return { due: false, content: null, ids: [] };
}

function nudgesOf(t: TerminalNudgeInput): number {
  return t.nudges ?? (t.nudgedAt != null ? 1 : 0);
}

/** `72m` / `3h12m`: the reason column reads at a glance without a timestamp. */
function formatIdleAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * First notice: the terminal was used by the agent run that just settled, or it is already idle past
 * the threshold. Second notice: a terminal with one nudge is idle past the threshold again. A shell
 * touched recently is never nudged, so a dev server in active use stays out.
 */
export function planTerminalReminder(
  input: { open: readonly TerminalNudgeInput[]; now: number; turnStartedAt?: number | null },
): TerminalReminderPlan {
  const idleMs = terminalIdleMs();
  const rows: string[] = [];
  const ids: string[] = [];
  for (const t of input.open) {
    if (t.busy) continue;
    const nudges = nudgesOf(t);
    if (nudges >= TERM_REMINDERS_MAX) continue;
    const idleFor = input.now - t.lastActivityAt;
    const sinceNudge = t.nudgedAt != null ? input.now - t.nudgedAt : Number.POSITIVE_INFINITY;
    const usedThisTurn = input.turnStartedAt != null && t.lastActivityAt >= input.turnStartedAt;
    // Second notice waits another full idle window after the first one, so a pane that was already
    // idle for an hour at nudge 1 is not nudged twice back-to-back on the next settle.
    const reason = nudges === 0 && usedThisTurn
      ? 'used this turn'
      : nudges === 0 && idleFor >= idleMs
        ? `idle ${formatIdleAge(idleFor)}`
        : nudges === 1 && idleFor >= idleMs && sinceNudge >= idleMs
          ? `still idle ${formatIdleAge(idleFor)}`
          : null;
    if (reason == null) continue;
    rows.push(`- ${t.terminalId} (${t.label ?? t.cwd}) — ${reason} · nudge ${nudges + 1}/${TERM_REMINDERS_MAX}`);
    ids.push(t.terminalId);
  }
  if (ids.length === 0) return noTerminalInject();
  const content = [
    '<system-reminder>Open terminal(s) that may be finished:',
    ...rows,
    'This is an internal housekeeping notice — do NOT reply to the user and do NOT send any farewell on this notice.',
    'If the work in them is done, close them now with terminal(action: "close", terminal_id: "…").',
    'Keep a terminal only if a long-running process still needs that shell.',
    '</system-reminder>',
  ].join('\n');
  return { due: true, content, ids };
}
