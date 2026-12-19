// 训练计划与日历：按周汇总计划课表、完成情况与负荷。纯函数，不依赖 DOM。
// 计划：{ id, date: 'YYYY-MM-DD', workoutId, note }；完成情况不单独保存，由当天带同一课表的骑行记录推算。
// 负荷只算计划本身（预估 TSS）和 VeloRealm 里完成的骑行；完整的体能曲线（CTL/ATL/TSB）在 VeloTrace 看（2026-12-06 用户已同意）。
import { isoDate, ftpOn } from './athlete.js';
import { estimateWorkout, findWorkout } from './workout.js';
import { rideStats } from './stats.js';
import { t } from './i18n.js';

/** 某日所在周的周一 */
export function weekStart(date) {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return isoDate(d);
}
export function addDays(date, n) {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return isoDate(d);
}
export const weekDays = (monday) => Array.from({ length: 7 }, (_, i) => addDays(monday, i));

/** 骑行记录的本地日期 */
export const rideDate = (rec) => isoDate(new Date(rec.startWall));

const rideLoadCache = new Map();
/** 清空 TSS 缓存（导入备份、保存或删除骑行记录后调用） */
export function clearRideLoadCache() { rideLoadCache.clear(); }

/** 骑行记录的 TSS（按记录里当时的 FTP；缓存） */
export function rideLoad(rec, fallbackFtp) {
  const key = `${rec.id}|${rec.ftp || fallbackFtp}|${rec.samples?.length ?? 0}`;
  if (!rideLoadCache.has(key)) {
    const st = rideStats(rec.samples || [], rec.ftp || fallbackFtp);
    rideLoadCache.set(key, { tss: st.tss, np: st.np, if: st.if, sec: st.seconds });
  }
  return rideLoadCache.get(key);
}

/**
 * 判断一条带课表的骑行记录是否足以算作“完成该计划课表”：
 * - 显式记录 workoutCompleted 时直接以此为准；
 * - 历史旧记录若标记 partial，则实际时长至少达到计划时长的 80% 才算完成。
 */
export function isPlanRideCompleted(rec, plannedSec = null) {
  if (!rec || rec.simulated) return false;
  if (rec.workoutCompleted === true) return true;
  if (rec.workoutCompleted === false) return false;
  if (rec.partial) {
    if (!(plannedSec > 0)) return false;
    const actualSec = Array.isArray(rec.samples) && rec.samples.length ? rec.samples.length : (rec.elapsed || 0);
    return actualSec >= plannedSec * 0.8;
  }
  return true;
}

/**
 * 一周的计划视图。
 * @param {{monday: string, plans: object[], rides: object[], library: object[], ftpHistory: object[], ftp: number}} p
 * @returns {{days: {date: string, items: object[], extra: object[]}[], totals: {plannedSec, plannedTss, doneSec, doneTss, plannedN, doneN}}}
 */
export function planWeek({ monday, plans, rides, library, ftpHistory, ftp }) {
  rides = (rides || []).filter((r) => !r.simulated);
  const dates = weekDays(monday);
  const totals = { plannedSec: 0, plannedTss: 0, doneSec: 0, doneTss: 0, plannedN: 0, doneN: 0 };
  const ridesById = new Map((rides || []).map((r) => [r.id, r]));
  const weekDates = new Set(dates);
  const manuallyUsed = new Set();
  for (const p of plans || []) {
    if (weekDates.has(p.date) && !p.skipped && p.linkedRideId && ridesById.has(p.linkedRideId)) {
      manuallyUsed.add(p.linkedRideId);
    }
  }
  const days = dates.map((date) => {
    const dayFtp = ftpOn(ftpHistory, date, ftp);
    const dayRides = (rides || []).filter((r) => rideDate(r) === date).sort((a, b) => a.startWall.localeCompare(b.startWall));
    const used = new Set();
    const items = (plans || []).filter((p) => p.date === date).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id)).map((plan) => {
      const workout = findWorkout(plan.workoutId, library);
      const est = workout ? estimateWorkout(workout, dayFtp) : null;
      if (plan.skipped) {
        return { plan, workout, est, ride: null, load: null, skipped: true, linked: false, makeup: false };
      }
      let ride = null;
      let linked = false;
      let makeup = false;
      if (plan.linkedRideId && ridesById.has(plan.linkedRideId)) {
        ride = ridesById.get(plan.linkedRideId);
        linked = true;
        if (rideDate(ride) === date) used.add(ride.id);
        else makeup = true;
      } else {
        ride = dayRides.find((r) => !used.has(r.id) && !manuallyUsed.has(r.id) && r.workout?.id === plan.workoutId && isPlanRideCompleted(r, est?.total)) || null;
        if (ride) used.add(ride.id);
      }
      totals.plannedN++;
      if (est) { totals.plannedSec += est.total; totals.plannedTss += est.tss || 0; }
      return { plan, workout, est, ride, load: ride ? rideLoad(ride, dayFtp) : null, skipped: false, linked, makeup };
    });
    const extra = dayRides.filter((r) => !used.has(r.id)).map((ride) => ({ ride, load: rideLoad(ride, dayFtp) }));
    const countedRideIds = new Set();
    for (const x of [...items.filter((i) => i.ride && !i.makeup), ...extra]) {
      if (countedRideIds.has(x.ride.id)) continue;
      countedRideIds.add(x.ride.id);
      totals.doneN++;
      totals.doneSec += x.load.sec;
      totals.doneTss += x.load.tss || 0;
    }
    return { date, ftp: dayFtp, items, extra };
  });
  return { days, totals };
}

/** 某天待完成的第一个计划（用于出发前默认选中）；跳过或已关联骑行的计划不视为待完成 */
export function pendingPlanFor(date, plans, rides, library) {
  const linked = new Set((plans || []).filter((p) => !p.skipped && p.linkedRideId).map((p) => p.linkedRideId));
  const records = (rides || []).filter((r) => !r.simulated);
  const available = records.filter((r) => rideDate(r) === date && r.workout?.id && !linked.has(r.id));
  const today = (plans || []).filter((p) => p.date === date && !p.skipped)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  for (const p of today) {
    if (p.linkedRideId && records.some((r) => r.id === p.linkedRideId)) continue;
    const workout = findWorkout(p.workoutId, library);
    if (!workout) continue;
    const plannedSec = workout.steps.reduce((sum, step) => sum + step.dur, 0);
    const i = available.findIndex((r) => r.workout.id === p.workoutId && isPlanRideCompleted(r, plannedSec));
    if (i < 0) return p;
    available.splice(i, 1);
  }
  return null;
}

export const newPlanId = (now = Date.now()) => `p-${now.toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;

/** 3 套内置专业多周训练计划模板（dayOffset: 0=周一 .. 6=周日，week: 0-based） */
export const PLAN_TEMPLATES = [
  {
    id: 'ftp-boost-4w',
    name: t`4 周 FTP 提升`,
    weeks: 4,
    summary: t`甜区打底 → 阈值拉升 → VO2max 冲顶 → 减量与 FTP 复测（每周 4 练）`,
    sessions: [
      // 第 1 周：甜区筑基
      { week: 0, day: 1, workoutId: 'sweetspot-3x10', note: t`W1 甜区起步，保持 85–95 rpm 稳态输出` },
      { week: 0, day: 3, workoutId: 'endurance-45', note: t`W1 有氧恢复衔接，严控 Z2 心率` },
      { week: 0, day: 4, workoutId: 'tempo-sweetspot-climb', note: t`W1 节奏与甜区混合推坡` },
      { week: 0, day: 6, workoutId: 'endurance-45', note: t`W1 周末有氧耐力巩固` },
      // 第 2 周：阈值进阶
      { week: 1, day: 1, workoutId: 'threshold-2x20', note: t`W2 阈值核心课，均匀配速勿前快后慢` },
      { week: 1, day: 3, workoutId: 'recovery-30', note: t`W2 高踏频主动排酸` },
      { week: 1, day: 4, workoutId: 'sweetspot-3x10', note: t`W2 甜区持续耐力强化` },
      { week: 1, day: 6, workoutId: 'tempo-sweetspot-climb', note: t`W2 周末肌耐力爬坡` },
      // 第 3 周：峰值刺激
      { week: 2, day: 1, workoutId: 'vo2-5x3', note: t`W3 VO2max 抬升天花板，组间充分恢复` },
      { week: 2, day: 3, workoutId: 'recovery-30', note: t`W3 轻松恢复骑` },
      { week: 2, day: 4, workoutId: 'threshold-2x20', note: t`W3 阈值强化，检验疲劳下保持能力` },
      { week: 2, day: 6, workoutId: 'endurance-45', note: t`W3 有氧长骑巩固` },
      // 第 4 周：减量恢复 + FTP 复测
      { week: 3, day: 1, workoutId: 'recovery-30', note: t`W4 减量周：轻踩保持腿感` },
      { week: 3, day: 3, workoutId: 'neuromuscular-sprints', note: t`W4 赛前/测前短冲激活神经肌肉` },
      { week: 3, day: 5, workoutId: 'ftp-ramp', note: t`W4 Ramp Test 复测新 FTP（精力充沛时执行）` },
      { week: 3, day: 6, workoutId: 'recovery-30', note: t`W4 测试后轻松冷身排酸` },
    ],
  },
  {
    id: 'climb-prep-4w',
    name: t`4 周爬坡备赛`,
    weeks: 4,
    summary: t`低踏频肌耐力推坡 + 阈值稳态输出 + 赛前减量激活（每周 4 练）`,
    sessions: [
      // 第 1 周
      { week: 0, day: 1, workoutId: 'tempo-sweetspot-climb', note: t`W1 适应 75–80 rpm 坐姿爬坡发力` },
      { week: 0, day: 3, workoutId: 'endurance-45', note: t`W1 有氧基础` },
      { week: 0, day: 4, workoutId: 'sweetspot-3x10', note: t`W1 长坡甜区巡航` },
      { week: 0, day: 6, workoutId: 'tempo-sweetspot-climb', note: t`W1 周末模拟长爬坡配速` },
      // 第 2 周
      { week: 1, day: 1, workoutId: 'threshold-2x20', note: t`W2 阈值推坡核心课（适合配妙峰山/戒台寺路线）` },
      { week: 1, day: 3, workoutId: 'recovery-30', note: t`W2 主动恢复` },
      { week: 1, day: 4, workoutId: 'tempo-sweetspot-climb', note: t`W2 爬坡节奏切换` },
      { week: 1, day: 6, workoutId: 'sweetspot-3x10', note: t`W2 甜区肌耐力` },
      // 第 3 周
      { week: 2, day: 1, workoutId: 'vo2-5x3', note: t`W3 应对陡坡拉扯与坡顶加速` },
      { week: 2, day: 3, workoutId: 'recovery-30', note: t`W3 轻松排酸` },
      { week: 2, day: 4, workoutId: 'threshold-2x20', note: t`W3 长坡阈值配速模拟` },
      { week: 2, day: 6, workoutId: 'tempo-sweetspot-climb', note: t`W3 最后一次高负荷爬坡日` },
      // 第 4 周：赛前减量
      { week: 3, day: 1, workoutId: 'sweetspot-3x10', note: t`W4 减量保持强度（可微降强度至 95%）` },
      { week: 3, day: 3, workoutId: 'recovery-30', note: t`W4 轻踩恢复` },
      { week: 3, day: 4, workoutId: 'neuromuscular-sprints', note: t`W4 赛前 48 小时神经激活` },
      { week: 3, day: 6, workoutId: 'recovery-30', note: t`W4 赛日/完赛后放松恢复` },
    ],
  },
  {
    id: 'aerobic-base-3w',
    name: t`3 周有氧耐力基础`,
    weeks: 3,
    summary: t`稳步建立 Z2 有氧引擎与轻甜区衔接，适合回归训练或冬训打底（每周 4 练）`,
    sessions: [
      // 第 1 周
      { week: 0, day: 1, workoutId: 'endurance-45', note: t`W1 轻松 Z2 有氧，保持顺畅踩踏` },
      { week: 0, day: 3, workoutId: 'recovery-30', note: t`W1 高踏频技术练习` },
      { week: 0, day: 4, workoutId: 'endurance-45', note: t`W1 有氧耐力巩固` },
      { week: 0, day: 6, workoutId: 'endurance-45', note: t`W1 周末有氧基础` },
      // 第 2 周
      { week: 1, day: 1, workoutId: 'endurance-45', note: t`W2 Z2 稳定心率漂移` },
      { week: 1, day: 2, workoutId: 'sweetspot-3x10', note: t`W2 引入首次甜区刺激` },
      { week: 1, day: 4, workoutId: 'recovery-30', note: t`W2 主动恢复` },
      { week: 1, day: 6, workoutId: 'tempo-sweetspot-climb', note: t`W2 节奏有氧提升` },
      // 第 3 周
      { week: 2, day: 1, workoutId: 'sweetspot-3x10', note: t`W3 甜区有氧衔接` },
      { week: 2, day: 3, workoutId: 'endurance-45', note: t`W3 有氧巡航` },
      { week: 2, day: 4, workoutId: 'neuromuscular-sprints', note: t`W3 短冲保持踏频活力` },
      { week: 2, day: 6, workoutId: 'recovery-30', note: t`W3 基础期收尾恢复` },
    ],
  },
];

/** 按指定模板与起始周（自动对齐到周一）生成多周训练计划条目列表 */
export function applyPlanTemplate(templateId, startDate, { idGen = newPlanId, baseOrder = Date.now() } = {}) {
  const tpl = PLAN_TEMPLATES.find((x) => x.id === templateId);
  if (!tpl) throw new Error(t`未知训练计划模板：${templateId}`);
  const monday = weekStart(startDate);
  return tpl.sessions.map((s, idx) => ({
    id: idGen(baseOrder + idx),
    date: addDays(monday, s.week * 7 + s.day),
    workoutId: s.workoutId,
    note: s.note || '',
    order: baseOrder + idx,
  }));
}

/** 将 fromMonday 所在整周的计划复制到 toMonday 所在周（清除完成关联与跳过标记，作为新待骑计划） */
export function copyWeekPlans(plans, fromMonday, toMonday, { idGen = newPlanId, baseOrder = Date.now() } = {}) {
  const srcMonday = weekStart(fromMonday);
  const dstMonday = weekStart(toMonday);
  const srcDates = weekDays(srcMonday);
  const offsetMap = new Map(srcDates.map((d, i) => [d, addDays(dstMonday, i)]));
  const items = (plans || [])
    .filter((p) => offsetMap.has(p.date))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.order ?? 0) - (b.order ?? 0));
  return items.map((p, idx) => ({
    id: idGen(baseOrder + idx),
    date: offsetMap.get(p.date),
    workoutId: p.workoutId,
    ...(p.note ? { note: p.note } : {}),
    order: baseOrder + idx,
  }));
}
