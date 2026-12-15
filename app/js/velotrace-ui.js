// VeloTrace 联动的界面部分：当日体能徽标、运动员档案同步、把实骑路线导入为可复骑路线（仅桌面版可用）。
// 自 main.js 拆出，逻辑未改；依赖由 main.js 注入（与 training-ui.js 同一做法）。
import { t } from './i18n.js';
import { buildRouteFromRidePackage, terrariumSampler } from './route-build.js';
import { putRoute } from './store.js';
import { fmtDistU, fmtEleU } from './units.js';

export function initVeloTrace(ctx) {
  const {
    $, applyFtp, applyRider, confirmDialog, escapeHtml, formDialog, loadIndex, log, saveSettings, setLoading, settings, showFinishSave,
    state, toast, training,
  } = ctx;

  function renderVeloTraceFormBadge() {
    const el = $('vtFormBadge');
    if (!el) return;
    const f = state.vtAthlete?.form;
    if (!f || (f.tsb == null && f.ctl == null && f.atl == null)) {
      el.hidden = true;
      return;
    }
    const tsb = f.tsb != null ? `${f.tsb > 0 ? '+' : ''}${f.tsb.toFixed(1)}` : '--';
    const ctl = f.ctl != null ? Math.round(f.ctl) : '--';
    const atl = f.atl != null ? Math.round(f.atl) : '--';
    const cls = f.tsb != null ? (f.tsb >= 0 ? 'tsb-pos' : 'tsb-neg') : '';
    el.innerHTML = `<span class="${cls}">TSB ${escapeHtml(tsb)}</span><span class="lbl">· CTL ${escapeHtml(String(ctl))} · ATL ${escapeHtml(String(atl))}</span>`;
    el.title = t`VeloTrace 体能状态${f.date ? t`（${f.date}）` : ''}：TSB ${tsb} / CTL ${ctl} / ATL ${atl}（点击打开运动员页）`;
    el.hidden = false;
  }
  $('vtFormBadge').onclick = () => training.open('athlete');

  async function loadVeloTraceAthleteSummary({ silent = true } = {}) {
    const api = window.velorealmDesktop;
    if (!api?.getVeloTraceAthleteSummary) return null;
    try {
      const res = await api.getVeloTraceAthleteSummary();
      if (res?.ok) {
        state.vtAthlete = res;
        renderVeloTraceFormBadge();
        training.refresh();
        return res;
      }
      if (!silent) toast(res?.error || t`无法连接本机 VeloTrace`, 'warn', 4500);
    } catch (err) {
      if (!silent) toast(t`获取 VeloTrace 体能数据失败：${err.message}`, 'err', 4500);
    }
    return null;
  }

  async function syncFromVeloTrace() {
    if (!window.velorealmDesktop?.getVeloTraceAthleteSummary) {
      toast(t`VeloTrace 同步仅在桌面版可用`, 'warn');
      return;
    }
    setLoading('vt-sync', t`正在从本机 VeloTrace 拉取体能档案…`);
    const res = await loadVeloTraceAthleteSummary({ silent: false });
    setLoading('vt-sync', null);
    if (!res?.ok) return;
    const rows = [
      ['ftp', 'FTP', res.ftpWatts, settings.ftp, 'W'],
      ['riderKg', t`体重`, res.weightKg != null ? Math.round(res.weightKg * 10) / 10 : null, settings.riderKg, 'kg'],
      ['maxHr', t`最大心率`, res.maxHr, settings.maxHr, 'bpm'],
      ['restHr', t`静息心率`, res.restingHr, settings.restHr, 'bpm'],
    ].filter(([, , nextVal]) => nextVal != null);
    if (!rows.length) {
      toast(t`VeloTrace 暂未设置 FTP、体重或心率参数`, 'warn', 4000);
      return;
    }
    const tableRows = rows.map(([k, lbl, nextVal, curVal, unit]) => {
      const changed = curVal !== nextVal;
      return `<tr>
        <td><label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" data-vt-field="${k}" checked>${escapeHtml(lbl)}</label></td>
        <td>${curVal != null ? `${escapeHtml(String(curVal))} ${unit}` : t`未填`}</td>
        <td><b>${escapeHtml(String(nextVal))} ${unit}</b>${changed ? '' : ` <small>${t`（相同）`}</small>`}</td>
      </tr>`;
    }).join('');
    const confirmed = await formDialog({
      title: t`从 VeloTrace 同步运动员参数`,
      iconName: 'refresh-cw',
      okText: t`确认应用所选项`,
      bodyHtml: `
        <p class="hint" style="margin:0">${t`请确认要更新到本地档案的字段（勾选后才会覆盖本地数值）：`}</p>
        <table class="vt-sync-table">
          <thead><tr><th>${t`指标`}</th><th>${t`当前本机`}</th><th>VeloTrace</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>`,
      onSubmit: (dlg) => {
        const picked = {};
        dlg.querySelectorAll('[data-vt-field]').forEach((cb) => { if (cb.checked) picked[cb.dataset.vtField] = true; });
        if (!Object.keys(picked).length) { toast(t`请至少勾选一项要同步的参数`, 'warn'); return false; }
        return picked;
      },
    });
    if (!confirmed) return;
    const applied = [];
    if (confirmed.ftp && res.ftpWatts >= 50 && res.ftpWatts <= 600) { applyFtp(Math.round(res.ftpWatts)); applied.push(`FTP ${Math.round(res.ftpWatts)} W`); }
    if (confirmed.riderKg && res.weightKg >= 30 && res.weightKg <= 150) { applyRider('riderKg', Math.round(res.weightKg * 10) / 10); applied.push(t`体重 ${(Math.round(res.weightKg * 10) / 10)} kg`); }
    if (confirmed.maxHr && res.maxHr >= 120 && res.maxHr <= 230) { settings.maxHr = Math.round(res.maxHr); saveSettings(); applied.push(t`最大心率 ${settings.maxHr}`); }
    if (confirmed.restHr && res.restingHr >= 30 && res.restingHr <= 100) { settings.restHr = Math.round(res.restingHr); saveSettings(); applied.push(t`静息心率 ${settings.restHr}`); }
    training.refresh();
    if (applied.length) {
      toast(t`已从 VeloTrace 同步：${applied.join(' · ')}`, 'ok', 4500);
      log('info', t`从 VeloTrace 同步体能参数：${applied.join(t`，`)}`);
    }
  }

  async function importVeloTraceActivityRoute(activityId) {
    if (!window.velorealmDesktop?.fetchVeloTraceRidePackage) {
      toast(t`从 VeloTrace 导入实骑路线需在桌面版使用`, 'warn', 4500);
      return false;
    }
    if (state.finishSave) { showFinishSave(); return false; }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: t`切换到 VeloTrace 复骑路线？`,
        body: t`当前正在骑行中，导入并切换路线将结束当前未保存的骑行进度。确定继续？`,
        okText: t`导入并切换`,
        danger: true,
        iconName: 'route',
      });
      if (!ok) return false;
    }
    setLoading('vt-route', t`正在从 VeloTrace 拉取实骑轨迹并生成 3D 路线…`);
    try {
      const res = await window.velorealmDesktop.fetchVeloTraceRidePackage(activityId);
      if (!res?.ok || !res.package) {
        throw new Error(res?.error || t`无法获取活动数据包`);
      }
      const json = await buildRouteFromRidePackage(res.package, { demElevation: terrariumSampler() });
      // 同活动重复复骑时复用已有正向路线 ID，不覆盖用户的反向副本
      const existing = [...(state.imported?.values() || [])].find((r) => r.velotraceActivityId && r.velotraceActivityId === json.velotraceActivityId && !r.reversed);
      if (existing) json.id = existing.id;
      await putRoute(json);
      settings.routeId = json.id;
      saveSettings();
      await loadIndex();
      toast(t`已导入 VeloTrace 路线「${json.name}」· ${fmtDistU(json.summary.length_m, 1)} ↑${fmtEleU(json.summary.gain_m)}`, 'ok', 5000);
      log('info', t`从 VeloTrace 导入实骑路线 ${json.name}（activity=${activityId}，${fmtDistU(json.summary.length_m, 2)}）`);
      return true;
    } catch (err) {
      toast(t`导入 VeloTrace 路线失败：${err.message}`, 'err', 6000);
      log('err', t`VeloTrace 复骑导入失败（${activityId}）：${err.message}`);
      return false;
    } finally {
      setLoading('vt-route', null);
    }
  }

  return { importVeloTraceActivityRoute, loadVeloTraceAthleteSummary, syncFromVeloTrace };
}
