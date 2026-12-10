// 训练面板：计划（周视图）、课表库（新建 / 编辑 / 导入）、运动员（FTP 历史、心率、W′）。
// 数据与骑行逻辑由 main.js 通过 ctx 传入；本模块只负责界面。
import {
  parseWorkoutText, makeWorkout, importWorkoutFile, estimateWorkout, findWorkout, workoutToText,
  exportWorkoutZwo, exportWorkoutErg, exportWorkoutMrc,
} from './workout.js';
import { planWeek, weekStart, addDays, newPlanId, rideDate } from './plan.js';
import { isoDate, ftpOn, setFtpOn, hrBasis, hrZoneBpm, HR_ZONES } from './athlete.js';
import { POWER_ZONES } from './ride.js';
import { aggregateRides } from './analysis.js';
import { drawPowerCurve } from './ride-chart.js';

const WEEKDAY = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const NEW_TEMPLATE = '- 10m ramp 50-75% 热身\n\n4x\n- 4m 105% 阈值以上 90rpm\n- 3m 55% 恢复\n\n- 10m 50% 放松';
const SYNTAX_HELP = `<p>每个步骤一行，以 <code>-</code> 开头：<b>时长</b> + <b>目标</b>，其余文字作为步骤名。</p>
<ul>
<li>时长：<code>10m</code> <code>30s</code> <code>1m30</code> <code>1h</code></li>
<li>目标：<code>90%</code>（FTP 百分比）、<code>80-90%</code>（范围，ERG 取中值）、<code>250w</code>、<code>Z2</code>、<code>ramp 50-75%</code>（线性变化）、<code>freeride</code>（自由骑，按路线坡度）</li>
<li>可选：踏频 <code>90rpm</code> 或 <code>85-95rpm</code>、强度标签 <code>intensity=warmup|active|rest|cooldown</code></li>
<li>骑行提示语：在步骤下一行写 <code>&gt; 30s 抬高踏频</code>（或 <code>&gt; 文字</code>），骑行到该时刻会在 HUD 弹出提示</li>
<li>重复：单独一行写 <code>4x</code>（可带小标题，如 <code>主课 4x</code>），其后的步骤到空行为止重复 4 次</li>
</ul><p>语法取自 intervals.icu 课表写法的常用子集，可直接粘贴 AI 给出的同格式课表。</p>`;

export function initTraining(ctx) {
  const { $, settings, state, store, escapeHtml: esc, fmtTime } = ctx;
  const panel = $('trainPanel'), body = $('trainBody');
  let tab = 'plan', monday = weekStart(isoDate()), editing = null;

  const ftpFor = (date) => ftpOn(settings.ftpHistory, date, settings.ftp);
  const estimate = (w, date = isoDate()) => estimateWorkout(w, ftpFor(date));
  const r0 = (v) => (v == null ? '--' : String(Math.round(v)));
  const md = (date) => { const [, m, d] = date.split('-'); return `${+m}/${+d}`; };

  function open(t = tab) {
    ctx.closeOthers();
    tab = t;
    panel.classList.add('open');
    render();
  }
  function close() {
    if (!panel.classList.contains('open')) return;
    panel.classList.remove('open');
    ctx.onPanelClosed?.();
  }
  const isOpen = () => panel.classList.contains('open');
  function refresh() { if (isOpen()) render(); }

  $('btnTraining').onclick = (e) => { e.stopPropagation(); isOpen() ? close() : open(); };
  $('btnTrainClose').onclick = close;
  $('trainTabs').addEventListener('click', async (e) => {
    const t = e.target.closest('[data-tab]')?.dataset.tab;
    if (!t || t === tab) return;
    if (editing) {
      const ok = await ctx.confirmDialog({ title: '放弃未保存的修改？', body: '当前课表编辑内容尚未保存，切换标签会丢失这些修改。', okText: '放弃修改', danger: true });
      if (!ok) return;
    }
    editing = null; tab = t; render();
  });

  async function render() {
    document.querySelectorAll('#trainTabs [data-tab]').forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    try {
      if (tab === 'plan') await renderPlan();
      else if (tab === 'library') editing ? renderEditor() : renderLibrary();
      else await renderAthlete();
    } catch (e) {
      body.innerHTML = `<p class="empty">读取失败：${esc(e.message)}</p>`;
      ctx.log('err', `训练面板：${e.message}`);
    }
    ctx.hydrateIcons(body);
  }

  // ---------- 计划 ----------
  const workoutOptions = () => {
    const opt = (w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`;
    const mine = state.library.filter((w) => !w.builtin);
    return `<optgroup label="内置课表">${state.library.filter((w) => w.builtin).map(opt).join('')}</optgroup>`
      + (mine.length ? `<optgroup label="我的课表">${mine.map(opt).join('')}</optgroup>` : '');
  };

  async function renderPlan() {
    const [plans, rides] = await Promise.all([store.listPlans(), store.listHistory()]);
    const wk = planWeek({ monday, plans, rides, library: state.library, ftpHistory: settings.ftpHistory, ftp: settings.ftp });
    const today = isoDate();
    const t = wk.totals;
    const opts = workoutOptions();
    const day = (d, i) => {
      const items = d.items.map(({ plan, workout, est, ride, load, skipped, linked, makeup }) => {
        const status = skipped ? 'skipped' : ride ? 'done' : d.date < today ? 'missed' : 'pending';
        const statusTxt = skipped
          ? '已跳过'
          : ride
            ? `<span data-icon="check" data-size="12"></span>${makeup ? '已补练' : linked ? '已关联' : '已完成'}`
            : status === 'missed' ? '未完成' : d.date === today ? '今天' : '';
        return `<div class="p-item ${status}" data-plan="${esc(plan.id)}" data-wid="${esc(plan.workoutId)}" ${ride ? `data-ride="${encodeURIComponent(ride.id)}"` : ''}>
          <div class="p-top"><span class="p-name" title="${esc(workout?.note || '')}">${workout ? esc(workout.name) : '（课表已删除）'}</span><span class="p-status">${statusTxt}</span></div>
          ${workout ? `<div class="wk-strip mini">${ctx.stripHtml(workout.steps, d.ftp)}</div>` : ''}
          <div class="p-meta">${est ? `${fmtTime(est.total)} · TSS ${r0(est.tss)}` : ''}${load ? ` · 实际 ${r0(load.tss)}` : ''}</div>
          ${plan.note ? `<div class="p-note" title="${esc(plan.note)}">${esc(plan.note)}</div>` : ''}
          <div class="p-acts">
            ${workout && !ride && !skipped ? '<button class="mini txt" data-pa="ride" title="选为当前训练">骑这个</button>' : ''}
            ${ride ? '<button class="mini txt" data-pa="view" title="查看这次骑行的统计与完成情况">查看</button>' : ''}
            ${linked ? '<button class="mini txt" data-pa="unlink" title="取消手动关联的骑行记录">解绑</button>' : (!ride && !skipped ? '<button class="mini" data-pa="link" title="手动关联一条已完成骑行（补练）" aria-label="关联已完成骑行"><span data-icon="link" data-size="12"></span></button>' : '')}
            <button class="mini" data-pa="note" title="${plan.note ? '编辑计划备注' : '添加计划备注'}" aria-label="编辑计划备注"><span data-icon="message-square" data-size="12"></span></button>
            <button class="mini txt" data-pa="skip" title="${skipped ? '恢复为待完成计划' : '标记当天跳过/休息'}">${skipped ? '恢复' : '跳过'}</button>
            <button class="mini" data-pa="del" title="从计划中移除" aria-label="从计划中移除"><span data-icon="x" data-size="12"></span></button>
          </div>
        </div>`;
      }).join('');
      const extra = d.extra.map(({ ride, load }) => `<button class="p-ride" data-ride="${encodeURIComponent(ride.id)}" title="计划外的骑行，点击查看">
          <span data-icon="activity" data-size="12"></span><span>${esc(ride.routeName)}</span><em>${fmtTime(ride.elapsed)} · TSS ${r0(load.tss)}</em></button>`).join('');
      return `<div class="day ${d.date === today ? 'today' : ''} ${d.date < today ? 'past' : ''}">
        <div class="day-head"><span class="eyebrow">${WEEKDAY[i]}</span><b>${md(d.date)}</b></div>
        ${items}${extra}
        <select class="p-add select-input" data-date="${esc(d.date)}" title="在这天安排课表" aria-label="在 ${esc(d.date)} 安排课表"><option value="">＋ 安排课表</option>${opts}</select>
      </div>`;
    };
    body.innerHTML = `<div class="plan-head">
        <div class="week-nav">
          <button class="icon-btn" data-p="prev" title="上一周"><span data-icon="chevron-left"></span></button>
          <button class="pill" data-p="today">本周</button>
          <button class="icon-btn" data-p="next" title="下一周"><span data-icon="chevron-right"></span></button>
          <b>${md(monday)} – ${md(addDays(monday, 6))}</b>
        </div>
        <div class="week-tot">
          <span><span class="eyebrow">计划</span><b>${fmtTime(t.plannedSec)}</b><em>TSS ${r0(t.plannedTss)} · ${t.plannedN} 次</em></span>
          <span><span class="eyebrow">已完成</span><b>${fmtTime(t.doneSec)}</b><em>TSS ${r0(t.doneTss)} · ${t.doneN} 次</em></span>
        </div>
      </div>
      <div class="week-grid">${wk.days.map(day).join('')}</div>
      <p class="hint">TSS 按当天生效的 FTP 估算；“已完成”只统计 VeloRealm 里的骑行。完整的体能曲线（CTL / ATL / TSB）请在 VeloTrace 查看。</p>`;
  }

  body.addEventListener('change', async (e) => {
    const sel = e.target.closest('select.p-add');
    if (sel && sel.value) {
      const date = sel.dataset.date, workoutId = sel.value;
      await store.putPlan({ id: newPlanId(), date, workoutId, order: Date.now() });
      ctx.log('info', `已安排 ${date}：${findWorkout(workoutId, state.library)?.name}`);
      await render();
      ctx.onPlansChanged();
      return;
    }
    const dateIn = e.target.closest('input.l-date');
    if (dateIn && dateIn.value) {
      const id = dateIn.closest('[data-id]').dataset.id;
      await store.putPlan({ id: newPlanId(), date: dateIn.value, workoutId: id, order: Date.now() });
      ctx.toast(`已安排到 ${dateIn.value}`);
      ctx.log('info', `已安排 ${dateIn.value}：${findWorkout(id, state.library)?.name}`);
      dateIn.value = '';
      dateIn.classList.remove('visible');
      dateIn.setAttribute('aria-hidden', 'true');
      dateIn.tabIndex = -1;
      ctx.onPlansChanged();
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
    const btn = e.target.closest('button');
    if (!btn) return;
    // 计划
    if (btn.dataset.p) {
      monday = btn.dataset.p === 'today' ? weekStart(isoDate()) : addDays(monday, btn.dataset.p === 'prev' ? -7 : 7);
      render();
      return;
    }
    const item = btn.closest('.p-item');
    if (btn.dataset.pa === 'del' && item) {
      await store.deletePlan(item.dataset.plan);
      await render();
      ctx.onPlansChanged();
      return;
    }
    if (btn.dataset.pa === 'skip' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (plan) {
        await store.putPlan({ ...plan, skipped: !plan.skipped });
        ctx.toast(plan.skipped ? '已恢复计划' : '已标记为跳过/休息');
        await render();
        ctx.onPlansChanged();
      }
      return;
    }
    if (btn.dataset.pa === 'note' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (!plan) return;
      const res = await ctx.formDialog({
        title: `计划备注（${plan.date}）`,
        iconName: 'message-square',
        okText: '保存备注',
        bodyHtml: `<label class="f-row"><span>备注内容（如体能状态、调整原因、休息说明）</span><textarea id="fmPlanNote" class="text-input" maxlength="200" placeholder="例如：腿略酸，降强度 5% 或改天补练">${esc(plan.note || '')}</textarea></label>`,
        onSubmit: (dlg) => ({ note: dlg.querySelector('#fmPlanNote')?.value.trim() || '' }),
      });
      if (!res) return;
      await store.putPlan({ ...plan, note: res.note });
      ctx.toast('已更新计划备注');
      await render();
      return;
    }
    if (btn.dataset.pa === 'link' && item) {
      const [plans, rides] = await Promise.all([store.listPlans(), store.listHistory()]);
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (!plan) return;
      const recentRides = rides.slice().sort((a, b) => b.startWall.localeCompare(a.startWall)).slice(0, 30);
      if (!recentRides.length) { ctx.toast('暂无可关联的历史骑行记录', 'warn'); return; }
      const options = recentRides.map((r) => {
        const dt = rideDate(r);
        const title = r.title || r.routeName;
        return `<option value="${esc(r.id)}">${esc(dt)} · ${esc(title)}（${fmtTime(r.elapsed)} · ${Math.round(r.avgPower || 0)} W${r.workout ? ` · ${esc(r.workout.name)}` : ''}）</option>`;
      }).join('');
      const res = await ctx.formDialog({
        title: `关联已完成骑行（${plan.date}）`,
        iconName: 'link',
        okText: '确认关联',
        bodyHtml: `<label class="f-row"><span>选择一条历史骑行作为本计划的完成/补练记录</span><select id="fmLinkRide" class="select-input">${options}</select></label>`,
        onSubmit: (dlg) => ({ rideId: dlg.querySelector('#fmLinkRide')?.value || '' }),
      });
      if (!res?.rideId) return;
      await store.putPlan({ ...plan, skipped: false, linkedRideId: res.rideId });
      ctx.toast('已关联骑行记录');
      await render();
      ctx.onPlansChanged();
      return;
    }
    if (btn.dataset.pa === 'unlink' && item) {
      const plans = await store.listPlans();
      const plan = plans.find((p) => p.id === item.dataset.plan);
      if (plan) {
        const next = { ...plan };
        delete next.linkedRideId;
        await store.putPlan(next);
        ctx.toast('已解除关联');
        await render();
        ctx.onPlansChanged();
      }
      return;
    }
    if (btn.dataset.pa === 'ride' && item) { await useWorkout(item.dataset.wid); return; }
    const rideId = (btn.dataset.pa === 'view' ? item : btn).dataset?.ride;
    if (rideId) {
      const rec = (await store.listHistory()).find((r) => r.id === decodeURIComponent(rideId));
      if (rec) { close(); ctx.showRecord(rec); }
      return;
    }
    // 课表库
    const row = btn.closest('[data-id]');
    const l = btn.dataset.l;
    if (l === 'new') { editing = { id: null, name: '', note: '', text: NEW_TEMPLATE }; render(); return; }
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
      editing = w.builtin ? { id: null, name: `${w.name}（副本）`, note: w.note, text: w.text } : { id: w.id, name: w.name, note: w.note, text: w.text };
      render();
      return;
    }
    if (l === 'copy' && row) {
      const w = findWorkout(row.dataset.id, state.library);
      await ctx.copyText(`${w.name}\n\n${w.text || workoutToText(w.steps)}`, `${w.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.txt`, '课表文本已复制');
      return;
    }
    if ((l === 'exp-zwo' || l === 'exp-erg' || l === 'exp-mrc') && row) {
      const w = findWorkout(row.dataset.id, state.library);
      if (w) downloadWorkoutFormat(w, l.slice(4));
      return;
    }
    if (l === 'ed-exp-zwo' || l === 'ed-exp-erg' || l === 'ed-exp-mrc') {
      const { steps, errors } = parseWorkoutText($('edText')?.value || '');
      if (errors.length || !steps.length) { ctx.toast('请先修正课表语法错误再导出', 'warn'); return; }
      const name = ($('edName')?.value || '').trim() || 'VeloRealm课表';
      const note = ($('edNote')?.value || '').trim();
      downloadWorkoutFormat({ name, note, steps }, l.slice(7));
      return;
    }
    if (l === 'del' && row) {
      const w = findWorkout(row.dataset.id, state.library);
      const ok = await ctx.confirmDialog({
        title: `删除课表“${w.name}”？`,
        body: '删除后无法恢复；已安排的计划会显示为“课表已删除”，已有骑行记录不受影响。',
        okText: '删除课表',
        danger: true,
      });
      if (!ok) return;
      await store.deleteWorkout(w.id);
      ctx.log('info', `已删除课表 ${w.name}`);
      if (settings.workout === w.id && !state.ride?.started) ctx.selectWorkout('');
      await ctx.loadLibrary();
      render();
      return;
    }
    if (l === 'cancel') { editing = null; render(); return; }
    if (l === 'save') { await saveEditor(); return; }
    // 运动员
    if (btn.dataset.a === 'ai') { ctx.copyAi(null); return; }
    if (btn.dataset.a === 'backup-export') { await ctx.exportDataBackup(); return; }
    if (btn.dataset.a === 'backup-import') { ctx.importDataBackup(); return; }
    if (btn.dataset.a === 'hist-add') {
      const date = $('fhDate').value, v = Number($('fhFtp').value);
      if (!date || !(v >= 50 && v <= 600)) { ctx.toast('请填写日期和 50–600 W 的 FTP', 'warn'); return; }
      setHistory(setFtpOn(settings.ftpHistory, date, v));
      return;
    }
    if (btn.dataset.hdel) { setHistory(settings.ftpHistory.filter((h) => h.date !== btn.dataset.hdel)); return; }
  });

  async function useWorkout(id) {
    if (state.ride?.started && !state.ride.finished) {
      const ok = await ctx.confirmDialog({
        title: '切换训练课表？',
        body: '当前正在骑行，切换后新课表将从现在重新开始计时。',
        okText: '切换课表',
      });
      if (!ok) return;
    }
    ctx.selectWorkout(id);
    close();
    ctx.toast(`已选用：${findWorkout(id, state.library)?.name}`);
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
      ctx.toast(`已导出 ${fileName}`);
      ctx.log('info', `已导出课表 ${fileName}`);
    } catch (err) {
      ctx.toast(`导出失败：${err.message}`, 'err', 5000);
    }
  }

  // ---------- 课表库 ----------
  function renderLibrary() {
    const row = (w) => {
      const est = estimate(w);
      return `<div class="lib-item" data-id="${esc(w.id)}">
        <div class="lib-main">
          <div class="lib-title">${esc(w.name)}${w.builtin ? '<span class="tag">内置</span>' : w.source && w.source !== 'text' ? `<span class="tag">${esc(w.source.toUpperCase())}</span>` : ''}${settings.workout === w.id ? '<span class="tag on">已选用</span>' : ''}</div>
          <div class="lib-meta">${fmtTime(est.total)} · IF ${est.if == null ? '--' : est.if.toFixed(2)} · TSS ${r0(est.tss)}${est.freeSec ? ` · 含自由骑 ${fmtTime(est.freeSec)}` : ''}${w.note ? ` · ${esc(w.note)}` : ''}</div>
        </div>
        <div class="wk-strip">${ctx.stripHtml(w.steps, settings.ftp)}</div>
        <div class="lib-acts">
          <button class="btn sm primary" data-l="ride">骑这个</button>
          <button class="btn sm" data-l="plan" title="安排到某一天"><span data-icon="calendar" data-size="14"></span>安排</button><input type="date" class="l-date text-input" tabindex="-1" aria-hidden="true" aria-label="选择安排日期">
          <span class="lib-exp">
            <button class="mini" data-l="exp-zwo" title="导出 Zwift .zwo">ZWO</button>
            <button class="mini" data-l="exp-erg" title="按当前 FTP 导出 .erg">ERG</button>
            <button class="mini" data-l="exp-mrc" title="按 %FTP 导出 .mrc">MRC</button>
          </span>
          <button class="icon-btn" data-l="edit" title="${w.builtin ? '另存一份再编辑' : '编辑'}" aria-label="${w.builtin ? '另存一份再编辑' : '编辑'}"><span data-icon="pencil" data-size="14"></span></button>
          <button class="icon-btn" data-l="copy" title="复制课表文本（可发给 AI 或别处）" aria-label="复制课表文本"><span data-icon="copy" data-size="14"></span></button>
          ${w.builtin ? '' : '<button class="icon-btn danger" data-l="del" title="删除" aria-label="删除课表"><span data-icon="trash" data-size="14"></span></button>'}
        </div>
      </div>`;
    };
    body.innerHTML = `<div class="lib-head">
        <button class="btn sm primary" data-l="new"><span data-icon="plus" data-size="14"></span>新建课表</button>
        <button class="btn sm" data-l="import"><span data-icon="upload" data-size="14"></span>导入文件</button>
        <span class="hint">支持 Zwift .zwo、.erg、.mrc 和文本语法；按 FTP ${settings.ftp} W 预估</span>
      </div>
      <div class="lib-list">${state.library.map(row).join('')}</div>`;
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
      ctx.log('info', `已导入课表 ${w.name}：${w.steps.length} 步，${fmtTime(w.steps.reduce((a, s) => a + s.dur, 0))}`);
      ctx.toast(`已导入 ${w.name}`);
      tab = 'library'; editing = null; render();
    } catch (err) {
      ctx.log('err', `导入课表失败：${err.message}`);
      ctx.toast(`导入失败：${err.message}`, 'err', 6000);
    }
  };

  function renderEditor() {
    body.innerHTML = `<div class="editor">
        <div class="ed-fields">
          <label class="row"><span>名称</span><input id="edName" class="text-input" maxlength="40" value="${esc(editing.name)}"></label>
          <label class="row"><span>说明</span><input id="edNote" class="text-input" maxlength="80" value="${esc(editing.note)}" placeholder="可选"></label>
        </div>
        <div class="ed-main">
          <textarea id="edText" class="text-input" spellcheck="false">${esc(editing.text)}</textarea>
          <div class="ed-side">
            <div class="ed-preview" id="edPreview"></div>
            <details class="ed-help"><summary>语法说明</summary>${SYNTAX_HELP}</details>
          </div>
        </div>
        <div class="actions">
          <div class="ed-export">
            <button class="btn sm" data-l="ed-exp-zwo" title="导出 .zwo"><span data-icon="download" data-size="13"></span>ZWO</button>
            <button class="btn sm" data-l="ed-exp-erg" title="导出 .erg">ERG</button>
            <button class="btn sm" data-l="ed-exp-mrc" title="导出 .mrc">MRC</button>
          </div>
          <button class="btn" data-l="cancel">取消</button>
          <button class="btn primary" data-l="save"><span data-icon="check"></span>保存</button>
        </div>
      </div>`;
    const preview = () => {
      editing.name = $('edName').value; editing.note = $('edNote').value; editing.text = $('edText').value;
      const { steps, errors } = parseWorkoutText(editing.text);
      const est = steps.length ? estimateWorkout({ steps }, settings.ftp) : null;
      $('edPreview').innerHTML = (steps.length ? `<div class="wk-strip tall">${ctx.stripHtml(steps, settings.ftp)}</div>
          <div class="lib-meta">${steps.length} 步 · ${fmtTime(est.total)} · IF ${est.if == null ? '--' : est.if.toFixed(2)} · TSS ${r0(est.tss)}（FTP ${settings.ftp} W）</div>
          <ol class="ed-steps">${steps.map((s) => `<li><b>${fmtTime(s.dur)}</b> ${esc(s.label)} <em>${describe(s)}</em></li>`).join('')}</ol>` : '')
        + (errors.length ? `<div class="ed-errors">${errors.map((x) => `<div>${x.line ? `第 ${x.line} 行：` : ''}${esc(x.msg)}</div>`).join('')}</div>` : '');
    };
    ['edName', 'edNote', 'edText'].forEach((id) => $(id).addEventListener('input', preview));
    preview();
  }
  function describe(s) {
    if (s.kind === 'free') return '自由骑';
    const u = s.unit === 'w' ? ' W' : '% FTP';
    const v = s.kind === 'ramp' ? `${s.a}→${s.b}${u}` : s.kind === 'range' ? `${s.a}–${s.b}${u}` : `${s.a}${u}`;
    return `${v}${s.cad ? ` · ${s.cad[0] === s.cad[1] ? s.cad[0] : s.cad.join('–')} rpm` : ''}`;
  }
  async function saveEditor() {
    try {
      const w = makeWorkout({ id: editing.id, name: $('edName').value, note: $('edNote').value, text: $('edText').value,
        source: editing.id ? findWorkout(editing.id, state.library)?.source || 'text' : 'text' });
      await store.putWorkout(w);
      ctx.log('info', `已保存课表 ${w.name}（${w.steps.length} 步）`);
      ctx.toast(`已保存 ${w.name}`);
      editing = null;
      await ctx.loadLibrary();
      render();
    } catch (err) { ctx.toast(err.message, 'err', 5000); }
  }

  // ---------- 运动员 ----------
  const FIELDS = [
    ['ftp', 'FTP', 'W', 50, 600, '改动会按日期记入 FTP 历史'],
    ['riderKg', '体重', 'kg', 30, 150, ''],
    ['lthr', '乳酸阈心率 LTHR', 'bpm', 100, 220, '填写后心率区间按 %LTHR 划分'],
    ['maxHr', '最大心率', 'bpm', 120, 230, '没有 LTHR 时按 %最大心率划分'],
    ['restHr', '静息心率', 'bpm', 30, 100, ''],
    ['wPrimeKj', 'W′（无氧储备）', 'kJ', 5, 40, '用于 W′bal 曲线；常见 15–25 kJ'],
  ];
  async function renderAthlete() {
    const rides = await store.listHistory().catch(() => []);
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
    body.innerHTML = `<div class="ath">
      <div class="ath-block wide" style="border-top:0;padding-top:0">
        <div class="eyebrow">跨骑行汇总（共 ${agg.total.count} 次 · 本月 ${agg.month.ym}）</div>
        <div class="ath-summary-grid">
          <div><span class="eyebrow">累计里程</span><b>${(agg.total.distM / 1000).toFixed(1)}<em>km</em></b><small>本月 ${(agg.month.distM / 1000).toFixed(1)} km · ${agg.month.count} 次</small></div>
          <div><span class="eyebrow">累计爬升</span><b>${Math.round(agg.total.gainM)}<em>m</em></b><small>本月 ${Math.round(agg.month.gainM)} m</small></div>
          <div><span class="eyebrow">累计时长</span><b>${fmtTime(agg.total.elapsedSec)}</b><small>本月 ${fmtTime(agg.month.elapsedSec)}</small></div>
          <div><span class="eyebrow">累计做功</span><b>${Math.round(agg.total.workKj)}<em>kJ</em></b><small>本月 ${Math.round(agg.month.workKj)} kJ</small></div>
        </div>
        ${agg.allTimeCurve.length >= 2 ? '<canvas class="curve-chart" id="athCurveChart"></canvas>' : '<p class="hint">完成至少一次骑行后将在此展示历史最佳功率曲线。</p>'}
      </div>
      <div class="ath-grid">${FIELDS.map(([k, label, unit, lo, hi, hint]) => `<label class="row" title="${esc(hint)}"><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span>
        <span class="num-input"><input data-ath="${esc(k)}" type="number" min="${lo}" max="${hi}" step="${k === 'wPrimeKj' ? 0.5 : 1}" value="${esc(settings[k] ?? '')}" placeholder="未填"><em>${esc(unit)}</em></span></label>`).join('')}</div>
      <div class="ath-side">
        <div class="ath-block"><div class="eyebrow">功率区间（FTP ${esc(ftp)} W）</div><div class="zone-legend col">${pz}</div></div>
        <div class="ath-block"><div class="eyebrow">心率区间${basis ? `（${esc(basis.label)} ${esc(basis.ref)}）` : ''}</div>${hz ? `<div class="zone-legend col">${hz}</div>` : '<p class="hint">填写 LTHR 或最大心率后显示</p>'}</div>
      </div>
      <div class="ath-block wide"><div class="eyebrow">FTP 历史</div>
        <table class="hist"><tbody>${hist.length ? hist.map((h) => `<tr><td>${esc(h.date)}</td><td><b>${esc(h.ftp)}</b> W</td><td><button class="icon-btn danger" data-hdel="${esc(h.date)}" title="删除这条" aria-label="删除 ${esc(h.date)} 的 FTP 记录"><span data-icon="trash" data-size="14"></span></button></td></tr>`).join('') : `<tr><td colspan="3" class="hint">还没有历史；当前 FTP ${esc(ftp)} W。改 FTP 时会自动记录</td></tr>`}</tbody></table>
        <div class="hist-add"><input type="date" id="fhDate" class="text-input" value="${isoDate()}"><span class="num-input"><input id="fhFtp" type="number" min="50" max="600" placeholder="FTP"><em>W</em></span><button class="btn sm" data-a="hist-add"><span data-icon="plus" data-size="14"></span>补记</button></div>
        <p class="hint">每次骑行保存当时的 FTP；计划按当天生效的 FTP 估算 TSS。补记过去的测试结果后，当前 FTP 取今天生效的那条。</p>
      </div>
      <div class="ath-block wide"><div class="eyebrow">AI 分析</div>
        <p class="hint">把运动员档案、最近 10 次骑行和未来 7 天计划整理成 Markdown，粘贴给你自己的 AI 助手。单次骑行的详细分析在完成页或骑行记录里“复制给 AI”。</p>
        <div class="ath-actions"><button class="btn sm" data-a="ai"><span data-icon="copy" data-size="14"></span>复制近期训练摘要</button></div>
      </div>
      <div class="ath-block wide"><div class="eyebrow">本机数据备份与迁移</div>
        <p class="hint">导出本机保存的全部设置、FTP 历史、课表库、训练计划、骑行记录和导入路线（JSON），用于备份或在网页版与桌面版之间迁移。</p>
        <div class="ath-actions">
          <button class="btn sm" data-a="backup-export"><span data-icon="download" data-size="14"></span>导出全部备份</button>
          <button class="btn sm" data-a="backup-import"><span data-icon="upload" data-size="14"></span>导入备份恢复</button>
        </div>
      </div>
    </div>`;
    if (agg.allTimeCurve.length >= 2) {
      const cv = $('athCurveChart');
      if (cv) drawPowerCurve(cv, agg.allTimeCurve, ftp, { mainLabel: '全历史最佳' });
    }
  }
  function onAthleteChange(input) {
    const k = input.dataset.ath;
    const [, , , lo, hi] = FIELDS.find((f) => f[0] === k);
    const raw = input.value.trim();
    if (raw === '' && k !== 'ftp' && k !== 'riderKg') { settings[k] = null; ctx.saveSettings(); render(); return; }
    const v = Math.max(lo, Math.min(hi, Number(raw) || lo));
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
      ctx.log('info', `当前 FTP 按历史更新为 ${cur} W`);
    }
    render();
  }

  return { open, close, refresh, estimate, rideDate };
}
