// R-PH1–4. Old clients read this as an ordinary measurement of an unknown kind.
export const PHALA_RULE_KIND = 'phala-stable-rule';
export const PHALA_COMPOSE = 'phala-gateway-compose';
export const PHALA_STABLE_SINCE = 39; // 38 reserved for Studio
const hex = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export function stableVersion(tag) {
  const match = typeof tag === 'string' && /^gateway-stable-(\d{4}-\d\d-\d\d)(?:-([1-9]\d*))?$/.exec(tag);
  if (!match) return null;
  const day = Date.parse(match[1]);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return null;
  return { day, revision: BigInt(match[2] ?? 1) };
}
export function compareStable(a, b) {
  const x = stableVersion(a),
    y = stableVersion(b);
  if (!x || !y) throw new Error('invalid Stable tag');
  return Math.sign(x.day - y.day) || (x.revision < y.revision ? -1 : x.revision > y.revision ? 1 : 0);
}
export function phalaRuleEntry({ minimum, template, launcher, identity }) {
  if (!stableVersion(minimum) || minimum.length > 100 || ![template, launcher, identity].every(hex))
    throw new Error('invalid Phala Stable rule');
  return { provider: 'phala', kind: PHALA_RULE_KIND, measurement: JSON.stringify({ v: 1, minimum, template, launcher, identity }) };
}
export function phalaRuleOf(entries) {
  const rules = entries?.filter((e) => e.kind === PHALA_RULE_KIND);
  if (rules?.length !== 1 || rules[0].provider !== 'phala') return null;
  try {
    const id = rules[0].measurement;
    const rule = JSON.parse(id);
    return phalaRuleEntry(rule).measurement === id ? Object.freeze({ ...rule, id }) : null;
  } catch {
    return null;
  }
}
