// 路线选择器。切换、重命名和反向复用主界面的骑行状态与保存逻辑。
import { recordRouteElapsed } from './history.js';
import { localeTag, localizeRoute, t } from './i18n.js';
import { gradeColor } from './map3d.js';
import { isLoopRoute } from './ride.js';
import { deleteRoute, listHistory } from './store.js';
import { defaultTileCache, formatBytes } from './tile-cache.js';
import { fmtDistU, fmtEleU } from './units.js';

// 同一条环线的不同圈数与方向不可混算。旧记录没有方向字段，按正向处理。
export function routePersonalBests(history) {
  const times = new Map();
  const key = (id, reversed) => JSON.stringify([id, !!reversed]);
  for (const rec of history) {
    const time = recordRouteElapsed(rec);
    const id = key(rec.routeId, rec.reversed);
    if (time != null && time < (times.get(id) ?? Infinity)) times.set(id, time);
  }
  return (id, laps, reversed) => times.get(key(laps > 1 ? `${id}@${laps}` : id, reversed));
}

export function initRouteLibrary(ctx) {
  const {
    $, ROUTES_BASE, closeMenus, confirmDialog, escapeHtml, fmtTime, formDialog, hideNonBlockingDialog, hydrateIcons,
    importVeloTraceActivityRoute, loadIndex, renameRoute, reverseRoute, openImportRouteDialog, refreshTileCacheSize, saveSettings, settings, showFinishSave,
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

  const profiles = new WeakMap();
  function routeMiniSvg(json) {
    if (profiles.has(json)) return profiles.get(json);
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
    const svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path d="${area}" fill="rgba(91,155,255,0.16)"/>${segs.join('')}</svg>`;
    profiles.set(json, svg);
    return svg;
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
  let request = 0;

  async function openRouteLibraryDialog(initialTab = null) {
    if (state.finishSave) { showFinishSave(); return; }
    if (initialTab) routeLibTab = initialTab;
    closeMenus();
    hideNonBlockingDialog();
    const dlg = $('routeLibModal');
    if (!dlg) return;

    let vtActivitiesCache = null;
    let loadVtId = 0;
    const tabs = [
      ['all', t`全部`],
      ['preset', t`预置`],
      ['imported', t`已导入`],
      ['velotrace', 'VeloTrace'],
    ];
    if (!tabs.some(([id]) => id === routeLibTab)) routeLibTab = 'all';
    dlg.innerHTML = `
      <div class="rl-head">
        <h2 id="routeLibTitle"><span data-icon="route" data-size="18"></span>${t`路线库`}</h2>
        <div class="rl-head-right">
          <button type="button" class="btn sm" data-rl-top="import"><span data-icon="upload" data-size="14"></span>${t`导入文件`}</button>
          <button type="button" class="icon-btn" data-rl-top="close" title="${t`关闭（Esc）`}" aria-label="${t`关闭路线库`}"><span data-icon="x"></span></button>
        </div>
        <div class="segmented" role="tablist" aria-labelledby="routeLibTitle">
          ${tabs.map(([id, lbl]) => `<button type="button" data-rl-tab="${id}" role="tab" aria-controls="rlPanel">${escapeHtml(lbl)}</button>`).join('')}
        </div>
      </div>
      <div class="rl-body" id="rlPanel" role="tabpanel"></div>`;
    hydrateIcons(dlg);
    const panel = dlg.querySelector('.rl-body');
    const buttons = [...dlg.querySelectorAll('[data-rl-tab]')];
    dlg.onkeydown = (ev) => {
      if (!ev.target.closest('[data-rl-tab]')) return;
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
      ev.preventDefault();
      let next = buttons.indexOf(ev.target) + (ev.key === 'ArrowLeft' ? -1 : 1);
      if (ev.key === 'Home') next = 0;
      if (ev.key === 'End') next = buttons.length - 1;
      const btn = buttons[(next + buttons.length) % buttons.length];
      btn.focus();
      btn.click();
    };

    // 一次打开只查一次历史。预置路线按需加载，慢请求不能覆盖后来的页签。
    let bests;
    const renderModal = async () => {
      if (!panel.isConnected || !dlg.open) return;
      const rev = ++request;
      for (const btn of buttons) {
        const active = btn.dataset.rlTab === routeLibTab;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
      }
      if (panel.dataset.tab !== routeLibTab) {
        panel.dataset.tab = routeLibTab;
        panel.innerHTML = `<div class="empty"><span class="spin" data-icon="loader-2"></span></div>`;
        hydrateIcons(panel);
      }
      let bodyHtml = '';
      if (routeLibTab === 'velotrace') {
        if (!window.velorealmDesktop?.listVeloTraceActivities) {
          bodyHtml = `<div class="empty">${t`网页版支持 GPX、TCX 和 FIT 文件。请先从 VeloTrace 导出活动，再点击「导入文件」。`}</div>`;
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
          bodyHtml = `<div class="empty">${t`暂无导入路线。可导入 GPX、TCX 或 FIT 文件。`}</div>`;
        } else {
          bests ??= listHistory().catch(() => []).then(routePersonalBests);
          const [personalBest, cachedRoutes] = await Promise.all([
            bests, defaultTileCache.listCachedRoutes(),
            Promise.all(list.filter(e => !e.imported).map(getRouteJsonForEntry)),
          ]);
          if (rev !== request || !dlg.open) return;
          const cacheMap = new Map(cachedRoutes.map(c => [c.routeId, c]));
          bodyHtml = `<div class="rl-grid">${list.map((entry) => {
            const json = entry.imported ? state.imported.get(entry.id) : state.presetRouteCache.get(entry.id);
            const isCur = state.entry?.id === entry.id;
            const maxG = routeMaxGrade(json);
            const loop = json && isLoopRoute(json);
            const laps = loop ? Math.max(1, Math.min(20, settings.laps?.[entry.id] || 1)) : 1;
            const pbSec = personalBest(entry.id, laps, json?.reversed);
            const cached = cacheMap.get(entry.id);
            const task = state.tilePrecacheTask?.routeId === entry.id ? state.tilePrecacheTask : null;
            const pct = task?.progress?.total ? Math.round((task.progress.done / task.progress.total) * 100) : 0;
            const tag = loop ? (laps > 1 ? t`${laps} 圈` : t`环线`) : (json?.source === 'velotrace' ? 'VeloTrace' : '');
            return `<div class="rl-card${isCur ? ' current' : ''}" data-rl-id="${escapeHtml(entry.id)}">
              <button type="button" class="rl-select" data-rl-act="go" aria-current="${isCur}" title="${escapeHtml(entry.name)}">
                <span class="rl-card-head">
                  <span class="rl-card-title">${escapeHtml(entry.name)}</span>
                  ${tag ? `<span class="tag">${tag}</span>` : ''}
                  ${isCur ? `<span class="tag on">${t`当前`}</span>` : '<span class="rl-next" data-icon="chevron-right" data-size="16"></span>'}
                </span>
                <span class="rl-svg-wrap">${routeMiniSvg(json)}</span>
                <span class="rl-stats">
                  <span>${t`总里程`}<b>${fmtDistU(entry.length_m * laps, 1)}</b></span>
                  <span>${t`总爬升`}<b>${fmtEleU(entry.gain_m * laps)}</b></span>
                  <span>${t`最大坡度`}<b>${maxG != null ? `${maxG.toFixed(1)}%` : '—'}</b></span>
                  <span>${t`历史 PB`}<b>${pbSec != null ? fmtTime(pbSec) : '—'}</b></span>
                </span>
              </button>
              <div class="rl-cache-row">
                ${task
                  ? `<span class="rl-cache-badge" data-rl-cache-label="1">${t`缓存中 ${pct}%（${task.progress.done}/${task.progress.total}）`}</span><button class="mini" data-rl-act="cancel-cache">${t`取消`}</button>`
                  : cached
                    ? `<span class="rl-cache-badge cached" data-rl-cache-label="1"><span data-icon="check" data-size="12"></span>${cached.truncated || cached.complete === false ? t`部分缓存` : t`已离线缓存`} · ${formatBytes(cached.bytes)}</span><button class="mini" data-rl-act="clear-cache" title="${t`清理此路线离线缓存`}">${t`清缓存`}</button>`
                    : `<span class="rl-cache-badge" data-rl-cache-label="1"></span><button class="mini" data-rl-act="cache"><span data-icon="hard-drive" data-size="13"></span>${t`离线缓存`}</button>`}
                ${entry.imported ? `<div class="rl-acts">
                  <button class="icon-btn" data-rl-act="rename" aria-label="${t`重命名`}" title="${t`重命名`}"><span data-icon="pencil" data-size="14"></span></button>
                  <button class="icon-btn" data-rl-act="reverse" aria-label="${t`反向骑行`}" title="${t`反向骑行`}"><span data-icon="arrow-left-right" data-size="14"></span></button>
                  <button class="icon-btn danger" data-rl-act="delete" aria-label="${t`删除路线`}" title="${t`删除路线`}"><span data-icon="trash" data-size="14"></span></button>
                </div>` : ''}
              </div>
              ${task ? `<div class="rl-prog"><i data-rl-prog-fill="1" style="width:${pct}%"></i></div>` : ''}
            </div>`;
          }).join('')}</div>`;
        }
      }

      const scroll = panel.scrollTop;
      const active = document.activeElement;
      const cardId = active.closest('[data-rl-id]')?.dataset.rlId;
      panel.innerHTML = bodyHtml;
      hydrateIcons(panel);
      panel.scrollTop = scroll;
      if (cardId) {
        const card = [...panel.querySelectorAll('[data-rl-id]')].find(c => c.dataset.rlId === cardId);
        const action = card?.querySelector(`[data-rl-act="${active.dataset.rlAct}"]`) || card?.querySelector('.rl-select');
        action?.focus({ preventScroll: true });
      }
    };

    const loadVtList = async () => {
      const id = ++loadVtId;
      vtActivitiesCache = null;
      await renderModal();
      if (!window.velorealmDesktop?.listVeloTraceActivities) return;
      const result = await window.velorealmDesktop.listVeloTraceActivities(30).catch((e) => ({ ok: false, error: e.message }));
      if (id !== loadVtId || !panel.isConnected) return;
      vtActivitiesCache = result;
      if (dlg.open && routeLibTab === 'velotrace') await renderModal();
    };

    dlg.onclick = async (e) => {
      if (e.target === dlg) {
        const box = dlg.getBoundingClientRect();
        if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dlg.close();
        return;
      }
      const tabBtn = e.target.closest('[data-rl-tab]');
      if (tabBtn) {
        if (routeLibTab === tabBtn.dataset.rlTab) return;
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
        dlg.close();
        if (state.entry?.id === entry.id) return;
        const sel = $('routeSel');
        sel.value = entry.id;
        await sel.onchange();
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
          try {
            if (await renameRoute(entry, res.name)) await renderModal();
          } catch (e) {
            toast(t`重命名失败：${e.message}`, 'err');
          }
        }
        return;
      }
      if (act === 'reverse' && entry.imported) {
        const res = await formDialog({
          title: t`反向骑行路线「${entry.name}」`,
          iconName: 'arrow-left-right',
          okText: t`反转原路线`,
          extraButtons: [{ label: t`另存为反向副本`, value: 'copy' }],
          bodyHtml: `<p class="hint">${t`将路线起终点与坡度完全反转，重新计算爬升与分段。`}</p>`,
          onSubmit: (_dlg, act) => ({ mode: act === 'copy' ? 'copy' : 'replace' }),
        });
        if (res && await reverseRoute(entry, res.mode)) await renderModal();
        return;
      }
      if (act === 'delete' && entry.imported) {
        const current = state.entry?.id === entry.id;
        const riding = () => current && state.ride?.started && !state.ride.finished;
        const activeBefore = riding();
        const ok = await confirmDialog({
          title: t`删除导入路线“${entry.name}”？`,
          body: t`删除后无法恢复（已有的骑行记录保留）。` + (activeBefore ? t`\n当前未保存的骑行也会结束。` : ''),
          okText: t`删除路线`,
          danger: true,
        });
        if (!ok || (riding() && !activeBefore)) return;
        if (state.finishSave) { dlg.close(); showFinishSave(); return; }
        if (state.tilePrecacheTask?.routeId === entry.id) state.tilePrecacheTask.ac.abort();
        try {
          await deleteRoute(entry.id);
          if (settings.routeId === entry.id) settings.routeId = null;
          if (settings.laps) delete settings.laps[entry.id];
          saveSettings();
          await loadIndex({ load: current });
          await renderModal();
          await defaultTileCache.clearRouteCache(entry.id);
          refreshTileCacheSize();
          toast(t`已删除 ${entry.name}`);
        } catch (e) {
          toast(t`删除路线失败：${e.message}`, 'err');
        }
      }
    };

    if (!dlg.open) dlg.showModal();
    buttons.find(btn => btn.dataset.rlTab === routeLibTab)?.focus();
    if (routeLibTab === 'velotrace') await loadVtList();
    else await renderModal();
  }
  $('btnRouteLib').onclick = () => openRouteLibraryDialog();

  return {};
}
