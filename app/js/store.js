// 本地存储（IndexedDB）：
//   kv     — 进行中骑行的存档（意外关闭后恢复）
//   rides  — 已完成骑行的历史（个人最好、幽灵骑手、重新导出）
//   routes — 用户导入的路线（GPX 生成）
const DB = 'velorealm', VERSION = 2, KEY = 'currentRide';

let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('rides')) d.createObjectStore('rides', { keyPath: 'id' }).createIndex('routeId', 'routeId');
      if (!d.objectStoreNames.contains('routes')) d.createObjectStore('routes', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const saveRide = (snap) => tx('kv', 'readwrite', (s) => s.put(snap, KEY));
export const loadRide = () => tx('kv', 'readonly', (s) => s.get(KEY));
export const clearRide = () => tx('kv', 'readwrite', (s) => s.delete(KEY));

export const putHistory = (rec) => tx('rides', 'readwrite', (s) => s.put(rec));
export const listHistory = () => tx('rides', 'readonly', (s) => s.getAll());
export const historyForRoute = (routeId) => tx('rides', 'readonly', (s) => s.index('routeId').getAll(routeId));
export const deleteHistory = (id) => tx('rides', 'readwrite', (s) => s.delete(id));

export const putRoute = (json) => tx('routes', 'readwrite', (s) => s.put(json));
export const listRoutes = () => tx('routes', 'readonly', (s) => s.getAll());
export const deleteRoute = (id) => tx('routes', 'readwrite', (s) => s.delete(id));
