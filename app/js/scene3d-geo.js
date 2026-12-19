// 3D 实景（L1 程序化场景）的纯几何与数据处理：不依赖 Three.js 与 DOM，便于 node 单测。
// 坐标约定：本地平面坐标 x 向东、z 向南（Three.js 右手系，北为 -z），单位米；y 为海拔（米）减去基准海拔。
import { gaussianSmooth } from './route-build.js';

const R_EQ = 6378137;
const DEG = Math.PI / 180;

/** 以 (lon0, lat0) 为原点的局部等距投影；骑行路线范围内误差远小于 1 m */
export function makeProjector(lon0, lat0) {
  const kx = R_EQ * DEG * Math.cos(lat0 * DEG);
  const kz = R_EQ * DEG;
  return {
    lon0, lat0,
    toLocal: (lon, lat) => [(lon - lon0) * kx, -(lat - lat0) * kz],
    toLonLat: (x, z) => [lon0 + x / kx, lat0 - z / kz],
  };
}

/** Web Mercator 全局像素坐标（256 像素瓦片） */
export function mercPx(lon, lat, z) {
  const n = 2 ** z * 256;
  const la = Math.max(-85.05, Math.min(85.05, lat)) * DEG;
  return [((lon + 180) / 360) * n, ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n];
}

/** 覆盖经纬度范围 [w, s, e, n] 的瓦片号区间 */
export function tileRange([w, s, e, n], z) {
  const [x0, y0] = mercPx(w, n, z);
  const [x1, y1] = mercPx(e, s, z);
  return { z, x0: Math.floor(x0 / 256), y0: Math.floor(y0 / 256), x1: Math.floor(x1 / 256), y1: Math.floor(y1 / 256) };
}
export const tileCount = (r) => (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);

/** 相邻近景块共享 z17 影像拼图和材质。只合并实际出现的地块范围，顺序仍从起点向前。 */
export function terrainBatches(chunks, proj, size) {
  const batches = new Map();
  for (const { cx, cz, mesh } of chunks) {
    const key = `${Math.floor(cx / 3)},${Math.floor(cz / 3)}`;
    const [w, n] = proj.toLonLat(cx * size, cz * size);
    const [e, s] = proj.toLonLat((cx + 1) * size, (cz + 1) * size);
    const range = tileRange([w, s, e, n], 17);
    const batch = batches.get(key);
    if (!batch) batches.set(key, { range, meshes: [mesh] });
    else {
      const b = batch.range;
      b.x0 = Math.min(b.x0, range.x0);
      b.x1 = Math.max(b.x1, range.x1);
      b.y0 = Math.min(b.y0, range.y0);
      b.y1 = Math.max(b.y1, range.y1);
      batch.meshes.push(mesh);
    }
  }
  return [...batches.values()];
}

/** 在 maxTiles 预算内取最高缩放级别 */
export function pickZoom(bbox, { maxZ, minZ = 8, maxTiles }) {
  for (let z = maxZ; z > minZ; z--) if (tileCount(tileRange(bbox, z)) <= maxTiles) return z;
  return minZ;
}

/** Terrarium RGBA → 海拔（米） */
export function decodeTerrarium(rgba, out = new Float32Array(rgba.length / 4)) {
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = rgba[i] * 256 + rgba[i + 1] + rgba[i + 2] / 256 - 32768;
  return out;
}

function repairDemVoids(src, w, h) {
  const n = w * h;
  const data = new Float32Array(n);
  const valid = new Uint8Array(n);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    data[i] = v;
    if (v > -500 && Number.isFinite(v)) {
      valid[i] = 1;
      validCount++;
    }
  }
  if (validCount === n) return data;
  if (validCount === 0) {
    data.fill(0);
    return data;
  }

  const sweepPass = () => {
    const vSum = new Float32Array(n);
    const wSum = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let last = 0, dist = 0;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        if (valid[p]) { last = data[p]; dist = 1; }
        else if (dist > 0) { const wt = 1 / dist; vSum[p] += last * wt; wSum[p] += wt; dist++; }
      }
      dist = 0;
      for (let x = w - 1; x >= 0; x--) {
        const p = row + x;
        if (valid[p]) { last = data[p]; dist = 1; }
        else if (dist > 0) { const wt = 1 / dist; vSum[p] += last * wt; wSum[p] += wt; dist++; }
      }
    }
    for (let x = 0; x < w; x++) {
      let last = 0, dist = 0;
      for (let y = 0; y < h; y++) {
        const p = y * w + x;
        if (valid[p]) { last = data[p]; dist = 1; }
        else if (dist > 0) { const wt = 1 / dist; vSum[p] += last * wt; wSum[p] += wt; dist++; }
      }
      dist = 0;
      for (let y = h - 1; y >= 0; y--) {
        const p = y * w + x;
        if (valid[p]) { last = data[p]; dist = 1; }
        else if (dist > 0) { const wt = 1 / dist; vSum[p] += last * wt; wSum[p] += wt; dist++; }
      }
    }
    let rem = 0;
    for (let i = 0; i < n; i++) {
      if (!valid[i]) {
        if (wSum[i] > 0) { data[i] = vSum[i] / wSum[i]; valid[i] = 1; }
        else rem++;
      }
    }
    return rem;
  };

  if (sweepPass() > 0) sweepPass();
  return data;
}

/** 拼接后的 DEM 栅格，按经纬度双线性采样；构造时做 4 向距离加权坏点/缺瓦片修复 */
export class DemMosaic {
  constructor(range, heights) {
    this.range = range;
    this.w = (range.x1 - range.x0 + 1) * 256;
    this.h = (range.y1 - range.y0 + 1) * 256;
    this.data = repairDemVoids(heights, this.w, this.h);
    this.ox = range.x0 * 256;
    this.oy = range.y0 * 256;
  }

  px(ix, iy) {
    const x = Math.max(0, Math.min(this.w - 1, ix)), y = Math.max(0, Math.min(this.h - 1, iy));
    return this.data[y * this.w + x];
  }

  sample(lon, lat) {
    const [gx, gy] = mercPx(lon, lat, this.range.z);
    const fx = gx - this.ox - 0.5, fy = gy - this.oy - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), dx = fx - x0, dy = fy - y0;
    return this.px(x0, y0) * (1 - dx) * (1 - dy) + this.px(x0 + 1, y0) * dx * (1 - dy)
      + this.px(x0, y0 + 1) * (1 - dx) * dy + this.px(x0 + 1, y0 + 1) * dx * dy;
  }
}

export const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * 画面用的路面高度：保留路线校准后的坡度（与骑行台阻力一致），
 * 再加上与 DEM 的大尺度偏差（σ=300 m 平滑），使路面整体贴合地形、不出现深沟或悬空。
 */
export function visualRoadProfile(dist, ele, demAtRoute, sigmaM = 300) {
  const diff = demAtRoute.map((h, i) => h - ele[i]);
  const off = gaussianSmooth(diff, dist, sigmaM);
  return ele.map((e, i) => e + off[i]);
}

/** Chaikin 平滑折线（两轮），同时按比例插值沿线距离，路面弯道更圆顺 */
export function chaikin(xs, zs, ds, rounds = 2) {
  let X = xs, Z = zs, D = ds;
  for (let r = 0; r < rounds; r++) {
    const nx = [X[0]], nz = [Z[0]], nd = [D[0]];
    for (let i = 0; i < X.length - 1; i++) {
      for (const t of [0.25, 0.75]) {
        nx.push(X[i] + (X[i + 1] - X[i]) * t);
        nz.push(Z[i] + (Z[i + 1] - Z[i]) * t);
        nd.push(D[i] + (D[i + 1] - D[i]) * t);
      }
    }
    nx.push(X[X.length - 1]); nz.push(Z[Z.length - 1]); nd.push(D[D.length - 1]);
    X = nx; Z = nz; D = nd;
  }
  return { x: X, z: Z, d: D };
}

/** 只延伸渲染用路床，骑手定位、里程和阻力仍取原始路线。 */
export function extendRoadPath({ x, z, d }, length = 32) {
  function end(i, step) {
    let j = i + step;
    const out = { x: [], z: [], d: [] };
    // 平滑后相邻采样点可能重叠，取约 4 米的切向，避免起点小抖动放大。
    while (j + step >= 0 && j + step < x.length && Math.hypot(x[i] - x[j], z[i] - z[j]) < 4) j += step;
    const norm = Math.hypot(x[i] - x[j], z[i] - z[j]);
    if (!norm) return out;
    const n = Math.ceil(length / 2);
    for (let k = 0; k < n; k++) {
      const delta = (step > 0 ? n - k : k + 1) * length / n;
      out.x.push(x[i] + (x[i] - x[j]) * delta / norm);
      out.z.push(z[i] + (z[i] - z[j]) * delta / norm);
      out.d.push(d[i] - step * delta);
    }
    return out;
  }
  const a = end(0, 1), b = end(x.length - 1, -1);
  return { x: a.x.concat(x, b.x), z: a.z.concat(z, b.z), d: a.d.concat(d, b.d) };
}

/** 有序数组二分：返回 lo 使 arr[lo] <= v < arr[lo+1] */
export function bisect(arr, v) {
  let lo = 0, hi = arr.length - 1;
  if (v <= arr[0]) return 0;
  if (v >= arr[hi]) return hi - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= v) lo = mid; else hi = mid;
  }
  return lo;
}

/** 折线最近点查询（网格哈希），返回 {dist, d, x, z}：到折线的距离、对应沿线值与最近点坐标；坐标为 NaN 的点用来分隔多条折线 */
export class PolylineIndex {
  constructor(xs, zs, ds, cell = 40) {
    this.x = xs; this.z = zs; this.d = ds; this.cell = cell;
    this.grid = new Map();
    for (let i = 0; i < xs.length - 1; i++) {
      if (!Number.isFinite(xs[i]) || !Number.isFinite(xs[i + 1])) continue; // NaN 作为多条折线之间的分隔
      const minX = Math.floor(Math.min(xs[i], xs[i + 1]) / cell), maxX = Math.floor(Math.max(xs[i], xs[i + 1]) / cell);
      const minZ = Math.floor(Math.min(zs[i], zs[i + 1]) / cell), maxZ = Math.floor(Math.max(zs[i], zs[i + 1]) / cell);
      for (let cx = minX; cx <= maxX; cx++) for (let cz = minZ; cz <= maxZ; cz++) {
        const k = cx * 100003 + cz;
        let a = this.grid.get(k);
        if (!a) this.grid.set(k, (a = []));
        a.push(i);
      }
    }
  }

  /** maxR 以内的最近点；超出返回 null */
  nearest(px, pz, maxR) {
    const c = this.cell, r = Math.ceil(maxR / c);
    const cx0 = Math.floor(px / c), cz0 = Math.floor(pz / c);
    let best = maxR * maxR, bi = -1, bt = 0;
    for (let cx = cx0 - r; cx <= cx0 + r; cx++) for (let cz = cz0 - r; cz <= cz0 + r; cz++) {
      const segs = this.grid.get(cx * 100003 + cz);
      if (!segs) continue;
      for (const i of segs) {
        const ax = this.x[i], az = this.z[i], bx = this.x[i + 1] - ax, bz = this.z[i + 1] - az;
        const L = bx * bx + bz * bz;
        const t = L > 0 ? Math.max(0, Math.min(1, ((px - ax) * bx + (pz - az) * bz) / L)) : 0;
        const dx = ax + bx * t - px, dz = az + bz * t - pz;
        const q = dx * dx + dz * dz;
        if (q < best) { best = q; bi = i; bt = t; }
      }
    }
    if (bi < 0) return null;
    const ax = this.x[bi], az = this.z[bi];
    return {
      dist: Math.sqrt(best),
      d: this.d[bi] + (this.d[bi + 1] - this.d[bi]) * bt,
      x: ax + (this.x[bi + 1] - ax) * bt,
      z: az + (this.z[bi + 1] - az) * bt,
    };
  }

  /** 多趟路线（如发卡弯上下折返段）安全地形融合查询，消除山坡中线 Voronoi 断崖 */
  nearestBlend(px, pz, maxR, roadHAt) {
    const c = this.cell, r = Math.ceil(maxR / c);
    const cx0 = Math.floor(px / c), cz0 = Math.floor(pz / c);
    const maxQ = maxR * maxR;
    const seen = new Set();
    const cands = [];
    for (let cx = cx0 - r; cx <= cx0 + r; cx++) for (let cz = cz0 - r; cz <= cz0 + r; cz++) {
      const segs = this.grid.get(cx * 100003 + cz);
      if (!segs) continue;
      for (const i of segs) {
        if (seen.has(i)) continue;
        seen.add(i);
        const ax = this.x[i], az = this.z[i], bx = this.x[i + 1] - ax, bz = this.z[i + 1] - az;
        const L = bx * bx + bz * bz;
        const t = L > 0 ? Math.max(0, Math.min(1, ((px - ax) * bx + (pz - az) * bz) / L)) : 0;
        const x = ax + bx * t, z = az + bz * t;
        const dx = x - px, dz = z - pz;
        const q = dx * dx + dz * dz;
        if (q < maxQ) {
          cands.push({ dist: Math.sqrt(q), d: this.d[i] + (this.d[i + 1] - this.d[i]) * t, x, z });
        }
      }
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.d - b.d);
    const passes = [];
    let cur = cands[0];
    for (let i = 1; i < cands.length; i++) {
      const p = cands[i];
      if (p.d - cur.d <= 48) {
        if (p.dist < cur.dist) cur = p;
      } else {
        passes.push(cur);
        cur = p;
      }
    }
    passes.push(cur);

    if (passes.length === 1) {
      const p0 = passes[0];
      const w = 1 - smoothstep(ROAD_HALF_W + 1, 28, p0.dist);
      return { dist: p0.dist, d: p0.d, x: p0.x, z: p0.z, roadH: roadHAt(p0.d), blendW: w };
    }

    let minP = passes[0], vhSum = 0, vwSum = 0, blendW = 0;
    for (const pk of passes) {
      if (pk.dist < minP.dist) minP = pk;
      const wk = (1 - smoothstep(ROAD_HALF_W + 0.5, maxR, pk.dist))
        / Math.max(0.04, Math.max(0, pk.dist - ROAD_HALF_W) + 0.18) ** 2.6;
      vhSum += wk * roadHAt(pk.d);
      vwSum += wk;
      const bw = 1 - smoothstep(ROAD_HALF_W + 1, 28, pk.dist);
      if (bw > blendW) blendW = bw;
    }
    const roadH = vwSum > 0 ? vhSum / vwSum : roadHAt(minP.d);
    return { dist: minP.dist, d: minP.d, x: minP.x, z: minP.z, roadH, blendW };
  }
}

/** 路面与路肩的地面高度：路面平整，4.5–28 m 之间平滑过渡到原始地形（形成路堑或路堤） */
export const ROAD_HALF_W = 3.5;
export function blendGround(dem, roadH, distToRoad, blendW = null) {
  const w = blendW != null ? (1 - blendW) : smoothstep(ROAD_HALF_W + 1, 28, distToRoad);
  return roadH + (dem - roadH) * w;
}

// 把侧路铺在已经三角化的地面上。每个路段先裁到 4 m 网格，再沿与地形一致的对角线
// 切开，保证任意内点都贴地。直接采样两条路缘会在中间穿过地形，露出锯齿状三角块。
function clipRoad(poly, ax, az, offset) {
  const out = [];
  let p = poly.at(-1);
  let a = ax * p[0] + az * p[1] - offset;
  for (const q of poly) {
    const b = ax * q[0] + az * q[1] - offset;
    if (a * b < 0) {
      const t = a / (a - b);
      out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]),
        p[2] + t * (q[2] - p[2]), p[3] + t * (q[3] - p[3])]);
    }
    if (b >= 0) out.push(q);
    a = b;
    p = q;
  }
  return out;
}

export function drapeSideRoad(quad, step, heightAt, positions, uvs, indices) {
  const xs = quad.map(p => p[0]), zs = quad.map(p => p[1]);
  const xEnd = Math.max(...xs), zEnd = Math.max(...zs);
  const x0 = Math.floor(Math.min(...xs) / step) * step, z0 = Math.floor(Math.min(...zs) / step) * step;
  for (let x = x0; x < xEnd; x += step) {
    let strip = clipRoad(quad, 1, 0, x);
    if (strip.length < 3) continue;
    strip = clipRoad(strip, -1, 0, -x - step);
    if (strip.length < 3) continue;
    for (let z = z0; z < zEnd; z += step) {
      let cell = clipRoad(strip, 0, 1, z);
      if (cell.length < 3) continue;
      cell = clipRoad(cell, 0, -1, -z - step);
      if (cell.length < 3) continue;
      const a = heightAt(x, z), b = heightAt(x + step, z);
      const c = heightAt(x, z + step), d = heightAt(x + step, z + step);
      for (const sign of [-1, 1]) {
        const tri = clipRoad(cell, sign, sign, sign * (x + z + step));
        if (tri.length < 3) continue;
        const start = positions.length / 3;
        for (const [px, pz, u, v] of tri) {
          const tx = (px - x) / step, tz = (pz - z) / step;
          const h = sign < 0 ? a + tx * (b - a) + tz * (c - a) : d + (1 - tx) * (c - d) + (1 - tz) * (b - d);
          positions.push(px, h + 0.004, pz);
          uvs.push(u, v);
        }
        for (let k = 2; k < tri.length; k++) indices.push(start, start + k - 1, start + k);
      }
    }
  }
}

/**
 * 按卫星影像颜色判断是否种树：偏绿或深色、且不是灰白（道路、建筑、裸地）。
 * 返回 0（不种）、1（阔叶）、2（针叶，更深更冷的绿）。
 */
export function classifyVegetation(r, g, b) {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const sat = max > 0 ? (max - min) / max : 0;
  if (lum > 120 || lum < 12) return 0; // 太亮：路、房顶、裸土；太黑：阴影或水
  const greenish = g >= r * 0.97 && g >= b * 0.95;
  if (!greenish && !(lum < 70 && sat > 0.12 && r < g * 1.15)) return 0;
  if (sat < 0.08 && lum > 80) return 0; // 灰色硬化地面
  return lum < 62 && b > r * 0.85 ? 2 : 1;
}

/** 确定性伪随机（种树位置、尺寸可复现） */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** OSM 建筑高度：height 优先，其次 building:levels × 3 m，再按类型给默认值 */
export function buildingHeight(tags = {}) {
  const h = parseFloat(tags.height);
  if (h > 0 && h < 400) return h;
  const lv = parseFloat(tags['building:levels']);
  if (lv > 0 && lv < 120) return lv * 3 + 1;
  const kind = tags.building;
  if (['house', 'detached', 'hut', 'shed', 'garage', 'roof', 'farm_auxiliary'].includes(kind)) return 4.5;
  if (['apartments', 'residential'].includes(kind)) return 18;
  if (['temple', 'religious', 'church'].includes(kind)) return 8;
  return 7;
}

/** 把 OSM 多边形关系的若干 outer 成员线首尾相接拼成闭合环；拼不上的丢弃。点为 {lat, lon} */
export function joinRings(ways) {
  const same = (a, b) => a && b && a.lat === b.lat && a.lon === b.lon;
  const pool = ways.filter((w) => w && w.length >= 2).map((w) => w.slice());
  const rings = [];
  while (pool.length) {
    let ring = pool.shift();
    let grown = true;
    while (!same(ring[0], ring[ring.length - 1]) && grown) {
      grown = false;
      const end = ring[ring.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i];
        if (same(w[0], end)) ring = ring.concat(w.slice(1));
        else if (same(w[w.length - 1], end)) ring = ring.concat(w.slice(0, -1).reverse());
        else continue;
        pool.splice(i, 1);
        grown = true;
        break;
      }
    }
    if (same(ring[0], ring[ring.length - 1]) && ring.length >= 4) rings.push(ring);
  }
  return rings;
}

/** Overpass 查询：路线周边的建筑、其它道路、水面（bbox 为 [w, s, e, n]） */
export function overpassQuery([w, s, e, n]) {
  const bb = `(${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)})`;
  const hw = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|track)$';
  return `[out:json][timeout:40];(way["building"]${bb};relation["building"]${bb};way["highway"~"${hw}"]${bb};`
    + `way["natural"="water"]${bb};relation["natural"="water"]${bb};way["landuse"="reservoir"]${bb};relation["landuse"="reservoir"]${bb};);out geom;`;
}

/** OSM 道路宽度（米，粗略按等级） */
export function highwayWidth(kind = '') {
  const k = kind.replace(/_link$/, '');
  return { motorway: 14, trunk: 12, primary: 10, secondary: 8, tertiary: 7, unclassified: 5.5, residential: 5, living_street: 4.5, service: 3.5, track: 2.8 }[k] ?? 4;
}

/** 射线法判断点 (px, pz) 是否在多边形环 pts = [[x, z], ...] 内部 */
export function pointInRing(px, pz, pts) {
  if (!pts || pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], zi = pts[i][1];
    const xj = pts[j][0], zj = pts[j][1];
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** 水域不生成植被。大湖岸边按岸线分段留出视野，岛屿沿用原植被。 */
export function prepareWater(water, proj, demLocal) {
  const local = (p) => proj.toLocal(p.lon, p.lat);
  const lakes = [];
  for (const w of water) {
    const ring = w.ring.map(local);
    if (ring.length < 4) continue;
    const pts = ring.slice(0, -1);
    const xs = ring.map(p => p[0]), zs = ring.map(p => p[1]);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...zs), bottom = Math.max(...zs);
    const shore = (right - left) * (bottom - top) > 250000
      ? new PolylineIndex(xs, zs, xs, 96) : null;
    const shoreHeights = [];
    for (let i = 0; i < pts.length; i++) {
      const A = pts[i], B = pts[(i + 1) % pts.length];
      const steps = Math.max(1, Math.min(8, Math.ceil(Math.hypot(B[0] - A[0], B[1] - A[1]) / 30)));
      for (let s = 0; s < steps; s++) {
        const f = s / steps;
        shoreHeights.push(demLocal(A[0] + (B[0] - A[0]) * f, A[1] + (B[1] - A[1]) * f));
      }
    }
    const level = waterLevelFromShore(shoreHeights);
    const holes = (w.holes || []).map(h => h.slice(0, -1).map(local)).filter(h => h.length >= 3);
    lakes.push({ pts, left, right, top, bottom, shore, holes, level });
  }
  const find = (x, z, tall = false) => {
    for (const lake of lakes) {
      const margin = tall && lake.shore ? 90 : 0;
      if (x < lake.left - margin || x > lake.right + margin || z < lake.top - margin || z > lake.bottom + margin) continue;
      if (pointInRing(x, z, lake.pts)) {
        if (lake.holes.some(h => pointInRing(x, z, h))) continue;
        return lake;
      }
      if (!margin) continue;
      const edge = lake.shore.nearest(x, z, margin);
      if (edge && edge.dist < 52 + 23 * Math.sin(edge.x / 47) + 15 * Math.cos(edge.z / 33)) return lake;
    }
    return null;
  };
  return {
    lakes,
    exclude: (x, z, tall) => !!find(x, z, tall),
    // 只压低轮廓内突出水面的 DEM，岛屿与岸外不变，路床仍由轨迹决定。
    bed(x, z, h) {
      const lake = find(x, z);
      return lake ? Math.min(h, lake.level - 0.5) : h;
    },
  };
}

function geoRingSignedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j].lon * ring[i].lat - ring[i].lon * ring[j].lat;
  }
  return 0.5 * a;
}

function geoRingTestPoint(ring) {
  const n = ring.length > 1 && ring[0].lat === ring[ring.length - 1].lat && ring[0].lon === ring[ring.length - 1].lon
    ? ring.length - 1
    : ring.length;
  let lon = 0, lat = 0;
  for (let i = 0; i < n; i++) {
    lon += ring[i].lon;
    lat += ring[i].lat;
  }
  return n > 0 ? [lon / n, lat / n] : [ring[0].lon, ring[0].lat];
}

/**
 * 判断平面多边形 pts = [[x, z], ...]（未闭合，顶点数 >= 3）是否近似矩形，
 * 并给出 (x, -z) 右手系有向面积与主轴有向包围盒（u 始终为长轴/屋脊方向，v 为山墙跨度方向）。
 */
export function isNearlyRectangular(pts, minFill = 0.78) {
  if (!pts || pts.length < 3) {
    return {
      rectangular: false,
      area: 0,
      obb: { cx: 0, cz: 0, ux: 1, uz: 0, vx: 0, vz: 1, u0: 0, u1: 0, v0: 0, v1: 0 },
    };
  }
  const n = pts.length;
  let area2 = 0, cxAcc = 0, czAcc = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const xi = pts[i][0], zi = pts[i][1];
    const xj = pts[j][0], zj = pts[j][1];
    const d = xj * zi - xi * zj;
    area2 += d;
    cxAcc += (xi + xj) * d;
    czAcc += (zi + zj) * d;
  }
  const area = 0.5 * area2;
  let cx = 0, cz = 0;
  if (Math.abs(area) > 1e-9) {
    cx = cxAcc / (3 * area2);
    cz = czAcc / (3 * area2);
  } else {
    for (let i = 0; i < n; i++) { cx += pts[i][0]; cz += pts[i][1]; }
    cx /= n; cz /= n;
  }

  let sxx = 0, szz = 0, sxz = 0;
  const sgn = area >= 0 ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const xi = pts[i][0] - cx, zi = pts[i][1] - cz;
    const xj = pts[j][0] - cx, zj = pts[j][1] - cz;
    const d = (xj * zi - xi * zj) * sgn;
    sxx += d * (xi * xi + xi * xj + xj * xj);
    szz += d * (zi * zi + zi * zj + zj * zj);
    sxz += 0.5 * d * (2 * xi * zi + xi * zj + xj * zi + 2 * xj * zj);
  }

  let ang;
  if (Math.hypot(2 * sxz, sxx - szz) > 1e-6 * (sxx + szz)) {
    ang = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  } else {
    let c4 = 0, s4 = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const dx = pts[j][0] - pts[i][0], dz = pts[j][1] - pts[i][1];
      const len = Math.hypot(dx, dz);
      if (len > 1e-9) {
        const a4 = 4 * Math.atan2(dz, dx);
        c4 += len * Math.cos(a4);
        s4 += len * Math.sin(a4);
      }
    }
    ang = 0.25 * Math.atan2(s4, c4);
  }

  let ux = Math.cos(ang), uz = Math.sin(ang);
  let vx = -uz, vz = ux;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const dx = pts[i][0] - cx, dz = pts[i][1] - cz;
    const u = dx * ux + dz * uz;
    const v = dx * vx + dz * vz;
    if (u < u0) u0 = u;
    if (u > u1) u1 = u;
    if (v < v0) v0 = v;
    if (v > v1) v1 = v;
  }
  if (u1 - u0 < v1 - v0) {
    const tux = ux, tuz = uz, tu0 = u0, tu1 = u1;
    ux = vx; uz = vz;
    vx = -tux; vz = -tuz;
    u0 = v0; u1 = v1;
    v0 = -tu1; v1 = -tu0;
  }
  const obbArea = (u1 - u0) * (v1 - v0);
  return {
    rectangular: obbArea > 1 && Math.abs(area) / obbArea >= minFill,
    area,
    obb: { cx, cz, ux, uz, vx, vz, u0, u1, v0, v1 },
  };
}

/** 多圈路线截取单圈几何，避免路面、护栏等重复叠加多份网格 */
export function singleLapRoute(route) {
  const laps = Number(route?.json?.laps) || 1;
  if (laps > 1 && route?.d?.length > laps) {
    const n = Math.floor((route.d.length - 1) / laps) + 1;
    return {
      lon: route.lon.slice(0, n),
      lat: route.lat.slice(0, n),
      ele: route.ele.slice(0, n),
      d: route.d.slice(0, n),
      length: route.d[n - 1],
      singleLap: true,
    };
  }
  return {
    lon: route.lon,
    lat: route.lat,
    ele: route.ele,
    d: route.d,
    length: route.length,
    singleLap: false,
  };
}

/** 由岸线采样高程估算水面高度（取 20% 分位，防止大坝下游单个低点拉低整个水库） */
export function waterLevelFromShore(heights) {
  const sorted = Array.from(heights || []).filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.2)] : 0;
}

/** 把 Overpass JSON 整理成建筑、道路、水面三类（点为 {lat, lon}，多边形含 inner 镂空环 holes） */
export function parseOsm(json) {
  const buildings = [], roads = [], water = [];
  for (const el of json?.elements || []) {
    const tags = el.tags || {};
    const isWater = tags.natural === 'water' || tags.landuse === 'reservoir';
    if (el.type === 'way' && Array.isArray(el.geometry)) {
      const g = el.geometry;
      const closed = g.length >= 4 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
      if (tags.building && closed) buildings.push({ ring: g, holes: [], tags });
      else if (isWater && closed) water.push({ ring: g, holes: [], tags });
      else if (tags.highway && !tags.building) roads.push({ line: g, tags, width: highwayWidth(tags.highway) });
    } else if (el.type === 'relation' && Array.isArray(el.members)) {
      const outers = el.members.filter((m) => m.type === 'way' && m.role !== 'inner' && Array.isArray(m.geometry)).map((m) => m.geometry);
      const inners = el.members.filter((m) => m.type === 'way' && m.role === 'inner' && Array.isArray(m.geometry)).map((m) => m.geometry);
      const outerRings = joinRings(outers);
      const innerRings = joinRings(inners);
      const outerMeta = outerRings.map((ring) => ({
        ring,
        pts: ring.map((p) => [p.lon, p.lat]),
        absArea: Math.abs(geoRingSignedArea(ring)),
        holes: [],
      }));
      for (const inner of innerRings) {
        const innerArea = Math.abs(geoRingSignedArea(inner));
        const p0 = inner[0];
        const [cx, cy] = geoRingTestPoint(inner);
        let bestOuter = null;
        for (const om of outerMeta) {
          if (om.absArea <= innerArea) continue;
          if (pointInRing(p0.lon, p0.lat, om.pts) || pointInRing(cx, cy, om.pts)) {
            if (!bestOuter || om.absArea < bestOuter.absArea) bestOuter = om;
          }
        }
        if (bestOuter) bestOuter.holes.push(inner);
      }
      for (const om of outerMeta) {
        if (tags.building) buildings.push({ ring: om.ring, holes: om.holes, tags });
        else if (isWater) water.push({ ring: om.ring, holes: om.holes, tags });
      }
    }
  }
  return { buildings, roads, water };
}
