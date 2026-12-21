// "dir" backend: the remote is just a folder. Useful when that folder is itself
// synced by something else (Syncthing, Dropbox, a mounted NAS), and for tests.

import { promises as fs } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

const etagOf = (st) => `${st.size}-${Math.round(st.mtimeMs)}`;

export class DirBackend {
  constructor({ path }) {
    if (!path) throw new Error('dir backend needs a path');
    this.root = path;
  }

  describe() {
    return `directory ${this.root}`;
  }

  file(key) {
    if (key.split('/').includes('..')) throw new Error(`unsafe key: ${key}`);
    return join(this.root, ...key.split('/'));
  }

  async list(prefix, { shallow = false } = {}) {
    const out = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (e.code === 'ENOENT') return;
        throw e;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!shallow) await walk(full);
        }
        else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          const key = full.slice(this.root.length + 1).split(sep).join('/');
          if (!key.startsWith(prefix)) continue;
          const st = await fs.stat(full);
          out.push({ key, size: st.size, etag: etagOf(st), lastModified: st.mtime });
        }
      }
    };
    // Start from the deepest directory the prefix names, so listing stays cheap.
    const base = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
    await walk(base ? this.file(base) : this.root);
    return out;
  }

  async get(key) {
    try {
      const buf = await fs.readFile(this.file(key));
      buf.etag = etagOf(await fs.stat(this.file(key)));
      return buf;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async put(key, buffer, _contentType, { ifMatch, ifNoneMatch } = {}) {
    const file = this.file(key);
    if (ifMatch || ifNoneMatch) {
      let current = null;
      try {
        current = etagOf(await fs.stat(file));
      } catch {}
      if ((ifNoneMatch && current) || (ifMatch && current !== ifMatch)) {
        throw Object.assign(new Error(`PUT ${key} refused: it changed since it was read`), { conflict: true });
      }
    }
    await fs.mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, file);
    return { etag: etagOf(await fs.stat(file)) };
  }

  async del(key) {
    await fs.rm(this.file(key), { force: true });
  }
}
