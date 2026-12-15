// 路线沿线离线底图与 Terrarium DEM 瓦片缓存（独立 IndexedDB 库 velorealm-tiles）。
// 支持白名单路径校验、单事务原子合并 routeIds、配额不足显式中止、断网高缩放级祖先瓦片裁剪放大回退，
// 以及纯坐标/缓存编排函数（可在 Node 中以内存后端做完整单元测试）。
import { t } from './i18n.js';

export const TILE_DB_NAME = 'velorealm-tiles';
export const TILE_DB_VERSION = 1;
export const VELOTILE_PREFIX = 'velotile://';
export const TERRARIUM_URL_TEMPLATE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const DEFAULT_BASEMAP_ZOOMS = [12, 13, 14, 15];
export const DEFAULT_DEM_ZOOMS = [11, 12, 13, 14];

const ALLOWED_TILE_PREFIXES = new Map([
  ['server.arcgisonline.com', '/ArcGIS/rest/services/'],
  ['s3.amazonaws.com', '/elevation-tiles-prod/terrarium/'],
]);

const isQuotaError = (err) => !!err && (
  err.name === 'QuotaExceededError'
  || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  || err.code === 22
  || err.code === 1014
);

/** 经纬度转 Web Mercator 瓦片坐标（z, x, y） */
export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, Number(lat) || 0));
  const rad = (clampedLat * Math.PI) / 180;
  const x = Math.max(0, Math.min(n - 1, Math.floor((((Number(lon) || 0) + 180) / 360) * n)));
  const y = Math.max(0, Math.min(n - 1, Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n)));
  return { z, x, y };
}

/** 从点数组或路线 JSON 提取 [{lat, lon}] */
function normalizeRoutePoints(input) {
  if (Array.isArray(input)) {
    return input.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
  }
  if (input?.points?.fields && Array.isArray(input.points.data)) {
    const iLat = input.points.fields.indexOf('lat');
    const iLon = input.points.fields.indexOf('lon');
    if (iLat < 0 || iLon < 0) return [];
    return input.points.data
      .map((row) => ({ lat: row[iLat], lon: row[iLon] }))
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  }
  return [];
}

/**
 * 规划单条路线沿线走廊覆盖的去重瓦片坐标列表，并标注是否触发 maxTiles 截断及完整覆盖的最高层级。
 */
export function planRouteTiles(pointsOrRoute, zooms = DEFAULT_BASEMAP_ZOOMS, { padTiles = 1, maxTiles = 600 } = {}) {
  const pts = normalizeRoutePoints(pointsOrRoute);
  if (!pts.length) return { tiles: [], truncated: false, maxZoomCovered: null };
  const sortedZooms = [...new Set(zooms.map((z) => Math.round(z)).filter((z) => z >= 0 && z <= 18))].sort((a, b) => a - b);
  const seen = new Set();
  const out = [];
  const cap = Math.max(1, Math.round(maxTiles));
  let truncated = false;
  let maxZoomCovered = null;

  for (const z of sortedZooms) {
    const n = 2 ** z;
    const pad = Math.max(0, Math.min(2, Math.round(padTiles)));
    const stride = pts.length > 600 ? Math.max(1, Math.floor(pts.length / 400)) : 1;
    let zoomCompleted = true;
    for (let i = 0; i < pts.length; i += stride) {
      const { x, y } = lonLatToTile(pts[i].lon, pts[i].lat, z);
      for (let dx = -pad; dx <= pad; dx++) {
        for (let dy = -pad; dy <= pad; dy++) {
          const tx = Math.max(0, Math.min(n - 1, x + dx));
          const ty = Math.max(0, Math.min(n - 1, y + dy));
          const key = `${z}/${tx}/${ty}`;
          if (seen.has(key)) continue;
          if (out.length >= cap) {
            truncated = true;
            zoomCompleted = false;
            break;
          }
          seen.add(key);
          out.push({ z, x: tx, y: ty });
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (!truncated) {
      const last = pts[pts.length - 1];
      const { x, y } = lonLatToTile(last.lon, last.lat, z);
      const key = `${z}/${x}/${y}`;
      if (!seen.has(key)) {
        if (out.length >= cap) {
          truncated = true;
          zoomCompleted = false;
        } else {
          seen.add(key);
          out.push({ z, x, y });
        }
      }
    }
    if (zoomCompleted) maxZoomCovered = z;
    if (truncated) break;
  }
  return { tiles: out, truncated, maxZoomCovered };
}

/** 兼容便捷接口：仅返回沿线瓦片坐标数组 */
export function tilesAlongRoute(pointsOrRoute, zooms = DEFAULT_BASEMAP_ZOOMS, opts = {}) {
  return planRouteTiles(pointsOrRoute, zooms, opts).tiles;
}

/** 按模板展开瓦片 URL（兼容 Esri {z}/{y}/{x} 与 Terrarium {z}/{x}/{y}） */
export function expandTileUrl(template, { z, x, y }) {
  return String(template)
    .replaceAll('{z}', String(z))
    .replaceAll('{x}', String(x))
    .replaceAll('{y}', String(y));
}

/** 包装底图 / DEM 瓦片 URL 为 velotile:// 协议，便于 MapLibre addProtocol 拦截 */
export function toVeloTileUrl(realUrl) {
  const s = String(realUrl || '');
  return s.startsWith(VELOTILE_PREFIX) ? s : `${VELOTILE_PREFIX}${s}`;
}

/**
 * 解包并严格校验瓦片 URL：仅允许白名单 HTTPS 域名与路径前缀，禁止自定义端口与 URL 凭据。
 */
export function fromVeloTileUrl(veloUrl) {
  const s = String(veloUrl || '');
  const raw = s.startsWith(VELOTILE_PREFIX) ? s.slice(VELOTILE_PREFIX.length) : s;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const prefix = ALLOWED_TILE_PREFIXES.get(host);
  if (!prefix || !u.pathname.startsWith(prefix)) return null;
  return u.toString();
}

export const isAllowedTileUrl = (url) => fromVeloTileUrl(url) !== null;

/** 解析 Esri / Terrarium 瓦片 URL 中的 {z, x, y} 并提供同模板父瓦片 URL 构造器 */
export function parseTileUrlCoords(url) {
  const clean = fromVeloTileUrl(url);
  if (!clean) return null;
  const esri = /^(https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/.+\/MapServer\/tile\/)(\d+)\/(\d+)\/(\d+)$/i.exec(clean);
  if (esri) {
    return {
      kind: 'esri',
      z: Number(esri[2]),
      y: Number(esri[3]),
      x: Number(esri[4]),
      buildUrl: (nz, nx, ny) => `${esri[1]}${nz}/${ny}/${nx}`,
    };
  }
  const terr = /^(https:\/\/s3\.amazonaws\.com\/elevation-tiles-prod\/terrarium\/)(\d+)\/(\d+)\/(\d+)\.png$/i.exec(clean);
  if (terr) {
    return {
      kind: 'terrarium',
      z: Number(terr[2]),
      x: Number(terr[3]),
      y: Number(terr[4]),
      buildUrl: (nz, nx, ny) => `${terr[1]}${nz}/${nx}/${ny}.png`,
    };
  }
  return null;
}

/** 计算高层子瓦片 (z, x, y) 在祖先瓦片 parentZ（256×256）上的裁剪子区域 */
export function ancestorTileCrop(z, x, y, parentZ, tileSize = 256) {
  const dz = z - parentZ;
  if (!(dz > 0) || dz > 8) return null;
  const scale = 1 << dz;
  const px = x >> dz;
  const py = y >> dz;
  const sw = tileSize / scale;
  const sh = tileSize / scale;
  const sx = (x - (px << dz)) * sw;
  const sy = (y - (py << dz)) * sh;
  return { z: parentZ, x: px, y: py, dz, sx, sy, sw, sh, tileSize };
}

/** 浏览器环境将祖先瓦片裁剪并放大为 256×256 PNG ArrayBuffer（供断网高缩放级超缩放渲染） */
export async function cropTileImage(bytes, contentType, crop) {
  if (!bytes || !crop || typeof createImageBitmap !== 'function') return null;
  const blob = new Blob([bytes], { type: contentType || 'image/png' });
  let bmp = null;
  try {
    bmp = await createImageBitmap(blob);
    const size = crop.tileSize || 256;
    if (typeof OffscreenCanvas === 'function') {
      const cv = new OffscreenCanvas(size, size);
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bmp, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, size, size);
      const outBlob = await cv.convertToBlob({ type: 'image/png' });
      return outBlob.arrayBuffer();
    }
    if (typeof document !== 'undefined') {
      const cv = document.createElement('canvas');
      cv.width = size;
      cv.height = size;
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bmp, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, size, size);
      const outBlob = await new Promise((resolve) => cv.toBlob(resolve, 'image/png'));
      return outBlob ? outBlob.arrayBuffer() : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    try { bmp?.close?.(); } catch { /* ignore */ }
  }
}

/** 构造浏览器 IndexedDB 存储后端（支持连接关闭/版本变更自愈、单事务原子更新与游标统计） */
function createIndexedDbBackend() {
  let dbp = null;
  const open = () => {
    if (typeof indexedDB === 'undefined') return Promise.reject(new Error(t`IndexedDB 不可用`));
    dbp ||= new Promise((resolve, reject) => {
      const req = indexedDB.open(TILE_DB_NAME, TILE_DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('tiles')) d.createObjectStore('tiles', { keyPath: 'url' });
        if (!d.objectStoreNames.contains('routes')) d.createObjectStore('routes', { keyPath: 'routeId' });
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onclose = () => { dbp = null; };
        d.onversionchange = () => { try { d.close(); } catch { /* ignore */ } dbp = null; };
        resolve(d);
      };
      req.onerror = () => { dbp = null; reject(req.error); };
    });
    return dbp;
  };
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((resolve, reject) => {
      const txn = d.transaction(store, mode);
      let req;
      try { req = fn(txn.objectStore(store)); } catch (err) { reject(err); return; }
      txn.oncomplete = () => resolve(req?.result);
      txn.onerror = () => reject(txn.error || req?.error || new Error(t`瓦片缓存事务失败`));
      txn.onabort = () => reject(txn.error || new Error(t`瓦片缓存事务中止`));
    });
  };
  return {
    getTile: (url) => tx('tiles', 'readonly', (s) => s.get(url)),
    putTile: (rec) => tx('tiles', 'readwrite', (s) => s.put(rec)),
    putTileAtomic: async (url, buf, contentType, routeId) => {
      const d = await open();
      return new Promise((resolve, reject) => {
        const txn = d.transaction('tiles', 'readwrite');
        const s = txn.objectStore('tiles');
        const getReq = s.get(url);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          const routeIds = new Set(Array.isArray(existing?.routeIds) ? existing.routeIds : []);
          if (routeId) routeIds.add(routeId);
          s.put({
            url,
            bytes: buf,
            contentType,
            size: buf.byteLength,
            routeIds: [...routeIds],
            updatedAt: Date.now(),
          });
        };
        txn.oncomplete = () => resolve();
        txn.onerror = () => reject(txn.error || getReq.error || new Error(t`写入瓦片失败`));
        txn.onabort = () => reject(txn.error || new Error(t`写入瓦片事务中止`));
      });
    },
    attachRouteAtomic: async (url, routeId) => {
      if (!routeId) return;
      const d = await open();
      return new Promise((resolve, reject) => {
        const t = d.transaction('tiles', 'readwrite');
        const s = t.objectStore('tiles');
        const getReq = s.get(url);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          if (!existing) return;
          const routeIds = new Set(Array.isArray(existing.routeIds) ? existing.routeIds : []);
          if (routeIds.has(routeId)) return;
          routeIds.add(routeId);
          s.put({ ...existing, routeIds: [...routeIds] });
        };
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error || getReq.error);
        t.onabort = () => reject(t.error);
      });
    },
    detachRouteAtomic: async (url, routeId) => {
      const d = await open();
      return new Promise((resolve, reject) => {
        let removed = false;
        const t = d.transaction('tiles', 'readwrite');
        const s = t.objectStore('tiles');
        const getReq = s.get(url);
        getReq.onsuccess = () => {
          const tile = getReq.result;
          if (!tile) return;
          const remaining = (tile.routeIds || []).filter((id) => id !== routeId);
          if (!remaining.length) { s.delete(url); removed = true; }
          else s.put({ ...tile, routeIds: remaining });
        };
        t.oncomplete = () => resolve(removed);
        t.onerror = () => reject(t.error || getReq.error);
        t.onabort = () => reject(t.error);
      });
    },
    deleteTile: (url) => tx('tiles', 'readwrite', (s) => s.delete(url)),
    summarizeTiles: async () => {
      const d = await open();
      return new Promise((resolve, reject) => {
        let totalTiles = 0, totalBytes = 0;
        const t = d.transaction('tiles', 'readonly');
        const req = t.objectStore('tiles').openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          totalTiles++;
          totalBytes += cur.value?.size || cur.value?.bytes?.byteLength || 0;
          cur.continue();
        };
        t.oncomplete = () => resolve({ totalTiles, totalBytes });
        t.onerror = () => reject(t.error || req.error);
        t.onabort = () => reject(t.error);
      });
    },
    clearTiles: () => tx('tiles', 'readwrite', (s) => s.clear()),
    getRoute: (routeId) => tx('routes', 'readonly', (s) => s.get(routeId)),
    putRoute: (rec) => tx('routes', 'readwrite', (s) => s.put(rec)),
    deleteRoute: (routeId) => tx('routes', 'readwrite', (s) => s.delete(routeId)),
    listRoutes: () => tx('routes', 'readonly', (s) => s.getAll()),
    clearRoutes: () => tx('routes', 'readwrite', (s) => s.clear()),
  };
}

/** 构造内存存储后端（供单元测试或无 IndexedDB 环境使用，支持 maxBytes 模拟存储配额溢出） */
export function createMemoryTileBackend({ maxBytes = Infinity } = {}) {
  const tiles = new Map();
  const routes = new Map();
  const usedBytes = () => {
    let sum = 0;
    for (const t of tiles.values()) sum += t.size || t.bytes?.byteLength || 0;
    return sum;
  };
  const checkQuota = (url, nextSize) => {
    const prevSize = tiles.get(url)?.size || 0;
    if (usedBytes() - prevSize + nextSize > maxBytes) {
      const err = new Error('Quota exceeded');
      err.name = 'QuotaExceededError';
      throw err;
    }
  };
  return {
    async getTile(url) { return tiles.get(url) || null; },
    async putTile(rec) { checkQuota(rec.url, rec.size || rec.bytes?.byteLength || 0); tiles.set(rec.url, rec); },
    async putTileAtomic(url, buf, contentType, routeId) {
      checkQuota(url, buf.byteLength);
      const existing = tiles.get(url);
      const routeIds = new Set(Array.isArray(existing?.routeIds) ? existing.routeIds : []);
      if (routeId) routeIds.add(routeId);
      tiles.set(url, { url, bytes: buf, contentType, size: buf.byteLength, routeIds: [...routeIds], updatedAt: Date.now() });
    },
    async attachRouteAtomic(url, routeId) {
      const existing = tiles.get(url);
      if (!existing || !routeId) return;
      const routeIds = new Set(Array.isArray(existing.routeIds) ? existing.routeIds : []);
      routeIds.add(routeId);
      tiles.set(url, { ...existing, routeIds: [...routeIds] });
    },
    async detachRouteAtomic(url, routeId) {
      const tile = tiles.get(url);
      if (!tile) return false;
      const remaining = (tile.routeIds || []).filter((id) => id !== routeId);
      if (!remaining.length) { tiles.delete(url); return true; }
      tiles.set(url, { ...tile, routeIds: remaining });
      return false;
    },
    async deleteTile(url) { tiles.delete(url); },
    async summarizeTiles() {
      return { totalTiles: tiles.size, totalBytes: usedBytes() };
    },
    async clearTiles() { tiles.clear(); },
    async getRoute(routeId) { return routes.get(routeId) || null; },
    async putRoute(rec) { routes.set(rec.routeId, rec); },
    async deleteRoute(routeId) { routes.delete(routeId); },
    async listRoutes() { return [...routes.values()]; },
    async clearRoutes() { routes.clear(); },
  };
}

function toArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  if (ArrayBuffer.isView(bytes)) return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return new Uint8Array(bytes || []).buffer;
}

/** 创建可注入存储后端的瓦片缓存管理器 */
export function createTileCache(backend = createIndexedDbBackend()) {
  async function getTile(url) {
    try {
      const rec = await backend.getTile(url);
      if (!rec?.bytes) return null;
      return { bytes: toArrayBuffer(rec.bytes), contentType: rec.contentType || 'image/png', size: rec.size || rec.bytes.byteLength };
    } catch {
      return null;
    }
  }

  async function putTile(url, bytes, contentType = 'image/png', routeId = null, { throwOnError = false } = {}) {
    try {
      const buf = toArrayBuffer(bytes);
      if (typeof backend.putTileAtomic === 'function') {
        await backend.putTileAtomic(url, buf, contentType, routeId);
      } else {
        const existing = await backend.getTile(url).catch(() => null);
        const routeIds = new Set(Array.isArray(existing?.routeIds) ? existing.routeIds : []);
        if (routeId) routeIds.add(routeId);
        await backend.putTile({ url, bytes: buf, contentType, size: buf.byteLength, routeIds: [...routeIds], updatedAt: Date.now() });
      }
      return true;
    } catch (err) {
      if (throwOnError) throw err;
      return false;
    }
  }

  async function attachRouteToTile(url, routeId) {
    if (!routeId) return;
    try {
      if (typeof backend.attachRouteAtomic === 'function') {
        await backend.attachRouteAtomic(url, routeId);
        return;
      }
      const existing = await backend.getTile(url);
      if (!existing) return;
      const routeIds = new Set(Array.isArray(existing.routeIds) ? existing.routeIds : []);
      if (routeIds.has(routeId)) return;
      routeIds.add(routeId);
      await backend.putTile({ ...existing, routeIds: [...routeIds] });
    } catch { /* ignore */ }
  }

  /** 查找高层瓦片对应的已缓存祖先瓦片（用于断网时高缩放镜头超缩放兜底） */
  async function findCachedAncestorTile(url, { minZ = 10, maxDeltaZ = 5 } = {}) {
    const parsed = parseTileUrlCoords(url);
    if (!parsed) return null;
    const stopZ = Math.max(minZ, parsed.z - maxDeltaZ);
    for (let pz = parsed.z - 1; pz >= stopZ; pz--) {
      const crop = ancestorTileCrop(parsed.z, parsed.x, parsed.y, pz);
      if (!crop) continue;
      const parentUrl = parsed.buildUrl(crop.z, crop.x, crop.y);
      const hit = await getTile(parentUrl);
      if (hit) return { parentUrl, bytes: hit.bytes, contentType: hit.contentType, crop };
    }
    return null;
  }

  /**
   * 缓存优先读取瓦片：
   * 1) 命中本地 IndexedDB 直接返回；
   * 2) 未命中则走网络拉取并异步回填缓存；
   * 3) 离线/网络失败时自动向上查找已缓存祖先瓦片裁剪放大为 256×256 PNG 兜底。
   */
  async function fetchAndCacheTile(url, {
    fetchFn = globalThis.fetch,
    signal = null,
    routeId = null,
    allowAncestorFallback = true,
    cropFn = cropTileImage,
  } = {}) {
    const cleanUrl = fromVeloTileUrl(url);
    if (!cleanUrl) throw new Error(t`拒绝访问非白名单瓦片源`);
    const hit = await getTile(cleanUrl);
    if (hit) {
      if (routeId) attachRouteToTile(cleanUrl, routeId);
      return { bytes: hit.bytes, contentType: hit.contentType, fromCache: true };
    }
    let fetchErr = null;
    if (typeof fetchFn === 'function') {
      try {
        const resp = await fetchFn(cleanUrl, signal ? { signal } : undefined);
        if (resp.ok) {
          const buf = await resp.arrayBuffer();
          const contentType = resp.headers?.get?.('content-type') || 'image/png';
          if (buf.byteLength > 0) {
            putTile(cleanUrl, buf, contentType, routeId);
          }
          return { bytes: buf, contentType, fromCache: false };
        }
        fetchErr = new Error(t`瓦片下载失败（HTTP ${resp.status}）`);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        fetchErr = err;
      }
    } else {
      fetchErr = new Error(t`离线且瓦片未缓存`);
    }

    if (allowAncestorFallback) {
      const anc = await findCachedAncestorTile(cleanUrl);
      if (anc && typeof cropFn === 'function') {
        const cropped = await cropFn(anc.bytes, anc.contentType, anc.crop);
        if (cropped && cropped.byteLength > 0) {
          return { bytes: cropped, contentType: 'image/png', fromCache: true, ancestorFallback: true, ancestorCrop: anc.crop };
        }
      }
    }
    throw fetchErr;
  }

  /**
   * 预下载单条路线沿线的底图 + Terrarium DEM 瓦片。
   * 支持白名单校验、并发限流、AbortSignal 取消、存储配额不足中止、超限截断显式标记与实时进度回调。
   */
  async function precacheRoute(routeJson, {
    basemap = 'satellite',
    basemapTemplate,
    demTemplate = TERRARIUM_URL_TEMPLATE,
    zooms = DEFAULT_BASEMAP_ZOOMS,
    demZooms = DEFAULT_DEM_ZOOMS,
    padTiles = 1,
    maxBasemapTiles = 420,
    maxDemTiles = 180,
    concurrency = 6,
    signal = null,
    onProgress = null,
    fetchFn = globalThis.fetch,
  } = {}) {
    if (!routeJson?.id) throw new Error(t`缺少路线信息`);
    const basePlan = basemapTemplate
      ? planRouteTiles(routeJson, zooms, { padTiles, maxTiles: maxBasemapTiles })
      : { tiles: [], truncated: false, maxZoomCovered: null };
    const demPlan = demTemplate
      ? planRouteTiles(routeJson, demZooms, { padTiles: 1, maxTiles: maxDemTiles })
      : { tiles: [], truncated: false, maxZoomCovered: null };
    const truncated = basePlan.truncated || demPlan.truncated;

    const urls = [];
    const urlSet = new Set();
    const pushExpanded = (template, coords) => {
      for (const c of coords) {
        const expanded = expandTileUrl(template, c);
        const safe = fromVeloTileUrl(expanded);
        if (!safe) throw new Error(t`拒绝预缓存非白名单瓦片源：${expanded}`);
        if (!urlSet.has(safe)) { urlSet.add(safe); urls.push(safe); }
      }
    };
    if (basemapTemplate) pushExpanded(basemapTemplate, basePlan.tiles);
    if (demTemplate) pushExpanded(demTemplate, demPlan.tiles);

    const total = urls.length;
    let done = 0, downloaded = 0, cached = 0, failed = 0, bytes = 0;
    let quotaExceeded = false;
    const okUrls = [];
    const report = () => onProgress?.({ done, total, downloaded, cached, failed, bytes, truncated, quotaExceeded });
    report();

    let cursor = 0;
    const workers = Math.max(1, Math.min(12, Math.round(concurrency)));
    const runWorker = async () => {
      while (cursor < urls.length) {
        if (signal?.aborted || quotaExceeded) return;
        const url = urls[cursor++];
        try {
          const hit = await getTile(url);
          if (hit) {
            await attachRouteToTile(url, routeJson.id);
            cached++;
            bytes += hit.size || hit.bytes.byteLength;
            okUrls.push(url);
            done++;
            report();
            continue;
          }
          const resp = await fetchFn(url, signal ? { signal } : undefined);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          const contentType = resp.headers?.get?.('content-type') || 'image/png';
          if (signal?.aborted) return;
          if (buf.byteLength > 0) {
            await putTile(url, buf, contentType, routeJson.id, { throwOnError: true });
            downloaded++;
            bytes += buf.byteLength;
            okUrls.push(url);
          } else {
            failed++;
          }
          done++;
          report();
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError') return;
          if (isQuotaError(err)) {
            quotaExceeded = true;
            failed++;
            done++;
            report();
            return;
          }
          failed++;
          done++;
          report();
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, total)) }, runWorker));
    const aborted = !!signal?.aborted;
    const complete = !aborted && !quotaExceeded && !truncated && failed === 0;
    if (okUrls.length > 0) {
      try {
        const prev = await backend.getRoute(routeJson.id).catch(() => null);
        const mergedUrls = [...new Set([...(prev?.urls || []), ...okUrls])];
        let totalBytes = 0;
        for (const u of mergedUrls) {
          const rec = await backend.getTile(u).catch(() => null);
          if (rec) totalBytes += rec.size || rec.bytes?.byteLength || 0;
        }
        await backend.putRoute({
          routeId: routeJson.id,
          routeName: routeJson.name || routeJson.id,
          basemap,
          tileCount: mergedUrls.length,
          bytes: totalBytes,
          urls: mergedUrls,
          complete,
          truncated,
          maxBasemapZoom: basePlan.maxZoomCovered,
          maxDemZoom: demPlan.maxZoomCovered,
          updatedAt: Date.now(),
        });
      } catch (err) {
        if (isQuotaError(err)) quotaExceeded = true;
      }
    }
    return {
      aborted,
      quotaExceeded,
      truncated,
      complete: complete && !quotaExceeded,
      maxBasemapZoom: basePlan.maxZoomCovered,
      maxDemZoom: demPlan.maxZoomCovered,
      total,
      done,
      downloaded,
      cached,
      failed,
      bytes,
      ...(quotaExceeded ? { error: t`本机离线存储空间已满，请先清理离线地图缓存后重试` } : {}),
    };
  }

  async function getRouteCacheStatus(routeId) {
    try { return (await backend.getRoute(routeId)) || null; }
    catch { return null; }
  }

  async function listCachedRoutes() {
    try { return (await backend.listRoutes()) || []; }
    catch { return []; }
  }

  async function getCacheStats() {
    try {
      const [summary, routes] = await Promise.all([backend.summarizeTiles(), backend.listRoutes()]);
      return { totalTiles: summary.totalTiles, totalBytes: summary.totalBytes, routes };
    } catch {
      return { totalTiles: 0, totalBytes: 0, routes: [] };
    }
  }

  /** 清理单条路线专属缓存（单事务原子移除 routeId，仍被其他已缓存路线引用的共享瓦片保留） */
  async function clearRouteCache(routeId) {
    const rec = await backend.getRoute(routeId).catch(() => null);
    await backend.deleteRoute(routeId).catch(() => {});
    if (!rec?.urls?.length) return { removedTiles: 0 };
    let removedTiles = 0;
    for (const url of rec.urls) {
      if (typeof backend.detachRouteAtomic === 'function') {
        const removed = await backend.detachRouteAtomic(url, routeId).catch(() => false);
        if (removed) removedTiles++;
      } else {
        const tile = await backend.getTile(url).catch(() => null);
        if (!tile) continue;
        const remaining = (tile.routeIds || []).filter((id) => id !== routeId);
        if (!remaining.length) {
          await backend.deleteTile(url).catch(() => {});
          removedTiles++;
        } else {
          await backend.putTile({ ...tile, routeIds: remaining }).catch(() => {});
        }
      }
    }
    return { removedTiles };
  }

  async function clearAllTiles() {
    await Promise.all([backend.clearTiles(), backend.clearRoutes()]);
  }

  return {
    getTile,
    putTile,
    findCachedAncestorTile,
    fetchAndCacheTile,
    precacheRoute,
    getRouteCacheStatus,
    listCachedRoutes,
    getCacheStats,
    clearRouteCache,
    clearAllTiles,
  };
}

/** 格式化字节数为人类可读文本 */
export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export const defaultTileCache = createTileCache();
