// What is remembered of a person's choice between the two ways to draw (picture-way.js, R-PQ5): per account, in this browser, never with the account's ID in the
// name. It is the only place of a yes to the open way for pictures; the account's yes to chat models that are not private is another one, at the gateway (R-PQ7b, R-O4).
import { createHash } from 'node:crypto';

const prefix = 'idyl.web.picture-way.';
const key = (account) => prefix + createHash('sha256').update(prefix + account).digest('hex');
let here = null; // { account, value }: this tab's own word, only when the browser would not keep it

/** Read each time: another tab may have changed it. */
function load(account) {
  if (here?.account === account) return here.value;
  try { const v = JSON.parse(globalThis.localStorage.getItem(key(account))); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
function save(account, value) {
  here = null;
  try { globalThis.localStorage.setItem(key(account), JSON.stringify(value)); } catch { here = { account, value }; }
}
export const loadPerson = (account) => load(account).person ?? {};
export const savePerson = (account, person) => save(account, { person });
