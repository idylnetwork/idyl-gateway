// The Terms of Service in force: `terms_version` in the measured config, their effective date 'YYYY-MM-DD'; absent = none.
// While there is one, only that version can be accepted (terms.accept), the web chat asks for it (login.methods tells it
// before the sign-in, `account` what this account accepted), and topup.address needs the account's acceptance.
// It is set once the owners have approved the texts and they are online; a newer date asks every account once more.

const DAY = 24 * 3600 * 1000;

/** Whether `v` is a day that has come: null when it is, else what is wrong with it. */
export function dayOf(v, now = Date.now()) {
  const day = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== v) return 'a date, "YYYY-MM-DD"';
  return day > now + DAY ? 'a day that has not come yet' : null;
}

/** The version, or null for none. Throws for anything that is no date, and for a day that has not come (the ledger takes none). */
export function termsVersionOf(config, now = Date.now()) {
  const v = config?.terms_version;
  if (v === undefined) return null;
  const wrong = dayOf(v, now);
  if (wrong) throw new Error(`terms_version: ${wrong.startsWith('a date') ? 'the effective date of the Terms, "YYYY-MM-DD"; leave it out for none' : wrong}`);
  return v;
}

/** What `terms` (the ledger's record: [{ version, where, at }]) says of this version, or null when none is in force. */
export const acceptedOf = (version, terms) => {
  if (!version) return null;
  const at = (where) => (terms ?? []).some((x) => x.version === version && x.where === where);
  return { version, sign_in: at('sign_in'), top_up: at('top_up') };
};
