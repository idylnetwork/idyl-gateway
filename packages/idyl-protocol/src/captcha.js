// v0.27: captchas (op 'captcha'). One captcha is solved by an outside captcha service (2captcha / rucaptcha), asked
// by the gateway, never by the app. The gateway waits for the service itself (5 to 60 seconds) and answers with the
// value in one data frame: { captcha: { value } } — a token for a token captcha, a text for a picture one.
// What the kinds are is a word of ours, never the service's task type.
import { ProtocolError } from './errors.js';
import { T, check } from './schema.js';

export const CAPTCHA = Object.freeze({
  /** One captcha in the ledger's units: price_out is the price of 1M units, so it is the price of one captcha. */
  UNITS: 1_000_000,
  /** The page's address. */
  URL_MAX: 2048,
  /** A sitekey: letters, digits, dashes and underscores (reCAPTCHA, hCaptcha, Turnstile). */
  SITEKEY_MAX: 512,
  /** A picture captcha: what the outside service takes (100 KB). */
  IMAGE_MAX_BYTES: 100 * 1024,
  /** Longest value a service gives back (a reCAPTCHA token runs to a few thousand characters). */
  VALUE_MAX: 8192,
  /** The kinds of ours (R-CP2). */
  KINDS: Object.freeze(['recaptcha-v2', 'recaptcha-v3', 'hcaptcha', 'turnstile', 'geetest', 'funcaptcha', 'yandex', 'amazon', 'image', 'grid', 'click', 'rotate', 'drag']),
  /** Those since v0.28: an older client's catalog is closed over the first five, so it gets no price of these. */
  KINDS_28: Object.freeze(['geetest', 'funcaptcha', 'yandex', 'amazon', 'grid', 'click', 'rotate', 'drag']),
  /** Kinds that are a picture alone, with no page and no sitekey (R-CP10): the service reads the picture it is given. */
  PICTURE_KINDS: Object.freeze(['image', 'grid', 'click', 'rotate', 'drag']),
  /** Fields a kind may need beside the sitekey, taken from the page (each a short string, or a small number). */
  EXTRA_KEYS: Object.freeze(['invisible', 'version', 'challenge', 'apiServerSubdomain', 'apiSubdomain', 'data', 'apiDomain', 'iv', 'context', 'challengeScript', 'captchaScript', 'jsapiScript', 'rows', 'columns', 'comment', 'angle']),
});

const Image = (v, p) => {
  if (typeof v === 'string' && v.length > Math.ceil(CAPTCHA.IMAGE_MAX_BYTES / 3) * 4) throw new ProtocolError('bad_request', `${p}: too long`);
  return T.b64()(v, p);
};

/** One extra field of a kind: a short string, a small number or a boolean, never enough room to smuggle a page in. */
const Extra = (v, p) => {
  if (typeof v === 'boolean' || (typeof v === 'string' ? v.length <= 512 : Number.isFinite(v))) return v;
  throw new ProtocolError('bad_request', `${p}: a short string, a number or a boolean`);
};

/** The payload of op `captcha`. `kind` names what is being solved; the fields that go with it are checked by it. */
const PayloadShape = T.obj({
  offering: T.nonEmpty(128),
  kind: T.oneOf(...CAPTCHA.KINDS),
  websiteURL: T.opt(T.nonEmpty(CAPTCHA.URL_MAX)), // a picture alone needs no page: it stands in no browser (R-CP10)
  websiteKey: T.opt(T.nonEmpty(CAPTCHA.SITEKEY_MAX)),
  image: T.opt(Image),                 // a picture captcha's picture, base64 (a drag's background)
  images: T.opt(T.arr(Image, 8)),      // kind 'drag' only: the pieces to carry, each a picture, in the order the service answers
  pageAction: T.opt(T.nonEmpty(128)),  // recaptcha-v3 only: the action the site named
  extra: T.opt(T.obj(Object.fromEntries(CAPTCHA.EXTRA_KEYS.map((k) => [k, T.opt(Extra)])))), // what a kind needs beside the sitekey (geetest's challenge, amazon's iv and context…)
  task_id: T.opt(T.hex(16)),           // v0.34, only where the catalog says `capped`: it counts under that task's spending cap (R-CP7), as a picture does
  max_price: T.opt(T.int(1)),
  trial: T.opt(T.lit(true)), // v0.31 (ops.js)
});
export const CaptchaPayload = (v, p) => {
  PayloadShape(v, p);
  const picture = CAPTCHA.PICTURE_KINDS.includes(v.kind);
  if (!picture && v.websiteURL === undefined) throw new ProtocolError('bad_request', `${p}.websiteURL: needed for this kind`);
  if (picture && v.image === undefined) throw new ProtocolError('bad_request', `${p}.image: needed for a picture`);
  return v;
};

/** push(d) for the one data frame; end() → value. Throws bad_frame on anything else. */
export function createCaptchaReader() {
  let value = null;
  const bad = (why) => { throw new ProtocolError('bad_frame', `captcha: ${why}`); };
  return {
    push(d) {
      if (value !== null) bad('more than one frame');
      try {
        check(T.obj({ captcha: T.obj({ value: T.nonEmpty(CAPTCHA.VALUE_MAX) }) }), d, 'captcha');
      } catch (e) {
        bad(e.message);
      }
      value = d.captcha.value;
    },
    end() {
      if (value === null) bad('no value');
      return value;
    },
  };
}
