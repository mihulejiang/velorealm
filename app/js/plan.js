// 训练计划与日历：按周汇总计划课表、完成情况与负荷。纯函数，不依赖 DOM。
// 计划：{ id, date: 'YYYY-MM-DD', workoutId, note }；完成情况不单独保存，由当天带同一课表的骑行记录推算。
// 负荷只算计划本身（预估 TSS）和 VeloRealm 里完成的骑行；完整的体能曲线（CTL/ATL/TSB）在 VeloTrace 看（2026-12-06 用户已同意）。
import { isoDate, ftpOn } from './athlete.js';
import { estimateWorkout, findWorkout } from './workout.js';
import { rideStats } from './stats.js';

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
  if (!rec) return false;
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
  const ridesById = new Map((rides || []).map((r) => [r.id, r]));
  const done = new Set(
    (rides || [])
      .filter((r) => {
        if (rideDate(r) !== date || !r.workout?.id) return false;
        const w = findWorkout(r.workout.id, library);
        const plannedSec = w ? w.steps.reduce((a, s) => a + s.dur, 0) : null;
        return isPlanRideCompleted(r, plannedSec);
      })
      .map((r) => r.workout.id),
  );
  return (plans || [])
    .filter((p) => p.date === date && !p.skipped)
    .find((p) => {
      if (p.linkedRideId && ridesById.has(p.linkedRideId)) return false;
      return findWorkout(p.workoutId, library) && !done.has(p.workoutId);
    }) || null;
}

export const newPlanId = (now = Date.now()) => `p-${now.toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
