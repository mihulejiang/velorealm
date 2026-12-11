// 骑行统计：由 1 Hz 记录点（只在移动时记录，自动暂停不记）计算训练指标。纯函数，不依赖 DOM。
// NP / IF / TSS 按 Coggan 定义：NP = 30 s 滑动均值的四次方均值再开四次方；IF = NP / FTP；TSS = 秒数 × NP × IF / (FTP × 3600) × 100。
import { POWER_ZONES } from './ride.js';

export const BEST_WINDOWS = [5, 60, 300, 1200];

/** 窗口内最大平均功率（记录点按 1 s 一个）；点数不足返回 null */
export function bestAverage(power, win) {
  if (power.length < win) return null;
  let sum = 0;
  for (let i = 0; i < win; i++) sum += power[i];
  let best = sum;
  for (let i = win; i < power.length; i++) { sum += power[i] - power[i - win]; if (sum > best) best = sum; }
  return best / win;
}

export function normalizedPower(power) {
  if (power.length < 30) return null;
  let sum = 0, acc = 0, n = 0;
  for (let i = 0; i < power.length; i++) {
    sum += power[i];
    if (i >= 30) sum -= power[i - 30];
    if (i >= 29) { acc += (sum / 30) ** 4; n++; }
  }
  return (acc / n) ** 0.25;
}

/** 各功率区间的秒数（0 W 计入 Z1，与常见软件一致） */
export function zoneTimes(power, ftp) {
  const sec = POWER_ZONES.map(() => 0);
  if (!(ftp > 0)) return sec;
  for (const w of power) sec[POWER_ZONES.findIndex((z) => w / ftp <= z.max)]++;
  return sec;
}

/**
 * @param {{power:number, hr:number|null, cadence:number, speed:number}[]} samples
 * @param {number} ftp
 */
export function rideStats(samples, ftp) {
  const power = samples.map((s) => Math.max(0, s.power || 0));
  const n = power.length;
  const avg = n ? power.reduce((a, b) => a + b, 0) / n : 0;
  const np = normalizedPower(power);
  const IF = np != null && ftp > 0 ? np / ftp : null;
  const tss = IF != null ? ((n * np * IF) / (ftp * 3600)) * 100 : null;
  const hrs = samples.map((s) => s.hr).filter((h) => h > 0);
  const cads = samples.map((s) => s.cadence).filter((c) => c > 0);
  return {
    seconds: n,
    avgPower: avg,
    maxPower: n ? Math.max(...power) : 0,
    np, if: IF, tss,
    workKj: power.reduce((a, b) => a + b, 0) / 1000,
    best: Object.fromEntries(BEST_WINDOWS.map((w) => [w, bestAverage(power, w)])),
    avgHr: hrs.length ? hrs.reduce((a, b) => a + b, 0) / hrs.length : null,
    maxHr: hrs.length ? Math.max(...hrs) : null,
    avgCadence: cads.length ? cads.reduce((a, b) => a + b, 0) / cads.length : null,
    maxSpeedKmh: n ? Math.max(...samples.map((s) => s.speed || 0)) * 3.6 : 0,
    zones: zoneTimes(power, ftp),
    ftp,
  };
}

/**
 * 骑行中实时高阶 HUD 增量累加器（O(1) 均摊更新 NP、IF、TSS、kJ、W′bal，避免长骑行每秒重扫全部样本）。
 * 仅当 FTP / W′ 配置变化或样本数回退时自动重置重算。
 */
export class LiveMetricsTracker {
  constructor() {
    this.reset(200, null);
  }
  reset(ftp = 200, wPrimeKj = null) {
    this.ftp = ftp > 0 ? ftp : 0;
    this.wPrimeDefault = !(Number.isFinite(wPrimeKj) && wPrimeKj > 0);
    this.wPrimeKj = this.wPrimeDefault ? 20 : wPrimeKj;
    this.wpJ = this.wPrimeKj * 1000;
    this.ring = new Float64Array(30);
    this.ringSum = 0;
    this.count = 0;
    this.acc4 = 0;
    this.n4 = 0;
    this.sumJ = 0;
    this.wbalJ = this.wpJ;
  }
  update(samples, { ftp = 200, wPrimeKj = null, energyJ = null } = {}) {
    const arr = Array.isArray(samples) ? samples : [];
    const safeFtp = ftp > 0 ? ftp : 0;
    const isDefault = !(Number.isFinite(wPrimeKj) && wPrimeKj > 0);
    const wpKj = isDefault ? 20 : wPrimeKj;
    if (safeFtp !== this.ftp || wpKj !== this.wPrimeKj || isDefault !== this.wPrimeDefault || arr.length < this.count) {
      this.reset(safeFtp, wPrimeKj);
    }
    for (let i = this.count; i < arr.length; i++) {
      const p = Math.max(0, Number(arr[i]?.power) || 0);
      this.sumJ += p;
      const slot = i % 30;
      if (i >= 30) this.ringSum -= this.ring[slot];
      this.ring[slot] = p;
      this.ringSum += p;
      if (i >= 29) {
        const m = this.ringSum / 30;
        this.acc4 += m * m * m * m;
        this.n4++;
      }
      if (this.ftp > 0) {
        this.wbalJ = p > this.ftp
          ? this.wbalJ - (p - this.ftp)
          : this.wbalJ + ((this.wpJ - this.wbalJ) * (this.ftp - p)) / this.wpJ;
      }
    }
    this.count = arr.length;
    const np = this.n4 > 0 ? (this.acc4 / this.n4) ** 0.25 : null;
    const IF = np != null && this.ftp > 0 ? np / this.ftp : null;
    const tss = IF != null ? ((this.count * np * IF) / (this.ftp * 3600)) * 100 : null;
    const workKj = (Number.isFinite(energyJ) ? Math.max(0, energyJ) : this.sumJ) / 1000;
    const wbalKj = this.wbalJ / 1000;
    const wbalPct = this.wPrimeKj > 0 ? Math.max(0, Math.min(100, (wbalKj / this.wPrimeKj) * 100)) : 100;
    return {
      np,
      if: IF,
      tss,
      workKj,
      wbalKj,
      wbalPct,
      wPrimeKj: this.wPrimeKj,
      wPrimeDefault: this.wPrimeDefault,
    };
  }
}

/** 骑行中实时高阶 HUD 指标计算（无状态便捷函数，复用 LiveMetricsTracker 保证口径完全一致） */
export function liveHudMetrics(samples, opts = {}) {
  return new LiveMetricsTracker().update(samples, opts);
}
