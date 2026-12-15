// FTMS Spindown 校准弹窗（0x13 / 0x2ADA）：发起校准、按骑行台回报的状态更新提示。
// 自 main.js 拆出，逻辑未改；依赖由 main.js 注入（与 training-ui.js 同一做法）。
import { beepFinish, beepStepChange, speak } from './audio.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { fmtSpeed, speedUnit } from './units.js';

export function initSpindown(ctx) {
  const { $, closeMenus, escapeHtml, hydrateIcons, isSpindownActive, settings, state, toast } = ctx;

  function onTrainerMachineStatus(st) {
    if (!st || st.kind !== 'spindown') return;
    if (!state.spindown) state.spindown = {};
    state.spindown.status = st.spinDownState;
    state.spindown.text = st.text;
    if (st.spinDownState === 'stop-pedaling') {
      toast(st.text, 'warn', 5000);
      if (settings.audio) beepStepChange('rest');
      if (settings.voice) speak(t`已达到目标速度，请立即停止踩踏，让飞轮自由滑行`, { force: true });
    } else if (st.spinDownState === 'success') {
      toast(st.text, 'ok', 5000);
      if (settings.audio) beepFinish();
      if (settings.voice) speak(t`校准成功`, { force: true });
    } else if (st.spinDownState === 'error') {
      toast(st.text, 'err', 5000);
    }
    if ($('spindownModal')?.open) renderSpindownDialog();
  }

  function renderSpindownDialog() {
    const dlg = $('spindownModal');
    if (!dlg) return;
    const trn = state.trainer;
    const connected = trn?.state === 'connected';
    const sd = state.spindown || { status: 'idle', text: t`准备就绪：请先热身骑行 5–10 分钟再开始校准。`, targetLow: null, targetHigh: null };
    const cls = sd.status === 'success' ? 'ok' : sd.status === 'error' ? 'err' : sd.status === 'stop-pedaling' ? 'warn' : '';
    const targetTxt = sd.targetLow != null && sd.targetHigh != null
      ? t`目标速度区间：<b>${fmtSpeed(sd.targetLow, 0)}–${fmtSpeed(sd.targetHigh, 0)} ${speedUnit()}</b>`
      : t`加速至骑行台提示的目标速度（通常约 ${fmtSpeed(35, 0)}–${fmtSpeed(38, 0)} ${speedUnit()}）`;
    const speed = sd.lastSpeedKmh ?? ((state.ride?.speed || 0) * 3.6);
    const running = sd.status === 'requested' || sd.status === 'stop-pedaling';
    dlg.innerHTML = `
      <div class="dialog-ic"><span data-icon="wrench" data-size="20"></span></div>
      <h2 id="spindownTitle">${t`FTMS Spindown 校准`}</h2>
      <p>${connected ? t`当前设备：<b>${escapeHtml(trn.name)}</b>` : t`请先连接蓝牙 FTMS 骑行台再执行 Spindown 校准。`}</p>
      <div class="sd-status ${cls}">
        <div>${escapeHtml(sd.text)}</div>
        <div class="hint" style="margin:0">${targetTxt}</div>
        <div class="sd-live"><span class="eyebrow">${t`实时速度`}</span><span><b id="sdLiveSpeed">${fmtSpeed(speed || 0, 1)}</b><em>${speedUnit()}</em></span></div>
      </div>
      <div class="actions">
        <button type="button" class="btn" data-sd="close">${running ? t`取消并关闭` : t`关闭`}</button>
        ${connected ? `<button type="button" class="btn primary" data-sd="start" ${running ? 'disabled' : ''}>${running ? t`校准进行中…` : t`开始校准`}</button>` : ''}
      </div>`;
    hydrateIcons(dlg);
  }

  $('spindownModal')?.addEventListener('close', () => {
    if (isSpindownActive()) {
      state.trainer?.ignoreSpinDown?.().catch(() => {});
    }
    state.spindown = null;
  });

  function openSpindownDialog() {
    closeMenus();
    if (state.ride?.started && !state.ride.finished && !state.paused) {
      toast(t`请先暂停或结束当前骑行，再执行 Spindown 校准`, 'warn', 4500);
      return;
    }
    const dlg = $('spindownModal');
    if (!dlg) return;
    state.spindown = { status: 'idle', text: t`点击“开始校准”发送 FTMS 0x13 指令，随后按提示加速并停止踩踏等待飞轮停转。`, targetLow: null, targetHigh: null, lastSpeedKmh: null };
    renderSpindownDialog();
    dlg.onclick = async (e) => {
      const act = e.target.closest('[data-sd]')?.dataset.sd;
      if (!act) return;
      if (act === 'close') {
        dlg.close();
        return;
      }
      if (act === 'start') {
        const trn = state.trainer;
        if (!trn || trn.state !== 'connected' || typeof trn.startSpinDown !== 'function') {
          toast(t`请先连接 FTMS 骑行台`, 'warn');
          return;
        }
        state.spindown = { ...state.spindown, status: 'requested', text: t`正在发送 Spindown 校准请求（0x13）…` };
        renderSpindownDialog();
        const res = await trn.startSpinDown();
        if (!state.spindown || !dlg.open) return;
        if (!res) {
          state.spindown.status = 'error';
          state.spindown.text = t`骑行台未响应 Spindown 校准指令（超时）`;
        } else if (!res.ok) {
          state.spindown.status = 'error';
          state.spindown.text = t`骑行台拒绝校准：${res.text}`;
        } else {
          state.spindown.status = 'requested';
          state.spindown.targetLow = res.targetSpeedLowKmh ?? null;
          state.spindown.targetHigh = res.targetSpeedHighKmh ?? null;
          state.spindown.text = t`已进入校准模式，请均匀加速至目标速度并等待停踩提示`;
        }
        renderSpindownDialog();
      }
    };
    if (!dlg.open) dlg.showModal();
  }
  $('btnSpindown').onclick = () => openSpindownDialog();

  return { onTrainerMachineStatus };
}
