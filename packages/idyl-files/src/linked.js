// A file behind a link: what it is called (R-WL3, R-X9b). For the gateway and Desktop alike.
import { cleanName, kindByName } from './kinds.js';

const ENDINGS = new Map(Object.entries({
  'application/pdf': 'pdf',
  'application/epub+zip': 'epub',
  'application/msword': 'doc',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
}));
const plain = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const same = (a, b) => JSON.stringify(kindByName(a)) === JSON.stringify(kindByName(b));

/** As the site says, or the end of its address; with the ending that belongs to its type. type, disposition: the answer's Content-Type and Content-Disposition. */
export function linkedName({ type, disposition, url }) {
  const said = String(disposition ?? '');
  const name = cleanName(plain(/filename\*\s*=\s*utf-8''([^;\s]+)/i.exec(said)?.[1] ?? '') || /filename\s*=\s*"?([^";]+)/i.exec(said)?.[1] || plain(new URL(url).pathname.split('/').at(-1))) || 'file';
  const ending = ENDINGS.get(String(type ?? '').split(';')[0].trim().toLowerCase());
  return ending && !same(name, `x.${ending}`) ? `${name}.${ending}` : name;
}
