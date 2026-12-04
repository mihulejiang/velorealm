// 结构化训练（ERG）：内置训练计划，按 FTP 百分比给目标功率。纯函数，不依赖 DOM。
// 每步 { min: 时长（分钟）, pct: 固定 %FTP } 或 { min, from, to: 线性爬升/下降 }，label 可选。

const rep = (n, steps) => Array.from({ length: n }, () => steps).flat();

export const WORKOUTS = [
  {
    id: 'erg-try', name: 'ERG 体验 6 分钟', note: '联调用：短时间内切换几档功率，确认骑行台能跟上',
    steps: [{ min: 2, pct: 50, label: '轻松' }, { min: 1, pct: 80, label: '中等' }, { min: 1, pct: 100, label: 'FTP' }, { min: 2, pct: 50, label: '放松' }],
  },
  {
    id: 'endurance-45', name: '耐力 45 分钟', note: 'Z2 有氧基础',
    steps: [{ min: 10, from: 50, to: 68, label: '热身' }, { min: 30, pct: 68, label: '耐力' }, { min: 5, from: 60, to: 45, label: '放松' }],
  },
  {
    id: 'sweetspot-3x10', name: '甜区 3×10 分钟', note: '88–93% FTP，组间 5 分钟恢复',
    steps: [{ min: 10, from: 50, to: 75, label: '热身' }, ...rep(3, [{ min: 10, pct: 90, label: '甜区' }, { min: 5, pct: 55, label: '恢复' }]), { min: 5, from: 55, to: 45, label: '放松' }],
  },
  {
    id: 'threshold-2x20', name: '阈值 2×20 分钟', note: '95–100% FTP',
    steps: [{ min: 10, from: 50, to: 80, label: '热身' }, { min: 20, pct: 97, label: '阈值' }, { min: 5, pct: 55, label: '恢复' }, { min: 20, pct: 97, label: '阈值' }, { min: 10, from: 60, to: 45, label: '放松' }],
  },
  {
    id: 'vo2-5x3', name: 'VO2max 5×3 分钟', note: '115% FTP，组间 3 分钟恢复',
    steps: [{ min: 12, from: 50, to: 80, label: '热身' }, ...rep(5, [{ min: 3, pct: 115, label: 'VO2max' }, { min: 3, pct: 50, label: '恢复' }]), { min: 8, from: 55, to: 45, label: '放松' }],
  },
];

export const findWorkout = (id) => WORKOUTS.find((w) => w.id === id) || null;

/** 训练计划的时间轴：每步的起止秒数与总时长 */
export function timeline(workout) {
  let t = 0;
  const steps = workout.steps.map((s) => {
    const dur = Math.round(s.min * 60);
    const out = { ...s, dur, start: t, end: t + dur };
    t += dur;
    return out;
  });
  return { steps, total: t };
}

/** 某一步在步内 τ 秒时的 %FTP */
export const stepPct = (s, tau) => (s.pct != null ? s.pct : s.from + ((s.to - s.from) * Math.min(Math.max(tau / s.dur, 0), 1)));

/**
 * 训练进行到 t 秒（不含暂停）时的状态。
 * @returns {{done: boolean, index: number, step: object|null, next: object|null, pct: number, watts: number, stepLeft: number, totalLeft: number}}
 */
export function workoutAt(tl, t, ftp) {
  if (t >= tl.total) return { done: true, index: tl.steps.length, step: null, next: null, pct: 0, watts: 0, stepLeft: 0, totalLeft: 0 };
  const tt = Math.max(0, t);
  const index = tl.steps.findIndex((s) => tt < s.end);
  const step = tl.steps[index];
  const pct = stepPct(step, tt - step.start);
  return { done: false, index, step, next: tl.steps[index + 1] || null, pct, watts: Math.round((pct / 100) * ftp), stepLeft: step.end - tt, totalLeft: tl.total - tt };
}
