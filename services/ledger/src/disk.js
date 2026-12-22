// Versioned state on the gateway's encrypted disk (R-G3.2, R-G3.4). Three files:
//   writer.json     this VM's writer key (the anchor's writer_pub names the current epoch's holder)
//   pending.json    version n+1, written and fsynced before the anchor is asked
//   committed.json  the last version the anchor recorded
// Each version file is { epoch, n, hash, state } where hash = sha256(state) and state is the canonical JSON text.
// Every write: temp file, fsync, rename, fsync the directory. A file whose hash does not match its state is
// corrupt: reading it throws, and the gateway does not serve (fail closed).
import fs from 'node:fs';
import path from 'node:path';
import { sha256hex } from './canonical.js';

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* directory fsync not supported here */
  }
}

export function writeFileDurable(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

export class VersionedDisk {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.tmp')) fs.rmSync(path.join(dir, name), { force: true });
  }

  #file(name) {
    return path.join(this.dir, `${name}.json`);
  }

  readWriter() {
    try {
      const w = JSON.parse(fs.readFileSync(this.#file('writer'), 'utf8'));
      if (typeof w?.seed !== 'string' || typeof w?.pub !== 'string') throw new Error('bad writer file');
      return w;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  writeWriter(w) {
    writeFileDurable(this.#file('writer'), JSON.stringify({ seed: w.seed, pub: w.pub }));
  }

  /** @returns {{epoch:number,n:number,hash:string,state:string}|null} */
  read(kind) {
    let text;
    try {
      text = fs.readFileSync(this.#file(kind), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    const v = JSON.parse(text);
    if (!Number.isSafeInteger(v?.n) || typeof v.state !== 'string' || sha256hex(v.state) !== v.hash) {
      throw new Error(`${kind} state file is corrupt`);
    }
    return v;
  }

  writePending(v) {
    writeFileDurable(this.#file('pending'), JSON.stringify(v));
  }

  commitPending() {
    fs.renameSync(this.#file('pending'), this.#file('committed'));
    fsyncDir(this.dir);
  }

  discardPending() {
    fs.rmSync(this.#file('pending'), { force: true });
    fsyncDir(this.dir);
  }
}
