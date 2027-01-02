// Words the web chat shows. Gateway-check and refusal texts follow Desktop's (apps/desktop/src/main/pilot/text.js) so
// both say the same thing for the same code. Public text: names no provider, host or person (R13, R16).
import { fmtMicro } from './dom.js';
import { isOpen, SECTIONS, OPEN_WARNING, OPEN_LABEL, OPEN_STOPPED, OPEN_ASK_FIRST } from './model-info.js';

// R-K2: the browser checks the gateway's signed evidence for each answer but does not re-check the provider's
// hardware chain itself (Desktop does), so the web chat's label says who verified it.
export const LABEL_TEXT = Object.freeze({ verified: 'Verified by the gateway', unverified: 'Unverified', cut: 'Cut off', open: OPEN_LABEL.text });
export const LABEL_TITLE = Object.freeze({
  verified: 'IDYL’s verified gateway checked the provider’s proof for this answer and signed the evidence; this page checked that signature. This browser does not re-check the provider’s hardware chain itself (IDYL Desktop does).',
  open: OPEN_LABEL.tip,
});
/** The empty chat's line: no more than WEB_LABEL allows (R12). */
export const EMPTY_TEXT = 'Your message is encrypted in this browser and sealed to IDYL’s verified gateway, so only that enclave can open it. This page’s code is served by IDYL: see “What this page checks”.';
/** The same while a model that is not private is picked: the message goes on from there. */
export const OPEN_EMPTY = Object.freeze({ title: OPEN_WARNING.title, text: `${SECTIONS.open.note} This page’s code is served by IDYL: see “What this page checks”.` });

export const GRADE_LABEL = 'Privacy grade';
/** R-C2: the grade of the route that served an answer, from its signed evidence. An answer without one says nothing. */
export const GRADE_TEXT = Object.freeze({
  e2e: 'End-to-end: on the provider’s side, your request was decrypted inside the model’s own enclave.',
  relay: 'Relay: the provider’s gateway enclave, which was verified, decrypted your request and passed it on to the model. The model server behind it is not checked for each request.',
  open: 'Not private: an outside provider read your request. Nothing about its machine is proven.',
});
export const PROOF_TEXT = Object.freeze({
  valid: 'The provider’s end-of-answer proof matched the answer as received.',
  channel_only: 'This route’s proof is its pinned, verified channel.',
  invalid: 'The end-of-answer proof did not match the answer. Treat this answer as unverified.',
  missing: 'The end-of-answer proof could not be fetched. Treat this answer as unverified.',
  none_partial: 'The answer was cut off, so it has no end-of-answer proof.',
});

/** R-K1: the label of an answer from the proof the gateway passed on at its end. */
export function answerLabel({ proof = null, final = false } = {}) {
  if (!final || proof === 'none_partial') return 'cut';
  if (proof === 'valid' || proof === 'channel_only') return 'verified';
  return 'unverified';
}

/** G0 failed: why nothing was sent (system-logic 7). */
export const GATEWAY_CHECK_TEXT = Object.freeze({
  g0_unreachable: 'IDYL’s gateway cannot be reached. Check your connection.',
  g0_quote: 'The gateway’s hardware attestation is not valid.',
  g0_tcb: 'The gateway’s hardware security level is outside IDYL’s policy.',
  g0_event_log: 'The gateway’s boot record does not match its attestation.',
  g0_release: 'The gateway is running software that is not on IDYL’s signed release list.',
  g0_list_signature: 'IDYL’s release list is not signed with IDYL’s release key.',
  g0_list_expired: 'IDYL’s release list has expired.',
  g0_list_version: 'The gateway offered an older release list than this browser has already seen.',
  g0_report_data: 'The gateway’s keys are not bound to its attestation.',
  g0_code: 'The code the gateway is running does not match its signed release.',
  g0_store: 'This browser’s saved gateway checks cannot be read, so nothing is sent.',
  draining: 'IDYL’s gateway is restarting. Try again shortly.',
  unknown: 'The gateway could not be verified.',
});
export const gatewayCheckText = (code) => GATEWAY_CHECK_TEXT[code] || GATEWAY_CHECK_TEXT.unknown;

export const REFUSAL_TEXT = Object.freeze({
  auth_failed: 'You are signed out. Sign in again to continue.',
  suspended: 'This account is suspended.',
  no_funds: 'Your balance is too low for this request. The price of the longest possible answer is set aside first; only what is used is charged. A cheaper model may still work.',
  agent_cap: 'This conversation has reached its spending cap. Raise the cap to continue.',
  no_route: 'This model is not available right now. You were not charged. Pick another model.',
  price_changed: 'The price of this model went up before this message was accepted, so it was not sent on. You were not charged. The new price is shown now: send the message again to use it.',
  provider_check_failed: 'The provider’s secure enclave could not be verified, so nothing was forwarded. You were not charged.',
  provider_refused: 'The model’s provider refused this request.',
  request_not_sent: 'IDYL can’t pass this conversation on to this model, so nothing was sent. You were not charged. Pick another model to go on, or start a new conversation.',
  too_long: 'This conversation is too long for this model, so it was not answered. You were not charged. Pick a model with a larger context window, or start a new conversation.',
  consent_required: OPEN_ASK_FIRST,
  not_chosen: 'You closed the question how it should be drawn, so there is no picture.',
  consent_not_current: 'The question about models that are not private has changed. Reload the page to see it.',
  rate_limited: 'Too many requests right now, so this message was not answered. You were not charged. Send it again in a moment.',
  first_token_timeout: 'The model did not start answering in time.',
  anchor_unavailable: 'IDYL cannot take new requests right now. Try again shortly.',
  draining: 'IDYL is restarting its gateway. Try again in a few minutes.',
  busy: 'Your message did not get through, because the connection is slow or IDYL is very busy. You were not charged. Send it again in a moment.', // v0.25: no room for it, or it came in too slowly; not yet approved
  // pictures as input (v0.25, R-V7); not yet approved
  no_sight: 'This model can’t read pictures at the moment, so your message was not passed on to it. You were not charged.',
  files_unread: 'An attached file could not be read in this browser, so your message was not sent. You were not charged.',
  picture_refused: 'IDYL’s gateway could not use a picture that went along, so your message was not passed on to the model. You were not charged.',
  in_progress: 'This request is still being answered.',
  envelope_expired: 'The request took too long to reach IDYL, or this device’s clock is wrong. Check its date and time, then try again.',
  bad_request: 'The request was not accepted.',
  unknown_op: 'This page is out of date. Reload it to continue.',
  unknown_task: 'This conversation’s budget is no longer open. Send the message again.',
  task_closed: 'This conversation’s budget is no longer open. Send the message again.',
  cap_below_used: 'The cap is below what this conversation has already spent.',
  session_required: 'Sign in to do this. An API key can’t.',
  unknown_key: 'This account has no such active key. Reload the page.',
  key_limit: 'This account has as many API keys as it can have. Revoke one you no longer use.',
  key_limit_reached: 'This API key has reached its monthly limit.',
  topup_unavailable: 'Adding funds with crypto is not available right now. Try again in a few minutes.',
  topup_address_limit: 'New addresses for top-ups are not available at the moment. An address you already have still works.',
  terms_not_current: 'The Terms have changed. Reload the page to agree to them.',
  terms_required: 'Accept the Terms first. Reload the page to see them.',
  unknown_request: 'IDYL no longer has an answer for this request.',
  internal: 'IDYL’s gateway had a problem with this request.',
  bad_envelope: 'IDYL’s gateway could not open this request. Send it again.',
  total_timeout: 'The answer took too long, so IDYL’s gateway ended it.',
  provider_error: 'The model failed while answering, so the answer was cut off.',
  provider_silent: 'The model stopped answering before it was finished, so the answer was cut off.',
  gateway_update: 'IDYL’s gateway was updated before the answer was finished, so the answer was cut off. Send the message again.',
  bad_evidence: 'The answer’s evidence did not check out. Treat this answer as unverified.',
  cut: 'The connection broke, so the answer was cut off.',
});
/**
 * Why a model is grey, as the gateway gives it (v0.16 unavailable_reason). Only a check of its privacy that failed is called
 * that; anything else on our side is 'temporary', and an older gateway, or an account whose own settings leave no route, says nothing.
 */
const UNAVAILABLE_TEXT = Object.freeze({
  verification: 'We can’t verify this model’s privacy right now, so you can’t select it.',
  temporary: 'Temporarily unavailable.',
});
const reasonOf = (o) => (isOpen(o) && o.unavailable_reason === 'verification' ? 'temporary' : o.unavailable_reason); // such a model has no privacy to verify
export const unavailableText = (o) => UNAVAILABLE_TEXT[reasonOf(o)] ?? 'Unavailable.';
/** The same in a list, a few words long. */
export const unavailableShort = (o) => (reasonOf(o) === 'verification' ? 'Privacy can’t be verified right now' : reasonOf(o) === 'temporary' ? 'Temporarily unavailable' : 'Unavailable');

/** The limit's list in the message box: its name for a reader, and its tip. spent: "$0.02", null: a new conversation. */
export const CAP_NAME = (spent = null) => `Spending cap for this conversation${spent ? `. Spent: ${spent}` : ''}`;
export const SPENT_TIP = (spent) => `Spent in this conversation: ${spent}.`;
/** At the message box, when it is the model picked: one short line. */
export const unavailableLine = (o) => `${reasonOf(o) === 'verification' ? 'Privacy can’t be verified now' : reasonOf(o) === 'temporary' ? 'Temporarily unavailable' : 'Unavailable'}. Pick another model.`;

/** At the message box (R-P7): what this model costs at another provider, with "Send" beside it. Asked once for each model. */
export const SPARE_PRICE = (input, output) => `now costs ${input} in · ${output} out`;
export const SPARE_SEND = 'Send at this price';
export const SPARE_TIP = (cached) => `Prices per 1M tokens. Cached input: ${cached}.`; // the yes covers this one too

/** At the top of the chat, when a conversation's model costs more than it did there before. */
export const dearerText = (name, is, was) => `${name} costs more now, per 1M tokens: input ${is[0]}, cached ${is[1]}, output ${is[2]} (was ${was[0]}, ${was[1]}, ${was[2]}).`;

/** On the Models page, with the other prices; line: dictationState() of dictation.js. */
export const DICTATION_PRICE = (line) => `Dictation: ${line}`;

/** Pictures in an answer (pictures.js). */
export const PICTURES_NOTE = (price, n) => `Every chat model can create a picture when you ask for one: ${price} each, at most ${n} in one answer. Pictures are kept with their conversation, in this browser only.`;
/** The same where there are two ways to draw (R-PQ1); best: "about $0.05". */
export const PICTURES_NOTE_WAYS = (best, price, n) => `Every chat model can create a picture when you ask for one: ${best} in best quality, ${price} private, at most ${n} in one answer. Pictures are kept with their conversation, in this browser only.`;
/** What IDYL itself keeps of what the open way is sent: in the window, in Settings and at the picture (2027-01-01). The only place for it. */
export const NOT_RECORDED = Object.freeze({ request: 'IDYL does not record it.', picture: 'IDYL does not store it.', both: 'IDYL records neither.' });
/** The two ways to draw in Settings (R-PQ5): one line, its choices (picture-way.js SETTINGS), and what stands under it. */
export const PICTURE_WAYS = Object.freeze({
  title: 'Pictures',
  of: Object.freeze({ ask: 'Ask', best: 'Best quality', mixed: 'Best quality, my own pictures private', private: 'Private' }),
  note: `Best quality costs more and is not private: the picture service sees what is asked for and keeps a record of it. If one of your own pictures is used there, it keeps that for up to 30 days. ${NOT_RECORDED.both} “Ask” asks you until your answers settle it.`,
});
/** The picture model where there are two ways: its name in the list, its prices there, and the heading it stands under. */
export const PICTURES_NAME = 'Pictures';
export const PICTURE_PRICES = (best, price) => [best && `${best} in best quality`, `${price} private`].filter(Boolean).join(' · ');
export const PICTURE_PART = Object.freeze({ title: 'Image generation', tag: 'You choose', note: 'In best quality, which is not private, or privately. Your message is the prompt, the answer is one picture.' });
/** A picture among the charges, by the way that drew it; other: an offering that this page does not know now; none: words came back instead, and are paid (R-PQ10b). No model is named (R-PQ1a). */
export const PICTURE_ROW = Object.freeze({ private: 'Private picture', best: 'Best quality picture', other: 'Picture', none: 'Best quality, no picture' });
/** At a picture that a service drew which is not private (R-PQ9). */
export const PICTURE_OPEN = Object.freeze({ text: 'Not private', tip: `Drawn by a service that is not private: it saw this request and keeps a record of it. ${NOT_RECORDED.request}` });
/** R-PQ11: why a picture was drawn privately although best quality was chosen. */
export const DRAWN_PRIVATELY = Object.freeze({
  declined: 'Best quality declined this request, so it was drawn privately.',
  funds: 'Best quality needs a higher balance, so it was drawn privately.',
  trial: 'Your free trial does not cover best quality here, so it was drawn privately.',
  down: 'Best quality was not available, so it was drawn privately.',
});
export const privatelyText = (p) => (p.instead ? DRAWN_PRIVATELY[p.instead === 'funds' && p.trial ? 'trial' : p.instead] ?? DRAWN_PRIVATELY.down : null);
/** The answer waits while the question about the way is open. */
export const CHOOSING = 'Waiting for your choice';
export const PICTURES_AWAY = 'Pictures are not available right now.';
/** The picture model, picked in the model list. */
export const PICTURE_GROUP = Object.freeze({ title: 'Image generation', note: 'Your message is the prompt, the answer is one picture.' });
export const PICTURE_EMPTY = 'Describe a picture. Each message makes one new picture, from that message alone.';
export const PROMPT_TOO_LONG = (max) => `A picture’s description can have ${max.toLocaleString('en-US')} characters at most.`;
/** Below a picture while it is made; late: after ten seconds. No guess when it comes. */
export const PICTURE_MAKING = Object.freeze({ doing: 'Creating a picture', late: 'This one takes a while. Still connected.', stopping: 'Stopping' });
/** Not even a text is covered any more (R-FC5, 2026-12-31): the account was read again when it was refused. */
const TRIAL_OVER = 'Your free trial has ended. Top up to continue.';
/** Why there is no picture. p: a picture of a reply that is not done. */
export const noPictureText = (p) => {
  if (p.trial) { // nothing of it is ever charged
    if (p.state === 'stopped') return 'Picture stopped.';
    if (p.unsure) return 'The connection broke before the picture arrived.';
    if (p.error === 'no_funds' && p.over) return `No picture. ${TRIAL_OVER}`;
    if (p.error === 'no_funds') return 'No picture. The rest of your trial does not cover one. You can still chat, or top up.';
  }
  if (p.error === 'no_picture' && !p.unsure) { // R-PQ10b: the answer in words is paid; in the free trial by the trial
    const cost = p.charge > 0 ? fmtMicro(p.charge) : null;
    if (p.anew && cost) return `One try came back without a picture: ${cost}.`;
    return ['No picture came back.', cost && `The answer in words cost ${cost}.`, 'Say what the picture should show.'].filter(Boolean).join(' ');
  }
  if (p.charge > 0) return p.stoppedBy === 'user' ? 'Picture stopped. It was already being made, so it is charged.' : 'The picture did not arrive complete.';
  if (p.state === 'stopped') return p.unsure ? 'Picture stopped. If it was already being made, it is still charged.' : 'Picture stopped. Not charged.';
  if (p.unsure) return 'The connection broke before the picture arrived. If it was already being made, it is still charged.';
  return `No picture. ${PICTURE_REFUSAL[p.error] ?? 'It could not be created.'} Not charged.`;
};
const PICTURE_REFUSAL = {
  no_funds: 'Your balance is too low for one.',
  agent_cap: 'This conversation’s spending cap is reached.',
  rate_limited: 'Too many pictures at once. Wait a minute.',
  price_changed: 'Its price has just changed.',
  no_route: 'Pictures are not available right now.',
  provider_check_failed: 'Pictures are not available right now.',
  content_refused: 'The picture service declined this request.',
  not_chosen: 'You closed the question how it should be drawn.',
  one_only: 'Only one picture at a time can be changed privately.',
  draining: 'Pictures are not available right now.',
};
/** The picture came, the word on its charge did not. */
export const PICTURE_CHARGE_LATE = Object.freeze({ text: 'Charge not received', title: 'The connection broke before the charge arrived. The balance and Activity show what was charged.' });
export const PICTURE_NOT_KEPT = 'This browser could not keep the picture. Download it before you leave this page.';
export const PICTURE_GONE = 'This picture is not kept in this browser any more.';
/** Web search in an answer (search.js, R-WS1, R-WS2). The switch in Settings, with what leaves and what it costs; the step, while it runs and after. */
export const SEARCH_SWITCH = 'Web search in Chat';
export const SEARCH_NOTE = (price) => `An external service receives the search terms. The model writes them from what you ask, and the answer shows them. The conversation itself, your account and your files are not sent there. A search costs ${price} if it returns results, even if links are filtered. Empty results and errors are free.`;
export const SEARCHING = (query) => `Searching the web: ${query.length > 80 ? `${query.slice(0, 79)}…` : query}`;
export const SEARCHED = (query) => `Searched the web: ${query}`;
export const SEARCH_EMPTY = 'Nothing was found.';
/** Why there are no results. s: a search of a reply that is not done. */
export const noSearchText = (s) => {
  const what = `${s.state === 'stopped' ? 'Web search stopped' : 'Web search failed'}: ${s.query}.`;
  if (s.trial) return s.error === 'no_funds' ? `${what} The rest of your trial does not cover it.` : what; // nothing of it is ever charged
  if (s.charge > 0) return `${what} It was already done, so it is charged.`;
  if (s.unsure) return `${what} If it had found something by then, it is still charged.`;
  return [what, SEARCH_REFUSAL[s.error], 'Not charged.'].filter(Boolean).join(' ');
};
const SEARCH_REFUSAL = {
  no_funds: 'Your balance is too low for one.',
  agent_cap: 'This conversation’s spending cap is reached.',
  price_changed: 'Its price has just changed.',
  off: 'It was switched off.',
};
/** Files a model makes, and what saves an answer or a table (made.js, R-MF5 to R-MF7). None of these texts is approved yet. */
export const WRITING_FILE = (name) => `Writing ${name.length > 60 ? `${name.slice(0, 40)}…${name.slice(-16)}` : name}`;
export const DOWNLOAD = 'Download';
/** A press on a picture shows it large (picture-view.js). */
export const OPEN_PICTURE = 'Open the picture';
export const CLOSE_PICTURE = 'Close';
export const DOWNLOAD_FILE = (name) => `Download ${name}`;
export const FILE_CUT = 'The end is missing: the answer stopped here.';
export const FILE_FAILED = 'This file could not be made.';
export const SAVE = 'Save';
export const SAVE_ANSWER = Object.freeze([['docx', 'Word'], ['pdf', 'PDF'], ['md', 'Markdown']]);
export const SAVE_TABLE = Object.freeze([['xlsx', 'Excel'], ['csv', 'CSV']]);
/** Web pages in an answer (read.js, R-WL6). The same switch in Settings as for the search, what leaves; the step, while it runs and after. None of these texts is approved yet. */
export const WEB_SWITCH = (search, pages) => (search && pages ? 'Web search and links in Chat' : pages ? 'Links in Chat' : SEARCH_SWITCH);
export const READ_NOTE = 'The model can open a link that you write, that a search found or that stands on a page it has opened. IDYL’s gateway fetches it itself: the site gets the whole link and sees our server, not you. Nothing else of your conversation or account goes along. Opening a page is free; the text the model reads counts as input.';
export const READING_PAGES = (sites) => (sites.length === 1 ? `Reading ${sites[0]}` : `Reading ${sites.length} pages`);
export const READ = 'Read ';
export const NOT_READ = (stopped) => (stopped ? 'Stopped reading ' : 'Could not read ');
/** Behind the site's name. r: a page of a reply that was not read. */
export const notReadWhy = (r) => (r.state === 'stopped' ? '.' : `: ${NOT_READ_WHY[r.error] ?? 'the page did not arrive.'}`);
const NOT_READ_WHY = {
  refused: 'the site does not let our reader in.',
  sign_in: 'the page needs a sign-in.',
  missing: 'there is no such page.',
  site_error: 'the site has a fault right now.',
  scripts: 'the page shows its text only in a browser.',
  not_text: 'the link leads to a file that cannot be read here.',
  empty: 'there is no text on the page.',
  no_answer: 'the site does not answer.',
  not_allowed: 'this is not a public web page.',
  rate_limited: 'too many pages at once. Ask again in a moment.',
  unknown_op: 'links cannot be read right now.',
  off: 'it was switched off.',
};
/** Pictures a person sends (sight.js). None of these texts is approved yet. */
export const ATTACH = 'Attach files';
export const ATTACH_BOTH = 'Attach files and pictures';
export const ATTACHED = 'Attached';
export const ATTACHED_FILES = 'Attached files';
export const READING = (share) => `Reading ${Math.floor(100 * share)}%`;
/** On the file itself, a small sign with these words (R-F8). */
export const FILE_PARTLY = (has) => `This model gets only ${has}.`;
/** pages: "3, 7 to 9"; null: all of them. */
export const FILE_UNSEEN = (pages) => (pages ? `This model can’t see some pages, for they are pictures: ${pages}.` : 'This model can’t see the pages of this file: they are pictures.');
export const FILE_STAYS = 'This model makes a picture from your words alone. The file stays here.';
export const FILE_AGAIN = (name) => `“${name}” is attached already.`;
export const FILES_NOT_KEPT = 'This browser could not keep your files with this conversation. Attach them again if you need them later.';
export const FILE_GONE = 'Not kept in this browser any more';
export const FILES_LOST = (names) => `${names.map((n) => `“${n}”`).join(', ')} ${names.length === 1 ? 'is' : 'are'} not kept in this browser any more. Attach ${names.length === 1 ? 'it' : 'them'} again.`;
export const FILES_GIVEN_UP = (names) => `${names.map((n) => `“${n}”`).join(', ')} ${names.length === 1 ? 'was' : 'were'} not read to the end. Attach ${names.length === 1 ? 'it' : 'them'} again.`;
export const CHAT_MODEL_FIRST = 'Pick a chat model first. This one only makes pictures.';
export const A_PICTURE = 'Picture';
export const PREPARING = (name) => `Preparing ${name}`;
export const REMOVE = 'Remove';
export const REMOVE_PICTURE = (name) => `Remove ${name}`;
/** A file's name may be 255 long: its beginning and its end are enough to know it. */
const shortName = (name) => { const all = [...name]; return all.length > 48 ? `${all.slice(0, 32).join('')}…${all.slice(-12).join('')}` : name; };
export const NOT_ATTACHED = (name, why) => `${shortName(name || A_PICTURE)} was not attached. ${why}`;
/** On a picture that was taken out before a limit is passed, or after a refusal. */
export const PICTURE_NOT_SENT = Object.freeze({ text: 'Not sent along', title: 'The model does not get this picture any more.' });
export const SIGHT_NOT_KEPT = 'This browser could not keep your picture. It is gone when you leave this conversation.';
/** A model that takes no pictures: "This model …", said before anything is sent, and the ways to go on, all in one line. name: for a reader and in the tip. */
export const NO_SIGHT = Object.freeze({
  never: 'can’t see pictures.',
  now: 'can’t read pictures now.',
  makes: 'only makes pictures.',
});
export const WITHOUT_PICTURES = Object.freeze({ text: 'Send without', name: 'Send without pictures' });
/** Only pictures are there, for a model that gets the text alone. */
export const WRITE_FIRST = 'Write a message first.';
export const KEEP_MODEL = (name) => `Keep ${name}`;
export const OTHER_MODEL = Object.freeze({ text: 'Other model', name: 'Choose another model' });
/** m: an answer that ended with an error. "You were not charged" is said of a whole answer only when it is true of all of it. */
export const answerErrorText = (m) => {
  const text = replyRefusal(m);
  const unsure = [...m.pictures ?? [], ...m.searches ?? []].some((p) => p.unsure);
  if (!text.includes('You were not charged') || !(m.charge > 0 || unsure)) return text;
  return m.charge > 0 ? 'The answer could not be finished. What was made before is charged.' : 'The answer could not be finished. What was made before may be charged.';
};
export const refusalText = (code) => REFUSAL_TEXT[code] || GATEWAY_CHECK_TEXT[code] || 'The request was refused.';
/** Under an answer that failed, or where the answer before it came back in its place. */
export const whyNoAnswer = (m) => (m.error === 'stopped' ? stoppedText(m) : m.sentNothing && !m.why ? `${refusalText(m.error)} Nothing was sent.` : answerErrorText(m));
/** Why the pictures of a message cannot be used, found by this page before anything was sent (idyl-protocol checkSight). Not yet approved. */
const UNREADABLE = 'A picture in this message can’t be read.';
export const SIGHT_WHY = Object.freeze({
  role: UNREADABLE, kind: UNREADABLE, link: UNREADABLE, base64: UNREADABLE, type: UNREADABLE, structure: UNREADABLE,
  moving: 'A picture in this message is a moving one.',
  side: 'A picture in this message is too large.',
  shape: 'A picture in this message is too long and narrow.',
  count: 'A message can go with at most 16 pictures.',
  bytes: 'The pictures of this message are too large together.',
  room: 'The text and the pictures are too large together.',
});
export const NEEDS_BALANCE = 'Top up to use this model.';
/** R-FC5: what is there of the answer stays. */
const NO_TRIAL_LEFT = 'The rest of your trial does not cover this. A shorter chat or a cheaper model may still work.';
/** The same for an answer: an outside provider has no enclave that could fail its check. */
export const replyRefusal = (m) => (m.why ? `${SIGHT_WHY[m.why] ?? UNREADABLE} Nothing was sent, and nothing was charged.` : m.trial && m.error === 'no_funds' ? (m.over ? TRIAL_OVER : NO_TRIAL_LEFT) : m.open && m.error === 'provider_check_failed' ? 'This model’s provider could not be reached safely, so nothing was forwarded. You were not charged.' : refusalText(m.error));
/** After Stop; a model that is billed to its end says so (R-O9). */
export const stoppedText = (m) => OPEN_STOPPED[m.chargedWhole] ?? 'Stopped.';

/** On the sign-in card, where nothing was asked of a model. */
export const signInText = (code) => (code === 'rate_limited' ? 'Too many sign-ins right now. Try again later.' : refusalText(code));

/** Why a visit to Google's sign-in page did not sign in (google.js). */
export const GOOGLE_TEXT = Object.freeze({
  cancelled: 'Google sign-in was cancelled. You are not signed in.',
  refused: 'Google sign-in was not accepted. Try again.',
  unfinished: 'Google sign-in was not finished. If Google does not accept this browser, for example inside another app, open this page in Safari, Chrome or Firefox.',
  late: 'Google sign-in took too long. Start it again.',
  away: 'Google sign-in is not working right now. Try again later, or use another way to sign in.',
  lost: 'Google sign-in came back to a tab that did not start it. Start it again here.',
  storage: 'Google sign-in needs this browser to keep a few details for this tab, and it does not allow that. Allow site data for this page, or open it outside a private window.',
});
export const GOOGLE_AND_EMAIL = 'Google and email make separate accounts, even with the same address. Use the same way each time.';
export const WALLET_ELSEWHERE = 'Have a Solana wallet? To sign in with it, open this page in the browser that has the wallet.';

const CLOCK_MIN = 4 * 60_000; // the gateway takes requests up to 5 minutes off
/** Names this device's clock when it is wrong enough to be why the gateway refused; else null. `off`: ms ahead (below 0: behind). */
export function clockText(off) {
  if (!Number.isFinite(off) || Math.abs(off) < CLOCK_MIN) return null;
  const min = Math.abs(off) / 60_000;
  const [n, unit] = min < 120 ? [min, 'minutes'] : min < 48 * 60 ? [min / 60, 'hours'] : [min / 1440, 'days'];
  return `This device’s clock is about ${Math.round(n)} ${unit} ${off > 0 ? 'ahead' : 'behind'}. IDYL cannot sign you in until it is right: set the date and time to automatic in the device’s settings, then try again.`;
}

export const SIGNING_OUT = 'Signing out…';
export const SIGNED_OUT = 'You are signed out.';
export const SIGNED_OUT_ELSEWHERE = 'You were signed out in another tab of this browser.';
/** After a sign-out in this tab, while the browser keeps another sign-in: only a click opens it. */
export const OTHER_SIGN_IN = 'Another tab of this browser is signed in.';
export const OPEN_OTHER = 'Use that sign-in here too';
export const KEEP_SIGNED_IN = 'Keep me signed in on this browser';
export const KEEP_SIGNED_IN_NOTE = 'On a shared computer, turn this off and sign out when you are done.';
/** The page forgot the sign-in, but the gateway did not confirm that it ended. */
export const SIGN_OUT_UNSURE = 'This page has forgotten your sign-in, but IDYL’s gateway did not confirm that it ended, so it may still be valid there. To end it, sign in again and use “Sign out everywhere” in Settings.';

export const DESKTOP_URL = 'https://idylnetwork.com/download.html';
export const SUPPORT_MAIL = 'info@idylnetwork.com';
/** While the operator has stopped crediting: payments wait, nothing is lost. */
export const CREDIT_PAUSED = 'Crediting is paused for the moment. A payment you send now is safe: it is credited automatically when crediting resumes.';
/** The balance could not be read: when it was right last. */
export const balanceOldText = (time) => `Your balance could not be updated${time ? ` since ${time}` : ''}. It may have changed.`;
/** While top-ups are off or without an answer. */
export const TOPUP_AWAY = 'Top-ups are temporarily unavailable. Your balance keeps working.';
export const HISTORY_NOTE = 'Kept only in this browser, never on IDYL’s servers. Any page served on this address can read what is kept here. Signing out keeps them; Delete all removes them.';
export const KEPT_HERE = 'Chats are kept only in this browser. We don’t store them.';
/** Settings: what the person wants of every answer (2026-12-31). */
export const INSTRUCTIONS = Object.freeze({
  title: 'Your instructions', example: 'For example: Keep answers short.',
  note: 'Every chat model gets them with every message, and they count as input. They are kept only in this browser.',
});
export const NOT_KEPT = 'Not kept: gone when you close or reload this tab';
export const TEMPORARY = Object.freeze({ title: 'Temporary chat', text: NOT_KEPT });
export const NO_ANSWER_TEXT = 'The model ended without writing an answer.';
/** An answer that is whole as far as it goes (R-B3). What "Continue" sends, as a message of the person. */
export const AT_LENGTH_TEXT = 'The answer reached its length limit.';
export const CONTINUE = 'Continue';
export const CONTINUE_TEXT = 'Continue from where your answer stopped.';
export const SEND_SOON = 'Your message goes out as soon as the gateway is checked.';
export const DELETED_ELSEWHERE = 'This conversation was deleted from this browser. What you still see here is not kept.';
// Versions of an answer and of a person's own message (versions.js)
export const ANSWER_AGAIN = 'Answer again';
export const EDIT_MESSAGE = 'Edit';
export const VERSION = (n, of) => `Version ${n} of ${of}`;
export const VERSION_BEFORE = 'Previous version';
export const VERSION_AFTER = 'Next version';
export const ANSWERED_BLIND = 'This model can’t see the pictures here. Choose at the message box how to go on, then try again.';
export const WORDS_ALONE = 'This model makes pictures from words alone. Pick another model for a message with pictures or files.';
export const NOT_SAVED = 'This browser could not save the change.';
export const NOT_READ_HERE = 'This browser could not read the conversation.';
export const OTHER_TAB = 'Being answered in another tab.';
export const NOT_PICKED_HERE = 'Nothing was sent: this conversation is with a model of another kind. Pick the model again if you want to use it here.';
export const STILL_ANSWERING = 'An answer is still coming in. Stop it first.';
export const SW_WARNING = 'This browser had a background script (service worker) installed for this address. This page never installs one, so other code served here did. It has been removed. If this keeps happening, stop using the web chat and tell IDYL.';
export const RECOVERY_NOTICE = 'Your sign-in methods are the only way into this account. If you lose all of them, the account and its balance cannot be recovered, not even by IDYL support.';
export const WALLET_NOTE = 'IDYL never asks for your wallet’s secret key or recovery phrase. You sign one message in your own wallet; signing is free and moves no funds.';

/** R12 / R-K3: the label every visit shows. */
export const WEB_LABEL = 'This page’s code is served by IDYL. Your browser cannot check that code itself, so the web chat is trusted like IDYL. For the strongest guarantee, use IDYL Desktop.';

/** The "Verify this page" panel: what the page checked, what a browser cannot check, and how anyone can check more. */
export const VERIFY_TEXT = Object.freeze({
  title: 'What this page checks',
  checked: [
    'Before sending anything, this page checked the gateway’s hardware proof (an Intel TDX quote) against IDYL’s release list, signed with IDYL’s release key, which is part of this page.',
    'It checked that the gateway runs the exact code of that signed release, and that the encryption key it uses is bound to that proof.',
    'Every message is encrypted in this browser to that key with post-quantum hybrid encryption, and only the verified gateway enclave can open it. Your sign-in session travels inside the same encryption.',
    'Each answer comes with evidence signed by the verified gateway; this page checks it before marking the answer Verified.',
  ],
  cannot: [
    'A web page cannot check its own code. This page is served by IDYL’s gateway, so you trust IDYL for it. IDYL Desktop does not have this limit.',
    'A browser does not show which key the secure connection uses, so this page cannot pin it to the attested key as Desktop does. Your messages are still encrypted to the attested key inside that connection.',
    'On some routes the provider’s gateway enclave decrypts your message and passes it on to the model. IDYL’s gateway verifies that enclave, but the model server behind it is not checked for each request.',
    'Provider evidence is kept with each answer; this browser does not re-check the provider’s hardware chain itself (Desktop does).',
  ],
  /** Only while there are models that are not private; `cannot` of them replaces the last one above. */
  open: 'A model under Not private runs at an outside provider. The gateway sends your conversation on to it, and that provider could read it. The gateway signs such an answer too, but there is no proof from the provider, so it is never marked Verified.',
  openCannot: 'Provider evidence is kept with each answer of a private model; this browser does not re-check the provider’s hardware chain itself (Desktop does). A model under Not private has none.',
  howTitle: 'Check it from outside',
  how: [
    'The gateway’s source, including every file of this page, is public and builds reproducibly; the release named below covers all of it.',
    'The list of this page’s files and their hashes is at /v1/web-manifest; compare them with the public source of the same release.',
    'Every certificate ever issued for this address is in the public Certificate Transparency logs; each one should carry the TLS key named below.',
  ],
});

/** The two lists of the panel, true for the models there are. */
export const verifyLists = (open) => (open ? { checked: [...VERIFY_TEXT.checked, VERIFY_TEXT.open], cannot: [...VERIFY_TEXT.cannot.slice(0, -1), VERIFY_TEXT.openCannot] } : VERIFY_TEXT);
/** On the API keys page, while there are models that are not private: the yes counts for the keys too (R-O4). */
export const OPEN_KEYS = 'Models under Not private run at an outside provider, which could read your requests. Your keys can use them after you have chosen one in Chat and agreed there once.';

export const SIMULATED_BADGE = 'Local test gateway: simulated hardware check, test money only';
export const EXAMPLE_PROMPTS = Object.freeze([
  'Draft a short, polite note asking my landlord to fix the heating.',
  'Explain what a secure enclave is in two paragraphs.',
  'Give me three ideas for a quick weeknight dinner.',
]);
/** Beside the exact totals of requests and charges. */
export const TOTALS_NOTE = 'Only requests that cost something count.';
