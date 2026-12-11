// 训练提示音（纯 Web Audio API 合成，零外部音频资源）与可选中文语音播报（Web Speech API）。
// 支持 0%–100% 音量调节与可开关语音播报（下一步目标瓦数/时长、进入爬坡/剩余距离提示）。
let ctx = null;
let volume = 0.7; // 0..1，默认 70%（可听度清晰且不刺耳）
let voiceEnabled = false;
let lastSpokenAt = 0;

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

/** 设置提示音与语音音量（0..1，或传入 0..100 自动归一） */
export function setVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return volume;
  volume = Math.max(0, Math.min(1, n > 1 ? n / 100 : n));
  return volume;
}
export const getVolume = () => volume;

/** 开关中文语音播报 */
export function setVoiceEnabled(on) {
  voiceEnabled = !!on;
  if (!voiceEnabled) cancelSpeech();
  return voiceEnabled;
}
export const isVoiceEnabled = () => voiceEnabled;

export function cancelSpeech() {
  try {
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
  } catch { /* 静默忽略 */ }
}

/** 中文语音播报（受语音开关与音量控制；不可用环境自动静默） */
export function speak(text, { force = false, minGapMs = 1500 } = {}) {
  if (!voiceEnabled || !(volume > 0) || !text) return false;
  if (typeof window === 'undefined' || !window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== 'function') return false;
  if (!force && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) return false;
  const now = Date.now();
  if (!force && now - lastSpokenAt < minGapMs) return false;
  try {
    if (force) window.speechSynthesis.cancel();
    const u = new window.SpeechSynthesisUtterance(String(text));
    u.lang = 'zh-CN';
    u.rate = 1.05;
    u.volume = Math.max(0.05, Math.min(1, volume));
    window.speechSynthesis.speak(u);
    lastSpokenAt = now;
    return true;
  } catch {
    return false;
  }
}

function fmtSpokenDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m > 0 && r > 0) return `${m} 分 ${r} 秒`;
  if (m > 0) return `${m} 分钟`;
  return `${r} 秒`;
}

/** 构造课表换步语音播报文本 */
export function formatStepSpeech(step, watts, nextStep = null, nextWatts = null) {
  if (!step) return '';
  const target = watts == null ? '自由骑' : `目标 ${Math.round(watts)} 瓦`;
  const dur = fmtSpokenDuration(step.dur);
  let msg = `进入${step.label || '下一段'}，${target}，持续 ${dur}`;
  if (nextStep) {
    const nt = nextWatts == null ? '自由骑' : Array.isArray(nextWatts)
      ? (nextWatts[0] === nextWatts[1] ? `${nextWatts[0]} 瓦` : `${nextWatts[0]} 到 ${nextWatts[1]} 瓦`)
      : `${Math.round(nextWatts)} 瓦`;
    msg += `。随后${nextStep.label || '下一段'} ${nt}`;
  }
  return msg;
}

/** 构造爬坡提示语音文本 */
export function formatClimbSpeech(gradePct, remainKm = null) {
  const g = Math.round((Number(gradePct) || 0) * 10) / 10;
  let msg = `进入爬坡，当前坡度百分之 ${g.toFixed(1)}`;
  if (Number.isFinite(remainKm) && remainKm > 0) {
    msg += remainKm >= 1 ? `，距离终点 ${remainKm.toFixed(1)} 公里` : `，距离终点 ${Math.round(remainKm * 1000)} 米`;
  }
  return msg;
}

/** 构造剩余距离里程碑语音文本 */
export function formatRemainSpeech(remainM) {
  const m = Math.max(0, Math.round(Number(remainM) || 0));
  if (m >= 1000) {
    const km = m / 1000;
    return `距离终点还剩 ${Number.isInteger(km) ? km : km.toFixed(1)} 公里`;
  }
  return `距离终点还剩 ${m} 米`;
}

function tone(freq, startOffset, dur, gainPeak = 0.16, type = 'sine') {
  if (!(volume > 0)) return;
  const c = ensureCtx();
  if (!c) return;
  const peak = Math.min(0.4, Math.max(0.001, gainPeak * volume * 1.8));
  try {
    const t0 = c.currentTime + startOffset;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  } catch { /* 静默忽略音频不可用 */ }
}

/** 换段前 3 / 2 / 1 秒倒计时轻提示 */
export function beepCountdown() { tone(660, 0, 0.085, 0.14); }

/** 进入新步骤 */
export function beepStepChange(intensity) {
  if (intensity === 'rest' || intensity === 'cooldown') {
    tone(740, 0, 0.1, 0.15);
    tone(554, 0.11, 0.14, 0.15);
  } else {
    tone(784, 0, 0.09, 0.16);
    tone(1046, 0.1, 0.16, 0.18);
  }
}

/** 训练或路线完成 */
export function beepFinish() {
  tone(523, 0, 0.11, 0.16);
  tone(659, 0.12, 0.11, 0.16);
  tone(784, 0.24, 0.24, 0.18);
}
