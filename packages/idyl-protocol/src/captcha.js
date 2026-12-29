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
  KINDS: Object.freeze(['recaptcha-v2', 'recaptcha-v3', 'hcaptcha', 'turnstile', 'image']),
});

const Image = (v, p) => {
  if (typeof v === 'string' && v.length > Math.ceil(CAPTCHA.IMAGE_MAX_BYTES / 3) * 4) throw new ProtocolError('bad_request', `${p}: too long`);
  return T.b64()(v, p);
};

/** The payload of op `captcha`. `kind` names what is being solved; the fields that go with it are checked by it. */
export const CaptchaPayload = T.obj({
  offering: T.nonEmpty(128),
  kind: T.oneOf(...CAPTCHA.KINDS),
  websiteURL: T.nonEmpty(CAPTCHA.URL_MAX),
  websiteKey: T.opt(T.nonEmpty(CAPTCHA.SITEKEY_MAX)),
  image: T.opt(Image),                 // kind 'image' only: the picture, base64
  pageAction: T.opt(T.nonEmpty(128)),  // recaptcha-v3 only: the action the site named
  max_price: T.opt(T.int(1)),
});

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
