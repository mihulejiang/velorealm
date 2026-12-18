// 3D 实景用的程序化纹理：全部在画布上生成，不依赖外部素材（无版权与下载问题）。
import * as THREE from '../vendor/three/three.module.js';
import { mulberry32 } from './scene3d-geo.js';

const canvas = (w, h = w) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d', { willReadFrequently: true })];
};

/** 可平铺的分形值噪声（0–1），用于各类纹理的底 */
export function tileNoise(size, seed, octaves = [[4, 0.5], [8, 0.25], [16, 0.15], [32, 0.1]]) {
  const rnd = mulberry32(seed);
  const out = new Float32Array(size * size);
  for (const [cells, amp] of octaves) {
    const g = new Float32Array(cells * cells).map(() => rnd());
    const at = (x, y) => g[((y % cells) + cells) % cells * cells + (((x % cells) + cells) % cells)];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const fx = (x / size) * cells, fy = (y / size) * cells;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      let dx = fx - x0, dy = fy - y0;
      dx = dx * dx * (3 - 2 * dx); dy = dy * dy * (3 - 2 * dy);
      const v = at(x0, y0) * (1 - dx) * (1 - dy) + at(x0 + 1, y0) * dx * (1 - dy) + at(x0, y0 + 1) * (1 - dx) * dy + at(x0 + 1, y0 + 1) * dx * dy;
      out[y * size + x] += v * amp;
    }
  }
  let lo = Infinity, hi = -Infinity;
  for (const v of out) { if (v < lo) lo = v; if (v > hi) hi = v; }
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - lo) / (hi - lo || 1);
  return out;
}

/** 由高度场生成切线空间法线贴图 */
function normalFromHeight(h, size, strength) {
  const [c, ctx] = canvas(size);
  const img = ctx.createImageData(size, size);
  const at = (x, y) => h[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (at(x + 1, y) - at(x - 1, y)) * strength, dy = (at(x, y + 1) - at(x, y - 1)) * strength;
    const l = Math.hypot(dx, dy, 1);
    const i = (y * size + x) * 4;
    img.data[i] = (-dx / l * 0.5 + 0.5) * 255; img.data[i + 1] = (-dy / l * 0.5 + 0.5) * 255; img.data[i + 2] = (1 / l * 0.5 + 0.5) * 255; img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

function tex(c, { srgb = true, repeat = true, aniso = 8 } = {}) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = aniso;
  return t;
}

/** 地面细节：草（绿黄杂色细纹）、土、碎石、岩石；均以亮度约 1 为均值，乘在卫星影像颜色上 */
export function groundTextures() {
  const S = 512;
  const mk = (seed, paint) => {
    const [c, ctx] = canvas(S);
    const img = ctx.createImageData(S, S);
    const n = tileNoise(S, seed, [[8, 0.35], [32, 0.3], [128, 0.2], [256, 0.15]]);
    paint(img.data, n);
    ctx.putImageData(img, 0, 0);
    return c;
  };
  const rnd = mulberry32(5);
  const grass = mk(21, (d, n) => {
    for (let i = 0; i < n.length; i++) {
      const v = 0.7 + n[i] * 0.6, j = i * 4;
      d[j] = 118 * v; d[j + 1] = 130 * v; d[j + 2] = 92 * v; d[j + 3] = 255;
    }
  });
  // 草叶短线
  const gctx = grass.getContext('2d');
  for (let k = 0; k < 9000; k++) {
    const x = rnd() * S, y = rnd() * S, l = 3 + rnd() * 7, a = -Math.PI / 2 + (rnd() - 0.5) * 1.2;
    const g = 100 + rnd() * 80;
    gctx.strokeStyle = `rgba(${g * 0.85},${g},${g * 0.6},0.55)`;
    gctx.lineWidth = 1;
    gctx.beginPath(); gctx.moveTo(x, y); gctx.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); gctx.stroke();
  }
  const dirt = mk(33, (d, n) => {
    for (let i = 0; i < n.length; i++) {
      const v = 0.72 + n[i] * 0.56, j = i * 4;
      d[j] = 128 * v; d[j + 1] = 118 * v; d[j + 2] = 104 * v; d[j + 3] = 255;
    }
  });
  const dctx = dirt.getContext('2d');
  for (let k = 0; k < 2500; k++) {
    const g = 90 + rnd() * 90;
    dctx.fillStyle = `rgba(${g},${g * 0.95},${g * 0.88},0.6)`;
    dctx.beginPath(); dctx.arc(rnd() * S, rnd() * S, 0.6 + rnd() * 2.2, 0, Math.PI * 2); dctx.fill();
  }
  const gravel = mk(44, (d, n) => {
    for (let i = 0; i < n.length; i++) {
      const v = 0.8 + n[i] * 0.4, j = i * 4;
      d[j] = 150 * v; d[j + 1] = 144 * v; d[j + 2] = 134 * v; d[j + 3] = 255;
    }
  });
  const gv = gravel.getContext('2d');
  for (let k = 0; k < 7000; k++) {
    const g = 90 + rnd() * 120, r = 0.8 + rnd() * 2.6;
    gv.fillStyle = `rgb(${g},${g * 0.97},${g * 0.92})`;
    gv.beginPath(); gv.ellipse(rnd() * S, rnd() * S, r, r * (0.6 + rnd() * 0.4), rnd() * 3, 0, Math.PI * 2); gv.fill();
  }
  // 岩石：层理 + 裂隙
  const rh = tileNoise(S, 55, [[4, 0.3], [16, 0.3], [64, 0.25], [256, 0.15]]);
  const rock = (() => {
    const [c, ctx] = canvas(S);
    const img = ctx.createImageData(S, S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const i = y * S + x, j = i * 4;
      const strata = 0.5 + 0.5 * Math.sin((y / S) * Math.PI * 2 * 9 + rh[i] * 7);
      const v = 0.62 + rh[i] * 0.5 + strata * 0.12;
      d(img.data, j, 132 * v, 126 * v, 116 * v);
    }
    ctx.putImageData(img, 0, 0);
    ctx.strokeStyle = 'rgba(40,36,32,0.55)';
    for (let k = 0; k < 70; k++) {
      let x = rnd() * S, y = rnd() * S;
      ctx.lineWidth = 0.6 + rnd() * 1.4;
      ctx.beginPath(); ctx.moveTo(x, y);
      for (let s = 0; s < 14; s++) { x += (rnd() - 0.5) * 14; y += rnd() * 9; ctx.lineTo(x, y); }
      ctx.stroke();
    }
    return c;
  })();
  function d(a, j, r, g, b) { a[j] = r; a[j + 1] = g; a[j + 2] = b; a[j + 3] = 255; }
  const rockN = normalFromHeight(rh, S, 3.5);
  return { grass: tex(grass), dirt: tex(dirt), gravel: tex(gravel), rock: tex(rock), rockN: tex(rockN, { srgb: false }) };
}

/** 路面：自然暖中灰沥青骨料、双车道车辙磨亮、灌缝细裂纹、修补块、内移后的磨损边线与黄虚线；配套无缝法线、微粗糙度与羽化碎石路肩透明贴图 */
export function roadTextures() {
  const W = 512, H = 2048; // 对应 7 m × 28 m
  const rnd = mulberry32(11);
  const [c, ctx] = canvas(W, H);
  const nCoarse = tileNoise(512, 77, [[8, 0.34], [24, 0.28], [64, 0.22], [128, 0.16]]);
  const nFine = tileNoise(512, 131, [[96, 0.45], [192, 0.35], [256, 0.2]]);
  const rutAt = (u) => [0.2, 0.32, 0.68, 0.8].reduce((a, c0) => Math.max(a, Math.exp(-(((u - c0) / 0.036) ** 2))), 0);
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    // 沿 28 m 纵向叠加低频周期起伏，保证 y = 2047 → 0 完全无缝
    const longWave = 0.03 * Math.sin((y / H) * Math.PI * 2) + 0.02 * Math.cos((y / H) * Math.PI * 4 + 1.1);
    const y512 = y & 511;
    for (let x = 0; x < W; x++) {
      const j = (y * W + x) * 4;
      const u = x / W;
      const idx512 = y512 * 512 + x;
      const big = nCoarse[idx512], fine = nFine[idx512];
      const rut = rutAt(u);
      const shoulder = u < 0.06 ? (0.06 - u) / 0.06 : u > 0.94 ? (u - 0.94) / 0.06 : 0;
      const grain = rnd();
      const speckle = fine * 0.55 + grain * 0.45;
      const v = 0.77 + big * 0.24 + (speckle - 0.5) * 0.24 + rut * 0.035 + longWave;
      // 暖中灰沥青 + 碎石骨料暖冷微差；外侧路肩带轻微矿粉尘土暖调，自然衔接路边碎石带
      const warmStone = (fine - 0.5) * 5;
      img.data[j] = Math.min(255, Math.max(0, 69 * v + warmStone + shoulder * 14));
      img.data[j + 1] = Math.min(255, Math.max(0, 68 * v + warmStone * 0.6 + shoulder * 11));
      img.data[j + 2] = Math.min(255, Math.max(0, 67 * v - warmStone * 0.5 + shoulder * 6));
      img.data[j + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // 修补块：记录归一化范围供粗糙度贴图同步，跨纵向边界时双绘保证平铺无缝
  const patches = [];
  for (let k = 0; k < 3; k++) {
    const x = W * (0.11 + rnd() * 0.62), y = rnd() * H;
    const w = 44 + rnd() * 116, h = 72 + rnd() * 220;
    const alpha = 0.12 + rnd() * 0.1;
    patches.push({ u0: x / W, u1: Math.min(0.9, (x + w) / W), v0: y / H, v1: (y + h) / H });
    const drawPatch = (py) => {
      ctx.fillStyle = `rgba(34,34,35,${alpha})`;
      ctx.fillRect(x, py, w, h);
      ctx.strokeStyle = 'rgba(22,21,20,0.28)';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(x, py, w, h);
    };
    drawPatch(y);
    if (y + h > H) drawPatch(y - H);
  }

  // 沥青灌缝与细微纵向裂纹：限制在行车道内，跨纵向周期补绘
  for (let k = 0; k < 20; k++) {
    const xStart = W * (0.09 + rnd() * 0.82), yStart = rnd() * H;
    const pts = [[xStart, yStart]];
    let x = xStart, y = yStart;
    const steps = 8 + Math.floor(rnd() * 20), lateral = rnd() < 0.28;
    for (let s = 0; s < steps; s++) {
      x = Math.max(W * 0.07, Math.min(W * 0.93, x + (lateral ? (rnd() - 0.42) * 14 : (rnd() - 0.5) * 7)));
      y += lateral ? (rnd() - 0.35) * 8 : 6 + rnd() * 10;
      pts.push([x, y]);
    }
    const strokePts = (dy, style, lw) => {
      ctx.strokeStyle = style;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1] + dy);
      for (let s = 1; s < pts.length; s++) ctx.lineTo(pts[s][0], pts[s][1] + dy);
      ctx.stroke();
    };
    const wLine = 0.7 + rnd() * 1.1;
    for (const dy of [0, -H, H]) {
      strokePts(dy, 'rgba(36,35,34,0.24)', wLine + 1.6); // 灌缝沥青晕边
      strokePts(dy, 'rgba(20,19,19,0.62)', wLine);
    }
  }

  // 标线：白边线内移至 0.06..0.08 与 0.92..0.94，外侧留出真实沥青路肩与 0..0.045 碎石羽化边；中间黄色虚线
  const paintLine = (x0, x1, y0, y1, r, g, b, baseA) => {
    const ix0 = Math.floor(x0), ix1 = Math.ceil(x1), span = Math.max(1, x1 - x0);
    const iy0 = Math.floor(y0), iy1 = Math.floor(y1);
    for (let y = iy0; y < iy1; y++) {
      const y512 = ((y % 512) + 512) & 511;
      for (let x = ix0; x < ix1; x++) {
        const stone = nFine[y512 * 512 + x];
        // 骨料凹坑处标线更易剥落磨损，边缘 1.5 px 轻微柔化
        const edgeDist = Math.min(x - x0, x1 - 1 - x);
        const edgeFade = Math.min(1, Math.max(0.25, (edgeDist + 0.8) / 1.8));
        const wear = stone * 0.55 + rnd() * 0.45;
        if (wear < 0.2) continue;
        const a = baseA * edgeFade * (0.76 + 0.24 * Math.min(1, (wear - 0.2) / 0.5));
        ctx.fillStyle = `rgba(${r},${g},${b},${a.toFixed(3)})`;
        ctx.fillRect(x, y, 1, 1);
      }
    }
  };
  paintLine(W * 0.06, W * 0.08, 0, H, 234, 231, 222, 0.92);
  paintLine(W * 0.92, W * 0.94, 0, H, 234, 231, 222, 0.92);
  for (let k = 0; k < 3; k++) {
    const y0 = (k * H) / 3, y1 = y0 + H * 0.143;
    paintLine(W * 0.492, W * 0.508, y0, y1, 230, 180, 48, 0.95);
  }

  // 无缝 512×512 高度场与法线贴图（X/Y 双轴严格周期平铺，纵向重复 4 次保持骨料等轴比例）
  const NS = 512;
  const nMicro = tileNoise(NS, 157, [[128, 0.35], [256, 0.65]]);
  const hgt512 = new Float32Array(NS * NS);
  for (let y = 0; y < NS; y++) for (let x = 0; x < NS; x++) {
    const i = y * NS + x;
    const u = x / NS;
    const rut = rutAt(u);
    // 周期确定性微骨料哈希（x, y 均按 512 取模自然闭合）
    const h = Math.sin((x * 127.1 + y * 311.7) * 0.017453) * 43758.5453;
    const grit = h - Math.floor(h);
    const amp = 1 - rut * 0.3;
    hgt512[i] = (nCoarse[i] * 0.32 + nFine[i] * 0.42 + nMicro[i] * 0.16 + grit * 0.1) * amp - rut * 0.16;
  }
  const normalCanvas = normalFromHeight(hgt512, NS, 1.45);
  const normal = tex(normalCanvas, { srgb: false, repeat: true, aniso: 8 });
  normal.repeat.set(1, 4);

  // 512×512 微粗糙度贴图：粗沥青 ~228、双车辙抛光带 ~211、修补块 ~195、标线 ~185、外侧尘土路肩 ~238
  const [rc, rctx] = canvas(NS);
  const rImg = rctx.createImageData(NS, NS);
  for (let y = 0; y < NS; y++) {
    const v = y / NS;
    let inDash = false;
    for (let k = 0; k < 3; k++) {
      const v0 = k / 3, v1 = v0 + 0.143;
      if (v >= v0 && v < v1) { inDash = true; break; }
    }
    for (let x = 0; x < NS; x++) {
      const i = y * NS + x, j = i * 4;
      const u = x / NS;
      const rut = rutAt(u);
      const shoulder = u < 0.055 ? (0.055 - u) / 0.055 : u > 0.945 ? (u - 0.945) / 0.055 : 0;
      let val = 228 + (nCoarse[i] - 0.5) * 14 + (nFine[i] - 0.5) * 12;
      val = val * (1 - rut) + 211 * rut;
      for (const p of patches) {
        const hitV = (v >= p.v0 && v <= p.v1) || (p.v1 > 1 && v <= p.v1 - 1);
        if (hitV && u >= p.u0 && u <= p.u1) { val = val * 0.3 + (195 + (nFine[i] - 0.5) * 8) * 0.7; break; }
      }
      const inWhite = (u >= 0.06 && u <= 0.08) || (u >= 0.92 && u <= 0.94);
      const inYellow = inDash && u >= 0.492 && u <= 0.508;
      if ((inWhite || inYellow) && nFine[i] > 0.18) val = 185 + (nFine[i] - 0.5) * 8;
      val = val * (1 - shoulder) + 238 * shoulder;
      const byte = Math.max(90, Math.min(250, Math.round(val)));
      rImg.data[j] = rImg.data[j + 1] = rImg.data[j + 2] = byte;
      rImg.data[j + 3] = 255;
    }
  }
  rctx.putImageData(rImg, 0, 0);
  const roughness = tex(rc, { srgb: false, repeat: true, aniso: 8 });

  // 128×512 路肩羽化透明贴图：u ∈ [0.045, 0.955] 纯白不透明，外侧 4.5% 多频碎石参差过渡到 0，消除生硬多边形切边
  const AW = 128, AH = 512;
  const [ac, actx] = canvas(AW, AH);
  const aImg = actx.createImageData(AW, AH);
  const nEdgeA = tileNoise(AH, 193, [[12, 0.34], [36, 0.3], [96, 0.22], [192, 0.14]]);
  const nEdgeB = tileNoise(AH, 241, [[64, 0.55], [192, 0.45]]);
  const smooth = (e0, e1, t) => { const s = Math.max(0, Math.min(1, (t - e0) / (e1 - e0))); return s * s * (3 - 2 * s); };
  for (let y = 0; y < AH; y++) for (let x = 0; x < AW; x++) {
    const j = (y * AW + x) * 4;
    const u = x / (AW - 1);
    let byte = 255;
    if (x === 0 || x === AW - 1) {
      byte = 0;
    } else if (u < 0.045 || u > 0.955) {
      const left = u < 0.5;
      const m = (left ? u : 1 - u) / 0.045;
      const sx = ((left ? x * 4 : 256 + (AW - 1 - x) * 4) & 511);
      const ny = left ? y : (y + 257) & 511;
      const nv = nEdgeA[ny * AH + sx] * 0.68 + nEdgeB[y * AH + sx] * 0.32;
      const ragged = m + (nv - 0.48) * 0.62;
      const a = smooth(0.14, 0.8, ragged) * smooth(0.0, 0.22, m);
      byte = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
    aImg.data[j] = aImg.data[j + 1] = aImg.data[j + 2] = byte;
    aImg.data[j + 3] = 255;
  }
  actx.putImageData(aImg, 0, 0);
  const alpha = tex(ac, { srgb: false, repeat: true, aniso: 8 });
  alpha.wrapS = THREE.ClampToEdgeWrapping;
  alpha.wrapT = THREE.RepeatWrapping;

  return { map: tex(c, { repeat: true, aniso: 16 }), normal, roughness, alpha };
}

/** 草丛卡片：一簇竖直细叶，带透明 */
export function grassCardTexture() {
  const S = 256;
  const [c, ctx] = canvas(S);
  const rnd = mulberry32(91);
  for (let k = 0; k < 140; k++) {
    const x = S * (0.08 + rnd() * 0.84), h = S * (0.35 + rnd() * 0.62), w = 2 + rnd() * 3.5, bend = (rnd() - 0.5) * S * 0.25;
    const g = ctx.createLinearGradient(0, S, 0, S - h);
    const l = 0.55 + rnd() * 0.45;
    g.addColorStop(0, `rgb(${70 * l},${78 * l},${48 * l})`);
    g.addColorStop(1, `rgb(${200 * l},${205 * l},${150 * l})`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(x - w, S);
    ctx.quadraticCurveTo(x + bend * 0.4, S - h * 0.6, x + bend, S - h);
    ctx.quadraticCurveTo(x + bend * 0.4 + w * 0.3, S - h * 0.6, x + w, S);
    ctx.closePath(); ctx.fill();
  }
  const t = tex(c, { repeat: false, aniso: 4 });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** 阔叶树叶簇卡片：带细枝骨架的成团叶片，尖叶轮廓、明暗与中脉完整，无零散噪点；针叶为放射状松针簇 */
export function leafCardTexture(seed = 3, needle = false) {
  const S = 256;
  const [c, ctx] = canvas(S);
  const rnd = mulberry32(seed);
  const clusters = needle ? 10 : 8;
  const centers = [];
  for (let cl = 0; cl < clusters; cl++) {
    const ca = (cl / clusters) * Math.PI * 2 + (rnd() - 0.5) * 0.55;
    const cr = (0.12 + 0.24 * Math.sqrt(rnd())) * S;
    centers.push([S / 2 + Math.cos(ca) * cr, S / 2 + Math.sin(ca) * cr * 0.86]);
  }
  // 细枝骨架：连接中心与各叶团，避免叶片悬浮成散点
  ctx.strokeStyle = 'rgba(72,58,42,0.72)';
  ctx.lineCap = 'round';
  for (const [cx, cy] of centers) {
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(S * 0.5, S * 0.62);
    ctx.quadraticCurveTo((S * 0.5 + cx) * 0.5, (S * 0.58 + cy) * 0.5, cx, cy);
    ctx.stroke();
  }
  for (const [cx, cy] of centers) {
    const N = needle ? 125 : 74;
    for (let k = 0; k < N; k++) {
      const a = rnd() * Math.PI * 2, r = Math.pow(rnd(), 0.58) * S * (needle ? 0.19 : 0.165);
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (x < 12 || x > S - 12 || y < 12 || y > S - 12) continue;
      // 上亮下暗、外亮内暗，控制明暗跨度避免高频白噪点
      const top = 1 - y / S, outer = r / (S * 0.18);
      const light = 0.46 + 0.34 * top + 0.18 * outer + (rnd() - 0.5) * 0.16;
      const g = Math.max(58, Math.min(238, Math.round(208 * light)));
      ctx.save(); ctx.translate(x, y); ctx.rotate(needle ? a + (rnd() - 0.5) * 0.35 : a + (rnd() - 0.5) * 1.4);
      if (needle) {
        ctx.strokeStyle = `rgb(${Math.round(g * 0.72)},${g},${Math.round(g * 0.70)})`;
        ctx.lineWidth = 1.65;
        ctx.beginPath(); ctx.moveTo(-9, 0); ctx.lineTo(9, 0); ctx.stroke();
      } else {
        const w = 7.5 + rnd() * 5.5, h = 4.0 + rnd() * 2.6;
        ctx.fillStyle = `rgb(${Math.round(g * 0.79)},${g},${Math.round(g * 0.60)})`;
        ctx.beginPath();
        ctx.moveTo(-w, 0);
        ctx.quadraticCurveTo(-w * 0.25, -h, w, 0);
        ctx.quadraticCurveTo(-w * 0.25, h, -w, 0);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(28,38,18,0.22)';
        ctx.lineWidth = 0.75;
        ctx.beginPath(); ctx.moveTo(-w * 0.85, 0); ctx.lineTo(w * 0.78, 0); ctx.stroke();
      }
      ctx.restore();
    }
  }
  const t = tex(c, { repeat: false, aniso: 8 });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** 树皮：竖向沟裂纹理 */
export function barkTexture() {
  const S = 128;
  const [c, ctx] = canvas(S);
  const rnd = mulberry32(17);
  ctx.fillStyle = '#5a4a3a'; ctx.fillRect(0, 0, S, S);
  for (let k = 0; k < 180; k++) {
    const x = rnd() * S, g = 48 + rnd() * 64;
    ctx.strokeStyle = `rgba(${g},${g * 0.86},${g * 0.71},0.72)`;
    ctx.lineWidth = 1 + rnd() * 2.2;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.bezierCurveTo(x + (rnd() - 0.5) * 8, S / 3, x + (rnd() - 0.5) * 8, (2 * S) / 3, x, S); ctx.stroke();
  }
  return tex(c);
}

// UV 横向每单位一个开间，四个开间共用一张贴图，保持墙面连续且不用增加材质。
function facadeBays(height, seed, drawBay) {
  const width = 256, count = 4;
  const [c, ctx] = canvas(width * count, height);
  const rnd = mulberry32(seed);
  for (let i = 0; i < count; i++) {
    ctx.save();
    ctx.translate(width * i, 0);
    ctx.beginPath(); ctx.rect(0, 0, width, height); ctx.clip();
    drawBay(ctx, width, height, rnd, i);
    ctx.restore();
  }
  const map = tex(c);
  map.repeat.x = 1 / count;
  return map;
}

/** 暖灰面砖墙，错落布置双扇窗、窄窗和百叶窗（一层 3 m、一开间 3.5 m） */
export function facadeTexture() {
  return facadeBays(220, 29, drawFacadeBay);
}

function drawFacadeBay(ctx, W, H, rnd, bay) {
  ctx.fillStyle = '#b3aa9b'; ctx.fillRect(0, 0, W, H);
  // 面砖横向细缝与质感颗粒
  ctx.fillStyle = 'rgba(155,146,136,0.22)';
  for (let y = 0; y < H; y += 11) ctx.fillRect(0, y, W, 1);
  for (let k = 0; k < 1200; k++) {
    const g = 145 + rnd() * 60;
    ctx.fillStyle = `rgba(${g},${g * 0.97},${g * 0.92},0.42)`;
    ctx.fillRect(rnd() * W, rnd() * H, 2, 2);
  }
  // 顶部挑檐/腰线压暗与底部层间分缝
  const eaveG = ctx.createLinearGradient(0, 0, 0, 16);
  eaveG.addColorStop(0, 'rgba(38,35,32,0.28)'); eaveG.addColorStop(1, 'rgba(38,35,32,0)');
  ctx.fillStyle = eaveG; ctx.fillRect(0, 0, W, 16);
  ctx.fillStyle = 'rgba(142,134,124,0.55)'; ctx.fillRect(0, H - 7, W, 7);
  ctx.fillStyle = 'rgba(255,252,246,0.45)'; ctx.fillRect(0, H - 8, W, 1.5);
  // 内凹窗洞与窗框
  const ww = W * [0.56, 0.34, 0.56, 0.62][bay], wx = (W - ww) / 2;
  const wy = H * 0.21, wh = H * (bay === 1 ? 0.37 : 0.51);
  ctx.fillStyle = 'rgba(34,36,40,0.38)'; ctx.fillRect(wx - 6, wy - 6, ww + 12, wh + 10);
  ctx.fillStyle = '#52575e'; ctx.fillRect(wx - 4, wy - 4, ww + 8, wh + 8);
  const g = ctx.createLinearGradient(wx, wy, wx + ww * 0.35, wy + wh);
  g.addColorStop(0, '#96aec2'); g.addColorStop(0.45, '#5b7184'); g.addColorStop(1, '#31404e');
  ctx.fillStyle = g; ctx.fillRect(wx, wy, ww, wh);
  // 室内窗帘微差与玻璃斜向天光反射
  ctx.fillStyle = 'rgba(226,222,212,0.16)'; ctx.fillRect(wx + 3, wy + 3, ww * 0.22, wh - 6);
  ctx.fillStyle = 'rgba(255,255,255,0.14)';
  ctx.beginPath(); ctx.moveTo(wx + 8, wy + wh); ctx.lineTo(wx + ww * 0.36, wy); ctx.lineTo(wx + ww * 0.48, wy); ctx.lineTo(wx + 22, wy + wh); ctx.closePath(); ctx.fill();
  if (bay === 2) {
    ctx.fillStyle = '#8b8781';
    for (let y = wy; y < wy + wh * 0.65; y += 6) ctx.fillRect(wx, y, ww, 5);
  }
  // 窗洞上沿内凹投影 + 中梃 + 外凸石材窗台与滴水阴影
  const lintelG = ctx.createLinearGradient(0, wy, 0, wy + 12);
  lintelG.addColorStop(0, 'rgba(15,18,22,0.48)'); lintelG.addColorStop(1, 'rgba(15,18,22,0)');
  ctx.fillStyle = lintelG; ctx.fillRect(wx, wy, ww, 12);
  ctx.fillStyle = '#dad6ce';
  ctx.fillRect(wx + ww / 2 - 2.5, wy, 5, wh);
  ctx.fillRect(wx, wy + wh * 0.34, ww, 3.5);
  ctx.fillStyle = '#efece4'; ctx.fillRect(wx - 9, wy + wh + 3, ww + 18, 5);
  ctx.fillStyle = 'rgba(40,36,32,0.32)'; ctx.fillRect(wx - 8, wy + wh + 8, ww + 16, 4);
}

/** 农房立面按檐口向下映射一层，地基较深时延续青砖底色，避免重复门窗。 */
export function ruralFacadeTexture() {
  const map = facadeBays(240, 37, drawRuralBay);
  map.wrapT = THREE.ClampToEdgeWrapping;
  return map;
}

function drawRuralBay(ctx, W, H, rnd, bay) {
  ctx.fillStyle = '#b9af9b'; ctx.fillRect(0, 0, W, H);
  for (let k = 0; k < 2600; k++) {
    const g = 145 + rnd() * 65;
    ctx.fillStyle = `rgba(${g},${g * 0.97},${g * 0.91},0.34)`;
    ctx.fillRect(rnd() * W, rnd() * H, 2, 2);
  }
  // 屋檐下方自然压暗（模拟出檐 0.35 m 的柔和环境遮蔽）与雨水痕
  const eave = ctx.createLinearGradient(0, 0, 0, 26);
  eave.addColorStop(0, 'rgba(32,29,25,0.38)'); eave.addColorStop(1, 'rgba(32,29,25,0)');
  ctx.fillStyle = eave; ctx.fillRect(0, 0, W, 26);
  for (let k = 0; k < 10; k++) {
    const x = rnd() * W;
    const g = ctx.createLinearGradient(0, 0, 0, H * 0.55);
    g.addColorStop(0, 'rgba(88,82,72,0.15)'); g.addColorStop(1, 'rgba(88,82,72,0)');
    ctx.fillStyle = g; ctx.fillRect(x, 0, 3 + rnd() * 9, H * 0.55);
  }
  // 错缝青灰砖勒脚
  const py0 = Math.round(H * 0.79);
  ctx.fillStyle = '#7a7977'; ctx.fillRect(0, py0, W, H - py0);
  ctx.fillStyle = 'rgba(255,252,245,0.35)'; ctx.fillRect(0, py0 - 1, W, 1.5);
  let row = 0;
  for (let y = py0; y < H; y += 8, row++) {
    ctx.strokeStyle = 'rgba(46,46,48,0.48)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    const off = (row % 2) * 16;
    for (let x = off; x < W; x += 32) {
      const shade = (rnd() - 0.5) * 18;
      ctx.fillStyle = `rgba(${122 + shade},${121 + shade},${119 + shade},0.35)`;
      ctx.fillRect(x + 1, y + 1, 30, 6);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, Math.min(H, y + 8)); ctx.stroke();
    }
  }
  // 一处双扇木门，门槛以下仍是青砖，避免把木门拉伸到斜坡下。
  if (bay === 2) {
    ctx.fillStyle = '#554f48'; ctx.fillRect(44, 55, 168, 176);
    ctx.fillStyle = '#36281f'; ctx.fillRect(54, 62, 148, 166);
    for (const x of [59, 131]) {
      ctx.fillStyle = '#803f31'; ctx.fillRect(x, 70, 66, 157);
      ctx.fillStyle = '#603025';
      ctx.fillRect(x + 7, 78, 52, 73); ctx.fillRect(x + 7, 160, 52, 59);
      ctx.fillStyle = '#be9560'; ctx.fillRect(x === 59 ? 114 : 136, 149, 6, 9);
    }
    ctx.fillStyle = '#393c3c'; ctx.fillRect(35, 46, 186, 10);
    ctx.fillStyle = 'rgba(23,18,13,0.34)'; ctx.fillRect(43, 56, 170, 18);
    return;
  }
  if (bay === 1) {
    // 山村院墙的高位通风格栅
    ctx.fillStyle = '#636054'; ctx.fillRect(84, 61, 88, 37);
    ctx.fillStyle = '#313532';
    for (let x = 90; x < 166; x += 13) ctx.fillRect(x, 66, 9, 26);
    return;
  }
  // 青砖窗楣 + 内凹木框格窗 + 石窗台
  const ww = W * (bay === 0 ? 0.44 : 0.62), wx = (W - ww) / 2;
  const wy = H * 0.25, wh = H * 0.43;
  ctx.fillStyle = '#8b8883'; ctx.fillRect(wx - 9, wy - 11, ww + 18, 6);
  ctx.fillStyle = 'rgba(30,26,22,0.36)'; ctx.fillRect(wx - 6, wy - 5, ww + 12, wh + 10);
  ctx.fillStyle = '#5e4431'; ctx.fillRect(wx - 5, wy - 5, ww + 10, wh + 10);
  const wg = ctx.createLinearGradient(wx, wy, wx + ww * 0.3, wy + wh);
  wg.addColorStop(0, '#5a6f7e'); wg.addColorStop(0.5, '#33434f'); wg.addColorStop(1, '#202b33');
  ctx.fillStyle = wg; ctx.fillRect(wx, wy, ww, wh);
  const lintel = ctx.createLinearGradient(0, wy, 0, wy + 10);
  lintel.addColorStop(0, 'rgba(12,14,16,0.45)'); lintel.addColorStop(1, 'rgba(12,14,16,0)');
  ctx.fillStyle = lintel; ctx.fillRect(wx, wy, ww, 10);
  ctx.fillStyle = '#684c37';
  ctx.fillRect(wx + ww / 2 - 2.5, wy, 5, wh);
  ctx.fillRect(wx, wy + wh / 2 - 2, ww, 4);
  ctx.fillRect(wx + ww * 0.25 - 1, wy, 2, wh);
  ctx.fillRect(wx + ww * 0.75 - 1, wy, 2, wh);
  ctx.fillStyle = '#9c9890'; ctx.fillRect(wx - 9, wy + wh + 4, ww + 18, 5);
  ctx.fillStyle = 'rgba(36,32,28,0.32)'; ctx.fillRect(wx - 8, wy + wh + 9, ww + 16, 4);
}

/** 灰瓦屋面：北方青灰筒板瓦垄（u 沿屋脊 1 m，v 沿坡 1 m），带瓦垄高光与叠瓦搭接阴影 */
export function roofTileTexture() {
  const S = 256;
  const [c, ctx] = canvas(S);
  const rnd = mulberry32(41);
  ctx.fillStyle = '#64676b'; ctx.fillRect(0, 0, S, S);
  const pitch = 16; // 每米约 16 垄瓦
  for (let x = 0; x < S; x += pitch) {
    // 凹板瓦沟（宽 10 px）+ 凸筒瓦脊（宽 6 px）
    const pan = ctx.createLinearGradient(x, 0, x + 10, 0);
    pan.addColorStop(0, 'rgba(28,30,33,0.46)');
    pan.addColorStop(0.5, 'rgba(92,95,100,0.18)');
    pan.addColorStop(1, 'rgba(26,28,31,0.50)');
    ctx.fillStyle = pan; ctx.fillRect(x, 0, 10, S);
    const ridge = ctx.createLinearGradient(x + 10, 0, x + pitch, 0);
    ridge.addColorStop(0, 'rgba(45,47,50,0.35)');
    ridge.addColorStop(0.45, 'rgba(182,186,192,0.44)');
    ridge.addColorStop(1, 'rgba(34,36,40,0.45)');
    ctx.fillStyle = ridge; ctx.fillRect(x + 10, 0, pitch - 10, S);
  }
  // 横向叠瓦搭接缝与片瓦色差
  const stepY = 16;
  for (let y = 0; y < S; y += stepY) {
    for (let x = 0; x < S; x += pitch) {
      const v = (rnd() - 0.5) * 22;
      ctx.fillStyle = `rgba(${104 + v},${106 + v},${110 + v},0.18)`;
      ctx.fillRect(x, y, pitch, stepY - 2);
    }
    ctx.fillStyle = 'rgba(18,20,23,0.42)'; ctx.fillRect(0, y, S, 2);
    ctx.fillStyle = 'rgba(175,180,186,0.18)'; ctx.fillRect(0, y + 2, S, 1);
  }
  for (let k = 0; k < 1400; k++) {
    const g = 58 + rnd() * 82;
    ctx.fillStyle = `rgba(${g},${g},${g + 4},0.24)`;
    ctx.fillRect(rnd() * S, rnd() * S, 2, 2);
  }
  return tex(c);
}

/** 国标警告标志：黄底黑边三角，内画左/右急弯箭头 */
export function curveSignTexture(dir) {
  const S = 256;
  const [c, ctx] = canvas(S);
  ctx.clearRect(0, 0, S, S);
  const tri = (pad, col) => {
    ctx.fillStyle = col; ctx.beginPath();
    ctx.moveTo(S / 2, pad); ctx.lineTo(S - pad, S - pad * 1.2); ctx.lineTo(pad, S - pad * 1.2); ctx.closePath(); ctx.fill();
  };
  tri(6, '#111'); tri(26, '#f2c200');
  ctx.save();
  ctx.translate(S / 2, S * 0.62);
  if (dir < 0) ctx.scale(-1, 1);
  ctx.strokeStyle = '#111'; ctx.lineWidth = 16; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(-18, 52); ctx.lineTo(-18, -2); ctx.quadraticCurveTo(-18, -30, 12, -30); ctx.lineTo(22, -30); ctx.stroke();
  ctx.fillStyle = '#111'; ctx.beginPath(); ctx.moveTo(48, -30); ctx.lineTo(18, -54); ctx.lineTo(18, -6); ctx.closePath(); ctx.fill();
  ctx.restore();
  const t = tex(c, { repeat: false });
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}
