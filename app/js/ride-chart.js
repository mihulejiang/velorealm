// 骑行曲线：功率（按区间着色、10 s 平滑，虚线为 FTP，白线为课表目标）、心率、速度，以及可选的 W′bal 分道，共用时间轴；悬停显示读数。
// 另有功率曲线图（对数时间轴）。
import { powerZone } from './ride.js';
import { t } from './i18n.js';
import { speedVal, speedUnit, fmtSpeed } from './units.js';

const LANES = [
  { key: 'power', label: t`功率`, unit: 'W', color: '#5b9bff', smooth: 10 },
  { key: 'hr', label: t`心率`, unit: 'bpm', color: '#e24b4a', smooth: 3 },
  { key: 'cadence', label: t`踏频`, unit: 'rpm', color: '#b783fa', smooth: 3 },
  { key: 'speed', label: t`速度`, color: '#378add', smooth: 3 }, // 单位与换算系数随公制/英制在绘制时确定
];

function smooth(v, win) {
  const out = [];
  let sum = 0, n = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] != null) { sum += v[i]; n++; }
    if (i >= win && v[i - win] != null) { sum -= v[i - win]; n--; }
    out.push(n ? sum / n : null);
  }
  return out;
}

const fmtMin = (s) => `${Math.floor(s / 60)}′`;

export function drawRideChart(canvas, samples, ftp, { wbal = null } = {}) {
  const lanes = LANES.map((l) => {
    const scale = l.key === 'speed' ? speedVal(3.6) : 1; // 记录点速度为 m/s
    const unit = l.key === 'speed' ? speedUnit() : l.unit;
    const raw = samples.map((s) => (s[l.key] > 0 ? s[l.key] * scale : l.key === 'hr' ? null : 0));
    const v = smooth(raw, l.smooth);
    let max = 0, min = Infinity;
    for (const x of v) if (x != null) { min = Math.min(min, x); max = Math.max(max, x); }
    return { ...l, unit, v, max, min };
  }).filter((l) => l.max > 0);
  if (wbal) lanes.push({ key: 'wbal', label: 'W′bal', unit: 'kJ', color: '#ef9f27', v: wbal.series.map((j) => j / 1000), max: wbal.wPrimeJ / 1000, lo: Math.min(0, wbal.min / 1000) });
  const target = samples.some((s) => s.tw != null) ? samples.map((s) => s.tw ?? null) : null;
  const n = samples.length;
  const draw = (hoverX = null) => {
    const dpr = devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    c.font = '500 10px "Inter Variable", "PingFang SC", sans-serif';
    if (n < 2 || !lanes.length) { c.fillStyle = 'rgba(208,206,198,.6)'; c.fillText(t`数据太少，无法绘制曲线`, 8, H / 2); return; }
    const pad = { l: 6, r: 6, t: 4, b: 16 }, gap = 6;
    const laneH = (H - pad.t - pad.b - gap * (lanes.length - 1)) / lanes.length;
    const X = (i) => pad.l + (i / (n - 1)) * (W - pad.l - pad.r);
    lanes.forEach((l, k) => {
      const top = pad.t + k * (laneH + gap), base = top + laneH;
      const hi = l.key === 'power' ? Math.max(l.max, ftp || 0) * 1.08 : l.max * 1.08;
      const lo = l.key === 'power' ? 0 : l.lo ?? l.min * 0.92;
      const Y = (x) => base - ((x - lo) / (hi - lo || 1)) * laneH;
      c.fillStyle = 'rgba(255,255,255,.03)'; c.fillRect(pad.l, top, W - pad.l - pad.r, laneH);
      if (l.key === 'power') {
        // 每列按区间着色
        const step = Math.max(1, Math.floor(n / (W - pad.l - pad.r)));
        for (let i = 0; i < n - 1; i += step) {
          const x = l.v[i] ?? 0;
          c.fillStyle = powerZone(x, ftp)?.color ?? 'rgba(156,163,175,.6)';
          c.globalAlpha = 0.75;
          c.fillRect(X(i), Y(x), Math.max(1, X(i + step) - X(i)) + 0.3, base - Y(x));
        }
        c.globalAlpha = 1;
        if (ftp > 0) {
          c.strokeStyle = 'rgba(255,255,255,.45)'; c.setLineDash([3, 3]); c.lineWidth = 1;
          c.beginPath(); c.moveTo(pad.l, Math.round(Y(ftp)) + 0.5); c.lineTo(W - pad.r, Math.round(Y(ftp)) + 0.5); c.stroke(); c.setLineDash([]);
        }
        if (target) { // 课表目标：阶梯白线（自由骑处断开）
          c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 1.2; c.beginPath();
          let pen = false;
          target.forEach((x, i) => { if (x == null) { pen = false; return; } pen ? c.lineTo(X(i), Y(x)) : c.moveTo(X(i), Y(x)); pen = true; });
          c.stroke();
        }
      } else {
        c.strokeStyle = l.color; c.lineWidth = 1.4; c.beginPath();
        let pen = false;
        l.v.forEach((x, i) => { if (x == null) { pen = false; return; } pen ? c.lineTo(X(i), Y(x)) : c.moveTo(X(i), Y(x)); pen = true; });
        c.stroke();
      }
      const label = l.key === 'wbal' ? t`W′bal 最低 ${(wbal.min / 1000).toFixed(1)} / ${l.max.toFixed(1)} kJ` : t`${l.label} 最高 ${Math.round(l.max)} ${l.unit}`;
      c.fillStyle = 'rgba(35,35,32,.82)'; // 标签垫底，避免压在曲线上看不清
      c.fillRect(pad.l, top, c.measureText(label).width + 10, 16);
      c.fillStyle = 'rgba(208,206,198,.9)';
      c.fillText(label, pad.l + 5, top + 11);
    });
    // 时间轴
    c.fillStyle = 'rgba(208,206,198,.55)';
    const minStep = [1, 2, 5, 10, 15, 30, 60].find((m) => (m * 60 / n) * (W - pad.l - pad.r) >= 40) ?? 60;
    for (let sec = 0; sec < n; sec += minStep * 60) c.fillText(fmtMin(sec), Math.min(X(sec), W - 24), H - 4);
    if (hoverX != null) {
      const i = Math.max(0, Math.min(n - 1, Math.round(((hoverX - pad.l) / (W - pad.l - pad.r)) * (n - 1))));
      c.strokeStyle = 'rgba(255,255,255,.6)'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(Math.round(X(i)) + 0.5, pad.t); c.lineTo(Math.round(X(i)) + 0.5, H - pad.b); c.stroke();
      const s = samples[i];
      const tgt = s.tw != null ? t` (目标 ${s.tw})` : '';
      const wb = wbal ? ` · W′ ${(wbal.series[i] / 1000).toFixed(1)} kJ` : '';
      const txt = `${Math.floor(s.t / 60)}:${String(s.t % 60).padStart(2, '0')}  ${Math.round(s.power || 0)} W${tgt}${s.hr ? ` · ${s.hr} bpm` : ''}${s.cadence ? ` · ${s.cadence} rpm` : ''} · ${fmtSpeed((s.speed || 0) * 3.6)} ${speedUnit()}${wb}`;
      const tw = c.measureText(txt).width + 10, tx = Math.min(Math.max(X(i) - tw / 2, 0), W - tw);
      c.fillStyle = 'rgba(17,19,17,.85)'; c.fillRect(tx, H - pad.b - 16, tw, 15);
      c.fillStyle = '#f1efe8'; c.fillText(txt, tx + 5, H - pad.b - 5);
    }
  };
  draw();
  canvas.onpointermove = (e) => draw(e.offsetX);
  canvas.onpointerleave = () => draw();
}

const fmtDur = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${+(s / 3600).toFixed(1)}h`);

/** 功率曲线：对数时间轴，可选历史最佳曲线叠层对比，悬停显示该时长的最佳均功 */
export function drawPowerCurve(canvas, curve, ftp, { compareCurve = null, compareLabel = t`历史最佳`, mainLabel = t`本次` } = {}) {
  const pts = (curve || []).filter((p) => p.watts != null);
  const cmpPts = (compareCurve || []).filter((p) => p.watts != null);
  const cmpBySec = new Map(cmpPts.map((p) => [p.sec, p.watts]));
  const draw = (hoverX = null) => {
    const dpr = devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    c.font = '500 10px "Inter Variable", "PingFang SC", sans-serif';
    if (pts.length < 2) { c.fillStyle = 'rgba(208,206,198,.6)'; c.fillText(t`数据太少，无法绘制功率曲线`, 8, H / 2); return; }
    const pad = { l: 34, r: 8, t: 8, b: 16 };
    const minSec = Math.min(pts[0].sec, cmpPts[0]?.sec ?? pts[0].sec);
    const maxSec = Math.max(pts.at(-1).sec, cmpPts.at(-1)?.sec ?? pts.at(-1).sec);
    const lx0 = Math.log(minSec), lx1 = Math.log(maxSec);
    const X = (sec) => pad.l + ((Math.log(sec) - lx0) / (lx1 - lx0 || 1)) * (W - pad.l - pad.r);
    const maxMain = Math.max(...pts.map((p) => p.watts));
    const maxCmp = cmpPts.length ? Math.max(...cmpPts.map((p) => p.watts)) : 0;
    const hi = Math.max(maxMain, maxCmp, ftp || 0) * 1.08;
    const Y = (w) => H - pad.b - (w / (hi || 1)) * (H - pad.t - pad.b);
    c.fillStyle = 'rgba(255,255,255,.03)'; c.fillRect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b);
    c.fillStyle = 'rgba(208,206,198,.55)'; c.strokeStyle = 'rgba(255,255,255,.06)'; c.lineWidth = 1;
    for (const w of [0.25, 0.5, 0.75, 1].map((k) => Math.round((hi * k) / 50) * 50)) {
      c.beginPath(); c.moveTo(pad.l, Math.round(Y(w)) + 0.5); c.lineTo(W - pad.r, Math.round(Y(w)) + 0.5); c.stroke();
      c.fillText(String(w), 2, Y(w) + 3);
    }
    for (const sec of [5, 30, 60, 300, 1200, 3600, 7200]) if (sec >= minSec && sec <= maxSec) c.fillText(fmtDur(sec), Math.min(X(sec) - 6, W - 22), H - 4);
    if (ftp > 0) {
      c.strokeStyle = 'rgba(255,255,255,.45)'; c.setLineDash([3, 3]);
      c.beginPath(); c.moveTo(pad.l, Math.round(Y(ftp)) + 0.5); c.lineTo(W - pad.r, Math.round(Y(ftp)) + 0.5); c.stroke(); c.setLineDash([]);
    }
    if (cmpPts.length >= 2) {
      c.strokeStyle = 'rgba(239,159,39,.75)'; c.lineWidth = 1.5; c.setLineDash([4, 3]); c.beginPath();
      cmpPts.forEach((p, i) => (i ? c.lineTo(X(p.sec), Y(p.watts)) : c.moveTo(X(p.sec), Y(p.watts))));
      c.stroke(); c.setLineDash([]);
    }
    c.strokeStyle = '#5b9bff'; c.lineWidth = 2; c.beginPath();
    pts.forEach((p, i) => (i ? c.lineTo(X(p.sec), Y(p.watts)) : c.moveTo(X(p.sec), Y(p.watts))));
    c.stroke();
    const legendTxt = cmpPts.length >= 2 ? t`功率曲线（${mainLabel} / 虚线 ${compareLabel}）` : t`功率曲线（${mainLabel}）`;
    c.fillStyle = 'rgba(35,35,32,.82)'; c.fillRect(pad.l, pad.t, c.measureText(legendTxt).width + 10, 16);
    c.fillStyle = 'rgba(208,206,198,.9)'; c.fillText(legendTxt, pad.l + 5, pad.t + 11);
    if (hoverX != null) {
      let best = pts[0];
      for (const p of pts) if (Math.abs(X(p.sec) - hoverX) < Math.abs(X(best.sec) - hoverX)) best = p;
      const x = X(best.sec), y = Y(best.watts);
      c.fillStyle = '#fff'; c.beginPath(); c.arc(x, y, 3.5, 0, Math.PI * 2); c.fill();
      const cmpW = cmpBySec.get(best.sec);
      const cmpPart = cmpW != null ? ` · ${compareLabel} ${Math.round(cmpW)} W` : '';
      const txt = `${fmtDur(best.sec)}  ${Math.round(best.watts)} W${ftp > 0 ? ` (${Math.round((best.watts / ftp) * 100)}%)` : ''}${cmpPart}`;
      const tw = c.measureText(txt).width + 10, tx = Math.min(Math.max(x - tw / 2, 0), W - tw);
      c.fillStyle = 'rgba(17,19,17,.85)'; c.fillRect(tx, Math.max(pad.t, y - 22), tw, 15);
      c.fillStyle = '#f1efe8'; c.fillText(txt, tx + 5, Math.max(pad.t, y - 22) + 11);
    }
  };
  draw();
  canvas.onpointermove = (e) => draw(e.offsetX);
  canvas.onpointerleave = () => draw();
}
