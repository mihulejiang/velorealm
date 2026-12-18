// 本地存储（IndexedDB）：
//   kv     — 进行中骑行的存档（意外关闭后恢复）
//   rides  — 已完成骑行的历史（个人最好、幽灵骑手、重新导出）
//   routes — 用户导入的路线（GPX 生成）
//   workouts — 用户课表（自建、导入）
//   plans  — 训练计划（某天安排某个课表），按日期建索引
import { t } from './i18n.js';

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
    req.onerror = () => { dbp = null; reject(req.error); };
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const txn = d.transaction(store, mode);
    const req = fn(txn.objectStore(store));
    txn.oncomplete = () => resolve(req?.result);
    txn.onerror = () => reject(txn.error || req?.error || new Error(t`本地存储操作失败`));
    txn.onabort = () => reject(txn.error || new Error(t`本地存储事务已中止`));
  });
}

export const saveRide = (snap) => changeRide(async (rides, kv) => {
  const id = snapshotId(snap);
  const [current, committed, deleted] = await Promise.all([
    readRequest(kv.get(KEY)), readRequest(rides.getKey(id)), readRequest(kv.get(`deleted:${id}`)),
  ]);
  if (committed || deleted || (current && current.startWall > snap.startWall)) return;
  if (snapshotId(current) === id && (current.finished || current.elapsed > snap.elapsed)) return;
  kv.put(snap, KEY);
});
export const loadRide = () => tx('kv', 'readonly', (s) => s.get(KEY));
function readRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const snapshotId = (snap) => snap?.startWall ? `${snap.routeId}|${snap.startWall}` : null;
export const getHistory = (id) => tx('rides', 'readonly', (s) => s.get(id));

// IndexedDB serializes the identity checks and writes across all tabs of this origin.
async function changeRide(change) {
  const database = await db();
  const txn = database.transaction(['rides', 'kv'], 'readwrite');
  const done = new Promise((resolve, reject) => {
    txn.oncomplete = resolve;
    txn.onabort = () => reject(txn.error || new Error(t`骑行存储事务已中止`));
  });
  let result;
  try {
    result = await change(txn.objectStore('rides'), txn.objectStore('kv'));
  } catch (error) {
    try { txn.abort(); } catch { /* Already aborted. */ }
    await done.catch(() => {});
    throw error;
  }
  await done;
  return result;
}

export const clearRide = (expected) => changeRide(async (_rides, kv) => {
  if (!expected || snapshotId(await readRequest(kv.get(KEY))) === snapshotId(expected)) kv.delete(KEY);
});

function storeFinish(snap, rec, checkpoint) {
  return changeRide(async (rides, kv) => {
    const [current, stored, deleted] = await Promise.all([
      readRequest(kv.get(KEY)), readRequest(rides.get(rec.id)), readRequest(kv.get(`deleted:${rec.id}`)),
    ]);
    if (!stored && deleted) return { deleted: true };
    const ownsSlot = current ? snapshotId(current) === rec.id : !stored;
    if (checkpoint) {
      if (ownsSlot && !stored) kv.put({ ...snap, pendingHistory: true }, KEY);
      return { staged: ownsSlot && !stored };
    }
    if (!stored) rides.put(rec);
    if (ownsSlot && (!stored || current?.pendingHistory)) kv.put({ ...snap, finishedRecord: stored ?? rec }, KEY);
    return { record: stored ?? rec };
  });
}

export const stageFinishedRide = (snap) => storeFinish(snap, snap.finishedRecord, true);
export const saveFinishedRide = (snap, rec) => storeFinish(snap, rec, false);
/** 原地更新已保存骑行记录的元数据（标题/备注/RPE/VeloTrace ID），遵守删除墓碑不复活已删记录，并同步更新未清完赛快照 */
export const updateHistoryRecord = (id, patch) => changeRide(async (rides, kv) => {
  const [stored, deleted, current] = await Promise.all([
    readRequest(rides.get(id)), readRequest(kv.get(`deleted:${id}`)), readRequest(kv.get(KEY)),
  ]);
  if (!stored || deleted) return null;
  const updated = { ...stored };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) delete updated[k];
    else updated[k] = v;
  }
  rides.put(updated);
  if (snapshotId(current) === id && current.finishedRecord) {
    kv.put({ ...current, finishedRecord: updated }, KEY);
  }
  return updated;
});
export const listHistory = () => tx('rides', 'readonly', (s) => s.getAll());
export const historyForRoute = (routeId) => tx('rides', 'readonly', (s) => s.index('routeId').getAll(routeId));
export const deleteHistory = (id) => changeRide(async (rides, kv) => {
  rides.delete(id);
  kv.put(true, `deleted:${id}`); // A delayed retry in another tab must respect this deletion.
  if (snapshotId(await readRequest(kv.get(KEY))) === id) kv.delete(KEY);
});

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

const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WORKOUT_KINDS = new Set(['fixed', 'range', 'ramp', 'free']);
const BASEMAP_IDS = new Set(['satellite', 'topo', 'dark']);
const CAMERA_MODES = new Set(['first-person', 'chase', 'overhead', 'free']);
const VIEW_MODES = new Set(['map', 'scene3d']);
const PACER_MODES = new Set(['off', 'pb', 'wkg']);
const CONTROL_MODES = new Set(['sim', 'erg', 'res']);

function isValidRouteItem(r) {
  if (!isPlainObj(r) || !isNonEmptyStr(r.id) || !isNonEmptyStr(r.name)) return false;
  if (!isPlainObj(r.points) || !Array.isArray(r.points.fields) || !Array.isArray(r.points.data) || r.points.data.length < 2) return false;
  const required = ['d', 'lat', 'lon', 'ele', 'grade'];
  const idxs = required.map((k) => r.points.fields.indexOf(k));
  if (idxs.some((i) => i < 0)) return false;
  for (const row of r.points.data) {
    if (!Array.isArray(row)) return false;
    for (const i of idxs) if (!Number.isFinite(row[i])) return false;
  }
  if (!isPlainObj(r.summary) || !(r.summary.length_m > 0) || !Number.isFinite(r.summary.gain_m)) return false;
  return true;
}

function isValidWorkoutItem(w) {
  if (!isPlainObj(w) || !isNonEmptyStr(w.id) || !isNonEmptyStr(w.name)) return false;
  if (!Array.isArray(w.steps) || !w.steps.length) return false;
  return w.steps.every((s) => isPlainObj(s) && Number.isFinite(s.dur) && s.dur > 0 && WORKOUT_KINDS.has(s.kind)
    && (s.kind === 'free' || (Number.isFinite(s.a) && Number.isFinite(s.b))));
}

function isValidPlanItem(p) {
  if (!isPlainObj(p) || !isNonEmptyStr(p.id) || typeof p.date !== 'string' || !ISO_DATE_RE.test(p.date) || !isNonEmptyStr(p.workoutId)) return false;
  if (p.note != null && typeof p.note !== 'string') return false;
  if (p.skipped != null && typeof p.skipped !== 'boolean') return false;
  if (p.linkedRideId != null && typeof p.linkedRideId !== 'string') return false;
  return true;
}

function isValidRideWorkout(wk) {
  if (!isPlainObj(wk) || typeof wk.name !== 'string') return false;
  if (wk.scale != null && !Number.isFinite(wk.scale)) return false;
  if (!Array.isArray(wk.steps)) return false;
  return wk.steps.every((s) => {
    if (!isPlainObj(s)) return false;
    if (s.label != null && typeof s.label !== 'string') return false;
    if (s.dur != null && (!Number.isFinite(s.dur) || s.dur < 0)) return false;
    if (s.watts == null) return true;
    return Array.isArray(s.watts) && s.watts.length === 2 && Number.isFinite(s.watts[0]) && Number.isFinite(s.watts[1]);
  });
}

function isValidRideAthlete(a) {
  if (!isPlainObj(a)) return false;
  for (const k of ['riderKg', 'lthr', 'maxHr', 'restHr', 'wPrimeKj']) {
    if (a[k] != null && !Number.isFinite(a[k])) return false;
  }
  return true;
}

function isValidRideItem(r) {
  if (!isPlainObj(r) || !isNonEmptyStr(r.id) || !isNonEmptyStr(r.routeId) || !isNonEmptyStr(r.routeName)) return false;
  if (typeof r.startWall !== 'string' || Number.isNaN(Date.parse(r.startWall))) return false;
  if (!Number.isFinite(r.elapsed) || r.elapsed < 0 || !Number.isFinite(r.dist) || r.dist < 0) return false;
  if (r.wallElapsed != null && (!Number.isFinite(r.wallElapsed) || r.wallElapsed < 0)) return false;
  if (r.utcOffsetMinutes != null && (!Number.isFinite(r.utcOffsetMinutes) || Math.abs(r.utcOffsetMinutes) > 840)) return false;
  if (r.title != null && typeof r.title !== 'string') return false;
  if (r.note != null && typeof r.note !== 'string') return false;
  if (r.rpe != null && (!Number.isInteger(r.rpe) || r.rpe < 1 || r.rpe > 10)) return false;
  if (r.velotraceActivityId != null && typeof r.velotraceActivityId !== 'string') return false;
  if (r.ftp != null && (!Number.isFinite(r.ftp) || r.ftp <= 0 || r.ftp > 2000)) return false;
  if (r.workout != null && !isValidRideWorkout(r.workout)) return false;
  if (r.athlete != null && !isValidRideAthlete(r.athlete)) return false;
  if (!Array.isArray(r.samples)) return false;
  return r.samples.every((s) => isPlainObj(s) && Number.isFinite(s.t) && Number.isFinite(s.d) && Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.ele));
}

function sanitizeSettings(raw) {
  if (!isPlainObj(raw)) return null;
  const out = {};
  const num = (k, lo, hi) => { if (Number.isFinite(raw[k])) out[k] = Math.max(lo, Math.min(hi, raw[k])); };
  const optNum = (k, lo, hi) => {
    if (raw[k] === null) out[k] = null;
    else if (Number.isFinite(raw[k])) out[k] = Math.max(lo, Math.min(hi, raw[k]));
  };
  const bool = (k) => { if (typeof raw[k] === 'boolean') out[k] = raw[k]; };
  num('difficulty', 0, 100);
  num('descent', 0, 100);
  num('riderKg', 30, 150);
  num('bikeKg', 3, 30);
  num('ftp', 50, 600);
  bool('autoPause');
  bool('ghost');
  bool('powerSmooth');
  bool('audio');
  num('audioVolume', 0, 100);
  bool('voice');
  bool('advHud');
  bool('terrain');
  if (typeof raw.basemap === 'string' && BASEMAP_IDS.has(raw.basemap)) out.basemap = raw.basemap;
  if (typeof raw.camera === 'string' && CAMERA_MODES.has(raw.camera)) out.camera = raw.camera;
  if (typeof raw.view === 'string' && VIEW_MODES.has(raw.view)) out.view = raw.view;
  if (typeof raw.pacerMode === 'string' && PACER_MODES.has(raw.pacerMode)) out.pacerMode = raw.pacerMode;
  num('pacerWkg', 0.5, 8);
  if (typeof raw.controlMode === 'string' && CONTROL_MODES.has(raw.controlMode)) out.controlMode = raw.controlMode;
  num('resistancePct', 0, 100);
  num('ergManualWatts', 50, 1000);
  if (typeof raw.workout === 'string') out.workout = raw.workout;
  if (raw.routeId === null || isNonEmptyStr(raw.routeId)) out.routeId = raw.routeId;
  if (isPlainObj(raw.devices)) {
    const devs = {};
    for (const k of ['ftms', 'hr', 'pm', 'csc']) {
      const d = raw.devices[k];
      if (isPlainObj(d) && (isNonEmptyStr(d.id) || isNonEmptyStr(d.name))) {
        devs[k] = { id: isNonEmptyStr(d.id) ? d.id.slice(0, 128) : '', name: isNonEmptyStr(d.name) ? d.name.slice(0, 80) : '' };
      }
    }
    if (Object.keys(devs).length) out.devices = devs;
  }
  if (isPlainObj(raw.laps)) {
    const laps = {};
    for (const [k, v] of Object.entries(raw.laps)) {
      if (isNonEmptyStr(k) && Number.isFinite(v)) laps[k] = Math.max(1, Math.min(20, Math.round(v)));
    }
    out.laps = laps;
  }
  if (Array.isArray(raw.ftpHistory)) {
    out.ftpHistory = raw.ftpHistory
      .filter((h) => isPlainObj(h) && typeof h.date === 'string' && ISO_DATE_RE.test(h.date) && Number.isFinite(h.ftp) && h.ftp >= 50 && h.ftp <= 600)
      .map((h) => ({ date: h.date, ftp: Math.round(h.ftp) }));
  }
  optNum('lthr', 100, 220);
  optNum('maxHr', 120, 230);
  optNum('restHr', 30, 100);
  optNum('wPrimeKj', 5, 40);
  return Object.keys(out).length ? out : null;
}

/** 校验并清洗整库备份（纯函数，便于预览与单元测试；过滤畸形条目，防止损坏启动流程） */
export function validateBackup(data) {
  if (!isPlainObj(data) || data.schema !== 'velorealm.backup/1') throw new Error(t`不是有效的 VeloRealm 备份文件`);
  const filterList = (key, check) => {
    const val = data[key];
    if (val == null) return { valid: [], skipped: 0 };
    if (!Array.isArray(val)) throw new Error(t`备份字段 ${key} 格式无效（应为数组）`);
    const valid = [];
    let skipped = 0;
    for (const item of val) {
      if (check(item)) valid.push(item);
      else skipped++;
    }
    return { valid, skipped };
  };
  const rides = filterList('rides', isValidRideItem);
  const routes = filterList('routes', isValidRouteItem);
  const workouts = filterList('workouts', isValidWorkoutItem);
  const plans = filterList('plans', isValidPlanItem);
  if (data.settings != null && !isPlainObj(data.settings)) throw new Error(t`备份字段 settings 格式无效`);
  const settings = sanitizeSettings(data.settings);
  return {
    rides: rides.valid,
    routes: routes.valid,
    workouts: workouts.valid,
    plans: plans.valid,
    settings,
    skipped: { rides: rides.skipped, routes: routes.skipped, workouts: workouts.skipped, plans: plans.skipped },
  };
}

/** 合并导入整库备份（按 id 覆盖同项，不删原有其它记录） */
export async function importBackup(data) {
  const clean = validateBackup(data);
  const putMany = async (storeName, arr) => {
    if (!arr.length) return 0;
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(storeName, 'readwrite');
      const s = t.objectStore(storeName);
      for (const item of arr) s.put(item);
      t.oncomplete = () => resolve(arr.length);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  const [rides, routes, workouts, plans] = await Promise.all([
    putMany('rides', clean.rides),
    putMany('routes', clean.routes),
    putMany('workouts', clean.workouts),
    putMany('plans', clean.plans),
  ]);
  return { rides, routes, workouts, plans, skipped: clean.skipped, settings: clean.settings };
}
