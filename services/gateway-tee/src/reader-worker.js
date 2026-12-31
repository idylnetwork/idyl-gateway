// R-WL4 (2026-12-31). A page is taken apart here, in a thread of its own with its own memory and time, and without the gateway's environment.
import { parentPort, workerData } from 'node:worker_threads';
import { readPage } from '../../../packages/page-text/src/index.js';

parentPort.postMessage(readPage(workerData));
