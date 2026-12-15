// 网页内导入 GPX / TCX / FIT 生成路线：解析 → 每 10 m 重采样 → 高程（文件自带或 Terrarium 地形瓦片）
// → Hampel 去尖刺 → 高斯平滑 → ±50 m 中心差分坡度。与 tools/build_route.py 同一套处理，
// 但没有双源融合与实骑校准，结果只作个人路线使用。
import { t, localeTag } from './i18n.js';
import { fmtDistU, fmtEleU } from './units.js';

const R_EARTH = 6371000;
export const STEP_M = 10;
export const SIGMA_M = 40;
const MAX_LENGTH_M = 300000;
const XML_ENT = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decodeXmlEntities = (s) => String(s ?? '').trim().replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => XML_ENT[e]);
const SEMI_TO_DEG = 180 / 2 ** 31;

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
  const name = decodeXmlEntities(nameM?.[1]) || null;
  return { name, points };
}

/** 解析 TCX（Garmin Training Center XML）：提取 Trackpoint 经纬度与可选海拔 */
export function parseTcx(text) {
  const s = String(text || '');
  const points = [];
  for (const m of s.matchAll(/<Trackpoint\b[^>]*>([\s\S]*?)<\/Trackpoint>/gi)) {
    const body = m[1];
    const lat = Number(/<LatitudeDegrees>\s*([-\d.eE+]+)\s*<\/LatitudeDegrees>/i.exec(body)?.[1]);
    const lon = Number(/<LongitudeDegrees>\s*([-\d.eE+]+)\s*<\/LongitudeDegrees>/i.exec(body)?.[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleM = /<AltitudeMeters>\s*([-\d.eE+]+)\s*<\/AltitudeMeters>/i.exec(body);
    points.push({ lat, lon, ele: eleM ? Number(eleM[1]) : null });
  }
  const courseName = /<Course\b[^>]*>[\s\S]*?<Name>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/Name>/i.exec(s)?.[1];
  const notes = /<Notes>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/Notes>/i.exec(s)?.[1];
  const name = decodeXmlEntities(courseName || notes) || null;
  return { name, points };
}

/** 轻量纯 JS 二进制 FIT 路线解析（零外部依赖）：解析 record (20) 的经纬度与海拔，兼容小端/大端与扩展字段 */
export function parseFitRoute(rawBytes) {
  const bytes = rawBytes instanceof Uint8Array
    ? rawBytes
    : rawBytes instanceof ArrayBuffer
      ? new Uint8Array(rawBytes)
      : Uint8Array.from(rawBytes || []);
  if (bytes.byteLength < 14) throw new Error(t`不是有效的 FIT 文件（文件过短）`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = dv.getUint8(0);
  if (headerSize < 12 || headerSize > bytes.byteLength) throw new Error(t`不是有效的 FIT 文件头`);
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') throw new Error(t`不是有效的 FIT 文件（缺少 .FIT 标识）`);
  const dataSize = dv.getUint32(4, true);
  const dataEnd = Math.min(bytes.byteLength, headerSize + dataSize);
  const defs = new Map();
  const points = [];
  let name = null;
  const td = new TextDecoder();

  let o = headerSize;
  while (o < dataEnd) {
    const hdr = dv.getUint8(o++);
    if ((hdr & 0x80) === 0 && (hdr & 0x40) !== 0) {
      // Definition message
      if (o + 5 > dataEnd) break;
      const local = hdr & 0x0f;
      const hasDev = (hdr & 0x20) !== 0;
      o += 1; // reserved
      const arch = dv.getUint8(o++);
      const le = arch === 0;
      const global = dv.getUint16(o, le);
      o += 2;
      const numFields = dv.getUint8(o++);
      if (o + numFields * 3 > dataEnd) break;
      const fields = [];
      let bodySize = 0;
      for (let i = 0; i < numFields; i++) {
        const fNum = dv.getUint8(o);
        const fSize = dv.getUint8(o + 1);
        const fType = dv.getUint8(o + 2);
        o += 3;
        fields.push([fNum, fSize, fType]);
        bodySize += fSize;
      }
      let devSize = 0;
      if (hasDev) {
        if (o >= dataEnd) break;
        const numDev = dv.getUint8(o++);
        if (o + numDev * 3 > dataEnd) break;
        for (let i = 0; i < numDev; i++) {
          devSize += dv.getUint8(o + 1);
          o += 3;
        }
      }
      defs.set(local, { global, le, fields, totalSize: bodySize + devSize });
      continue;
    }

    const local = (hdr & 0x80) !== 0 ? ((hdr >> 5) & 0x03) : (hdr & 0x0f);
    const def = defs.get(local);
    if (!def || o + def.totalSize > dataEnd) break;
    const recStart = o;
    if (def.global === 20) {
      let lat = null, lon = null, alt16 = null, alt32 = null;
      let p = recStart;
      for (const [fNum, fSize] of def.fields) {
        if (fNum === 0 && fSize === 4) {
          const v = dv.getInt32(p, def.le);
          if (v !== 0x7fffffff && v !== -0x80000000) lat = v * SEMI_TO_DEG;
        } else if (fNum === 1 && fSize === 4) {
          const v = dv.getInt32(p, def.le);
          if (v !== 0x7fffffff && v !== -0x80000000) lon = v * SEMI_TO_DEG;
        } else if (fNum === 2 && fSize === 2) {
          const v = dv.getUint16(p, def.le);
          if (v !== 0xffff) alt16 = v / 5 - 500;
        } else if (fNum === 78 && fSize === 4) {
          const v = dv.getUint32(p, def.le);
          if (v !== 0xffffffff) alt32 = v / 5 - 500;
        }
        p += fSize;
      }
      if (lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        points.push({ lat, lon, ele: alt32 != null ? alt32 : alt16 });
      }
    } else if (!name && (def.global === 31 || def.global === 26)) {
      const targetField = def.global === 31 ? 5 : 8;
      let p = recStart;
      for (const [fNum, fSize] of def.fields) {
        if (fNum === targetField && fSize > 0) {
          const raw = bytes.subarray(p, p + fSize);
          const nul = raw.indexOf(0);
          const s = td.decode(nul >= 0 ? raw.subarray(0, nul) : raw).trim();
          if (s) name = s;
        }
        p += fSize;
      }
    }
    o = recStart + def.totalSize;
  }
  return { name, points };
}

/** 沿线按固定间距重采样；ele 为 null 的点不参与高程插值（之后另取高程）；超过长度上限提前报错防止漂移点 OOM */
export function resample(points, step = STEP_M, maxLengthM = MAX_LENGTH_M) {
  const pts = points.filter((p, i) => i === 0 || haversine(points[i - 1].lon, points[i - 1].lat, p.lon, p.lat) > 0.01);
  const out = [{ ...pts[0] }];
  let carry = 0;
  let totalApprox = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const seg = haversine(a.lon, a.lat, b.lon, b.lat);
    totalApprox += seg;
    if (maxLengthM > 0 && totalApprox > maxLengthM + step * 2) {
      throw new Error(t`路线太长（${fmtDistU(totalApprox, 0)}，上限 ${fmtDistU(maxLengthM, 0)}）`);
    }
    let pos = step - carry;
    while (pos <= seg && seg > 0) {
      const f = pos / seg;
      out.push({
        lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f,
        ele: a.ele != null && b.ele != null ? a.ele + (b.ele - a.ele) * f : null,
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

const importedAttribution = (fmt) => t`用户导入的 ${fmt}`;

/**
 * 由解析后的轨迹点生成路线 JSON（schema velorealm.route/1），供 GPX / TCX / FIT 共用。
 */
export async function buildRouteFromPoints(parsed, opt = {}) {
  const fmt = opt.format || 'GPX';
  let rawPoints = Array.isArray(parsed?.points) ? parsed.points : [];
  if (rawPoints.length < 2) {
    throw new Error(fmt === 'GPX' ? t`GPX 里没有轨迹点（trkpt）或路线点（rtept）` : t`${fmt} 文件里没有足够的 GPS 轨迹点`);
  }
  // 高程覆盖率按原始点判断；够用时先在原始点上插补缺口，再重采样（否则一个缺口会让两侧整段都缺）
  const hasEle = rawPoints.filter((p) => p.ele != null && Number.isFinite(p.ele)).length / rawPoints.length;
  const useFileEle = hasEle >= 0.8 && !opt.preferDem;
  if (useFileEle) {
    const filled = fillGaps(rawPoints.map((p) => (Number.isFinite(p.ele) ? p.ele : null)));
    rawPoints = rawPoints.map((p, i) => ({ ...p, ele: filled[i] }));
  }
  const { pts, dist } = resample(rawPoints);
  const L = dist[dist.length - 1];
  if (L < 200) throw new Error(t`路线太短（${fmtEleU(L)}）`);
  if (L > MAX_LENGTH_M) throw new Error(t`路线太长（${fmtDistU(L, 0)}，上限 ${fmtDistU(MAX_LENGTH_M, 0)}）`);

  let raw, source;
  if (useFileEle) { raw = pts.map((p) => p.ele); source = t`${fmt} 自带高程`; }
  else if (opt.demElevation) { raw = await opt.demElevation(pts); source = t`Terrarium z14 地形瓦片`; }
  else throw new Error(t`${fmt} 没有高程，且当前环境取不到地形数据`);

  const { values: clean, replaced } = hampel(raw);
  const ele = gaussianSmooth(clean, dist, SIGMA_M);
  const grade = grades(ele, dist);
  let gain = 0;
  for (let i = 1; i < ele.length; i++) gain += Math.max(0, ele[i] - ele[i - 1]);
  const loop = haversine(pts[0].lon, pts[0].lat, pts.at(-1).lon, pts.at(-1).lat) < 150 && L > 1000;
  const name = String(opt.name || parsed?.name || opt.fallbackName || t`导入的路线`).trim().slice(0, 40) || t`导入的路线`;
  const id = `u-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
  return {
    schema: 'velorealm.route/1', id, name, region: t`我导入的`, type: loop ? 'loop' : 'custom', imported: true,
    description: t`由 ${fmt} 导入（${new Date().toLocaleDateString(localeTag())}）`, built: new Date().toISOString().slice(0, 10),
    processing: { step_m: STEP_M, smooth_sigma_m: SIGMA_M, grade_half_span_m: 50, elevation: source, spike_points: replaced, calibrated: false },
    summary: { length_m: Math.round(L * 10) / 10, gain_m: Math.round(gain * 10) / 10, net_m: Math.round((ele.at(-1) - ele[0]) * 10) / 10 },
    segments: [{ id: 'all', name: t`全程`, timed: true, start_m: 0, end_m: Math.round(L * 10) / 10 }],
    attribution: [importedAttribution(fmt), ...(source.startsWith('Terrarium') ? ['Elevation: Mapzen/AWS Terrain Tiles (Terrarium)'] : [])],
    points: {
      fields: ['d', 'lat', 'lon', 'ele', 'grade'],
      data: pts.map((p, i) => [Math.round(dist[i] * 10) / 10, Math.round(p.lat * 1e6) / 1e6, Math.round(p.lon * 1e6) / 1e6, Math.round(ele[i] * 10) / 10, Math.round(grade[i] * 10) / 10]),
    },
  };
}

/** 由 GPX 文本生成路线 JSON（schema velorealm.route/1） */
export async function buildRouteFromGpx(text, opt = {}) {
  return buildRouteFromPoints(parseGpx(text), { ...opt, format: 'GPX' });
}

/** 由 TCX 文本生成路线 JSON（schema velorealm.route/1） */
export async function buildRouteFromTcx(text, opt = {}) {
  return buildRouteFromPoints(parseTcx(text), { ...opt, format: 'TCX' });
}

/** 由 FIT 二进制生成路线 JSON（schema velorealm.route/1） */
export async function buildRouteFromFit(bytes, opt = {}) {
  return buildRouteFromPoints(parseFitRoute(bytes), { ...opt, format: 'FIT' });
}

/**
 * 由 VeloTrace `velotrace.ride-package` v1 数据包生成室内复骑路线 JSON（schema velorealm.route/1）。
 * 提取有效 GPS / 海拔点，沿用重采样、Hampel 去尖刺、高斯平滑与坡度算法，记录 source='velotrace' 与 velotraceActivityId。
 */
export async function buildRouteFromRidePackage(pkg, opt = {}) {
  if (!pkg || typeof pkg !== 'object' || pkg.format !== 'velotrace.ride-package' || pkg.format_version !== 1) {
    throw new Error(t`不是有效的 VeloTrace ride-package（仅支持 format_version = 1）`);
  }
  if (!Array.isArray(pkg.points) || pkg.points.length < 2) {
    throw new Error(t`VeloTrace 活动缺少足够的 GPS 轨迹点，无法生成室内复骑路线`);
  }
  const timed = [];
  let hasAnyTime = false;
  let needsSort = false;
  let prevMs = -Infinity;
  for (let idx = 0; idx < pkg.points.length; idx++) {
    const pt = pkg.points[idx];
    if (!pt || typeof pt !== 'object') continue;
    if (pt.lat == null || pt.lon == null || pt.lat === '' || pt.lon === '' || typeof pt.lat === 'boolean' || typeof pt.lon === 'boolean') continue;
    const lat = Number(pt.lat);
    const lon = Number(pt.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const rawEleVal = (pt.elevation_m != null && pt.elevation_m !== '' && typeof pt.elevation_m !== 'boolean')
      ? Number(pt.elevation_m)
      : ((pt.ele != null && pt.ele !== '' && typeof pt.ele !== 'boolean') ? Number(pt.ele) : null);
    const ms = pt.time != null ? Date.parse(pt.time) : NaN;
    if (Number.isFinite(ms)) {
      hasAnyTime = true;
      if (ms < prevMs) needsSort = true;
      prevMs = ms;
    }
    timed.push({ lat, lon, ele: rawEleVal != null && Number.isFinite(rawEleVal) ? rawEleVal : null, ms, idx });
  }
  if (hasAnyTime && needsSort) {
    timed.sort((a, b) => {
      const af = Number.isFinite(a.ms), bf = Number.isFinite(b.ms);
      if (af && bf && a.ms !== b.ms) return a.ms - b.ms;
      return a.idx - b.idx;
    });
  }
  const points = timed.map(({ lat, lon, ele }) => ({ lat, lon, ele }));
  if (points.length < 2) {
    throw new Error(t`该 VeloTrace 活动没有有效的 GPS 坐标（可能是纯室内骑行）`);
  }
  const act = pkg.activity && typeof pkg.activity === 'object' ? pkg.activity : {};
  const actName = String(act.name || '').trim() || t`VeloTrace 实骑路线`;
  const actId = act.id != null ? String(act.id).trim() : null;
  const route = await buildRouteFromPoints(
    { name: actName, points },
    { ...opt, format: 'VeloTrace', fallbackName: actName },
  );
  const startDay = typeof act.start_time === 'string' && act.start_time.length >= 10 ? act.start_time.slice(0, 10) : null;
  return {
    ...route,
    source: 'velotrace',
    velotraceActivityId: actId || null,
    region: t`VeloTrace 导入`,
    description: startDay ? t`来自 VeloTrace 实骑复骑（${startDay}）` : t`来自 VeloTrace 实骑复骑`,
    attribution: [t`来自 VeloTrace 实骑活动`, ...route.attribution.filter((a) => a !== importedAttribution('VeloTrace'))],
  };
}

/** 按扩展名导入路线文件：支持 .gpx / .tcx / .fit */
export async function buildRouteFromFile(fileName, content, opt = {}) {
  const ext = (/\.(\w+)$/.exec(String(fileName || ''))?.[1] || '').toLowerCase();
  const fallbackName = opt.fallbackName || String(fileName || '').replace(/\.\w+$/, '');
  if (ext === 'fit') return buildRouteFromFit(content, { ...opt, fallbackName });
  if (ext === 'tcx') return buildRouteFromTcx(typeof content === 'string' ? content : new TextDecoder().decode(content), { ...opt, fallbackName });
  if (ext === 'gpx' || !ext) return buildRouteFromGpx(typeof content === 'string' ? content : new TextDecoder().decode(content), { ...opt, fallbackName });
  throw new Error(t`不支持的路线文件格式（.${ext}），请使用 .gpx、.tcx 或 .fit`);
}

/** 将路线点位、坡度、爬升与分段完全反转，生成反向骑行路线 JSON */
export function reverseRouteJson(json, { newId = false } = {}) {
  const fields = json?.points?.fields || [];
  const data = json?.points?.data || [];
  if (data.length < 2) throw new Error(t`路线点位不足，无法反转`);
  const iD = fields.indexOf('d');
  const iEle = fields.indexOf('ele');
  const iG = fields.indexOf('grade');
  const L = data[data.length - 1][iD];
  const revData = [];
  for (let k = 0; k < data.length; k++) {
    const src = data[data.length - 1 - k];
    const row = src.slice();
    row[iD] = Math.max(0, Math.round((L - src[iD]) * 10) / 10);
    if (k > 0 && row[iD] <= revData[k - 1][iD]) row[iD] = Math.round((revData[k - 1][iD] + 0.1) * 10) / 10;
    if (iG >= 0) row[iG] = Math.round(-(src[iG] || 0) * 10) / 10 + 0;
    revData.push(row);
  }
  const newL = revData[revData.length - 1][iD];
  let gain = 0;
  for (let i = 1; i < revData.length; i++) {
    const de = revData[i][iEle] - revData[i - 1][iEle];
    if (de > 0) gain += de;
  }
  const net = revData[revData.length - 1][iEle] - revData[0][iEle];
  const segments = (json.segments || []).slice().reverse().map((s) => ({
    ...s,
    start_m: Math.max(0, Math.round((L - s.end_m) * 10) / 10),
    end_m: Math.min(newL, Math.round((L - s.start_m) * 10) / 10),
  }));
  const baseName = String(json.name || t`导入的路线`).trim();
  // 路线可能是在另一种界面语言下反转过的，两种后缀都要认
  const revSuffix = [t`（反向）`, '（反向）', ' (reversed)'].find((s) => baseName.endsWith(s)); // i18n-ignore
  const nextName = revSuffix
    ? baseName.slice(0, -revSuffix.length)
    : t`${baseName.slice(0, 36)}（反向）`;
  const id = newId ? `u-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}` : json.id;
  return {
    ...json,
    id,
    name: nextName,
    reversed: !json.reversed,
    imported: newId ? true : json.imported,
    region: newId ? t`我导入的` : json.region,
    summary: {
      ...(json.summary || {}),
      length_m: Math.round(newL * 10) / 10,
      gain_m: Math.round(gain * 10) / 10,
      net_m: Math.round(net * 10) / 10,
    },
    segments,
    points: { ...json.points, data: revData },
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
        if (!res.ok) throw new Error(t`地形瓦片 ${key} 下载失败（HTTP ${res.status}）`);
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
