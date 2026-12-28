/** D159 spawn model routing core: pool validation, effort snapping, explicit-parameter planning,
 *  jev answer evaluation (domain filter, escalation) and the fail-open resolution paths. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_EFFICIENCY_CONFIG, validateEfficiencyConfig } from '../src/efficiency-config-core.ts';
import type { JevAnswer } from '../src/jev-core.ts';
import {
  clampEffort, evaluateSpawnRoute, parseSpawnModels, planSpawnRoute, resolveSpawnRoute,
  type RoutingConfig, type SpawnModel, type SpawnRouteDeps,
} from '../src/spawn-routing-core.ts';

const OPUS: SpawnModel = { id: 'magpie/remote-magpie/claude/claude-opus-5-5', tier: 'heavy', description: 'hard' };
const SONNET: SpawnModel = { id: 'magpie/cloudflareaigateway/claude-sonnet-5-5', tier: 'balanced', description: 'mid' };
const HAIKU: SpawnModel = { id: 'magpie/cloudflareaigateway/claude-haiku-5-5', tier: 'cheap', description: 'lookups', efforts: ['off', 'low', 'medium'] };
const FLASH: SpawnModel = { id: 'magpie/mistral/deepseek-v4-1-flash-1017', tier: 'cheap', description: 'mechanical', efforts: ['max'] };
const POOL = [OPUS, SONNET, FLASH, HAIKU];
const CFG: RoutingConfig = { ...DEFAULT_EFFICIENCY_CONFIG.routing, enabled: true, spawnModels: POOL };
const TASK = { description: 'fix', prompt: 'Fix the NPE in OrderService and add a test.' };

const answers = (model: string, confidence: number, difficulty: number, diffConfidence = 0.9): Record<string, JevAnswer> => ({
  model: { type: 'choice', choice: model, probabilities: {}, confidence },
  difficulty: { type: 'score', score: difficulty, confidence: diffConfidence },
});

test('parseSpawnModels: rejects malformed pools with the offending path', () => {
  assert.match(parseSpawnModels([OPUS]).issue!, /2-8 models/);
  assert.match(parseSpawnModels([OPUS, { ...SONNET, id: 'sonnet' }]).issue!, /\[1\]\.id must be "provider\/model"/);
  assert.match(parseSpawnModels([OPUS, OPUS]).issue!, /duplicates/);
  assert.match(parseSpawnModels([OPUS, { ...SONNET, tier: 'fast' }]).issue!, /\[1\]\.tier/);
  assert.match(parseSpawnModels([OPUS, { ...FLASH, efforts: ['ultra'] }]).issue!, /\[1\]\.efforts/);
  assert.match(parseSpawnModels([OPUS, { ...SONNET, model: 'x' }]).issue!, /unknown key: "model"/);
  assert.deepEqual(parseSpawnModels([OPUS, { ...HAIKU, efforts: ['medium', 'off', 'medium'] }]).value?.[1]?.efforts, ['off', 'medium'], 'deduped, ascending');
});

test('validateEfficiencyConfig: an invalid pool disables routing instead of half-applying it', () => {
  const bad = validateEfficiencyConfig({ routing: { enabled: true, spawnModels: [OPUS] } });
  assert.equal(bad.config.routing.enabled, false);
  assert.match(bad.issues.join(';'), /routing\.spawnModels must list 2-8/);
  const good = validateEfficiencyConfig({ routing: { enabled: true, spawnModels: [OPUS, FLASH] } });
  assert.equal(good.ok, true);
  assert.deepEqual(good.config.routing.spawnModels.map((m) => m.id), [OPUS.id, FLASH.id]);
});

test('clampEffort: the allowlist wins; nearest level, ties go up', () => {
  assert.equal(clampEffort(FLASH, 'low'), 'max', 'a max-only model always runs max');
  assert.equal(clampEffort(HAIKU, 'high'), 'medium');
  assert.equal(clampEffort({ efforts: ['low', 'high'] }, 'medium'), 'high', 'equidistant → the higher level');
  assert.equal(clampEffort(SONNET, 'xhigh'), 'xhigh', 'no allowlist → unchanged');
});

test('planSpawnRoute: explicit parameters are validated against the pool', () => {
  const off = planSpawnRoute({ effort: 'high' }, DEFAULT_EFFICIENCY_CONFIG.routing);
  assert.deepEqual(off, { ok: true, plan: { kind: 'off', effort: 'high' } }, 'effort alone works without a pool');
  assert.match((planSpawnRoute({ model: 'x/y' }, DEFAULT_EFFICIENCY_CONFIG.routing) as { error: string }).error, /needs a model pool/);
  assert.match((planSpawnRoute({ effort: 'ultra' }, CFG) as { error: string }).error, /must be one of/);
  assert.match((planSpawnRoute({ model: 'claude-opus-4' }, CFG) as { error: string }).error, /not in the model pool/);
  assert.match((planSpawnRoute({ model: 'cloudflareaigateway/claude-sonnet-5-5', effort: 'high' }, CFG) as { ok: boolean; plan: { kind: string } }).plan.kind, /explicit/, 'any /-boundary suffix matches');
  const ambiguous = planSpawnRoute({ model: 'x' }, { ...CFG, spawnModels: [{ ...OPUS, id: 'a/x' }, { ...SONNET, id: 'b/x' }] });
  assert.match((ambiguous as { error: string }).error, /ambiguous/);
  assert.match((planSpawnRoute({ model: 'deepseek-v4-1-flash-1017', effort: 'high' }, CFG) as { error: string }).error, /allowed: max/);
  assert.deepEqual(planSpawnRoute({ model: 'claude-opus-5-5' }, CFG), { ok: true, plan: { kind: 'ask', model: OPUS, effort: null } });
});

test('evaluateSpawnRoute: domain filter, escalation and effort bands', () => {
  const plan = { kind: 'ask' as const, model: null, effort: null };
  const decide = (a: Record<string, JevAnswer>, p: Parameters<typeof evaluateSpawnRoute>[0] = plan, pool = POOL) => {
    const e = evaluateSpawnRoute(p, pool, a, CFG, 0.6);
    assert.ok(e.ok, `expected a decision, got: ${e.ok ? '' : e.reason}`);
    return e.decision;
  };
  assert.deepEqual(evaluateSpawnRoute(plan, POOL, answers('openai/gpt-6', 0.9, 2), CFG, 0.6), { ok: false, reason: 'model pick openai/gpt-6 is not in the pool' });
  assert.deepEqual(evaluateSpawnRoute(plan, POOL, answers(SONNET.id, 0.9, 2, 0.4), CFG, 0.6), { ok: false, reason: 'difficulty confidence 0.40 < min 0.60' });
  assert.deepEqual(evaluateSpawnRoute(plan, POOL, { model: answers(SONNET.id, 0.9, 2).model! }, CFG, 0.6), { ok: false, reason: 'difficulty answer missing' });
  assert.deepEqual(evaluateSpawnRoute(plan, POOL, { difficulty: answers('', 0, 2).difficulty! }, CFG, 0.6), { ok: false, reason: 'model pick is not a choice' });

  const confident = decide(answers(SONNET.id, 0.9, 3.5));
  assert.equal(confident.model, SONNET);
  assert.equal(confident.effort, 'high');

  const hard = decide(answers(SONNET.id, 0.4, 3.0));
  assert.equal(hard.model, OPUS, 'unconfident pick on a hard task escalates one tier');
  assert.equal(hard.escalatedFrom, SONNET.id);

  const easy = decide(answers(SONNET.id, 0.4, 1.5));
  assert.equal(easy.model, SONNET, 'unconfident but easy stays');
  assert.equal(easy.effort, 'medium');

  const top = decide(answers(OPUS.id, 0.3, 3.9));
  assert.equal(top.escalatedFrom, null, 'nothing above heavy');

  const pinned = decide({ difficulty: answers('', 0, 0.2).difficulty! }, { kind: 'ask', model: FLASH, effort: null }, []);
  assert.equal(pinned.model, FLASH, 'a pinned model needs only the difficulty answer');
  assert.equal(pinned.effort, 'max');
});

function deps(over: Partial<SpawnRouteDeps> = {}): SpawnRouteDeps {
  return {
    config: CFG,
    minConfidence: 0.6,
    modelExists: () => true,
    ask: async (_request, _timeout, enrich) => {
      const a = answers(SONNET.id, 0.9, 2.0);
      enrich(a);
      return { ok: true, answers: a };
    },
    ...over,
  };
}

test('resolveSpawnRoute: every failure keeps the master model; routing off is the legacy launch', async () => {
  const ask = { kind: 'ask' as const, model: null, effort: null };
  assert.deepEqual(await resolveSpawnRoute({ kind: 'off', effort: null }, TASK, 'p/m', deps()), { model: 'p/m', thinking: null, source: 'off', note: null });

  const routed = await resolveSpawnRoute(ask, TASK, 'p/m', deps());
  assert.deepEqual([routed.model, routed.thinking, routed.source], [SONNET.id, 'medium', 'jev']);

  const noJev = await resolveSpawnRoute(ask, TASK, 'p/m', deps({ ask: null }));
  assert.deepEqual([noJev.model, noJev.thinking, noJev.source], ['p/m', null, 'fallback']);
  assert.match(noJev.note!, /jev unavailable/);

  const failed = await resolveSpawnRoute(ask, TASK, 'p/m', deps({ ask: async () => ({ ok: false, reason: 'timeout' }) }));
  assert.match(failed.note!, /fell back \(jev timeout\)/);

  let asked = false;
  const secret = await resolveSpawnRoute(ask, { ...TASK, prompt: 'use api_key=sk-abcdefghijklmnopqrstuvwxyz123456' }, 'p/m', deps({ ask: async () => { asked = true; return { ok: false, reason: 'x' }; } }));
  assert.equal(asked, false, 'credential-shaped task text never leaves the host');
  assert.equal(secret.source, 'fallback');

  const unknown = await resolveSpawnRoute(ask, TASK, 'p/m', deps({ modelExists: () => false }));
  assert.match(unknown.note!, /no pool model is known to pi/);

  const shrunken = await resolveSpawnRoute(ask, TASK, 'p/m', deps({ modelExists: (id) => id === SONNET.id }));
  assert.equal(shrunken.source, 'jev');
  assert.match(shrunken.note!, /pool ids pi does not know: /, 'a pick from a shrunken pool says what is missing');
  assert.doesNotMatch(routed.note!, /does not know/);

  const pinnedFallback = await resolveSpawnRoute({ kind: 'ask', model: FLASH, effort: null }, TASK, 'p/m', deps({ ask: null }));
  assert.deepEqual([pinnedFallback.model, pinnedFallback.thinking], [FLASH.id, 'max'], 'a pinned model keeps its pool effort on fallback');
});

test('resolveSpawnRoute: a launch on the master model without a level inherits the master thinking level', async () => {
  const ask = { kind: 'ask' as const, model: null, effort: null };
  const master = (over: Partial<SpawnRouteDeps> = {}) => deps({ masterThinking: 'medium', ...over });

  const fellBack = await resolveSpawnRoute(ask, TASK, 'p/m', master({ ask: null }));
  assert.deepEqual([fellBack.model, fellBack.thinking, fellBack.source], ['p/m', 'medium', 'fallback']);
  assert.match(fellBack.note!, /thinking medium \(master\) · routing fell back \(jev unavailable\)/);

  assert.deepEqual(
    await resolveSpawnRoute({ kind: 'off', effort: null }, TASK, 'p/m', master()),
    { model: 'p/m', thinking: 'medium', source: 'off', note: 'thinking medium (master)' },
    'routing off without an effort inherits too',
  );

  const explicitOff = await resolveSpawnRoute({ kind: 'off', effort: 'low' }, TASK, 'p/m', master());
  assert.deepEqual([explicitOff.thinking, explicitOff.note], ['low', 'thinking low (explicit)'], 'an explicit effort wins');
  const explicitAsk = await resolveSpawnRoute({ kind: 'ask', model: null, effort: 'high' }, TASK, 'p/m', master({ ask: null }));
  assert.equal(explicitAsk.thinking, 'high');
  assert.doesNotMatch(explicitAsk.note!, /\(master\) · routing/, 'an explicit level is not labelled as inherited');

  const pinned = await resolveSpawnRoute({ kind: 'ask', model: HAIKU, effort: null }, TASK, 'p/m', master({ ask: null }));
  assert.deepEqual([pinned.model, pinned.thinking], [HAIKU.id, 'medium'], 'a pool model keeps its own clamped effort');
  const pinnedFlash = await resolveSpawnRoute({ kind: 'ask', model: FLASH, effort: null }, TASK, 'p/m', master({ ask: null }));
  assert.equal(pinnedFlash.thinking, 'max', 'not the master level');

  const routed = await resolveSpawnRoute(ask, TASK, 'p/m', deps({ masterThinking: 'xhigh' }));
  assert.deepEqual([routed.model, routed.thinking], [SONNET.id, 'medium'], 'a jev route uses its difficulty effort');
});

test('resolveSpawnRoute: an unusable jev answer names its reason in the enrich record and the note', async () => {
  const ask = { kind: 'ask' as const, model: null, effort: null };
  const cases: Array<[string, Record<string, JevAnswer>, RegExp]> = [
    ['low-confidence difficulty', answers(SONNET.id, 0.9, 2, 0.4), /^difficulty confidence 0\.40 < min 0\.60$/],
    ['missing difficulty', { model: answers(SONNET.id, 0.9, 2).model! }, /^difficulty answer missing$/],
    ['non-choice pick', { model: { type: 'score', score: 1, confidence: 0.9 }, difficulty: answers('', 0, 2).difficulty! }, /^model pick is not a choice$/],
    ['out-of-pool pick', answers('openai/gpt-6', 0.9, 2), /^model pick openai\/gpt-6 is not in the pool$/],
  ];
  for (const [name, a, reason] of cases) {
    let record: Record<string, unknown> | null = null;
    const route = await resolveSpawnRoute(ask, TASK, 'p/m', deps({
      masterThinking: 'medium',
      ask: async (_request, _timeout, enrich) => {
        record = enrich(a);
        return { ok: true, answers: a };
      },
    }));
    const r = record as Record<string, unknown> | null;
    assert.equal(r?.route, null, name);
    assert.match(String(r?.unusableReason), reason, `${name}: enrich record`);
    assert.equal(route.source, 'fallback', name);
    assert.equal(route.thinking, 'medium', `${name}: the fallback inherits the master level`);
    const noted = /routing fell back \(jev answer unusable: (.+)\)$/.exec(route.note!);
    assert.match(noted?.[1] ?? '', reason, `${name}: note`);
  }
});
