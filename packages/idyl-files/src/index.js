// Attached files (rules R-F1 to R-F16): one package for Desktop's main process, the engine's tools and the web chat. limits.js, kinds.js, say.js and bytes.js have no imports of others' code and also run in Desktop's window.
export * from './limits.js';
export * from './kinds.js';
export * from './say.js';
export { carry, fileText, messageText, missing, startOf, startText, summary, weight, wholeText } from './carry.js';
export { check, definitions, isFileTool, lookLine, reachable, tell, TOOL_NAMES, TOOLS, wanted } from './tools.js';
export { ENOUGH, fewer, inputMost, readingLimit, roomLeft } from './cost.js';
export { readBefore, reading } from './answer.js';
export { conversation, GONE } from './conversation.js';
export { filesBytes, textBytes } from './bytes.js';
export { answeredSince, CONTEXT_UNKNOWN, filesWord, recordOf, talking } from './talk.js';
export { folded } from './fold.js';
export { createReading } from './host.js';
export { aboutText } from './read-text.js';
export { openText } from './blocks.js';
