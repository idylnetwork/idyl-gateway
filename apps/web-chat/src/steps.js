// The steps of an answer in the web chat beside its pictures (pictures.js, which Desktop shares): its looks into files, searches, pages and the
// files it made, as a person sees them and as a later message carries them.
import { folded } from '../../../packages/idyl-files/src/fold.js';
import { FILE_TOOL, earlierFile, madeFiles } from './made.js';
import { earlierAnswer as withPictures } from './pictures.js';
import { READ_TOOL, earlierRead, readIn } from './read.js';
import { SEARCH_TOOL, earlierResult, foundIn } from './search.js';

/** The answer as it stands outside its looks into files (fold.js), with its searches, pages and files at their places in that text. */
export function viewOf(m) {
  const { view } = folded(m);
  const before = m.content.length - view.content.length;
  const moved = (all) => all.map((s) => ({ ...s, at: Math.max(0, s.at - before) }));
  return before ? { ...view, ...(m.searches ? { searches: moved(m.searches) } : {}), ...(m.reads ? { reads: moved(m.reads) } : {}), ...(m.made ? { made: moved(m.made) } : {}) } : view;
}

const stepOf = ({ search, read, made }) => (search ? { id: search.id, name: SEARCH_TOOL, args: { query: search.query }, said: earlierResult(search), last: 'This is what I found.' }
  : read ? { id: read.id, name: READ_TOOL, args: { url: read.url }, said: earlierRead(read), last: 'I have read it.' }
  : made ? { id: made.id, name: FILE_TOOL, args: { name: made.name, content: made.content }, said: earlierFile(made), last: 'Here is the file.' } : null);
/** pictures.js earlierAnswer() with what came of the other tools. draws, seeks, opens, makes: which of them the model has. names, asks: as there. */
export const earlierAnswer = (m, { draws = true, seeks = false, opens = false, makes = false, names = null, asks = false } = {}) => withPictures({ ...m, made: makes ? madeFiles(m) : [], searches: seeks ? foundIn(m) : [], reads: opens ? readIn(m) : [] }, { draws, stepOf, names, asks });
