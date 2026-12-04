// 骑行曲线：功率（按区间着色、10 s 平滑，虚线为 FTP）、心率、速度三条分道，共用时间轴；悬停显示读数。
import { powerZone } from './ride.js';

const LANES = [
  { key: 'power', label: '功率', unit: 'W', color: '#5dcaa5', smooth: 10 },
  { key: 'hr', label: '心率', unit: 'bpm', color: '#e24b4a', smooth: 3 },
  { key: 'speed', label: '速度', unit: 'km/h', color: '#378add', smooth: 3, scale: 3.6 },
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

export function drawRideChart(canvas, samples, ftp) {
  const lanes = LANES.map((l) => {
    const raw = samples.map((s) => (s[l.key] > 0 ? s[l.key] * (l.scale || 1) : l.key === 'hr' ? null : 0));
    const v = smooth(raw, l.smooth);
    const max = Math.max(0, ...v.filter((x) => x != null));
    return { ...l, v, max };
  }).filter((l) => l.max > 0);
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
    if (n < 2 || !lanes.length) { c.fillStyle = 'rgba(208,206,198,.6)'; c.fillText('数据太少，无法绘制曲线', 8, H / 2); return; }
    const pad = { l: 6, r: 6, t: 4, b: 16 }, gap = 6;
    const laneH = (H - pad.t - pad.b - gap * (lanes.length - 1)) / lanes.length;
    const X = (i) => pad.l + (i / (n - 1)) * (W - pad.l - pad.r);
    lanes.forEach((l, k) => {
      const top = pad.t + k * (laneH + gap), base = top + laneH;
      const hi = l.key === 'power' ? Math.max(l.max, ftp || 0) * 1.08 : l.max * 1.08;
      const lo = l.key === 'power' ? 0 : Math.min(...l.v.filter((x) => x != null)) * 0.92;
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
      } else {
        c.strokeStyle = l.color; c.lineWidth = 1.4; c.beginPath();
        let pen = false;
        l.v.forEach((x, i) => { if (x == null) { pen = false; return; } pen ? c.lineTo(X(i), Y(x)) : c.moveTo(X(i), Y(x)); pen = true; });
        c.stroke();
      }
      const label = `${l.label} 最高 ${Math.round(l.max)} ${l.unit}`;
      c.fillStyle = 'rgba(35,35,32,.82)'; // 标签垫底，避免压在曲线上看不清
      c.fillRect(pad.l, top, c.measureText(label).width + 10, 16);
      c.fillStyle = 'rgba(208,206,198,.9)';
      c.fillText(label, pad.l + 5, top + 11);
    });
    // 时间轴
    c.fillStyle = 'rgba(208,206,198,.55)';
    const minStep = [1, 2, 5, 10, 15, 30, 60].find((m) => (m * 60 / n) * (W - pad.l - pad.r) >= 40) ?? 60;
    for (let t = 0; t < n; t += minStep * 60) c.fillText(fmtMin(t), Math.min(X(t), W - 24), H - 4);
    if (hoverX != null) {
      const i = Math.max(0, Math.min(n - 1, Math.round(((hoverX - pad.l) / (W - pad.l - pad.r)) * (n - 1))));
      c.strokeStyle = 'rgba(255,255,255,.6)'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(Math.round(X(i)) + 0.5, pad.t); c.lineTo(Math.round(X(i)) + 0.5, H - pad.b); c.stroke();
      const s = samples[i];
      const txt = `${Math.floor(s.t / 60)}:${String(s.t % 60).padStart(2, '0')}  ${Math.round(s.power || 0)} W${s.hr ? ` · ${s.hr} bpm` : ''} · ${((s.speed || 0) * 3.6).toFixed(1)} km/h`;
      const tw = c.measureText(txt).width + 10, tx = Math.min(Math.max(X(i) - tw / 2, 0), W - tw);
      c.fillStyle = 'rgba(17,19,17,.85)'; c.fillRect(tx, H - pad.b - 16, tw, 15);
      c.fillStyle = '#f1efe8'; c.fillText(txt, tx + 5, H - pad.b - 5);
    }
  };
  draw();
  canvas.onpointermove = (e) => draw(e.offsetX);
  canvas.onpointerleave = () => draw();
}
