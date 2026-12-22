// Durable single-record store for the anchor: write temp, fsync, rename, fsync the directory. The answer to a
// checkpoint is sent only after this returns, so a recorded version survives an anchor crash.
import fs from 'node:fs';
import path from 'node:path';

export class FileStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'anchor.json');
  }

  read() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.dir)) if (name.endsWith('.tmp')) fs.rmSync(path.join(this.dir, name), { force: true });
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e; // a corrupt anchor file is never replaced by an empty head: fail closed, humans recover (R-G3.8)
    }
  }

  write(record) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    try {
      const dfd = fs.openSync(this.dir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      /* directory fsync unsupported here */
    }
  }
}

/** In-memory store for tests. */
export class MemoryStore {
  constructor(record = null) {
    this.record = record;
  }
  read() {
    return this.record && structuredClone(this.record);
  }
  write(record) {
    this.record = structuredClone(record);
  }
}
