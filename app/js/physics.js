// 骑行物理：由功率和坡度积分车速。F = m·g·(sinθ + Crr·cosθ) + ½·ρ·CdA·v²（无风）。

export const DEFAULTS = {
  riderKg: 70,
  bikeKg: 8,
  cda: 0.32, // 把位握刹车手变
  crr: 0.004, // 公路胎柏油路
  drivetrain: 0.97,
  rotationalKg: 1.2, // 车轮转动惯量的等效质量
};

const G = 9.80665;

/** 海拔对应的空气密度（简化的指数大气模型） */
export const airDensity = (eleM) => 1.225 * Math.exp(-Math.max(0, eleM) / 8500);

/** 阻力合力（N） */
export function resistiveForce(v, gradePct, eleM, p = DEFAULTS) {
  const m = p.riderKg + p.bikeKg;
  const theta = Math.atan(gradePct / 100);
  return m * G * (Math.sin(theta) + p.crr * Math.cos(theta)) + 0.5 * airDensity(eleM) * p.cda * v * v;
}

/**
 * 推进一个时间步，返回新速度（m/s）。
 * 低速时用 v≥1 m/s 计算驱动力，避免除零；车速不会为负（停住即停住）。
 */
export function step(v, powerW, gradePct, eleM, dt, p = DEFAULTS) {
  const mEff = p.riderKg + p.bikeKg + p.rotationalKg;
  const drive = (Math.max(0, powerW) * p.drivetrain) / Math.max(v, 1);
  const a = (drive - resistiveForce(v, gradePct, eleM, p)) / mEff;
  return Math.max(0, v + a * dt);
}

/** 稳态车速（m/s）：功率与阻力功率平衡点，二分求解 */
export function steadySpeed(powerW, gradePct, eleM = 0, p = DEFAULTS) {
  const need = (v) => resistiveForce(v, gradePct, eleM, p) * v - powerW * p.drivetrain;
  let lo = 0, hi = 40;
  if (need(hi) < 0) return hi;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (need(mid) > 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}
