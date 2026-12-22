// How the model lists show an offering: its name, its group, its intelligence score, its context window. The same file
// serves the web chat (apps/web-chat/src) and Desktop (apps/desktop/src/renderer/pilot); a test keeps the two equal.
// DOM-free. An offering here is any object with { model, tier }.

/**
 * Artificial Analysis Intelligence Index, highest reasoning setting, rounded. One version for every model, since scores
 * of different versions do not compare: v5.0.2 is the newest one that covers most of the catalog (v5.1 has no score for
 * glm-5.3, gpt-oss-120b and gemma-4-31b). Checked 2026-12-22 on llmleaderboard.com/benchmarks/artificial-analysis-intelligence-index
 * and llmlearner.com/rankings/aa-intelligence-index-v5-0-2. A model without a score there has none here: never a guess.
 */
export const INDEX_NAME = 'Artificial Analysis Intelligence Index v5.0.2';
const SCORES = Object.freeze({
  'kimi-k3.1-pro': 47,
  'deepseek-v4.1-flash-1214': 41,
  'deepseek-v4.1-flash-1017': 32.4,
  'glm-5.3': 31.6,
  'inkling-2-small': 31,
  'qwen4-35b': 25,
  'gemma-4-31b': 4.4,
  'gpt-oss-120b': 3.8,
});
const raw = (o) => (Object.hasOwn(SCORES, o?.model ?? '') ? SCORES[o.model] : null);

/** The score as shown, or null. */
export const scoreOf = (o) => { const n = raw(o); return n === null ? null : Math.round(n); };

/** What the number means (its tooltip, and what a screen reader says). */
export function scoreText(o) {
  const n = scoreOf(o);
  if (n === null) return '';
  return `Intelligence ${n}: ${INDEX_NAME}. Higher is better.${o.tier === 'unrestricted' ? ' Measured on the original model, not on this version.' : ''}`;
}

/** The brain beside the score: paths of a 24 x 24 outline icon. */
export const BRAIN_PATHS = Object.freeze([
  'M11.2 5.4A2.7 2.7 0 0 0 6.1 6 3 3 0 0 0 3.4 10.7 3 3 0 0 0 4 16.2 3.1 3.1 0 0 0 8.3 19.3 1.9 1.9 0 0 0 11.2 17.6z',
  'M12.8 5.4A2.7 2.7 0 0 1 17.9 6 3 3 0 0 1 20.6 10.7 3 3 0 0 1 20 16.2 3.1 3.1 0 0 1 15.7 19.3 1.9 1.9 0 0 1 12.8 17.6z',
  'M6.1 6c0 1.2.6 2 1.6 2.4M4 16.2c1.4.2 2.6-.4 3.2-1.6M17.9 6c0 1.2-.6 2-1.6 2.4M20 16.2c-1.4.2-2.6-.4-3.2-1.6',
]);

const TIERS = Object.freeze({ fast: 'Fast', unrestricted: 'Unrestricted' });

/** The model's name. The standard tier is not named. */
export const modelName = (o) => `${o?.model || o?.id || ''}${o?.tier && o.tier !== 'standard' ? ` · ${TIERS[o.tier] ?? o.tier}` : ''}`;

export const GROUPS = Object.freeze([
  Object.freeze({ key: 'standard', title: 'Standard', note: 'The models as their makers released them.' }),
  Object.freeze({ key: 'unrestricted', title: 'Unrestricted', note: 'The same kind of models with built-in refusals removed, for research and expert work where a standard model declines to answer.' }),
]);

/** [{ key, title, note, items }]: the groups that have models, each with the highest score first, models without a score last. */
export function groupModels(list) {
  const of = (o) => (o?.tier === 'unrestricted' ? 'unrestricted' : 'standard');
  return GROUPS.map((g) => ({ ...g, items: (list || []).filter((o) => of(o) === g.key).sort((a, b) => (raw(b) ?? -1) - (raw(a) ?? -1)) })).filter((g) => g.items.length);
}

/** 1048576 → "1M", 262144 → "262K"; null when the catalog does not say. */
export function contextText(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  if (n >= 1_000_000) return `${Math.floor(n / 100_000) / 10}M`;
  return n >= 1000 ? `${Math.floor(n / 1000)}K` : String(n);
}
