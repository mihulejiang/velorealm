// 训练面板：计划（周视图、多周模板、拖拽改期、复制整周）、课表库（新建 / 积木与文本双模式编辑 / 导入）、运动员（FTP 历史、心率、W′、VeloTrace 体能同步）。
// 数据与骑行逻辑由 main.js 通过 ctx 传入；本模块只负责界面。
import {
  parseWorkoutText, makeWorkout, importWorkoutFile, estimateWorkout, findWorkout, workoutToText,
  exportWorkoutZwo, exportWorkoutErg, exportWorkoutMrc,
  stepsToBlocks, blocksToText, isLosslessInBlocks, convertBlockUnit,
} from './workout.js';
import { planWeek, pendingPlanFor, weekStart, addDays, newPlanId, rideDate, PLAN_TEMPLATES, applyPlanTemplate, copyWeekPlans } from './plan.js';
import { isoDate, ftpOn, setFtpOn, hrBasis, hrZoneBpm, HR_ZONES } from './athlete.js';
import { POWER_ZONES } from './ride.js';
import { aggregateRides } from './analysis.js';
import { drawPowerCurve } from './ride-chart.js';
import { t, isEn } from './i18n.js';
import { fmtDist, distUnit, fmtEle, eleUnit, weightUnit, kgToDisplay, displayToKg, isImperial } from './units.js';

const WEEKDAY = [t`周一`, t`周二`, t`周三`, t`周四`, t`周五`, t`周六`, t`周日`];
const RESTORE_TXT = isEn() ? 'Restore' : '恢复'; // i18n-ignore：按钮“恢复”(Restore) 与步骤名“恢复”(Recovery) 同字不同义，按原文查词典无法区分
const NEW_TEMPLATE = `- 10m ramp 50-75% ${t`热身`}\n\n4x\n- 4m 105% ${t`阈值以上`} 90rpm\n- 3m 55% ${t`恢复`}\n\n- 10m 50% ${t`放松`}`;
const SYNTAX_HELP = `<p>${t`每个步骤一行，以 <code>-</code> 开头：<b>时长</b> + <b>目标</b>，其余文字作为步骤名。`}</p>
<ul>
<li>${t`时长：`}<code>10m</code> <code>30s</code> <code>1m30</code> <code>1h</code></li>
<li>${t`目标：<code>90%</code>（FTP 百分比）、<code>80-90%</code>（范围，ERG 取中值）、<code>250w</code>、<code>Z2</code>、<code>ramp 50-75%</code>（线性变化）、<code>freeride</code>（自由骑，按路线坡度）`}</li>
<li>${t`可选：踏频 <code>90rpm</code> 或 <code>85-95rpm</code>、强度标签 <code>intensity=warmup|active|rest|cooldown</code>`}</li>
<li>${t`骑行提示语：在步骤下一行写 <code>&gt; 30s 抬高踏频</code>（或 <code>&gt; 文字</code>），骑行到该时刻会在 HUD 弹出提示`}</li>
<li>${t`重复：单独一行写 <code>4x</code>（可带小标题，如 <code>主课 4x</code>），其后的步骤到空行为止重复 4 次`}</li>
</ul><p>${t`语法取自 intervals.icu 课表写法的常用子集，可直接粘贴 AI 给出的同格式课表。`}</p>`;

export function initTraining(ctx) {
  const { $, settings, state, store, escapeHtml: esc, fmtTime } = ctx;
  const panel = $('trainPanel'), body = $('trainBody');
  let tab = 'plan', monday = weekStart(isoDate()), editing = null;
  let draggingPlanId = null;

  const ftpFor = (date) => ftpOn(settings.ftpHistory, date, settings.ftp);
  const estimate = (w, date = isoDate()) => estimateWorkout(w, ftpFor(date));
  const r0 = (v) => (v == null ? '--' : String(Math.round(v)));
  const md = (date) => { const [, m, d] = date.split('-'); return `${+m}/${+d}`; };

  let revision = 0;
  const isOpen = () => panel.classList.contains('open');
  const draft = () => JSON.stringify([editing.name || '', editing.note || '', editing.text]);
  async function leaveEditor() {
    if (editing && editing.original !== draft()) {
      const ok = await ctx.confirmDialog({
        title: t`放弃未保存的修改？`, body: t`离开后将丢失刚才编辑的课表内容。`,
        okText: t`放弃修改`, danger: true,
      });
      if (!ok) return false;
    }
    editing = null;
    return true;
  }
  async function open(next = 'plan') {
    if (editing && !(await leaveEditor())) return false;
    if (next === 'plan' && !isOpen()) monday = weekStart(isoDate());
    tab = next;
    panel.inert = false;
    panel.classList.add('open');
    ctx.closeOthers();
    body.scrollTop = 0;
    await render();
    if (isOpen()) $('trainTabs').querySelector('.active')?.focus({ preventScroll: true });
    return isOpen();
  }
  async function close() {
    if (!isOpen()) return true;
    if (editing && !(await leaveEditor())) return false;
    revision++;
    panel.classList.remove('open');
    panel.inert = true;
    ctx.onPanelClosed?.();
    $('btnTraining').focus({ preventScroll: true });
    return true;
  }
  function refresh() { if (isOpen() && !editing) render(); }

  $('btnTraining').onclick = (e) => { e.stopPropagation(); isOpen() ? close() : open(); };
  $('btnTrainClose').onclick = close;
  $('trainTabs').addEventListener('click', async (e) => {
    const next = e.target.closest('[data-tab]')?.dataset.tab;
    if (!next || next === tab || (editing && !(await leaveEditor()))) return;
    tab = next;
    body.scrollTop = 0;
    render();
  });

  async function render() {
    const current = ++revision;
    body.classList.toggle('is-editing', !!editing);
    document.querySelectorAll('#trainTabs [data-tab]').forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    try {
      if (tab === 'plan') await renderPlan(current);
      else if (tab === 'library') editing ? renderEditor() : renderLibrary();
      else await renderAthlete(current);
    } catch (e) {
      if (current !== revision) return;
      body.innerHTML = `<p class="empty">${t`读取失败：${esc(e.message)}`}</p>`;
      ctx.log('err', t`训练面板：${e.message}`);
    }
    ctx.hydrateIcons(body);
  }

  // ---------- 计划 ----------
  const workoutOptions = () => {
    const opt = (w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`;
    const mine = state.library.filter((w) => !w.builtin);
    return `<optgroup label="${t`内置课表`}">${state.library.filter((w) => w.builtin).map(opt).join('')}</optgroup>`
      + (mine.length ? `<optgroup label="${t`我的课表`}">${mine.map(opt).join('')}</optgroup>` : '');
  };

  function todayHtml(plans, rides) {
    const pending = pendingPlanFor(isoDate(), plans, rides, state.library);
    const today = pending && findWorkout(pending.workoutId, state.library);
    const selected = state.wk && !state.wk.done && !state.ride?.finished ? state.wk.workout : null;
    const card = (w, active) => {
      const est = estimate(w);
      return `<button class="training-choice${active ? ' chosen' : ''}" data-id="${esc(w.id)}" data-l="ride">
        <span><b>${esc(w.name)}</b><small>${fmtTime(est.total)} · TSS ${r0(est.tss)}</small></span>
        <span class="wk-strip">${ctx.stripHtml(w.steps, settings.ftp)}</span>
        <span data-icon="${active ? 'check' : 'chevron-right'}" data-size="16"></span>
      </button>`;
    };
    let choices;
    if (today || selected) choices = today?.id === selected?.id ? [selected] : [today, selected].filter(Boolean);
    else {
      const recent = rides.filter((r) => !r.simulated && r.workout?.id)
        .sort((a, b) => b.startWall.localeCompare(a.startWall)).map((r) => r.workout.id);
      choices = [...new Set([...recent, ...state.library.map((w) => w.id)])]
        .map((id) => findWorkout(id, state.library)).filter(Boolean).slice(0, 3);
    }
    const heading = today ? t`今日计划` : selected ? t`当前课表` : t`常用课表`;
    return `<div class="training-picks">
      <h3>${heading}</h3>
      <div class="training-choices">${choices.map((w) => card(w, selected?.id === w.id)).join('')}</div>
      ${selected ? `<button class="btn sm" data-l="clear">${t`取消课表`}</button>` : ''}
    </div>`;
  }

  async function renderPlan(current) {
    const [plans, rides] = await Promise.all([store.listPlans(), store.listHistory()]);
    if (current !== revision) return;
    const wk = planWeek({ monday, plans, rides, library: state.library, ftpHistory: settings.ftpHistory, ftp: settings.ftp });
    const today = isoDate();
    const tot = wk.totals;
    const opts = workoutOptions();
    const day = (d, i) => {
      const items = d.items.map(({ plan, workout, est, ride, load, skipped, linked, makeup }) => {
        const status = skipped ? 'skipped' : ride ? 'done' : d.date < today ? 'missed' : 'pending';
        const statusTxt = skipped
          ? t`已跳过`
          : ride
            ? `<span data-icon="check" data-size="12"></span>${makeup ? t`已补练` : linked ? t`已关联` : t`已完成`}`
            : status === 'missed' ? t`未完成` : '';
        return `<div class="p-item ${status}" draggable="${ride ? 'false' : 'true'}" data-plan="${esc(plan.id)}" data-date="${esc(plan.date)}" data-wid="${esc(plan.workoutId)}" ${ride ? `data-ride="${encodeURIComponent(ride.id)}"` : ''} title="${ride ? t`已完成或已关联骑行的计划不可拖动` : t`拖动可改期到本周其他日期`}">
          <div class="p-top"><span class="p-name" title="${esc(workout?.note || '')}">${workout ? esc(workout.name) : t`（课表已删除）`}</span><span class="p-status">${statusTxt}</span></div>
          ${workout ? `<div class="wk-strip plan-preview">${ctx.stripHtml(workout.steps, d.ftp)}</div>` : ''}
          <div class="p-meta">${est ? `${fmtTime(est.total)} · TSS ${r0(est.tss)}` : ''}${load ? ` · ${t`实际 ${r0(load.tss)}`}` : ''}</div>
          ${plan.note ? `<div class="p-note" title="${esc(plan.note)}">${esc(plan.note)}</div>` : ''}
          <div class="p-acts">
            ${workout && !ride && !skipped && (state.wk?.done || state.wk?.workout.id !== workout.id) ? `<button class="mini txt" data-pa="ride" title="${t`选为当前训练`}">${t`骑这个`}</button>` : ''}
            ${ride ? `<button class="mini txt" data-pa="view" title="${t`查看这次骑行的统计与完成情况`}">${t`查看`}</button>` : ''}
            ${linked ? `<button class="mini txt" data-pa="unlink" title="${t`取消手动关联的骑行记录`}">${t`解绑`}</button>` : (!ride && !skipped ? `<button class="mini" data-pa="link" title="${t`手动关联一条已完成骑行（补练）`}" aria-label="${t`关联已完成骑行`}"><span data-icon="link" data-size="12"></span></button>` : '')}
            <button class="mini" data-pa="note" title="${plan.note ? t`编辑计划备注` : t`添加计划备注`}" aria-label="${t`编辑计划备注`}"><span data-icon="message-square" data-size="12"></span></button>
            <button class="mini txt" data-pa="skip" title="${skipped ? t`恢复为待完成计划` : t`标记当天跳过/休息`}">${skipped ? RESTORE_TXT : t`跳过`}</button>
            <button class="mini" data-pa="del" title="${t`从计划中移除`}" aria-label="${t`从计划中移除`}"><span data-icon="x" data-size="12"></span></button>
          </div>
        </div>`;
      }).join('');
      const extra = d.extra.map(({ ride, load }) => `<button class="p-ride" data-ride="${encodeURIComponent(ride.id)}" title="${t`计划外的骑行，点击查看`}">
          <span data-icon="activity" data-size="12"></span><span>${esc(ride.routeName)}</span><em>${fmtTime(ride.elapsed)} · TSS ${r0(load.tss)}</em></button>`).join('');
      return `<div class="day ${d.date === today ? 'today' : ''} ${d.date < today ? 'past' : ''}" data-day-date="${esc(d.date)}">
        <div class="day-head"><span class="eyebrow">${WEEKDAY[i]}</span><b>${md(d.date)}</b></div>
        ${items}${extra}
        <select class="p-add select-input" data-date="${esc(d.date)}" title="${t`在这天安排课表`}" aria-label="${t`在 ${esc(d.date)} 安排课表`}"><option value="">${t`＋ 安排课表`}</option>${opts}</select>
      </div>`;
    };
    body.innerHTML = `${todayHtml(plans, rides)}<div class="plan-head">
        <div class="week-nav">
          <button class="icon-btn" data-p="prev" title="${t`上一周`}"><span data-icon="chevron-left"></span></button>
          <button class="pill" data-p="today">${t`本周`}</button>
          <button class="icon-btn" data-p="next" title="${t`下一周`}"><span data-icon="chevron-right"></span></button>
          <b>${md(monday)} – ${md(addDays(monday, 6))}</b>
        </div>
        <div class="plan-tools">
          <button class="btn sm" data-p="template" title="${t`一键生成 3–4 周结构化训练计划`}"><span data-icon="sparkles" data-size="14"></span>${t`套用计划模板`}</button>
          <button class="btn sm" data-p="copy-next" title="${t`把本周所有计划复制到下周对应星期`}"><span data-icon="copy" data-size="14"></span>${t`复制本周到下周`}</button>
        </div>
        <div class="week-tot">
          <span><span class="eyebrow">${t`计划`}</span><b>${fmtTime(tot.plannedSec)}</b><em>TSS ${r0(tot.plannedTss)} · ${t`${tot.plannedN} 次`}</em></span>
          <span><span class="eyebrow">${t`已完成`}</span><b>${fmtTime(tot.doneSec)}</b><em>TSS ${r0(tot.doneTss)} · ${t`${tot.doneN} 次`}</em></span>
        </div>
      </div>
      <div class="week-grid">${wk.days.map(day).join('')}</div>
      ${tot.plannedN ? `<p class="hint">${t`拖动计划可改期，TSS 按当天 FTP 估算。`}</p>` : ''}`;
  }

  async function refreshPlan() {
    await ctx.onPlansChanged();
    if (isOpen() && !editing) await render();
  }

  // 周计划条目 HTML5 拖拽改期（已完成或已关联骑行的条目禁止拖动）
  body.addEventListener('dragstart', (e) => {
    const item = e.target.closest('.p-item[data-plan]');
    if (!item || item.dataset.ride) { e.preventDefault(); return; }
    draggingPlanId = item.dataset.plan;
    item.classList.add('dragging');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', draggingPlanId);
    } catch { /* ignore */ }
  });
  body.addEventListener('dragend', () => {
    draggingPlanId = null;
    body.querySelectorAll('.p-item.dragging').forEach((el) => el.classList.remove('dragging'));
    body.querySelectorAll('.day.drop-target').forEach((el) => el.classList.remove('drop-target'));
  });
  body.addEventListener('dragover', (e) => {
    if (!draggingPlanId) return;
    const dayEl = e.target.closest('.day[data-day-date]');
    if (!dayEl) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    body.querySelectorAll('.day.drop-target').forEach((el) => { if (el !== dayEl) el.classList.remove('drop-target'); });
    dayEl.classList.add('drop-target');
  });
  body.addEventListener('dragleave', (e) => {
    const dayEl = e.target.closest('.day[data-day-date]');
    if (dayEl && !dayEl.contains(e.relatedTarget)) dayEl.classList.remove('drop-target');
  });
  body.addEventListener('drop', async (e) => {
    const dayEl = e.target.closest('.day[data-day-date]');
    const planId = draggingPlanId || e.dataTransfer?.getData?.('text/plain');
    draggingPlanId = null;
    body.querySelectorAll('.day.drop-target').forEach((el) => el.classList.remove('drop-target'));
    if (!dayEl || !planId) return;
    e.preventDefault();
    const targetDate = dayEl.dataset.dayDate;
    const [plans, rides] = await Promise.all([store.listPlans(), store.listHistory()]);
    const plan = plans.find((p) => p.id === planId);
    if (!plan || plan.date === targetDate) return;
    const wk = planWeek({ monday: weekStart(plan.date), plans, rides, library: state.library, ftpHistory: settings.ftpHistory, ftp: settings.ftp });
    const matchedItem = wk.days.flatMap((d) => d.items).find((x) => x.plan.id === plan.id);
    if (plan.linkedRideId || matchedItem?.ride) {
      ctx.toast(t`已完成或已关联骑行的计划不可拖拽改期`, 'warn', 3500);
      return;
    }
    await store.putPlan({ ...plan, date: targetDate });
    ctx.toast(t`已改期到 ${targetDate}`);
    ctx.log('info', t`计划改期：${plan.date} → ${targetDate}`);
    await refreshPlan();
  });

  async function openPlanTemplateDialog() {
    const options = PLAN_TEMPLATES.map((tp) => `<option value="${esc(tp.id)}">${t`${esc(tp.name)}（${tp.weeks} 周 · ${tp.sessions.length} 练）`}</option>`).join('');
    const descHtml = (id) => {
      const tp = PLAN_TEMPLATES.find((x) => x.id === id) || PLAN_TEMPLATES[0];
      return t`${esc(tp.summary)} · 起始周自动对齐到所选日期所在周一。`;
    };
    const res = await ctx.formDialog({
      title: t`套用多周训练计划模板`,
      iconName: 'sparkles',
      okText: t`一键生成计划`,
      bodyHtml: `
        <label class="f-row"><span>${t`选择训练模板`}</span><select id="fmTplId" class="select-input">${options}</select></label>
        <p class="hint" id="fmTplDesc" style="margin:0">${descHtml(PLAN_TEMPLATES[0].id)}</p>
        <label class="f-row"><span>${t`起始日期（自动对齐至该周周一）`}</span><input id="fmTplStart" type="date" class="text-input" value="${esc(monday)}"></label>`,
      onOpen: (dlg) => {
        const sel = dlg.querySelector('#fmTplId');
        const desc = dlg.querySelector('#fmTplDesc');
        sel?.addEventListener('change', () => { if (desc) desc.innerHTML = descHtml(sel.value); });
      },
      onSubmit: (dlg) => {
        const tplId = dlg.querySelector('#fmTplId')?.value;
        const start = dlg.querySelector('#fmTplStart')?.value;
        if (!tplId || !start) { ctx.toast(t`请选择模板和起始日期`, 'warn'); return false; }
        return { tplId, start };
      },
    });
    if (!res) return;
    const generated = applyPlanTemplate(res.tplId, res.start);
    const tpl = PLAN_TEMPLATES.find((x) => x.id === res.tplId);
    const dates = generated.map((g) => g.date).sort();
    const existingPlans = await store.listPlans();
    const overlapCount = existingPlans.filter((p) => p.date >= dates[0] && p.date <= dates[dates.length - 1]).length;
    if (overlapCount > 0) {
      const ok = await ctx.confirmDialog({
        title: t`目标周期已有训练计划`,
        body: t`${dates[0]} 至 ${dates[dates.length - 1]} 已有 ${overlapCount} 条计划，套用「${tpl?.name || t`模板`}」将追加 ${generated.length} 条新计划（不会删除已有条目）。确定继续？`,
        okText: t`继续套用`,
        iconName: 'sparkles',
      });
      if (!ok) return;
    }
    for (const p of generated) await store.putPlan(p);
    monday = weekStart(res.start);
    ctx.toast(t`已生成「${tpl?.name || t`训练计划`}」（${generated.length} 次训练，起始周 ${monday}）`, 'ok', 4500);
    ctx.log('info', t`套用多周模板 ${tpl?.name}：起始 ${monday}，生成 ${generated.length} 条计划`);
    await refreshPlan();
  }

  async function handleCopyWeekToNext() {
    const plans = await store.listPlans();
    const nextMon = addDays(monday, 7);
    const copied = copyWeekPlans(plans, monday, nextMon);
    if (!copied.length) {
      ctx.toast(t`本周暂无计划可复制`, 'warn');
      return;
    }
    const nextWeekDates = new Set(Array.from({ length: 7 }, (_, i) => addDays(nextMon, i)));
    const existingNext = plans.filter((p) => nextWeekDates.has(p.date)).length;
    if (existingNext > 0) {
      const ok = await ctx.confirmDialog({
        title: t`复制本周计划到下周？`,
        body: t`下周（${md(nextMon)} 起）已有 ${existingNext} 条计划，本次将追加复制 ${copied.length} 条计划（不会删除下周原有条目）。确定继续？`,
        okText: t`追加复制`,
        iconName: 'copy',
      });
      if (!ok) return;
    }
    for (const p of copied) await store.putPlan(p);
    monday = nextMon;
    ctx.toast(t`已复制 ${copied.length} 条计划到下周（${md(nextMon)} 起）`);
    ctx.log('info', t`复制整周计划：${addDays(nextMon, -7)} → ${nextMon}（${copied.length} 条）`);
    await refreshPlan();
  }

  body.addEventListener('change', async (e) => {
    const sel = e.target.closest('select.p-add');
    if (sel && sel.value) {
      const date = sel.dataset.date, workoutId = sel.value;
      await store.putPlan({ id: newPlanId(), date, workoutId, order: Date.now() });
      ctx.log('info', t`已安排 ${date}：${findWorkout(workoutId, state.library)?.name}`);
      await refreshPlan();
      return;
    }
    const dateIn = e.target.closest('input.l-date');
    if (dateIn && dateIn.value) {
      const id = dateIn.closest('[data-id]').dataset.id;
      await store.putPlan({ id: newPlanId(), date: dateIn.value, workoutId: id, order: Date.now() });
      ctx.toast(t`已安排到 ${dateIn.value}`);
      ctx.log('info', t`已安排 ${dateIn.value}：${findWorkout(id, state.library)?.name}`);
      dateIn.value = '';
      dateIn.classList.remove('visible');
      dateIn.setAttribute('aria-hidden', 'true');
      dateIn.tabIndex = -1;
      await refreshPlan();
      return;
    }
    const ath = e.target.closest('[data-ath]');
    if (ath) onAthleteChange(ath);
  });

  body.addEventListener('focusout', (e) => {
    const dateIn = e.target.closest('input.l-date.visible');
    if (dateIn) {
      dateIn.classList.remove('visible');
      dateIn.setAttribute('aria-hidden', 'true');
      dateIn.tabIndex = -1;
    }
  });

  body.addEventListener('click', async (e) => {
    for (const menu of body.querySelectorAll('.lib-formats[open]')) {
      if (!menu.querySelector('summary').contains(e.target)) menu.open = false;
    }
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.line && $('edText')) {
      const editor = $('edText');
      const lines = editor.value.split('\n');
      const index = Number(btn.dataset.line) - 1;
      const start = lines.slice(0, index).reduce((n, line) => n + line.length + 1, 0);
      editor.focus();
      editor.setSelectionRange(start, start + lines[index].length);
      return;
    }
    // 计划
    if (btn.dataset.p) {
      if (btn.dataset.p === 'template') { await openPlanTemplateDialog(); return; }
      if (btn.dataset.p === 'copy-next') { await handleCopyWeekToNext(); return; }
      monday = btn.dataset.p === 'today' ? weekStart(isoDate()) : addDays(monday, btn.dataset.p === 'prev' ? -7 : 7);
      render();
      return;
    }
    const item = btn.closest('.p-item');
    if (btn.dataset.pa === 'del' && item) {
      await store.deletePlan(item.dataset.plan);
      await refreshPlan();
      return;
    }
    if (btn.dataset.pa === 'skip' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (plan) {
        await store.putPlan({ ...plan, skipped: !plan.skipped });
        ctx.toast(plan.skipped ? t`已恢复计划` : t`已标记为跳过/休息`);
        await refreshPlan();
      }
      return;
    }
    if (btn.dataset.pa === 'note' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (!plan) return;
      const res = await ctx.formDialog({
        title: t`计划备注（${plan.date}）`,
        iconName: 'message-square',
        okText: t`保存备注`,
        bodyHtml: `<label class="f-row"><span>${t`备注内容（如体能状态、调整原因、休息说明）`}</span><textarea id="fmPlanNote" class="text-input" maxlength="200" placeholder="${t`例如：腿略酸，降强度 5% 或改天补练`}">${esc(plan.note || '')}</textarea></label>`,
        onSubmit: (dlg) => ({ note: dlg.querySelector('#fmPlanNote')?.value.trim() || '' }),
      });
      if (!res) return;
      await store.putPlan({ ...plan, note: res.note });
      ctx.toast(t`已更新计划备注`);
      await render();
      return;
    }
    if (btn.dataset.pa === 'link' && item) {
      const [plans, rides] = await Promise.all([store.listPlans(), store.listHistory()]);
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (!plan) return;
      const recentRides = rides.filter((r) => !r.simulated).sort((a, b) => b.startWall.localeCompare(a.startWall)).slice(0, 30);
      if (!recentRides.length) { ctx.toast(t`暂无可关联的历史骑行记录`, 'warn'); return; }
      const options = recentRides.map((r) => {
        const dt = rideDate(r);
        const title = r.title || r.routeName;
        const detail = `${fmtTime(r.elapsed)} · ${Math.round(r.avgPower || 0)} W${r.workout ? ` · ${esc(r.workout.name)}` : ''}`;
        return `<option value="${esc(r.id)}">${t`${esc(dt)} · ${esc(title)}（${detail}）`}</option>`;
      }).join('');
      const res = await ctx.formDialog({
        title: t`关联已完成骑行（${plan.date}）`,
        iconName: 'link',
        okText: t`确认关联`,
        bodyHtml: `<label class="f-row"><span>${t`选择一条历史骑行作为本计划的完成/补练记录`}</span><select id="fmLinkRide" class="select-input">${options}</select></label>`,
        onSubmit: (dlg) => ({ rideId: dlg.querySelector('#fmLinkRide')?.value || '' }),
      });
      if (!res?.rideId) return;
      await store.putPlan({ ...plan, skipped: false, linkedRideId: res.rideId });
      ctx.toast(t`已关联骑行记录`);
      await refreshPlan();
      return;
    }
    if (btn.dataset.pa === 'unlink' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (plan) {
        const next = { ...plan };
        delete next.linkedRideId;
        await store.putPlan(next);
        ctx.toast(t`已解除关联`);
        await refreshPlan();
      }
      return;
    }
    if (btn.dataset.pa === 'ride' && item) { await useWorkout(item.dataset.wid); return; }
    const rideId = (btn.dataset.pa === 'view' ? item : btn).dataset?.ride;
    if (rideId) {
      const rec = (await store.listHistory()).find((r) => r.id === decodeURIComponent(rideId));
      if (rec) ctx.showRecord(rec);
      return;
    }
    // 课表库
    const row = btn.closest('[data-id]');
    const l = btn.dataset.l;
    if (l === 'new') {
      const parsed = parseWorkoutText(NEW_TEMPLATE);
      editing = { id: null, name: '', note: '', text: NEW_TEMPLATE, mode: 'blocks', blocks: stepsToBlocks(parsed.steps), blocksDirty: false };
      render();
      return;
    }
    if (l === 'clear') { await useWorkout(''); return; }
    if (l === 'import') { $('wkFile').click(); return; }
    if (l === 'ride' && row) { await useWorkout(row.dataset.id); return; }
    if (l === 'plan' && row) {
      const input = row.querySelector('input.l-date');
      input.value = '';
      if (typeof input.showPicker === 'function') {
        try { input.showPicker(); return; } catch { /* 降级为内联显示日期输入框 */ }
      }
      input.classList.add('visible');
      input.removeAttribute('aria-hidden');
      input.tabIndex = 0;
      input.focus();
      return;
    }
    if (l === 'edit' && row) {
      const w = findWorkout(row.dataset.id, state.library);
      const txt = w.text || workoutToText(w.steps);
      const lossless = isLosslessInBlocks(w.steps);
      editing = w.builtin
        ? { id: null, name: t`${w.name}（副本）`, note: w.note, text: txt, mode: lossless ? 'blocks' : 'text', blocks: stepsToBlocks(w.steps), blocksDirty: false }
        : { id: w.id, name: w.name, note: w.note, text: txt, mode: lossless ? 'blocks' : 'text', blocks: stepsToBlocks(w.steps), blocksDirty: false };
      render();
      return;
    }
    if (l === 'copy' && row) {
      const w = findWorkout(row.dataset.id, state.library);
      await ctx.copyText(`${w.name}\n\n${w.text || workoutToText(w.steps)}`, `${w.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.txt`, t`课表文本已复制`);
      return;
    }
    if ((l === 'exp-zwo' || l === 'exp-erg' || l === 'exp-mrc') && row) {
      const w = findWorkout(row.dataset.id, state.library);
      if (w) downloadWorkoutFormat(w, l.slice(4));
      return;
    }
    if (l === 'ed-exp-zwo' || l === 'ed-exp-erg' || l === 'ed-exp-mrc') {
      const { steps, errors } = parseWorkoutText(editing?.text || '');
      if (errors.length || !steps.length) { ctx.toast(t`请先修正课表语法错误再导出`, 'warn'); return; }
      const name = ($('edName')?.value || editing?.name || '').trim() || t`VeloRealm课表`;
      const note = ($('edNote')?.value || editing?.note || '').trim();
      downloadWorkoutFormat({ name, note, steps }, l.slice(7));
      return;
    }
    if (l === 'del' && row) {
      const w = findWorkout(row.dataset.id, state.library);
      const ok = await ctx.confirmDialog({
        title: t`删除课表“${w.name}”？`,
        body: t`删除后无法恢复；已安排的计划会显示为“课表已删除”，已有骑行记录不受影响。`,
        okText: t`删除课表`,
        danger: true,
      });
      if (!ok) return;
      await store.deleteWorkout(w.id);
      ctx.log('info', t`已删除课表 ${w.name}`);
      if (settings.workout === w.id && !state.ride?.started) ctx.selectWorkout('');
      await ctx.loadLibrary();
      render();
      return;
    }
    // 积木编辑器操作
    if (btn.dataset.edMode && editing) {
      const nextMode = btn.dataset.edMode;
      if (nextMode === editing.mode) return;
      if (nextMode === 'blocks') {
        const { steps, errors } = parseWorkoutText(editing.text);
        if (errors.length) {
          ctx.toast(t`请先修正第 ${errors[0].line} 行语法错误再切换到积木编辑`, 'warn', 4000);
          return;
        }
        if (!isLosslessInBlocks(steps)) {
          const ok = await ctx.confirmDialog({
            title: t`切换到积木编辑？`,
            body: t`当前课表包含范围目标（如 80-90% / Z2）、绝对瓦数、多条/定时指导语或 3 步以上重复组等高级特性；在积木模式修改后会按积木格式标准化简化。确定切换？`,
            okText: t`切换积木模式`,
            iconName: 'layout-grid',
          });
          if (!ok) return;
        }
        editing.blocks = stepsToBlocks(steps);
        editing.blocksDirty = false;
      } else if (editing.blocksDirty) {
        editing.text = blocksToText(editing.blocks);
      }
      editing.mode = nextMode;
      render();
      return;
    }
    if (btn.dataset.blkAdd && editing) {
      const kind = btn.dataset.blkAdd;
      if (kind === 'steady') editing.blocks.push({ type: 'steady', dur: 600, unit: 'pct', pct: 85, label: t`稳态`, intensity: 'active', cad: '', cue: '' });
      else if (kind === 'ramp') editing.blocks.push({ type: 'ramp', dur: 600, unit: 'pct', a: 50, b: 75, label: t`斜坡热身`, intensity: 'warmup', cad: '', cue: '' });
      else if (kind === 'intervals') editing.blocks.push({ type: 'intervals', reps: 4, unit: 'pct', onDur: 180, onPct: 110, onLabel: t`高强度`, onCad: '95', offDur: 180, offPct: 55, offLabel: t`恢复`, offCad: '', cue: '' });
      else if (kind === 'free') editing.blocks.push({ type: 'free', dur: 600, label: t`自由骑`, intensity: 'active', cad: '', cue: '' });
      redrawBlocks(editing.blocks.length - 1, 'add');
      return;
    }
    if (btn.dataset.blkAct && editing) {
      const idx = Number(btn.closest('[data-blk-idx]')?.dataset.blkIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= editing.blocks.length) return;
      const act = btn.dataset.blkAct;
      if (act === 'del') {
        if (editing.blocks.length <= 1) { ctx.toast(t`至少保留一个步骤`, 'warn'); return; }
        editing.blocks.splice(idx, 1);
        btn.closest('[data-blk-idx]').remove();
      } else if (act === 'up' && idx > 0) {
        [editing.blocks[idx - 1], editing.blocks[idx]] = [editing.blocks[idx], editing.blocks[idx - 1]];
      } else if (act === 'down' && idx < editing.blocks.length - 1) {
        [editing.blocks[idx], editing.blocks[idx + 1]] = [editing.blocks[idx + 1], editing.blocks[idx]];
      }
      const next = act === 'up' ? idx - 1 : act === 'down' ? idx + 1 : Math.min(idx, editing.blocks.length - 1);
      redrawBlocks(next, act);
      return;
    }
    if (l === 'cancel') { if (await leaveEditor()) render(); return; }
    if (l === 'save') { await saveEditor(); return; }
    // 运动员
    if (btn.dataset.a === 'vt-sync') { await ctx.syncFromVeloTrace?.(); return; }
    if (btn.dataset.a === 'ai') { ctx.copyAi(null); return; }
    if (btn.dataset.a === 'backup-export') { await ctx.exportDataBackup(); return; }
    if (btn.dataset.a === 'backup-import') { ctx.importDataBackup(); return; }
    if (btn.dataset.a === 'hist-add') {
      const date = $('fhDate').value, v = Number($('fhFtp').value);
      if (!date || !(v >= 50 && v <= 600)) { ctx.toast(t`请填写日期和 50–600 W 的 FTP`, 'warn'); return; }
      setHistory(setFtpOn(settings.ftpHistory, date, v));
      return;
    }
    if (btn.dataset.hdel) { setHistory(settings.ftpHistory.filter((h) => h.date !== btn.dataset.hdel)); return; }
  });

  async function useWorkout(id) {
    const next = findWorkout(id, state.library);
    if (id && !next) return false;
    if (next && !state.wk?.done && state.wk?.workout.id === id) return close();
    if (state.ride?.started && !state.ride.finished && state.wk && !state.wk.done) {
      const ok = await ctx.confirmDialog({
        title: next ? t`切换训练课表？` : t`取消当前课表？`,
        body: next ? t`保留已骑步骤，从现在开始新课表。` : t`保留已骑步骤，恢复坡度模拟。`,
        okText: next ? t`切换课表` : t`取消课表`,
      });
      if (!ok) return false;
    }
    if (!(await close())) return false;
    ctx.selectWorkout(id);
    ctx.toast(next ? t`已选用：${next.name}` : t`已取消训练，恢复坡度模拟`);
    return true;
  }

  function downloadWorkoutFormat(workout, fmt) {
    try {
      const base = (workout.name || 'workout').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 48) || 'workout';
      let content, mime;
      if (fmt === 'zwo') { content = exportWorkoutZwo(workout, settings.ftp); mime = 'application/xml'; }
      else if (fmt === 'erg') { content = exportWorkoutErg(workout, settings.ftp); mime = 'text/plain'; }
      else { content = exportWorkoutMrc(workout, settings.ftp); mime = 'text/plain'; }
      const fileName = `${base}.${fmt}`;
      ctx.downloadText(content, fileName, mime);
      ctx.toast(t`已导出 ${fileName}`);
      ctx.log('info', t`已导出课表 ${fileName}`);
    } catch (err) {
      ctx.toast(t`导出失败：${err.message}`, 'err', 5000);
    }
  }

  // ---------- 课表库 ----------
  function renderLibrary() {
    const row = (w) => {
      const est = estimate(w);
      return `<div class="lib-item" data-id="${esc(w.id)}">
        <div class="lib-main">
          <div class="lib-title">${esc(w.name)}${w.builtin ? `<span class="tag">${t`内置`}</span>` : w.source && w.source !== 'text' ? `<span class="tag">${esc(w.source.toUpperCase())}</span>` : ''}${settings.workout === w.id ? `<span class="tag on">${t`已选用`}</span>` : ''}</div>
          <div class="lib-meta">${fmtTime(est.total)} · IF ${est.if == null ? '--' : est.if.toFixed(2)} · TSS ${r0(est.tss)}${est.freeSec ? ` · ${t`含自由骑 ${fmtTime(est.freeSec)}`}` : ''}${w.note ? ` · ${esc(w.note)}` : ''}</div>
        </div>
        <div class="wk-strip">${ctx.stripHtml(w.steps, settings.ftp)}</div>
        <div class="lib-acts">
          ${settings.workout === w.id && !state.wk?.done
            ? `<button class="btn sm" data-l="clear">${t`取消课表`}</button>`
            : `<button class="btn sm primary" data-l="ride">${t`骑这个`}</button>`}
          <button class="btn sm" data-l="plan" title="${t`安排到某一天`}"><span data-icon="calendar" data-size="14"></span>${t`安排`}</button><input type="date" class="l-date text-input" tabindex="-1" aria-hidden="true" aria-label="${t`选择安排日期`}">
          <details class="lib-formats"><summary title="${t`导出课表`}" aria-label="${t`导出课表`}"><span data-icon="download" data-size="14"></span></summary><span class="lib-exp">
            <button class="mini" data-l="exp-zwo" title="${t`导出 Zwift .zwo`}">ZWO</button>
            <button class="mini" data-l="exp-erg" title="${t`按当前 FTP 导出 .erg`}">ERG</button>
            <button class="mini" data-l="exp-mrc" title="${t`按 %FTP 导出 .mrc`}">MRC</button>
          </span></details>
          <button class="icon-btn" data-l="edit" title="${w.builtin ? t`另存一份再编辑` : t`编辑`}" aria-label="${w.builtin ? t`另存一份再编辑` : t`编辑`}"><span data-icon="pencil" data-size="14"></span></button>
          <button class="icon-btn" data-l="copy" title="${t`复制课表文本（可发给 AI 或别处）`}" aria-label="${t`复制课表文本`}"><span data-icon="copy" data-size="14"></span></button>
          ${w.builtin ? '' : `<button class="icon-btn danger" data-l="del" title="${t`删除`}" aria-label="${t`删除课表`}"><span data-icon="trash" data-size="14"></span></button>`}
        </div>
      </div>`;
    };
    body.innerHTML = `<div class="lib-head">
        <button class="btn sm primary" data-l="new"><span data-icon="plus" data-size="14"></span>${t`新建课表`}</button>
        <button class="btn sm" data-l="import"><span data-icon="upload" data-size="14"></span>${t`导入文件`}</button>
        <span class="hint">${t`支持 Zwift .zwo、.erg、.mrc 和文本语法；按 FTP ${settings.ftp} W 预估`}</span>
      </div>
      <div id="wkImportError" class="ed-errors" role="alert" hidden></div>
      <div class="lib-list">${[...state.library].sort((a, b) => Number(!!a.builtin) - Number(!!b.builtin)).map(row).join('')}</div>`;
  }

  $('wkFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const r = importWorkoutFile(file.name, await file.text());
      const w = makeWorkout({ name: r.name, note: r.note, text: r.text, source: r.source });
      await store.putWorkout(w);
      await ctx.loadLibrary();
      ctx.log('info', t`已导入课表 ${w.name}：${w.steps.length} 步，${fmtTime(w.steps.reduce((a, s) => a + s.dur, 0))}`);
      ctx.toast(t`已导入 ${w.name}`);
      if (tab === 'library' && !editing) render();
    } catch (err) {
      ctx.log('err', t`导入课表失败：${err.message}`);
      const error = $('wkImportError');
      if (error) {
        error.hidden = false;
        error.textContent = t`导入失败：${file.name} · ${err.message}`;
        error.scrollIntoView({ block: 'nearest' });
      } else ctx.toast(t`导入失败：${err.message}`, 'err', 6000);
    }
  };

  // 仅修改受影响的节点，保留预览、名称、滚动位置和编辑焦点。
  function redrawBlocks(idx, action) {
    const list = $('blkList');
    const blocks = editing.blocks;
    const scroll = list.scrollTop;
    if (action === 'add') list.insertAdjacentHTML('beforeend', blockCardHtml(blocks[idx], idx, blocks.length));
    if (action === 'up') list.insertBefore(list.children[idx + 1], list.children[idx]);
    if (action === 'down') list.insertBefore(list.children[idx], list.children[idx - 1]);
    if (action === 'unit') list.children[idx].outerHTML = blockCardHtml(blocks[idx], idx, blocks.length);
    [...list.children].forEach((card, i) => {
      card.dataset.blkIdx = String(i);
      card.querySelector('.blk-idx').textContent = '#' + (i + 1);
      card.querySelector('[data-blk-act="up"]').disabled = i === 0;
      card.querySelector('[data-blk-act="down"]').disabled = i === blocks.length - 1;
    });
    const current = list.children[idx];
    if (action === 'add' || action === 'unit') ctx.hydrateIcons(current);
    editing.blocksDirty = true;
    editing.text = blocksToText(blocks);
    editing.preview();
    list.scrollTop = scroll;
    const focus = action === 'unit' ? '[data-bf="unit"]' : `[data-blk-act="${action}"]:enabled`;
    (current.querySelector(focus) || current.querySelector('input'))?.focus({ preventScroll: true });
    if (action === 'add') current.scrollIntoView({ block: 'nearest' });
  }

  function blockCardHtml(blk, idx, total) {
    const typeLabels = { steady: t`稳态`, ramp: t`斜坡`, intervals: t`间歇组`, free: t`自由骑` };
    const head = `<div class="blk-head">
      <span class="tag on">${typeLabels[blk.type] || t`步骤`}</span>
      <span class="blk-idx">#${idx + 1}</span>
      <div class="blk-move">
        <button type="button" class="mini" data-blk-act="up" ${idx === 0 ? 'disabled' : ''} title="${t`上移`}" aria-label="${t`上移`}"><span data-icon="arrow-up" data-size="12"></span></button>
        <button type="button" class="mini" data-blk-act="down" ${idx === total - 1 ? 'disabled' : ''} title="${t`下移`}" aria-label="${t`下移`}"><span data-icon="arrow-down" data-size="12"></span></button>
        <button type="button" class="mini danger" data-blk-act="del" title="${t`删除步骤`}" aria-label="${t`删除步骤`}"><span data-icon="trash" data-size="12"></span></button>
      </div>
    </div>`;
    const splitDur = (sec) => [Math.floor((sec || 0) / 60), Math.round((sec || 0) % 60)];
    const unit = blk.unit === 'w' ? 'w' : 'pct';
    const uLbl = unit === 'w' ? 'W' : '%FTP';
    const maxVal = unit === 'w' ? 2000 : 300;
    const unitSel = `<label><span>${t`单位`}</span><select class="select-input text-input sm" data-bf="unit"><option value="pct"${unit === 'pct' ? ' selected' : ''}>%FTP</option><option value="w"${unit === 'w' ? ' selected' : ''}>W</option></select></label>`;
    if (blk.type === 'intervals') {
      const [onM, onS] = splitDur(blk.onDur);
      const [offM, offS] = splitDur(blk.offDur);
      return `<div class="blk-card" data-blk-idx="${idx}">${head}
        <div class="blk-grid">
          <label><span>${t`重复次数`}</span><input type="number" class="text-input sm" data-bf="reps" min="1" max="50" value="${esc(blk.reps)}"></label>
          ${unitSel}
          <label><span>${t`发力时长(分:秒)`}</span><div class="dur-pair"><input type="number" class="text-input sm" data-bf="onMin" min="0" max="180" value="${onM}"><em>${t`分`}</em><input type="number" class="text-input sm" data-bf="onSec" min="0" max="59" value="${onS}"><em>${t`秒`}</em></div></label>
          <label><span>${t`发力强度(${uLbl})`}</span><input type="number" class="text-input sm" data-bf="onPct" min="10" max="${maxVal}" step="${unit === 'w' ? 1 : 0.1}" value="${esc(blk.onPct)}"></label>
          <label><span>${t`恢复时长(分:秒)`}</span><div class="dur-pair"><input type="number" class="text-input sm" data-bf="offMin" min="0" max="180" value="${offM}"><em>${t`分`}</em><input type="number" class="text-input sm" data-bf="offSec" min="0" max="59" value="${offS}"><em>${t`秒`}</em></div></label>
          <label><span>${t`恢复强度(${uLbl})`}</span><input type="number" class="text-input sm" data-bf="offPct" min="10" max="${maxVal}" step="${unit === 'w' ? 1 : 0.1}" value="${esc(blk.offPct)}"></label>
          <label><span>${t`发力踏频(rpm)`}</span><input type="text" class="text-input sm" data-bf="onCad" value="${esc(blk.onCad || '')}" placeholder="${t`如 95 或 90-100`}"></label>
          <label><span>${t`发力名称`}</span><input type="text" class="text-input sm" data-bf="onLabel" maxlength="24" value="${esc(blk.onLabel || '')}"></label>
          <label class="wide"><span>${t`骑行指导语（可选）`}</span><input type="text" class="text-input sm" data-bf="cue" maxlength="60" value="${esc(blk.cue || '')}" placeholder="${t`例如：保持核心稳定，高踏频输出`}"></label>
        </div>
      </div>`;
    }
    const [m, s] = splitDur(blk.dur);
    const powerHtml = blk.type === 'free'
      ? ''
      : blk.type === 'ramp'
        ? `${unitSel}
           <label><span>${t`起始(${uLbl})`}</span><input type="number" class="text-input sm" data-bf="a" min="10" max="${maxVal}" step="${unit === 'w' ? 1 : 0.1}" value="${esc(blk.a)}"></label>
           <label><span>${t`结束(${uLbl})`}</span><input type="number" class="text-input sm" data-bf="b" min="10" max="${maxVal}" step="${unit === 'w' ? 1 : 0.1}" value="${esc(blk.b)}"></label>`
        : `${unitSel}
           <label><span>${t`目标(${uLbl})`}</span><input type="number" class="text-input sm" data-bf="pct" min="10" max="${maxVal}" step="${unit === 'w' ? 1 : 0.1}" value="${esc(blk.pct)}"></label>`;
    return `<div class="blk-card" data-blk-idx="${idx}">${head}
      <div class="blk-grid">
        <label><span>${t`时长(分:秒)`}</span><div class="dur-pair"><input type="number" class="text-input sm" data-bf="durMin" min="0" max="240" value="${m}"><em>${t`分`}</em><input type="number" class="text-input sm" data-bf="durSec" min="0" max="59" value="${s}"><em>${t`秒`}</em></div></label>
        ${powerHtml}
        <label><span>${t`踏频(rpm)`}</span><input type="text" class="text-input sm" data-bf="cad" value="${esc(blk.cad || '')}" placeholder="${t`可选，如 90`}"></label>
        <label><span>${t`步骤名称`}</span><input type="text" class="text-input sm" data-bf="label" maxlength="24" value="${esc(blk.label || '')}"></label>
        <label class="wide"><span>${t`骑行指导语（可选）`}</span><input type="text" class="text-input sm" data-bf="cue" maxlength="60" value="${esc(blk.cue || '')}" placeholder="${t`例如：放松肩膀，平稳呼吸`}"></label>
      </div>
    </div>`;
  }

  function renderEditor() {
    const initial = editing.original === undefined;
    editing.original ??= draft();
    if (!editing.mode) editing.mode = 'blocks';
    if (!editing.blocks) editing.blocks = stepsToBlocks(parseWorkoutText(editing.text).steps);
    const isBlocks = editing.mode === 'blocks';
    body.innerHTML = `<div class="editor">
        <div class="ed-top-bar">
          <div class="ed-fields">
            <label class="row"><span>${t`名称`}</span><input id="edName" class="text-input" maxlength="40" value="${esc(editing.name)}"></label>
            <label class="row"><span>${t`说明`}</span><input id="edNote" class="text-input" maxlength="80" value="${esc(editing.note)}" placeholder="${t`可选`}"></label>
          </div>
          <div class="segmented ed-mode-switch" role="tablist" aria-label="${t`编辑模式`}">
            <button type="button" data-ed-mode="blocks" class="${isBlocks ? 'active' : ''}" role="tab" aria-selected="${isBlocks}"><span data-icon="layout-grid" data-size="13"></span>${t`积木编辑`}</button>
            <button type="button" data-ed-mode="text" class="${!isBlocks ? 'active' : ''}" role="tab" aria-selected="${!isBlocks}"><span data-icon="terminal" data-size="13"></span>${t`文本语法`}</button>
          </div>
        </div>
        <div class="ed-main">
          ${isBlocks
            ? `<div class="blk-editor" id="blkEditor">
                <div class="blk-toolbar">
                  <button type="button" class="btn sm" data-blk-add="steady"><span data-icon="plus" data-size="13"></span>${t`稳态`}</button>
                  <button type="button" class="btn sm" data-blk-add="ramp"><span data-icon="plus" data-size="13"></span>${t`斜坡`}</button>
                  <button type="button" class="btn sm" data-blk-add="intervals"><span data-icon="plus" data-size="13"></span>${t`间歇组`}</button>
                  <button type="button" class="btn sm" data-blk-add="free"><span data-icon="plus" data-size="13"></span>${t`自由骑`}</button>
                </div>
                <div class="blk-list" id="blkList">${editing.blocks.map((b, i) => blockCardHtml(b, i, editing.blocks.length)).join('')}</div>
              </div>`
            : `<textarea id="edText" class="text-input" spellcheck="false">${esc(editing.text)}</textarea>`}
          <div class="ed-side">
            <div class="ed-preview" id="edPreview"></div>
            ${isBlocks ? `<details class="ed-help"><summary>${t`查看生成的标准文本 DSL`}</summary><pre class="ed-dsl-pre" id="edDslPre">${esc(editing.text)}</pre></details>` : `<details class="ed-help"><summary>${t`语法说明`}</summary>${SYNTAX_HELP}</details>`}
          </div>
        </div>
        <div class="actions">
          <div class="ed-export">
            <button class="btn sm" data-l="ed-exp-zwo" title="${t`导出 .zwo`}"><span data-icon="download" data-size="13"></span>ZWO</button>
            <button class="btn sm" data-l="ed-exp-erg" title="${t`导出 .erg`}">ERG</button>
            <button class="btn sm" data-l="ed-exp-mrc" title="${t`导出 .mrc`}">MRC</button>
          </div>
          <button class="btn" data-l="cancel">${t`取消`}</button>
          <button class="btn primary" data-l="save"><span data-icon="check"></span>${t`保存`}</button>
        </div>
      </div>`;
    const preview = () => {
      editing.name = $('edName').value;
      editing.note = $('edNote').value;
      if (!isBlocks && $('edText')) editing.text = $('edText').value;
      const dslPre = $('edDslPre');
      if (dslPre) dslPre.textContent = editing.text;
      const { steps, errors } = parseWorkoutText(editing.text);
      const est = steps.length ? estimateWorkout({ steps }, settings.ftp) : null;
      const warnings = errors.map((x) => {
        const message = x.line ? t`第 ${x.line} 行：${esc(x.msg)}` : esc(x.msg);
        return x.line && !isBlocks ? `<button data-line="${x.line}">${message}</button>` : `<div>${message}</div>`;
      }).join('');
      $('edPreview').innerHTML = (warnings ? `<div class="ed-errors" role="alert">${warnings}</div>` : '') + (steps.length ? `<div class="wk-strip tall">${ctx.stripHtml(steps, settings.ftp)}</div>
          <div class="lib-meta">${t`${steps.length} 步 · ${fmtTime(est.total)} · IF ${est.if == null ? '--' : est.if.toFixed(2)} · TSS ${r0(est.tss)}（FTP ${settings.ftp} W）`}</div>
          <ol class="ed-steps">${steps.map((s) => `<li><b>${fmtTime(s.dur)}</b> ${esc(s.label)} <em>${describe(s)}</em></li>`).join('')}</ol>` : '');
    };
    editing.preview = preview;
    for (const key of ['name', 'note']) {
      const field = $(key === 'name' ? 'edName' : 'edNote');
      field.addEventListener('input', () => { editing[key] = field.value; });
    }
    if (!isBlocks) $('edText')?.addEventListener('input', preview);
    else {
      const onBlockEdit = (ev) => {
        const inp = ev.target.closest('[data-bf]');
        const card = inp?.closest('[data-blk-idx]');
        if (!inp || !card) return;
        const idx = Number(card.dataset.blkIdx);
        const blk = editing.blocks[idx];
        if (!blk) return;
        const f = inp.dataset.bf;
        if (f === 'unit') {
          if (ev.type !== 'change') return;
          try {
            editing.blocks[idx] = convertBlockUnit(blk, inp.value, settings.ftp);
            redrawBlocks(idx, 'unit');
          } catch (err) {
            inp.value = blk.unit || 'pct';
            ctx.toast(err.message, 'warn');
          }
          return;
        }
        if (f === 'durMin' || f === 'durSec') {
          const mm = Math.max(0, Number(card.querySelector('[data-bf="durMin"]')?.value) || 0);
          const ss = Math.max(0, Number(card.querySelector('[data-bf="durSec"]')?.value) || 0);
          blk.dur = Math.max(5, Math.round(mm * 60 + ss));
        } else if (f === 'onMin' || f === 'onSec') {
          const mm = Math.max(0, Number(card.querySelector('[data-bf="onMin"]')?.value) || 0);
          const ss = Math.max(0, Number(card.querySelector('[data-bf="onSec"]')?.value) || 0);
          blk.onDur = Math.max(5, Math.round(mm * 60 + ss));
        } else if (f === 'offMin' || f === 'offSec') {
          const mm = Math.max(0, Number(card.querySelector('[data-bf="offMin"]')?.value) || 0);
          const ss = Math.max(0, Number(card.querySelector('[data-bf="offSec"]')?.value) || 0);
          blk.offDur = Math.max(5, Math.round(mm * 60 + ss));
        } else if (['reps', 'pct', 'a', 'b', 'onPct', 'offPct'].includes(f)) {
          blk[f] = Number(inp.value) || 0;
        } else {
          blk[f] = inp.value;
        }
        editing.blocksDirty = true;
        editing.text = blocksToText(editing.blocks);
        preview();
      };
      $('blkList')?.addEventListener('input', onBlockEdit);
      $('blkList')?.addEventListener('change', onBlockEdit);
    }
    preview();
    if (initial) {
      body.scrollTop = 0;
      $('edName').focus({ preventScroll: true });
    }
  }
  function describe(s) {
    if (s.kind === 'free') return t`自由骑`;
    const u = s.unit === 'w' ? ' W' : '% FTP';
    const v = s.kind === 'ramp' ? `${s.a}→${s.b}${u}` : s.kind === 'range' ? `${s.a}–${s.b}${u}` : `${s.a}${u}`;
    return `${v}${s.cad ? ` · ${s.cad[0] === s.cad[1] ? s.cad[0] : s.cad.join('–')} rpm` : ''}`;
  }
  async function saveEditor() {
    try {
      const text = editing.mode === 'blocks'
        ? (editing.blocksDirty ? blocksToText(editing.blocks) : editing.text)
        : $('edText').value;
      const w = makeWorkout({ id: editing.id, name: $('edName').value, note: $('edNote').value, text,
        source: editing.id ? findWorkout(editing.id, state.library)?.source || 'text' : 'text' });
      await store.putWorkout(w);
      ctx.log('info', t`已保存课表 ${w.name}（${w.steps.length} 步）`);
      ctx.toast(t`已保存 ${w.name}`);
      editing = null;
      await ctx.loadLibrary();
      render();
    } catch (err) { ctx.toast(err.message, 'err', 5000); }
  }

  // ---------- 运动员 ----------
  const FIELDS = [
    ['ftp', 'FTP', 'W', 50, 600, t`改动会按日期记入 FTP 历史`],
    ['riderKg', t`体重`, 'kg', 30, 150, ''],
    ['lthr', t`乳酸阈心率 LTHR`, 'bpm', 100, 220, t`填写后心率区间按 %LTHR 划分`],
    ['maxHr', t`最大心率`, 'bpm', 120, 230, t`没有 LTHR 时按 %最大心率划分`],
    ['restHr', t`静息心率`, 'bpm', 30, 100, ''],
    ['wPrimeKj', t`W′（无氧储备）`, 'kJ', 5, 40, t`用于 W′bal 曲线；常见 15–25 kJ`],
  ];
  async function renderAthlete(current) {
    const rides = await store.listHistory().catch(() => []);
    if (current !== revision) return;
    const agg = aggregateRides(rides);
    const basis = hrBasis(settings);
    const hb = hrZoneBpm(basis);
    const ftp = settings.ftp;
    const pz = POWER_ZONES.map((z, i) => {
      const lo = i ? Math.round(POWER_ZONES[i - 1].max * ftp) + 1 : 0;
      const hi = Number.isFinite(z.max) ? Math.round(z.max * ftp) : null;
      return `<span><i style="background:${z.color}"></i>Z${z.z} ${z.name} ${hi == null ? `>${lo - 1}` : `${lo}–${hi}`} W</span>`;
    }).join('');
    const hz = hb ? HR_ZONES.map((z, i) => `<span><i style="background:${z.color}"></i>Z${z.z} ${z.name} ${i === 0 ? `≤${hb[0]}` : i === 4 ? `>${hb[3]}` : `${hb[i - 1] + 1}–${hb[i]}`}</span>`).join('') : '';
    const hist = [...settings.ftpHistory].reverse();
    const vt = state.vtAthlete;
    const vtFormHtml = vt?.form
      ? `<div class="vt-form-summary">
          <span><small>${t`TSB 状态`}</small><b class="${(vt.form.tsb ?? 0) >= 0 ? 'pos' : 'neg'}">${vt.form.tsb != null ? `${vt.form.tsb > 0 ? '+' : ''}${vt.form.tsb.toFixed(1)}` : '--'}</b></span>
          <span><small>${t`CTL 体能`}</small><b>${vt.form.ctl != null ? vt.form.ctl.toFixed(1) : '--'}</b></span>
          <span><small>${t`ATL 疲劳`}</small><b>${vt.form.atl != null ? vt.form.atl.toFixed(1) : '--'}</b></span>
          ${vt.form.date ? `<span class="hint" style="margin:0">${t`截至 ${esc(vt.form.date)}`}</span>` : ''}
        </div>`
      : '';
    const vtSyncSection = window.velorealmDesktop
      ? `<div class="ath-block wide vt-sync-box">
          <div class="eyebrow">${t`VeloTrace 生态同步`}</div>
          ${vtFormHtml}
          <div class="ath-actions">
            <button class="btn sm primary" data-a="vt-sync"><span data-icon="refresh-cw" data-size="14"></span>${t`从 VeloTrace 同步 FTP / 体重 / 最大心率`}</button>
            <span class="hint" style="margin:0">${t`同步前会弹出对比预览，经你确认后才会更新本地档案`}</span>
          </div>
        </div>`
      : '';
    body.innerHTML = `<div class="ath">
      <div class="ath-block wide" style="border-top:0;padding-top:0">
        <div class="eyebrow">${t`跨骑行汇总（共 ${agg.total.count} 次 · 本月 ${agg.month.ym}）`}</div>
        <div class="ath-summary-grid">
          <div><span class="eyebrow">${t`累计里程`}</span><b>${fmtDist(agg.total.distM, 1)}<em>${distUnit()}</em></b><small>${t`本月 ${fmtDist(agg.month.distM, 1)} ${distUnit()} · ${agg.month.count} 次`}</small></div>
          <div><span class="eyebrow">${t`累计爬升`}</span><b>${fmtEle(agg.total.gainM)}<em>${eleUnit()}</em></b><small>${t`本月 ${`${fmtEle(agg.month.gainM)} ${eleUnit()}`}`}</small></div>
          <div><span class="eyebrow">${t`累计时长`}</span><b>${fmtTime(agg.total.elapsedSec)}</b><small>${t`本月 ${fmtTime(agg.month.elapsedSec)}`}</small></div>
          <div><span class="eyebrow">${t`累计做功`}</span><b>${Math.round(agg.total.workKj)}<em>kJ</em></b><small>${t`本月 ${`${Math.round(agg.month.workKj)} kJ`}`}</small></div>
        </div>
        ${agg.allTimeCurve.length >= 2 ? '<canvas class="curve-chart" id="athCurveChart"></canvas>' : `<p class="hint">${t`完成至少一次骑行后将在此展示历史最佳功率曲线。`}</p>`}
      </div>
      ${vtSyncSection}
      <div class="ath-grid">${FIELDS.map(([k, label, unit, lo, hi, hint]) => {
        // 体重：存储始终为 kg，英制下输入框按 lb 显示与校验
        const lb = k === 'riderKg' && isImperial();
        return `<label class="row" title="${esc(hint)}"><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span>
        <span class="num-input"><input data-ath="${esc(k)}" type="number" min="${lb ? kgToDisplay(lo, 0) : lo}" max="${lb ? kgToDisplay(hi, 0) : hi}" step="${k === 'wPrimeKj' ? 0.5 : lb ? 0.1 : 1}" value="${esc(lb ? kgToDisplay(settings[k]) : settings[k] ?? '')}" placeholder="${t`未填`}"><em>${esc(k === 'riderKg' ? weightUnit() : unit)}</em></span></label>`;
      }).join('')}</div>
      <div class="ath-side">
        <div class="ath-block"><div class="eyebrow">${t`功率区间（FTP ${esc(ftp)} W）`}</div><div class="zone-legend col">${pz}</div></div>
        <div class="ath-block"><div class="eyebrow">${basis ? t`心率区间（${esc(basis.label)} ${esc(basis.ref)}）` : t`心率区间`}</div>${hz ? `<div class="zone-legend col">${hz}</div>` : `<p class="hint">${t`填写 LTHR 或最大心率后显示`}</p>`}</div>
      </div>
      <div class="ath-block wide"><div class="eyebrow">${t`FTP 历史`}</div>
        <table class="hist"><tbody>${hist.length ? hist.map((h) => `<tr><td>${esc(h.date)}</td><td><b>${esc(h.ftp)}</b> W</td><td><button class="icon-btn danger" data-hdel="${esc(h.date)}" title="${t`删除这条`}" aria-label="${t`删除 ${esc(h.date)} 的 FTP 记录`}"><span data-icon="trash" data-size="14"></span></button></td></tr>`).join('') : `<tr><td colspan="3" class="hint">${t`还没有历史；当前 FTP ${esc(ftp)} W。改 FTP 时会自动记录`}</td></tr>`}</tbody></table>
        <div class="hist-add"><input type="date" id="fhDate" class="text-input" value="${isoDate()}"><span class="num-input"><input id="fhFtp" type="number" min="50" max="600" placeholder="FTP"><em>W</em></span><button class="btn sm" data-a="hist-add"><span data-icon="plus" data-size="14"></span>${t`补记`}</button></div>
        <p class="hint">${t`每次骑行保存当时的 FTP；计划按当天生效的 FTP 估算 TSS。补记过去的测试结果后，当前 FTP 取今天生效的那条。`}</p>
      </div>
      <div class="ath-block wide"><div class="eyebrow">${t`AI 分析`}</div>
        <p class="hint">${t`把运动员档案、最近 10 次骑行和未来 7 天计划整理成 Markdown，粘贴给你自己的 AI 助手。单次骑行的详细分析在完成页或骑行记录里“复制给 AI”。`}</p>
        <div class="ath-actions"><button class="btn sm" data-a="ai"><span data-icon="copy" data-size="14"></span>${t`复制近期训练摘要`}</button></div>
      </div>
      <div class="ath-block wide"><div class="eyebrow">${t`本机数据备份与迁移`}</div>
        <p class="hint">${t`导出本机保存的全部设置、FTP 历史、课表库、训练计划、骑行记录和导入路线（JSON），用于备份或在网页版与桌面版之间迁移。`}</p>
        <div class="ath-actions">
          <button class="btn sm" data-a="backup-export"><span data-icon="download" data-size="14"></span>${t`导出全部备份`}</button>
          <button class="btn sm" data-a="backup-import"><span data-icon="upload" data-size="14"></span>${t`导入备份恢复`}</button>
        </div>
      </div>
    </div>`;
    if (agg.allTimeCurve.length >= 2) {
      const cv = $('athCurveChart');
      if (cv) drawPowerCurve(cv, agg.allTimeCurve, ftp, { mainLabel: t`全历史最佳` });
    }
  }
  function onAthleteChange(input) {
    const k = input.dataset.ath;
    const [, , , lo, hi] = FIELDS.find((f) => f[0] === k);
    const raw = input.value.trim();
    if (raw === '' && k !== 'ftp' && k !== 'riderKg') { settings[k] = null; ctx.saveSettings(); render(); return; }
    const lb = k === 'riderKg' && isImperial();
    const num = lb ? Math.round(displayToKg(raw) * 100) / 100 : Number(raw);
    const v = Math.max(lo, Math.min(hi, num || lo));
    if (k === 'ftp') ctx.applyFtp(Math.round(v));
    else if (k === 'riderKg') ctx.applyRider('riderKg', v);
    else { settings[k] = v; ctx.saveSettings(); }
    render();
  }
  function setHistory(h) {
    settings.ftpHistory = h;
    const cur = ftpOn(h, isoDate(), settings.ftp);
    ctx.saveSettings();
    if (cur !== settings.ftp) {
      // 当前 FTP 跟随今天生效的那条；不再额外记历史
      settings.ftp = cur; ctx.saveSettings();
      ctx.ftpChanged();
      ctx.log('info', t`当前 FTP 按历史更新为 ${cur} W`);
    }
    render();
  }

  return { open, close, refresh, estimate, rideDate, useWorkout };
}
