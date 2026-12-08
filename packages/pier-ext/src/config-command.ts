/**
 * D104 `/pier-config`: probes the three configuration planes (real files + process env), renders
 * `show|check|doc|doctor|health`, and registers the command.
 *
 * Read-only by design: effective values are reported with their provenance and the actual edit goes
 * to the agent under the write-lock + diff-confirmation flow; only the opt-in `doc` report writes a
 * file. Fail-open: every read is wrapped, so a broken plane degrades to a reported issue instead of
 * throwing into pi's command pipeline. All paths are injectable, so tests never touch a real home dir.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { VERSION as piVersion, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  CONFIG_PLANES,
  checkEnvKnobs,
  renderCheck,
  renderIndex,
  renderPlane,
  renderReport,
  resolveConfigKnobs,
  resolveEnvKnobs,
  type CheckReport,
  type ConfigPlaneId,
  type ResolvedKnob,
} from './config-catalog-core.ts';
import {
  defaultUserEfficiencyConfigFile,
  defaultWorkspaceEfficiencyConfigFile,
  loadPiNativeCompactionSettings,
  validateEfficiencyConfig,
  type EfficiencyConfig,
} from './efficiency-config-core.ts';
import type { JevRuntime } from './jev-client.ts';
import { runRoutingHealth, type RoutingHealthDeps } from './routing-health.ts';
import { registryModelProbe } from './spawn-routing-core.ts';
import { formatOptionRows } from './pier-options.ts';
import { formatSwallowedErrors } from './swallow.ts';
import { CORE_VERSION_PINNED } from './core-client.ts';

export const CONFIG_GUIDANCE_PROMPT = [
  '[PIER-CONFIG] The user wants to inspect or change pier configuration. Follow this workflow strictly:',
  '',
  '1. Ground yourself first: run `/pier-config show all` (or read the files) and use the reported EFFECTIVE VALUE and SOURCE',
  '   (env > workspace > user > default). Only entries whose source is `default` are worth changing; an ignored workspace file',
  '   (untrusted project) must be reported as such instead of edited blindly.',
  '2. Route by plane:',
  '   - efficiency (D100-D103): read `docs/efficiency-trial.md` before proposing values.',
  '   - efficiency → routing (D159, subagent model + thinking level): `/pier-config show efficiency` lists the routing.* keys. To build a pool:',
  '     a) list candidates with `pi --list-models` and keep only models the user actually runs; ask which 2-8 to include;',
  '     b) for each, agree a tier (cheap | balanced | heavy; config order is the preference within a tier), a one-line English',
  '        `description` of what it is for (jev picks from these lines, so name task kinds, not marketing), and optionally an',
  '        `efforts` allowlist of thinking levels (e.g. ["max"] = always max);',
  '     c) auto-pick needs jev, a pi classifier model: `jev.model` "openrouter/typesafe/jev-1.13" (or "opencode-go/jev-1.14") uses',
  '        pi\'s own credentials for that provider (`pi auth` / /login); nothing key-shaped is written to the pier config;',
  '     d) after writing, run `/pier-config check` and then `/pier-config health`, which probes every pool model and jev live.',
  "   - pi (settings.json): recommend pi's own `/settings`; the only OCC-relevant keys here are `compaction.enabled` and",
  '     `compaction.keepRecentTokens` (read-only from our side).',
  '   - env (PIER_* / PI_HERDR_*): affects new processes only; state that explicitly.',
  '3. Explain before changing: 2-3 sentences on what the knob controls, its cost/benefit (tokens, latency, safety, blast radius),',
  '   and 2-3 recommended values for common scenarios. Then ask what the user actually wants to achieve.',
  '4. Before writing: show a precise diff (file path, current -> proposed value) and the activation path',
  '   (hot / needs `/reload` / needs a new session or process restart). Wait for explicit confirmation. Change ONE plane at a time.',
  '5. Apply with the normal `edit`/`write` tools (write locks apply), then run `/pier-config check` and report the result back',
  '   (after a routing change also `/pier-config health`).',
  '6. If a change cannot take effect in the current process, say so and tell the user exactly what to restart.',
  '',
  'Forbidden: dumping `process.env`; writing secrets or tokens into any config file; editing multiple planes before confirmation;',
  'touching `.pi-herdr/` of an untrusted project.',
].join('\n');

export interface ConfigPlaneFile {
  readonly path: string;
  readonly label: string;
  readonly exists: boolean;
  readonly ignored?: boolean;
}

export interface ConfigGuideDeps {
  cwd?: string;
  env?: Record<string, string | undefined>;
  isProjectTrusted?: boolean;
  /** Pi agent dir holding settings.json (defaults to ~/.pi/agent; mirrors PI_CODING_AGENT_DIR). */
  agentDir?: string;
  /** User-level efficiency config path (defaults to ~/.pi/agent/herdr-pi/config.json). */
  userConfigPath?: string;
  /** pi model registry probe for routing.spawnModels ids (absent: structure-only check). */
  modelExists?: (id: string) => boolean;
}

export interface ConfigGuideSnapshot {
  readonly entries: readonly ResolvedKnob[];
  readonly reports: readonly CheckReport[];
  readonly files: Readonly<Record<ConfigPlaneId, readonly ConfigPlaneFile[]>>;
  readonly workspaceTrusted: boolean;
}


function readJsonLayer(path: string): { value: unknown; issue?: string } {
  if (!existsSync(path)) return { value: undefined };
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (err) {
    return { value: undefined, issue: `${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
}


export function collectConfigSnapshot(deps: ConfigGuideDeps = {}): ConfigGuideSnapshot {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const workspaceTrusted = deps.isProjectTrusted ?? false;
  const agentDir = deps.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
  const userConfigPath = deps.userConfigPath ?? defaultUserEfficiencyConfigFile();
  const workspaceConfigPath = defaultWorkspaceEfficiencyConfigFile(cwd);

  const reports: CheckReport[] = [];
  const files: Record<ConfigPlaneId, ConfigPlaneFile[]> = { efficiency: [], pi: [], env: [] };

  /* efficiency: workspace layer (trusted projects only) + user layer, JSON issues reported as-is */
  const workspaceLayer = readJsonLayer(workspaceConfigPath);
  const userLayer = readJsonLayer(userConfigPath);
  const efficiencyIssues: string[] = [];
  for (const layer of [workspaceLayer, userLayer]) if (layer.issue) efficiencyIssues.push(layer.issue);
  if (workspaceLayer.value !== undefined) {
    if (workspaceTrusted) {
      for (const issue of validateEfficiencyConfig(workspaceLayer.value).issues) efficiencyIssues.push(`${workspaceConfigPath}: ${issue}`);
    } else {
      efficiencyIssues.push(`${workspaceConfigPath}: ignored — the project is not trusted (values below come from user/default)`);
    }
  }
  if (userLayer.value !== undefined) {
    for (const issue of validateEfficiencyConfig(userLayer.value).issues) efficiencyIssues.push(`${userConfigPath}: ${issue}`);
  }
  // D159: a pool id pi cannot resolve is silently dropped from routing, so name it here.
  if (deps.modelExists) {
    const layers: Array<[string, unknown]> = [
      [workspaceConfigPath, workspaceTrusted ? workspaceLayer.value : undefined],
      [userConfigPath, userLayer.value],
    ];
    for (const [path, value] of layers) {
      if (value === undefined) continue;
      for (const model of validateEfficiencyConfig(value).config.routing.spawnModels) {
        if (!deps.modelExists(model.id)) efficiencyIssues.push(`${path}: routing.spawnModels id "${model.id}" is not a model pi knows (see pi --list-models)`);
      }
    }
  }
  files.efficiency.push(
    { path: workspaceConfigPath, label: 'workspace', exists: workspaceLayer.value !== undefined, ignored: !workspaceTrusted },
    { path: userConfigPath, label: 'user', exists: userLayer.value !== undefined },
  );

  /* pi settings (read-only here; only compaction.* matters to pier) */
  const piSettingsPath = join(agentDir, 'settings.json');
  const piSettingsExists = existsSync(piSettingsPath);
  const piSettings = loadPiNativeCompactionSettings({ cwd, isProjectTrusted: workspaceTrusted, agentDir });
  const piIssues = piSettingsExists
    ? []
    : [`${piSettingsPath}: not found (pi defaults apply; use pi's /settings to create it)`];
  files.pi.push({ path: piSettingsPath, label: 'agent', exists: piSettingsExists });

  const envIssues = checkEnvKnobs(env);
  files.env.push({ path: '(process environment)', label: 'env', exists: true });

  reports.push(
    { plane: 'efficiency', ok: efficiencyIssues.length === 0, issues: efficiencyIssues },
    { plane: 'pi', ok: true, issues: piIssues },
    { plane: 'env', ok: envIssues.length === 0, issues: envIssues },
  );
  const entries = [
    ...resolveConfigKnobs({ env, workspace: workspaceLayer.value, user: userLayer.value, workspaceTrusted, piSettings }),
    ...resolveEnvKnobs(env),
  ];
  return { entries, reports, files, workspaceTrusted };
}


export type GuideView = 'index' | 'check' | ConfigPlaneId | 'all';

/** Renders one `/pier-config` view: the plane index, one/all plane listings, or the check report. */
export function renderGuide(snapshot: ConfigGuideSnapshot, view: GuideView): string[] {
  if (view === 'index') {
    const plane = (id: ConfigPlaneId): readonly ResolvedKnob[] => snapshot.entries.filter((e) => e.knob.plane === id);
    return renderIndex({
      efficiency: plane('efficiency'),
      pi: plane('pi'),
      env: plane('env'),
    });
  }
  if (view === 'check') {
    const anyFail = snapshot.reports.some((r) => !r.ok);
    return [
      ...renderCheck(snapshot.reports),
      anyFail ? '  → fix the FAIL planes above (values are still shown by `show`)' : '  → all planes look consistent',
    ];
  }

  const out: string[] = [];
  for (const meta of CONFIG_PLANES) {
    if (view !== 'all' && meta.id !== view) continue;
    out.push(`${meta.id} — ${meta.title}`);
    for (const file of snapshot.files[meta.id]) {
      const status = file.exists ? (file.ignored ? 'present (IGNORED: untrusted project)' : 'present') : 'absent';
      out.push(`  file [${file.label}] ${file.path} — ${status}`);
    }
    out.push(`  hint: ${meta.editHint}`);
    const entries = snapshot.entries.filter((e) => e.knob.plane === meta.id);
    if (entries.length > 0) {
      out.push(...renderPlane(entries));
    } else {
      const report = snapshot.reports.find((r) => r.plane === meta.id);
      out.push(`  (per-file plane: ${!report ? 'no data' : report.ok ? 'no issues' : `${report.issues.length} issue(s) — see /pier-config check`})`);
    }
    out.push('');
  }
  return out;
}

export function guideReportMarkdown(
  snapshot: ConfigGuideSnapshot,
  meta: { generatedAt: string; cwd: string; piVersion?: string },
): string {
  const body = renderReport(snapshot.entries, {
    generatedAt: meta.generatedAt,
    cwd: meta.cwd,
    workspaceTrusted: snapshot.workspaceTrusted,
    piVersion: meta.piVersion,
  });
  const filesSection = ['', '## Files observed', ''];
  for (const plane of CONFIG_PLANES) {
    for (const file of snapshot.files[plane.id]) {
      const status = file.exists ? (file.ignored ? 'present, ignored (untrusted project)' : 'present') : 'absent';
      filesSection.push(`- [${plane.id}] ${file.label}: \`${file.path}\` — ${status}`);
    }
  }
  const checkSection = ['', '## Checks', '', ...renderGuide(snapshot, 'check').map((l) => `- ${l.trim()}`)];
  return `${body}\n${filesSection.join('\n')}\n${checkSection.join('\n')}\n`;
}

export interface ConfigCommandDeps {
  pi: ExtensionAPI;
  /** Injectable for tests; defaults to collectConfigSnapshot. */
  collect?: (deps: ConfigGuideDeps) => ConfigGuideSnapshot;
  /** Overridable so tests can pin the report destination. */
  reportDir?: (cwd: string) => string;
  /** `health`: the session's effective efficiency config and its jev runtime (absent → health is unavailable). */
  routingHealth?: { getConfig: () => EfficiencyConfig; jev: Pick<JevRuntime, 'available' | 'ask'> };
}

/** pi's registry as the health probe: lookup by `provider/model` id, and one tiny completion under a 30s budget. */
function piPoolProbe(registry: ExtensionContext['modelRegistry']): Pick<RoutingHealthDeps, 'lookup' | 'ping'> {
  const find = (id: string) => registry.find(id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1));
  return {
    lookup: (id) => {
      const model = find(id);
      return model ? { reasoning: model.reasoning, thinkingLevelMap: model.thinkingLevelMap, hasAuth: registry.hasConfiguredAuth(model) } : null;
    },
    ping: async (id) => {
      const startedAt = Date.now();
      const model = find(id);
      if (!model) return { ok: false, error: 'not registered', latencyMs: 0 };
      try {
        const reply = await registry.complete(
          model,
          { systemPrompt: 'Health check. Reply with OK.', messages: [{ role: 'user', content: [{ type: 'text', text: 'OK?' }], timestamp: Date.now() }] },
          { maxTokens: 16, cacheRetention: 'none', signal: AbortSignal.timeout(30_000) },
        );
        const latencyMs = Date.now() - startedAt;
        return reply.stopReason === 'error' || reply.stopReason === 'aborted'
          ? { ok: false, error: reply.errorMessage ?? reply.stopReason, latencyMs }
          : { ok: true, latencyMs };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - startedAt };
      }
    },
  };
}

const PLANE_IDS: readonly ConfigPlaneId[] = CONFIG_PLANES.map((p) => p.id);
const SUBCOMMANDS = ['show', 'check', 'doc', 'doctor', 'health'] as const;

function parseArgs(args: unknown): { sub: (typeof SUBCOMMANDS)[number] | 'index'; rest: string } {
  const raw = typeof args === 'string'
    ? args.split(/\s+/).filter(Boolean)
    : Array.isArray(args) ? args.map(String) : [];
  const [first, ...rest] = raw;
  const sub = (SUBCOMMANDS as readonly string[]).includes(first ?? '')
    ? (first as (typeof SUBCOMMANDS)[number])
    : 'index';
  // `show` accepts an optional plane; an unknown first token is treated as the plane selector for `show`.
  const restJoined = sub === 'index' && first && first !== 'index' ? [first, ...rest].join(' ') : rest.join(' ');
  return { sub, rest: restJoined };
}

/** Registers `/pier-config`. Safe to call once per extension load (pi replaces commands by name). */
export function installConfigCommand(deps: ConfigCommandDeps): void {
  const { pi } = deps;
  const collect = deps.collect ?? collectConfigSnapshot;
  const reportDir = deps.reportDir ?? ((cwd: string) => join(cwd, '.pi-herdr'));

  pi.registerCommand('pier-config', {
    description:
      'Show pier configuration (3 planes) with effective values and sources; `check` validates them; `health` probes the subagent model pool and jev live; `doctor` lists option values and swallowed errors; no argument hands a guided change to the agent',
    getArgumentCompletions: (prefix: string) => {
      const tokens = (prefix ?? '').split(/\s+/);
      const head = tokens[0] ?? '';
      if (tokens.length <= 1) {
        return ['show', 'check', 'doc', 'doctor', 'health', 'all', ...PLANE_IDS]
          .filter((c) => c.startsWith(head))
          .map((c) => ({
            value: c,
            label: c,
            description: c === 'doc' ? 'write a config report file' : c === 'health' ? 'probe pool models + jev (sends tiny requests)' : undefined,
          }));
      }
      if (head === 'show') {
        const last = tokens[tokens.length - 1] ?? '';
        return ['all', ...PLANE_IDS].filter((c) => c.startsWith(last)).map((c) => ({ value: c, label: c }));
      }
      return null;
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const ui = (ctx as { ui?: { notify?: (text: string, level?: string) => void } }).ui;
      const emit = (text: string, level: 'info' | 'warning' | 'error' = 'info'): void => {
        if (ui?.notify) ui.notify(text, level);
        else console.log(text); // print/json and test modes have no UI surface
      };

      const cwd = (ctx as { cwd?: string }).cwd ?? process.cwd();
      const isProjectTrusted =
        typeof (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted === 'function'
          ? (ctx as { isProjectTrusted: () => boolean }).isProjectTrusted()
          : false;

      let snapshot: ConfigGuideSnapshot;
      try {
        const modelExists = registryModelProbe(ctx);
        snapshot = collect({ cwd, isProjectTrusted, ...(modelExists ? { modelExists } : {}) });
      } catch (err) {
        emit(`pier-config: failed to read configuration (${err instanceof Error ? err.message : String(err)})`, 'error');
        return;
      }

      const { sub, rest } = parseArgs(args);

      if (sub === 'check') {
        emit([`pier config check (workspace trusted: ${snapshot.workspaceTrusted})`, ...renderGuide(snapshot, 'check')].join('\n'));
        return;
      }

      if (sub === 'health') {
        if (!deps.routingHealth) {
          emit('pier-config health: unavailable in this process (no routing runtime)', 'warning');
          return;
        }
        const config = deps.routingHealth.getConfig();
        emit(`pier routing health: probing ${config.routing.spawnModels.length} pool model(s) and jev…`);
        const report = await runRoutingHealth({
          routing: config.routing,
          jevConfig: config.jev,
          jev: deps.routingHealth.jev,
          ...piPoolProbe(ctx.modelRegistry),
        });
        emit(report.lines.join('\n'), report.ok ? 'info' : 'warning');
        return;
      }

      if (sub === 'doc') {
        const target = rest ? (isAbsolute(rest) ? rest : resolve(cwd, rest)) : join(reportDir(cwd), 'config-report.md');
        try {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(
            target,
            guideReportMarkdown(snapshot, { generatedAt: new Date().toISOString(), cwd, piVersion }),
            'utf8',
          );
          emit(
            `pier config report written: ${target}`
              + (rest ? '' : '  (add `.pi-herdr/config-report.md` to .gitignore if you do not want it tracked)'),
          );
        } catch (err) {
          emit(`pier-config: could not write report (${err instanceof Error ? err.message : String(err)})`, 'error');
        }
        return;
      }

      if (sub === 'doctor') {
        // B9/B10: one place for every pier option (canonical name, effective value, source) and the
        // errors deliberately swallowed this session — otherwise a failing best-effort path stays invisible.
        emit([
          'pier doctor',
          '',
          `wire: herdr-core ${CORE_VERSION_PINNED} (pinned by test/fixtures/hc-contract.json)`,
          '',
          'options (canonical PIER_*, legacy PI_HERDR_* alias accepted):',
          ...formatOptionRows(),
          '',
          formatSwallowedErrors(),
        ].join('\n'));
        return;
      }

      if (sub === 'show') {
        const plane = rest.trim();
        const selector = plane === '' || plane === 'all' ? 'all' : PLANE_IDS.find((id) => id === plane);
        if (!selector) {
          emit(`pier-config: unknown plane "${plane}" — expected one of ${PLANE_IDS.join(', ')} or all`, 'warning');
          return;
        }
        emit(renderGuide(snapshot, selector).join('\n'));
        return;
      }

      emit([...renderGuide(snapshot, 'index'), '', 'asking the agent to guide the change...'].join('\n'));
      try {
        // Call on the receiver: the ExtensionAPI method must not be detached from `pi`.
        (pi as { sendMessage?: (msg: unknown, opts: unknown) => void }).sendMessage?.(
          { customType: 'pi-herdr.config-guide', content: CONFIG_GUIDANCE_PROMPT, display: false },
          { triggerTurn: true },
        );
      } catch (err) {
        emit(`pier-config: could not start the guided flow (${err instanceof Error ? err.message : String(err)})`, 'warning');
      }
    },
  });
}
