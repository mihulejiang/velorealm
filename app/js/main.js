import { FtmsTrainer, HeartRateMonitor, SimulatedTrainer, bluetoothAvailable } from './devices.js';
import { Route, Ride, trainerGrade, powerZone, isLoopRoute, repeatRouteJson, POWER_ZONES } from './ride.js';
import { rideStats, BEST_WINDOWS } from './stats.js';
import { drawRideChart, drawPowerCurve } from './ride-chart.js';
import { RideMap, BASEMAPS, gradeColor } from './map3d.js';
import { Profile } from './profile.js';
import { icon } from './icons.js';
import { saveRide, loadRide, clearRide, putHistory, listHistory, historyForRoute, deleteHistory, putRoute, listRoutes, deleteRoute,
  listWorkouts, putWorkout, deleteWorkout, listPlans, putPlan, deletePlan } from './store.js';
import { buildRouteFromGpx, terrariumSampler } from './route-build.js';
import { BUILTIN_WORKOUTS, findWorkout, timeline, workoutAt, stepWatts, stepPctRange } from './workout.js';
import { analyzeRide, compliance } from './analysis.js';
import { HR_ZONES, hrZoneBpm, isoDate, setFtpOn } from './athlete.js';
import { buildAiContext } from './ai-export.js';
import { pendingPlanFor, addDays } from './plan.js';
import { initTraining } from './training-ui.js';
import { historyRecord, bests, Ghost } from './history.js';
import { rideToFit } from './fit.js';

const $ = (id) => document.getElementById(id);
const ROUTES_BASE = '../routes/';
const SETTINGS_KEY = 'velorealm.settings';
const PHYSICS_MS = 100;
const AUTOSAVE_MS = 5000;

const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`;
};

const settings = { difficulty: 50, descent: 100, riderKg: 70, bikeKg: 8, ftp: 200, autoPause: true, ghost: true, laps: {}, workout: '', routeId: null, basemap: 'satellite', terrain: true, camera: 'chase',
  ftpHistory: [], lthr: null, maxHr: null, restHr: null, wPrimeKj: null,
  ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

const state = {
  route: null, ride: null, trainer: null, hr: null, paused: false,
  lastDataAt: 0, lastSent: null, lastSentAt: 0, sending: false, cumGain: [],
  lastPhysicsAt: performance.now(), startShown: false, finishShown: false,
  routeList: [], pendingSnap: null,
  pb: { best: null, seg: {} }, ghost: null, viewRec: null, finishView: null,
  wk: null, // 进行中的训练：{ workout, tl, startAt（开始时的骑行用时）, index, done, scale（强度系数）, adjust（各步增减秒数）, mode: erg|sim, rev }
  library: [...BUILTIN_WORKOUTS], // 课表库：内置 + 用户课表
  todayPlan: null, finishRec: null,
};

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
  line.innerHTML = `<span class="t">${new Date().toLocaleTimeString()}</span>`;
  line.append(text);
  const box = $('log');
  box.appendChild(line);
  while (box.childElementCount > 300) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}

// ---------- 对话框 ----------
function showDialog(html, { wide = false } = {}) {
  const ov = $('overlay');
  if (!html) { ov.classList.remove('show'); return; }
  $('dialog').classList.toggle('wide', wide);
  $('dialog').innerHTML = html;
  hydrateIcons($('dialog'));
  requestAnimationFrame(() => ov.classList.add('show'));
}

function welcomeDialog() {
  showDialog(`<div class="dialog-ic"><span data-icon="bluetooth" data-size="22"></span></div>
    <h2>${state.route.name}</h2>
    <p>${(state.route.length / 1000).toFixed(1)} km · 爬升 ${Math.round(state.cumGain.at(-1))} m<br>连接骑行台后开始踩踏即出发${planLine()}</p>
    <div class="actions"><button class="btn primary" data-act="trainer"><span data-icon="bluetooth"></span>连接骑行台</button><button class="btn" data-act="sim"><span data-icon="keyboard"></span>键盘模拟</button></div>`);
}
function readyDialog(sim) {
  showDialog(`<div class="dialog-ic"><span data-icon="zap" data-size="22"></span></div><h2>准备出发</h2>
    <p>开始踩踏即出发${sim ? '<br><kbd>↑</kbd> <kbd>↓</kbd> 调功率，<kbd>Shift</kbd> 每次 ±50 W，<kbd>0</kbd> 停止踩踏' : ''}${planLine()}</p>`);
}
/** 出发前提示：当前选中的训练（若是今天的计划则注明） */
function planLine() {
  const wk = state.wk;
  if (!wk) return '';
  const label = state.todayPlan?.workoutId === wk.workout.id ? '今天的计划：' : '训练：';
  return `<br><span class="plan-line"><span data-icon="dumbbell" data-size="12"></span>${label}${escapeHtml(wk.workout.name)} · ${fmtTime(wk.tl.total)}</span>`;
}
$('dialog').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'trainer') $('btnTrainer').click();
  else if (act === 'sim') $('btnSim').click();
  else if (act === 'export') exportRide('fit');
  else if (act === 'export-tcx') exportRide('tcx');
  else if (act === 'again') resetRide();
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
const WIN_LABEL = { 5: '5 秒', 60: '1 分钟', 300: '5 分钟', 1200: '20 分钟' };
/** 运动员参数快照（随骑行记录保存，分析按当时的参数） */
const athleteSnapshot = () => ({ riderKg: settings.riderKg, lthr: settings.lthr, maxHr: settings.maxHr, restHr: settings.restHr, wPrimeKj: settings.wPrimeKj });
function detailHtml(samples, ftp, { workout = null, athlete = null } = {}) {
  const st = rideStats(samples, ftp);
  const an = analyzeRide(samples, { ...athleteSnapshot(), ...(athlete || {}), ftp });
  const cell = (label, value, unit = '') => `<div><span class="eyebrow">${label}</span><b>${value}${unit && value !== '--' ? `<em>${unit}</em>` : ''}</b></div>`;
  const zoneTotal = st.zones.reduce((a, b) => a + b, 0) || 1;
  const zones = POWER_ZONES.map((z, i) => ({ ...z, sec: st.zones[i] })).filter((z) => z.sec > 0);
  return `<div class="detail">
    <div class="stats compact">
      ${cell('标准化功率 NP', fmtW(st.np), 'W')}${cell('强度 IF', st.if == null ? '--' : st.if.toFixed(2))}${cell('训练负荷 TSS', fmtW(st.tss))}${cell('最大功率', fmtW(st.maxPower), 'W')}
      ${BEST_WINDOWS.map((w) => cell(`最佳 ${WIN_LABEL[w]}`, fmtW(st.best[w]), 'W')).join('')}
      ${cell('平均心率', fmtW(st.avgHr), 'bpm')}${cell('最高心率', fmtW(st.maxHr), 'bpm')}${cell('平均踏频', fmtW(st.avgCadence), 'rpm')}${cell('最高速度', st.maxSpeedKmh.toFixed(1), 'km/h')}
      ${cell('变异指数 VI', an.vi == null ? '--' : an.vi.toFixed(2))}${cell('效率 EF', an.ef == null ? '--' : an.ef.toFixed(2))}
      <div title="前后半程“均功/均心率”之比的下降；需 ≥20 分钟且心率完整。5% 以内通常表示有氧耐力足以支撑这个强度"><span class="eyebrow">有氧解耦</span><b>${an.decoupling ? `${an.decoupling.pct.toFixed(1)}<em>%</em>` : '--'}</b></div>
      ${an.wbal ? cell('W′bal 最低', (an.wbal.min / 1000).toFixed(1), 'kJ') : cell('W′bal', '--')}
    </div>
    <div class="zone-dist" title="各功率区间用时（FTP ${ftp} W，0 W 计入 Z1）">
      <div class="zone-bar">${zones.map((z) => `<i style="flex:${z.sec};background:${z.color}" title="Z${z.z} ${z.name} ${fmtTime(z.sec)}"></i>`).join('')}</div>
      <div class="zone-legend">${zones.map((z) => `<span><i style="background:${z.color}"></i>Z${z.z} ${fmtTime(z.sec)} · ${Math.round((z.sec / zoneTotal) * 100)}%</span>`).join('')}</div>
    </div>
    ${hrZonesHtml(an)}
    ${workout ? complianceHtml(samples, workout) : ''}
    <canvas class="ride-chart${an.wbal ? ' tall' : ''}" id="rideChart"></canvas>
    <canvas class="curve-chart" id="curveChart"></canvas>
    <p class="detail-note">按 FTP ${ftp} W 计算 · 做功 ${Math.round(st.workKj)} kJ · 移动 ${fmtTime(st.seconds)}${an.wbal ? ' · W′bal 以 FTP 近似 CP' : ''}${an.wbal || an.hrZones ? '' : ' · 在“训练 → 运动员”里填写心率与 W′ 后可看心率区间和 W′bal'}</p>
  </div>`;
}
function hrZonesHtml(an) {
  if (!an.hrZones) return '';
  const tot = an.hrZones.reduce((a, b) => a + b, 0) || 1;
  const zs = HR_ZONES.map((z, i) => ({ ...z, sec: an.hrZones[i] })).filter((z) => z.sec > 0);
  return `<div class="zone-dist" title="心率区间（按 ${an.hrBasis.label} ${an.hrBasis.ref} bpm，边界 ${hrZoneBpm(an.hrBasis).join(' / ')}）">
      <div class="zone-bar">${zs.map((z) => `<i style="flex:${z.sec};background:${z.color}" title="心率 Z${z.z} ${z.name} ${fmtTime(z.sec)}"></i>`).join('')}</div>
      <div class="zone-legend"><span class="eyebrow">心率</span>${zs.map((z) => `<span><i style="background:${z.color}"></i>Z${z.z} ${fmtTime(z.sec)} · ${Math.round((z.sec / tot) * 100)}%</span>`).join('')}</div>
    </div>`;
}
/** 课表逐步完成情况 */
function complianceHtml(samples, workout) {
  const rows = compliance(samples, workout.steps);
  const fmtT = (t) => (!t ? '自由骑' : t[0] === t[1] ? `${t[0]}` : `${t[0]}–${t[1]}`);
  const cls = (r) => (r == null ? '' : r < 0.95 ? 'under' : r > 1.05 ? 'over' : 'ok');
  return `<div class="comp"><div class="comp-head"><span class="eyebrow"><span data-icon="dumbbell" data-size="12"></span>${escapeHtml(workout.name)}${workout.scale && workout.scale !== 1 ? ` · 强度 ${Math.round(workout.scale * 100)}%` : ''}</span><span class="eyebrow">完成率 = 实际均功 / 目标均功</span></div>
    <table><thead><tr><th>步骤</th><th>时长</th><th>目标 W</th><th>实际 W</th><th>完成率</th><th>心率</th><th>踏频</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${r.sec ? '' : 'skipped'}"><td>${r.index + 1}. ${escapeHtml(r.label)}</td><td>${fmtTime(r.sec)}<small>/${fmtTime(r.plannedSec)}</small></td><td>${fmtT(r.target)}</td><td>${fmtW(r.power)}</td><td class="${cls(r.ratio)}">${r.ratio == null ? '--' : `${Math.round(r.ratio * 100)}%`}</td><td>${fmtW(r.hr)}</td><td>${fmtW(r.cadence)}</td></tr>`).join('')}
    </tbody></table></div>`;
}
function showDetailDialog(html, samples, ftp, extra = {}) {
  showDialog(html, { wide: true });
  const an = analyzeRide(samples, { ...athleteSnapshot(), ...(extra.athlete || {}), ftp });
  drawRideChart($('rideChart'), samples, ftp, { wbal: an.wbal });
  drawPowerCurve($('curveChart'), an.curve, ftp);
}
function showRecord(rec) {
  state.viewRec = rec;
  const ftp = rec.ftp || settings.ftp;
  showDetailDialog(`<h2>${rec.routeName}</h2><p>${new Date(rec.startWall).toLocaleString()}${rec.ftp ? '' : `<br><small>这条记录没有保存当时的 FTP，按当前 ${ftp} W 计算</small>`}</p>
    <div class="stats">
      <div><span class="eyebrow">用时</span><b>${fmtTime(rec.elapsed)}</b></div>
      <div><span class="eyebrow">均功</span><b>${Math.round(rec.avgPower || 0)}<em>W</em></b></div>
      <div><span class="eyebrow">距离</span><b>${(rec.dist / 1000).toFixed(2)}<em>km</em></b></div>
    </div>
    ${detailHtml(rec.samples, ftp, { workout: rec.workout, athlete: rec.athlete })}
    <div class="actions"><button class="btn" data-act="rec-ai" title="整理成 Markdown，复制后粘贴给你的 AI 助手"><span data-icon="copy"></span>复制给 AI</button><button class="btn primary" data-act="rec-fit"><span data-icon="download"></span>导出 FIT</button><button class="btn" data-act="rec-tcx">TCX</button><button class="btn" data-act="close"><span data-icon="x"></span>关闭</button></div>`, rec.samples, ftp, { athlete: rec.athlete });
}
/** 关闭历史详情后，回到当前骑行应有的对话框 */
function restoreDialog() {
  state.viewRec = null;
  const ride = state.ride;
  if (ride?.finished && state.finishView) showDetailDialog(...state.finishView);
  else if (ride?.started || !state.route) showDialog(null);
  else state.trainer ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 地图与剖面 ----------
const rideMap = new RideMap($('map'), { basemap: settings.basemap, terrain: settings.terrain });
const profile = new Profile($('profile'), $('profileTip'));

rideMap.addEventListener('mode', (e) => {
  document.querySelectorAll('#camModes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === e.detail.mode));
  if (e.detail.byUser && state.ride?.started) toast('已切换到自由浏览，点“跟随”回到骑手', 'warn', 2600);
});
document.querySelectorAll('#camModes button').forEach((b) => b.addEventListener('click', () => setCamera(b.dataset.mode)));
function setCamera(mode) {
  if (mode !== 'free') { settings.camera = mode; saveSettings(); }
  rideMap.setMode(mode);
  if (mode === 'free' && !state.ride?.started) rideMap.overview(700);
}

$('btn3d').classList.toggle('on', settings.terrain);
$('btn3d').onclick = () => {
  settings.terrain = !settings.terrain; saveSettings();
  rideMap.setTerrain(settings.terrain);
  $('btn3d').classList.toggle('on', settings.terrain);
  toast(settings.terrain ? '3D 地形已开启' : '3D 地形已关闭');
};

$('basemapMenu').innerHTML = Object.entries(BASEMAPS).map(([id, b]) => `<button class="menu-item" data-basemap="${id}">${b.label}</button>`).join('');
function markBasemap() { document.querySelectorAll('[data-basemap]').forEach((b) => b.classList.toggle('active', b.dataset.basemap === settings.basemap)); }
markBasemap();
$('basemapMenu').addEventListener('click', (e) => {
  const id = e.target.closest('[data-basemap]')?.dataset.basemap;
  if (!id) return;
  settings.basemap = id; saveSettings(); markBasemap();
  rideMap.setBasemap(id);
  closeMenus();
});

function closeMenus() { document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open')); }
[['btnBasemap', 'basemapMenu'], ['btnSettings', 'settingsMenu']].forEach(([btn, menu]) => {
  $(btn).addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !$(menu).classList.contains('open');
    closeMenus();
    $(menu).classList.toggle('open', open);
  });
});
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) closeMenus(); });
$('btnLog').onclick = () => { closeMenus(); $('historyDrawer').classList.remove('open'); training.close(); $('drawer').classList.add('open'); };
$('btnLogClose').onclick = () => $('drawer').classList.remove('open');

// ---------- 路线 ----------
async function loadIndex({ load = true } = {}) {
  const preset = await (await fetch(`${ROUTES_BASE}index.json`, { cache: 'no-store' })).json();
  const mine = (await listRoutes().catch((e) => { log('err', `读取导入路线失败：${e.message}`); return []; }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  state.imported = new Map(mine.map((j) => [j.id, j]));
  const list = [...preset, ...mine.map((j) => ({ id: j.id, name: j.name, length_m: j.summary.length_m, gain_m: j.summary.gain_m, imported: true }))];
  state.routeList = list;
  const sel = $('routeSel');
  const opt = (r) => `<option value="${r.id}">${r.name} · ${(r.length_m / 1000).toFixed(1)} km ↑${Math.round(r.gain_m)} m</option>`;
  sel.innerHTML = `<optgroup label="预置路线">${preset.map(opt).join('')}</optgroup>`
    + (mine.length ? `<optgroup label="我导入的">${list.filter((r) => r.imported).map(opt).join('')}</optgroup>` : '');
  sel.value = list.some((r) => r.id === settings.routeId) ? settings.routeId : list[0]?.id;
  sel.onchange = () => {
    if (state.ride?.started && !state.ride.finished && !confirm('切换路线会结束当前骑行，继续？')) { sel.value = state.entry.id; return; }
    settings.routeId = sel.value; saveSettings(); loadRoute(list.find((r) => r.id === sel.value));
  };
  if (load) await loadRoute(list.find((r) => r.id === sel.value));
}

async function loadRoute(entry) {
  const json = entry.imported ? state.imported.get(entry.id) : await (await fetch(`${ROUTES_BASE}${entry.path}`, { cache: 'no-store' })).json();
  $('btnDelRoute').hidden = !entry.imported;
  state.entry = entry;
  state.baseJson = json;
  await applyRoute();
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
  profile.setRoute(state.route);
  await rideMap.setRoute(state.route);
  resetRide();
  await loadBests();
}

const routeKey = () => state.route.id;
async function loadBests() {
  const key = routeKey();
  const recs = await historyForRoute(key).catch((e) => { log('err', `读取骑行记录失败：${e.message}`); return []; });
  if (routeKey() !== key) return; // 期间已切换路线
  state.pb = bests(recs);
  state.ghost = settings.ghost && state.pb.best ? new Ghost(state.pb.best.samples) : null;
  if (state.pb.best) log('info', `个人最好 ${fmtTime(state.pb.best.elapsed)}（${new Date(state.pb.best.startWall).toLocaleDateString()}）${state.ghost ? '，幽灵骑手已就位' : ''}`);
}

function resetRide() {
  if (!state.route) return;
  if (state.ride?.started) { forget(); keepAwake(false); } // 主动重新开始：丢弃旧存档
  state.ride = new Ride(state.route, riderParams());
  state.ride.autoPause = settings.autoPause;
  Object.assign(state, { lastSent: null, lastSentAt: 0, paused: false, startShown: false, finishShown: false });
  startWorkout(settings.workout, 0);
  setIcon($('btnPause').firstElementChild, 'pause');
  Object.values(tw).forEach((t) => { t.v = 0; });
  rideMap.setMode('free');
  rideMap.overview();
  state.trainer ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 设备 ----------
function wireDevice(dev, btn) {
  dev.addEventListener('log', (e) => log(e.detail.dir, `[${dev.name || dev.kind}] ${e.detail.text}`));
  dev.addEventListener('status', (e) => {
    const s = e.detail.state;
    btn.classList.toggle('on', s === 'connected');
    btn.classList.toggle('busy', s === 'connecting' || s === 'reconnecting');
    btn.classList.toggle('err', s === 'error');
    log(s === 'error' ? 'err' : 'info', `[${dev.name || dev.kind}] ${e.detail.text}`);
    if (s === 'connected') toast(`${dev.name} 已连接`);
    else if (s === 'reconnecting') toast(e.detail.text, 'warn');
    else if (s === 'disconnected' && e.detail.text !== '已断开' && e.detail.text !== '已停止') toast(`${dev.name || '设备'}：${e.detail.text}`, 'err');
  });
  dev.addEventListener('data', (e) => {
    const d = e.detail;
    const input = {};
    if (dev.kind !== 'hr') {
      if (d.power != null) input.power = d.power;
      if (d.cadence != null) input.cadence = d.cadence;
      state.lastDataAt = performance.now();
    }
    if (d.heartRate != null && (dev.kind === 'hr' || !state.hr)) input.heartRate = d.heartRate;
    state.ride?.setInput(input);
  });
}

async function connectTrainer(kind) {
  if (state.trainer) {
    state.trainer.disconnect();
    state.trainer = null;
    ['btnTrainer', 'btnSim'].forEach((b) => $(b).classList.remove('on'));
  }
  const btn = kind === 'sim' ? $('btnSim') : $('btnTrainer');
  const dev = kind === 'sim' ? new SimulatedTrainer() : new FtmsTrainer();
  wireDevice(dev, btn);
  try {
    await dev.connect();
    state.trainer = dev;
    state.lastSent = null;
    if (state.ride && !state.ride.started) readyDialog(kind === 'sim');
  } catch (e) {
    btn.classList.remove('busy', 'on');
    if (e.name === 'NotFoundError') return; // 用户取消选择
    btn.classList.add('err');
    log('err', `连接失败：${e.message}`);
    toast(`连接失败：${e.message}`, 'err', 5000);
  }
}

async function connectHr() {
  const dev = new HeartRateMonitor();
  wireDevice(dev, $('btnHr'));
  try { await dev.connect(); state.hr = dev; } catch (e) {
    $('btnHr').classList.remove('busy');
    if (e.name !== 'NotFoundError') { log('err', `心率带连接失败：${e.message}`); toast(`心率带连接失败：${e.message}`, 'err'); }
  }
}

function needBluetooth() {
  if (bluetoothAvailable()) return true;
  toast('当前浏览器不支持蓝牙：请用桌面版 Chrome 或 Edge 打开', 'err', 5000);
  log('err', '当前浏览器不支持 Web Bluetooth（Safari / iOS 不支持）');
  return false;
}
$('btnTrainer').onclick = () => needBluetooth() && connectTrainer('ftms');
$('btnHr').onclick = () => needBluetooth() && connectHr();
$('btnSim').onclick = () => connectTrainer('sim');

// ---------- 坡度下发 ----------
function sendGrade(now) {
  const t = state.trainer;
  if (!t || t.state !== 'connected' || state.sending) return;
  const w = workoutStatus();
  if (w && !w.done && state.wk.mode === 'erg' && w.watts != null) {
    // ERG：骑行台锁定目标功率，路线仍按实际功率前进。lastSent 存 'erg:<W>'，重连或切回坡度时置空即可重发
    const key = `erg:${w.watts}`;
    if ((key !== state.lastSent && now - state.lastSentAt >= 1000) || now - state.lastSentAt >= 3000) {
      state.sending = true;
      state.lastSent = key; state.lastSentAt = now;
      Promise.resolve(t.setTargetPower(w.watts)).finally(() => { state.sending = false; });
    }
    return;
  }
  const g = trainerGrade(state.ride.position.grade, settings.difficulty / 100, settings.descent / 100);
  if ((g !== state.lastSent && now - state.lastSentAt >= 500) || now - state.lastSentAt >= 3000) {
    state.sending = true;
    state.lastSent = g; state.lastSentAt = now;
    Promise.resolve(t.setSimulation({ grade: g, crr: state.ride.rider.crr, cw: 0.51 })).finally(() => { state.sending = false; });
  }
}

// ---------- 物理：固定 100 ms 步长 ----------
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(1, (now - state.lastPhysicsAt) / 1000);
  state.lastPhysicsAt = now;
  const ride = state.ride;
  if (!ride || state.paused) return;
  if (state.trainer && now - state.lastDataAt > 3000) ride.setInput({ power: 0, cadence: 0 });
  const w = workoutStatus();
  ride.target = w && !w.done ? { st: w.index, tw: w.watts } : null; // 随 1 Hz 记录点保存目标与步骤
  ride.update(dt);
  if (ride.started && !state.startShown) {
    state.startShown = true;
    showDialog(null);
    setCamera(settings.camera);
    keepAwake(true);
  }
  if (ride.finished && !state.finishShown) { state.finishShown = true; onFinish(); }
  if (state.trainer?.kind === 'sim') state.trainer.speedKmh = ride.speed * 3.6;
  sendGrade(now);
}, PHYSICS_MS);

// ---------- 渲染：逐帧，数值平滑过渡 ----------
const tw = { power: { v: 0 }, speed: { v: 0 }, grade: { v: 0 }, cad: { v: 0 }, hr: { v: 0 }, ele: { v: 0 } };
const ease = (k, target, dt, tau = 0.25) => { tw[k].v += (target - tw[k].v) * (1 - Math.exp(-dt / tau)); return tw[k].v; };
const setText = (id, text) => { const el = $(id); if (el.textContent !== text) el.textContent = text; };
let lastFrame = performance.now(), lastSlow = 0;

function frame(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  const ride = state.ride, route = state.route;
  if (ride && route) {
    // 两次物理步之间按当前速度外推，镜头与标记逐帧连续移动
    const lead = ride.finished || state.paused ? 0 : Math.min(ride.speed * (now - state.lastPhysicsAt) / 1000, ride.speed * 0.2);
    const d = Math.min(route.length, ride.dist + lead);
    rideMap.frame(d, dt);
    profile.setDist(d);
    profile.draw();
    render(d, dt, now);
  }
  requestAnimationFrame(frame);
}

function render(d, dt, now) {
  const ride = state.ride, route = state.route, inp = ride.input;
  const p = route.at(d);
  if (!tw.ele.v) tw.ele.v = p.ele;
  const power = ease('power', inp.power || 0, dt);
  setText('mPower', String(Math.round(power)));
  setText('mWkg', (power / settings.riderKg).toFixed(1));
  const zone = powerZone(power, settings.ftp);
  setText('mZone', zone ? `Z${zone.z}` : '');
  if (zone) { $('mZone').style.setProperty('--zc', zone.color); $('mZone').title = `${zone.name}（${Math.round((power / settings.ftp) * 100)}% FTP）`; }
  setText('mAvgP', String(Math.round(ride.avgPower || 0)));
  setText('mCad', String(Math.round(ease('cad', inp.cadence || 0, dt))));
  setText('mHr', inp.heartRate ? String(Math.round(ease('hr', inp.heartRate, dt))) : '--');
  setText('mSpeed', ease('speed', ride.speed * 3.6, dt).toFixed(1));
  setText('mEle', String(Math.round(ease('ele', p.ele, dt, 0.4))));
  const g = ease('grade', p.grade, dt, 0.35);
  setText('gNow', g.toFixed(1));
  $('gNow').parentElement.style.color = gradeColor(g);
  setText('gSent', typeof state.lastSent === 'number' ? state.lastSent.toFixed(1) : '--');
  setText('gDiff', String(settings.difficulty));
  const gi = Math.min(p.i, state.cumGain.length - 1);
  setText('rKm', ((route.length - d) / 1000).toFixed(2));
  setText('rUp', String(Math.round(state.cumGain.at(-1) - state.cumGain[gi])));
  setText('tTime', fmtTime(ride.elapsed));
  const ap = ride.started && !ride.finished && ride.autoPaused;
  setText('tTimeLbl', ap ? '已自动暂停' : '用时');
  $('tTimeLbl').classList.toggle('paused', ap);
  setText('tDist', (d / 1000).toFixed(2));
  setText('tGain', String(Math.round(state.cumGain[gi])));
  const pct = (d / route.length) * 100;
  setText('tPct', String(Math.floor(pct)));
  $('progressBar').style.width = `${pct}%`;
  renderGhost(d);
  if (now - lastSlow > 400) { renderAhead(d); renderSegment(d); renderWorkout(); lastSlow = now; }
}

function renderGhost(d) {
  const ride = state.ride, g = state.ghost;
  const on = !!g && ride.started && !ride.finished;
  rideMap.setGhost(on ? Math.min(state.route.length, g.distAt(ride.elapsed)) : null);
  profile.setGhost(on ? Math.min(state.route.length, g.distAt(ride.elapsed)) : null);
  $('ghostRow').classList.toggle('show', on);
  if (!on) return;
  const gap = g.gap(d, ride.elapsed); // 正数落后
  setText('ghostGap', `${gap > 0 ? '+' : '−'}${fmtTime(Math.abs(gap))}`);
  $('ghostGap').className = gap > 0.5 ? 'behind' : gap < -0.5 ? 'ahead' : '';
}

function renderAhead(d) {
  const route = state.route, bars = $('aheadBars');
  if (bars.childElementCount !== 10) bars.innerHTML = '<i></i>'.repeat(10);
  let sum = 0, n = 0;
  [...bars.children].forEach((el, k) => {
    const a = d + k * 100, b = Math.min(route.length, a + 100);
    if (b - a < 5) { el.style.height = '3px'; el.style.backgroundColor = 'rgba(255,255,255,.08)'; el.title = ''; return; }
    const g = ((route.at(b).ele - route.at(a).ele) / (b - a)) * 100;
    sum += g; n++;
    el.style.height = `${Math.max(8, Math.min(100, (Math.max(g, 0) / 12) * 100))}%`;
    el.style.backgroundColor = gradeColor(g);
    el.title = `${(a / 1000).toFixed(1)}–${(b / 1000).toFixed(1)} km：${g.toFixed(1)}%`;
  });
  setText('aheadAvg', n ? `均 ${(sum / n).toFixed(1)}%` : '');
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
  if (!r) html = `${Math.max(0, seg.start_m - d).toFixed(0)}<em>m 后开始计时</em>`;
  else if (!r.done) html = `${fmtTime(r.time)}<em>剩余 ${((seg.end_m - d) / 1000).toFixed(2)} km</em>`;
  else html = `${fmtTime(r.time)}<em>完成</em>`;
  if ($('segMain').innerHTML !== html) $('segMain').innerHTML = html;
  pill.classList.add('show');
}

const fmtDelta = (s) => `${s > 0 ? '+' : '−'}${fmtTime(Math.abs(s))}`;
function onFinish() {
  const ride = state.ride;
  if (state.wk && !state.wk.done && state.trainer?.state === 'connected') {
    // 路线骑完而训练未完：退出 ERG，免得骑行台一直锁在目标功率
    Promise.resolve(state.trainer.setSimulation({ grade: 0, crr: ride.rider.crr, cw: 0.51 })).catch(() => {});
    state.wk.done = true;
    log('info', '路线已骑完，训练提前结束，骑行台恢复为平路阻力');
  }
  const rec = historyRecord(ride, routeKey(), state.route.name);
  rec.ftp = settings.ftp; // IF/TSS 按当时的 FTP 计算
  rec.athlete = athleteSnapshot();
  rec.workout = state.wk ? resolvedWorkout() : null;
  state.finishRec = rec;
  // 与此前的最好比（恢复后再次完赛时排除自己）
  const prev = state.pb.best && state.pb.best.id !== rec.id ? state.pb.best : null;
  const prevSeg = state.pb.seg;
  const segs = state.route.segments.filter((s) => s.timed).map((s) => {
    const r = ride.segmentResult(s.id);
    if (!r?.done) return '';
    const pbT = state.pb.best?.id === rec.id ? null : prevSeg[s.id];
    const cmp = pbT == null ? '' : r.time < pbT ? ' <span class="pb">个人最好！</span>' : ` <em>${fmtDelta(r.time - pbT)}</em>`;
    return `<div class="wide"><span class="eyebrow">${s.name || s.id}</span><b>${fmtTime(r.time)}${cmp}</b></div>`;
  }).join('');
  const verdict = !prev ? '第一次完成这条路线' : ride.elapsed < prev.elapsed
    ? `<span class="pb">新的个人最好！</span>比之前快 ${fmtTime(prev.elapsed - ride.elapsed)}`
    : `比个人最好慢 ${fmtTime(ride.elapsed - prev.elapsed)}`;
  putHistory(rec).then(() => { loadBests(); training.refresh(); }).catch((e) => { log('err', `保存骑行记录失败：${e.message}`); toast(`保存骑行记录失败：${e.message}`, 'err', 5000); });
  const finishHtml = `<div class="dialog-ic"><span data-icon="${prev && ride.elapsed < prev.elapsed ? 'trophy' : 'flag'}" data-size="22"></span></div>
    <h2>完成 ${state.route.name}</h2><p>${verdict}<br>${new Date().toLocaleString()}</p>
    <div class="stats">
      <div><span class="eyebrow">用时</span><b>${fmtTime(ride.elapsed)}</b></div>
      <div><span class="eyebrow">均功</span><b>${Math.round(ride.avgPower || 0)}<em>W</em></b></div>
      <div><span class="eyebrow">距离</span><b>${(ride.dist / 1000).toFixed(2)}<em>km</em></b></div>
      ${segs}
    </div>
    ${detailHtml(ride.samples, settings.ftp, { workout: rec.workout, athlete: rec.athlete })}
    <div class="actions"><button class="btn" data-act="ai-ride" title="整理成 Markdown，复制后粘贴给你的 AI 助手"><span data-icon="copy"></span>复制给 AI</button><button class="btn primary" data-act="export"><span data-icon="download"></span>导出 FIT</button><button class="btn" data-act="export-tcx">TCX</button><button class="btn" data-act="again"><span data-icon="rotate-ccw"></span>再骑一次</button></div>`;
  state.finishView = [finishHtml, ride.samples, settings.ftp, { athlete: rec.athlete }];
  showDetailDialog(...state.finishView);
  log('info', `完成：用时 ${fmtTime(ride.elapsed)}，均功 ${Math.round(ride.avgPower || 0)} W`);
  persist();
  keepAwake(false);
}

function exportRide(kind, ride = state.ride, routeId = state.route.id, opts = null) {
  if (!ride?.samples.length) { toast('还没有骑行数据', 'warn'); return; }
  // 当前骑行：按当前 FTP 与正在执行的课表；历史记录由调用方传入当时的值
  opts ||= { ftp: settings.ftp, workout: state.wk ? resolvedWorkout() : null };
  let blob;
  try {
    blob = kind === 'fit'
      ? new Blob([rideToFit(ride, opts)], { type: 'application/vnd.ant.fit' })
      : new Blob([ride.toTcx()], { type: 'application/vnd.garmin.tcx+xml' });
  } catch (e) { log('err', `导出失败：${e.message}`); toast(`导出失败：${e.message}`, 'err', 5000); return; }
  const a = document.createElement('a');
  const stamp = new Date(ride.startWall ?? Date.now()).toISOString().slice(0, 16).replace(/[-:T]/g, '');
  a.href = URL.createObjectURL(blob);
  a.download = `velorealm-${routeId.replace(/[^\w@-]/g, '_')}-${stamp}.${kind}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`已导出 ${a.download}`);
  log('info', `已导出 ${a.download}（${ride.samples.length} 个记录点）`);
}

// ---------- 意外关闭恢复 ----------
// 存档和清除排成一个队列：避免清除之后，在途的旧存档又写回来
let storeQueue = Promise.resolve(), saveErrLogged = false;
const enqueue = (fn) => { storeQueue = storeQueue.then(fn, fn); return storeQueue; };
function persist() {
  const ride = state.ride;
  if (!ride?.started) return;
  const snap = ride.snapshot();
  if (state.wk) { const wk = state.wk; snap.workout = { id: wk.workout.id, startAt: wk.startAt, done: wk.done, scale: wk.scale, adjust: wk.adjust, mode: wk.mode }; }
  enqueue(() => saveRide(snap)).catch((e) => { if (!saveErrLogged) { saveErrLogged = true; log('err', `骑行存档失败：${e.message}`); } });
}
const forget = () => enqueue(clearRide).catch(() => {});
setInterval(persist, AUTOSAVE_MS);
addEventListener('pagehide', persist);

async function boot() {
  const snap = await loadRide().catch((e) => { log('err', `读取骑行存档失败：${e.message}`); return null; });
  await loadLibrary();
  await loadIndex();
  const baseId = snap?.routeId?.split('@')[0];
  const entry = snap?.started && state.routeList.find((r) => r.id === baseId);
  if (!entry) { if (snap) forget(); await applyTodayPlan(); return; }
  state.pendingSnap = snap;
  const done = snap.finished ? '已完成，尚未导出' : `骑到 ${(snap.dist / 1000).toFixed(2)} km`;
  showDialog(`<div class="dialog-ic"><span data-icon="rotate-ccw" data-size="22"></span></div>
    <h2>发现未结束的骑行</h2>
    <p>${entry.name} · ${done}<br>用时 ${fmtTime(snap.elapsed)} · ${new Date(snap.savedAt).toLocaleString()} 保存</p>
    <div class="actions"><button class="btn primary" data-act="resume"><span data-icon="play"></span>${snap.finished ? '查看并导出' : '继续这次骑行'}</button><button class="btn" data-act="discard"><span data-icon="x"></span>放弃</button></div>`);
}

async function resumeSaved() {
  const snap = state.pendingSnap;
  state.pendingSnap = null;
  if (!snap) return;
  if (state.route?.id !== snap.routeId) {
    const [baseId, laps] = snap.routeId.split('@');
    const entry = state.routeList.find((r) => r.id === baseId);
    settings.routeId = entry.id;
    settings.laps = { ...settings.laps, [baseId]: Number(laps) || 1 };
    saveSettings();
    $('routeSel').value = entry.id;
    await loadRoute(entry);
  }
  try { state.ride = Ride.restore(state.route, snap); state.ride.autoPause = settings.autoPause; } catch (e) {
    log('err', `恢复失败：${e.message}`); toast(`恢复失败：${e.message}`, 'err', 5000); return;
  }
  settings.workout = findWorkout(snap.workout?.id, state.library) ? snap.workout.id : ''; saveSettings(); $('workoutSel').value = settings.workout;
  startWorkout(settings.workout, snap.workout?.startAt || 0, snap.workout?.done, snap.workout || {});
  Object.assign(state, { startShown: true, finishShown: snap.finished, lastSent: null, lastSentAt: 0 });
  log('info', `已恢复骑行：${(snap.dist / 1000).toFixed(2)} km，用时 ${fmtTime(snap.elapsed)}`);
  if (snap.finished) { rideMap.overview(); onFinish(); return; }
  state.paused = true;
  setIcon($('btnPause').firstElementChild, 'play');
  setCamera(settings.camera);
  keepAwake(true);
  const linked = !!state.trainer;
  showDialog(`<div class="dialog-ic"><span data-icon="pause" data-size="22"></span></div><h2>已恢复，暂停中</h2>
    <p>${linked ? '' : '先连接骑行台（或键盘模拟），再'}按 <kbd>空格</kbd> 或下方按钮继续</p>
    <div class="actions">${linked ? '' : '<button class="btn" data-act="trainer"><span data-icon="bluetooth"></span>连接骑行台</button><button class="btn" data-act="sim"><span data-icon="keyboard"></span>键盘模拟</button>'}<button class="btn primary" data-act="go"><span data-icon="play"></span>继续</button></div>`);
}

function discardSaved() {
  state.pendingSnap = null;
  forget();
  state.trainer ? readyDialog(state.trainer.kind === 'sim') : welcomeDialog();
}

// ---------- 防息屏 ----------
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (e) { log('err', `防息屏不可用：${e.message}`); }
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
  if (!state.ride?.started || state.ride.finished) return;
  state.paused = !state.paused;
  setIcon($('btnPause').firstElementChild, state.paused ? 'play' : 'pause');
  showDialog(state.paused ? '<div class="dialog-ic"><span data-icon="pause" data-size="22"></span></div><h2>已暂停</h2><p>按 <kbd>空格</kbd> 或点击播放键继续</p>' : null);
}

$('btnPause').onclick = togglePause;
$('btnExport').onclick = () => exportRide('fit');
$('btnReset').onclick = resetRide;
$('difficulty').oninput = (e) => setDifficulty(Number(e.target.value));
function riderParams() { return { riderKg: settings.riderKg, bikeKg: settings.bikeKg }; }
// 数值设置：范围钳制、保存；体重和车重立即作用于当前骑行
[['riderKg', 30, 150, 70], ['bikeKg', 3, 30, 8], ['ftp', 50, 600, 200]].forEach(([id, lo, hi, def]) => {
  $(id).value = settings[id];
  $(id).onchange = (e) => {
    const v = Math.max(lo, Math.min(hi, Number(e.target.value) || def));
    e.target.value = v;
    if (id === 'ftp') { applyFtp(v); return; }
    applyRider(id, v);
  };
});
/** 体重、车重：立即作用于当前骑行 */
function applyRider(id, v) {
  settings[id] = v;
  saveSettings();
  $(id).value = v;
  if (state.ride) Object.assign(state.ride.rider, riderParams());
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
  renderWorkout(true);
  training.refresh();
  log('info', `FTP 改为 ${v} W（${today} 起）`);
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
  if (state.ride?.started && !state.ride.finished && !confirm('修改圈数会重新开始当前骑行，继续？')) { e.target.value = settings.laps?.[id] || 1; return; }
  settings.laps = { ...settings.laps, [id]: n };
  saveSettings();
  await applyRoute();
  toast(n > 1 ? `已设为 ${n} 圈，共 ${(state.route.length / 1000).toFixed(1)} km` : '已设为 1 圈');
};

// ---------- 结构化训练（ERG） ----------
/** 课表库：内置 + 本机保存的用户课表 */
async function loadLibrary() {
  const mine = await listWorkouts().catch((e) => { log('err', `读取课表失败：${e.message}`); return []; });
  state.library = [...BUILTIN_WORKOUTS, ...mine.sort((a, b) => a.name.localeCompare(b.name, 'zh'))];
  fillWorkoutSel();
  if (state.wk) { // 正在用的课表被编辑过：按新内容重建
    const w = findWorkout(state.wk.workout.id, state.library);
    if (w && w !== state.wk.workout) { state.wk.workout = w; state.wk.tl = timeline(w, state.wk.adjust); state.wk.rev++; renderWorkout(true); }
  }
}
function fillWorkoutSel() {
  const opt = (w) => `<option value="${w.id}" title="${escapeHtml(w.note || '')}">${escapeHtml(w.name)}</option>`;
  const mine = state.library.filter((w) => !w.builtin);
  $('workoutSel').innerHTML = '<option value="">不训练（按路线坡度骑）</option>'
    + `<optgroup label="内置课表">${state.library.filter((w) => w.builtin).map(opt).join('')}</optgroup>`
    + (mine.length ? `<optgroup label="我的课表">${mine.map(opt).join('')}</optgroup>` : '');
  $('workoutSel').value = findWorkout(settings.workout, state.library) ? settings.workout : '';
}
function startWorkout(id, startAt, done = false, opt = {}) {
  const workout = findWorkout(id, state.library);
  const adjust = { ...(opt.adjust || {}) };
  state.wk = workout ? { workout, adjust, tl: timeline(workout, adjust), startAt, index: -1, done, scale: opt.scale || 1, mode: opt.mode || 'erg', rev: 0 } : null;
  state.lastSent = null; // 立即按新模式重发
  renderWorkout(true);
}
/** 选用课表（设置菜单、训练面板、当天计划共用） */
function selectWorkout(id) {
  settings.workout = findWorkout(id, state.library) ? id : ''; saveSettings();
  $('workoutSel').value = settings.workout;
  const ride = state.ride;
  startWorkout(settings.workout, ride?.started ? ride.elapsed : 0);
  const wk = state.wk;
  if (wk) log('info', `已选择训练：${wk.workout.name}（${fmtTime(wk.tl.total)}，FTP ${settings.ftp} W），${ride?.started ? '从现在开始' : '出发后开始'}`);
  else log('info', '已取消训练，恢复坡度模拟');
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
    log('info', `训练“${wk.workout.name}”完成，恢复坡度模拟`);
    toast(`训练完成：${wk.workout.name}，恢复坡度模拟`, 'ok', 5000);
  } else if (w.index !== wk.index) {
    const tgt = w.watts == null ? '自由骑' : `${w.watts} W`;
    if (wk.index >= 0 && ride.started) toast(`${w.step.label} · ${tgt} · ${fmtTime(w.step.dur)}`, 'ok', 3500);
    if (ride.started) log('info', `训练第 ${w.index + 1}/${wk.tl.steps.length} 步：${w.step.label} ${tgt}${w.pct != null ? `（${Math.round(w.pct)}% FTP）` : ''}，${fmtTime(w.step.dur)}`);
    state.lastSent = null; // 换步时立即下发（含进出自由骑时切换 ERG / 坡度）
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
    if (!r) return `<i class="free" style="flex:${s.dur};--a:20%;--b:20%" title="${escapeHtml(s.label)} · 自由骑"></i>`;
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
  }
  setText('wkScale', `${Math.round(wk.scale * 100)}%`);
  setText('wkMode', wk.mode === 'erg' ? 'ERG' : '坡度');
  $('wkMode').classList.toggle('on', wk.mode === 'erg');
  const ride = state.ride;
  const t = ride ? ride.elapsed - wk.startAt : 0;
  const w = wk.done ? { done: true } : workoutAt(wk.tl, t, settings.ftp, wk.scale);
  box.classList.toggle('done', !!w.done);
  $('wkCursor').style.left = `${Math.min(100, (Math.max(0, t) / (wk.tl.total || 1)) * 100)}%`;
  if (w.done) {
    setText('wkLeft', '已完成');
    setText('wkStep', '坡度模拟');
    setText('wkTarget', '--');
    setText('wkTargetLbl', 'W 目标');
    setText('wkNext', '');
    return;
  }
  setText('wkLeft', `剩 ${fmtTime(w.totalLeft)}`);
  setText('wkStep', `${w.index + 1}/${wk.tl.steps.length} ${w.step.label} · ${fmtTime(w.stepLeft)}`);
  setText('wkTarget', w.watts == null ? '自由' : String(w.watts));
  setText('wkTargetLbl', w.watts == null ? '按坡度骑' : wk.mode === 'erg' ? 'W 目标' : 'W 目标（自控）');
  const nw = w.next ? stepWatts(w.next, settings.ftp, wk.scale) : null;
  setText('wkNext', w.next ? `下一步 ${w.next.label} ${nw ? (nw[0] === nw[1] ? `${nw[0]} W` : `${nw[0]}→${nw[1]} W`) : '自由骑'}` : '最后一步');
}
/** 训练中调整：强度、ERG/坡度、延长、跳过 */
function adjustWorkout(kind) {
  const wk = state.wk;
  if (!wk || wk.done) return;
  const t = (state.ride?.elapsed ?? 0) - wk.startAt;
  const w = workoutAt(wk.tl, t, settings.ftp, wk.scale);
  if (kind === 'up' || kind === 'down') {
    wk.scale = Math.round(Math.max(0.5, Math.min(1.5, wk.scale + (kind === 'up' ? 0.05 : -0.05))) * 100) / 100;
    log('info', `训练强度 ${Math.round(wk.scale * 100)}%`);
  } else if (kind === 'mode') {
    wk.mode = wk.mode === 'erg' ? 'sim' : 'erg';
    toast(wk.mode === 'erg' ? 'ERG：骑行台锁定目标功率' : '坡度模式：按路线坡度给阻力，目标功率由你自己控制', 'ok', 3500);
    log('info', `训练模式：${wk.mode === 'erg' ? 'ERG' : '坡度模拟'}`);
  } else if (!w.done && kind === 'extend') {
    wk.adjust[w.index] = (wk.adjust[w.index] || 0) + 60;
    log('info', `第 ${w.index + 1} 步延长 1 分钟`);
  } else if (!w.done && kind === 'skip') {
    wk.adjust[w.index] = (wk.adjust[w.index] || 0) - Math.ceil(w.stepLeft);
    log('info', `跳过第 ${w.index + 1} 步（${w.step.label}）`);
  } else return;
  wk.tl = timeline(wk.workout, wk.adjust);
  wk.rev++;
  state.lastSent = null;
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
    toast(`今天的计划：${state.wk?.workout.name}，已选为训练`, 'ok', 4500);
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
async function copyText(text, fileName) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制，可粘贴给你的 AI 助手', 'ok', 3500);
    log('info', `已复制 AI 上下文（${text.length} 字）`);
  } catch (e) {
    // 剪贴板不可用（权限或非安全上下文）：改为下载 Markdown 文件
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`剪贴板不可用，已下载 ${fileName}`, 'warn', 4500);
    log('err', `复制失败（${e.message}），已改为下载 ${fileName}`);
  }
}
function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }

// ---------- 训练面板（计划、课表库、运动员） ----------
const training = initTraining({
  $, settings, state, saveSettings, toast, log, hydrateIcons, fmtTime, escapeHtml, stripHtml,
  loadLibrary, selectWorkout, applyFtp, applyRider, copyAi, showRecord,
  ftpChanged: () => { $('ftp').value = settings.ftp; state.lastSent = null; renderWorkout(true); },
  store: { listHistory, putWorkout, deleteWorkout, listPlans, putPlan, deletePlan },
  onPlansChanged: () => applyTodayPlan(),
  closeOthers: () => { closeMenus(); $('drawer').classList.remove('open'); $('historyDrawer').classList.remove('open'); },
});

// ---------- 导入 GPX ----------
$('btnImport').onclick = () => { closeMenus(); $('gpxFile').click(); };
$('gpxFile').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (state.ride?.started && !state.ride.finished && !confirm('导入后会切换到新路线并结束当前骑行，继续？')) return;
  toast(`正在处理 ${file.name}…`, 'ok', 2500);
  try {
    const json = await buildRouteFromGpx(await file.text(), { fallbackName: file.name.replace(/\.gpx$/i, ''), demElevation: terrariumSampler() });
    await putRoute(json);
    log('info', `已导入路线 ${json.name}：${(json.summary.length_m / 1000).toFixed(2)} km，爬升 ${Math.round(json.summary.gain_m)} m，高程来源 ${json.processing.elevation}，去尖刺 ${json.processing.spike_points} 点`);
    settings.routeId = json.id; saveSettings();
    await loadIndex();
    toast(`已导入 ${json.name} · ${(json.summary.length_m / 1000).toFixed(1)} km ↑${Math.round(json.summary.gain_m)} m（${json.processing.elevation}）`, 'ok', 5000);
  } catch (err) {
    log('err', `导入失败：${err.message}`);
    toast(`导入失败：${err.message}`, 'err', 6000);
  }
};
$('btnDelRoute').onclick = async () => {
  closeMenus();
  const entry = state.entry;
  if (!entry?.imported) return;
  const riding = state.ride?.started && !state.ride.finished;
  if (!confirm(`删除导入的路线“${entry.name}”？删除后无法恢复（已有的骑行记录保留）。${riding ? '\n当前骑行也会结束。' : ''}`)) return;
  await deleteRoute(entry.id);
  log('info', `已删除导入路线 ${entry.name}`);
  settings.routeId = null; saveSettings();
  await loadIndex();
  toast(`已删除 ${entry.name}`);
};

$('ghostOn').checked = settings.ghost;
$('ghostOn').onchange = (e) => { settings.ghost = e.target.checked; saveSettings(); loadBests(); };

// ---------- 骑行记录 ----------
/** 历史记录还原成可导出的骑行对象（toTcx / rideToFit 需要的字段） */
function recordAsRide(rec) {
  const { avgPower, ...fields } = rec; // avgPower 在 Ride 上是只读 getter，由 energyJ / moving 算出
  return Object.assign(Object.create(Ride.prototype), fields, { startWall: new Date(rec.startWall), route: { name: rec.routeName, segments: [] } });
}
async function renderHistory() {
  const box = $('historyList');
  const recs = (await listHistory().catch((e) => { log('err', `读取骑行记录失败：${e.message}`); return []; }))
    .sort((a, b) => b.startWall.localeCompare(a.startWall));
  const bestId = {};
  for (const r of recs) if (!bestId[r.routeId] || r.elapsed < bestId[r.routeId].elapsed) bestId[r.routeId] = r;
  box.innerHTML = recs.length ? recs.map((r) => `<div class="h-item" data-id="${encodeURIComponent(r.id)}">
      <div class="h-title">${bestId[r.routeId] === r ? '<span class="h-pb" title="个人最好"><span data-icon="trophy" data-size="14"></span></span>' : ''}${r.routeName}</div>
      <div class="h-acts"><button class="icon-btn" data-h="view" title="查看统计与曲线"><span data-icon="activity" data-size="14"></span></button><button class="icon-btn" data-h="fit" title="导出 FIT">FIT</button><button class="icon-btn" data-h="tcx" title="导出 TCX">TCX</button><button class="icon-btn" data-h="del" title="删除这条记录"><span data-icon="trash" data-size="14"></span></button></div>
      <div class="h-meta">${new Date(r.startWall).toLocaleString()} · ${fmtTime(r.elapsed)} · ${(r.dist / 1000).toFixed(2)} km · 均功 ${Math.round(r.avgPower || 0)} W · 爬升 ${Math.round(r.gain)} m${r.workout ? ` · <span class="h-wk">${escapeHtml(r.workout.name)}</span>` : ''}</div>
    </div>`).join('') : '<div class="empty">还没有完成过的骑行。骑完一条路线后会自动保存在这里（只存在本机浏览器）。</div>';
  hydrateIcons(box);
  box.onclick = async (e) => {
    const btn = e.target.closest('[data-h]');
    if (!btn) return;
    const id = decodeURIComponent(btn.closest('.h-item').dataset.id);
    const rec = recs.find((r) => r.id === id);
    if (btn.dataset.h === 'view') { $('historyDrawer').classList.remove('open'); showRecord(rec); }
    else if (btn.dataset.h === 'del') {
      if (!confirm(`删除 ${rec.routeName}（${new Date(rec.startWall).toLocaleString()}）这条记录？删除后无法恢复。`)) return;
      await deleteHistory(id);
      log('info', `已删除骑行记录：${rec.routeName} ${rec.startWall}`);
      renderHistory();
      training.refresh();
      if (state.route && rec.routeId === routeKey()) loadBests();
    } else exportRide(btn.dataset.h, recordAsRide(rec), rec.routeId, { ftp: rec.ftp, workout: rec.workout });
  };
}
$('btnHistory').onclick = () => { closeMenus(); $('drawer').classList.remove('open'); training.close(); renderHistory(); $('historyDrawer').classList.add('open'); };
$('btnHistoryClose').onclick = () => $('historyDrawer').classList.remove('open');

$('autoPause').checked = settings.autoPause;
$('autoPause').onchange = (e) => { settings.autoPause = e.target.checked; saveSettings(); if (state.ride) state.ride.autoPause = settings.autoPause; };
addEventListener('keydown', (e) => { // 捕获阶段，避免被地图拦截方向键
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  const sim = state.trainer?.kind === 'sim' ? state.trainer : null;
  if (e.key === 'ArrowUp' && sim) { sim.adjust(e.shiftKey ? 50 : 10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'ArrowDown' && sim) { sim.adjust(e.shiftKey ? -50 : -10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === '0' && sim) sim.targetWatts = 0;
  else if (e.key === ' ') { togglePause(); e.preventDefault(); }
  else if (e.key === '-') setDifficulty(settings.difficulty - 10);
  else if (e.key === '=') setDifficulty(settings.difficulty + 10);
  else if (e.key === '[') adjustWorkout('down');
  else if (e.key === ']') adjustWorkout('up');
  else if (e.key === 'Escape') { closeMenus(); $('drawer').classList.remove('open'); $('historyDrawer').classList.remove('open'); training.close(); }
}, true);

hydrateIcons();
setDifficulty(settings.difficulty);
setDescent(settings.descent);
boot();
requestAnimationFrame(frame);
window.__velorealm = { state, rideMap, profile }; // 调试用
