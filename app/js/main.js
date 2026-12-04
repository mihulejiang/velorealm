import { FtmsTrainer, HeartRateMonitor, SimulatedTrainer, bluetoothAvailable } from './devices.js';
import { Route, Ride, trainerGrade, powerZone, isLoopRoute, repeatRouteJson, POWER_ZONES } from './ride.js';
import { rideStats, BEST_WINDOWS } from './stats.js';
import { drawRideChart } from './ride-chart.js';
import { RideMap, BASEMAPS, gradeColor } from './map3d.js';
import { Profile } from './profile.js';
import { icon } from './icons.js';
import { saveRide, loadRide, clearRide, putHistory, listHistory, historyForRoute, deleteHistory, putRoute, listRoutes, deleteRoute } from './store.js';
import { buildRouteFromGpx, terrariumSampler } from './route-build.js';
import { WORKOUTS, findWorkout, timeline, workoutAt } from './workout.js';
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
  ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

const state = {
  route: null, ride: null, trainer: null, hr: null, paused: false,
  lastDataAt: 0, lastSent: null, lastSentAt: 0, sending: false, cumGain: [],
  lastPhysicsAt: performance.now(), startShown: false, finishShown: false,
  routeList: [], pendingSnap: null,
  pb: { best: null, seg: {} }, ghost: null, viewRec: null, finishView: null,
  wk: null, // 进行中的训练：{ workout, tl, startAt（开始时的骑行用时）, index, done }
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
    <p>${(state.route.length / 1000).toFixed(1)} km · 爬升 ${Math.round(state.cumGain.at(-1))} m<br>连接骑行台后开始踩踏即出发</p>
    <div class="actions"><button class="btn primary" data-act="trainer"><span data-icon="bluetooth"></span>连接骑行台</button><button class="btn" data-act="sim"><span data-icon="keyboard"></span>键盘模拟</button></div>`);
}
function readyDialog(sim) {
  showDialog(`<div class="dialog-ic"><span data-icon="zap" data-size="22"></span></div><h2>准备出发</h2>
    <p>开始踩踏即出发${sim ? '<br><kbd>↑</kbd> <kbd>↓</kbd> 调功率，<kbd>Shift</kbd> 每次 ±50 W，<kbd>0</kbd> 停止踩踏' : ''}</p>`);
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
  else if (act === 'rec-fit' || act === 'rec-tcx') exportRide(act.slice(4), recordAsRide(state.viewRec), state.viewRec.routeId);
  else if (act === 'close') restoreDialog();
});

// ---------- 骑行统计与曲线（完成页、历史详情共用） ----------
const fmtW = (w) => (w == null ? '--' : String(Math.round(w)));
const WIN_LABEL = { 5: '5 秒', 60: '1 分钟', 300: '5 分钟', 1200: '20 分钟' };
function detailHtml(samples, ftp) {
  const st = rideStats(samples, ftp);
  const cell = (label, value, unit = '') => `<div><span class="eyebrow">${label}</span><b>${value}${unit && value !== '--' ? `<em>${unit}</em>` : ''}</b></div>`;
  const zoneTotal = st.zones.reduce((a, b) => a + b, 0) || 1;
  const zones = POWER_ZONES.map((z, i) => ({ ...z, sec: st.zones[i] })).filter((z) => z.sec > 0);
  return `<div class="detail">
    <div class="stats compact">
      ${cell('标准化功率 NP', fmtW(st.np), 'W')}${cell('强度 IF', st.if == null ? '--' : st.if.toFixed(2))}${cell('训练负荷 TSS', fmtW(st.tss))}${cell('最大功率', fmtW(st.maxPower), 'W')}
      ${BEST_WINDOWS.map((w) => cell(`最佳 ${WIN_LABEL[w]}`, fmtW(st.best[w]), 'W')).join('')}
      ${cell('平均心率', fmtW(st.avgHr), 'bpm')}${cell('最高心率', fmtW(st.maxHr), 'bpm')}${cell('平均踏频', fmtW(st.avgCadence), 'rpm')}${cell('最高速度', st.maxSpeedKmh.toFixed(1), 'km/h')}
    </div>
    <div class="zone-dist" title="各功率区间用时（FTP ${ftp} W，0 W 计入 Z1）">
      <div class="zone-bar">${zones.map((z) => `<i style="flex:${z.sec};background:${z.color}" title="Z${z.z} ${z.name} ${fmtTime(z.sec)}"></i>`).join('')}</div>
      <div class="zone-legend">${zones.map((z) => `<span><i style="background:${z.color}"></i>Z${z.z} ${fmtTime(z.sec)} · ${Math.round((z.sec / zoneTotal) * 100)}%</span>`).join('')}</div>
    </div>
    <canvas class="ride-chart" id="rideChart"></canvas>
    <p class="detail-note">按 FTP ${ftp} W 计算 · 做功 ${Math.round(st.workKj)} kJ · 移动 ${fmtTime(st.seconds)}</p>
  </div>`;
}
function showDetailDialog(html, samples, ftp) {
  showDialog(html, { wide: true });
  drawRideChart($('rideChart'), samples, ftp);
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
    ${detailHtml(rec.samples, ftp)}
    <div class="actions"><button class="btn primary" data-act="rec-fit"><span data-icon="download"></span>导出 FIT</button><button class="btn" data-act="rec-tcx">TCX</button><button class="btn" data-act="close"><span data-icon="x"></span>关闭</button></div>`, rec.samples, ftp);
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
$('btnLog').onclick = () => { closeMenus(); $('historyDrawer').classList.remove('open'); $('drawer').classList.add('open'); };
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
  if (w && !w.done) {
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
  putHistory(rec).then(loadBests).catch((e) => { log('err', `保存骑行记录失败：${e.message}`); toast(`保存骑行记录失败：${e.message}`, 'err', 5000); });
  const finishHtml = `<div class="dialog-ic"><span data-icon="${prev && ride.elapsed < prev.elapsed ? 'trophy' : 'flag'}" data-size="22"></span></div>
    <h2>完成 ${state.route.name}</h2><p>${verdict}<br>${new Date().toLocaleString()}</p>
    <div class="stats">
      <div><span class="eyebrow">用时</span><b>${fmtTime(ride.elapsed)}</b></div>
      <div><span class="eyebrow">均功</span><b>${Math.round(ride.avgPower || 0)}<em>W</em></b></div>
      <div><span class="eyebrow">距离</span><b>${(ride.dist / 1000).toFixed(2)}<em>km</em></b></div>
      ${segs}
    </div>
    ${detailHtml(ride.samples, settings.ftp)}
    <div class="actions"><button class="btn primary" data-act="export"><span data-icon="download"></span>导出 FIT</button><button class="btn" data-act="export-tcx">TCX</button><button class="btn" data-act="again"><span data-icon="rotate-ccw"></span>再骑一次</button></div>`;
  state.finishView = [finishHtml, ride.samples, settings.ftp];
  showDetailDialog(...state.finishView);
  log('info', `完成：用时 ${fmtTime(ride.elapsed)}，均功 ${Math.round(ride.avgPower || 0)} W`);
  persist();
  keepAwake(false);
}

function exportRide(kind, ride = state.ride, routeId = state.route.id) {
  if (!ride?.samples.length) { toast('还没有骑行数据', 'warn'); return; }
  let blob;
  try {
    blob = kind === 'fit'
      ? new Blob([rideToFit(ride)], { type: 'application/vnd.ant.fit' })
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
  if (state.wk) snap.workout = { id: state.wk.workout.id, startAt: state.wk.startAt, done: state.wk.done };
  enqueue(() => saveRide(snap)).catch((e) => { if (!saveErrLogged) { saveErrLogged = true; log('err', `骑行存档失败：${e.message}`); } });
}
const forget = () => enqueue(clearRide).catch(() => {});
setInterval(persist, AUTOSAVE_MS);
addEventListener('pagehide', persist);

async function boot() {
  const snap = await loadRide().catch((e) => { log('err', `读取骑行存档失败：${e.message}`); return null; });
  await loadIndex();
  const baseId = snap?.routeId?.split('@')[0];
  const entry = snap?.started && state.routeList.find((r) => r.id === baseId);
  if (!entry) { if (snap) forget(); return; }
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
  settings.workout = snap.workout?.id || ''; saveSettings(); $('workoutSel').value = settings.workout;
  startWorkout(settings.workout, snap.workout?.startAt || 0, snap.workout?.done);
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
    settings[id] = Math.max(lo, Math.min(hi, Number(e.target.value) || def));
    e.target.value = settings[id];
    saveSettings();
    if (state.ride) Object.assign(state.ride.rider, riderParams());
  };
});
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
function startWorkout(id, startAt, done = false) {
  const workout = findWorkout(id);
  state.wk = workout ? { workout, tl: timeline(workout), startAt, index: -1, done } : null;
  state.lastSent = null; // 立即按新模式重发
  renderWorkout(true);
}
function workoutStatus() {
  const wk = state.wk, ride = state.ride;
  if (!wk || !ride || wk.done) return wk ? { done: true } : null;
  const w = workoutAt(wk.tl, ride.elapsed - wk.startAt, settings.ftp);
  if (w.done) {
    wk.done = true;
    state.lastSent = null;
    log('info', `训练“${wk.workout.name}”完成，恢复坡度模拟`);
    toast(`训练完成：${wk.workout.name}，恢复坡度模拟`, 'ok', 5000);
  } else if (w.index !== wk.index) {
    if (wk.index >= 0) toast(`${w.step.label} · ${w.watts} W · ${fmtTime(w.step.dur)}`, 'ok', 3500);
    log('info', `训练第 ${w.index + 1}/${wk.tl.steps.length} 步：${w.step.label} ${w.watts} W（${Math.round(w.pct)}% FTP），${fmtTime(w.step.dur)}`);
    wk.index = w.index;
  }
  return w;
}
function renderWorkout(rebuild = false) {
  const wk = state.wk, box = $('wkBox');
  box.classList.toggle('show', !!wk);
  if (!wk) return;
  if (rebuild || !box.dataset.id || box.dataset.id !== wk.workout.id) {
    box.dataset.id = wk.workout.id;
    $('wkName').textContent = wk.workout.name;
    const max = Math.max(...wk.tl.steps.map((s) => s.pct ?? Math.max(s.from, s.to)));
    $('wkStrip').innerHTML = wk.tl.steps.map((s) => {
      const a = s.pct ?? s.from, b = s.pct ?? s.to, zc = powerZone((Math.max(a, b) / 100) * settings.ftp, settings.ftp)?.color ?? '#9ca3af';
      return `<i style="flex:${s.dur};--a:${(a / max) * 100}%;--b:${(b / max) * 100}%;background:${zc}"></i>`;
    }).join('') + '<b id="wkCursor"></b>';
  }
  const ride = state.ride;
  const t = ride ? ride.elapsed - wk.startAt : 0;
  const w = wk.done ? { done: true } : workoutAt(wk.tl, t, settings.ftp);
  box.classList.toggle('done', !!w.done);
  $('wkCursor').style.left = `${Math.min(100, (Math.max(0, t) / wk.tl.total) * 100)}%`;
  if (w.done) {
    setText('wkLeft', '已完成');
    setText('wkStep', '坡度模拟');
    setText('wkTarget', '--');
    setText('wkNext', '');
    return;
  }
  setText('wkLeft', `剩 ${fmtTime(w.totalLeft)}`);
  setText('wkStep', `${w.index + 1}/${wk.tl.steps.length} ${w.step.label} · ${fmtTime(w.stepLeft)}`);
  setText('wkTarget', String(w.watts));
  setText('wkNext', w.next ? `下一步 ${w.next.label} ${Math.round(((w.next.pct ?? w.next.from) / 100) * settings.ftp)} W` : '最后一步');
}
$('workoutSel').innerHTML = '<option value="">不训练（按路线坡度骑）</option>'
  + WORKOUTS.map((w) => `<option value="${w.id}" title="${w.note}">${w.name}</option>`).join('');
$('workoutSel').value = findWorkout(settings.workout) ? settings.workout : '';
$('workoutSel').onchange = (e) => {
  settings.workout = e.target.value; saveSettings();
  const ride = state.ride;
  startWorkout(settings.workout, ride?.started ? ride.elapsed : 0);
  const wk = state.wk;
  if (wk) log('info', `已选择训练：${wk.workout.name}（${fmtTime(wk.tl.total)}，FTP ${settings.ftp} W），${ride?.started ? '从现在开始' : '出发后开始'}`);
  else log('info', '已取消训练，恢复坡度模拟');
};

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
      <div class="h-meta">${new Date(r.startWall).toLocaleString()} · ${fmtTime(r.elapsed)} · ${(r.dist / 1000).toFixed(2)} km · 均功 ${Math.round(r.avgPower || 0)} W · 爬升 ${Math.round(r.gain)} m</div>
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
      if (state.route && rec.routeId === routeKey()) loadBests();
    } else exportRide(btn.dataset.h, recordAsRide(rec), rec.routeId);
  };
}
$('btnHistory').onclick = () => { closeMenus(); $('drawer').classList.remove('open'); renderHistory(); $('historyDrawer').classList.add('open'); };
$('btnHistoryClose').onclick = () => $('historyDrawer').classList.remove('open');

$('autoPause').checked = settings.autoPause;
$('autoPause').onchange = (e) => { settings.autoPause = e.target.checked; saveSettings(); if (state.ride) state.ride.autoPause = settings.autoPause; };
addEventListener('keydown', (e) => { // 捕获阶段，避免被地图拦截方向键
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const sim = state.trainer?.kind === 'sim' ? state.trainer : null;
  if (e.key === 'ArrowUp' && sim) { sim.adjust(e.shiftKey ? 50 : 10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'ArrowDown' && sim) { sim.adjust(e.shiftKey ? -50 : -10); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === '0' && sim) sim.targetWatts = 0;
  else if (e.key === ' ') { togglePause(); e.preventDefault(); }
  else if (e.key === '-') setDifficulty(settings.difficulty - 10);
  else if (e.key === '=') setDifficulty(settings.difficulty + 10);
  else if (e.key === 'Escape') { closeMenus(); $('drawer').classList.remove('open'); $('historyDrawer').classList.remove('open'); }
}, true);

hydrateIcons();
setDifficulty(settings.difficulty);
setDescent(settings.descent);
boot();
requestAnimationFrame(frame);
window.__velorealm = { state, rideMap, profile }; // 调试用
