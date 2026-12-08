// 网页内导入 GPX 生成路线：解析 → 每 10 m 重采样 → 高程（GPX 自带或 Terrarium 地形瓦片）
// → Hampel 去尖刺 → 高斯平滑 → ±50 m 中心差分坡度。与 tools/build_route.py 同一套处理，
// 但没有双源融合与实骑校准，结果只作个人路线使用。

const R_EARTH = 6371000;
export const STEP_M = 10;
export const SIGMA_M = 40;
const MAX_LENGTH_M = 300000;

export function haversine(lon1, lat1, lon2, lat2) {
  const p1 = (lat1 * Math.PI) / 180, p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1, dl = ((lon2 - lon1) * Math.PI) / 180;
  return 2 * R_EARTH * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2));
}

/** 解析 GPX：优先轨迹点 trkpt，其次路线点 rtept；返回 { name, points: [{lat, lon, ele|null}] } */
export function parseGpx(text) {
  const pick = (tag) => {
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
    const out = [];
    for (const m of text.matchAll(re)) {
      const lat = Number(/\blat\s*=\s*["']([-\d.eE+]+)["']/.exec(m[1])?.[1]);
      const lon = Number(/\blon\s*=\s*["']([-\d.eE+]+)["']/.exec(m[1])?.[1]);
      const eleM = m[2] && /<ele>\s*([-\d.eE+]+)\s*<\/ele>/.exec(m[2]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) out.push({ lat, lon, ele: eleM ? Number(eleM[1]) : null });
    }
    return out;
  };
  let points = pick('trkpt');
  if (points.length < 2) points = pick('rtept');
  const nameM = /<(?:trk|rte|metadata)\b[^>]*>[\s\S]*?<name>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/name>/.exec(text);
  const ENT = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  const name = nameM?.[1]?.trim().replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ENT[e]) || null;
  return { name, points };
}

/** 沿线按固定间距重采样；ele 为 null 的点不参与高程插值（之后另取高程） */
export function resample(points, step = STEP_M) {
  const pts = points.filter((p, i) => i === 0 || haversine(points[i - 1].lon, points[i - 1].lat, p.lon, p.lat) > 0.01);
  const out = [{ ...pts[0] }];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const seg = haversine(a.lon, a.lat, b.lon, b.lat);
    let pos = step - carry;
    while (pos <= seg && seg > 0) {
      const t = pos / seg;
      out.push({
        lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t,
        ele: a.ele != null && b.ele != null ? a.ele + (b.ele - a.ele) * t : null,
      });
      pos += step;
    }
    carry = seg - (pos - step);
  }
  const last = pts[pts.length - 1], tail = out[out.length - 1];
  if (haversine(tail.lon, tail.lat, last.lon, last.lat) > step * 0.3) out.push({ ...last });
  const dist = [0];
  for (let i = 1; i < out.length; i++) dist.push(dist[i - 1] + haversine(out[i - 1].lon, out[i - 1].lat, out[i].lon, out[i].lat));
  return { pts: out, dist };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** 滑窗中位数异常剔除（与 build_route.py 相同阈值：3σ 且至少 8 m） */
export function hampel(values, half = 5, nSigma = 3) {
  const out = values.slice();
  let replaced = 0;
  for (let i = 0; i < values.length; i++) {
    const win = values.slice(Math.max(0, i - half), i + half + 1);
    const med = median(win);
    const mad = median(win.map((v) => Math.abs(v - med))) * 1.4826;
    if (Math.abs(values[i] - med) > Math.max(nSigma * mad, 8)) { out[i] = med; replaced++; }
  }
  return { values: out, replaced };
}

export function gaussianSmooth(values, dist, sigma = SIGMA_M) {
  if (!(sigma > 0)) return values.slice();
  const out = [];
  let j0 = 0;
  for (let i = 0; i < dist.length; i++) {
    const d = dist[i];
    while (dist[j0] < d - 3 * sigma) j0++;
    let num = 0, den = 0;
    for (let j = j0; j < dist.length && dist[j] <= d + 3 * sigma; j++) {
      const w = Math.exp(-0.5 * ((dist[j] - d) / sigma) ** 2);
      num += w * values[j]; den += w;
    }
    out.push(num / den);
  }
  return out;
}

export function grades(ele, dist, half = 50) {
  const n = ele.length, out = [];
  for (let i = 0; i < n; i++) {
    let a = i, b = i;
    while (a > 0 && dist[i] - dist[a] < half) a--;
    while (b < n - 1 && dist[b] - dist[i] < half) b++;
    out.push(dist[b] > dist[a] ? ((ele[b] - ele[a]) / (dist[b] - dist[a])) * 100 : 0);
  }
  return out;
}

/** 线性插补缺失高程（两端用最近值），O(n) */
function fillGaps(ele) {
  const n = ele.length, prev = new Array(n), next = new Array(n);
  for (let i = 0, l = -1; i < n; i++) { if (ele[i] != null) l = i; prev[i] = l; }
  for (let i = n - 1, r = -1; i >= 0; i--) { if (ele[i] != null) r = i; next[i] = r; }
  if (prev[n - 1] < 0) return null;
  return ele.map((v, i) => {
    if (v != null) return v;
    const l = prev[i], r = next[i];
    return l < 0 ? ele[r] : r < 0 ? ele[l] : ele[l] + ((ele[r] - ele[l]) * (i - l)) / (r - l);
  });
}

/**
 * 由 GPX 文本生成路线 JSON（schema velorealm.route/1）。
 * @param {string} text GPX
 * @param {{name?: string, demElevation?: (pts) => Promise<number[]>, preferDem?: boolean}} opt
 *   demElevation：取地形高程的函数（浏览器里用 Terrarium 瓦片）；GPX 自带高程不足 80% 或 preferDem 时使用
 */
export async function buildRouteFromGpx(text, opt = {}) {
  const gpx = parseGpx(text);
  if (gpx.points.length < 2) throw new Error('GPX 里没有轨迹点（trkpt）或路线点（rtept）');
  // 高程覆盖率按原始点判断；够用时先在原始点上插补缺口，再重采样（否则一个缺口会让两侧整段都缺）
  const hasEle = gpx.points.filter((p) => p.ele != null).length / gpx.points.length;
  const useGpxEle = hasEle >= 0.8 && !opt.preferDem;
  if (useGpxEle) {
    const filled = fillGaps(gpx.points.map((p) => p.ele));
    gpx.points = gpx.points.map((p, i) => ({ ...p, ele: filled[i] }));
  }
  const { pts, dist } = resample(gpx.points);
  const L = dist[dist.length - 1];
  if (L < 200) throw new Error(`路线太短（${Math.round(L)} m）`);
  if (L > MAX_LENGTH_M) throw new Error(`路线太长（${(L / 1000).toFixed(0)} km，上限 ${MAX_LENGTH_M / 1000} km）`);

  let raw, source;
  if (useGpxEle) { raw = pts.map((p) => p.ele); source = 'GPX 自带高程'; }
  else if (opt.demElevation) { raw = await opt.demElevation(pts); source = 'Terrarium z14 地形瓦片'; }
  else throw new Error('GPX 没有高程，且当前环境取不到地形数据');

  const { values: clean, replaced } = hampel(raw);
  const ele = gaussianSmooth(clean, dist, SIGMA_M);
  const grade = grades(ele, dist);
  let gain = 0;
  for (let i = 1; i < ele.length; i++) gain += Math.max(0, ele[i] - ele[i - 1]);
  const loop = haversine(pts[0].lon, pts[0].lat, pts.at(-1).lon, pts.at(-1).lat) < 150 && L > 1000;
  const name = (opt.name || gpx.name || opt.fallbackName || '导入的路线').slice(0, 40);
  const id = `u-${Date.now().toString(36)}`;
  return {
    schema: 'velorealm.route/1', id, name, region: '我导入的', type: loop ? 'loop' : 'custom', imported: true,
    description: `由 GPX 导入（${new Date().toLocaleDateString()}）`, built: new Date().toISOString().slice(0, 10),
    processing: { step_m: STEP_M, smooth_sigma_m: SIGMA_M, grade_half_span_m: 50, elevation: source, spike_points: replaced, calibrated: false },
    summary: { length_m: Math.round(L * 10) / 10, gain_m: Math.round(gain * 10) / 10, net_m: Math.round((ele.at(-1) - ele[0]) * 10) / 10 },
    segments: [{ id: 'all', name: '全程', timed: true, start_m: 0, end_m: Math.round(L * 10) / 10 }],
    attribution: ['用户导入的 GPX', ...(source.startsWith('Terrarium') ? ['Elevation: Mapzen/AWS Terrain Tiles (Terrarium)'] : [])],
    points: {
      fields: ['d', 'lat', 'lon', 'ele', 'grade'],
      data: pts.map((p, i) => [Math.round(dist[i] * 10) / 10, Math.round(p.lat * 1e6) / 1e6, Math.round(p.lon * 1e6) / 1e6, Math.round(ele[i] * 10) / 10, Math.round(grade[i] * 10) / 10]),
    },
  };
}

/** 浏览器：从 Terrarium z14 瓦片取高程（与地图 3D 地形同一数据源） */
export function terrariumSampler(z = 14) {
  const tiles = new Map();
  const tile = (x, y) => {
    const key = `${x}/${y}`;
    if (!tiles.has(key)) {
      tiles.set(key, (async () => {
        const res = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`);
        if (!res.ok) throw new Error(`地形瓦片 ${key} 下载失败（HTTP ${res.status}）`);
        const bmp = await createImageBitmap(await res.blob());
        try {
          const cv = new OffscreenCanvas(256, 256);
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(bmp, 0, 0);
          return ctx.getImageData(0, 0, 256, 256).data;
        } finally {
          bmp.close();
        }
      })());
    }
    return tiles.get(key);
  };
  const n = 2 ** z;
  return async (pts) => {
    const out = [];
    for (const p of pts) {
      const la = (p.lat * Math.PI) / 180;
      const gx = ((p.lon + 180) / 360) * n * 256 - 0.5;
      const gy = ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * n * 256 - 0.5;
      const x0 = Math.floor(gx), y0 = Math.floor(gy), dx = gx - x0, dy = gy - y0;
      const px = async (X, Y) => {
        const d = await tile(Math.floor(X / 256), Math.floor(Y / 256));
        const i = (((Y % 256) + 256) % 256 * 256 + (((X % 256) + 256) % 256)) * 4;
        return d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
      };
      const [a, b, c, e] = await Promise.all([px(x0, y0), px(x0 + 1, y0), px(x0, y0 + 1), px(x0 + 1, y0 + 1)]);
      out.push(a * (1 - dx) * (1 - dy) + b * dx * (1 - dy) + c * (1 - dx) * dy + e * dx * dy);
    }
    return out;
  };
}
