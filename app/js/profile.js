// 海拔剖面：整条路线按坡度着色，已骑部分压暗，骑手位置逐帧平滑，悬停显示读数。
import { gradeColor } from './map3d.js';
import { distUnit, distUnitMeters, eleVal, fmtDistU, fmtEleU } from './units.js';

export class Profile {
  constructor(canvas, tip, onPreview) {
    this.cv = canvas;
    this.onPreview = onPreview;
    this.baseLayer = canvas.ownerDocument.createElement('canvas');
    this.tip = tip;
    this.route = null;
    this.dist = 0;
    this.hoverX = null;
    this.dirty = true;
    canvas.addEventListener('pointermove', (e) => { this.hoverX = e.offsetX; this.dirty = true; });
    const leave = () => {
      this.hoverX = null;
      this.dirty = true;
      this.hidePreview();
    };
    canvas.addEventListener('pointerleave', leave);
    canvas.addEventListener('pointercancel', leave);
    new ResizeObserver(() => { this.dirty = true; }).observe(canvas);
  }

  hidePreview() {
    if (this.previewD == null) return;
    this.previewD = null;
    this.tip.classList.remove('show');
    this.onPreview?.(null);
  }

  setRoute(route) {
    this.route = route;
    this.hoverX = null;
    this.hidePreview();
    this.baseLayer.width = 0;
    let lo = Infinity, hi = -Infinity;
    for (const e of route.ele) { lo = Math.min(lo, e); hi = Math.max(hi, e); }
    const span = hi - lo || 1;
    this.lo = lo - span * 0.12;
    this.hi = hi + span * 0.08;
    this.dirty = true;
  }

  setGhost(d) {
    if (d == null ? this.ghost != null : Math.abs(d - (this.ghost ?? -1e9)) > 0.5) { this.ghost = d; this.dirty = true; }
  }

  setDist(d) {
    if (Math.abs(d - this.dist) > 0.5) { this.dist = d; this.dirty = true; }
  }

  draw() {
    const r = this.route;
    if (!r || !this.dirty) return;
    this.dirty = false;
    const dpr = devicePixelRatio || 1;
    const W = this.cv.clientWidth, H = this.cv.clientHeight;
    if (!W || !H) return;
    if (this.cv.width !== Math.round(W * dpr) || this.cv.height !== Math.round(H * dpr)) {
      this.cv.width = Math.round(W * dpr); this.cv.height = Math.round(H * dpr);
    }
    const c = this.cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const pad = { l: 36, r: 8, t: 10, b: 18 };
    const X = (d) => pad.l + (d / r.length) * (W - pad.l - pad.r);
    const Y = (e) => H - pad.b - ((e - this.lo) / (this.hi - this.lo)) * (H - pad.t - pad.b);
    const base = H - pad.b;

    // 路线、单位和画布尺寸不变时复用剖面，仅更新进度、标记和悬停读数。
    if (this.baseLayer.width !== this.cv.width || this.baseLayer.height !== this.cv.height || this.baseUnit !== distUnit()) {
      this.baseLayer.width = this.cv.width;
      this.baseLayer.height = this.cv.height;
      this.baseUnit = distUnit();
      this.hidePreview();
      const ctx = this.baseLayer.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.drawBase(ctx, W, H, X, Y, pad, base);
    }
    c.drawImage(this.baseLayer, 0, 0, W, H);
    const p = r.atTrack(this.dist);
    const px = X(p.routeDist), py = Y(p.ele);
    c.fillStyle = 'rgba(8,15,26,.56)';
    c.fillRect(pad.l, pad.t, X(Math.min(this.dist, r.length)) - pad.l, base - pad.t);
    const segment = r.segments.find((seg) => seg.timed && seg.start_m <= p.routeDist && seg.end_m > p.routeDist);
    if (segment) {
      c.fillStyle = 'rgba(91,155,255,.16)';
      c.fillRect(X(segment.start_m), pad.t, X(segment.end_m) - X(segment.start_m), base - pad.t);
    }

    // 幽灵骑手（个人最好）
    if (this.ghost != null) {
      const gx = X(this.ghost), gy = Y(r.at(this.ghost).ele);
      c.fillStyle = 'rgba(241,239,232,.55)'; c.strokeStyle = 'rgba(17,19,17,.7)'; c.lineWidth = 1.5;
      c.beginPath(); c.arc(gx, gy, 4, 0, Math.PI * 2); c.fill(); c.stroke();
    }

    // 骑手（超路线长度续骑时映射到折返/绕圈位置，避免跑出画布）
    c.strokeStyle = 'rgba(129,183,255,.95)'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(px, py); c.lineTo(px, base); c.stroke();
    c.fillStyle = 'rgba(91,155,255,.26)'; c.beginPath(); c.arc(px, py, 9, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#5b9bff'; c.strokeStyle = '#fff'; c.lineWidth = 2;
    c.beginPath(); c.arc(px, py, 4.5, 0, Math.PI * 2); c.fill(); c.stroke();

    // 悬停读数
    if (this.hoverX != null && this.hoverX >= pad.l) {
      const d = Math.max(0, Math.min(r.length, ((this.hoverX - pad.l) / (W - pad.l - pad.r)) * r.length));
      const h = r.at(d);
      c.strokeStyle = 'rgba(255,255,255,.55)'; c.lineWidth = 1;
      c.beginPath(); c.moveTo(Math.round(X(d)) + 0.5, pad.t); c.lineTo(Math.round(X(d)) + 0.5, base); c.stroke();
      if (this.previewD === d) return;
      this.previewD = d;
      this.onPreview?.(d);
      this.tip.innerHTML = `<b>${fmtDistU(d, 2)}</b><span>${fmtEleU(h.ele)}</span><span style="color:${gradeColor(h.grade)}">${h.grade.toFixed(1)}%</span>`;
      const tx = Math.max(0, Math.min(X(d) - this.tip.offsetWidth / 2, W - this.tip.offsetWidth));
      this.tip.style.transform = `translate(${tx}px, 0)`;
      this.tip.classList.add('show');
    } else this.hidePreview();
  }

  drawBase(c, W, H, X, Y, pad, base) {
    const r = this.route;
    // 网格与刻度
    c.font = '500 10px "Inter Variable", "PingFang SC", sans-serif';
    c.fillStyle = 'rgba(208,206,198,.55)';
    c.strokeStyle = 'rgba(255,255,255,.06)';
    c.lineWidth = 1;
    // 刻度按当前显示单位（m / ft）取整；k 为每米对应的显示单位数
    const k = eleVal(1);
    const ticks = Math.max(1, Math.floor((base - pad.t) / 13));
    const eStep = niceStep(((this.hi - this.lo) * k) / ticks);
    for (let e = Math.ceil((this.lo * k) / eStep) * eStep; e <= this.hi * k; e += eStep) {
      const y = Y(e / k);
      c.beginPath(); c.moveTo(pad.l, Math.round(y) + 0.5); c.lineTo(W - pad.r, Math.round(y) + 0.5); c.stroke();
      c.fillText(`${Math.round(e)}`, 2, y + 3);
    }
    // 刻度间距按画布宽度取，保证标签间至少 44 px
    const unitM = distUnitMeters();
    const pxPerUnit = (W - pad.l - pad.r) / (r.length / unitM);
    const dStep = [1, 2, 5, 10, 20, 50, 100].find((s) => s * pxPerUnit >= 44) ?? 100;
    for (let n = 0; n * unitM <= r.length; n += dStep) c.fillText(`${n} ${distUnit()}`, Math.min(X(n * unitM) - 4, W - 34), H - 4);

    // 按坡度着色的填充（垂直渐变让底部融入背景）
    const fade = c.createLinearGradient(0, pad.t, 0, base);
    fade.addColorStop(0, 'rgba(0,0,0,0)');
    fade.addColorStop(1, 'rgba(0,0,0,.55)');
    for (let i = 0; i < r.d.length - 1; i++) {
      c.fillStyle = gradeColor(r.grade[i]);
      c.globalAlpha = 0.9;
      c.beginPath();
      c.moveTo(X(r.d[i]), base); c.lineTo(X(r.d[i]), Y(r.ele[i]));
      c.lineTo(X(r.d[i + 1]) + 0.6, Y(r.ele[i + 1])); c.lineTo(X(r.d[i + 1]) + 0.6, base);
      c.fill();
    }
    c.globalAlpha = 1;
    c.fillStyle = fade;
    c.fillRect(pad.l, pad.t, W - pad.l - pad.r, base - pad.t);
    // 轮廓线
    c.beginPath();
    r.ele.forEach((e, i) => (i ? c.lineTo(X(r.d[i]), Y(e)) : c.moveTo(X(r.d[i]), Y(e))));
    c.strokeStyle = 'rgba(255,255,255,.75)'; c.lineWidth = 1.25; c.stroke();

    // 计时段
    for (const s of r.segments) {
      if (!s.timed) continue;
      c.fillStyle = 'rgba(91,155,255,.05)';
      c.fillRect(X(s.start_m), pad.t, X(s.end_m) - X(s.start_m), base - pad.t);
      c.strokeStyle = 'rgba(91,155,255,.72)'; c.setLineDash([3, 3]);
      [s.start_m, s.end_m].forEach((m) => { c.beginPath(); c.moveTo(Math.round(X(m)) + 0.5, pad.t); c.lineTo(Math.round(X(m)) + 0.5, base); c.stroke(); });
      c.setLineDash([]);
    }
  }
}

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}
