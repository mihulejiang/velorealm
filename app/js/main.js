import { releaseTrainerLoad, FtmsTrainer, HeartRateMonitor, CyclingPowerMeter, CadenceSpeedSensor, SimulatedTrainer, bluetoothAvailable, rememberedBluetoothAvailable, percentToResistanceLevel } from './devices.js';
import {
  Route, Ride, PowerSmoother, trainerGrade, powerZone, isLoopRoute, repeatRouteJson, aheadGrades,
  shouldSuspendErg, isErgLowCadenceSpiral, ergRampStartWatts, computeErgRampTarget, POWER_ZONES,
} from './ride.js';
import { rideStats, BEST_WINDOWS, LiveMetricsTracker } from './stats.js';
import { drawRideChart, drawPowerCurve } from './ride-chart.js';
import { RideMap, BASEMAPS, gradeColor } from './map3d.js';
import { Profile } from './profile.js';
import { icon } from './icons.js';
import { saveRide, loadRide, clearRide, getHistory, stageFinishedRide, saveFinishedRide, updateHistoryRecord, listHistory, historyForRoute, deleteHistory, putRoute, listRoutes, deleteRoute,
  listWorkouts, putWorkout, deleteWorkout, listPlans, putPlan, deletePlan, exportBackup, importBackup, validateBackup } from './store.js';
import { buildRouteFromFile, reverseRouteJson, terrariumSampler } from './route-build.js';
import { findWorkout, timeline, workoutAt, stepWatts, stepPctRange, activeWorkoutCue, BUILTIN_WORKOUTS } from './workout.js';
import { analyzeRide, compliance, estimateFtpFromRide, aggregateRides } from './analysis.js';
import { HR_ZONES, hrZoneBpm, isoDate, setFtpOn } from './athlete.js';
import { buildAiContext } from './ai-export.js';
import { pendingPlanFor, addDays, clearRideLoadCache } from './plan.js';
import { initTraining } from './training-ui.js';
import { initIntervals } from './intervals-ui.js';
import { historyRecord, readFinishedRecord, bests, recordRouteElapsed, Ghost, Pacer } from './history.js';
import { rideToFit } from './fit.js';
import {
  unlockAudio, beepCountdown, beepStepChange, beepFinish,
  setVolume, setVoiceEnabled, speak, cancelSpeech,
  formatStepSpeech, formatClimbSpeech, formatRemainSpeech,
} from './audio.js';
import { parseDeepLink } from './deep-link.js';
import { defaultTileCache } from './tile-cache.js';
import { t, localeTag, getLang, saveLang, translateDom, localizeRoute } from './i18n.js';
import { fmtDist, fmtDistU, fmtEle, fmtEleU, fmtSpeed, distUnit, eleUnit, speedUnit, weightUnit, kgToDisplay, displayToKg, setUnits, defaultUnits, isImperial, UNIT_SYSTEMS } from './units.js';
import { initRouteLibrary } from './route-library-ui.js';
import { initSpindown } from './spindown-ui.js';
import { initVeloTrace } from './velotrace-ui.js';
import { initTileCacheUi } from './tile-cache-ui.js';

const $ = (id) => document.getElementById(id);
document.documentElement.lang = getLang() === 'en' ? 'en' : 'zh-CN';
translateDom(document.documentElement);
const ROUTES_BASE = '../routes/';
const SETTINGS_KEY = 'velorealm.settings';
const PHYSICS_MS = 100;
const HUD_MS = 500; // 数值卡片 2 Hz 稳态刷新，避免个位数高频抖动
const AUTOSAVE_MS = 5000;

const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`;
};

function loadStoredSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const storedSettings = loadStoredSettings();
const settings = { difficulty: 50, descent: 100, riderKg: 70, bikeKg: 8, ftp: 200, autoPause: true, ghost: true, powerSmooth: true, audio: true,
  audioVolume: 70, voice: false, advHud: true,
  pacerMode: storedSettings.pacerMode ?? (storedSettings.ghost === false ? 'off' : 'pb'),
  pacerWkg: 2.5, controlMode: 'sim', resistancePct: 30, ergManualWatts: 150, devices: {},
  laps: {}, workout: '', routeId: null, basemap: 'satellite', terrain: true, camera: 'chase', view: 'map',
  ftpHistory: [], lthr: null, maxHr: null, restHr: null, wPrimeKj: null,
  ...storedSettings };
if (!['off', 'pb', 'wkg'].includes(settings.pacerMode)) settings.pacerMode = settings.ghost === false ? 'off' : 'pb';
if (!['sim', 'erg', 'res'].includes(settings.controlMode)) settings.controlMode = 'sim';
// 3D 实景曾是镜头之一（开发版），现为独立的“地图 / 实景”画面开关；镜头只管地图
if (settings.camera === 'scene3d') { settings.camera = 'chase'; settings.view = 'scene3d'; }
if (!['first-person', 'chase', 'overhead', 'free'].includes(settings.camera)) settings.camera = 'chase';
if (!['map', 'scene3d'].includes(settings.view)) settings.view = 'map';
if (!settings.devices || typeof settings.devices !== 'object') settings.devices = {};
if (!UNIT_SYSTEMS.includes(settings.units)) settings.units = defaultUnits();
setUnits(settings.units);
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 忽略私密模式/配额异常 */ } };

const state = {
  route: null, ride: null, trainer: null, hr: null, pm: null, csc: null, paused: false,
  lastDataAt: 0, lastPmDataAt: 0, lastPmCadenceAt: 0, lastCscCadenceAt: 0, lastTrainerCadenceAt: 0, timedOut: false,
  sawCadence: false, zeroCadenceSince: 0, lowCadenceSince: 0,
  ergPaused: false, ergSuspendReason: null, ergLowCadenceWarn: false, ergRamp: null,
  lastSent: null, lastAttemptKey: null, lastSentAt: 0, sending: false, cumGain: [],
  lastPhysicsAt: performance.now(), startShown: false, finishShown: false,
  routeList: [], pendingSnap: null,
  pb: { best: null, bestTime: null, seg: {} }, ghost: null, pacerLabel: t`对比最好`,
  allTimeCurve: [], viewRec: null, finishView: null,
  wk: null, // 进行中的训练：{ workout, tl, startAt（开始时的骑行用时）, index, done, scale（强度系数）, adjust（各步增减秒数）, mode: erg|sim|res, rev }
  library: [...BUILTIN_WORKOUTS], // 课表库：内置 + 用户课表
  todayPlan: null, finishRec: null, finishSave: null, finishLoad: null,
  powerSmoother: new PowerSmoother(settings.powerSmooth ? 3000 : 0),
  liveMetrics: new LiveMetricsTracker(),
  loadingTasks: new Map(),
  dialogKind: null,
  guideDismissed: false,
  lastHudAt: 0,
  lastCountdown: null,
  lastFinishBeepAt: 0,
  routeLoopNotified: false,
  stepStats: { index: -1, sum: 0, n: 0 },
  vtAthlete: null,
  presetRouteCache: new Map(),
  tilePrecacheTask: null,
  spindown: null,
  voiceTracker: { inClimb: false, lastClimbAt: 0, announcedRemains: new Set() },
};

const isSpindownActive = () => state.spindown?.status === 'requested' || state.spindown?.status === 'stop-pedaling';

// ---------- 液态玻璃（移植自 VeloTrace components/ui/glass/liquidGlass.ts） ----------
// 位移贴图：只在边缘一圈折射背景，中间文字区不变形；只有 Chromium 能在 backdrop-filter 里渲染 SVG 滤镜
const LIQUID_MAP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none"><defs>
<linearGradient id="h" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="rgb(255,0,0)"/><stop offset="0.03" stop-color="rgb(208,0,0)"/><stop offset="0.07" stop-color="rgb(128,0,0)"/><stop offset="0.93" stop-color="rgb(128,0,0)"/><stop offset="0.97" stop-color="rgb(48,0,0)"/><stop offset="1" stop-color="rgb(0,0,0)"/></linearGradient>
<linearGradient id="v" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="rgb(0,255,0)"/><stop offset="0.12" stop-color="rgb(0,208,0)"/><stop offset="0.28" stop-color="rgb(0,128,0)"/><stop offset="0.72" stop-color="rgb(0,128,0)"/><stop offset="0.88" stop-color="rgb(0,48,0)"/><stop offset="1" stop-color="rgb(0,0,0)"/></linearGradient>
</defs><rect width="100" height="100" fill="url(#h)"/><rect width="100" height="100" fill="url(#v)" style="mix-blend-mode:screen"/></svg>`;
(function enableLiquidGlass() {
  $('liquidMap').setAttribute('href', `data:image/svg+xml,${encodeURIComponent(LIQUID_MAP_SVG)}`);
  const brands = navigator.userAgentData?.brands?.map((b) => b.brand) ?? [];
  const on = !matchMedia('(prefers-reduced-transparency: reduce)').matches
    && CSS.supports('backdrop-filter', 'url(#liquid-lens)')
    && brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b));
  document.documentElement.classList.toggle('liquid-glass', on);
})();

// ---------- 图标 ----------
function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    if (el.dataset.done) return;
    el.innerHTML = icon(el.dataset.icon, Number(el.dataset.size) || 16);
    el.dataset.done = '1';
  });
}
function setIcon(el, name) { el.dataset.icon = name; delete el.dataset.done; hydrateIcons(el.parentElement); }

// ---------- 提示与日志 ----------
function toast(text, kind = 'ok', ms = 3200) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = '<span class="dot"></span>';
  el.append(text);
  $('toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); el.addEventListener('animationend', () => el.remove(), { once: true }); }, ms);
}

function log(dir, text) {
  const line = document.createElement('div');
  line.className = dir;
  line.innerHTML = `<span class="t">${new Date().toLocaleTimeString(localeTag())}</span>`;
  line.append(text);
  const box = $('log');
  box.appendChild(line);
  while (box.childElementCount > 300) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}

// ---------- 加载状态与待出发轻提示 ----------
const loadingTimers = new Map();
function setLoading(key, text, timeoutMs = 0) {
  clearTimeout(loadingTimers.get(key));
  loadingTimers.delete(key);
  if (text) {
    state.loadingTasks.set(key, text);
    if (timeoutMs > 0) loadingTimers.set(key, setTimeout(() => setLoading(key, null), timeoutMs));
  } else {
    state.loadingTasks.delete(key);
  }
  const badge = $('loadingBadge');
  const active = [...state.loadingTasks.values()];
  if (active.length) {
    $('loadingText').textContent = active.at(-1);
    badge.classList.add('show');
  } else {
    badge.classList.remove('show');
  }
}

function updateReadyBanner() {
  const banner = $('readyBanner');
  const ride = state.ride;
  const dialogOpen = $('overlay').classList.contains('show');
  const panelOpen = $('trainPanel').classList.contains('open') || $('drawer').classList.contains('open') || $('historyDrawer').classList.contains('open');
  const shouldShow = !!state.route && !!ride && !ride.started && !ride.finished && !dialogOpen && !panelOpen && !state.pendingSnap;
  banner.classList.toggle('show', shouldShow);
  if (!shouldShow) return;
  const linked = state.trainer?.state === 'connected';
  banner.classList.toggle('idle', !linked);
  const wkTxt = state.wk ? t` · 课表：${state.wk.workout.name}` : '';
  $('readyText').textContent = linked
    ? (state.trainer.kind === 'sim'
      ? t`键盘模拟已开启 · 按 ↑ 加功率即可出发${wkTxt}`
      : t`已连接 ${state.trainer.name} · 开始踩踏即自动出发${wkTxt}`)
    : t`未连接骑行台 · 请先点左上角「骑行台」或「键盘模拟」${wkTxt}`;
}
$('btnReadyGuide').onclick = () => {
  state.guideDismissed = false;
  state.trainer?.state === 'connected' ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
};

function syncControls() {
  const ride = state.ride;
  const started = !!ride?.started;
  const finished = !!ride?.finished;
  const riding = started && !finished;
  const btnPause = $('btnPause');
  if (!started) {
    setIcon(btnPause.firstElementChild, 'play');
    btnPause.disabled = false;
    btnPause.title = state.trainer?.state === 'connected'
      ? t`开始踩踏即自动出发（点击隐藏遮挡弹窗）`
      : t`请先连接骑行台或开启键盘模拟`;
  } else if (finished) {
    setIcon(btnPause.firstElementChild, 'play');
    btnPause.disabled = true;
    btnPause.title = t`本次骑行已结束`;
  } else {
    setIcon(btnPause.firstElementChild, state.paused ? 'play' : 'pause');
    btnPause.disabled = false;
    btnPause.title = state.paused ? t`继续骑行（空格）` : t`暂停骑行（空格）`;
  }
  $('btnLap').disabled = !riding;
  $('btnFinish').disabled = !riding;
  $('btnReset').disabled = !started || !!state.finishSave;
  $('btnExport').disabled = !(ride?.samples?.length > 0);
  window.velorealmDesktop?.setRideActive?.(riding || !!state.finishSave, !!state.finishSave);
}

// ---------- 对话框与非阻塞确认框 ----------
let dialogRaf = 0;
function showDialog(html, { wide = false, kind = null, modal = null } = {}) {
  cancelAnimationFrame(dialogRaf);
  dialogRaf = 0;
  const ov = $('overlay');
  const dlg = $('dialog');
  if (!html) {
    state.dialogKind = null;
    ov.classList.remove('show', 'modal');
    dlg.removeAttribute('aria-modal');
    updateReadyBanner();
    return;
  }
  const isModal = modal ?? (kind !== 'welcome' && kind !== 'ready');
  state.dialogKind = kind;
  dlg.classList.toggle('wide', wide);
  dlg.innerHTML = html;
  if (isModal) dlg.setAttribute('aria-modal', 'true');
  else dlg.removeAttribute('aria-modal');
  hydrateIcons(dlg);
  dialogRaf = requestAnimationFrame(() => {
    dialogRaf = 0;
    ov.classList.toggle('modal', isModal);
    ov.classList.add('show');
    if (isModal) dlg.focus({ preventScroll: true });
    updateReadyBanner();
  });
}

$('overlay').addEventListener('click', (e) => {
  if (e.target !== $('overlay') || !$('overlay').classList.contains('modal')) return;
  if (state.dialogKind === 'confirm-finish' || state.dialogKind === 'record') restoreDialog();
});

let confirmQueue = Promise.resolve(false);
/** 非阻塞自定义模态确认框（基于原生 <dialog>.showModal()，不阻塞 100 ms 物理与 BLE 心跳） */
function confirmDialog({ title, body = '', okText = t`确定`, cancelText = t`取消`, danger = false, iconName = null }) {
  const run = () => new Promise((resolve) => {
    const dlg = $('confirmModal');
    const ic = iconName || (danger ? 'trash' : 'flag');
    if (dlg.open) dlg.close();
    dlg.returnValue = '';
    dlg.innerHTML = `
      <div class="dialog-ic${danger ? ' danger' : ''}"><span data-icon="${escapeHtml(ic)}" data-size="20"></span></div>
      <h2 id="confirmTitle">${escapeHtml(title)}</h2>
      ${body ? `<p id="confirmBody">${escapeHtml(body)}</p>` : '<p id="confirmBody" hidden></p>'}
      <form method="dialog" class="actions">
        <button class="btn" value="cancel"${danger ? ' autofocus' : ''}>${escapeHtml(cancelText)}</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" value="ok"${danger ? '' : ' autofocus'}>${escapeHtml(okText)}</button>
      </form>`;
    hydrateIcons(dlg);
    const onClose = () => {
      const ok = dlg.returnValue === 'ok';
      dlg.returnValue = '';
      resolve(ok);
    };
    dlg.addEventListener('close', onClose, { once: true });
    try {
      dlg.showModal();
    } catch {
      dlg.removeEventListener('close', onClose);
      resolve(false);
    }
  });
  confirmQueue = confirmQueue.then(run, run);
  return confirmQueue;
}

/** 非阻塞原生 <dialog> 表单弹窗，替代 window.prompt/alert，不阻塞 100 ms 物理与 BLE 心跳 */
function formDialog({ title, bodyHtml = '', okText = t`确定`, cancelText = t`取消`, iconName = 'pencil', extraButtons = [], onOpen = null, onSubmit = null }) {
  const run = () => new Promise((resolve) => {
    const dlg = $('formModal');
    if (dlg.open) dlg.close();
    dlg.returnValue = '';
    const extras = extraButtons.map((b) => `<button type="button" class="btn ${b.primary ? 'primary' : ''}" data-extra="${escapeHtml(b.value)}">${escapeHtml(b.label)}</button>`).join('');
    dlg.innerHTML = `
      <div class="dialog-ic"><span data-icon="${escapeHtml(iconName)}" data-size="20"></span></div>
      <h2 id="formModalTitle">${escapeHtml(title)}</h2>
      <form method="dialog" class="form-fields">
        ${bodyHtml}
        <div class="actions">
          <button type="button" class="btn" data-cancel="1">${escapeHtml(cancelText)}</button>
          ${extras}
          ${okText ? `<button type="submit" class="btn primary" value="ok">${escapeHtml(okText)}</button>` : ''}
        </div>
      </form>`;
    hydrateIcons(dlg);
    let result = null;
    const form = dlg.querySelector('form');
    dlg.querySelector('[data-cancel]')?.addEventListener('click', () => { result = null; dlg.close('cancel'); });
    dlg.querySelectorAll('[data-extra]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = onSubmit ? onSubmit(dlg, btn.dataset.extra) : { action: btn.dataset.extra };
        if (val === false) return;
        result = val;
        dlg.close(btn.dataset.extra);
      });
    });
    form?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const val = onSubmit ? onSubmit(dlg, 'ok') : true;
      if (val === false) return;
      result = val;
      dlg.close('ok');
    });
    const onClose = () => resolve(result);
    dlg.addEventListener('close', onClose, { once: true });
    try {
      dlg.showModal();
      onOpen?.(dlg);
    } catch {
      dlg.removeEventListener('close', onClose);
      resolve(null);
    }
  });
  confirmQueue = confirmQueue.then(run, run);
  return confirmQueue;
}

function formLine() {
  const f = state.vtAthlete?.form;
  if (!f || (f.tsb == null && f.ctl == null && f.atl == null)) return '';
  const tsb = f.tsb != null ? `${f.tsb > 0 ? '+' : ''}${f.tsb.toFixed(1)}` : '--';
  const ctl = f.ctl != null ? Math.round(f.ctl) : '--';
  const atl = f.atl != null ? Math.round(f.atl) : '--';
  return `<br><span class="plan-line"><span data-icon="activity" data-size="12"></span>${t`VeloTrace 今日状态：`}TSB ${escapeHtml(tsb)} · CTL ${escapeHtml(String(ctl))} · ATL ${escapeHtml(String(atl))}</span>`;
}
function welcomeDialog() {
  if (!state.route) return;
  showDialog(`<button class="icon-btn dialog-close" data-act="dismiss" title="${t`先关掉，自由浏览地图`}"><span data-icon="x"></span></button>
    <div class="dialog-ic"><span data-icon="bluetooth" data-size="22"></span></div>
    <h2>${escapeHtml(state.route.name)}</h2>
    <p>${fmtDistU(state.route.length, 1)} · ${t`爬升 ${fmtEleU(state.cumGain.at(-1) || 0)}`}<br>${t`连接骑行台后，开始踩踏即自动出发`}${planLine()}${formLine()}</p>
    <div class="actions">
      <button class="btn" data-act="dismiss">${t`先看路线`}</button>
      <button class="btn" data-act="sim"><span data-icon="keyboard"></span>${t`键盘模拟`}</button>
      <button class="btn primary" data-act="trainer"><span data-icon="bluetooth"></span>${t`连接骑行台`}</button>
    </div>`, { kind: 'welcome' });
}
function readyDialog(sim) {
  const name = state.trainer?.name || (sim ? t`键盘模拟器` : t`骑行台`);
  const p = Math.round(state.ride?.input.power || 0);
  const c = Math.round(state.ride?.input.cadence || 0);
  showDialog(`<button class="icon-btn dialog-close" data-act="dismiss" title="${t`隐藏弹窗，踩踏同样会自动出发`}"><span data-icon="x"></span></button>
    <div class="dialog-ic"><span data-icon="zap" data-size="22"></span></div>
    <h2>${t`准备出发`}</h2>
    <p>${sim
      ? t`按 <kbd>↑</kbd> <kbd>↓</kbd> 调功率（<kbd>Shift</kbd> ±50 W，<kbd>0</kbd> 停踩），有功率即自动出发`
      : t`请上车开始踩踏，检测到功率（> 0 W）后自动出发`}${planLine()}${formLine()}</p>
    <div class="live-pill"><span class="dot"></span><span>${t`已连`} <b>${escapeHtml(name)}</b> ${t`· 功率`} <b id="dlgPower">${p}</b> ${t`W · 踏频`} <b id="dlgCad">${c}</b> rpm</span></div>
    <p class="hint" id="dlgZeroHint" hidden>${t`已检测到踏频但功率仍为 0 W：请检查设备日志，确认骑行台是否在 FTMS 中上报功率。`}</p>
    <div class="actions">
      <button class="btn" data-act="open-training"><span data-icon="calendar"></span>${t`选课表`}</button>
      <button class="btn primary" data-act="dismiss">${t`收起弹窗`}</button>
    </div>`, { kind: 'ready' });
}
/** 主动提前结束骑行的确认弹窗 */
function confirmFinishDialog() {
  const ride = state.ride;
  if (!ride?.started || ride.finished) return;
  showDialog(`<button class="icon-btn dialog-close" data-act="close" title="${t`关闭`}"><span data-icon="x"></span></button>
    <div class="dialog-ic"><span data-icon="flag" data-size="22"></span></div>
    <h2>${t`结束并保存本次骑行？`}</h2>
    <p>${t`当前已骑 ${fmtDistU(ride.dist, 2)} · 用时 ${fmtTime(ride.elapsed)} · 均功 ${Math.round(ride.avgPower || 0)} W。`}<br>${t`保存后会记入骑行历史、更新当天训练计划，并打开分析与 FIT 导出页。`}</p>
    <div class="actions">
      <button class="btn" data-act="close">${t`继续骑行`}</button>
      <button class="btn primary" data-act="do-finish"><span data-icon="check"></span>${t`结束并保存`}</button>
    </div>`, { kind: 'confirm-finish' });
}
/** 出发前提示：当前选中的训练（若是今天的计划则注明） */
function planLine() {
  const wk = state.wk;
  if (!wk) return '';
  const label = state.todayPlan?.workoutId === wk.workout.id ? t`今天的计划：` : t`训练：`;
  return `<br><span class="plan-line"><span data-icon="dumbbell" data-size="12"></span>${label}${escapeHtml(wk.workout.name)} · ${fmtTime(wk.tl.total)}</span>`;
}
$('dialog').addEventListener('click', (e) => {
  const trigger = e.target.closest('[data-act]');
  const act = trigger?.dataset.act;
  if (!act) return;
  unlockAudio();
  if (act === 'trainer') $('btnTrainer').click();
  else if (act === 'sim') $('btnSim').click();
  else if (act === 'dismiss') { state.guideDismissed = true; showDialog(null); }
  else if (act === 'open-training') { state.guideDismissed = true; showDialog(null); training.open('library'); }
  else if (act === 'ask-finish') { confirmFinishDialog(); }
  else if (act === 'do-finish') {
    showDialog(null);
    if (state.ride?.finishNow()) { state.finishShown = true; onFinish({ early: !state.ride.routeCompleted }); }
  }
  else if (act === 'export') exportRide('fit');
  else if (act === 'export-tcx') exportRide('tcx');
  else if (act === 'vt-upload' && state.finishRec) uploadToVeloTrace(recordAsRide(state.finishRec), state.finishRec.routeId, { ftp: state.finishRec.ftp, workout: state.finishRec.workout }, trigger, state.finishRec, 'btnFinishVtOpen');
  else if (act === 'rec-vt-upload' && state.viewRec) uploadToVeloTrace(recordAsRide(state.viewRec), state.viewRec.routeId, { ftp: state.viewRec.ftp, workout: state.viewRec.workout }, trigger, state.viewRec, 'btnRecVtOpen');
  else if (act === 'icu-upload' && (state.finishRec || state.viewRec)) intervalsUi.upload(state.dialogKind === 'record' ? state.viewRec : state.finishRec, trigger);
  else if (act === 'icu-open') intervalsUi.open(trigger?.dataset.url);
  else if (act === 'vt-open') {
    const p = trigger.dataset.path || '/';
    window.velorealmDesktop?.openVeloTrace?.(p).then((ok) => {
      if (!ok) toast(t`未能打开 VeloTrace，请确认 VeloTrace 已安装或正在运行`, 'warn', 4500);
    });
  }
  else if (act === 'apply-ftp') {
    const nextFtp = Number(trigger.dataset.ftp);
    if (Number.isFinite(nextFtp) && nextFtp >= 50 && nextFtp <= 600) {
      applyFtp(Math.round(nextFtp));
      trigger.disabled = true;
      trigger.textContent = t`已更新为 ${Math.round(nextFtp)} W`;
      toast(t`FTP 已更新为 ${Math.round(nextFtp)} W 并记入历史`);
    }
  }
  else if (act === 'save-meta') { saveRecordMeta(); }
  else if (act === 'retry-save') saveFinish();
  else if (act === 'pending-fit' && state.finishSave) {
    const rec = state.finishSave.snap.finishedRecord;
    exportRide('fit', recordAsRide(rec), rec.routeId, { ftp: rec.ftp, workout: rec.workout });
  } else if (act === 'again') resetRide();
  else if (act === 'retry-load') boot();
  else if (act === 'resume') resumeSaved();
  else if (act === 'discard') discardSaved();
  else if (act === 'go') togglePause();
  else if (act === 'rec-fit' || act === 'rec-tcx') exportRide(act.slice(4), recordAsRide(state.viewRec), state.viewRec.routeId, { ftp: state.viewRec.ftp, workout: state.viewRec.workout });
  else if (act === 'ai-ride' && state.finishRec) copyAi(state.finishRec);
  else if (act === 'rec-ai' && state.viewRec) copyAi(state.viewRec);
  else if (act === 'close') restoreDialog();
});

// ---------- 骑行统计与曲线（完成页、历史详情共用） ----------
const fmtW = (w) => (w == null ? '--' : String(Math.round(w)));
const safeFtp = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 2000 ? Math.round(v) : Math.round(settings.ftp));
const WIN_LABEL = { 5: t`5 秒`, 60: t`1 分钟`, 300: t`5 分钟`, 1200: t`20 分钟` };
/** 运动员参数快照（随骑行记录保存，分析按当时的参数） */
const athleteSnapshot = () => ({ riderKg: settings.riderKg, lthr: settings.lthr, maxHr: settings.maxHr, restHr: settings.restHr, wPrimeKj: settings.wPrimeKj });
function detailHtml(samples, ftp, { workout = null, athlete = null } = {}) {
  ftp = safeFtp(ftp);
  const st = rideStats(samples, ftp);
  const an = analyzeRide(samples, { ...athleteSnapshot(), ...(athlete || {}), ftp });
  const cell = (label, value, unit = '') => `<div><span class="eyebrow">${label}</span><b>${value}${unit && value !== '--' ? `<em>${unit}</em>` : ''}</b></div>`;
  const zoneTotal = st.zones.reduce((a, b) => a + b, 0) || 1;
  const zones = POWER_ZONES.map((z, i) => ({ ...z, sec: st.zones[i] })).filter((z) => z.sec > 0);
  return `<div class="detail">
    <div class="stats compact">
      ${cell(t`标准化功率 NP`, fmtW(st.np), 'W')}${cell(t`强度 IF`, st.if == null ? '--' : st.if.toFixed(2))}${cell(t`训练负荷 TSS`, fmtW(st.tss))}${cell(t`最大功率`, fmtW(st.maxPower), 'W')}
      ${BEST_WINDOWS.map((w) => cell(t`最佳 ${WIN_LABEL[w]}`, fmtW(st.best[w]), 'W')).join('')}
      ${cell(t`平均心率`, fmtW(st.avgHr), 'bpm')}${cell(t`最高心率`, fmtW(st.maxHr), 'bpm')}${cell(t`平均踏频`, fmtW(st.avgCadence), 'rpm')}${cell(t`最高速度`, fmtSpeed(st.maxSpeedKmh, 1), speedUnit())}
      ${cell(t`变异指数 VI`, an.vi == null ? '--' : an.vi.toFixed(2))}${cell(t`效率 EF`, an.ef == null ? '--' : an.ef.toFixed(2))}
      <div title="${t`前后半程“均功/均心率”之比的下降；需 ≥20 分钟且心率完整。5% 以内通常表示有氧耐力足以支撑这个强度`}"><span class="eyebrow">${t`有氧解耦`}</span><b>${an.decoupling ? `${an.decoupling.pct.toFixed(1)}<em>%</em>` : '--'}</b></div>
      ${an.wbal ? cell(t`W′bal 最低`, (an.wbal.min / 1000).toFixed(1), 'kJ') : cell('W′bal', '--')}
    </div>
    <div class="zone-dist" title="${t`各功率区间用时（FTP ${ftp} W，0 W 计入 Z1）`}">
      <div class="zone-bar">${zones.map((z) => `<i style="flex:${z.sec};background:${z.color}" title="Z${z.z} ${z.name} ${fmtTime(z.sec)}"></i>`).join('')}</div>
      <div class="zone-legend">${zones.map((z) => `<span><i style="background:${z.color}"></i>Z${z.z} ${fmtTime(z.sec)} · ${Math.round((z.sec / zoneTotal) * 100)}%</span>`).join('')}</div>
    </div>
    ${hrZonesHtml(an)}
    ${workout ? complianceHtml(samples, workout) : ''}
    <canvas class="ride-chart${an.wbal ? ' tall' : ''}" id="rideChart"></canvas>
    <canvas class="curve-chart" id="curveChart"></canvas>
    <p class="detail-note">${t`按 FTP ${ftp} W 计算 · 做功 ${Math.round(st.workKj)} kJ · 移动 ${fmtTime(st.seconds)}`}${an.wbal ? t` · W′bal 以 FTP 近似 CP` : ''}${an.wbal || an.hrZones ? '' : t` · 在“训练 → 运动员”里填写心率与 W′ 后可看心率区间和 W′bal`}</p>
  </div>`;
}
function hrZonesHtml(an) {
  if (!an.hrZones) return '';
  const tot = an.hrZones.reduce((a, b) => a + b, 0) || 1;
  const zs = HR_ZONES.map((z, i) => ({ ...z, sec: an.hrZones[i] })).filter((z) => z.sec > 0);
  const refBpm = Math.round(Number(an.hrBasis.ref) || 0);
  return `<div class="zone-dist" title="${t`心率区间（按 ${escapeHtml(an.hrBasis.label)} ${refBpm} bpm，边界 ${hrZoneBpm(an.hrBasis).join(' / ')}）`}">
      <div class="zone-bar">${zs.map((z) => `<i style="flex:${z.sec};background:${z.color}" title="${t`心率 Z${z.z} ${z.name} ${fmtTime(z.sec)}`}"></i>`).join('')}</div>
      <div class="zone-legend"><span class="eyebrow">${t`心率`}</span>${zs.map((z) => `<span><i style="background:${z.color}"></i>Z${z.z} ${fmtTime(z.sec)} · ${Math.round((z.sec / tot) * 100)}%</span>`).join('')}</div>
    </div>`;
}
/** 课表逐步完成情况 */
function complianceHtml(samples, workout) {
  const rows = compliance(samples, workout.steps);
  const fmtT = (tg) => {
    if (!Array.isArray(tg) || tg.length < 2) return t`自由骑`;
    const a = Number(tg[0]), b = Number(tg[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return escapeHtml(String(tg[0] ?? ''));
    const ra = Math.round(a), rb = Math.round(b);
    return ra === rb ? `${ra}` : `${ra}–${rb}`;
  };
  const cls = (r) => (r == null ? '' : r < 0.95 ? 'under' : r > 1.05 ? 'over' : 'ok');
  const scaleTxt = Number.isFinite(workout.scale) && workout.scale !== 1 ? t` · 强度 ${Math.round(workout.scale * 100)}%` : '';
  return `<div class="comp"><div class="comp-head"><span class="eyebrow"><span data-icon="dumbbell" data-size="12"></span>${escapeHtml(workout.name)}${scaleTxt}</span><span class="eyebrow">${t`完成率 = 实际均功 / 目标均功`}</span></div>
    <table><thead><tr><th>${t`步骤`}</th><th>${t`时长`}</th><th>${t`目标 W`}</th><th>${t`实际 W`}</th><th>${t`完成率`}</th><th>${t`心率`}</th><th>${t`踏频`}</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${r.sec ? '' : 'skipped'}"><td>${r.index + 1}. ${escapeHtml(r.label)}</td><td>${fmtTime(r.sec)}<small>/${fmtTime(r.plannedSec)}</small></td><td>${fmtT(r.target)}</td><td>${fmtW(r.power)}</td><td class="${cls(r.ratio)}">${r.ratio == null ? '--' : `${Math.round(r.ratio * 100)}%`}</td><td>${fmtW(r.hr)}</td><td>${fmtW(r.cadence)}</td></tr>`).join('')}
    </tbody></table></div>`;
}
const RPE_LABELS = ['', t`1 极轻松`, t`2 很轻松`, t`3 轻松`, t`4 略轻松`, t`5 适中`, t`6 稍吃力`, t`7 吃力`, t`8 很吃力`, t`9 接近极限`, t`10 全力极限`];
function rideMetaFormHtml(rec) {
  const titleVal = rec?.title ?? '';
  const noteVal = rec?.note ?? '';
  const rpeVal = Number.isInteger(rec?.rpe) ? rec.rpe : '';
  const rpeOpts = `<option value="">${t`未评`}</option>` + Array.from({ length: 10 }, (_, i) => {
    const v = i + 1;
    return `<option value="${v}"${rpeVal === v ? ' selected' : ''}>${RPE_LABELS[v]}</option>`;
  }).join('');
  return `<div class="rec-meta-form">
    <div class="rec-meta-row">
      <label><span>${t`骑行标题（默认使用路线名）`}</span><input id="recTitleIn" class="text-input" maxlength="60" value="${escapeHtml(titleVal)}" placeholder="${escapeHtml(rec?.routeName || '')}"></label>
      <label><span>${t`主观体感 RPE`}</span><select id="recRpeIn" class="select-input">${rpeOpts}</select></label>
    </div>
    <label><span>${t`骑行备注（带入 AI 导出）`}</span><textarea id="recNoteIn" class="text-input" maxlength="300" placeholder="${t`记录体感、补给、状态或训练复盘…`}">${escapeHtml(noteVal)}</textarea></label>
    <div class="rec-meta-actions"><span class="hint" style="margin:0">${t`修改后仅保存在本机并同步进 AI Markdown 导出`}</span><button class="btn sm" data-act="save-meta"><span data-icon="check" data-size="14"></span>${t`保存备注`}</button></div>
  </div>`;
}

async function saveRecordMeta() {
  const rec = state.viewRec || state.finishRec;
  if (!rec) return;
  const title = ($('recTitleIn')?.value || '').trim().slice(0, 60);
  const note = ($('recNoteIn')?.value || '').trim().slice(0, 300);
  const rpeRaw = Number($('recRpeIn')?.value || 0);
  const rpe = Number.isInteger(rpeRaw) && rpeRaw >= 1 && rpeRaw <= 10 ? rpeRaw : null;
  const patch = { title: title || undefined, note: note || undefined, rpe: rpe ?? undefined };
  try {
    const updated = await enqueue(() => updateHistoryRecord(rec.id, patch));
    if (!updated) {
      toast(t`这条骑行记录已删除，无法保存备注`, 'warn', 4500);
      return;
    }
    if (updated.title) rec.title = updated.title; else delete rec.title;
    if (updated.note) rec.note = updated.note; else delete rec.note;
    if (updated.rpe != null) rec.rpe = updated.rpe; else delete rec.rpe;
    const h2 = $('dialog')?.querySelector('h2');
    if (h2 && state.viewRec === rec) h2.textContent = rec.title || rec.routeName;
    if ($('historyDrawer').classList.contains('open')) renderHistory();
    toast(t`已保存骑行标题与备注`);
    log('info', t`已更新骑行备注：${rec.title || rec.routeName}${rec.rpe ? t`（RPE ${rec.rpe}）` : ''}`);
  } catch (e) {
    toast(t`保存失败：${e.message}`, 'err', 5000);
  }
}

async function refreshAllTimeCurve() {
  const recs = await listHistory().catch(() => []);
  state.allTimeCurve = aggregateRides(recs).allTimeCurve;
  return state.allTimeCurve;
}

function showDetailDialog(html, samples, ftp, extra = {}) {
  ftp = safeFtp(ftp);
  showDialog(html, { wide: true, kind: extra.kind || 'detail' });
  const an = analyzeRide(samples, { ...athleteSnapshot(), ...(extra.athlete || {}), ftp });
  drawRideChart($('rideChart'), samples, ftp, { wbal: an.wbal });
  const cmp = state.allTimeCurve.length >= 2 ? state.allTimeCurve : null;
  drawPowerCurve($('curveChart'), an.curve, ftp, { compareCurve: cmp });
  refreshAllTimeCurve().then((curve) => {
    const cv = $('curveChart');
    if (cv && cv.isConnected && curve.length >= 2) drawPowerCurve(cv, an.curve, ftp, { compareCurve: curve });
  });
}
function showRecord(rec) {
  state.viewRec = rec;
  const hasSavedFtp = typeof rec.ftp === 'number' && Number.isFinite(rec.ftp) && rec.ftp > 0 && rec.ftp <= 2000;
  const ftp = safeFtp(rec.ftp);
  const heading = rec.title || rec.routeName;
  const vtPath = rec.velotraceActivityId ? `/activity/${encodeURIComponent(rec.velotraceActivityId)}` : '/';
  showDetailDialog(`<button class="icon-btn dialog-close" data-act="close" title="${t`关闭`}" aria-label="${t`关闭`}"><span data-icon="x"></span></button>
    <h2>${escapeHtml(heading)}</h2><p>${rec.title && rec.title !== rec.routeName ? `${escapeHtml(rec.routeName)} · ` : ''}${escapeHtml(new Date(rec.startWall).toLocaleString(localeTag()))}${rec.rpe ? ` · RPE ${rec.rpe}/10` : ''}${hasSavedFtp ? '' : `<br><small>${t`这条记录没有保存当时的 FTP，按当前 ${ftp} W 计算`}</small>`}</p>
    <div class="stats">
      <div><span class="eyebrow">${t`用时`}</span><b>${fmtTime(rec.elapsed)}</b></div>
      <div><span class="eyebrow">${t`均功`}</span><b>${Math.round(rec.avgPower || 0)}<em>W</em></b></div>
      <div><span class="eyebrow">${t`距离`}</span><b>${fmtDist(rec.dist, 2)}<em>${distUnit()}</em></b></div>
    </div>
    ${detailHtml(rec.samples, ftp, { workout: rec.workout, athlete: rec.athlete })}
    ${rideMetaFormHtml(rec)}
    <div class="actions"><button class="btn" data-act="vt-open" id="btnRecVtOpen" data-path="${escapeHtml(vtPath)}" ${rec.velotraceActivityId && window.velorealmDesktop ? '' : 'hidden'} title="${t`在 VeloTrace 中查看本次活动`}"><span data-icon="external-link"></span>${t`在 VeloTrace 中查看`}</button><button class="btn" data-act="rec-vt-upload" id="btnRecVtUpload" hidden title="${t`把这条记录以 FIT 上传到本机运行中的 VeloTrace`}"><span data-icon="upload"></span>${t`同步到 VeloTrace`}</button>${intervalsUi.buttonHtml(rec)}<button class="btn" data-act="rec-ai" title="${t`整理成 Markdown，复制后粘贴给你的 AI 助手`}"><span data-icon="copy"></span>${t`复制给 AI`}</button><button class="btn primary" data-act="rec-fit"><span data-icon="download"></span>${t`导出 FIT`}</button><button class="btn" data-act="rec-tcx">TCX</button><button class="btn" data-act="close"><span data-icon="x"></span>${t`关闭`}</button></div>`, rec.samples, ftp, { athlete: rec.athlete, kind: 'record' });
  refreshVeloTraceButton('btnRecVtUpload');
}
/** 关闭临时对话框后，回到当前骑行应有的状态（不强行弹出已收起的出发引导） */
function restoreDialog() {
  state.viewRec = null;
  const ride = state.ride;
  if (state.finishSave) return showFinishSave();
  if (ride?.finished && state.finishView) {
    showDetailDialog(...state.finishView);
    refreshVeloTraceButton('btnFinishVtUpload');
    const openBtn = $('btnFinishVtOpen');
    if (openBtn && state.finishRec?.velotraceSynced && window.velorealmDesktop) {
      openBtn.dataset.path = state.finishRec.velotraceActivityId ? `/activity/${encodeURIComponent(state.finishRec.velotraceActivityId)}` : '/';
      openBtn.hidden = false;
    }
  }
  else if (ride?.started && state.paused) {
    showDialog(`<div class="dialog-ic"><span data-icon="pause" data-size="22"></span></div><h2>${t`已暂停`}</h2><p>${t`按 <kbd>空格</kbd> 或点击下方按钮继续`}</p><div class="actions"><button class="btn" data-act="ask-finish">${t`结束并保存`}</button><button class="btn primary" data-act="go"><span data-icon="play"></span>${t`继续骑行`}</button></div>`, { kind: 'paused' });
  } else if (ride?.started || !state.route || state.guideDismissed) showDialog(null);
  else state.trainer?.state === 'connected' ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 地图与剖面 ----------
setLoading('map', t`正在加载路线与 3D 地形…`, 6000);
const rideMap = new RideMap($('map'), { basemap: settings.basemap, terrain: settings.terrain });
const profile = new Profile($('profile'), $('profileTip'));
rideMap.addEventListener('loading', (e) => setLoading('map', e.detail.loading ? (e.detail.text || t`正在加载地图…`) : null, e.detail.loading ? 5000 : 0));

rideMap.addEventListener('mode', (e) => {
  document.querySelectorAll('#camModes button').forEach((b) => {
    const active = b.dataset.mode === e.detail.mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  if (e.detail.byUser && state.ride?.started) toast(t`已切换到自由浏览，点“跟随”回到骑手`, 'warn', 2600);
});
document.querySelectorAll('#camModes button').forEach((b) => b.addEventListener('click', () => setCamera(b.dataset.mode)));
/** 地图镜头；在实景里点镜头按钮（或按 1–4）即切回地图并用该镜头 */
function setCamera(mode) {
  if (mode !== 'free') { settings.camera = mode; saveSettings(); }
  if (settings.view !== 'map') { settings.view = 'map'; saveSettings(); }
  deactivateScene3d();
  rideMap.setMode(mode);
  if (mode === 'free' && !state.ride?.started) rideMap.overview(700);
}

// ---------- 画面：地图 / 实景 ----------
// 两者互不影响：实景期间地图保持原镜头，切回即用；实景生成后保留，同一路线来回切换不重新生成，视角也保留。
function markView(view) {
  document.querySelectorAll('#viewModes button').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  // 镜头、3D 地形、底图只作用于地图：实景下变淡；点它们会切回地图再生效
  for (const el of [$('camModes'), $('btn3d'), $('btnBasemap')]) el.classList.toggle('dim', view !== 'map');
}
function setView(view) {
  settings.view = view; saveSettings();
  if (view === 'scene3d') activateScene3d();
  else deactivateScene3d();
}
document.querySelectorAll('#viewModes button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
markView('map'); // 打开应用时先显示地图；骑行开始或恢复时再按设置进入实景

// 顶栏左右两段在同一行放不下时逐级收紧：地图镜头只留图标 → 左侧设备与路线库只留图标 → 画面开关只留图标 → 右栏换到第二行。
// 按实测宽度判断（中英文文案长度不同），窄屏（≤760 px）由 CSS 固定分两行。
const TOOLBAR_FIT = ['fit-cam', 'fit-dev', 'fit-view', 'bars-stacked'];
function fitToolbars() {
  const cls = document.body.classList;
  cls.remove(...TOOLBAR_FIT);
  if (matchMedia('(max-width: 760px)').matches) return;
  const left = document.querySelector('.toolbar.left'), right = document.querySelector('.toolbar.right');
  const fits = () => right.getBoundingClientRect().left - left.getBoundingClientRect().right >= 12;
  for (const c of TOOLBAR_FIT) { if (fits()) break; cls.add(c); }
}
let fitQueued = false;
// 合并同一轮里的多次触发；不用 requestAnimationFrame（窗口在后台时会暂停，回到前台前顶栏一直是旧状态）
const queueFit = () => { if (fitQueued) return; fitQueued = true; queueMicrotask(() => { fitQueued = false; fitToolbars(); }); };
new ResizeObserver(queueFit).observe(document.documentElement); // 比 resize 事件可靠（缩放、全屏、窗口吸附都能收到）
matchMedia('(max-width: 760px)').addEventListener('change', queueFit); // 跨过窄屏断点时样式比尺寸回调晚生效，再算一次
new MutationObserver(queueFit).observe(document.querySelector('.toolbar.left'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
document.fonts?.ready.then(queueFit);
queueFit();

// 右侧数据栏：两张卡片竖排放不下时并成两列（仍在右侧）；窄屏由 CSS 在顶部并排
let hudInset = { top: 0, right: 0, bottom: 0 };
function fitHud() {
  const col = $('hudCol'), cls = document.body.classList;
  cls.remove('hud-wide');
  const narrow = matchMedia('(max-width: 760px)').matches;
  if (!narrow && col.scrollHeight > col.clientHeight + 1) cls.add('hud-wide');
  // 地图与实景的画面中心避开右侧数据栏。窄屏数据栏在顶部、与底栏之间只剩约 1/5 屏高，
  // 把骑手挪进去反而被提示条和底栏挡住（2026-12-16 实测），因此窄屏不偏移
  hudInset = narrow ? { top: 0, right: 0, bottom: 0 } : { top: 0, right: Math.round(innerWidth - col.getBoundingClientRect().left), bottom: 0 };
  rideMap.setViewInset(hudInset);
  scene3dState.scene?.setViewInset(hudInset);
}
let hudQueued = false;
const queueHud = () => { if (hudQueued) return; hudQueued = true; queueMicrotask(() => { hudQueued = false; fitHud(); }); };
{
  const ro = new ResizeObserver(queueHud);
  ro.observe(document.documentElement);
  // 窄屏提示与数据卡共用整行，按实际换行高度让位。
  new ResizeObserver(([entry]) => {
    const h = Math.ceil(entry.contentRect.height);
    document.body.style.setProperty('--status-offset', h ? h + 8 + 'px' : '0px');
  }).observe(document.querySelector('.status-stack'));
  for (const c of document.querySelectorAll('#hudCol .card')) ro.observe(c); // 卡片展开、收起、出现控功控件时
  matchMedia('(max-width: 760px)').addEventListener('change', queueHud);
  document.fonts?.ready.then(queueHud);
  queueHud();
}
/** 骑行开始、恢复时按设置还原画面与镜头 */
function restoreView() {
  if (settings.view === 'scene3d') { rideMap.setMode(settings.camera); activateScene3d(); } else setCamera(settings.camera);
}

// ---------- 3D 实景（L1）：按真实地图程序化生成的第三人称场景，按需加载 Three.js ----------
const scene3dState = { active: false, scene: null, routeBuilt: null, building: null };
async function ensureScene3d() {
  if (scene3dState.scene) return scene3dState.scene;
  const { Scene3D } = await import('./scene3d.js');
  if (scene3dState.scene) return scene3dState.scene;
  const sc = new Scene3D($('scene3d'));
  sc.setViewInset(hudInset);
  sc.addEventListener('progress', (e) => setLoading('scene3d', e.detail.text, 60000));
  sc.addEventListener('ready', (e) => {
    const d = e.detail;
    setLoading('scene3d', null);
    syncScene3dVisibility();
    log('info', t`3D 实景已生成：${d.chunks} 个近景地形块，卫星影像 z${d.satZoom}，${d.trees} 棵树，${d.buildings} 栋建筑，用时 ${(d.ms / 1000).toFixed(1)} s`);
    if (d.osmSource) log('info', t`3D 实景建筑与道路来源：${d.osmSource}`);
    else log('warn', t`OSM 建筑与道路加载失败，3D 实景中暂不显示：${d.osmError}`);
  });
  sc.addEventListener('quality', (e) => log('info', t`3D 实景帧率偏低（约 ${e.detail.fps} fps），已降低画质到第 ${e.detail.level} 档`));
  scene3dState.scene = sc;
  return sc;
}
async function buildScene3d() {
  const route = state.route;
  if (!route || scene3dState.routeBuilt === route) return;
  scene3dState.routeBuilt = route;
  setLoading('scene3d', t`正在生成 3D 实景…`, 60000);
  try {
    const sc = await ensureScene3d();
    if (scene3dState.routeBuilt !== route) return;
    const job = sc.setRoute(route); // 同步清空旧场景
    syncScene3dVisibility(); // 生成期间继续显示地图与进度，不露出空白天空
    await job;
  } catch (e) {
    if (scene3dState.routeBuilt !== route) return;
    scene3dState.routeBuilt = null;
    setLoading('scene3d', null);
    log('err', t`3D 实景生成失败：${e.message}`);
    toast(t`3D 实景生成失败，已切回地图`, 'warn', 3200);
    setView('map');
  }
}
function activateScene3d() {
  if (scene3dState.active) return;
  scene3dState.active = true;
  markView('scene3d');
  scene3dState.scene?.snapCamera(); // 隔了一段距离再回来，镜头直接就位不要转过来、飞过来
  syncScene3dVisibility();
  buildScene3d();
}
/** 只有实景生成完毕才盖住地图；生成中、失败时仍显示地图 */
function syncScene3dVisibility() {
  const show = scene3dState.active && !!scene3dState.scene?.ready;
  if ($('scene3d').hidden === !show) return;
  $('scene3d').hidden = !show;
  $('map').classList.toggle('behind-scene', show);
  if (!show) rideMap.resize();
}
function deactivateScene3d() {
  if (!scene3dState.active) return;
  scene3dState.active = false;
  markView('map');
  syncScene3dVisibility();
}

$('btn3d').classList.toggle('on', settings.terrain);
$('btn3d').setAttribute('aria-pressed', settings.terrain ? 'true' : 'false');
$('btn3d').onclick = () => {
  if (settings.view !== 'map') setView('map');
  settings.terrain = !settings.terrain; saveSettings();
  rideMap.setTerrain(settings.terrain);
  $('btn3d').classList.toggle('on', settings.terrain);
  $('btn3d').setAttribute('aria-pressed', settings.terrain ? 'true' : 'false');
  toast(settings.terrain ? t`3D 地形已开启` : t`3D 地形已关闭`);
};

$('basemapMenu').innerHTML = Object.entries(BASEMAPS).map(([id, b]) => `<button class="menu-item" role="menuitemradio" data-basemap="${escapeHtml(id)}">${escapeHtml(b.label)}</button>`).join('');
function markBasemap() {
  document.querySelectorAll('[data-basemap]').forEach((b) => {
    const active = b.dataset.basemap === settings.basemap;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', active ? 'true' : 'false');
  });
}
markBasemap();
$('basemapMenu').addEventListener('click', (e) => {
  const id = e.target.closest('[data-basemap]')?.dataset.basemap;
  if (!id) return;
  settings.basemap = id; saveSettings(); markBasemap();
  if (settings.view !== 'map') setView('map');
  rideMap.setBasemap(id);
  closeMenus();
});

const MENU_PAIRS = [['btnBasemap', 'basemapMenu'], ['btnSettings', 'settingsMenu']];
function closeMenus() {
  for (const [btn, menu] of MENU_PAIRS) {
    $(menu).classList.remove('open');
    $(btn).setAttribute('aria-expanded', 'false');
  }
}
MENU_PAIRS.forEach(([btn, menu]) => {
  $(btn).addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !$(menu).classList.contains('open');
    closeMenus();
    $(menu).classList.toggle('open', open);
    $(btn).setAttribute('aria-expanded', open ? 'true' : 'false');
  });
});
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) closeMenus(); });
function hideNonBlockingDialog() {
  if (state.dialogKind === 'welcome' || state.dialogKind === 'ready') showDialog(null);
}
$('btnBackup').onclick = () => {
  closeMenus();
  training.open('athlete');
  requestAnimationFrame(() => {
    const btn = $('trainBody').querySelector('[data-a="backup-export"]');
    btn?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
};
$('btnLog').onclick = () => { closeMenus(); hideNonBlockingDialog(); $('historyDrawer').classList.remove('open'); training.close(); $('drawer').classList.add('open'); updateReadyBanner(); };
$('btnLogClose').onclick = () => { $('drawer').classList.remove('open'); updateReadyBanner(); };

// ---------- 路线 ----------
async function loadIndex({ load = true } = {}) {
  const preset = (await (await fetch(`${ROUTES_BASE}index.json`, { cache: 'no-store' })).json()).map(localizeRoute);
  const mine = (await listRoutes().catch((e) => { log('err', t`读取导入路线失败：${e.message}`); return []; }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  state.imported = new Map(mine.map((j) => [j.id, j]));
  const list = [...preset, ...mine.map((j) => ({ id: j.id, name: j.name, length_m: j.summary.length_m, gain_m: j.summary.gain_m, imported: true }))];
  state.routeList = list;
  const sel = $('routeSel');
  const opt = (r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} · ${fmtDistU(r.length_m, 1)} ↑${fmtEleU(r.gain_m)}</option>`;
  sel.innerHTML = `<optgroup label="${t`预置路线`}">${preset.map(opt).join('')}</optgroup>`
    + (mine.length ? `<optgroup label="${t`我导入的`}">${list.filter((r) => r.imported).map(opt).join('')}</optgroup>` : '');
  sel.value = list.some((r) => r.id === settings.routeId) ? settings.routeId : list[0]?.id;
  sel.onchange = async () => {
    const nextId = sel.value;
    if (state.finishSave) { sel.value = state.entry.id; showFinishSave(); return; }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: t`切换路线？`,
        body: t`切换路线会结束当前未保存的骑行进度，确定继续？`,
        okText: t`切换路线`,
        danger: true,
      });
      if (!ok) { sel.value = state.entry.id; return; }
    }
    settings.routeId = nextId; saveSettings();
    try {
      await loadRoute(list.find((r) => r.id === nextId));
    } catch (e) {
      if (settings.routeId !== nextId) return;
      sel.value = settings.routeId = state.entry?.id || '';
      saveSettings();
      log('err', t`加载路线失败：${e.message}`);
      toast(t`加载路线失败：${e.message}`, 'err', 5000);
    }
  };
  if (load) await loadRoute(list.find((r) => r.id === sel.value));
}

let routeLoadId = 0;
async function loadRoute(entry) {
  if (state.finishSave) { showFinishSave(); return false; }
  const id = ++routeLoadId;
  setLoading('route', t`正在加载路线「${entry.name}」…`);
  try {
    const json = entry.imported
      ? state.imported.get(entry.id)
      : (state.presetRouteCache.get(entry.id) || await (async () => {
          const j = localizeRoute(await (await fetch(`${ROUTES_BASE}${entry.path}`, { cache: 'no-store' })).json());
          state.presetRouteCache.set(entry.id, j);
          return j;
        })());
    if (id !== routeLoadId) return false; // 较慢的旧请求只填充缓存，不覆盖新选择
    $('btnDelRoute').hidden = !entry.imported;
    $('btnRenameRoute').hidden = !entry.imported;
    $('btnReverseRoute').hidden = !entry.imported;
    state.entry = entry;
    state.baseJson = json;
    await applyRoute();
    return id === routeLoadId;
  } catch (e) {
    if (id !== routeLoadId) return false;
    throw e;
  } finally {
    if (id === routeLoadId) setLoading('route', null);
  }
}

/** 按当前圈数（环线）生成路线并装载 */
async function applyRoute() {
  const json = state.baseJson, loop = isLoopRoute(json);
  const laps = loop ? Math.max(1, Math.min(20, settings.laps?.[json.id] || 1)) : 1;
  $('lapsRow').classList.toggle('disabled', !loop);
  $('laps').disabled = !loop;
  $('laps').value = laps;
  state.route = new Route(repeatRouteJson(json, laps));
  const cg = [0];
  for (let i = 1; i < state.route.ele.length; i++) cg.push(cg[i - 1] + Math.max(0, state.route.ele[i] - state.route.ele[i - 1]));
  state.cumGain = cg;
  const route = state.route;
  profile.setRoute(route);
  try {
    await rideMap.setRoute(route);
  } catch (e) {
    log('err', t`地图加载路线失败（离线或 WebGL 不可用）：${e.message}`);
  }
  if (state.route !== route) return;
  if (scene3dState.active) buildScene3d();
  resetRide();
  await loadBests();
}

function rebuildPacer() {
  if (settings.pacerMode === 'off') {
    state.ghost = null;
    state.pacerLabel = t`对比最好`;
  } else if (settings.pacerMode === 'wkg') {
    state.ghost = state.route ? new Pacer(state.route, { wkg: settings.pacerWkg, rider: riderParams() }) : null;
    state.pacerLabel = t`领骑 ${Number(settings.pacerWkg || 2.5).toFixed(1)} W/kg`;
  } else {
    state.ghost = state.pb.best ? new Ghost(state.pb.best.samples) : null;
    state.pacerLabel = t`对比最好`;
  }
  state.lastHudAt = 0;
}

const routeKey = () => state.route.id;
async function loadBests() {
  const key = routeKey();
  const recs = await historyForRoute(key).catch((e) => { log('err', t`读取骑行记录失败：${e.message}`); return []; });
  if (routeKey() !== key) return; // 期间已切换路线
  state.pb = bests(recs);
  rebuildPacer();
  if (state.pb.best) {
    const pbTime = fmtTime(recordRouteElapsed(state.pb.best) ?? state.pb.best.elapsed);
    const pbDate = new Date(state.pb.best.startWall).toLocaleDateString(localeTag());
    log('info', settings.pacerMode === 'pb' && state.ghost ? t`个人最好 ${pbTime}（${pbDate}），幽灵骑手已就位` : t`个人最好 ${pbTime}（${pbDate}）`);
  }
}

function resetRide({ clearSnapshot = true } = {}) {
  if (state.finishSave) { showFinishSave(); return; }
  if (!state.route) return;
  if (state.ride?.started) { if (clearSnapshot) forget(); keepAwake(false); } // 主动重新开始：丢弃旧存档
  state.ride = new Ride(state.route, riderParams());
  state.ride.autoPause = settings.autoPause;
  state.powerSmoother.reset();
  state.liveMetrics.reset(settings.ftp, settings.wPrimeKj);
  cancelSpeech();
  Object.assign(state, {
    lastSent: null, lastAttemptKey: null, lastSentAt: 0, paused: false, startShown: false, finishShown: false,
    timedOut: false, sawCadence: false, zeroCadenceSince: 0, lowCadenceSince: 0,
    ergPaused: false, ergSuspendReason: null, ergLowCadenceWarn: false, ergRamp: null,
    finishView: null, finishRec: null, finishLoad: null, lastHudAt: 0, lastCountdown: null, routeLoopNotified: false,
    stepStats: { index: -1, sum: 0, n: 0 },
    voiceTracker: { inClimb: false, lastClimbAt: 0, announcedRemains: new Set() },
  });
  startWorkout(settings.workout, 0);
  syncControlModeUi();
  rideMap.setMode('free');
  rideMap.overview();
  syncControls();
  if (state.pendingSnap) return; // boot() 待展示恢复存档弹窗，不先闪出欢迎弹窗
  if (state.guideDismissed) { showDialog(null); updateReadyBanner(); }
  else state.trainer?.state === 'connected' ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 设备 ----------
const DEV_META = {
  ftms: { btn: 'btnTrainer', icon: 'bluetooth', label: t`骑行台`, title: t`连接蓝牙 FTMS 骑行台` },
  hr: { btn: 'btnHr', icon: 'heart', label: t`心率带`, title: t`连接蓝牙心率带` },
  pm: { btn: 'btnPm', icon: 'gauge', label: t`功率计`, title: t`连接独立蓝牙功率计（作为主功率源，保留骑行台控阻）` },
  csc: { btn: 'btnCsc', icon: 'repeat', label: t`踏频计`, title: t`连接独立蓝牙踏频/速度计（CSC 0x1816）` },
  sim: { btn: 'btnSim', icon: 'keyboard', label: t`键盘模拟`, title: t`没有骑行台时用键盘模拟` },
};
function paintDeviceBtn(kind, s, devName = '') {
  const m = DEV_META[kind];
  if (!m) return;
  const btn = $(m.btn);
  const ic = btn.querySelector('.dev-ic');
  const lbl = btn.querySelector('.lbl');
  const connecting = s === 'connecting';
  const reconnecting = s === 'reconnecting';
  const busy = connecting || reconnecting;
  btn.classList.toggle('on', s === 'connected');
  btn.classList.toggle('busy', busy);
  btn.classList.toggle('err', s === 'error');
  btn.disabled = connecting; // 重连中允许点击取消，不锁死按钮
  setIcon(ic, busy ? 'loader-2' : m.icon);
  const remembered = settings.devices?.[kind]?.name;
  if (s === 'connected') {
    lbl.textContent = kind === 'sim' ? t`模拟中` : (devName || m.label);
    btn.title = kind === 'sim' ? t`键盘模拟运行中，点击关闭` : t`已连接 ${devName || m.label}，点击断开`;
  } else if (reconnecting) {
    lbl.textContent = t`重连中…`;
    btn.title = t`设备重连中，点击取消重连`;
  } else if (connecting) {
    lbl.textContent = t`连接中…`;
    btn.title = t`正在连接蓝牙设备…`;
  } else {
    lbl.textContent = m.label;
    btn.title = remembered && kind !== 'sim' ? t`${m.title}（上次连接：${remembered}）` : m.title;
  }
}

function rememberDevice(dev) {
  if (!dev || dev.kind === 'sim') return;
  const id = dev.device?.id || '';
  const name = dev.name || '';
  if (!id && !name) return;
  settings.devices = { ...(settings.devices || {}), [dev.kind]: { id, name } };
  saveSettings();
}

function wireDevice(dev) {
  dev.addEventListener('log', (e) => log(e.detail.dir, `[${dev.name || dev.kind}] ${e.detail.text}`));
  dev.addEventListener('machine-status', (e) => onTrainerMachineStatus(e.detail));
  dev.addEventListener('status', (e) => {
    const s = e.detail.state;
    paintDeviceBtn(dev.kind, s, dev.name);
    log(s === 'error' ? 'err' : 'info', `[${dev.name || dev.kind}] ${e.detail.text}`);
    if (s === 'connected') {
      rememberDevice(dev);
      if (dev.kind === 'ftms' || dev.kind === 'sim') {
        state.lastSent = null; state.lastAttemptKey = null; state.timedOut = false; // 断线重连后立即补发坡度/ERG
        checkTrainerModeSupport(dev);
        if (state.ride?.finished && dev === state.trainer) finishTrainerControl(state.ride, dev);
      }
      toast(t`${dev.name} 已连接`);
    } else if (s === 'reconnecting') {
      toast(e.detail.text, 'warn');
    } else if (s === 'disconnected') {
      if (dev.kind === 'hr' && state.hr === dev) { state.hr = null; state.ride?.setInput({ heartRate: null }); }
      if (dev.kind === 'csc' && state.csc === dev) {
        state.csc = null;
        state.lastCscCadenceAt = 0;
        if (!state.trainer && !state.pm) state.ride?.setInput({ cadence: 0 });
      }
      if (dev.kind === 'pm' && state.pm === dev) {
        state.pm = null;
        state.lastPmDataAt = 0;
        state.lastPmCadenceAt = 0;
        if (!state.trainer) {
          state.powerSmoother.reset();
          state.ride?.setInput({ power: 0, ...(state.csc ? {} : { cadence: 0 }) });
        }
      }
      if ((dev.kind === 'ftms' || dev.kind === 'sim') && state.trainer === dev) {
        if (state.ride?.finished && state.finishLoad === t`正在确认骑行台阻力…`) {
          state.finishLoad = t`骑行台已断开，未确认降低阻力`;
          state.lastHudAt = 0;
          toast(state.finishLoad, 'warn', 6000);
        }
        state.trainer = null;
        state.lastTrainerCadenceAt = 0;
        if (!state.pm) {
          state.powerSmoother.reset();
          state.ride?.setInput({ power: 0, ...(state.csc && state.lastCscCadenceAt > 0 ? {} : { cadence: 0 }) });
        }
        state.timedOut = false;
        state.sawCadence = !!(state.csc && state.lastCscCadenceAt > 0);
        state.zeroCadenceSince = 0;
        state.lowCadenceSince = 0;
        state.ergPaused = false;
        state.ergSuspendReason = null;
        state.ergLowCadenceWarn = false;
        state.ergRamp = null;
        state.lastSent = null;
        state.lastAttemptKey = null;
      }
      if (e.detail.text !== t`已断开` && e.detail.text !== t`已停止`) toast(t`${dev.name || t`设备`}：${e.detail.text}`, 'err');
    }
    syncControls();
    updateReadyBanner();
  });
  dev.addEventListener('data', (e) => {
    const d = e.detail;
    const now = performance.now();
    const input = {};
    const cscActive = state.csc?.state === 'connected' && state.lastCscCadenceAt > 0 && now - state.lastCscCadenceAt < 3500;
    if (dev.kind === 'csc') {
      if (d.cadence != null) {
        input.cadence = Math.max(0, d.cadence);
        state.sawCadence = true;
        state.lastCscCadenceAt = now;
        if (input.cadence > 0) state.zeroCadenceSince = 0;
        else if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
      }
    } else if (dev.kind === 'pm') {
      if (d.power != null) {
        input.power = Math.max(0, d.power);
        state.powerSmoother.push(input.power, now);
      }
      if (d.cadence != null && !cscActive) {
        input.cadence = Math.max(0, d.cadence);
        state.sawCadence = true;
        state.lastPmCadenceAt = now;
        if (input.cadence > 0) state.zeroCadenceSince = 0;
        else if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
      } else if (!state.sawCadence && d.power != null) {
        if (d.power > 0) state.zeroCadenceSince = 0;
        else if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
      }
      state.lastPmDataAt = now;
      state.lastDataAt = now;
      state.timedOut = false;
    } else if (dev.kind !== 'hr') {
      const pmActive = state.pm?.state === 'connected' && state.lastPmDataAt > 0 && now - state.lastPmDataAt < 3500;
      const pmHasCad = pmActive && state.lastPmCadenceAt > 0 && now - state.lastPmCadenceAt < 3500;
      if (d.power != null && !pmActive) {
        input.power = Math.max(0, d.power);
        state.powerSmoother.push(input.power, now);
      }
      if (d.cadence != null && !cscActive && !pmHasCad) {
        input.cadence = Math.max(0, d.cadence);
        state.sawCadence = true;
        state.lastTrainerCadenceAt = now;
        if (input.cadence > 0) state.zeroCadenceSince = 0;
        else if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
      } else if (!state.sawCadence && !pmActive && d.power != null) {
        if (d.power > 0) state.zeroCadenceSince = 0;
        else if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
      }
      if (d.speedKmh != null && state.spindown) {
        state.spindown.lastSpeedKmh = d.speedKmh;
      }
      state.lastDataAt = now;
      state.timedOut = false;
    }
    if (d.heartRate != null && (dev.kind === 'hr' || !state.hr)) input.heartRate = d.heartRate;
    if (Object.keys(input).length) state.ride?.setInput(input);
  });
}

async function connectTrainer(kind) {
  unlockAudio();
  // 已连接或正在重连同类型设备：再次点击即为断开/取消重连
  if (state.trainer && state.trainer.kind === kind) {
    if (state.trainer.state === 'reconnecting') {
      state.trainer?.disconnect();
      toast(t`已取消骑行台重连`, 'warn', 2400);
      return;
    }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: kind === 'sim' ? t`关闭键盘模拟？` : t`断开骑行台？`,
        body: kind === 'sim' ? t`当前正在骑行中，确定关闭键盘模拟？` : t`当前正在骑行中，确定断开骑行台连接？`,
        okText: kind === 'sim' ? t`关闭模拟` : t`断开连接`,
        danger: true,
        iconName: kind === 'sim' ? 'keyboard' : 'bluetooth',
      });
      if (!ok) return;
    }
    state.trainer?.disconnect();
    toast(kind === 'sim' ? t`已停止键盘模拟` : t`骑行台已断开`, 'warn', 2400);
    return;
  }
  if (state.trainer) {
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: kind === 'sim' ? t`切换为键盘模拟？` : t`切换为真实骑行台？`,
        body: state.trainer.kind === 'sim' ? t`当前正在骑行中，切换将断开键盘模拟。确定继续？` : t`当前正在骑行中，切换将断开已连接的骑行台。确定继续？`,
        okText: t`确认切换`,
        iconName: kind === 'sim' ? 'keyboard' : 'bluetooth',
      });
      if (!ok) return;
    }
    state.trainer?.disconnect();
    state.trainer = null;
  }
  const dev = kind === 'sim' ? new SimulatedTrainer() : new FtmsTrainer();
  wireDevice(dev);
  const t0 = performance.now();
  try {
    await dev.connect();
    // 防止蓝牙配对窗口期间并发点开了另一个源（如模拟器）导致双源同时推数
    if (state.trainer && state.trainer !== dev) {
      const prev = state.trainer;
      state.trainer = null;
      prev?.disconnect();
    }
    state.trainer = dev;
    state.lastSent = null;
    state.lastAttemptKey = null;
    state.lastHudAt = 0;
    syncControls();
    if (state.ride && !state.ride.started) {
      if (state.guideDismissed) updateReadyBanner();
      else readyDialog(kind === 'sim');
    }
  } catch (e) {
    paintDeviceBtn(kind, 'disconnected');
    if (e.name === 'NotFoundError') {
      if (performance.now() - t0 < 350) {
        toast(t`未弹出蓝牙设备窗口：请使用系统 Chrome / Edge 打开，并检查系统蓝牙权限`, 'err', 6000);
        log('err', t`蓝牙选择窗口未弹出（可能是内置浏览器不支持 Web Bluetooth 或系统蓝牙权限被拒）`);
      }
      return;
    }
    paintDeviceBtn(kind, 'error');
    log('err', t`连接失败：${e.message}`);
    toast(t`连接失败：${e.message}`, 'err', 5000);
  }
}

async function connectHr() {
  unlockAudio();
  if (state.hr) {
    if (state.hr.state === 'reconnecting') {
      state.hr?.disconnect();
      toast(t`已取消心率带重连`, 'warn', 2400);
      return;
    }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: t`断开心率带？`,
        body: t`当前正在骑行中，确定断开心率带连接？`,
        okText: t`断开连接`,
        danger: true,
        iconName: 'heart',
      });
      if (!ok) return;
    }
    state.hr?.disconnect();
    toast(t`心率带已断开`, 'warn', 2400);
    return;
  }
  const dev = new HeartRateMonitor();
  wireDevice(dev);
  const t0 = performance.now();
  try {
    await dev.connect();
    if (state.hr && state.hr !== dev) {
      const prev = state.hr;
      state.hr = null;
      prev?.disconnect();
    }
    state.hr = dev;
  } catch (e) {
    paintDeviceBtn('hr', 'disconnected');
    if (e.name === 'NotFoundError') {
      if (performance.now() - t0 < 350) {
        toast(t`未弹出蓝牙设备窗口：请使用系统 Chrome / Edge 打开，并检查系统蓝牙权限`, 'err', 6000);
        log('err', t`心率带选择窗口未弹出（可能是内置浏览器不支持 Web Bluetooth 或蓝牙权限被拒）`);
      }
      return;
    }
    paintDeviceBtn('hr', 'error');
    log('err', t`心率带连接失败：${e.message}`);
    toast(t`心率带连接失败：${e.message}`, 'err');
  }
}

async function connectPm() {
  unlockAudio();
  if (state.pm) {
    if (state.pm.state === 'reconnecting') {
      state.pm?.disconnect();
      toast(t`已取消功率计重连`, 'warn', 2400);
      return;
    }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: t`断开独立功率计？`,
        body: t`当前正在骑行中，断开后将回退使用骑行台功率（如已连接）。确定断开？`,
        okText: t`断开连接`,
        danger: true,
        iconName: 'gauge',
      });
      if (!ok) return;
    }
    state.pm?.disconnect();
    toast(t`功率计已断开`, 'warn', 2400);
    return;
  }
  const dev = new CyclingPowerMeter();
  wireDevice(dev);
  const t0 = performance.now();
  try {
    await dev.connect();
    if (state.pm && state.pm !== dev) {
      const prev = state.pm;
      state.pm = null;
      prev?.disconnect();
    }
    state.pm = dev;
    log('info', t`已启用独立功率计「${dev.name}」作为主功率源`);
  } catch (e) {
    paintDeviceBtn('pm', 'disconnected');
    if (e.name === 'NotFoundError') {
      if (performance.now() - t0 < 350) {
        toast(t`未弹出蓝牙设备窗口：请使用系统 Chrome / Edge 打开，并检查系统蓝牙权限`, 'err', 6000);
        log('err', t`功率计选择窗口未弹出（可能是内置浏览器不支持 Web Bluetooth 或蓝牙权限被拒）`);
      }
      return;
    }
    paintDeviceBtn('pm', 'error');
    log('err', t`功率计连接失败：${e.message}`);
    toast(t`功率计连接失败：${e.message}`, 'err', 5000);
  }
}

async function connectCsc() {
  unlockAudio();
  if (state.csc) {
    if (state.csc.state === 'reconnecting') {
      state.csc?.disconnect();
      toast(t`已取消踏频/速度计重连`, 'warn', 2400);
      return;
    }
    if (state.ride?.started && !state.ride.finished) {
      const ok = await confirmDialog({
        title: t`断开独立踏频/速度计？`,
        body: t`当前正在骑行中，断开后将回退使用骑行台/功率计踏频。确定断开？`,
        okText: t`断开连接`,
        danger: true,
        iconName: 'repeat',
      });
      if (!ok) return;
    }
    state.csc?.disconnect();
    toast(t`踏频/速度计已断开`, 'warn', 2400);
    return;
  }
  const dev = new CadenceSpeedSensor();
  wireDevice(dev);
  const t0 = performance.now();
  try {
    await dev.connect();
    if (state.csc && state.csc !== dev) {
      const prev = state.csc;
      state.csc = null;
      prev?.disconnect();
    }
    state.csc = dev;
    log('info', t`已启用独立踏频/速度计「${dev.name}」作为主踏频源`);
  } catch (e) {
    paintDeviceBtn('csc', 'disconnected');
    if (e.name === 'NotFoundError') {
      if (performance.now() - t0 < 350) {
        toast(t`未弹出蓝牙设备窗口：请使用系统 Chrome / Edge 打开，并检查系统蓝牙权限`, 'err', 6000);
        log('err', t`踏频/速度计选择窗口未弹出`);
      }
      return;
    }
    paintDeviceBtn('csc', 'error');
    log('err', t`踏频/速度计连接失败：${e.message}`);
    toast(t`踏频/速度计连接失败：${e.message}`, 'err', 5000);
  }
}

/** 跨会话尝试静默重连上次保存的蓝牙设备（依赖浏览器 getDevices 权限，不支持时优雅跳过） */
async function tryAutoReconnectDevices() {
  paintDeviceBtn('ftms', 'disconnected');
  paintDeviceBtn('hr', 'disconnected');
  paintDeviceBtn('pm', 'disconnected');
  paintDeviceBtn('csc', 'disconnected');
  if (!rememberedBluetoothAvailable()) return;
  const saved = settings.devices || {};
  const tasks = [];
  if (saved.ftms && !state.trainer) {
    tasks.push((async () => {
      const dev = new FtmsTrainer();
      wireDevice(dev);
      const ok = await dev.connectRemembered(saved.ftms);
      if (ok && !state.trainer) {
        state.trainer = dev;
        state.lastSent = null;
        state.lastAttemptKey = null;
        syncControls();
        updateReadyBanner();
      } else if (ok) {
        dev.disconnect();
      } else {
        paintDeviceBtn('ftms', 'disconnected');
      }
    })());
  }
  if (saved.hr && !state.hr) {
    tasks.push((async () => {
      const dev = new HeartRateMonitor();
      wireDevice(dev);
      const ok = await dev.connectRemembered(saved.hr);
      if (ok && !state.hr) state.hr = dev;
      else if (ok) dev.disconnect();
      else paintDeviceBtn('hr', 'disconnected');
    })());
  }
  if (saved.pm && !state.pm) {
    tasks.push((async () => {
      const dev = new CyclingPowerMeter();
      wireDevice(dev);
      const ok = await dev.connectRemembered(saved.pm);
      if (ok && !state.pm) state.pm = dev;
      else if (ok) dev.disconnect();
      else paintDeviceBtn('pm', 'disconnected');
    })());
  }
  if (saved.csc && !state.csc) {
    tasks.push((async () => {
      const dev = new CadenceSpeedSensor();
      wireDevice(dev);
      const ok = await dev.connectRemembered(saved.csc);
      if (ok && !state.csc) state.csc = dev;
      else if (ok) dev.disconnect();
      else paintDeviceBtn('csc', 'disconnected');
    })());
  }
  await Promise.allSettled(tasks);
}

function needBluetooth() {
  if (bluetoothAvailable()) return true;
  toast(t`当前浏览器不支持蓝牙：请用桌面版 Chrome 或 Edge 打开`, 'err', 5000);
  log('err', t`当前浏览器不支持 Web Bluetooth（Safari / iOS 不支持）`);
  return false;
}
$('btnTrainer').onclick = () => needBluetooth() && connectTrainer('ftms');
$('btnHr').onclick = () => needBluetooth() && connectHr();
$('btnPm').onclick = () => needBluetooth() && connectPm();
$('btnCsc').onclick = () => needBluetooth() && connectCsc();
$('btnSim').onclick = () => connectTrainer('sim');

// ---------- 坡度 / ERG / 固定阻力挡 下发 ----------
function activeControlMode() {
  const w = state.wk && !state.wk.done ? state.wk : null;
  if (w) return w.mode;
  return settings.controlMode || 'sim';
}

function syncControlModeUi() {
  const mode = activeControlMode();
  document.querySelectorAll('#ctrlMode button').forEach((b) => {
    const active = b.dataset.cm === mode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  const hasActiveWk = !!(state.wk && !state.wk.done);
  const showAdjust = mode === 'res' || (mode === 'erg' && !hasActiveWk);
  const adj = $('ctrlAdjust');
  if (adj) adj.hidden = !showAdjust;
  if (mode === 'res') setText('ctrlVal', t`${Math.round(settings.resistancePct)}% 阻力`);
  else if (mode === 'erg' && !hasActiveWk) setText('ctrlVal', `${Math.round(settings.ergManualWatts)} W`);
}

function checkTrainerModeSupport(dev = state.trainer) {
  if (!dev || dev.state !== 'connected' || typeof dev.supports !== 'function') return;
  const mode = activeControlMode();
  if (mode === 'res' && !dev.supports('res')) {
    toast(t`当前骑行台不支持固定阻力模式（FTMS 0x04），已自动回退到坡度模拟`, 'warn', 5000);
    log('err', t`设备不支持 FTMS 0x04（固定阻力），自动降级到坡度模拟`);
    setControlMode('sim', { silent: true });
  } else if (mode === 'erg' && !dev.supports('erg')) {
    toast(t`当前骑行台不支持 ERG 目标功率（FTMS 0x05），已自动回退到坡度模拟`, 'warn', 5000);
    log('err', t`设备不支持 FTMS 0x05（ERG 控功），自动降级到坡度模拟`);
    setControlMode('sim', { silent: true });
  }
}

function setControlMode(mode, { silent = false } = {}) {
  if (!['sim', 'erg', 'res'].includes(mode)) return;
  const trn = state.trainer;
  if (trn?.state === 'connected' && typeof trn.supports === 'function' && !trn.supports(mode)) {
    const label = mode === 'res' ? t`固定阻力模式（FTMS 0x04）` : mode === 'erg' ? t`ERG 目标功率（FTMS 0x05）` : t`坡度模拟（FTMS 0x11）`;
    toast(t`当前骑行台不支持${label}，已保持坡度模拟`, 'warn', 4500);
    log('err', t`切换失败：设备不支持 ${label}`);
    mode = 'sim';
  }
  settings.controlMode = mode;
  saveSettings();
  if (state.wk && !state.wk.done) {
    state.wk.mode = mode;
    state.wk.rev++;
    renderWorkout(true);
  }
  state.lastSent = null;
  state.lastAttemptKey = null;
  state.ergPaused = false;
  state.ergSuspendReason = null;
  state.ergLowCadenceWarn = false;
  state.ergRamp = null;
  state.lowCadenceSince = 0;
  state.lastHudAt = 0;
  syncControlModeUi();
  if (!silent) {
    const msg = mode === 'erg'
      ? (state.wk && !state.wk.done ? t`ERG：骑行台锁定课表目标功率` : t`手动 ERG：锁定 ${settings.ergManualWatts} W`)
      : mode === 'res'
        ? t`固定阻力模式：${settings.resistancePct}%（可用 +/- 或 ,/. 调节）`
        : t`坡度模式：按路线坡度给阻力`;
    toast(msg, 'ok', 3200);
    log('info', t`切换控制模式：${msg}`);
  }
}

function adjustControlTarget(delta) {
  const mode = activeControlMode();
  if (mode === 'res') {
    settings.resistancePct = Math.max(0, Math.min(100, Math.round(settings.resistancePct + delta)));
    saveSettings();
    state.lastAttemptKey = null;
    syncControlModeUi();
    return true;
  }
  if (mode === 'erg' && !(state.wk && !state.wk.done)) {
    settings.ergManualWatts = Math.max(50, Math.min(1000, Math.round(settings.ergManualWatts + delta)));
    saveSettings();
    state.lastAttemptKey = null;
    syncControlModeUi();
    return true;
  }
  return false;
}

function sendGrade(now) {
  if (isSpindownActive()) return;
  const trn = state.trainer, ride = state.ride;
  if (!trn || trn.state !== 'connected' || state.sending || !ride || ride.finished) return;
  const w = workoutStatus();
  const mode = activeControlMode();
  const hasWkErg = !!(w && !w.done && mode === 'erg' && w.watts != null);
  const hasManualErg = !(w && !w.done) && mode === 'erg';
  const targetWatts = hasWkErg ? w.watts : hasManualErg ? settings.ergManualWatts : null;

  if (targetWatts != null) {
    if (typeof trn.supports === 'function' && !trn.supports('erg')) {
      checkTrainerModeSupport(trn);
      return;
    }
    const curCad = ride.input.cadence || 0;
    const curPow = ride.input.power || 0;
    if (ride.started && !state.paused && !ride.autoPaused && isErgLowCadenceSpiral({ cadence: curCad, power: curPow, targetWatts })) {
      if (!state.lowCadenceSince) state.lowCadenceSince = now;
    } else {
      state.lowCadenceSince = 0;
    }
    const lowCadenceMs = state.lowCadenceSince ? now - state.lowCadenceSince : 0;
    const rawSuspend = shouldSuspendErg({
      paused: state.paused,
      autoPaused: ride.autoPaused,
      started: ride.started,
      dataAgeMs: ride.started && state.lastDataAt ? now - state.lastDataAt : 0,
      zeroCadenceMs: state.zeroCadenceSince ? now - state.zeroCadenceSince : 0,
      lowCadenceMs,
      targetWatts,
      power: curPow,
      cadence: state.sawCadence ? curCad : null,
    });
    // 低踏频卸力后的迟滞恢复：踏频拉回 >= 48 rpm 才恢复 ERG，避免在 41/42 rpm 边界反复抖动
    const holdLowCadence = state.ergPaused && state.ergSuspendReason === 'low-cadence' && !state.paused && !ride.autoPaused && state.sawCadence && curCad < 48;
    const suspend = rawSuspend || holdLowCadence;
    state.ergLowCadenceWarn = !suspend && lowCadenceMs >= 2000;

    const wasSuspended = state.ergPaused;
    state.ergPaused = suspend;
    if (suspend) {
      state.ergRamp = null;
      const reason = (state.paused || ride.autoPaused || !ride.started)
        ? 'pause'
        : (lowCadenceMs >= 5000 || holdLowCadence) ? 'low-cadence' : 'zero-cadence';
      if (!wasSuspended && reason === 'low-cadence') {
        toast(t`踏频持续过低，ERG 已自动卸力防锁死；拉高踏频后将 4 秒平滑恢复`, 'warn', 4500);
        log('info', t`ERG 低踏频螺旋保护触发（${Math.round(curCad)} rpm / ${Math.round(curPow)} W vs 目标 ${targetWatts} W），释放阻力`);
      }
      state.ergSuspendReason = reason;
      const key = 'erg:pause';
      if (key !== state.lastAttemptKey || (state.lastSent !== 0 && now - state.lastSentAt >= 3000)) {
        state.sending = true;
        state.lastAttemptKey = key; state.lastSentAt = now;
        Promise.resolve(trn.setSimulation({ grade: 0, crr: ride.rider.crr, cw: 0.51 }))
          .then((res) => { state.lastSent = res?.ok ? 0 : null; })
          .finally(() => { state.sending = false; });
      }
      return;
    }

    if (wasSuspended) {
      const startWatts = ergRampStartWatts(curPow, targetWatts);
      if (startWatts < targetWatts) {
        state.ergRamp = { startedAt: now, startWatts, rampMs: 4000 };
        log('info', t`ERG 恢复：4 秒软斜坡 ${startWatts} → ${targetWatts} W`);
      } else {
        state.ergRamp = null;
      }
      state.ergSuspendReason = null;
      state.lastAttemptKey = null;
    }

    let sendWatts = targetWatts;
    let ramping = false;
    if (state.ergRamp) {
      const r = computeErgRampTarget({ targetWatts, startWatts: state.ergRamp.startWatts, elapsedMs: now - state.ergRamp.startedAt, rampMs: state.ergRamp.rampMs });
      sendWatts = r.watts;
      ramping = r.ramping;
      if (!ramping) state.ergRamp = null;
    }

    const key = `erg:${sendWatts}`;
    const minInterval = ramping ? 500 : 1000;
    if ((key !== state.lastAttemptKey && now - state.lastSentAt >= minInterval) || now - state.lastSentAt >= 3000) {
      state.sending = true;
      state.lastAttemptKey = key; state.lastSentAt = now;
      Promise.resolve(trn.setTargetPower(sendWatts))
        .then((res) => {
          if (res && res.result === 0x02) {
            toast(t`骑行台返回不支持 ERG 目标功率（0x05），已自动回退到坡度模拟`, 'warn', 5000);
            setControlMode('sim', { silent: true });
            return;
          }
          state.lastSent = res?.ok ? key : null;
        })
        .finally(() => { state.sending = false; });
    }
    return;
  }

  state.ergPaused = false;
  state.ergSuspendReason = null;
  state.ergLowCadenceWarn = false;
  state.ergRamp = null;
  state.lowCadenceSince = 0;

  if (mode === 'res') {
    if (state.paused) return;
    if (typeof trn.supports === 'function' && !trn.supports('res')) {
      checkTrainerModeSupport(trn);
      return;
    }
    const level = percentToResistanceLevel(settings.resistancePct, trn.resistanceRange);
    const key = `res:${level}`;
    if ((key !== state.lastAttemptKey && now - state.lastSentAt >= 500) || now - state.lastSentAt >= 3000) {
      state.sending = true;
      state.lastAttemptKey = key; state.lastSentAt = now;
      Promise.resolve(trn.setTargetResistance(level))
        .then((res) => {
          if (res && res.result === 0x02) {
            toast(t`骑行台返回不支持固定阻力模式（0x04），已自动回退到坡度模拟`, 'warn', 5000);
            setControlMode('sim', { silent: true });
            return;
          }
          state.lastSent = res?.ok ? key : null;
        })
        .finally(() => { state.sending = false; });
    }
    return;
  }

  if (state.paused) return;
  const g = trainerGrade(ride.position.grade, settings.difficulty / 100, settings.descent / 100);
  if ((g !== state.lastAttemptKey && now - state.lastSentAt >= 500) || now - state.lastSentAt >= 3000) {
    state.sending = true;
    state.lastAttemptKey = g; state.lastSentAt = now;
    Promise.resolve(trn.setSimulation({ grade: g, crr: ride.rider.crr, cw: 0.51 }))
      .then((res) => { state.lastSent = res?.ok ? g : null; })
      .finally(() => { state.sending = false; });
  }
}

// ---------- 物理：固定 100 ms 步长 ----------
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(1, (now - state.lastPhysicsAt) / 1000);
  state.lastPhysicsAt = now;
  const ride = state.ride;
  if (!ride || ride.finished || state.pendingSnap || state.finishSave) return;
  if (isSpindownActive()) return; // Spindown 校准加速期间不推进骑行、不误开骑、不下发控阻
  if (state.paused) {
    ride.addPauseTime(dt);
    // 手动暂停若恰逢上一条蓝牙指令在途，持续检查并在空档补发平路 0% 释放 ERG
    if (activeControlMode() === 'erg' && state.lastSent !== 0) sendGrade(now);
    return;
  }
  if ((state.trainer || state.pm) && state.lastDataAt > 0 && now - state.lastDataAt > 3000) {
    if (!state.timedOut) {
      state.timedOut = true;
      ride.setInput({ power: 0, cadence: 0 });
      state.powerSmoother.reset();
      state.powerSmoother.push(0, now);
    }
  }
  // 独立 CSC 踏频计超 3.5 s 无新包且无其他活跃踏频源时主动归零，防止停踩停发包卡死踏频阻断 ERG 保护
  if (state.csc?.state === 'connected' && state.lastCscCadenceAt > 0 && now - state.lastCscCadenceAt >= 3500) {
    const otherCadFresh = (state.lastPmCadenceAt > 0 && now - state.lastPmCadenceAt < 3500)
      || (state.lastTrainerCadenceAt > 0 && now - state.lastTrainerCadenceAt < 3500);
    if (!otherCadFresh) {
      if ((ride.input.cadence || 0) > 0) ride.setInput({ cadence: 0 });
      if (!state.zeroCadenceSince) state.zeroCadenceSince = now;
    }
  }
  const w = workoutStatus();
  // 有未完成课表时（或已在续骑模式下越过终点后），保持 continueAfterEnd=true，绝不截断距离或误自动完赛
  ride.continueAfterEnd = !!(w && !w.done) || ride.extended || (ride.routeCompleted && ride.dist > state.route.length);
  ride.target = w && !w.done ? { st: w.index, tw: w.watts } : null; // 随 1 Hz 记录点保存目标与步骤
  const wasRouteCompleted = ride.routeCompleted;
  ride.update(dt);
  if (ride.started && !ride.finished && !ride.autoPaused && w && !w.done) {
    if (state.stepStats.index !== w.index) state.stepStats = { index: w.index, sum: 0, n: 0 };
    state.stepStats.sum += Math.max(0, ride.input.power || 0);
    state.stepStats.n++;
    const leftSec = Math.ceil(w.stepLeft);
    if (settings.audio && leftSec >= 1 && leftSec <= 3 && state.lastCountdown !== `${w.index}:${leftSec}`) {
      state.lastCountdown = `${w.index}:${leftSec}`;
      beepCountdown();
    }
  }
  if (!wasRouteCompleted && ride.routeCompleted && !ride.finished && !state.routeLoopNotified) {
    state.routeLoopNotified = true;
    const isLoop = state.route.isLoop;
    toast(isLoop ? t`已到达路线终点，自动绕圈续骑以完成剩余课表` : t`已到达路线终点，自动折返续骑以完成剩余课表`, 'ok', 5000);
    log('info', isLoop ? t`路线已到终点，因训练课表未完成，切换为自动绕圈续骑` : t`路线已到终点，因训练课表未完成，切换为自动折返续骑`);
  }
  if (ride.started && !state.startShown) {
    state.startShown = true;
    state.lastHudAt = 0;
    showDialog(null);
    restoreView();
    keepAwake(true);
    syncControls();
    updateReadyBanner();
  }
  if (ride.finished && !state.finishShown) { state.finishShown = true; onFinish(); }
  if (ride.finished) {
    if (state.trainer?.kind === 'sim') state.trainer.speedKmh = 0;
    return;
  }
  if (state.trainer?.kind === 'sim') state.trainer.speedKmh = ride.speed * 3.6;
  sendGrade(now);
}, PHYSICS_MS);

// ---------- 渲染：地图/剖面 60 fps 平滑；指标读数 500 ms 稳态节流（彻底避免个位乱跳） ----------
const setText = (id, text) => { const el = $(id); if (el && el.textContent !== text) el.textContent = text; };
let lastFrame = performance.now(), lastSlow = 0;

function frame(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  const ride = state.ride, route = state.route;
  if (ride && route) {
    // 两次物理步之间按当前速度外推，镜头与标记逐帧连续移动；暂停、自动暂停、未出发或已完赛时停止踩踏与轮转动画
    const active = ride.started && !ride.finished && !state.paused && !ride.autoPaused;
    const leadSec = active ? Math.min((now - state.lastPhysicsAt) / 1000, 0.2) : 0;
    const lead = ride.speed * leadSec;
    const d = (ride.continueAfterEnd || ride.extended) ? ride.dist + lead : Math.min(route.length, ride.dist + lead);
    const g = state.ghost;
    const ghostOn = !!g && ride.started && !ride.finished;
    const ghostD = ghostOn ? Math.min(route.length, g.distAt(ride.elapsed + leadSec)) : null;
    rideMap.setGhost(ghostD);
    scene3dState.scene?.setGhost(ghostD);
    profile.setGhost(ghostD);
    const pNow = route.atTrack(d);
    if (scene3dState.active && scene3dState.scene?.ready) {
      scene3dState.scene.frame(d, dt, {
        speed: active ? ride.speed : 0,
        cadence: active ? (ride.input?.cadence || 0) : 0,
        grade: (pNow.grade || 0) / 100,
        moving: active,
      });
    } else rideMap.frame(d, dt);
    profile.setDist(d);
    profile.draw();
    render(d, now);
  }
  requestAnimationFrame(frame);
}

function render(d, now) {
  const ride = state.ride, route = state.route, inp = ride.input;
  const p = route.atTrack(d);
  // 数值卡片与幽灵骑手每 500 ms 更新一次（并配合 3 秒滚动平均功率），读数沉稳不闪眼
  if (now - state.lastHudAt >= HUD_MS) {
    state.lastHudAt = now;
    renderGhost(d);
    const rawPower = Math.max(0, inp.power || 0);
    const power = settings.powerSmooth ? state.powerSmoother.value(now) : rawPower;
    setText('mPower', String(Math.round(power)));
    setText('mWkg', (power / settings.riderKg).toFixed(1));
    const zone = powerZone(power, settings.ftp);
    setText('mZone', zone ? `Z${zone.z}` : '');
    if (zone) { $('mZone').style.setProperty('--zc', zone.color); $('mZone').title = t`${zone.name}（${Math.round((power / settings.ftp) * 100)}% FTP）`; }
    setText('mAvgP', String(Math.round(ride.avgPower || 0)));
    setText('mCad', String(Math.round(inp.cadence || 0)));
    setText('mHr', inp.heartRate ? String(Math.round(inp.heartRate)) : '--');
    setText('mSpeed', fmtSpeed(ride.speed * 3.6, 1));
    setText('mEle', fmtEle(p.ele));
    const g = p.grade;
    setText('gNow', g.toFixed(1));
    $('gNow').parentElement.style.color = gradeColor(g);
    const w = state.wk && !state.wk.done ? workoutAt(state.wk.tl, Math.max(0, ride.elapsed - state.wk.startAt), settings.ftp, state.wk.scale) : null;
    const ctrlMode = activeControlMode();
    const ergActive = !ride.finished && ((w && !w.done) ? (ctrlMode === 'erg' && w.watts != null) : (ctrlMode === 'erg'));
    const resActive = !ride.finished && ctrlMode === 'res';
    const ramping = ergActive && !state.ergPaused && !!state.ergRamp;
    const finishLoad = ride.finished && state.finishLoad;
    $('gradeCard').classList.toggle('erg-active', ergActive);
    $('gradeCard').classList.toggle('res-active', resActive);
    $('ergBadge').classList.toggle('paused', ergActive && (state.ergPaused || state.ergLowCadenceWarn));
    $('ergBadge').classList.toggle('ramping', ramping);
    $('ergBadge').classList.toggle('res', resActive);
    if (resActive) {
      setText('ergBadge', t`阻力 ${Math.round(settings.resistancePct)}%`);
    } else if (ergActive && state.ergPaused) {
      setText('ergBadge', t`ERG 已暂缓`);
    } else if (ramping) {
      setText('ergBadge', t`ERG 恢复中`);
    } else if (ergActive && state.ergLowCadenceWarn) {
      setText('ergBadge', t`踏频过低`);
    } else {
      setText('ergBadge', t`ERG 控功中`);
    }
    $('gradeSubSim').hidden = !!finishLoad || ergActive || resActive;
    $('gradeSubErg').hidden = !(finishLoad || ergActive || resActive);
    if (finishLoad) {
      setText('gradeSubErg', finishLoad);
    } else if (resActive) {
      setText('gradeSubErg', t`固定阻力挡 ${Math.round(settings.resistancePct)}% · 坡度仅影响车速`);
    } else if (state.ergPaused) {
      setText('gradeSubErg', state.ergSuspendReason === 'low-cadence'
        ? t`低踏频螺旋保护 · 阻力已释放，拉高踏频后恢复 ERG`
        : t`暂停或停踩中 · 阻力已释放，踩踏后 4 秒平滑恢复`);
    } else if (ramping) {
      setText('gradeSubErg', t`ERG 恢复中 · 4 秒软斜坡平滑拉升至目标功率`);
    } else if (state.ergLowCadenceWarn) {
      setText('gradeSubErg', t`踏频低于 42 rpm · 请提速踩踏，否则即将自动卸力`);
    } else {
      setText('gradeSubErg', t`骑行台锁目标功率 · 坡度仅影响车速`);
    }
    setText('gSent', typeof state.lastSent === 'number' ? state.lastSent.toFixed(1) : '--');
    setText('gDiff', String(settings.difficulty));
    setText('ghostLbl', state.pacerLabel || t`对比最好`);
    const gi = Math.min(p.i, state.cumGain.length - 1);
    if (d > route.length) {
      setText('rKmLbl', t`额外续骑`);
      setText('rKm', `+${fmtDist(d - route.length, 2)}`);
      setText('rUp', '0');
    } else {
      setText('rKmLbl', t`剩余`);
      setText('rKm', fmtDist(route.length - d, 2));
      setText('rUp', fmtEle(state.cumGain.at(-1) - state.cumGain[gi]));
    }
    setText('tTime', fmtTime(ride.elapsed));
    const ap = ride.started && !ride.finished && ride.autoPaused;
    setText('tTimeLbl', ap ? t`已自动暂停` : state.paused ? t`已手动暂停` : t`用时`);
    $('tTimeLbl').classList.toggle('paused', ap || state.paused);
    setText('tDist', fmtDist(d, 2));
    setText('tGain', fmtEle(d > route.length ? Math.max(state.cumGain.at(-1) || 0, ride.eleGain) : state.cumGain[gi]));
    const pct = Math.min(100, (d / route.length) * 100);
    setText('tPct', String(Math.floor(pct)));
    $('progressBar').style.width = `${pct}%`;
    // 若准备出发弹窗正开着，同步刷新弹窗里的实时功率/踏频反馈
    if (state.dialogKind === 'ready') {
      setText('dlgPower', String(Math.round(rawPower)));
      setText('dlgCad', String(Math.round(inp.cadence || 0)));
      const zh = $('dlgZeroHint');
      if (zh) zh.hidden = !((inp.cadence || 0) > 0 && rawPower === 0);
    }
    if ($('spindownModal')?.open) {
      const sdSpd = state.spindown?.lastSpeedKmh ?? (ride.speed * 3.6);
      setText('sdLiveSpeed', fmtSpeed(sdSpd || 0, 1));
    }
    if (settings.advHud && !$('advHud')?.classList.contains('collapsed')) {
      const lm = state.liveMetrics.update(ride.samples, { ftp: settings.ftp, wPrimeKj: settings.wPrimeKj, energyJ: ride.energyJ });
      setText('hudNp', lm.np == null ? '--' : `${Math.round(lm.np)}`);
      setText('hudIf', lm.if == null ? '--' : lm.if.toFixed(2));
      setText('hudTss', lm.tss == null ? '--' : `${Math.round(lm.tss)}`);
      setText('hudKj', `${Math.round(lm.workKj)}`);
      const wbalEl = $('hudWbal');
      if (wbalEl) {
        const wHtml = `${lm.wbalKj.toFixed(1)}<em>kJ</em>`;
        if (wbalEl.innerHTML !== wHtml) wbalEl.innerHTML = wHtml;
      }
      const wbar = $('hudWbalBar');
      if (wbar) {
        wbar.style.width = `${lm.wbalPct.toFixed(1)}%`;
        wbar.style.backgroundColor = lm.wbalPct < 20 ? 'var(--destructive)' : lm.wbalPct < 45 ? 'var(--effort)' : 'var(--primary)';
      }
      const wcell = $('hudWbalCell');
      if (wcell) wcell.title = lm.wPrimeDefault ? t`无氧能量储备 W′bal（总储备 ${lm.wPrimeKj} kJ，默认值，可在运动员页自定义）` : t`无氧能量储备 W′bal（总储备 ${lm.wPrimeKj} kJ）`;
    }
    if (settings.voice && ride.started && !ride.finished && !state.paused && !ride.autoPaused) {
      const remainM = Math.max(0, route.length - d);
      const vt = state.voiceTracker;
      if (g >= 5.0 && !vt.inClimb && now - vt.lastClimbAt >= 45000) {
        vt.inClimb = true;
        vt.lastClimbAt = now;
        speak(formatClimbSpeech(g, remainM > 0 ? remainM / 1000 : null));
      } else if (g < 3.5) {
        vt.inClimb = false;
      }
      if (d < route.length && route.length > 1000) {
        for (const m of [5000, 2000, 1000, 500]) {
          if (route.length > m + 200 && remainM <= m && remainM > m - 80 && !vt.announcedRemains.has(m)) {
            vt.announcedRemains.add(m);
            speak(formatRemainSpeech(m));
            break;
          }
        }
      }
    }
    $('btnExport').disabled = !(ride.samples.length > 0);
  }
  if (now - lastSlow > 400) { renderAhead(d); renderSegment(d); renderWorkout(); lastSlow = now; }
}

function renderGhost(d) {
  const ride = state.ride, g = state.ghost;
  const on = !!g && ride.started && !ride.finished;
  $('ghostRow').classList.toggle('show', on);
  if (!on) return;
  const gap = g.gap(d, ride.elapsed); // 正数落后
  setText('ghostGap', `${gap > 0 ? '+' : '−'}${fmtTime(Math.abs(gap))}`);
  $('ghostGap').className = gap > 0.5 ? 'behind' : gap < -0.5 ? 'ahead' : '';
}

function renderAhead(d) {
  const route = state.route, ride = state.ride, bars = $('aheadBars');
  if (bars.childElementCount !== 10) bars.innerHTML = '<i></i>'.repeat(10);
  const grades = aheadGrades(route, d, !!(ride?.continueAfterEnd || ride?.extended), 10, 100);
  let sum = 0, n = 0;
  [...bars.children].forEach((el, k) => {
    const g = grades[k];
    if (g == null) {
      el.style.height = '3px';
      el.style.backgroundColor = 'rgba(255,255,255,.08)';
      el.title = '';
      return;
    }
    sum += g; n++;
    el.style.height = `${Math.max(8, Math.min(100, (Math.max(g, 0) / 12) * 100))}%`;
    el.style.backgroundColor = gradeColor(g);
    el.title = t`前方 ${fmtEle(k * 100)}–${fmtEle((k + 1) * 100)} ${eleUnit()}：${g.toFixed(1)}%`;
  });
  setText('aheadAvg', n ? t`均 ${(sum / n).toFixed(1)}%` : '');
}

function renderSegment(d) {
  const ride = state.ride, pill = $('segPill');
  const segs = state.route.segments.filter((s) => s.timed);
  const seg = segs.find((s) => d >= s.start_m && d < s.end_m) || segs.find((s) => d >= s.start_m - 400 && d < s.end_m + 600);
  if (!seg) { pill.classList.remove('show'); return; }
  const r = ride.segmentResult(seg.id);
  setText('segName', seg.name || seg.id);
  pill.classList.toggle('done', !!r?.done);
  let html;
  if (!r) html = `${fmtEle(Math.max(0, seg.start_m - d))}<em>${t`${eleUnit()} 后开始计时`}</em>`;
  else if (!r.done) html = `${fmtTime(r.time)}<em>${t`剩余 ${fmtDistU(seg.end_m - d, 2)}`}</em>`;
  else html = `${fmtTime(r.time)}<em>${t`完成`}</em>`;
  if ($('segMain').innerHTML !== html) $('segMain').innerHTML = html;
  pill.classList.add('show');
}

function playFinishBeep() {
  const now = performance.now();
  if (!settings.audio || now - state.lastFinishBeepAt < 2000) return;
  state.lastFinishBeepAt = now;
  beepFinish();
}

const fmtDelta = (s) => `${s > 0 ? '+' : '−'}${fmtTime(Math.abs(s))}`;
let finishControlAttempt = 0;
async function finishTrainerControl(ride, trainer) {
  const attempt = ++finishControlAttempt;
  const isCurrent = () => state.ride === ride && state.trainer === trainer && attempt === finishControlAttempt;
  state.lastSent = null;
  state.ergPaused = false;
  state.ergRamp = null;
  state.ergLowCadenceWarn = false;
  state.ergSuspendReason = null;
  state.lowCadenceSince = 0;
  state.finishLoad = t`正在确认骑行台阻力…`;
  const setting = await releaseTrainerLoad(trainer, ride.rider.crr, isCurrent);
  if (!isCurrent()) return;
  if (setting) {
    const label = setting.grade === 0 ? t`平路 0%` : t`最低目标功率 ${setting.watts} W`;
    state.finishLoad = setting.grade === 0 ? null : t`骑行台已确认：${label}`;
    state.lastSent = setting.grade ?? null;
    log('info', t`骑行已结束，骑行台已确认：${label}`);
  } else {
    state.finishLoad = t`骑行台未确认降低阻力，请手动检查`;
    log('err', state.finishLoad);
    toast(state.finishLoad, 'warn', 6000);
  }
  state.lastHudAt = 0;
}

function onFinish({ early = false } = {}) {
  const ride = state.ride;
  const workoutCompleted = state.wk ? !!state.wk.done : null;
  state.lastHudAt = 0;
  renderWorkout();
  playFinishBeep();
  if (state.trainer?.state === 'connected') finishTrainerControl(ride, state.trainer);
  const rec = historyRecord(ride, routeKey(), state.route.name);
  rec.ftp = settings.ftp; // IF/TSS 按当时的 FTP 计算
  rec.athlete = athleteSnapshot();
  rec.workout = state.wk ? resolvedWorkout() : null;
  if (state.wk) rec.workoutCompleted = workoutCompleted;
  if (early) rec.partial = true;
  state.finishRec = rec;
  // 与此前的最好比（恢复后再次完赛时排除自己；提前结束未完路线不参与路线 PB 比较）
  const prev = !early && state.pb.best && state.pb.best.id !== rec.id ? state.pb.best : null;
  const curRouteTime = recordRouteElapsed(rec);
  const prevRouteTime = prev ? recordRouteElapsed(prev) : null;
  const isNewPb = curRouteTime != null && prevRouteTime != null && curRouteTime < prevRouteTime;
  const prevSeg = state.pb.seg;
  const segs = state.route.segments.filter((s) => s.timed).map((s) => {
    const r = ride.segmentResult(s.id);
    if (!r?.done) return '';
    const pbT = state.pb.best?.id === rec.id ? null : prevSeg[s.id];
    const cmp = pbT == null ? '' : r.time < pbT ? ` <span class="pb">${t`个人最好！`}</span>` : ` <em>${fmtDelta(r.time - pbT)}</em>`;
    return `<div class="wide"><span class="eyebrow">${escapeHtml(s.name || s.id)}</span><b>${fmtTime(r.time)}${cmp}</b></div>`;
  }).join('');
  const verdict = early
    ? t`已提前结束并保存（完成路线 ${Math.min(100, Math.round((ride.dist / state.route.length) * 100))}%）`
    : !prev || curRouteTime == null || prevRouteTime == null ? t`第一次完成这条路线` : isNewPb
      ? `<span class="pb">${t`新的个人最好！`}</span>${t`比之前快 ${fmtTime(prevRouteTime - curRouteTime)}`}`
      : t`比个人最好慢 ${fmtTime(curRouteTime - prevRouteTime)}`;
  const snap = ride.snapshot();
  snap.finishedRecord = rec; // IndexedDB preserves the shared samples array within this snapshot.
  const titleHtml = early ? t`已保存 ${escapeHtml(state.route.name)}` : t`完成 ${escapeHtml(state.route.name)}`;
  const ftpEst = estimateFtpFromRide(ride.samples, { workout: rec.workout, currentFtp: settings.ftp });
  const ftpBannerHtml = ftpEst?.isNew
    ? `<div class="ftp-banner"><div>${t`检测到新估算 FTP：<b>${ftpEst.estimatedFtp} W</b>（+${ftpEst.delta} W）`}<small>${ftpEst.method === 'ramp_1m' ? t`原 ${settings.ftp} W · 依据 Ramp 最佳 1 分钟 ${ftpEst.basisWatts} W × 0.75` : t`原 ${settings.ftp} W · 依据 最佳 20 分钟 ${ftpEst.basisWatts} W × 0.95`}</small></div><button class="btn sm primary" data-act="apply-ftp" data-ftp="${ftpEst.estimatedFtp}">${t`一键更新 FTP`}</button></div>`
    : '';
  const finishHtml = `<div class="dialog-ic"><span data-icon="${isNewPb ? 'trophy' : 'flag'}" data-size="22"></span></div>
    <h2>${titleHtml}</h2><p>${verdict}<br>${escapeHtml(new Date().toLocaleString(localeTag()))}</p>
    ${ftpBannerHtml}
    <div class="stats">
      <div><span class="eyebrow">${t`用时`}</span><b>${fmtTime(ride.elapsed)}</b></div>
      <div><span class="eyebrow">${t`均功`}</span><b>${Math.round(ride.avgPower || 0)}<em>W</em></b></div>
      <div><span class="eyebrow">${t`距离`}</span><b>${fmtDist(ride.dist, 2)}<em>${distUnit()}</em></b></div>
      ${segs}
    </div>
    ${detailHtml(ride.samples, settings.ftp, { workout: rec.workout, athlete: rec.athlete })}
    ${rideMetaFormHtml(rec)}
    <div class="actions"><button class="btn" data-act="vt-open" id="btnFinishVtOpen" data-path="/" hidden title="${t`在 VeloTrace 中查看本次活动`}"><span data-icon="external-link"></span>${t`在 VeloTrace 中查看`}</button><button class="btn" data-act="vt-upload" id="btnFinishVtUpload" hidden title="${t`将本次骑行 FIT 直接发送到本机运行中的 VeloTrace`}"><span data-icon="upload"></span>${t`同步到 VeloTrace`}</button>${intervalsUi.buttonHtml(state.finishRec)}<button class="btn" data-act="ai-ride" title="${t`整理成 Markdown，复制后粘贴给你的 AI 助手`}"><span data-icon="copy"></span>${t`复制给 AI`}</button><button class="btn primary" data-act="export"><span data-icon="download"></span>${t`导出 FIT`}</button><button class="btn" data-act="export-tcx">TCX</button><button class="btn" data-act="again"><span data-icon="rotate-ccw"></span>${t`再骑一次`}</button></div>`;
  state.finishView = [finishHtml, ride.samples, settings.ftp, { athlete: rec.athlete, kind: 'finish' }];
  state.finishSave = { snap, busy: false, staged: false, error: '' };
  if (ftpEst?.isNew) log('info', t`检测到新估算 FTP：${ftpEst.estimatedFtp} W（+${ftpEst.delta} W）`);
  saveFinish();
  keepAwake(false);
}

function showFinishSave() {
  const { error, staged } = state.finishSave;
  const message = error
    ? `${escapeHtml(error)}<br>${staged ? t`已保留恢复快照，可在这里重试或重新打开后继续保存。` : t`请保持页面打开并重试，也可先导出 FIT 保留骑行数据。`}`
    : t`正在保存骑行记录…`;
  showDialog(`<h2>${error ? t`骑行记录尚未保存` : t`骑行已结束`}</h2><p>${message}</p>
    <div class="actions"><button class="btn" data-act="pending-fit">${t`导出 FIT`}</button>${error ? `<button class="btn primary" data-act="retry-save">${t`重试保存`}</button>` : ''}</div>`, { kind: 'finish-save' });
}

async function saveFinish() {
  const pending = state.finishSave;
  if (!pending || pending.busy) return;
  const { snap } = pending;
  const rec = snap.finishedRecord;
  pending.busy = true;
  pending.error = '';
  showFinishSave();
  syncControls();
  try {
    const result = await enqueue(async () => {
      if (!pending.staged) {
        // A separate checkpoint survives an aborted history transaction or a renderer restart.
        try {
          const stage = await stageFinishedRide(snap);
          if (stage.deleted) return stage;
          pending.staged = stage.staged;
        }
        catch (e) { log('err', t`暂存完赛快照失败：${e?.message || t`写入失败`}`); }
      }
      return saveFinishedRide(snap, rec);
    });
    if (result.deleted) {
      state.finishSave = null;
      state.ride = null;
      state.finishView = null;
      state.finishRec = null;
      state.viewRec = null;
      syncControls();
      showDialog(`<h2>${t`这条骑行已在另一页面删除`}</h2><button class="btn" data-act="again">${t`准备下一次骑行`}</button>`, { kind: 'deleted' });
      dispatchQueuedDeepLink();
      return;
    }
    if (state.finishRec?.id === rec.id) state.finishRec = result.record;
  } catch (e) {
    pending.error = e?.message || t`本地存储写入失败`;
    pending.busy = false;
    log('err', t`保存骑行记录失败：${pending.error}`);
    showFinishSave();
    return;
  }
  state.finishSave = null;
  syncControls();
  clearRideLoadCache();
  if (state.route) loadBests();
  training.refresh();
  if (state.finishView && state.finishRec?.id === rec.id) restoreDialog();
  else showRecord(rec);
  log('info', t`已保存骑行记录：用时 ${fmtTime(rec.elapsed)}，均功 ${Math.round(rec.avgPower || 0)} W`);
  dispatchQueuedDeepLink();
}

async function refreshVeloTraceButton(btnId) {
  const api = window.velorealmDesktop;
  if (!api?.getVeloTraceStatus) return;
  try {
    const status = await api.getVeloTraceStatus();
    const el = $(btnId);
    if (el && status?.running) el.hidden = false;
  } catch { /* 桌面桥不可用或 VeloTrace 未启动 */ }
}

let vtUploading = false;
async function uploadToVeloTrace(ride, routeId, opts, btn = null, rec = null, openBtnId = null) {
  const api = window.velorealmDesktop;
  if (!api?.sendFitToVeloTrace || vtUploading) return;
  if (!ride?.samples?.length) { toast(t`还没有骑行数据`, 'warn'); return; }
  vtUploading = true;
  const prevHtml = btn ? btn.innerHTML : null;
  if (btn) { btn.disabled = true; btn.textContent = t`同步中…`; }
  setLoading('vt', t`正在发送 FIT，等待 VeloTrace 完成导入…`);
  try {
    const bytes = rideToFit(ride, opts || { ftp: settings.ftp, workout: state.wk ? resolvedWorkout() : null });
    const stamp = new Date(ride.startWall ?? Date.now()).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const filename = `velorealm-${routeId.replace(/[^\w@-]/g, '_')}-${stamp}.fit`;
    // A timeout must reuse the previous key, including after a restart. Only a confirmed failure starts a new attempt.
    const retryKey = `velorealm.uploadRetry.${ride.id}`;
    const res = await api.sendFitToVeloTrace(filename, bytes, localStorage.getItem(retryKey));
    if (res?.ok) {
      const activityId = res.activityId || (Array.isArray(res.activityIds) ? res.activityIds[0] : null) || null;
      const vtPath = activityId ? `/activity/${encodeURIComponent(activityId)}` : '/';
      if (rec) {
        rec.velotraceSynced = true;
        if (activityId) {
          rec.velotraceActivityId = activityId;
          enqueue(() => updateHistoryRecord(rec.id, { velotraceActivityId: activityId })).catch(() => {});
        }
      }
      if (openBtnId) {
        const openBtn = $(openBtnId);
        if (openBtn) {
          openBtn.dataset.path = vtPath;
          openBtn.hidden = false;
        }
      }
      toast(activityId ? t`已同步到 VeloTrace，可点击“在 VeloTrace 中查看”直达活动页` : t`已同步到本机 VeloTrace`, 'ok', 5000);
      const countTxt = Array.isArray(res.activityIds) ? t`，活动数 ${res.activityIds.length}` : '';
      log('info', t`${filename} 已在 VeloTrace 中确认${countTxt}${activityId ? t`（activity=${activityId}）` : ''}`);
    } else {
      if (res?.failedJobId) localStorage.setItem(retryKey, res.failedJobId);
      toast(res?.error || t`发送到 VeloTrace 失败，可先导出 FIT 手动导入`, 'warn', 5500);
      log(res?.pending ? 'info' : 'err', t`VeloTrace：${res?.error || t`未知错误`}`);
    }
  } catch (e) {
    toast(t`发送到 VeloTrace 失败：${e.message}`, 'err', 5000);
    log('err', t`发送到 VeloTrace 异常：${e.message}`);
  } finally {
    vtUploading = false;
    setLoading('vt', null);
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  }
}

function exportRide(kind, ride = state.ride, routeId = state.route.id, opts = null) {
  if (!ride?.samples.length) { toast(t`还没有骑行数据`, 'warn'); return; }
  if (ride === state.ride && state.finishRec) {
    const rec = state.finishRec;
    ride = recordAsRide(rec);
    routeId = rec.routeId;
    opts = { ftp: rec.ftp, workout: rec.workout };
  }
  opts ||= { ftp: settings.ftp, workout: state.wk ? resolvedWorkout() : null };
  if (ride === state.ride && ride.startWall) {
    opts = { ...opts, utcOffsetMinutes: -new Date(ride.startWall.getTime() + ride.elapsed * 1000).getTimezoneOffset() };
  }
  let blob;
  try {
    blob = kind === 'fit'
      ? new Blob([rideToFit(ride, opts)], { type: 'application/vnd.ant.fit' })
      : new Blob([ride.toTcx()], { type: 'application/vnd.garmin.tcx+xml' });
  } catch (e) { log('err', t`导出失败：${e.message}`); toast(t`导出失败：${e.message}`, 'err', 5000); return; }
  const a = document.createElement('a');
  const stamp = new Date(ride.startWall ?? Date.now()).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  a.href = URL.createObjectURL(blob);
  a.download = `velorealm-${routeId.replace(/[^\w@-]/g, '_')}-${stamp}.${kind}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(t`已导出 ${a.download}`);
  log('info', t`已导出 ${a.download}（${ride.samples.length} 个记录点）`);
}

// ---------- 意外关闭恢复 ----------
// 存档和清除排成一个队列：避免清除之后，在途的旧存档又写回来
let storeQueue = Promise.resolve(), saveErrLogged = false;
const enqueue = (fn) => { storeQueue = storeQueue.then(fn, fn); return storeQueue; };
function persist() {
  const ride = state.ride;
  if (!ride?.started || ride.finished) return;
  const snap = ride.snapshot();
  if (state.wk) { const wk = state.wk; snap.workout = { id: wk.workout.id, startAt: wk.startAt, done: wk.done, scale: wk.scale, adjust: wk.adjust, mode: wk.mode }; }
  enqueue(() => saveRide(snap)).catch((e) => { if (!saveErrLogged) { saveErrLogged = true; log('err', t`骑行存档失败：${e.message}`); } });
}
const forget = (snap = state.ride?.snapshot()) => snap && enqueue(() => clearRide(snap)).catch(() => {});
setInterval(persist, AUTOSAVE_MS);
addEventListener('pagehide', persist);

let booted = false;
let queuedDeepLink = null;

function handleDeepLink(rawUrl) {
  const parsed = parseDeepLink(rawUrl);
  if (!parsed) return false;
  let handled = false;
  const canSwitch = !state.finishSave && !state.pendingSnap && (!state.ride?.started || state.ride.finished);

  if (parsed.velotraceActivityId && canSwitch) {
    importVeloTraceActivityRoute(parsed.velotraceActivityId).then((ok) => {
      if (ok && parsed.workoutId && findWorkout(parsed.workoutId, state.library)) {
        selectWorkout(parsed.workoutId);
      }
    });
    handled = true;
  }
  if (parsed.routeId && !parsed.velotraceActivityId && canSwitch) {
    const entry = state.routeList.find((r) => r.id === parsed.routeId);
    if (entry) {
      settings.routeId = entry.id;
      saveSettings();
      $('routeSel').value = entry.id;
      loadRoute(entry).then((loaded) => {
        if (loaded && parsed.workoutId && findWorkout(parsed.workoutId, state.library)) {
          selectWorkout(parsed.workoutId);
        }
      }).catch((e) => {
        log('err', t`深度链接加载路线失败：${e.message}`);
        toast(t`加载路线失败：${e.message}`, 'err', 5000);
      });
      handled = true;
    }
  }
  if (parsed.workoutId && !parsed.routeId && !parsed.velotraceActivityId && canSwitch) {
    const wk = findWorkout(parsed.workoutId, state.library);
    if (wk) {
      selectWorkout(wk.id);
      toast(t`已选用课表：${wk.name}`);
      handled = true;
    }
  }
  if (parsed.tab === 'history') {
    if (['record', 'finish', 'deleted'].includes(state.dialogKind)) { state.viewRec = null; showDialog(null); }
    closeMenus(); hideNonBlockingDialog(); $('drawer').classList.remove('open'); training.close();
    renderHistory(); $('historyDrawer').classList.add('open'); updateReadyBanner();
    handled = true;
  } else if (parsed.tab) {
    if (['record', 'finish', 'deleted'].includes(state.dialogKind)) { state.viewRec = null; showDialog(null); }
    training.open(parsed.tab);
    handled = true;
  }
  return handled;
}

function dispatchQueuedDeepLink() {
  if (!booted || state.finishSave || !queuedDeepLink) return false;
  const url = queuedDeepLink;
  queuedDeepLink = null;
  return handleDeepLink(url);
}

function showRestorePrompt(snap, error = '') {
  const entry = state.routeList.find((r) => r.id === snap.routeId?.split('@')[0]);
  const name = snap.finishedRecord?.routeName || entry?.name || snap.routeId;
  const done = snap.finished ? t`已完成` : t`骑到 ${fmtDistU(snap.dist, 2)}`;
  showDialog(`<div class="dialog-ic"><span data-icon="rotate-ccw" data-size="22"></span></div>
    <h2>${t`发现骑行存档`}</h2>
    <p>${escapeHtml(name)} · ${done}<br>${t`用时 ${fmtTime(snap.elapsed)} · ${escapeHtml(new Date(snap.savedAt).toLocaleString(localeTag()))} 保存`}
    ${error ? `<br>${escapeHtml(error)}` : ''}</p>
    <div class="actions"><button class="btn primary" data-act="resume"><span data-icon="play"></span>${snap.finished ? t`查看并导出` : t`继续这次骑行`}</button><button class="btn" data-act="discard"><span data-icon="x"></span>${t`放弃`}</button></div>`, { kind: 'restore' });
}

async function boot() {
  setLoading('boot', t`正在读取本地数据与路线…`);
  try {
    const snap = await loadRide();
    if (snap?.started) state.pendingSnap = snap;
    await loadLibrary();
    try { await loadIndex(); }
    catch (error) {
      if (!snap?.started) throw error;
      log('err', t`加载路线失败：${error.message}`);
    }
    if (snap?.pendingHistory && snap.finishedRecord) {
      const { pendingHistory, ...finished } = snap;
      state.pendingSnap = null;
      state.finishSave = { snap: finished, busy: false, staged: true, error: '' };
      await saveFinish();
    } else if (snap?.started) {
      showRestorePrompt(snap);
    } else {
      await applyTodayPlan();
      restoreDialog();
    }
    tryAutoReconnectDevices();
    loadVeloTraceAthleteSummary({ silent: true });
    refreshTileCacheSize();
  } catch (error) {
    showDialog(`<h2>${t`本地数据暂不可用`}</h2><p>${escapeHtml(error.message)}</p><button class="btn primary" data-act="retry-load">${t`重新读取`}</button>`, { kind: 'load-error' });
  } finally {
    booted = true;
    setLoading('boot', null);
    dispatchQueuedDeepLink();
  }
}

async function loadSnapshotRoute(snap) {
  if (state.route?.id === snap.routeId) return;
  const [baseId, laps] = String(snap.routeId || '').split('@');
  let entry = state.routeList.find((r) => r.id === baseId);
  if (!entry) {
    await loadIndex({ load: false });
    entry = state.routeList.find((r) => r.id === baseId);
  }
  if (!entry) throw new Error(t`暂时找不到存档的路线。恢复路线后可重试，或选择放弃。`);
  settings.routeId = entry.id;
  settings.laps = { ...settings.laps, [baseId]: Number(laps) || 1 };
  saveSettings();
  $('routeSel').value = entry.id;
  await loadRoute(entry);
}

async function resumeSaved() {
  const snap = state.pendingSnap;
  if (!snap) return;
  try {
    if (snap.finished) {
      const rec = await readFinishedRecord(snap, getHistory, async () => {
        await loadSnapshotRoute(snap);
        const restored = Ride.restore(state.route, snap);
        const record = historyRecord(restored, snap.routeId, state.route.name);
        record.utcOffsetMinutes = snap.utcOffsetMinutes ?? null;
        if (!restored.routeCompleted) record.partial = true;
        return record;
      });
      state.pendingSnap = null;
      showRecord(rec);
      return;
    }
    await loadSnapshotRoute(snap);
    state.ride = Ride.restore(state.route, snap);
    state.ride.autoPause = settings.autoPause;
    state.pendingSnap = null;
  } catch (error) {
    showRestorePrompt(snap, error.message);
    return;
  }
  settings.workout = findWorkout(snap.workout?.id, state.library) ? snap.workout.id : ''; saveSettings(); $('workoutSel').value = settings.workout;
  startWorkout(settings.workout, snap.workout?.startAt || 0, snap.workout?.done, snap.workout || {});
  Object.assign(state, { startShown: true, finishShown: snap.finished, lastSent: null, lastAttemptKey: null, lastSentAt: 0, lastHudAt: 0 });
  log('info', t`已恢复骑行：${fmtDistU(snap.dist, 2)}，用时 ${fmtTime(snap.elapsed)}`);
  state.paused = true;
  syncControls();
  restoreView();
  keepAwake(true);
  const linked = !!state.trainer;
  showDialog(`<div class="dialog-ic"><span data-icon="pause" data-size="22"></span></div><h2>${t`已恢复，暂停中`}</h2>
    <p>${linked ? t`按 <kbd>空格</kbd> 或下方按钮继续` : t`先连接骑行台（或键盘模拟），再按 <kbd>空格</kbd> 或下方按钮继续`}</p>
    <div class="actions">${linked ? '' : `<button class="btn" data-act="trainer"><span data-icon="bluetooth"></span>${t`连接骑行台`}</button><button class="btn" data-act="sim"><span data-icon="keyboard"></span>${t`键盘模拟`}</button>`}<button class="btn" data-act="ask-finish">${t`结束并保存`}</button><button class="btn primary" data-act="go"><span data-icon="play"></span>${t`继续`}</button></div>`, { kind: 'paused' });
}

async function discardSaved() {
  const snap = state.pendingSnap;
  state.pendingSnap = null;
  forget(snap);
  state.guideDismissed = false;
  await applyTodayPlan();
  state.trainer?.state === 'connected' ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 防息屏 ----------
let wakeLock = null;
async function keepAwake(on) {
  window.velorealmDesktop?.setPowerSaveBlocker?.(!!on);
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (e) { log('err', t`防息屏不可用：${e.message}`); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persist();
  else if (state.ride?.started && !state.ride.finished) keepAwake(true); // 切回页面后浏览器已自动释放，需重新申请
});

// ---------- 控件与快捷键 ----------
function setDifficulty(v) {
  settings.difficulty = Math.max(0, Math.min(100, v));
  const el = $('difficulty');
  el.value = settings.difficulty;
  el.style.setProperty('--fill', `${settings.difficulty}%`);
  $('diffVal').textContent = `${settings.difficulty}%`;
  saveSettings();
}

function togglePause() {
  unlockAudio();
  const ride = state.ride;
  if (!ride || ride.finished || state.pendingSnap || state.finishSave) return;
  if (!ride.started) {
    // 未开始时点击主按钮：引导连接设备或收起弹窗等待踩踏，不做死按钮
    if (state.trainer?.state !== 'connected') {
      state.guideDismissed = false;
      welcomeDialog();
      toast(t`请先连接骑行台或开启键盘模拟`, 'warn', 2800);
    } else {
      state.guideDismissed = true;
      showDialog(null);
      toast(state.trainer.kind === 'sim' ? t`按 ↑ 提高模拟功率即可出发` : t`开始踩踏即自动出发`, 'ok', 2800);
    }
    return;
  }
  state.paused = !state.paused;
  if (state.paused) {
    cancelSpeech();
    state.powerSmoother.reset();
    sendGrade(performance.now()); // 手动暂停时立刻释放 ERG 锁定，防止死锁
  } else {
    state.lastAttemptKey = null;
  }
  state.lastHudAt = 0;
  syncControls();
  showDialog(state.paused
    ? `<div class="dialog-ic"><span data-icon="pause" data-size="22"></span></div><h2>${t`已暂停`}</h2><p>${t`按 <kbd>空格</kbd> 或点击下方按钮继续`}</p><div class="actions"><button class="btn" data-act="ask-finish">${t`结束并保存`}</button><button class="btn primary" data-act="go"><span data-icon="play"></span>${t`继续骑行`}</button></div>`
    : null, { kind: state.paused ? 'paused' : null });
}

function setPowerSmooth(on) {
  settings.powerSmooth = !!on;
  saveSettings();
  state.powerSmoother.windowMs = settings.powerSmooth ? 3000 : 0;
  $('powerSmooth').checked = settings.powerSmooth;
  const chip = $('btnPowerSmooth');
  chip.textContent = settings.powerSmooth ? t`3s 均值` : t`实时`;
  chip.classList.toggle('on', settings.powerSmooth);
  state.lastHudAt = 0;
}

function setAudioEnabled(on) {
  settings.audio = !!on;
  saveSettings();
  $('audioOn').checked = settings.audio;
  const btn = $('wkAudio');
  if (btn) {
    btn.classList.toggle('on', settings.audio);
    setIcon(btn.firstElementChild, settings.audio ? 'volume-2' : 'volume-x');
    btn.title = settings.audio ? t`换段提示音已开启，点击静音` : t`换段提示音已静音，点击开启`;
  }
}

function markLap() {
  const ride = state.ride;
  if (!ride?.started || ride.finished) return;
  const mark = ride.lap();
  if (!mark) { toast(t`距离上一圈不足 1 秒`, 'warn', 1800); return; }
  toast(t`第 ${mark.lap} 圈已记录（用时 ${fmtTime(mark.dur)} · 均功 ${mark.avgPower} W）`, 'ok', 3200);
  log('info', t`手动记圈 #${mark.lap}：用时 ${fmtTime(mark.dur)}，距离 ${fmtDistU(mark.dist, 2)}，均功 ${mark.avgPower} W`);
  persist();
}

$('btnPause').onclick = togglePause;
$('btnLap').onclick = markLap;
$('btnFinish').onclick = () => confirmFinishDialog();
$('btnExport').onclick = () => exportRide('fit');
document.querySelectorAll('#ctrlMode button').forEach((b) => {
  b.addEventListener('click', () => setControlMode(b.dataset.cm));
});
$('btnCtrlDown').onclick = () => adjustControlTarget(activeControlMode() === 'res' ? -5 : -10);
$('btnCtrlUp').onclick = () => adjustControlTarget(activeControlMode() === 'res' ? 5 : 10);
$('btnReset').onclick = async () => {
  if (!state.ride?.started) return;
  if (!state.ride.finished) {
    const ok = await confirmDialog({
      title: t`重新开始本次骑行？`,
      body: t`重新开始会丢弃当前未保存的骑行进度，无法恢复。`,
      okText: t`重新开始`,
      danger: true,
      iconName: 'rotate-ccw',
    });
    if (!ok) return;
  }
  resetRide();
};
$('btnPowerSmooth').onclick = () => {
  setPowerSmooth(!settings.powerSmooth);
  toast(settings.powerSmooth ? t`功率显示：3 秒滑动平均（更稳）` : t`功率显示：实时瞬时值`, 'ok', 2200);
};
function setAudioVolume(v) {
  const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  settings.audioVolume = n;
  saveSettings();
  setVolume(n / 100);
  const el = $('audioVol');
  if (el) { el.value = n; el.style.setProperty('--fill', `${n}%`); }
  setText('audioVolVal', `${n}%`);
}

function setVoice(on) {
  settings.voice = !!on;
  saveSettings();
  setVoiceEnabled(settings.voice);
  const el = $('voiceOn');
  if (el) el.checked = settings.voice;
}

function setAdvHudEnabled(on) {
  settings.advHud = !!on;
  saveSettings();
  const el = $('advHudOn');
  if (el) el.checked = settings.advHud;
  const box = $('advHud');
  if (box) box.hidden = !settings.advHud;
  state.lastHudAt = 0;
}

$('audioVol').oninput = (e) => { unlockAudio(); setAudioVolume(e.target.value); };
$('voiceOn').onchange = (e) => { unlockAudio(); setVoice(e.target.checked); if (settings.voice) speak(t`语音播报已开启`, { force: true }); };
$('advHudOn').onchange = (e) => setAdvHudEnabled(e.target.checked);
$('btnAdvHudToggle').onclick = () => {
  const box = $('advHud');
  if (!box) return;
  const collapsed = box.classList.toggle('collapsed');
  $('btnAdvHudToggle').textContent = collapsed ? t`展开` : t`收起`;
};
$('powerSmooth').onchange = (e) => setPowerSmooth(e.target.checked);
$('audioOn').onchange = (e) => { unlockAudio(); setAudioEnabled(e.target.checked); };
$('difficulty').oninput = (e) => setDifficulty(Number(e.target.value));
function riderParams() { return { riderKg: settings.riderKg, bikeKg: settings.bikeKg }; }
// 数值设置：范围钳制、保存；体重和车重立即作用于当前骑行
const WEIGHT_IDS = ['riderKg', 'bikeKg'];
/** 体重、车重输入框按当前单位显示（内部与存储始终是 kg） */
const showWeight = (id) => { $(id).value = kgToDisplay(settings[id], 1); };
[['riderKg', 30, 150, 70], ['bikeKg', 3, 30, 8], ['ftp', 50, 600, 200]].forEach(([id, lo, hi, def]) => {
  const isWeight = WEIGHT_IDS.includes(id);
  if (isWeight) {
    $(id).min = kgToDisplay(lo, 0);
    $(id).max = kgToDisplay(hi, 0);
    showWeight(id);
  } else $(id).value = settings[id];
  $(id).onchange = (e) => {
    // 英制下显示值是四舍五入后的磅数：没改数字就不回写，免得 70 kg 被来回换算成 69.99
    if (isWeight && Number(e.target.value) === kgToDisplay(settings[id], 1)) return;
    const raw = isWeight ? displayToKg(e.target.value) : Number(e.target.value);
    const v = Math.max(lo, Math.min(hi, (isWeight ? Math.round(raw * 100) / 100 : raw) || def));
    if (id === 'ftp') { e.target.value = v; applyFtp(v); return; }
    applyRider(id, v);
  };
});
/** 体重、车重：立即作用于当前骑行 */
function applyRider(id, v) {
  settings[id] = v;
  saveSettings();
  showWeight(id);
  if (state.ride) Object.assign(state.ride.rider, riderParams());
  syncPacerUi();
  if (settings.pacerMode === 'wkg') rebuildPacer();
}
/** 改 FTP：记入当天的 FTP 历史（第一次记录时把原值记在前一天，免得更早的计划按新 FTP 估算） */
function applyFtp(v) {
  const today = isoDate();
  if (v === settings.ftp) return;
  if (!settings.ftpHistory.length) settings.ftpHistory = setFtpOn([], addDays(today, -1), settings.ftp);
  settings.ftpHistory = setFtpOn(settings.ftpHistory, today, v);
  settings.ftp = v;
  saveSettings();
  $('ftp').value = v;
  state.lastSent = null; // ERG 目标按新 FTP 立即重发
  state.lastAttemptKey = null;
  renderWorkout(true);
  training.refresh();
  log('info', t`FTP 改为 ${v} W（${today} 起）`);
}
function setDescent(v) {
  settings.descent = Math.max(0, Math.min(100, v));
  $('descent').value = settings.descent;
  $('descent').style.setProperty('--fill', `${settings.descent}%`);
  $('descentVal').textContent = `${settings.descent}%`;
  saveSettings();
}
$('descent').oninput = (e) => setDescent(Number(e.target.value));
$('laps').onchange = async (e) => {
  const n = Math.max(1, Math.min(20, Math.round(Number(e.target.value)) || 1));
  const id = state.baseJson?.id;
  if (!id) return;
  if (state.finishSave) { e.target.value = settings.laps?.[id] || 1; showFinishSave(); return; }
  if (state.ride?.started && !state.ride.finished) {
    const ok = await confirmDialog({
      title: t`修改环线圈数？`,
      body: t`修改圈数会重新开始当前骑行并丢弃未保存进度，确定继续？`,
      okText: t`修改并重新开始`,
      danger: true,
    });
    if (!ok) { e.target.value = settings.laps?.[id] || 1; return; }
  }
  settings.laps = { ...settings.laps, [id]: n };
  saveSettings();
  await applyRoute();
  toast(n > 1 ? t`已设为 ${n} 圈，共 ${fmtDistU(state.route.length, 1)}` : t`已设为 1 圈`);
};

// ---------- 结构化训练（ERG） ----------
/** 课表库：内置 + 本机保存的用户课表 */
async function loadLibrary() {
  const mine = await listWorkouts().catch((e) => { log('err', t`读取课表失败：${e.message}`); return []; });
  state.library = [...BUILTIN_WORKOUTS, ...mine.sort((a, b) => a.name.localeCompare(b.name, 'zh'))];
  fillWorkoutSel();
  if (state.wk) { // 正在用的课表被编辑过：按新内容重建
    const w = findWorkout(state.wk.workout.id, state.library);
    if (w && w !== state.wk.workout) { state.wk.workout = w; state.wk.tl = timeline(w, state.wk.adjust); state.wk.rev++; renderWorkout(true); }
  }
}
function fillWorkoutSel() {
  const opt = (w) => `<option value="${escapeHtml(w.id)}" title="${escapeHtml(w.note || '')}">${escapeHtml(w.name)}</option>`;
  const mine = state.library.filter((w) => !w.builtin);
  $('workoutSel').innerHTML = `<option value="">${t`不训练（按路线坡度骑）`}</option>`
    + `<optgroup label="${t`内置课表`}">${state.library.filter((w) => w.builtin).map(opt).join('')}</optgroup>`
    + (mine.length ? `<optgroup label="${t`我的课表`}">${mine.map(opt).join('')}</optgroup>` : '');
  $('workoutSel').value = findWorkout(settings.workout, state.library) ? settings.workout : '';
}
function startWorkout(id, startAt, done = false, opt = {}) {
  const workout = findWorkout(id, state.library);
  const adjust = { ...(opt.adjust || {}) };
  state.wk = workout ? { workout, adjust, tl: timeline(workout, adjust), startAt, index: -1, done, scale: opt.scale || 1, mode: opt.mode || 'erg', rev: 0 } : null;
  state.lastSent = null; // 立即按新模式重发
  state.lastAttemptKey = null;
  state.ergPaused = false;
  state.ergRamp = null;
  syncControlModeUi();
  renderWorkout(true);
}
/** 选用课表（设置菜单、训练面板、当天计划共用） */
function selectWorkout(id) {
  settings.workout = findWorkout(id, state.library) ? id : ''; saveSettings();
  $('workoutSel').value = settings.workout;
  const ride = state.ride;
  startWorkout(settings.workout, ride?.started ? ride.elapsed : 0);
  const wk = state.wk;
  if (wk) log('info', ride?.started ? t`已选择训练：${wk.workout.name}（${fmtTime(wk.tl.total)}，FTP ${settings.ftp} W），从现在开始` : t`已选择训练：${wk.workout.name}（${fmtTime(wk.tl.total)}，FTP ${settings.ftp} W），出发后开始`);
  else log('info', t`已取消训练，恢复坡度模拟`);
  // 出发前的提示对话框里显示了训练名，刷新它
  if (ride && !ride.started && !state.pendingSnap && !state.viewRec && $('overlay').classList.contains('show')) restoreDialog();
}
/** 记录用的课表：步骤按当时 FTP 与强度换算成瓦数 */
function resolvedWorkout() {
  const wk = state.wk;
  return { id: wk.workout.id, name: wk.workout.name, scale: wk.scale,
    steps: wk.tl.steps.map((s) => ({ label: s.label, intensity: s.intensity, kind: s.kind, dur: s.dur, watts: stepWatts(s, settings.ftp, wk.scale) })) };
}
function workoutStatus() {
  const wk = state.wk, ride = state.ride;
  if (!wk || !ride || wk.done) return wk ? { done: true } : null;
  const w = workoutAt(wk.tl, ride.elapsed - wk.startAt, settings.ftp, wk.scale);
  if (w.done) {
    wk.done = true;
    state.lastSent = null;
    state.lastAttemptKey = null;
    if (ride.started) playFinishBeep();
    if (ride.routeCompleted && !ride.finished) {
      log('info', t`训练“${wk.workout.name}”完成（已超路线终点），可随时点击结束并保存`);
      toast(t`训练完成：${wk.workout.name}！点底栏 ■ 可结束并保存`, 'ok', 6000);
    } else {
      log('info', t`训练“${wk.workout.name}”完成，恢复坡度模拟`);
      toast(t`训练完成：${wk.workout.name}，恢复坡度模拟`, 'ok', 5000);
    }
  } else if (w.index !== wk.index) {
    const tgt = w.watts == null ? t`自由骑` : `${w.watts} W`;
    if (wk.index >= 0 && ride.started) {
      toast(`${w.step.label} · ${tgt} · ${fmtTime(w.step.dur)}`, 'ok', 3500);
      if (settings.audio) beepStepChange(w.step.intensity);
      if (settings.voice) {
        const nw = w.next ? stepWatts(w.next, settings.ftp, wk.scale) : null;
        speak(formatStepSpeech(w.step, w.watts, w.next, nw), { force: true });
      }
    }
    if (ride.started) log('info', t`训练第 ${w.index + 1}/${wk.tl.steps.length} 步：${w.step.label} ${tgt}${w.pct != null ? t`（${Math.round(w.pct)}% FTP）` : ''}，${fmtTime(w.step.dur)}`);
    state.lastSent = null; // 换步时立即下发（含进出自由骑时切换 ERG / 坡度）
    state.lastAttemptKey = null;
    state.stepStats = { index: w.index, sum: 0, n: 0 };
    state.lastCountdown = null;
    wk.index = w.index;
  }
  return w;
}
/** 课表预览条：每步按 %FTP 高度、区间着色；自由骑为灰色低条 */
function stripHtml(steps, ftp) {
  const ranges = steps.map((s) => stepPctRange(s, ftp));
  const max = Math.max(100, ...ranges.filter(Boolean).flat());
  return steps.map((s, i) => {
    const r = ranges[i];
    if (!r) return `<i class="free" style="flex:${s.dur};--a:20%;--b:20%" title="${escapeHtml(s.label)} · ${t`自由骑`}"></i>`;
    const zc = powerZone((Math.max(...r) / 100) * ftp, ftp)?.color ?? '#9ca3af';
    return `<i style="flex:${s.dur};--a:${(r[0] / max) * 100}%;--b:${(r[1] / max) * 100}%;background:${zc}"></i>`;
  }).join('');
}
function renderWorkout(rebuild = false) {
  const wk = state.wk, box = $('wkBox');
  box.classList.toggle('show', !!wk);
  if (!wk) return;
  const key = `${wk.workout.id}|${wk.rev}|${settings.ftp}`;
  if (rebuild || box.dataset.key !== key) {
    box.dataset.key = key;
    $('wkName').textContent = wk.workout.name;
    $('wkStrip').innerHTML = stripHtml(wk.tl.steps, settings.ftp) + '<b id="wkCursor"></b>';
    setAudioEnabled(settings.audio);
  }
  setText('wkScale', `${Math.round(wk.scale * 100)}%`);
  const ride = state.ride;
  setText('wkMode', ride?.finished ? t`已结束` : wk.mode === 'erg' ? 'ERG' : wk.mode === 'res' ? t`阻力` : t`坡度`);
  $('wkMode').classList.toggle('on', !ride?.finished && wk.mode === 'erg');
  for (const control of box.querySelectorAll('[data-wk]:not([data-wk="audio"])')) control.disabled = !!ride?.finished;
  const tSec = ride ? ride.elapsed - wk.startAt : 0;
  const w = wk.done ? { done: true } : workoutAt(wk.tl, tSec, settings.ftp, wk.scale);
  box.classList.toggle('done', !!w.done);
  $('wkCursor').style.left = `${Math.min(100, (Math.max(0, tSec) / (wk.tl.total || 1)) * 100)}%`;
  const cueEl = $('wkCue');
  if (w.done || ride?.finished) {
    setText('wkLeft', w.done ? t`已完成` : t`提前结束`);
    setText('wkStep', ride?.finished ? t`骑行已结束` : ride?.routeCompleted ? t`可结束并保存` : t`坡度模拟`);
    setText('wkTarget', '--');
    setText('wkTargetLbl', t`W 目标`);
    setText('wkStepAvg', '');
    setText('wkCad', '');
    setText('wkNext', '');
    if (cueEl) { cueEl.hidden = true; cueEl.textContent = ''; }
    return;
  }
  setText('wkLeft', t`剩 ${fmtTime(w.totalLeft)}`);
  setText('wkStep', `${w.index + 1}/${wk.tl.steps.length} ${w.step.label} · ${fmtTime(w.stepLeft)}`);
  setText('wkTarget', w.watts == null ? t`自由` : String(w.watts));
  setText('wkTargetLbl', w.watts == null ? t`按坡度骑` : wk.mode === 'erg' ? t`W 目标` : wk.mode === 'res' ? t`W 参考（阻力）` : t`W 目标（自控）`);
  const cad = w.step.cad;
  setText('wkCad', cad ? t`目标 ${cad[0] === cad[1] ? cad[0] : `${cad[0]}–${cad[1]}`} rpm` : '');
  const cue = ride?.started ? activeWorkoutCue(w.step, Math.max(0, tSec - w.step.start)) : null;
  if (cueEl) {
    cueEl.hidden = !cue;
    if (cue) setText('wkCue', cue.text);
  }
  const avgEl = $('wkStepAvg');
  if (ride?.started && state.stepStats.index === w.index && state.stepStats.n >= 3) {
    const avgW = state.stepStats.sum / state.stepStats.n;
    const ratio = w.watts > 0 ? avgW / w.watts : null;
    avgEl.textContent = t`步均 ${Math.round(avgW)} W`;
    avgEl.className = ratio == null ? '' : ratio < 0.95 ? 'under' : ratio > 1.05 ? 'over' : 'ok';
  } else {
    avgEl.textContent = '';
    avgEl.className = '';
  }
  const nw = w.next ? stepWatts(w.next, settings.ftp, wk.scale) : null;
  setText('wkNext', w.next ? t`下一步 ${w.next.label} ${nw ? (nw[0] === nw[1] ? `${nw[0]} W` : `${nw[0]}→${nw[1]} W`) : t`自由骑`}` : t`最后一步`);
}
/** 训练中调整：强度（默认 ±5%，stepPct 可传 1 做 ±1% 微调）、静音、ERG/坡度、延长、跳过 */
function adjustWorkout(kind, stepPct = 5) {
  unlockAudio();
  if (kind === 'audio') { setAudioEnabled(!settings.audio); toast(settings.audio ? t`已开启换段提示音` : t`已静音换段提示音`, 'ok', 2000); return; }
  const wk = state.wk;
  if (!wk || wk.done || state.ride?.finished) return;
  const tSec = (state.ride?.elapsed ?? 0) - wk.startAt;
  const w = workoutAt(wk.tl, tSec, settings.ftp, wk.scale);
  if (kind === 'up' || kind === 'down') {
    const delta = (kind === 'up' ? stepPct : -stepPct) / 100;
    wk.scale = Math.round(Math.max(0.5, Math.min(1.5, wk.scale + delta)) * 100) / 100;
    log('info', t`训练强度 ${Math.round(wk.scale * 100)}%`);
  } else if (kind === 'mode') {
    const nextMode = wk.mode === 'erg' ? 'sim' : wk.mode === 'sim' ? 'res' : 'erg';
    setControlMode(nextMode);
    persist();
    return;
  } else if (!w.done && kind === 'extend') {
    wk.adjust[w.index] = (wk.adjust[w.index] || 0) + 60;
    state.lastCountdown = null;
    log('info', t`第 ${w.index + 1} 步延长 1 分钟`);
  } else if (!w.done && kind === 'skip') {
    wk.adjust[w.index] = (wk.adjust[w.index] || 0) - Math.ceil(w.stepLeft);
    state.lastCountdown = null;
    log('info', t`跳过第 ${w.index + 1} 步（${w.step.label}）`);
  } else return;
  wk.tl = timeline(wk.workout, wk.adjust);
  wk.rev++;
  state.lastSent = null;
  state.lastAttemptKey = null;
  state.lastHudAt = 0;
  renderWorkout(true);
  persist();
}
$('wkCtrl').addEventListener('click', (e) => { const k = e.target.closest('[data-wk]')?.dataset.wk; if (k) adjustWorkout(k); });
fillWorkoutSel();
$('workoutSel').onchange = (e) => selectWorkout(e.target.value);

/** 今天有待完成的计划：出发前默认选中 */
async function applyTodayPlan() {
  const [plans, rides] = await Promise.all([listPlans().catch(() => []), listHistory().catch(() => [])]);
  const p = pendingPlanFor(isoDate(), plans, rides, state.library);
  state.todayPlan = p;
  if (!p || state.ride?.started) return;
  if (settings.workout !== p.workoutId) {
    selectWorkout(p.workoutId);
    toast(t`今天的计划：${state.wk?.workout.name}，已选为训练`, 'ok', 4500);
  } else if (state.ride && !state.pendingSnap && !state.viewRec && $('overlay').classList.contains('show')) restoreDialog();
}

// ---------- AI 上下文导出 ----------
async function copyAi(rec) {
  const [rides, plans] = await Promise.all([listHistory().catch(() => []), listPlans().catch(() => [])]);
  const today = isoDate();
  const recent = rides.filter((r) => r.id !== rec?.id).sort((a, b) => b.startWall.localeCompare(a.startWall)).slice(0, 10);
  const end = addDays(today, 7);
  const upcoming = plans.filter((p) => p.date >= today && p.date <= end).sort((a, b) => a.date.localeCompare(b.date)).map((p) => {
    const w = findWorkout(p.workoutId, state.library);
    if (!w) return null;
    const est = training.estimate(w, p.date);
    return { date: p.date, name: w.name, sec: est.total, tss: est.tss };
  }).filter(Boolean);
  const md = buildAiContext({ athlete: { ...athleteSnapshot(), ftp: settings.ftp, ftpHistory: settings.ftpHistory }, ride: rec || null, recent, upcoming });
  await copyText(md, `velorealm-ai-${today}.md`);
}
function downloadText(text, fileName, mime = 'text/plain;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function copyText(text, fileName, okMsg = t`已复制，可粘贴给你的 AI 助手`) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg, 'ok', 3500);
    log('info', t`${okMsg}（${text.length} 字）`);
  } catch (e) {
    // 剪贴板不可用（权限或非安全上下文）：改为下载文本文件
    downloadText(text, fileName, fileName.endsWith('.md') ? 'text/markdown' : 'text/plain');
    toast(t`剪贴板不可用，已下载 ${fileName}`, 'warn', 4500);
    log('err', t`复制失败（${e.message}），已改为下载 ${fileName}`);
  }
}

// ---------- 本机数据全量备份与恢复 ----------
async function exportDataBackup() {
  setLoading('backup', t`正在打包本机数据备份…`);
  try {
    const data = await exportBackup(settings);
    const json = JSON.stringify(data, null, 2);
    const stamp = isoDate();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = `velorealm-backup-${stamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(t`已导出备份（${data.rides.length} 次骑行、${data.workouts.length} 个课表、${data.plans.length} 条计划）`, 'ok', 5000);
    log('info', t`已导出整库备份 ${a.download}`);
  } catch (e) {
    toast(t`备份失败：${e.message}`, 'err', 5000);
    log('err', t`导出备份失败：${e.message}`);
  } finally {
    setLoading('backup', null);
  }
}
function importDataBackup() { $('backupFile').click(); }
$('backupFile').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  setLoading('backup', t`正在校验备份 ${file.name}…`);
  let raw, preview;
  try {
    raw = JSON.parse(await file.text());
    preview = validateBackup(raw);
  } catch (err) {
    setLoading('backup', null);
    toast(t`备份校验失败：${err.message}`, 'err', 6000);
    log('err', t`备份校验失败：${err.message}`);
    return;
  }
  setLoading('backup', null);
  const skipTotal = Object.values(preview.skipped).reduce((a, b) => a + b, 0);
  const summary = t`将合并导入 ${preview.rides.length} 次骑行、${preview.workouts.length} 个课表、${preview.plans.length} 条计划、${preview.routes.length} 条路线`
    + (preview.settings ? t`，并覆盖本机骑行设置（FTP、体重、底图等）` : '')
    + (skipTotal ? t`\n（已跳过 ${skipTotal} 条格式异常数据）` : '')
    + t`。同 ID 记录会被覆盖，其它已有记录保留。确定继续？`;
  const ok = await confirmDialog({
    title: t`导入备份「${file.name}」？`,
    body: summary,
    okText: t`确认导入`,
    iconName: 'upload',
  });
  if (!ok) return;
  setLoading('backup', t`正在导入备份 ${file.name}…`);
  try {
    const res = await importBackup(raw);
    clearRideLoadCache();
    if (res.settings) {
      const prevBasemap = settings.basemap;
      const prevTerrain = settings.terrain;
      Object.assign(settings, res.settings);
      saveSettings();
      setDifficulty(settings.difficulty);
      setDescent(settings.descent);
      setPowerSmooth(settings.powerSmooth);
      setAudioEnabled(settings.audio);
      setAudioVolume(settings.audioVolume ?? 70);
      setVoice(settings.voice);
      setAdvHudEnabled(settings.advHud !== false);
      showWeight('riderKg');
      showWeight('bikeKg');
      $('ftp').value = settings.ftp;
      $('autoPause').checked = settings.autoPause;
      syncPacerUi();
      syncControlModeUi();
      if (state.ride) {
        Object.assign(state.ride.rider, riderParams());
        state.ride.autoPause = settings.autoPause;
      }
      markBasemap();
      if (settings.basemap !== prevBasemap) rideMap.setBasemap(settings.basemap);
      $('btn3d').classList.toggle('on', settings.terrain);
      $('btn3d').setAttribute('aria-pressed', settings.terrain ? 'true' : 'false');
      if (settings.terrain !== prevTerrain) rideMap.setTerrain(settings.terrain);
      state.lastSent = null;
      state.lastAttemptKey = null;
    }
    await loadLibrary();
    await loadIndex({ load: false });
    await loadBests();
    await applyTodayPlan();
    renderWorkout(true);
    training.refresh();
    toast(t`已恢复备份：${res.rides} 次骑行、${res.workouts} 个课表、${res.plans} 条计划、${res.routes} 条路线`, 'ok', 6000);
    log('info', t`已导入整库备份 ${file.name}${skipTotal ? t`（跳过异常项 ${skipTotal} 条）` : ''}`);
  } catch (err) {
    toast(t`导入备份失败：${err.message}`, 'err', 6000);
    log('err', t`导入备份失败：${err.message}`);
  } finally {
    setLoading('backup', null);
  }
};

function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }

// ---------- intervals.icu 直传 ----------
const intervalsUi = initIntervals({
  toast, log, formDialog, setLoading, escapeHtml,
  buildFit: (rec) => {
    const stamp = new Date(rec.startWall ?? Date.now()).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    return {
      bytes: rideToFit(recordAsRide(rec), { ftp: rec.ftp, workout: rec.workout }),
      filename: `velorealm-${String(rec.routeId).replace(/[^\w@-]/g, '_')}-${stamp}.fit`,
    };
  },
  saveRecordPatch: (rec, patch) => { enqueue(() => updateHistoryRecord(rec.id, patch)).catch(() => {}); },
});
$('btnIntervals').onclick = () => { closeMenus(); intervalsUi.configure(); };

// ---------- 训练面板（计划、课表库、运动员） ----------
const training = initTraining({
  $, settings, state, saveSettings, toast, log, hydrateIcons, fmtTime, escapeHtml, stripHtml,
  loadLibrary, selectWorkout, applyFtp, applyRider, copyAi, copyText, downloadText, showRecord, confirmDialog, formDialog,
  exportDataBackup, importDataBackup,
  syncFromVeloTrace: (...args) => syncFromVeloTrace(...args), // VeloTrace 联动模块在训练面板之后初始化（它反过来要用 training）
  ftpChanged: () => { $('ftp').value = settings.ftp; state.lastSent = null; state.lastAttemptKey = null; renderWorkout(true); },
  store: { listHistory, putWorkout, deleteWorkout, listPlans, putPlan, deletePlan },
  onPlansChanged: () => applyTodayPlan(),
  onPanelClosed: () => updateReadyBanner(),
  closeOthers: () => { closeMenus(); hideNonBlockingDialog(); $('drawer').classList.remove('open'); $('historyDrawer').classList.remove('open'); updateReadyBanner(); },
});

// ---------- VeloTrace 双向生态：体能徽标 / 档案同步 / 实骑路线复骑 ----------
const { importVeloTraceActivityRoute, loadVeloTraceAthleteSummary, syncFromVeloTrace } = initVeloTrace({
  $, applyFtp, applyRider, confirmDialog, escapeHtml, formDialog, loadIndex, log, saveSettings, setLoading, settings, showFinishSave, state, toast,
  training,
});

// ---------- 离线底图与 DEM 瓦片缓存 ----------
const { refreshTileCacheSize, startRoutePrecache } = initTileCacheUi({
  $, closeMenus, confirmDialog, log, setLoading, settings, state, toast,
});

// ---------- 路线选择页（路线库弹窗） ----------
initRouteLibrary({
  $, ROUTES_BASE, closeMenus, confirmDialog, escapeHtml, fmtTime, formDialog, hideNonBlockingDialog, hydrateIcons, importVeloTraceActivityRoute,
  loadIndex, loadRoute, openImportRouteDialog, refreshTileCacheSize, saveSettings, settings, showFinishSave, startRoutePrecache, state, toast,
});

// ---------- FTMS Spindown 校准弹窗（0x13 / 0x2ADA） ----------
const { onTrainerMachineStatus } = initSpindown({
  $, closeMenus, escapeHtml, hydrateIcons, isSpindownActive, settings, state, toast,
});

// ---------- 快捷键帮助弹窗 ----------
const SHORTCUT_ITEMS = [
  [t`开始 / 暂停骑行`, ['Space']],
  [t`手动记圈（Lap）`, ['L']],
  [t`切换地图 / 实景`, ['V']],
  [t`切换地图镜头`, ['1', '2', '3', '4']],
  [t`骑行台难度 / 阻力 / 手动 ERG`, ['-', '=']],
  [t`微调阻力 / 手动 ERG`, [',', '.']],
  [t`训练课表强度 ±1%`, ['[', ']']],
  [t`训练课表强度 ±5%`, ['Shift', '[ / ]']],
  [t`键盘模拟功率 ±10 W`, ['↑', '↓']],
  [t`键盘模拟功率 ±50 W`, ['Shift', '↑ / ↓']],
  [t`键盘模拟停止踩踏`, ['0']],
  [t`打开快捷键帮助`, ['?']],
  [t`关闭弹窗 / 面板`, ['Esc']],
];

function openShortcutsDialog() {
  closeMenus();
  const dlg = $('shortcutsModal');
  if (!dlg) return;
  dlg.innerHTML = `
    <div class="dialog-ic"><span data-icon="help-circle" data-size="20"></span></div>
    <h2 id="shortcutsTitle">${t`键盘快捷键`}</h2>
    <div class="sc-grid">
      ${SHORTCUT_ITEMS.map(([lbl, keys]) => `<div class="sc-row"><span>${escapeHtml(lbl)}</span><span class="sc-keys">${keys.map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join('')}</span></div>`).join('')}
    </div>
    <div class="actions"><button type="button" class="btn primary" data-sc-close="1">${t`知道了`}</button></div>`;
  hydrateIcons(dlg);
  dlg.onclick = (e) => { if (e.target.closest('[data-sc-close]') || e.target === dlg) dlg.close(); };
  if (!dlg.open) dlg.showModal();
}
$('btnShortcuts').onclick = () => openShortcutsDialog();

// ---------- 导入路线（GPX / TCX / FIT，支持 preferDem 开关）+ 重命名 + 双向反转 ----------
async function openImportRouteDialog() {
  if (state.finishSave) { showFinishSave(); return; }
  let pickedFile = null;
  const res = await formDialog({
    title: t`导入自定义路线`,
    iconName: 'upload',
    okText: t`开始导入`,
    bodyHtml: `
      <div class="file-pick-row">
        <button type="button" class="btn sm" id="fmPickRouteBtn"><span data-icon="upload" data-size="14"></span>${t`选择文件…`}</button>
        <span class="file-name" id="fmRouteFileName">${t`支持 .gpx、.tcx、.fit（本机处理不上传）`}</span>
      </div>
      <label class="f-row"><span>${t`路线名称（可选，留空用文件内名称）`}</span><input id="fmRouteName" class="text-input" maxlength="40" placeholder="${t`例如：妙峰山训练线`}"></label>
      <label class="f-check"><input type="checkbox" id="fmPreferDem"><span>${t`强制使用 DEM 地形高程（preferDem，忽略文件自带海拔）`}</span></label>`,
    onOpen: (dlg) => {
      const btn = dlg.querySelector('#fmPickRouteBtn');
      const nameLbl = dlg.querySelector('#fmRouteFileName');
      const nameIn = dlg.querySelector('#fmRouteName');
      btn?.addEventListener('click', () => {
        const input = $('gpxFile');
        input.value = '';
        input.onchange = () => {
          const f = input.files?.[0];
          if (!f) return;
          pickedFile = f;
          nameLbl.textContent = t`${f.name}（${(f.size / 1024).toFixed(1)} KB）`;
          if (!nameIn.value.trim()) nameIn.value = f.name.replace(/\.(gpx|tcx|fit)$/i, '').slice(0, 40);
        };
        input.click();
      });
    },
    onSubmit: (dlg) => {
      if (!pickedFile) {
        toast(t`请先选择一个 .gpx、.tcx 或 .fit 文件`, 'warn');
        return false;
      }
      return {
        file: pickedFile,
        name: dlg.querySelector('#fmRouteName')?.value.trim() || '',
        preferDem: !!dlg.querySelector('#fmPreferDem')?.checked,
      };
    },
  });
  if (!res?.file) return;
  if (state.ride?.started && !state.ride.finished) {
    const ok = await confirmDialog({
      title: t`导入新路线？`,
      body: t`导入后会切换到新路线并结束当前未保存的骑行，确定继续？`,
      okText: t`导入并切换`,
      danger: true,
      iconName: 'upload',
    });
    if (!ok) return;
  }
  const file = res.file;
  setLoading('gpx', t`正在解析 ${file.name} 并计算高程…`);
  try {
    const isFit = /\.fit$/i.test(file.name);
    const content = isFit ? new Uint8Array(await file.arrayBuffer()) : await file.text();
    const json = await buildRouteFromFile(file.name, content, {
      name: res.name || undefined,
      fallbackName: file.name.replace(/\.(gpx|tcx|fit)$/i, ''),
      preferDem: res.preferDem,
      demElevation: terrariumSampler(),
    });
    await putRoute(json);
    log('info', t`已导入路线 ${json.name}：${fmtDistU(json.summary.length_m, 2)}，爬升 ${fmtEleU(json.summary.gain_m)}，高程来源 ${json.processing.elevation}，去尖刺 ${json.processing.spike_points} 点`);
    settings.routeId = json.id; saveSettings();
    await loadIndex();
    toast(t`已导入 ${json.name} · ${fmtDistU(json.summary.length_m, 1)} ↑${fmtEleU(json.summary.gain_m)}（${json.processing.elevation}）`, 'ok', 5000);
  } catch (err) {
    log('err', t`导入失败：${err.message}`);
    toast(t`导入失败：${err.message}`, 'err', 6000);
  } finally {
    setLoading('gpx', null);
  }
}

$('btnImport').onclick = () => { closeMenus(); openImportRouteDialog(); };

$('btnRenameRoute').onclick = async () => {
  closeMenus();
  if (state.finishSave) { showFinishSave(); return; }
  const entry = state.entry;
  if (!entry?.imported || !state.baseJson) return;
  const res = await formDialog({
    title: t`重命名导入路线`,
    iconName: 'pencil',
    okText: t`保存名称`,
    bodyHtml: `<label class="f-row"><span>${t`新路线名称`}</span><input id="fmRenameIn" class="text-input" maxlength="40" value="${escapeHtml(state.baseJson.name)}"></label>`,
    onOpen: (dlg) => { const inp = dlg.querySelector('#fmRenameIn'); inp?.focus(); inp?.select(); },
    onSubmit: (dlg) => {
      const name = dlg.querySelector('#fmRenameIn')?.value.trim();
      if (!name) { toast(t`路线名称不能为空`, 'warn'); return false; }
      return { name };
    },
  });
  if (!res?.name || res.name === state.baseJson.name) return;
  const updated = { ...state.baseJson, name: res.name.slice(0, 40) };
  await putRoute(updated);
  log('info', t`已重命名导入路线：${entry.name} → ${updated.name}`);
  await loadIndex();
  toast(t`已重命名为「${updated.name}」`);
};

$('btnReverseRoute').onclick = async () => {
  closeMenus();
  if (state.finishSave) { showFinishSave(); return; }
  const entry = state.entry;
  if (!entry?.imported || !state.baseJson) return;
  const res = await formDialog({
    title: t`反向骑行路线「${entry.name}」`,
    iconName: 'arrow-left-right',
    okText: t`切换当前路线方向`,
    extraButtons: [{ label: t`另存为反向副本`, value: 'copy' }],
    bodyHtml: `<p class="hint" style="margin:0">${t`将路线起终点与坡度完全反转，重新计算爬升与分段。`}<br>${t`可原地切换当前路线方向，或另存为一条新的反向路线。`}</p>`,
    onSubmit: (_dlg, act) => ({ mode: act }),
  });
  if (!res) return;
  if (state.ride?.started && !state.ride.finished) {
    const ok = await confirmDialog({
      title: t`切换为反向路线？`,
      body: t`切换方向会结束当前未保存的骑行进度，确定继续？`,
      okText: t`确认切换`,
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const rev = reverseRouteJson(state.baseJson, { newId: res.mode === 'copy' });
    await putRoute(rev);
    settings.routeId = rev.id;
    saveSettings();
    await loadIndex();
    toast(res.mode === 'copy' ? t`已另存并切换到反向路线「${rev.name}」` : t`已切换路线方向：${rev.name}`, 'ok', 4500);
    log('info', t`路线反转（${res.mode}）：${rev.name}，爬升 ${fmtEleU(rev.summary.gain_m)}`);
  } catch (err) {
    toast(t`生成反向路线失败：${err.message}`, 'err', 5000);
  }
};

$('btnDelRoute').onclick = async () => {
  closeMenus();
  if (state.finishSave) { showFinishSave(); return; }
  const entry = state.entry;
  if (!entry?.imported) return;
  const riding = state.ride?.started && !state.ride.finished;
  const ok = await confirmDialog({
    title: t`删除导入路线“${entry.name}”？`,
    body: t`删除后无法恢复（已有的骑行记录保留）。` + (riding ? t`\n当前未保存的骑行也会结束。` : ''),
    okText: t`删除路线`,
    danger: true,
  });
  if (!ok) return;
  await deleteRoute(entry.id);
  await defaultTileCache.clearRouteCache(entry.id);
  refreshTileCacheSize();
  log('info', t`已删除导入路线 ${entry.name}`);
  settings.routeId = null; saveSettings();
  await loadIndex();
  toast(t`已删除 ${entry.name}`);
};

function syncPacerUi() {
  $('pacerMode').value = settings.pacerMode;
  $('pacerWkg').value = settings.pacerWkg;
  $('pacerWkgRow').hidden = settings.pacerMode !== 'wkg';
  setText('pacerWattsHint', `${Math.round((Number(settings.pacerWkg) || 2.5) * settings.riderKg)} W`);
}
$('pacerMode').onchange = (e) => {
  settings.pacerMode = e.target.value;
  settings.ghost = settings.pacerMode !== 'off';
  saveSettings();
  syncPacerUi();
  rebuildPacer();
  toast(settings.pacerMode === 'off' ? t`已关闭领骑员` : settings.pacerMode === 'wkg' ? t`已启用领骑员：${Number(settings.pacerWkg).toFixed(1)} W/kg` : t`已切换为本路线 PB 幽灵`, 'ok', 2600);
};
$('pacerWkg').onchange = (e) => {
  const v = Math.max(0.5, Math.min(8, Math.round((Number(e.target.value) || 2.5) * 10) / 10));
  settings.pacerWkg = v;
  e.target.value = v;
  saveSettings();
  syncPacerUi();
  if (settings.pacerMode === 'wkg') rebuildPacer();
};

// ---------- 骑行记录 ----------
/** 历史记录还原成可导出的骑行对象（toTcx / rideToFit 需要的字段） */
function recordAsRide(rec) {
  const { avgPower, ...fields } = rec; // avgPower 在 Ride 上是只读 getter，由 energyJ / moving 算出
  return Object.assign(Object.create(Ride.prototype), fields, { startWall: new Date(rec.startWall), route: { name: rec.routeName, segments: [] } });
}
async function renderHistory() {
  const box = $('historyList');
  box.innerHTML = `<div class="empty"><span class="spin" data-icon="loader-2" data-size="16"></span> ${t`正在加载骑行记录…`}</div>`;
  hydrateIcons(box);
  const recs = (await listHistory().catch((e) => { log('err', t`读取骑行记录失败：${e.message}`); return []; }))
    .sort((a, b) => b.startWall.localeCompare(a.startWall));
  const agg = aggregateRides(recs);
  state.allTimeCurve = agg.allTimeCurve;
  const bestByRoute = {};
  for (const r of recs) {
    const rt = recordRouteElapsed(r);
    if (rt != null && (!bestByRoute[r.routeId] || rt < bestByRoute[r.routeId].rt)) bestByRoute[r.routeId] = { rec: r, rt };
  }
  const summaryHtml = recs.length ? `<div class="h-summary">
      <div class="h-sum-card"><span class="eyebrow">${t`累计（${agg.total.count} 次）`}</span><b>${fmtDist(agg.total.distM, 1)}<em>${distUnit()}</em></b><small>${t`爬升 ${fmtEleU(agg.total.gainM)}`} · ${fmtTime(agg.total.elapsedSec)}</small></div>
      <div class="h-sum-card"><span class="eyebrow">${t`本月 ${agg.month.ym}（${agg.month.count} 次）`}</span><b>${fmtDist(agg.month.distM, 1)}<em>${distUnit()}</em></b><small>${t`爬升 ${fmtEleU(agg.month.gainM)}`} · ${fmtTime(agg.month.elapsedSec)}</small></div>
    </div>` : '';
  box.innerHTML = recs.length ? summaryHtml + recs.map((r) => `<div class="h-item" data-id="${encodeURIComponent(r.id)}">
      <div class="h-title">${bestByRoute[r.routeId]?.rec === r ? `<span class="h-pb" title="${t`个人最好`}"><span data-icon="trophy" data-size="14"></span></span>` : ''}${escapeHtml(r.title || r.routeName)}${r.partial ? ` <span class="tag">${t`提前结束`}</span>` : ''}${r.rpe ? ` <span class="tag rpe">RPE ${r.rpe}</span>` : ''}</div>
      <div class="h-acts"><button class="icon-btn" data-h="view" title="${t`查看统计与曲线`}" aria-label="${t`查看统计与曲线`}"><span data-icon="activity" data-size="14"></span></button><button class="icon-btn" data-h="fit" title="${t`导出 FIT`}">FIT</button><button class="icon-btn" data-h="tcx" title="${t`导出 TCX`}">TCX</button><button class="icon-btn" data-h="del" title="${t`删除这条记录`}" aria-label="${t`删除这条记录`}"><span data-icon="trash" data-size="14"></span></button></div>
      <div class="h-meta">${escapeHtml(new Date(r.startWall).toLocaleString(localeTag()))} · ${fmtTime(r.elapsed)} · ${fmtDistU(r.dist, 2)} · ${t`均功 ${Math.round(r.avgPower || 0)} W`} · ${t`爬升 ${fmtEleU(r.gain)}`}${r.workout ? ` · <span class="h-wk">${escapeHtml(r.workout.name)}</span>` : ''}</div>
      ${r.note ? `<div class="h-note" title="${escapeHtml(r.note)}">${escapeHtml(r.note)}</div>` : ''}
    </div>`).join('') : `<div class="empty">${t`还没有保存过的骑行。骑完路线或点击底栏 ■ 结束并保存后会出现在这里（只存在本机）。`}</div>`;
  hydrateIcons(box);
  box.onclick = async (e) => {
    const btn = e.target.closest('[data-h]');
    if (!btn) return;
    const id = decodeURIComponent(btn.closest('.h-item').dataset.id);
    const rec = recs.find((r) => r.id === id);
    if (btn.dataset.h === 'view') { $('historyDrawer').classList.remove('open'); showRecord(rec); }
    else if (btn.dataset.h === 'del') {
      const ok = await confirmDialog({
        title: t`删除“${rec.title || rec.routeName}”的这条记录？`,
        body: t`${new Date(rec.startWall).toLocaleString(localeTag())} 的骑行记录删除后无法恢复。`,
        okText: t`删除记录`,
        danger: true,
      });
      if (!ok) return;
      try { await enqueue(() => deleteHistory(id)); }
      catch (error) { toast(t`删除骑行记录失败：${error?.message || t`写入失败`}`, 'err', 5000); return; }
      const snap = state.pendingSnap;
      const removedPrompt = snap?.finished && (snap.finishedRecord?.id ?? `${snap.routeId}|${snap.startWall}`) === id;
      if (removedPrompt) state.pendingSnap = null;
      if (state.finishRec?.id === id) { state.viewRec = null; resetRide({ clearSnapshot: false }); }
      else if (removedPrompt || state.viewRec?.id === id) restoreDialog();
      clearRideLoadCache();
      log('info', t`已删除骑行记录：${rec.title || rec.routeName} ${rec.startWall}`);
      renderHistory();
      training.refresh();
      if (state.route && rec.routeId === routeKey()) loadBests();
    } else exportRide(btn.dataset.h, recordAsRide(rec), rec.routeId, { ftp: rec.ftp, workout: rec.workout });
  };
}
$('btnHistory').onclick = () => { closeMenus(); hideNonBlockingDialog(); $('drawer').classList.remove('open'); training.close(); renderHistory(); $('historyDrawer').classList.add('open'); updateReadyBanner(); };
$('btnHistoryClose').onclick = () => { $('historyDrawer').classList.remove('open'); updateReadyBanner(); };

$('autoPause').checked = settings.autoPause;
$('autoPause').onchange = (e) => { settings.autoPause = e.target.checked; saveSettings(); if (state.ride) state.ride.autoPause = settings.autoPause; };

// 骑行中离开页面提醒（网页版生效；桌面版由主进程原生弹窗接管）
addEventListener('beforeunload', (e) => {
  if (!window.velorealmDesktop && (state.finishSave || (state.ride?.started && !state.ride.finished))) {
    persist();
    e.preventDefault();
    e.returnValue = '';
  }
});

// 桌面版自定义协议（velorealm://route/<id>、velorealm://training）
window.velorealmDesktop?.onDeepLink?.((rawUrl) => {
  if (!booted || state.finishSave) {
    queuedDeepLink = rawUrl;
    return;
  }
  handleDeepLink(rawUrl);
});

addEventListener('keydown', (e) => { // 捕获阶段，避免被地图拦截方向键
  if ($('confirmModal')?.open || $('formModal')?.open || $('routeLibModal')?.open || $('spindownModal')?.open || $('shortcutsModal')?.open) return; // 原生模态框自行处理 Esc / Enter / Tab
  if (e.key === 'Escape') {
    const hadMenu = !!document.querySelector('.menu.open');
    closeMenus();
    if (hadMenu) return;
    if (state.dialogKind === 'welcome' || state.dialogKind === 'ready') { state.guideDismissed = true; showDialog(null); updateReadyBanner(); return; }
    if (state.dialogKind === 'confirm-finish' || state.dialogKind === 'record') { restoreDialog(); updateReadyBanner(); return; }
    $('drawer').classList.remove('open');
    $('historyDrawer').classList.remove('open');
    training.close();
    updateReadyBanner();
    return;
  }
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
  const panelOpen = $('trainPanel').classList.contains('open')
    || $('drawer').classList.contains('open')
    || $('historyDrawer').classList.contains('open');
  if (panelOpen) return;
  const modalOpen = $('overlay').classList.contains('modal');
  if (modalOpen && !(state.dialogKind === 'paused' && e.key === ' ')) return;
  if (e.key === ' ') {
    if (tag === 'BUTTON' || tag === 'A' || e.target?.getAttribute?.('role') === 'button') return;
    togglePause();
    e.preventDefault();
    return;
  }
  const sim = state.trainer?.kind === 'sim' ? state.trainer : null;
  if (e.key === 'ArrowUp' && sim) { sim.adjust(e.shiftKey ? 50 : 10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'ArrowDown' && sim) { sim.adjust(e.shiftKey ? -50 : -10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === '0' && sim) sim.targetWatts = 0;
  else if (e.key === 'l' || e.key === 'L') markLap();
  else if (e.key === ',') adjustControlTarget(activeControlMode() === 'res' ? (e.shiftKey ? -1 : -5) : (e.shiftKey ? -5 : -10));
  else if (e.key === '.') adjustControlTarget(activeControlMode() === 'res' ? (e.shiftKey ? 1 : 5) : (e.shiftKey ? 5 : 10));
  else if (e.key === '-') { if (!adjustControlTarget(activeControlMode() === 'res' ? (e.shiftKey ? -1 : -5) : -10)) setDifficulty(settings.difficulty - 10); }
  else if (e.key === '=') { if (!adjustControlTarget(activeControlMode() === 'res' ? (e.shiftKey ? 1 : 5) : 10)) setDifficulty(settings.difficulty + 10); }
  else if (e.key === '[' || e.key === '{') adjustWorkout('down', e.shiftKey ? 5 : 1);
  else if (e.key === ']' || e.key === '}') adjustWorkout('up', e.shiftKey ? 5 : 1);
  else if (e.key === '?') { openShortcutsDialog(); e.preventDefault(); }
  else if (e.key === '1') setCamera('first-person');
  else if (e.key === '2') setCamera('chase');
  else if (e.key === '3') setCamera('overhead');
  else if (e.key === '4') setCamera('free');
  else if (e.key === 'v' || e.key === 'V') setView(scene3dState.active ? 'map' : 'scene3d');
}, true);

// ---------- 语言与单位 ----------
// 两者都在模块求值时定型（文案、单位标签散布在各模块的常量和已渲染的 DOM 里），所以切换后刷新页面；骑行中不允许切换。
document.querySelectorAll('[data-unit]').forEach((el) => {
  el.textContent = { dist: distUnit(), ele: eleUnit(), speed: speedUnit(), weight: weightUnit() }[el.dataset.unit] ?? el.textContent;
});
if (isImperial()) $('aheadLbl').textContent = t`前方 0.6 mi`;
function switchLocaleSetting(sel, current, apply) {
  sel.value = current;
  sel.onchange = () => {
    if ((state.ride?.started && !state.ride.finished) || state.finishSave) {
      sel.value = current;
      toast(t`骑行进行中，结束后再切换语言或单位`, 'warn', 4000);
      return;
    }
    if (apply(sel.value)) location.reload();
    else sel.value = current;
  };
}
switchLocaleSetting($('langSel'), getLang(), (v) => saveLang(v));
switchLocaleSetting($('unitsSel'), settings.units, (v) => {
  if (!UNIT_SYSTEMS.includes(v)) return false;
  settings.units = v;
  saveSettings();
  return true;
});
window.velorealmDesktop?.setLanguage?.(getLang());

hydrateIcons();
setDifficulty(settings.difficulty);
setDescent(settings.descent);
setPowerSmooth(settings.powerSmooth);
setAudioEnabled(settings.audio);
setAudioVolume(settings.audioVolume ?? 70);
setVoice(settings.voice);
setAdvHudEnabled(settings.advHud !== false);
syncPacerUi();
syncControlModeUi();
syncControls();
boot();
requestAnimationFrame(frame);
window.__velorealm = { state, rideMap, profile, get scene3d() { return scene3dState.scene; } }; // 调试用
