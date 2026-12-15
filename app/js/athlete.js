// 运动员档案：FTP 历史（按生效日期）、心率区间。纯函数，不依赖 DOM。
import { t } from './i18n.js';

/** 本地日期 YYYY-MM-DD */
export function isoDate(d = new Date()) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

/** 记一条 FTP（同一天只保留最后一次），按日期升序返回新数组 */
export function setFtpOn(history, date, ftp) {
  const out = (history || []).filter((h) => h.date !== date);
  out.push({ date, ftp: Math.round(ftp) });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** 某天生效的 FTP：该日及之前最近的一条；都晚于该日时取最早一条；没有历史时用 fallback */
export function ftpOn(history, date, fallback) {
  const h = history || [];
  let hit = null;
  for (const x of h) if (x.date <= date) hit = x;
  return (hit ?? h[0])?.ftp ?? fallback;
}

/** 心率区间（5 区）：有 LTHR 时按 %LTHR（Coggan），否则按 %最大心率 */
export const HR_ZONE_DEFS = {
  lthr: { label: '%LTHR', bounds: [0.68, 0.83, 0.94, 1.05] },
  max: { label: t`%最大心率`, bounds: [0.6, 0.7, 0.8, 0.9] },
};
export const HR_ZONES = [
  { z: 1, name: t`恢复`, color: '#9ca3af' },
  { z: 2, name: t`耐力`, color: '#378add' },
  { z: 3, name: t`节奏`, color: '#22c55e' },
  { z: 4, name: t`阈值`, color: '#eab308' },
  { z: 5, name: t`最大摄氧`, color: '#f97316' },
];

/** 心率区间依据；两者都没有时返回 null */
export function hrBasis({ lthr, maxHr } = {}) {
  if (lthr > 0) return { kind: 'lthr', ref: lthr, ...HR_ZONE_DEFS.lthr };
  if (maxHr > 0) return { kind: 'max', ref: maxHr, ...HR_ZONE_DEFS.max };
  return null;
}

/** 心率所在区间（1–5） */
export function hrZoneOf(hr, basis) {
  if (!basis || !(hr > 0)) return null;
  const r = hr / basis.ref;
  const i = basis.bounds.findIndex((b) => r <= b);
  return i < 0 ? 5 : i + 1;
}

/** 各心率区间秒数（只统计有心率的记录点） */
export function hrZoneTimes(hrs, basis) {
  const sec = [0, 0, 0, 0, 0];
  if (!basis) return sec;
  for (const h of hrs) { const z = hrZoneOf(h, basis); if (z) sec[z - 1]++; }
  return sec;
}

/** 各心率区间的 bpm 边界（显示用） */
export const hrZoneBpm = (basis) => (basis ? basis.bounds.map((b) => Math.round(b * basis.ref)) : null);
