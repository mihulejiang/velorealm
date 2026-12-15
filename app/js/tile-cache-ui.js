// 离线底图与 DEM 瓦片缓存的界面部分：缓存占用显示、整条路线预缓存的进度与取消、清理。
// 自 main.js 拆出，逻辑未改；依赖由 main.js 注入（与 training-ui.js 同一做法）。
import { t } from './i18n.js';
import { BASEMAPS } from './map3d.js';
import { TERRARIUM_URL_TEMPLATE, defaultTileCache, formatBytes } from './tile-cache.js';

export function initTileCacheUi(ctx) {
  const { $, closeMenus, confirmDialog, log, setLoading, settings, state, toast } = ctx;

  async function refreshTileCacheSize() {
    const el = $('tileCacheSize');
    if (!el) return;
    try {
      const st = await defaultTileCache.getCacheStats();
      el.textContent = st.totalTiles ? formatBytes(st.totalBytes) : '0 B';
    } catch {
      el.textContent = '';
    }
  }

  async function startRoutePrecache(routeJson, { onProgress = null } = {}) {
    if (!routeJson?.id) { toast(t`请先加载一条路线`, 'warn'); return null; }
    if (state.tilePrecacheTask) {
      toast(t`已有路线正在缓存中，请先等待完成或取消`, 'warn');
      return null;
    }
    const bm = BASEMAPS[settings.basemap] ?? BASEMAPS.satellite;
    const ac = new AbortController();
    const task = { routeId: routeJson.id, ac, progress: { done: 0, total: 0, downloaded: 0, cached: 0, failed: 0, bytes: 0 } };
    state.tilePrecacheTask = task;
    setLoading('tile-cache', t`正在离线缓存「${routeJson.name}」…`);
    try {
      const res = await defaultTileCache.precacheRoute(routeJson, {
        basemap: settings.basemap,
        basemapTemplate: bm.tiles[0],
        demTemplate: TERRARIUM_URL_TEMPLATE,
        signal: ac.signal,
        onProgress: (p) => {
          task.progress = p;
          const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
          setLoading('tile-cache', t`离线缓存「${routeJson.name}」${pct}%（${p.done}/${p.total}）`);
          onProgress?.(p);
        },
      });
      if (res.quotaExceeded) {
        toast(res.error || t`本机离线存储空间不足，请先清理离线地图缓存`, 'err', 6000);
      } else if (res.aborted) {
        toast(t`已取消「${routeJson.name}」离线缓存（已存 ${res.downloaded + res.cached} 瓦片）`, 'warn', 4000);
      } else if (res.truncated) {
        const zHint = res.maxBasemapZoom != null ? t`，完整覆盖至 z${res.maxBasemapZoom}（更高缩放将由祖先瓦片放大兜底）` : '';
        toast(t`「${routeJson.name}」已缓存上限 ${res.downloaded + res.cached} 瓦片（${formatBytes(res.bytes)}${zHint}）`, 'warn', 6000);
      } else if (res.failed > 0) {
        toast(t`「${routeJson.name}」缓存完成，${res.downloaded + res.cached} 成功，${res.failed} 失败（${formatBytes(res.bytes)}）`, 'warn', 5000);
      } else {
        toast(t`「${routeJson.name}」离线缓存完成（${res.downloaded + res.cached} 瓦片 · ${formatBytes(res.bytes)}）`, 'ok', 4500);
      }
      log('info', t`路线离线缓存 ${routeJson.name}：新下 ${res.downloaded}，命中 ${res.cached}，失败 ${res.failed}，共 ${formatBytes(res.bytes)}`);
      return res;
    } catch (err) {
      toast(t`离线缓存失败：${err.message}`, 'err', 5000);
      log('err', t`离线缓存失败：${err.message}`);
      return null;
    } finally {
      state.tilePrecacheTask = null;
      setLoading('tile-cache', null);
      refreshTileCacheSize();
    }
  }

  $('btnPrecacheRoute').onclick = async () => {
    closeMenus();
    if (!state.baseJson) { toast(t`尚未加载路线`, 'warn'); return; }
    await startRoutePrecache(state.baseJson);
  };

  $('btnClearTileCache').onclick = async () => {
    closeMenus();
    const st = await defaultTileCache.getCacheStats();
    if (!st.totalTiles) { toast(t`当前没有离线地图缓存`, 'warn'); return; }
    const ok = await confirmDialog({
      title: t`清理所有离线地图缓存？`,
      body: t`将释放 ${st.totalTiles} 个缓存瓦片（约 ${formatBytes(st.totalBytes)}），不影响路线与骑行历史。`,
      okText: t`清理缓存`,
      danger: true,
      iconName: 'trash',
    });
    if (!ok) return;
    if (state.tilePrecacheTask) state.tilePrecacheTask.ac.abort();
    await defaultTileCache.clearAllTiles();
    await refreshTileCacheSize();
    toast(t`离线地图缓存已清空`);
    log('info', t`已清空离线地图与 DEM 瓦片缓存`);
  };

  return { refreshTileCacheSize, startRoutePrecache };
}
