// Every number about attached files, in one place (R-F1). The window, the main process, the engine's tools and the web chat take
// them from here; test/limits.test.js looks for a second copy. No imports: the window of Desktop loads a copy of this file.

const MB = 1_000_000;

/** What a person can attach (R-F2). */
export const FILES_IN_MESSAGE = 50;
export const FILE_MAX = 500 * MB;
/** Excel and OpenDocument tables: unpacked they are about ten times as large. */
export const SHEET_FILE_MAX = 100 * MB;
export const NAME_MAX = 120;

/** What one file may turn into while it is read (R-F4). Characters. */
export const TEXT_MAX = 1000 * MB;
/** What an archive may unpack to, all entries that are read together, and the words that a table keeps in one list. Bytes; characters. */
export const UNPACKED_MAX = 2000 * MB;
export const WORDS_MAX = 100 * MB;
/** What one stream of a PDF may unpack to: a few KB can say gigabytes. Bytes. */
export const STREAM_MAX = 256 * 1024 * 1024;
/** A process that reads: its memory in MB, and how long it may be silent. A look into a file says a word at least
 * every LOOK_SILENT_MS (a pattern can be written so that it never ends) and is over after LOOK_MOST_MS. */
export const READER_MEMORY_MB = 1024;
export const READ_SILENT_MS = 60_000;
export const LOOK_SILENT_MS = 10_000;
export const LOOK_MOST_MS = 120_000;
/** Files read at the same time. */
export const READERS = 2;

/** One stored piece of a file's text. Characters. */
export const BLOCK = 256 * 1024;

/** Whole or in parts (R-F5). Bytes of text. */
export const WHOLE_FILE = 200_000;
export const WHOLE_ALL = 1 * MB;
export const BYTES_A_TOKEN = 3;
/** Of what a model takes in: for whole files; and for a model without tools, which gets all it ever sees at once (R-F8). */
export const WHOLE_SHARE = 1 / 3;
export const BLIND_SHARE = 2 / 3;

/** The description of a file in parts (R-F6). Characters. */
export const DESCRIPTION_ONE = 6000;
export const DESCRIPTION_ALL = 60_000;
/** In a task, of a file from an earlier message: the engine keeps little of what was before the task. */
export const DESCRIPTION_EARLIER = 4000;

/** The tools (R-F7). */
export const PART_MAX = 24_000;
export const PLACES_MAX = 50;
export const ROWS_MAX = 200;
export const GROUPS_MAX = 100_000;

/** Pages of a PDF that are pictures (R-SP). The longest side one is drawn with, in pixels, and the most its file takes: as a picture of the
 * agent's tools. So many come with one look: half of the pictures that a request may hold. A page with fewer letters than PAGE_THIN has hardly any text. */
export const PAGE_SIDE = 1568;
export const PAGE_BYTES = 300 * 1024;
export const PAGES_MOST = 8;
export const PAGE_THIN = 200;
/** A picture in a PDF with more points is left out: a browser draws none so large, and to unpack one can end the page. A0 at 400 dpi has 248 million. */
export const PICTURE_POINTS = 2 ** 28;

/** What reading may cost in one answer (R-F9). Micro-USD, or this many times what the request itself costs. */
export const READING_MOST = 250_000;
export const READING_TIMES = 4;
