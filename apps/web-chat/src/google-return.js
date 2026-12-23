// The page Google posts its answer to (services/gateway-tee google-return.js): pass it to this tab and go on to the
// chat. replace(), so neither Back nor a reload comes here again.
import { keepAnswer } from './google.js';

const { state, token, error } = document.documentElement.dataset;
keepAnswer({ state, token, error });
globalThis.location.replace('/apps/web-chat/');
