import './before-pdf.js';
import * as worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
export { getDocument, PDFDataRangeTransport, PasswordException } from 'pdfjs-dist/legacy/build/pdf.min.mjs';
globalThis.pdfjsWorker = worker; // read in the same thread: the whole reader is in a worker or process of its own already
