// 本地存储（IndexedDB）：
//   kv     — 进行中骑行的存档（意外关闭后恢复）
//   rides  — 已完成骑行的历史（个人最好、幽灵骑手、重新导出）
//   routes — 用户导入的路线（GPX 生成）
//   workouts — 用户课表（自建、导入）
//   plans  — 训练计划（某天安排某个课表），按日期建索引
const DB = 'velorealm', VERSION = 3, KEY = 'currentRide';

let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('rides')) d.createObjectStore('rides', { keyPath: 'id' }).createIndex('routeId', 'routeId');
      if (!d.objectStoreNames.contains('routes')) d.createObjectStore('routes', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('workouts')) d.createObjectStore('workouts', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('plans')) d.createObjectStore('plans', { keyPath: 'id' }).createIndex('date', 'date');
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

export const putWorkout = (w) => tx('workouts', 'readwrite', (s) => s.put(w));
export const listWorkouts = () => tx('workouts', 'readonly', (s) => s.getAll());
export const deleteWorkout = (id) => tx('workouts', 'readwrite', (s) => s.delete(id));

export const putPlan = (p) => tx('plans', 'readwrite', (s) => s.put(p));
export const listPlans = () => tx('plans', 'readonly', (s) => s.getAll());
export const plansBetween = (from, to) => tx('plans', 'readonly', (s) => s.index('date').getAll(IDBKeyRange.bound(from, to)));
export const deletePlan = (id) => tx('plans', 'readwrite', (s) => s.delete(id));

/** 导出整库备份（历史骑行、导入路线、用户课表、训练计划与设置），用于换端或重装恢复 */
export async function exportBackup(settings) {
  const [rides, routes, workouts, plans] = await Promise.all([listHistory(), listRoutes(), listWorkouts(), listPlans()]);
  return { schema: 'velorealm.backup/1', exportedAt: new Date().toISOString(), settings, rides, routes, workouts, plans };
}

/** 合并导入整库备份（按 id 覆盖同项，不删原有其它记录） */
export async function importBackup(data) {
  if (data?.schema !== 'velorealm.backup/1') throw new Error('不是有效的 VeloRealm 备份文件');
  const putMany = async (storeName, items) => {
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) return 0;
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(storeName, 'readwrite');
      const s = t.objectStore(storeName);
      let n = 0;
      for (const item of arr) if (item && item.id) { s.put(item); n++; }
      t.oncomplete = () => resolve(n);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  const [rides, routes, workouts, plans] = await Promise.all([
    putMany('rides', data.rides),
    putMany('routes', data.routes),
    putMany('workouts', data.workouts),
    putMany('plans', data.plans),
  ]);
  return { rides, routes, workouts, plans, settings: data.settings && typeof data.settings === 'object' ? data.settings : null };
}
