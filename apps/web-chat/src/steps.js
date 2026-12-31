// The steps of an answer in the web chat beside its pictures (pictures.js, which Desktop shares): its looks into files, searches and pages, as a
// person sees them and as a later message carries them.
import { folded } from '../../../packages/idyl-files/src/fold.js';
import { earlierAnswer as withPictures } from './pictures.js';
import { READ_TOOL, earlierRead, readIn } from './read.js';
import { SEARCH_TOOL, earlierResult, foundIn } from './search.js';

/** The answer as it stands outside its looks into files (fold.js), with its searches and pages at their places in that text. */
export function viewOf(m) {
  const { view } = folded(m);
  const before = m.content.length - view.content.length;
  const moved = (all) => all.map((s) => ({ ...s, at: Math.max(0, s.at - before) }));
  return before ? { ...view, ...(m.searches ? { searches: moved(m.searches) } : {}), ...(m.reads ? { reads: moved(m.reads) } : {}) } : view;
}

const stepOf = ({ search, read }) => (search ? { id: search.id, name: SEARCH_TOOL, args: { query: search.query }, said: earlierResult(search), last: 'This is what I found.' }
  : read ? { id: read.id, name: READ_TOOL, args: { url: read.url }, said: earlierRead(read), last: 'I have read it.' } : null);
/** pictures.js earlierAnswer() with what came of the other tools. draws, seeks, opens: which of them the model has. */
export const earlierAnswer = (m, { draws = true, seeks = false, opens = false } = {}) => withPictures({ ...m, searches: seeks ? foundIn(m) : [], reads: opens ? readIn(m) : [] }, { draws, stepOf });
