// 路线库弹窗：预置 / 导入路线卡片（剖面缩略图、PB、离线缓存）、从 VeloTrace 导入实骑路线，以及导入路线的重命名、反向与删除。
// 自 main.js 拆出，逻辑未改；依赖由 main.js 注入（与 training-ui.js 同一做法）。
import { recordRouteElapsed } from './history.js';
import { localeTag, localizeRoute, t } from './i18n.js';
import { icon } from './icons.js';
import { gradeColor } from './map3d.js';
import { isLoopRoute } from './ride.js';
import { reverseRouteJson } from './route-build.js';
import { deleteRoute, listHistory, putRoute } from './store.js';
import { defaultTileCache, formatBytes } from './tile-cache.js';
import { fmtDistU, fmtEleU } from './units.js';

export function initRouteLibrary(ctx) {
  const {
    $, ROUTES_BASE, closeMenus, confirmDialog, escapeHtml, fmtTime, formDialog, hideNonBlockingDialog, hydrateIcons,
    importVeloTraceActivityRoute, loadIndex, loadRoute, openImportRouteDialog, refreshTileCacheSize, saveSettings, settings, showFinishSave,
    startRoutePrecache, state, toast,
  } = ctx;

  function routeMaxGrade(json) {
    const fields = json?.points?.fields || [];
    const data = json?.points?.data || [];
    const iG = fields.indexOf('grade');
    if (iG < 0 || !data.length) return null;
    let max = -Infinity;
    for (const row of data) if (Number.isFinite(row[iG]) && row[iG] > max) max = row[iG];
    return Number.isFinite(max) ? max : null;
  }

  function routeMiniSvg(json) {
    const fields = json?.points?.fields || [];
    const data = json?.points?.data || [];
    const iD = fields.indexOf('d'), iE = fields.indexOf('ele'), iG = fields.indexOf('grade');
    if (iD < 0 || iE < 0 || data.length < 2) return `<span class="hint" style="margin:0">${t`暂无剖面`}</span>`;
    const W = 240, H = 50, padY = 5;
    const maxD = data[data.length - 1][iD] || 1;
    let minE = Infinity, maxE = -Infinity;
    for (const r of data) { if (r[iE] < minE) minE = r[iE]; if (r[iE] > maxE) maxE = r[iE]; }
    const spanE = Math.max(20, maxE - minE);
    const step = Math.max(1, Math.floor(data.length / 72));
    const pts = [];
    for (let i = 0; i < data.length; i += step) pts.push(data[i]);
    if (pts[pts.length - 1] !== data[data.length - 1]) pts.push(data[data.length - 1]);
    const xy = pts.map((r) => [
      (r[iD] / maxD) * W,
      H - padY - ((r[iE] - minE) / spanE) * (H - padY * 2),
      iG >= 0 ? r[iG] : 0,
    ]);
    const area = `M0,${H} ` + xy.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(' ') + ` L${W},${H} Z`;
    const segs = [];
    for (let i = 1; i < xy.length; i++) {
      const [x0, y0] = xy[i - 1], [x1, y1, g] = xy[i];
      segs.push(`<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" stroke="${gradeColor(g)}" stroke-width="2" stroke-linecap="round"/>`);
    }
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="${area}" fill="rgba(91,155,255,0.16)"/>${segs.join('')}</svg>`;
  }

  async function getRouteJsonForEntry(entry) {
    if (entry.imported) return state.imported.get(entry.id) || null;
    if (state.presetRouteCache.has(entry.id)) return state.presetRouteCache.get(entry.id);
    try {
      const j = localizeRoute(await (await fetch(`${ROUTES_BASE}${entry.path}`, { cache: 'no-store' })).json());
      state.presetRouteCache.set(entry.id, j);
      return j;
    } catch {
      return null;
    }
  }

  let routeLibTab = 'all';
  let vtActivitiesCache = null;

  async function openRouteLibraryDialog(initialTab = null) {
    if (state.finishSave) { showFinishSave(); return; }
    if (initialTab) routeLibTab = initialTab;
    closeMenus();
    hideNonBlockingDialog();
    const dlg = $('routeLibModal');
    if (!dlg) return;

    const renderModal = async () => {
      const [allHistory, cachedRoutes, cacheStats] = await Promise.all([
        listHistory().catch(() => []),
        defaultTileCache.listCachedRoutes(),
        defaultTileCache.getCacheStats(),
      ]);
      const cacheMap = new Map(cachedRoutes.map((c) => [c.routeId, c]));
      const pbByRoute = new Map();
      for (const r of allHistory) {
        const baseId = String(r.routeId || '').split('@')[0];
        const rt = recordRouteElapsed(r);
        if (rt != null && (!pbByRoute.has(baseId) || rt < pbByRoute.get(baseId))) pbByRoute.set(baseId, rt);
      }

      // 预加载预置路线 JSON 以便渲染迷你爬坡剖面与最大坡度
      await Promise.all(state.routeList.filter((e) => !e.imported && !state.presetRouteCache.has(e.id)).map(getRouteJsonForEntry));

      const tabs = [
        ['all', t`全部 (${state.routeList.length})`],
        ['preset', t`预置`],
        ['imported', t`我的导入 (${state.routeList.filter((r) => r.imported).length})`],
        ['velotrace', t`从 VeloTrace 导入`],
      ];

      let bodyHtml = '';
      if (routeLibTab === 'velotrace') {
        if (!window.velorealmDesktop?.listVeloTraceActivities) {
          bodyHtml = `<div class="empty">${t`从 VeloTrace 导入实骑路线需在 VeloRealm 桌面版中使用；网页版可直接点击右上角「导入 GPX/TCX/FIT」。`}</div>`;
        } else if (!vtActivitiesCache) {
          bodyHtml = `<div class="empty"><span class="spin" data-icon="loader-2" data-size="16"></span> ${t`正在从本机 VeloTrace 拉取最近活动…`}</div>`;
        } else if (!vtActivitiesCache.ok) {
          bodyHtml = `<div class="empty">${escapeHtml(vtActivitiesCache.error || t`未检测到运行中的 VeloTrace`)}<br><button class="btn sm" style="margin-top:10px" data-rl-vt="reload"><span data-icon="refresh-cw" data-size="13"></span>${t`重新检测`}</button></div>`;
        } else if (!vtActivitiesCache.items.length) {
          bodyHtml = `<div class="empty">${t`VeloTrace 暂无可导入的活动记录。`}</div>`;
        } else {
          bodyHtml = `<div class="vt-act-list">${vtActivitiesCache.items.map((a) => {
            const dt = a.startTime ? new Date(a.startTime).toLocaleDateString(localeTag()) : '';
            const km = fmtDistU(a.distanceM, 1);
            const gain = a.elevationGainM != null ? ` · ↑${fmtEleU(a.elevationGainM)}` : '';
            const dur = a.movingTimeS != null ? ` · ${fmtTime(a.movingTimeS)}` : '';
            return `<div class="vt-act-row">
              <div class="vt-act-main">
                <div class="vt-act-name">${escapeHtml(a.name)}</div>
                <div class="vt-act-meta">${escapeHtml(dt)} · ${km}${gain}${dur}</div>
              </div>
              <button class="btn sm primary" data-rl-vt-import="${escapeHtml(a.id)}"><span data-icon="download" data-size="13"></span>${t`导入复骑`}</button>
            </div>`;
          }).join('')}</div>`;
        }
      } else {
        const list = state.routeList.filter((e) => routeLibTab === 'all' || (routeLibTab === 'preset' ? !e.imported : !!e.imported));
        if (!list.length) {
          bodyHtml = `<div class="empty">${t`还没有导入过路线。点击右上角「导入文件」或切到「从 VeloTrace 导入」。`}</div>`;
        } else {
          bodyHtml = `<div class="rl-grid">${list.map((entry) => {
            const json = entry.imported ? state.imported.get(entry.id) : state.presetRouteCache.get(entry.id);
            const isCur = state.entry?.id === entry.id;
            const maxG = routeMaxGrade(json);
            const pbSec = pbByRoute.get(entry.id);
            const cached = cacheMap.get(entry.id);
            const task = state.tilePrecacheTask?.routeId === entry.id ? state.tilePrecacheTask : null;
            const pct = task?.progress?.total ? Math.round((task.progress.done / task.progress.total) * 100) : 0;
            const srcTag = json?.source === 'velotrace' ? '<span class="tag on">VeloTrace</span>' : entry.imported ? `<span class="tag">${t`已导入`}</span>` : `<span class="tag">${t`预置`}</span>`;
            const loopTag = json && isLoopRoute(json) ? `<span class="tag">${t`环线`}</span>` : '';
            return `<div class="rl-card${isCur ? ' current' : ''}" data-rl-id="${escapeHtml(entry.id)}">
              <div class="rl-card-head">
                <div class="rl-card-title" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</div>
                <div class="rl-tags">${isCur ? `<span class="tag on">${t`当前`}</span>` : ''}${srcTag}${loopTag}</div>
              </div>
              <div class="rl-svg-wrap">${routeMiniSvg(json)}</div>
              <div class="rl-stats">
                <div><span>${t`总里程`}</span><b>${fmtDistU(entry.length_m, 1)}</b></div>
                <div><span>${t`总爬升`}</span><b>${fmtEleU(entry.gain_m)}</b></div>
                <div><span>${t`最大坡度`}</span><b>${maxG != null ? `${maxG.toFixed(1)}%` : '--'}</b></div>
                <div><span>${t`历史 PB`}</span><b>${pbSec != null ? fmtTime(pbSec) : '--'}</b></div>
              </div>
              <div class="rl-cache-row">
                ${task
                  ? `<span class="rl-cache-badge" data-rl-cache-label="1">${t`缓存中 ${pct}%（${task.progress.done}/${task.progress.total}）`}</span><button class="mini" data-rl-act="cancel-cache">${t`取消`}</button>`
                  : cached
                    ? `<span class="rl-cache-badge cached" data-rl-cache-label="1"><span data-icon="check" data-size="12"></span>${cached.truncated ? t`部分缓存（至 z${cached.maxBasemapZoom ?? 14}）` : cached.complete === false ? t`部分缓存` : t`已离线缓存`} · ${formatBytes(cached.bytes)}</span><button class="mini" data-rl-act="clear-cache" title="${t`清理此路线离线缓存`}">${t`清缓存`}</button>`
                    : `<span class="rl-cache-badge" data-rl-cache-label="1">${t`未离线缓存`}</span><button class="mini" data-rl-act="cache"><span data-icon="hard-drive" data-size="12"></span>${t`离线缓存`}</button>`}
              </div>
              ${task ? `<div class="rl-prog"><i data-rl-prog-fill="1" style="width:${pct}%"></i></div>` : ''}
              <div class="rl-acts">
                <button class="btn sm primary" data-rl-act="go"><span data-icon="play" data-size="13"></span>${isCur ? t`继续此路线` : t`一键出发`}</button>
                ${entry.imported ? `
                  <button class="icon-btn" data-rl-act="rename" title="${t`重命名`}"><span data-icon="pencil" data-size="13"></span></button>
                  <button class="icon-btn" data-rl-act="reverse" title="${t`反向骑行`}"><span data-icon="arrow-left-right" data-size="13"></span></button>
                  <button class="icon-btn danger" data-rl-act="delete" title="${t`删除路线`}"><span data-icon="trash" data-size="13"></span></button>` : ''}
              </div>
            </div>`;
          }).join('')}</div>`;
        }
      }

      dlg.innerHTML = `
        <div class="rl-head">
          <h2 id="routeLibTitle"><span data-icon="route" data-size="18"></span>${t`路线库`}</h2>
          <div class="segmented" role="tablist">
            ${tabs.map(([id, lbl]) => `<button type="button" data-rl-tab="${id}" class="${routeLibTab === id ? 'active' : ''}" role="tab" aria-selected="${routeLibTab === id}">${escapeHtml(lbl)}</button>`).join('')}
          </div>
          <div class="rl-head-right">
            <button type="button" class="btn sm" data-rl-top="import"><span data-icon="upload" data-size="13"></span>${t`导入文件`}</button>
            ${cacheStats.totalTiles ? `<button type="button" class="btn sm" data-rl-top="clear-all" title="${t`清空全部离线瓦片缓存`}"><span data-icon="trash" data-size="13"></span>${t`清缓存 (${formatBytes(cacheStats.totalBytes)})`}</button>` : ''}
            <button type="button" class="icon-btn" data-rl-top="close" title="${t`关闭（Esc）`}" aria-label="${t`关闭路线库`}"><span data-icon="x"></span></button>
          </div>
        </div>
        <div class="rl-body">${bodyHtml}</div>`;
      hydrateIcons(dlg);
    };

    const loadVtList = async () => {
      if (!window.velorealmDesktop?.listVeloTraceActivities) return;
      vtActivitiesCache = null;
      await renderModal();
      vtActivitiesCache = await window.velorealmDesktop.listVeloTraceActivities(30).catch((e) => ({ ok: false, error: e.message }));
      if (dlg.open && routeLibTab === 'velotrace') await renderModal();
    };

    dlg.onclick = async (e) => {
      const tabBtn = e.target.closest('[data-rl-tab]');
      if (tabBtn) {
        routeLibTab = tabBtn.dataset.rlTab;
        if (routeLibTab === 'velotrace') await loadVtList();
        else await renderModal();
        return;
      }
      const topBtn = e.target.closest('[data-rl-top]');
      if (topBtn) {
        const act = topBtn.dataset.rlTop;
        if (act === 'close') { dlg.close(); return; }
        if (act === 'import') { dlg.close(); openImportRouteDialog(); return; }
        if (act === 'clear-all') {
          const st = await defaultTileCache.getCacheStats();
          const ok = await confirmDialog({
            title: t`清理所有离线地图缓存？`,
            body: t`将中断在途缓存并释放 ${st.totalTiles} 个缓存瓦片（约 ${formatBytes(st.totalBytes)}），不影响路线与骑行历史。`,
            okText: t`清理缓存`,
            danger: true,
            iconName: 'trash',
          });
          if (!ok) return;
          state.tilePrecacheTask?.ac.abort();
          await defaultTileCache.clearAllTiles();
          refreshTileCacheSize();
          toast(t`离线地图缓存已全部清理`);
          if (dlg.open) await renderModal();
          return;
        }
      }
      if (e.target.closest('[data-rl-vt="reload"]')) { await loadVtList(); return; }
      const vtImp = e.target.closest('[data-rl-vt-import]');
      if (vtImp) {
        const id = vtImp.dataset.rlVtImport;
        vtImp.disabled = true;
        vtImp.textContent = t`导入中…`;
        const ok = await importVeloTraceActivityRoute(id);
        if (ok && dlg.open) dlg.close();
        else if (dlg.open) await renderModal();
        return;
      }
      const actBtn = e.target.closest('[data-rl-act]');
      const card = actBtn?.closest('[data-rl-id]');
      if (!actBtn || !card) return;
      const id = card.dataset.rlId;
      const entry = state.routeList.find((r) => r.id === id);
      if (!entry) return;
      const act = actBtn.dataset.rlAct;
      if (act === 'go') {
        if (state.entry?.id === entry.id) { dlg.close(); return; }
        if (state.ride?.started && !state.ride.finished) {
          dlg.close();
          const ok = await confirmDialog({ title: t`切换路线？`, body: t`切换路线会结束当前未保存的骑行进度，确定继续？`, okText: t`切换路线`, danger: true });
          if (!ok) return;
        } else {
          dlg.close();
        }
        settings.routeId = entry.id;
        saveSettings();
        $('routeSel').value = entry.id;
        await loadRoute(entry);
        return;
      }
      if (act === 'cache') {
        const json = await getRouteJsonForEntry(entry);
        if (!json) { toast(t`无法读取路线数据进行缓存`, 'err'); return; }
        const updateCardProgress = (p) => {
          if (!dlg.open) return;
          const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
          const targetCard = [...dlg.querySelectorAll('.rl-card[data-rl-id]')].find((el) => el.dataset.rlId === entry.id);
          if (!targetCard) return;
          const lbl = targetCard.querySelector('[data-rl-cache-label]');
          if (lbl) { lbl.className = 'rl-cache-badge'; lbl.textContent = t`缓存中 ${pct}%（${p.done}/${p.total}）`; }
          const cacheBtn = targetCard.querySelector('[data-rl-act="cache"]');
          if (cacheBtn) { cacheBtn.dataset.rlAct = 'cancel-cache'; cacheBtn.textContent = t`取消`; }
          let bar = targetCard.querySelector('[data-rl-prog-fill]');
          if (!bar) {
            const wrap = document.createElement('div');
            wrap.className = 'rl-prog';
            bar = document.createElement('i');
            bar.dataset.rlProgFill = '1';
            wrap.appendChild(bar);
            targetCard.querySelector('.rl-cache-row')?.after(wrap);
          }
          bar.style.width = `${pct}%`;
        };
        await startRoutePrecache(json, { onProgress: updateCardProgress });
        if (dlg.open) await renderModal();
        return;
      }
      if (act === 'cancel-cache') {
        state.tilePrecacheTask?.ac.abort();
        return;
      }
      if (act === 'clear-cache') {
        await defaultTileCache.clearRouteCache(entry.id);
        refreshTileCacheSize();
        toast(t`已清理「${entry.name}」的离线缓存`);
        await renderModal();
        return;
      }
      if (act === 'rename' && entry.imported) {
        const json = state.imported.get(entry.id);
        if (!json) return;
        dlg.close();
        const res = await formDialog({
          title: t`重命名导入路线`,
          iconName: 'pencil',
          okText: t`保存名称`,
          bodyHtml: `<label class="f-row"><span>${t`新路线名称`}</span><input id="fmRenameIn" class="text-input" maxlength="40" value="${escapeHtml(json.name)}"></label>`,
          onOpen: (d) => { const inp = d.querySelector('#fmRenameIn'); inp?.focus(); inp?.select(); },
          onSubmit: (d) => {
            const name = d.querySelector('#fmRenameIn')?.value.trim();
            if (!name) { toast(t`路线名称不能为空`, 'warn'); return false; }
            return { name };
          },
        });
        if (res?.name && res.name !== json.name) {
          await putRoute({ ...json, name: res.name.slice(0, 40) });
          await loadIndex({ load: state.entry?.id === entry.id });
          toast(t`已重命名为「${res.name.slice(0, 40)}」`);
        }
        return;
      }
      if (act === 'reverse' && entry.imported) {
        const json = state.imported.get(entry.id);
        if (!json) return;
        const rev = reverseRouteJson(json, { newId: true });
        await putRoute(rev);
        await loadIndex({ load: false });
        toast(t`已生成反向路线「${rev.name}」`);
        await renderModal();
        return;
      }
      if (act === 'delete' && entry.imported) {
        dlg.close();
        const ok = await confirmDialog({ title: t`删除导入路线“${entry.name}”？`, body: t`删除后无法恢复（已有的骑行记录保留）。`, okText: t`删除路线`, danger: true });
        if (!ok) return;
        await deleteRoute(entry.id);
        await defaultTileCache.clearRouteCache(entry.id);
        if (settings.routeId === entry.id) { settings.routeId = null; saveSettings(); }
        await loadIndex({ load: state.entry?.id === entry.id });
        toast(t`已删除 ${entry.name}`);
      }
    };

    if (!dlg.open) dlg.showModal();
    if (routeLibTab === 'velotrace') await loadVtList();
    else await renderModal();
  }
  $('btnRouteLib').onclick = () => openRouteLibraryDialog();

  return {};
}
