// intervals.icu 直传：用个人 API Key 把 FIT 上传为活动（POST /api/v1/athlete/{id}/activities，multipart 字段 file）。
// 接口依据 https://intervals.icu/api/v1/docs 的 uploadActivity：201 = 新建，200 = 文件重复（按文件哈希去重）。
// API Key 单独存在本机 localStorage（不进设置，也不进 JSON 备份），只发往 intervals.icu。
import { t } from './i18n.js';

const API_BASE = 'https://intervals.icu/api/v1';
const CRED_KEY = 'velorealm.intervals';
export const INTERVALS_SETTINGS_URL = 'https://intervals.icu/settings';

/** 运动员 ID：留空用 "0"（即 API Key 的主人），也接受 i12345 或纯数字 */
export function normalizeAthleteId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '0';
  if (/^i?\d{1,12}$/i.test(s)) return s.toLowerCase();
  throw new Error(t`运动员 ID 格式不对：应类似 i12345，也可以留空`);
}

export function loadIntervalsCreds(storage = globalThis.localStorage) {
  try {
    const parsed = JSON.parse(storage?.getItem(CRED_KEY) || 'null');
    if (!parsed || typeof parsed.apiKey !== 'string' || !parsed.apiKey) return null;
    return { apiKey: parsed.apiKey, athleteId: normalizeAthleteId(parsed.athleteId) };
  } catch {
    return null;
  }
}

export function saveIntervalsCreds({ apiKey, athleteId } = {}, storage = globalThis.localStorage) {
  const key = String(apiKey ?? '').trim();
  if (!key) throw new Error(t`请填写 intervals.icu 的 API Key`);
  if (!/^[\x21-\x7e]{8,128}$/.test(key)) throw new Error(t`API Key 格式不对：请从 intervals.icu 设置页完整复制`);
  const creds = { apiKey: key, athleteId: normalizeAthleteId(athleteId) };
  storage.setItem(CRED_KEY, JSON.stringify(creds));
  return creds;
}

export function clearIntervalsCreds(storage = globalThis.localStorage) {
  try { storage?.removeItem(CRED_KEY); } catch { /* 读写不了本机存储时无可清理 */ }
}

const authHeader = (apiKey) => `Basic ${btoa(`API_KEY:${apiKey}`)}`;

/** 组装上传请求（纯函数，便于测试） */
export function buildIntervalsUpload({ apiKey, athleteId = '0', bytes, filename = 'ride.fit', name, description, externalId }) {
  const q = new URLSearchParams();
  if (name) q.set('name', String(name).slice(0, 120));
  if (description) q.set('description', String(description).slice(0, 1000));
  if (externalId) q.set('external_id', String(externalId).slice(0, 200));
  q.set('device_name', 'VeloRealm');
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'application/octet-stream' }), filename);
  return {
    url: `${API_BASE}/athlete/${encodeURIComponent(normalizeAthleteId(athleteId))}/activities?${q}`,
    init: { method: 'POST', headers: { Authorization: authHeader(apiKey), Accept: 'application/json' }, body },
  };
}

function firstActivityId(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.activities) ? data.activities : data ? [data] : [];
  for (const item of list) {
    const id = item?.id ?? item?.activity_id;
    if (typeof id === 'string' && /^[\w-]{1,40}$/.test(id)) return id;
    if (Number.isFinite(id)) return String(id);
  }
  return null;
}

export const intervalsActivityUrl = (id) => (id ? `https://intervals.icu/activities/${encodeURIComponent(id)}` : null);

/**
 * 上传 FIT。返回 { ok: true, status: 'created' | 'duplicate', activityId, url }
 * 或 { ok: false, code: 'auth' | 'timeout' | 'network' | 'http', error }。
 */
export async function uploadToIntervals(opts, { fetch: fetchFn = globalThis.fetch, timeoutMs = 30000 } = {}) {
  if (!opts?.apiKey) return { ok: false, code: 'auth', error: t`还没有填写 intervals.icu 的 API Key` };
  if (!(opts.bytes?.byteLength > 0)) return { ok: false, code: 'http', error: t`没有可上传的 FIT 数据` };
  let req;
  try { req = buildIntervalsUpload(opts); } catch (e) { return { ok: false, code: 'auth', error: e.message }; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetchFn(req.url, { ...req.init, signal: ac.signal });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, code: 'auth', error: t`intervals.icu 拒绝了这个 API Key（HTTP ${resp.status}），请检查 Key 与运动员 ID` };
    }
    if (resp.status !== 200 && resp.status !== 201) {
      return { ok: false, code: 'http', error: t`intervals.icu 返回 HTTP ${resp.status}，上传未完成` };
    }
    const data = await resp.json().catch(() => null);
    const activityId = firstActivityId(data);
    return { ok: true, status: resp.status === 201 ? 'created' : 'duplicate', activityId, url: intervalsActivityUrl(activityId) };
  } catch (e) {
    if (e?.name === 'AbortError') return { ok: false, code: 'timeout', error: t`连接 intervals.icu 超时，结果未知；该平台按文件去重，可放心重试` };
    return { ok: false, code: 'network', error: t`无法连接 intervals.icu：${e?.message || e}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 保存 Key 前先验证：读取 Key 主人的运动员资料。返回 { ok, name, athleteId } 或 { ok: false, code, error } */
export async function verifyIntervalsKey({ apiKey, athleteId = '0' }, { fetch: fetchFn = globalThis.fetch, timeoutMs = 15000 } = {}) {
  let id;
  try { id = normalizeAthleteId(athleteId); } catch (e) { return { ok: false, code: 'auth', error: e.message }; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetchFn(`${API_BASE}/athlete/${encodeURIComponent(id)}`, {
      headers: { Authorization: authHeader(apiKey), Accept: 'application/json' }, signal: ac.signal,
    });
    if (resp.status === 401 || resp.status === 403) {
      return { ok: false, code: 'auth', error: t`intervals.icu 拒绝了这个 API Key（HTTP ${resp.status}），请检查 Key 与运动员 ID` };
    }
    if (!resp.ok) return { ok: false, code: 'http', error: t`intervals.icu 返回 HTTP ${resp.status}，无法验证 API Key` };
    const data = await resp.json().catch(() => null);
    return { ok: true, name: typeof data?.name === 'string' ? data.name : '', athleteId: typeof data?.id === 'string' ? data.id : id };
  } catch (e) {
    if (e?.name === 'AbortError') return { ok: false, code: 'timeout', error: t`连接 intervals.icu 超时，请检查网络后重试` };
    return { ok: false, code: 'network', error: t`无法连接 intervals.icu：${e?.message || e}` };
  } finally {
    clearTimeout(timer);
  }
}
