// How the model lists show an offering: its name, its group, its intelligence score, its context window. The same file
// serves the web chat (apps/web-chat/src) and Desktop (apps/desktop/src/renderer/pilot); a test keeps the two equal.
// DOM-free. An offering here is any object with { model, tier }.

/**
 * Artificial Analysis Intelligence Index, highest reasoning setting, rounded. One version for every model, since scores
 * of different versions do not compare: v5.0.2 is the newest one that covers most of the catalog (v5.1 has no score for
 * glm-5.3, gpt-oss-120b and gemma-4-31b). Checked 2026-12-27 on llmleaderboard.com/benchmarks/artificial-analysis-intelligence-index
 * and llmlearner.com/rankings/aa-intelligence-index-v5-0-2. A model without a score there has none here: never a guess, and
 * it stands in NO_SCORE with the reason. A test holds every model of the catalog to one of the two.
 */
export const INDEX_NAME = 'Artificial Analysis Intelligence Index v5.0.2';
const SCORES = Object.freeze({
  'kimi-k3.1-pro': 47,
  'glm-5.4': 41.7,
  'deepseek-v4.1-flash-1214': 41,
  'glm-5.3': 31.6,
  'inkling-2-small': 31,
  'qwen4-35b': 25,
  'gemma-4-31b': 4.4,
  'gpt-oss-120b': 3.8,
});
/** Models of the catalog that the index does not have, and when that was looked up. */
export const NO_SCORE = Object.freeze({
  // Studio media models have no entry on the Artificial Analysis Intelligence Index.
  // Studio has leaderboards of its own for the models that it orders (studio/benchmarks.js).
  ...Object.fromEntries(['seedance-2.6', 'seedance-2.6-flash', 'seedance-2.5', 'seedance-2.5-flash', 'seedance-2-0', 'seedance-2-0-fast', 'seedance-2-0-mini',
    'wan-3.0', 'wan-3.0-prime', 'happywan', 'happywan-prime', 'seedream-5.5', 'seedream-5.0-pro', 'z-image-exp0622', 'flux-2-klein']
    .flatMap((id) => [id, `${id}-unrestricted`]).map((id) => [id, 'media model outside the index, 2026-12-30'])),
  'gemma-4-26b': 'not in the index, 2026-12-27',
  'qwen2.5-7b': 'not in the index, 2026-12-27',
});
/** A fast version is the same model: some catalogs say so with the tier, some in the model's name. */
const plain = (o) => String(o?.model ?? '').replace(/-fast$/, '');
export const isFast = (o) => o?.tier === 'fast' || /-fast$/.test(o?.model ?? '');
const raw = (o) => (Object.hasOwn(SCORES, plain(o)) ? SCORES[plain(o)] : null);

/** The score as shown, or null. */
export const scoreOf = (o) => { const n = raw(o); return n === null ? null : Math.round(n); };

/** What the number means (its tooltip, and what a screen reader says). */
export function scoreText(o) {
  const n = scoreOf(o);
  if (n === null) return '';
  return `Intelligence ${n}: ${INDEX_NAME}. Higher is better.${o.tier === 'unrestricted' ? ' Measured on the original model, not on this version.' : ''}`;
}

/**
 * The brain beside the score: paths of a 24 x 24 outline icon, stroke 2. "brain" of Lucide 1.95.0,
 * Copyright (c) 2026 Lucide Icons and Contributors, ISC License: permission to use, copy, modify, and/or distribute this
 * software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this
 * permission notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES.
 */
export const BRAIN_PATHS = Object.freeze([
  'M12 18V5',
  'M15 13a4.17 4.17 0 0 1-3-4 4.17 4.17 0 0 1-3 4',
  'M17.707 6.294A3 3 0 1 0 12 5a3 3 0 1 0-5.707 1.294',
  'M17.996 5.125a4 4 0 0 1 2.526 5.77',
  'M18 18a4 4 0 0 0 2-7.465',
  'M19.967 17.482a4 4 0 1 1-7.967.517 4 4 0 1 1-7.967-.517',
  'M6 18a4 4 0 0 1-2-7.465',
  'M6.004 5.125a4 4 0 0 0-2.526 5.77',
]);

/** The model's name: "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1214-fast", "deepseek-v4.1-flash-1214-unrestricted". The standard tier is not named. */
export const modelName = (o) => `${o?.model || o?.id || ''}${o?.tier && o.tier !== 'standard' ? `-${o.tier}` : ''}`;

export const GROUPS = Object.freeze([
  Object.freeze({ key: 'unrestricted', title: 'Unrestricted', note: 'Models with built-in refusals removed, for research and expert work where a standard model declines to answer.' }),
  Object.freeze({ key: 'standard', title: 'Standard', note: 'The models as their makers released them. A fast one is the same model on a faster route, at a higher price.' }),
]);

/**
 * Models whose provider reads the text itself (grade `open`, R-O1): outside providers without a Trusted Execution
 * Environment. main's cleaned catalog says `minGrade`, the gateway's own `min_grade`.
 */
export const isOpen = (o) => o?.minGrade === 'open' || o?.min_grade === 'open';

// The words for them, approved on 2026-12-26 (change none alone): in the list, on hover, before the first use, and once chosen.
/** The list's two parts: the heading, the word at its right, the sentence under it, and the hint of its models. */
export const SECTIONS = Object.freeze({
  private: Object.freeze({
    title: 'Private',
    tag: 'Trusted Execution Environment',
    note: 'Nobody can read your messages: not IDYL, and not the company that runs the model.',
    tip: 'Private. This model runs in a Trusted Execution Environment that is checked before anything is sent. Neither IDYL nor the company that runs the model can read your messages.',
  }),
  open: Object.freeze({
    title: 'Not private',
    tag: 'Lower price',
    note: 'You pay less, but these models run at an outside provider. IDYL can’t read your messages, the provider could.',
    tip: 'Cheaper. IDYL can’t read your messages, but this model runs at an outside provider, and we can’t guarantee that they can’t. Want full privacy? Choose a model under Private.',
  }),
});
/**
 * Before the first use, once per account (R-O4). The version goes to the gateway with the yes and says which words it was given to: a
 * change of the words gets a new one, here and in the gateway's config (`open_provider.consent_version`). No other version is ever sent.
 */
export const OPEN_WARNING_VERSION = '2026-12-26';
export const OPEN_WARNING = Object.freeze({
  title: 'Cheaper, but not private',
  body: Object.freeze([
    'IDYL can’t read your messages, same as always. But this model runs at an outside provider without a Trusted Execution Environment, so we can’t guarantee that they can’t.',
    'They get the whole conversation and any files the agent opens, but not your name or account.',
    'In return you pay less. If this doesn’t suit you, choose a model under Private. We ask only once.',
  ]),
  ok: 'Use this model',
  cancel: 'Choose a private model',
});
/** Beside the chosen model, and under the message box. */
export const OPEN_TAG = 'Not private';
export const OPEN_LINE = 'Lower price · not private: runs at an outside provider';

/** On such an answer, where another one says "Verified" (R-O7), and what a click or the mouse says about it. */
export const OPEN_LABEL = Object.freeze({
  text: 'No provider proof',
  tip: 'This model runs at an outside provider that gives no proof about its machine, so there is nothing to check. IDYL’s own gateway was checked as always.',
});
/** After Stop, where the catalog says `charged_after_stop` (R-O9): a piece of the answer had arrived, or none had and the app cannot know. */
export const OPEN_STOPPED = Object.freeze({
  begun: 'Stopped. The whole answer is charged, also the part you did not see.',
  unsure: 'Stopped. If the model had already begun, the whole answer is charged.',
});
/** The gateway refused such a model because the yes is missing (R-O4). */
export const OPEN_ASK_FIRST = 'This model is not private, so IDYL asks you first. Nothing was sent.';
/** In Settings, only while there is a yes: when it was given, and how to take it back (R-O4). */
export const OPEN_YES = Object.freeze({
  title: 'Models that are not private',
  given: (day) => `You agreed on ${day}. IDYL can’t read what you send to them, but the provider that runs them could.`,
  takeBack: 'Stop using them',
});

/**
 * [{ key, section, title, note, items }]: the groups that have models, those of the private part first (R-O2: the others
 * stand last, under a heading of their own that says enough: no note). In a group the highest score comes first, models
 * without a score last; a fast one right after its model's standard one.
 */
export function groupModels(list) {
  const all = list || [];
  return [
    ...groupsOf(all.filter((o) => !isOpen(o))).map((g) => ({ ...g, section: 'private' })),
    ...groupsOf(all.filter(isOpen)).map((g) => ({ ...g, key: `open-${g.key}`, section: 'open', note: '' })),
  ];
}
function groupsOf(all) {
  const of = (o) => (o?.tier === 'unrestricted' ? 'unrestricted' : 'standard');
  const first = (o) => all.findIndex((x) => plain(x) === plain(o) && of(x) === of(o)); // models with the same score, or none, stay together
  const order = (a, b) => (raw(b) ?? -1) - (raw(a) ?? -1) || first(a) - first(b) || isFast(a) - isFast(b);
  return GROUPS.map((g) => ({ ...g, items: all.filter((o) => of(o) === g.key).sort(order) })).filter((g) => g.items.length);
}

/** 1048576 → "1M", 262144 → "262K"; null when the catalog does not say. */
export function contextText(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  if (n >= 1_000_000) return `${Math.floor(n / 100_000) / 10}M`;
  return n >= 1000 ? `${Math.floor(n / 1000)}K` : String(n);
}
