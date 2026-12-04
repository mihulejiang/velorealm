// 骑行进度存档：IndexedDB 单条记录，意外关闭后恢复用。
const DB = 'velorealm', STORE = 'kv', KEY = 'currentRide';

let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const saveRide = (snap) => tx('readwrite', (s) => s.put(snap, KEY));
export const loadRide = () => tx('readonly', (s) => s.get(KEY));
export const clearRide = () => tx('readwrite', (s) => s.delete(KEY));
