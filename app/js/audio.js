// 训练提示音（纯 Web Audio API 合成，零外部音频资源）：换段前 3-2-1 倒计时与换步/完赛确认音。
let ctx = null;

function ensureCtx() {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) {
    try { ctx = new AC(); } catch { return null; }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

export function unlockAudio() { ensureCtx(); }

function tone(freq, startOffset, dur, gainPeak = 0.08, type = 'sine') {
  const c = ensureCtx();
  if (!c) return;
  try {
    const t0 = c.currentTime + startOffset;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  } catch { /* 静默忽略音频不可用 */ }
}

/** 换段前 3 / 2 / 1 秒倒计时轻提示 */
export function beepCountdown() { tone(660, 0, 0.08, 0.065); }

/** 进入新步骤 */
export function beepStepChange(intensity) {
  if (intensity === 'rest' || intensity === 'cooldown') {
    tone(740, 0, 0.1, 0.07);
    tone(554, 0.11, 0.14, 0.07);
  } else {
    tone(784, 0, 0.09, 0.075);
    tone(1046, 0.1, 0.15, 0.085);
  }
}

/** 训练或路线完成 */
export function beepFinish() {
  tone(523, 0, 0.11, 0.07);
  tone(659, 0.12, 0.11, 0.07);
  tone(784, 0.24, 0.22, 0.08);
}
