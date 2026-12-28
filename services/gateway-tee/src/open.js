// Models of grade `open` (R-O1): the provider itself reads the text, and nothing about its machine is proven. What the
// measured config says of them, and what a request to one may carry. Which route serves one: routing.js.
//
//   "open_provider": { "host": "api.example.com", "consent_version": "2026-12-26" }
//   host             the one name the provider is reached under (provider-tee: ordinary TLS, public roots, no redirects)
//   consent_version  the date of the warning a person says yes to before the first such model (R-O4). Asked once per account: a
//                    new text gets a new date, and the yeses to older ones go on counting.
//   oldest_consent   optional: a yes to a text before this date counts no more. Only for a release that asks again on purpose.
// Needed as soon as the catalog has an open offering or the config an open route; without them, no block is needed.
import { HOST_RE } from '../../provider-tee/src/providers/outside.js';
import { isOpenRoute } from '../../provider-tee/src/constants.js';
import { dayOf } from './terms.js';

/** The measured `open_provider` → { host, consentVersion, oldestConsent }, or null for none. Throws on anything else (boot refused). */
export function openProviderOf(config, now = Date.now()) {
  const v = config?.open_provider;
  const needed = [...(config?.catalog ?? [])].some((o) => o?.min_grade === 'open') || (config?.routes ?? []).some((r) => r && isOpenRoute(r));
  if (v === undefined) {
    if (needed) throw new Error('open_provider: missing, and the config has open offerings or routes');
    return null;
  }
  if (v === null || typeof v !== 'object' || Object.keys(v).filter((k) => k !== 'oldest_consent').sort().join() !== 'consent_version,host') throw new Error('open_provider: { host, consent_version, oldest_consent? }');
  if (typeof v.host !== 'string' || !HOST_RE.test(v.host)) throw new Error('open_provider.host: one DNS name, no address, port or path');
  const wrong = dayOf(v.consent_version, now);
  if (wrong) throw new Error(`open_provider.consent_version: ${wrong}`);
  const oldest = v.oldest_consent;
  if (oldest !== undefined && (dayOf(oldest, now) || oldest > v.consent_version)) throw new Error('open_provider.oldest_consent: a date, not after consent_version');
  return { host: v.host, consentVersion: v.consent_version, oldestConsent: oldest ?? null };
}

const isText = (c) => c === null || c === undefined || typeof c === 'string' || (Array.isArray(c) && c.every((p) => p?.type === 'text' && typeof p.text === 'string'));
/** R-O6: an open offering takes nothing but text, also as a tool's result. */
export const onlyText = (messages) => messages.every((m) => isText(m.content));
/** The place of the first picture in the messages, not looked at, or null. */
export function pictureIn(messages) {
  for (const [i, m] of messages.entries()) {
    const k = Array.isArray(m.content) ? m.content.findIndex((p) => p?.type === 'image_url') : -1;
    if (k >= 0) return `messages[${i}].content[${k}]`;
  }
  return null;
}
