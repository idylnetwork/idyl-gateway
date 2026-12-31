// Instructions of one's own (2026-12-31): what the person wants of every answer. They go with every message to a chat model, as the text of the
// system, and count as input. Kept like the view (picker.js): per account, in this browser, never with the account's ID in the name.
import { createHash } from 'node:crypto';

const prefix = 'idyl.web.instructions.';
const key = (account) => prefix + createHash('sha256').update(prefix + account).digest('hex');
let here = null; // { account, text }: this tab's own word, only when the browser would not keep it

/** Read each time: another tab may have changed them. '' : none. */
export function loadInstructions(account) {
  if (here?.account === account) return here.text;
  try { return globalThis.localStorage.getItem(key(account)) ?? ''; } catch { return ''; }
}
/** → false: this browser does not keep them; they hold in this tab until it is closed. */
export function saveInstructions(account, text) {
  here = null;
  try {
    if (text.trim()) globalThis.localStorage.setItem(key(account), text);
    else globalThis.localStorage.removeItem(key(account));
    return true;
  } catch { here = { account, text }; return false; }
}
/** As the model gets them; '' : nothing is added. */
export const instructionsText = (text) => (text?.trim() ? `Instructions from the user, for every answer:\n${text.trim()}` : '');
