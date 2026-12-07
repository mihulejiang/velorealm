// 单次骑行分析：全时长功率曲线、有氧解耦、EF、VI、W′bal、心率区间、课表逐步完成情况。纯函数，不依赖 DOM。
// 记录点为 1 Hz、只在移动时记录（与 stats.js 相同）。
import { bestAverage, normalizedPower } from './stats.js';
import { hrBasis, hrZoneTimes } from './athlete.js';

/** 功率曲线取样时长（秒） */
export const CURVE_DURATIONS = [1, 2, 3, 5, 8, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200, 10800, 14400];

/** 功率曲线：各时长的最佳均功（只取不超过骑行时长的时长） */
export function powerCurve(power) {
  return CURVE_DURATIONS.filter((d) => d <= power.length).map((sec) => ({ sec, watts: bestAverage(power, sec) }));
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

/**
 * 有氧解耦（Pw:HR）：前后两半程“均功 / 均心率”之比的下降百分比。
 * 正数表示后半程同样功率下心率更高（漂移）。要求至少 20 分钟、心率覆盖 ≥ 80%。
 * 采用 Joe Friel 介绍的常见算法（前后半程均功/均心率）；未与 intervals.icu 的实现逐项核对。
 */
export function decoupling(samples, { minSec = 1200 } = {}) {
  const n = samples.length;
  if (n < minSec) return null;
  const withHr = samples.filter((s) => s.hr > 0).length;
  if (withHr / n < 0.8) return null;
  const half = Math.floor(n / 2);
  const ef = (part) => {
    const p = avg(part.map((s) => Math.max(0, s.power || 0)));
    const h = avg(part.filter((s) => s.hr > 0).map((s) => s.hr));
    return p && h ? p / h : null;
  };
  const ef1 = ef(samples.slice(0, half)), ef2 = ef(samples.slice(half));
  if (!ef1 || !ef2) return null;
  return { pct: ((ef1 - ef2) / ef1) * 100, ef1, ef2 };
}

/**
 * W′ 余量（Skiba 微分形式）：功率高于 CP 时按 (P−CP) 消耗，低于 CP 时按 (W′−W′bal)·(CP−P)/W′ 恢复。
 * CP 用 FTP 近似。返回逐秒余量（J）与最低点。
 */
export function wbal(power, cp, wPrimeJ) {
  if (!(cp > 0) || !(wPrimeJ > 0) || !power.length) return null;
  const series = new Array(power.length);
  let w = wPrimeJ, min = wPrimeJ, minAt = 0;
  for (let i = 0; i < power.length; i++) {
    const p = Math.max(0, power[i] || 0);
    w = p > cp ? w - (p - cp) : w + ((wPrimeJ - w) * (cp - p)) / wPrimeJ;
    series[i] = w;
    if (w < min) { min = w; minAt = i; }
  }
  return { series, min, minAt, wPrimeJ };
}

/**
 * 课表逐步完成情况。samples 带 st（步骤序号）与 tw（目标瓦数，自由骑为 null）；steps 为记录里保存的课表步骤。
 * @returns {{index, label, intensity, target: [number, number]|null, sec, targetAvg, power, ratio, hr, cadence}[]}
 */
export function compliance(samples, steps) {
  if (!steps?.length) return [];
  const groups = new Map();
  for (const s of samples) {
    if (s.st == null) continue;
    (groups.get(s.st) || groups.set(s.st, []).get(s.st)).push(s);
  }
  return steps.map((step, index) => {
    const g = groups.get(index) || [];
    const tws = g.map((s) => s.tw).filter((w) => w != null);
    const power = avg(g.map((s) => Math.max(0, s.power || 0)));
    const targetAvg = avg(tws);
    return {
      index, label: step.label, intensity: step.intensity, target: step.watts ?? null, plannedSec: step.dur,
      sec: g.length, targetAvg, power,
      ratio: targetAvg && power != null ? power / targetAvg : null,
      hr: avg(g.filter((s) => s.hr > 0).map((s) => s.hr)),
      cadence: avg(g.filter((s) => s.cadence > 0).map((s) => s.cadence)),
    };
  });
}

/**
 * 汇总分析。
 * @param {object[]} samples 记录点
 * @param {{ftp: number, lthr?: number, maxHr?: number, wPrimeKj?: number}} athlete
 */
export function analyzeRide(samples, athlete) {
  const power = samples.map((s) => Math.max(0, s.power || 0));
  const np = normalizedPower(power);
  const avgP = avg(power);
  const hrs = samples.map((s) => s.hr).filter((h) => h > 0);
  const avgHr = avg(hrs);
  const basis = hrBasis(athlete);
  return {
    curve: powerCurve(power),
    vi: np != null && avgP > 0 ? np / avgP : null,
    ef: np != null && avgHr ? np / avgHr : null,
    decoupling: decoupling(samples),
    hrBasis: basis,
    hrZones: basis && hrs.length ? hrZoneTimes(hrs, basis) : null,
    wbal: athlete.wPrimeKj > 0 ? wbal(power, athlete.ftp, athlete.wPrimeKj * 1000) : null,
  };
}
