// AI 上下文导出：把运动员档案、单次骑行分析、近期骑行和未来计划整理成 Markdown，复制给任意 AI 助手。纯函数，不依赖 DOM。
// 只含 VeloRealm 本机的室内骑行；户外骑行与完整负荷曲线在 VeloTrace。
import { rideStats, BEST_WINDOWS } from './stats.js';
import { analyzeRide, compliance } from './analysis.js';
import { HR_ZONES, hrZoneBpm } from './athlete.js';
import { POWER_ZONES } from './ride.js';
import { rideDate, rideLoad } from './plan.js';

const r0 = (v) => (v == null ? '--' : String(Math.round(v)));
const r2 = (v) => (v == null ? '--' : v.toFixed(2));
export const fmtClock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`;
};
const pctOf = (sec, total) => (total ? `${Math.round((sec / total) * 100)}%` : '--');

function athleteMd(a) {
  const hist = (a.ftpHistory || []).map((h) => `${h.date} ${h.ftp} W`).join('；') || '无';
  return [
    '## 运动员',
    `- FTP ${a.ftp} W，体重 ${a.riderKg} kg（${(a.ftp / a.riderKg).toFixed(2)} W/kg）`,
    `- FTP 历史：${hist}`,
    `- LTHR ${a.lthr || '未填'}，最大心率 ${a.maxHr || '未填'}，静息心率 ${a.restHr || '未填'}，W′ ${a.wPrimeKj ? `${a.wPrimeKj} kJ` : '未填'}`,
  ].join('\n');
}

/** 单次骑行（历史记录格式）的 Markdown */
export function rideMd(rec, athlete) {
  const ftp = rec.ftp || athlete.ftp;
  const st = rideStats(rec.samples, ftp);
  const an = analyzeRide(rec.samples, { ...athlete, ...(rec.athlete || {}), ftp });
  const heading = rec.title && rec.title !== rec.routeName ? `${rec.title} · ${rec.routeName}` : rec.routeName;
  const lines = [
    `## 骑行：${heading}（${new Date(rec.startWall).toLocaleString('zh-CN')}）`,
    `- 用时 ${fmtClock(rec.elapsed)}，距离 ${(rec.dist / 1000).toFixed(2)} km，爬升 ${r0(rec.gain)} m；按当时 FTP ${ftp} W 计算`,
    `- 均功 ${r0(st.avgPower)} W，NP ${r0(st.np)} W，IF ${r2(st.if)}，TSS ${r0(st.tss)}，VI ${r2(an.vi)}，做功 ${r0(st.workKj)} kJ`,
    `- 心率 均 ${r0(st.avgHr)} / 最高 ${r0(st.maxHr)} bpm，EF ${r2(an.ef)}，有氧解耦 ${an.decoupling ? `${an.decoupling.pct.toFixed(1)}%` : '--（不足 20 分钟或心率不全）'}，踏频 ${r0(st.avgCadence)} rpm`,
    `- 最佳功率：${an.curve.filter((p) => [5, 60, 300, 1200, 3600].includes(p.sec)).map((p) => `${fmtClock(p.sec)} ${r0(p.watts)} W`).join('，') || BEST_WINDOWS.map((w) => `${w}s ${r0(st.best[w])} W`).join('，')}`,
    `- 功率区间：${POWER_ZONES.map((z, i) => `Z${z.z} ${pctOf(st.zones[i], st.seconds)}`).join('，')}`,
  ];
  if (Number.isInteger(rec.rpe) && rec.rpe >= 1 && rec.rpe <= 10) lines.push(`- 主观体感 RPE：${rec.rpe}/10`);
  if (typeof rec.note === 'string' && rec.note.trim()) lines.push(`- 骑行备注：${rec.note.trim()}`);
  if (an.hrZones) {
    const tot = an.hrZones.reduce((a, b) => a + b, 0);
    lines.push(`- 心率区间（按 ${an.hrBasis.label} ${an.hrBasis.ref}，边界 ${hrZoneBpm(an.hrBasis).join('/')} bpm）：${HR_ZONES.map((z, i) => `Z${z.z} ${pctOf(an.hrZones[i], tot)}`).join('，')}`);
  }
  if (an.wbal) lines.push(`- W′bal 最低 ${(an.wbal.min / 1000).toFixed(1)} kJ（W′ ${(an.wbal.wPrimeJ / 1000).toFixed(1)} kJ，CP 以 FTP 近似）`);
  if (rec.workout) {
    lines.push(`- 课表：${rec.workout.name}（强度 ${Math.round((rec.workout.scale || 1) * 100)}%）`, '', '| 步骤 | 计划 | 目标 W | 实际均功 W | 完成率 | 心率 | 踏频 |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const c of compliance(rec.samples, rec.workout.steps)) {
      const tgt = c.target ? (c.target[0] === c.target[1] ? c.target[0] : `${c.target[0]}–${c.target[1]}`) : '自由骑';
      lines.push(`| ${c.index + 1} ${c.label} | ${fmtClock(c.plannedSec)}（实骑 ${fmtClock(c.sec)}） | ${tgt} | ${r0(c.power)} | ${c.ratio ? `${Math.round(c.ratio * 100)}%` : '--'} | ${r0(c.hr)} | ${r0(c.cadence)} |`);
    }
  }
  return lines.join('\n');
}

/**
 * 完整上下文。
 * @param {{athlete: object, ride?: object, recent?: object[], upcoming?: {date: string, name: string, sec: number, tss: number|null}[], now?: Date}} p
 */
export function buildAiContext({ athlete, ride = null, recent = [], upcoming = [], now = new Date() }) {
  const out = [
    '# VeloRealm 训练数据（供 AI 分析）',
    `> 生成于 ${now.toLocaleString('zh-CN')}。数据来自 VeloRealm 本机记录，只含室内虚拟骑行；户外骑行和完整的体能曲线（CTL/ATL/TSB）在 VeloTrace。指标口径：NP 为 30 s 滑动均值的四次方均值开四次方，TSS/IF 按 Coggan 定义，按每次骑行当时的 FTP 计算。`,
    '',
    athleteMd(athlete),
  ];
  if (ride) out.push('', rideMd(ride, athlete));
  if (recent.length) {
    out.push('', `## 最近 ${recent.length} 次骑行`, '', '| 日期 | 路线 | 用时 | NP | IF | TSS | 课表 |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const r of recent) {
      const l = rideLoad(r, athlete.ftp);
      const label = r.title && r.title !== r.routeName ? `${r.title}（${r.routeName}）` : r.routeName;
      const rpeTxt = Number.isInteger(r.rpe) && r.rpe >= 1 && r.rpe <= 10 ? ` · RPE ${r.rpe}` : '';
      out.push(`| ${rideDate(r)} | ${label}${rpeTxt} | ${fmtClock(r.elapsed)} | ${r0(l.np)} | ${r2(l.if)} | ${r0(l.tss)} | ${r.workout?.name || '—'} |`);
    }
  }
  if (upcoming.length) {
    out.push('', '## 未来计划', '', '| 日期 | 课表 | 时长 | 预估 TSS |', '| --- | --- | --- | --- |');
    for (const u of upcoming) out.push(`| ${u.date} | ${u.name} | ${fmtClock(u.sec)} | ${r0(u.tss)} |`);
  }
  out.push('', '## 想请 AI 回答的问题（可修改）', '- 这次 / 最近的训练完成质量如何？有哪些值得注意的信号（心率漂移、掉功率、强度偏差）？', '- 结合未来计划，下周应如何调整强度和恢复？如需新课表，请用每行“- 时长 目标”的格式给出（如“- 10m ramp 50-75%”“3x”“- 8m 95%”）。');
  return out.join('\n');
}
