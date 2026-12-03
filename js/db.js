// IndexedDB 保存（データは端末内のみ）
const DB_NAME = 'ibiki-db';
let dbp;
function open() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('sessions', { keyPath: 'id' });
        const c = db.createObjectStore('clips', { keyPath: 'id' });
        c.createIndex('sessionId', 'sessionId');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function store(name, mode = 'readonly') { return (await open()).transaction(name, mode).objectStore(name); }

export const db = {
  async putSession(s) { return req((await store('sessions', 'readwrite')).put(s)); },
  async getSession(id) { return req((await store('sessions')).get(id)); },
  async allSessions() {
    const all = await req((await store('sessions')).getAll());
    return all.sort((a, b) => b.start - a.start);
  },
  async deleteSession(id) {
    await this.deleteClipsOf(id);
    return req((await store('sessions', 'readwrite')).delete(id));
  },
  async putClip(c) { return req((await store('clips', 'readwrite')).put(c)); },
  async getClip(id) { return req((await store('clips')).get(id)); },
  async deleteClip(id) { return req((await store('clips', 'readwrite')).delete(id)); },
  async clipsOf(sessionId) {
    const s = await store('clips');
    const list = await req(s.index('sessionId').getAll(sessionId));
    return list.sort((a, b) => a.start - b.start);
  },
  async deleteClipsOf(sessionId) {
    const list = await this.clipsOf(sessionId);
    const s = await store('clips', 'readwrite');
    await Promise.all(list.map((c) => req(s.delete(c.id))));
  },
  async clear() {
    const d = await open();
    await Promise.all(['sessions', 'clips'].map((n) => req(d.transaction(n, 'readwrite').objectStore(n).clear())));
  },
};
