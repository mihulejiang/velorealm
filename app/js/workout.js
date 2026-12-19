// 结构化训练：课表模型、文本语法、ZWO / ERG / MRC 导入、时间轴与目标功率。纯函数，不依赖 DOM。
//
// 步骤：{ dur: 秒, label, intensity: warmup|active|rest|cooldown, kind: fixed|range|ramp|free, unit: pct|w, a, b, cad: [lo, hi]|null }
//   fixed  固定目标 a；range 目标范围 a–b，ERG 取中值；ramp 从 a 线性变到 b；free 自由骑（不锁功率，按路线坡度）。
//   unit=pct 时 a/b 是 %FTP，unit=w 时是瓦数。
//
// 文本语法（取 intervals.icu 课表语法的常用子集）：
//   - 每个步骤一行，以 “-” 开头：时长（1h、10m、30s、1m30）+ 目标（90%、80-90%、250w、200-250w、Z2、ramp 50-75%、freeride）
//     + 可选踏频（90rpm、85-95rpm）+ 可选 intensity=warmup|active|rest|cooldown，其余文字作为步骤名。
//   - 不以 “-” 开头的行是小标题；小标题里带 “3x” 时，其后的步骤（到空行或下一个小标题为止）重复 3 次。
import { normalizedPower } from './stats.js';
import { t, isEn } from './i18n.js';

/** 区间目标（Coggan 7 区，%FTP 范围；ERG 取中值） */
export const ZONE_PCT = [null, [45, 55], [56, 75], [76, 90], [91, 105], [106, 120], [121, 150], [151, 180]];

const INTENSITY_WORDS = [
  ['warmup', /warm|热身/i],
  ['cooldown', /cool|放松|冷身/i],
  ['rest', /rest|recover|恢复|休息/i],
];
const ACTIVE_LABEL = isEn() ? 'Work' : '训练'; // i18n-ignore：步骤名“训练”(Work) 与界面入口“训练”(Training) 同字不同义，按原文查词典无法区分
const INTENSITY_LABEL = { warmup: t`热身`, active: ACTIVE_LABEL, rest: t`恢复`, cooldown: t`放松` };
const INTENSITY_TAGS = { warmup: 'warmup', cooldown: 'cooldown', rest: 'rest', recovery: 'rest', active: 'active', interval: 'active' };

const intensityFromText = (text) => INTENSITY_WORDS.find(([, re]) => re.test(text || ''))?.[0] ?? null;

// ---------- 时长 ----------
const DUR_RE = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+)(s)?)?$/i;
/** “10m” “1h30m” “1m30” “90s” → 秒；不是时长时返回 null */
export function parseDuration(token) {
  const m = DUR_RE.exec(token);
  if (!m || (!m[1] && !m[2] && !m[4])) return null; // 必须带 h / m / s 之一，避免把纯数字当时长
  if (m[3] && !m[4] && !m[2]) return null; // “1h30” 有歧义，不接受
  return Math.round((Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0));
}
export function formatDuration(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h ? `${h}h` : ''}${m ? `${m}m` : ''}${s ? `${s}s` : ''}` || '0s';
}

// ---------- 文本语法 ----------
/** 解析一行步骤（不含开头的 “-”）。仅采纳首个时长与首个目标功率/踏频/强度 token，防止步骤名称中的数字/百分号篡改目标。 */
function parseStepLine(body, header) {
  const tokens = body.trim().split(/\s+/).filter(Boolean);
  let dur = null, kind = null, unit = null, a = null, b = null, cad = null, ramp = false, intensity = null;
  const words = [];
  for (const tok of tokens) {
    let m;
    const d = dur == null ? parseDuration(tok) : null;
    if (d != null) { dur = d; continue; }
    if (!kind && !ramp && /^ramp$/i.test(tok)) { ramp = true; continue; }
    if (!kind && /^(freeride|free|自由骑)$/i.test(tok)) { kind = 'free'; continue; }
    if (!kind && (m = /^(\d+(?:\.\d+)?)%?-(\d+(?:\.\d+)?)%$/.exec(tok))) { unit = 'pct'; a = +m[1]; b = +m[2]; kind = 'range'; continue; }
    if (!kind && (m = /^(\d+(?:\.\d+)?)%$/.exec(tok))) { unit = 'pct'; a = b = +m[1]; kind = 'fixed'; continue; }
    if (!kind && (m = /^(\d+)w?-(\d+)w$/i.exec(tok))) { unit = 'w'; a = +m[1]; b = +m[2]; kind = 'range'; continue; }
    if (!kind && (m = /^(\d+)w$/i.exec(tok))) { unit = 'w'; a = b = +m[1]; kind = 'fixed'; continue; }
    if (!kind && (m = /^z([1-7])$/i.exec(tok))) { unit = 'pct'; [a, b] = ZONE_PCT[+m[1]]; kind = 'range'; continue; }
    if (!cad && (m = /^(\d+)(?:-(\d+))?rpm$/i.exec(tok))) { cad = [+m[1], +(m[2] ?? m[1])]; continue; }
    if (!intensity && (m = /^intensity=(\w+)$/i.exec(tok))) {
      intensity = INTENSITY_TAGS[m[1].toLowerCase()] ?? null;
      if (!intensity) return { error: t`不认识的 intensity：${m[1]}` };
      continue;
    }
    words.push(tok);
  }
  if (dur == null || dur <= 0) return { error: t`缺少时长（如 10m、30s、1m30）` };
  if (kind !== 'free') {
    if (a == null) return { error: t`缺少目标（如 90%、250w、Z2、ramp 50-75%，或 freeride）` };
    if (ramp) kind = 'ramp';
    else if (kind === 'range' && a > b) [a, b] = [b, a];
    if (Math.max(a, b) > (unit === 'pct' ? 400 : 2500)) return { error: t`目标功率过高` };
  }
  const label = words.join(' ');
  intensity ||= intensityFromText(label) || intensityFromText(header) || null;
  const free = kind === 'free';
  return { step: { dur, label, header, intensity, kind, unit: free ? null : unit, a: free ? null : a, b: free ? null : b, cad } };
}

/**
 * 解析文本课表。
 * @returns {{ steps: object[], errors: {line: number, msg: string}[] }}
 */
export function parseWorkoutText(text) {
  const steps = [], errors = [];
  let block = null; // { reps, steps }
  let header = '';
  const flush = () => {
    if (!block) return;
    for (let k = 0; k < block.reps; k++) {
      steps.push(...block.steps.map((s) => ({ ...s, cues: s.cues ? s.cues.map((c) => ({ ...c })) : undefined, inRepeat: true })));
    }
    block = null;
  };
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) { flush(); header = ''; return; }
    if (line.startsWith('>')) {
      const targetList = block ? block.steps : steps;
      const last = targetList.at(-1);
      if (!last) return;
      const body = line.slice(1).trim();
      if (!body) return;
      const parts = body.split(/\s+/);
      const maybeOff = parseDuration(parts[0]);
      const offset = maybeOff != null ? maybeOff : 0;
      const cueText = (maybeOff != null ? parts.slice(1).join(' ') : body).trim();
      if (cueText) (last.cues ||= []).push({ offset, text: cueText, duration: 8 });
      return;
    }
    if (line.startsWith('-')) {
      const r = parseStepLine(line.slice(1), header);
      if (r.error) { errors.push({ line: i + 1, msg: r.error }); return; }
      (block ? block.steps : steps).push(r.step);
      return;
    }
    // 小标题：作为其后步骤的默认名称；带 “Nx” 时开始重复组
    flush();
    const m = /(?:^|\s)(\d+)\s*[x×](?=\s|$)/i.exec(line);
    header = (m ? line.replace(m[0], ' ') : line).trim();
    if (m) {
      const reps = +m[1];
      if (reps < 1 || reps > 50) { errors.push({ line: i + 1, msg: t`重复次数应在 1–50 之间` }); return; }
      block = { reps, steps: [] };
    }
  });
  flush();
  // 补齐强度与名称
  const out = steps.map((s, i) => {
    let intensity = s.intensity;
    if (!intensity) {
      const pk = s.kind === 'free' ? null : Math.max(s.a, s.b);
      const low = s.unit === 'pct' && pk != null && pk < 65;
      if (low && s.inRepeat) intensity = 'rest';
      else if (low && i === 0) intensity = 'warmup';
      else if (low && i === steps.length - 1) intensity = 'cooldown';
      else intensity = s.kind === 'ramp' && i === 0 ? 'warmup' : 'active';
    }
    const { inRepeat, header, ...rest } = s;
    // 没写名称的步骤：恢复步骤叫“恢复”，其余沿用小标题
    return { ...rest, intensity, label: s.label || (intensity !== 'rest' && header) || (s.kind === 'free' ? t`自由骑` : INTENSITY_LABEL[intensity]) };
  });
  if (!out.length && !errors.length) errors.push({ line: 0, msg: t`没有步骤：每个步骤一行，以 “-” 开头` });
  return { steps: out, errors };
}

function stepLine(s) {
  const parts = [formatDuration(s.dur)];
  const num = (v) => String(Math.round(v * 10) / 10);
  if (s.kind === 'free') parts.push('freeride');
  else {
    const sfx = s.unit === 'w' ? 'w' : '%';
    const zone = s.unit === 'pct' && s.kind === 'range' ? ZONE_PCT.findIndex((z) => z && z[0] === s.a && z[1] === s.b) : -1;
    if (zone > 0) parts.push(`Z${zone}`);
    else if (s.kind === 'ramp') parts.push('ramp', `${num(s.a)}-${num(s.b)}${sfx}`);
    else if (s.kind === 'range') parts.push(`${num(s.a)}-${num(s.b)}${sfx}`);
    else parts.push(`${num(s.a)}${sfx}`);
  }
  if (s.cad) parts.push(s.cad[0] === s.cad[1] ? `${s.cad[0]}rpm` : `${s.cad[0]}-${s.cad[1]}rpm`);
  const cleanLabel = String(s.label || '').replace(/[\r\n]+/g, ' ').trim();
  if (cleanLabel) parts.push(cleanLabel);
  if (s.intensity !== 'active' && intensityFromText(cleanLabel) !== s.intensity) parts.push(`intensity=${s.intensity}`);
  const head = `- ${parts.join(' ')}`;
  if (!s.cues?.length) return head;
  const cueLines = s.cues.map((c) => {
    const cleanCue = String(c.text || '').replace(/[\r\n]+/g, ' ').trim();
    const firstTok = cleanCue.split(/\s+/)[0] || '';
    const needZeroPrefix = !(c.offset > 0) && parseDuration(firstTok) != null;
    const prefix = c.offset > 0 ? `${formatDuration(c.offset)} ` : needZeroPrefix ? '0s ' : '';
    return `> ${prefix}${cleanCue}`;
  });
  return [head, ...cueLines].join('\n');
}

/** 步骤 → 文本（连续重复的 1–4 步一组合并为 “Nx”） */
export function workoutToText(steps) {
  const lines = steps.map(stepLine);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    let best = null;
    for (let L = 1; L <= 4 && i + 2 * L <= lines.length; L++) {
      let k = 1;
      while (i + (k + 1) * L <= lines.length && lines.slice(i + k * L, i + (k + 1) * L).every((x, j) => x === lines[i + j])) k++;
      if (k >= 2 && (!best || k * L > best.k * best.L)) best = { L, k };
    }
    if (best) {
      if (out.length && out.at(-1) !== '') out.push('');
      out.push(`${best.k}x`, ...lines.slice(i, i + best.L), '');
      i += best.k * best.L;
    } else { out.push(lines[i]); i++; }
  }
  while (out.at(-1) === '') out.pop();
  return out.join('\n');
}

// ---------- 文件导入与导出 ----------
const XML_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const xmlText = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => XML_ENTITIES[e]).trim();
const escapeXml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const attrs = (s) => Object.fromEntries([...s.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]));

function parseZwoTextEvents(inner) {
  if (!inner) return [];
  const cues = [];
  for (const m of inner.matchAll(/<textevent\b([^>]*?)\/?>/gi)) {
    const a = attrs(m[1]);
    const text = xmlText(a.message || '');
    if (!text) continue;
    const offset = Math.max(0, Math.round(Number(a.timeoffset) || 0));
    const duration = Math.max(3, Math.round(Number(a.duration) || 8));
    cues.push({ offset, text, duration });
  }
  return cues.sort((x, y) => x.offset - y.offset);
}

function zwoCadence(a, { resting = false } = {}) {
  const loRaw = resting ? a.cadencerestinglow : a.cadencelow;
  const hiRaw = resting ? a.cadencerestinghigh : a.cadencehigh;
  if (loRaw != null || hiRaw != null) {
    const lo = Math.round(Number(loRaw ?? hiRaw));
    const hi = Math.round(Number(hiRaw ?? loRaw));
    if (Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi > 0) return [Math.min(lo, hi), Math.max(lo, hi)];
  }
  const single = Number(resting ? a.cadenceresting : a.cadence);
  return Number.isFinite(single) && single > 0 ? [Math.round(single), Math.round(single)] : null;
}

/** Zwift .zwo（功率为 FTP 的小数；支持 CadenceLow/CadenceHigh 与 <textevent> 提示语） */
export function parseZwo(xml) {
  const name = xmlText(/<name>([\s\S]*?)<\/name>/i.exec(xml)?.[1] ?? '');
  const note = xmlText(/<description>([\s\S]*?)<\/description>/i.exec(xml)?.[1] ?? '');
  const body = /<workout>([\s\S]*?)<\/workout>/i.exec(xml)?.[1];
  if (body == null) throw new Error(t`不是有效的 ZWO 文件：找不到 <workout>`);
  const steps = [];
  const pct = (v) => Math.round(Number(v) * 1000) / 10;
  for (const m of body.matchAll(/<(SteadyState|SolidState|Warmup|Cooldown|Ramp|IntervalsT|FreeRide|MaxEffort)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi)) {
    const tag = m[1].toLowerCase(), a = attrs(m[2]), inner = m[3] || '';
    const invalid = () => {
      const line = xml.slice(0, xml.indexOf(body) + m.index).split('\n').length;
      throw new Error(t`第 ${line} 行：${m[1]} 的时长或功率无效`);
    };
    if (tag !== 'intervalst' && !(Number.isFinite(+a.duration) && +a.duration > 0)) invalid();
    const powers = tag === 'intervalst' ? [a.onpower, a.offpower]
      : tag === 'freeride' || tag === 'maxeffort' ? []
      : tag === 'steadystate' || tag === 'solidstate' ? [a.power] : [a.powerlow, a.powerhigh];
    if (powers.some((v) => !v?.trim() || !Number.isFinite(+v) || +v < 0 || +v > 4)) invalid();
    const cues = parseZwoTextEvents(inner);
    const dur = Math.round(Number(a.duration));
    if (tag === 'intervalst') {
      const reps = Math.max(1, Math.round(Number(a.repeat) || 1));
      const onDur = Math.round(+a.onduration), offDur = Math.round(+a.offduration);
      if (!Number.isFinite(reps) || !Number.isFinite(onDur + offDur) || onDur <= 0 || offDur < 0) invalid();
      const spans = [];
      let cursor = 0;
      for (let k = 0; k < reps; k++) {
        steps.push({ dur: onDur, label: ACTIVE_LABEL, intensity: 'active', kind: 'fixed', unit: 'pct', a: pct(a.onpower), b: pct(a.onpower), cad: zwoCadence(a) });
        spans.push({ idx: steps.length - 1, start: cursor, end: cursor + onDur });
        cursor += onDur;
        steps.push({ dur: offDur, label: t`恢复`, intensity: 'rest', kind: 'fixed', unit: 'pct', a: pct(a.offpower), b: pct(a.offpower), cad: zwoCadence(a, { resting: true }) });
        spans.push({ idx: steps.length - 1, start: cursor, end: cursor + offDur });
        cursor += offDur;
      }
      for (const c of cues) {
        const target = spans.find((sp) => c.offset >= sp.start && c.offset < sp.end) || spans[0];
        if (target && steps[target.idx]) {
          (steps[target.idx].cues ||= []).push({ offset: Math.max(0, c.offset - target.start), text: c.text, duration: c.duration });
        }
      }
    } else if (tag === 'freeride' || tag === 'maxeffort') {
      steps.push({ dur, label: tag === 'maxeffort' ? t`全力` : t`自由骑`, intensity: 'active', kind: 'free', unit: null, a: null, b: null, cad: zwoCadence(a), ...(cues.length ? { cues } : {}) });
    } else if (tag === 'steadystate' || tag === 'solidstate') {
      steps.push({ dur, label: '', intensity: 'active', kind: 'fixed', unit: 'pct', a: pct(a.power), b: pct(a.power), cad: zwoCadence(a), ...(cues.length ? { cues } : {}) });
    } else {
      // Warmup / Cooldown / Ramp：从 PowerLow 线性变到 PowerHigh
      const intensity = tag === 'warmup' ? 'warmup' : tag === 'cooldown' ? 'cooldown' : 'active';
      steps.push({ dur, label: '', intensity, kind: 'ramp', unit: 'pct', a: pct(a.powerlow), b: pct(a.powerhigh), cad: zwoCadence(a), ...(cues.length ? { cues } : {}) });
    }
  }
  return finishImported(steps, name, note);
}

/** .erg（瓦数）/ .mrc（%FTP）：[COURSE DATA] 为“分钟 数值”折线，同一时刻两点表示跳变 */
export function parseErgMrc(text, { ext = '' } = {}) {
  const head = /\[COURSE HEADER\]([\s\S]*?)\[END COURSE HEADER\]/i.exec(text)?.[1] ?? '';
  const data = /\[COURSE DATA\]([\s\S]*?)\[END COURSE DATA\]/i.exec(text)?.[1];
  if (data == null) throw new Error(t`不是有效的 ERG / MRC 文件：找不到 [COURSE DATA]`);
  const unit = /PERCENT/i.test(head) || /mrc$/i.test(ext) ? 'pct' : 'w';
  const field = (k) => new RegExp(`^\\s*${k}\\s*=\\s*(.+)$`, 'im').exec(head)?.[1]?.trim() ?? '';
  const firstLine = text.slice(0, text.search(/\[COURSE DATA\]/i)).split('\n').length;
  const pts = [];
  data.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || /^[#;]/.test(line)) return;
    const [time, power] = line.split(/\s+/).map(Number);
    if (!Number.isFinite(time) || !Number.isFinite(power) || time < (pts.at(-1)?.[0] ?? 0)
      || power < 0 || power > (unit === 'w' ? 2500 : 400)) {
      throw new Error(t`第 ${firstLine + i} 行：请检查分钟数和功率`);
    }
    pts.push([time, unit === 'w' ? Math.round(power) : power]);
  });
  const steps = [];
  for (let i = 1; i < pts.length; i++) {
    const [t0, v0] = pts[i - 1], [t1, v1] = pts[i];
    const dur = Math.round((t1 - t0) * 60);
    if (dur <= 0) continue;
    steps.push({ dur, label: '', intensity: 'active', kind: v0 === v1 ? 'fixed' : 'ramp', unit, a: v0, b: v1, cad: null });
  }
  return finishImported(steps, field('DESCRIPTION') || field('FILE NAME'), '');
}

function finishImported(rawSteps, name, note) {
  const steps = rawSteps.filter((s) => s.dur > 0);
  if (!steps.length) throw new Error(t`文件里没有可用的步骤`);
  // 首尾低强度视为热身 / 放松，中间的视为恢复（仅 %FTP 课表能判断）
  steps.forEach((s, i) => {
    const pk = s.kind === 'free' ? null : Math.max(s.a, s.b);
    const low = s.unit === 'pct' && pk != null && pk < 65;
    if (s.intensity === 'active' && low) s.intensity = i === 0 ? 'warmup' : i === steps.length - 1 ? 'cooldown' : 'rest';
    s.label ||= INTENSITY_LABEL[s.intensity];
  });
  return { name, note, steps };
}

/** 按扩展名导入课表文件：.zwo / .erg / .mrc / 其它按文本语法 */
export function importWorkoutFile(fileName, text) {
  const ext = (/\.(\w+)$/.exec(fileName)?.[1] || '').toLowerCase();
  const base = fileName.replace(/\.\w+$/, '');
  let r;
  if (ext === 'zwo') r = parseZwo(text);
  else if (ext === 'erg' || ext === 'mrc') r = parseErgMrc(text, { ext });
  else {
    const p = parseWorkoutText(text);
    if (p.errors.length) throw new Error(t`第 ${p.errors[0].line} 行：${p.errors[0].msg}`);
    r = { name: '', note: '', steps: p.steps };
  }
  return { name: r.name || base, note: r.note, source: ext || 'txt', text: workoutToText(r.steps), steps: r.steps };
}

function stepToPctPair(s, ftp = 200) {
  const safeFtp = ftp > 0 ? ftp : 200;
  if (s.kind === 'free') return null;
  const toPct = (v) => (s.unit === 'w' ? (v / safeFtp) * 100 : v);
  if (s.kind === 'range') {
    const mid = toPct((s.a + s.b) / 2);
    return [mid, mid];
  }
  return [toPct(s.a), toPct(s.b)];
}

/** 导出 Zwift .zwo XML */
export function exportWorkoutZwo(workout, ftp = 200) {
  const steps = workout?.steps || [];
  if (!steps.length) throw new Error(t`课表没有可导出的步骤`);
  const fmtF = (pct) => (pct / 100).toFixed(4).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m)) || '0';
  const cadAttrs = (cad) => {
    if (!cad) return '';
    if (cad[0] === cad[1]) return ` Cadence="${Math.round(cad[0])}"`;
    return ` CadenceLow="${Math.round(cad[0])}" CadenceHigh="${Math.round(cad[1])}"`;
  };
  const body = steps.map((s) => {
    const dur = Math.max(1, Math.round(s.dur));
    const cad = cadAttrs(s.cad);
    let tag, extra;
    if (s.kind === 'free') {
      tag = 'FreeRide';
      extra = `Duration="${dur}" FlatRoad="1"${cad}`;
    } else {
      const [pA, pB] = stepToPctPair(s, ftp);
      if (s.kind === 'ramp') {
        tag = s.intensity === 'warmup' ? 'Warmup' : s.intensity === 'cooldown' ? 'Cooldown' : 'Ramp';
        extra = `Duration="${dur}" PowerLow="${fmtF(pA)}" PowerHigh="${fmtF(pB)}"${cad}`;
      } else {
        tag = 'SteadyState';
        extra = `Duration="${dur}" Power="${fmtF(pA)}"${cad}`;
      }
    }
    if (s.cues?.length) {
      const inner = s.cues.map((c) => `      <textevent timeoffset="${Math.max(0, Math.round(c.offset || 0))}" message="${escapeXml(c.text)}"/>`).join('\n');
      return `    <${tag} ${extra}>\n${inner}\n    </${tag}>`;
    }
    return `    <${tag} ${extra}/>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<workout_file>
  <author>VeloRealm</author>
  <name>${escapeXml(workout.name || t`VeloRealm 课表`)}</name>
  <description>${escapeXml(workout.note || '')}</description>
  <sportType>bike</sportType>
  <workout>
${body}
  </workout>
</workout_file>`;
}

function exportCourseFile(workout, { mode, ftp = 200 }) {
  const steps = workout?.steps || [];
  if (!steps.length) throw new Error(t`课表没有可导出的步骤`);
  const safeFtp = ftp > 0 ? ftp : 200;
  const fmtMin = (sec) => (sec / 60).toFixed(2);
  const fmtVal = (v) => (mode === 'erg' ? String(Math.round(v)) : (Math.round(v * 10) / 10).toFixed(1));
  const lines = [];
  let clock = 0;
  for (const s of steps) {
    const dur = Math.max(1, Math.round(s.dur));
    let v0, v1;
    if (s.kind === 'free') {
      v0 = v1 = mode === 'erg' ? Math.round(safeFtp * 0.5) : 50;
    } else if (mode === 'erg') {
      const w = stepWatts(s, safeFtp, 1);
      v0 = w[0]; v1 = w[1];
    } else {
      const p = stepToPctPair(s, safeFtp);
      v0 = p[0]; v1 = p[1];
    }
    lines.push(`${fmtMin(clock)}\t${fmtVal(v0)}`);
    clock += dur;
    lines.push(`${fmtMin(clock)}\t${fmtVal(v1)}`);
  }
  const cleanName = String(workout.name || 'workout').replace(/[\r\n]+/g, ' ').trim();
  const cleanDesc = String(workout.note || cleanName).replace(/[\r\n]+/g, ' ').trim();
  const ext = mode === 'erg' ? 'erg' : 'mrc';
  return [
    '[COURSE HEADER]',
    'VERSION = 2',
    'UNITS = ENGLISH',
    `DESCRIPTION = ${cleanDesc}`,
    `FILE NAME = ${cleanName}.${ext}`,
    ...(mode === 'erg' ? [`FTP = ${Math.round(safeFtp)}`] : []),
    mode === 'erg' ? 'MINUTES WATTS' : 'MINUTES PERCENT',
    '[END COURSE HEADER]',
    '[COURSE DATA]',
    ...lines,
    '[END COURSE DATA]',
  ].join('\n');
}

/** 导出 .erg 文件（按指定 FTP 换算绝对瓦数） */
export const exportWorkoutErg = (workout, ftp = 200) => exportCourseFile(workout, { mode: 'erg', ftp });

/** 导出 .mrc 文件（%FTP 相对强度） */
export const exportWorkoutMrc = (workout, ftp = 200) => exportCourseFile(workout, { mode: 'mrc', ftp });

// ---------- 内置课表（文本定义；原有 5 个 id 与旧版一致，兼容已保存的设置和存档） ----------
const RAMP_STEPS = Array.from({ length: 20 }, (_, i) => `- 1m ${52 + i * 6}% ${t`阶梯${i + 1}`}`).join('\n');
const BUILTIN_SRC = [
  ['erg-try', t`ERG 体验 6 分钟`, t`联调用：短时间内切换几档功率，确认骑行台能跟上`,
    `- 2m 50% ${t`轻松`} intensity=warmup\n- 1m 80% ${t`中等`}\n- 1m 100% FTP\n- 2m 50% ${t`放松`}`],
  ['endurance-45', t`耐力 45 分钟`, t`Z2 有氧基础`,
    `- 10m ramp 50-68% ${t`热身`}\n- 30m 68% ${t`耐力`}\n- 5m ramp 60-45% ${t`放松`}`],
  ['sweetspot-3x10', t`甜区 3×10 分钟`, t`88–93% FTP，组间 5 分钟恢复`,
    `- 10m ramp 50-75% ${t`热身`}\n\n3x\n- 10m 90% ${t`甜区`}\n- 5m 55% ${t`恢复`}\n\n- 5m ramp 55-45% ${t`放松`}`],
  ['threshold-2x20', t`阈值 2×20 分钟`, '95–100% FTP',
    `- 10m ramp 50-80% ${t`热身`}\n- 20m 97% ${t`阈值`}\n- 5m 55% ${t`恢复`}\n- 20m 97% ${t`阈值`}\n- 10m ramp 60-45% ${t`放松`}`],
  ['vo2-5x3', t`VO2max 5×3 分钟`, t`115% FTP，组间 3 分钟恢复`,
    `- 12m ramp 50-80% ${t`热身`}\n\n5x\n- 3m 115% VO2max\n- 3m 50% ${t`恢复`}\n\n- 8m ramp 55-45% ${t`放松`}`],
  ['ftp-ramp', t`Ramp Test 阶梯 FTP 测试`, t`每分钟递增 6% FTP 骑至力竭后结束保存；按最佳 1 分钟功率 × 0.75 估算 FTP`,
    `- 5m 50% ${t`热身`} intensity=warmup\n${RAMP_STEPS}\n- 5m 45% ${t`放松`} intensity=cooldown`],
  ['ftp-20m', t`20 分钟 FTP 测试`, t`经典热身 + 5 分钟排空 + 20 分钟自由骑全力测试（按 20 分钟均功 × 0.95 估算 FTP）`,
    `- 10m ramp 50-75% ${t`热身`}\n\n3x\n- 1m 100% ${t`激活`} 100rpm\n- 1m 55% ${t`恢复`}\n\n- 5m 55% ${t`调整`} intensity=rest\n- 5m 110% ${t`排空无氧`}\n- 5m 55% ${t`恢复`} intensity=rest\n- 20m freeride ${t`20分钟全力测试`}\n- 10m ramp 55-45% ${t`放松`}`],
  ['recovery-30', t`恢复骑 30 分钟`, t`Z1 主动恢复，高踏频低负荷排酸`,
    `- 5m 45% ${t`热身`} intensity=warmup\n- 20m 52% 90rpm ${t`轻松恢复`} intensity=rest\n- 5m 45% ${t`放松`} intensity=cooldown`],
  ['tempo-sweetspot-climb', t`节奏/甜区爬坡 50 分钟`, t`模拟长坡配速切换，提升持续推坡肌耐力`,
    `- 10m ramp 50-72% ${t`热身`}\n\n2x\n- 10m 82% 80rpm ${t`节奏爬坡`}\n- 5m 90% 75rpm ${t`甜区推坡`}\n- 3m 55% ${t`恢复`}\n\n- 4m ramp 55-45% ${t`放松`}`],
  ['neuromuscular-sprints', t`神经肌肉短冲刺 35 分钟`, t`6 组 15 秒高踏频爆发冲刺与充分恢复`,
    `- 10m ramp 50-75% ${t`热身`}\n\n6x\n- 15s 160% 105rpm ${t`全力冲刺`}\n- 2m45s 52% ${t`充分恢复`}\n\n- 7m ramp 55-45% ${t`放松`}`],
];
export const BUILTIN_WORKOUTS = BUILTIN_SRC.map(([id, name, note, text]) => ({ id, name, note, text, source: 'builtin', builtin: true, steps: parseWorkoutText(text).steps }));
/** 兼容旧接口 */
export const WORKOUTS = BUILTIN_WORKOUTS;

/** 判断课表是否为 Ramp Test（用于完赛 FTP 估算公式选择） */
export const isRampTestWorkout = (workout) => !!workout && (workout.id === 'ftp-ramp' || /ramp\s*test|阶梯.*ftp/i.test(workout.name || ''));

/** 获取步骤在步内 tau 秒时应当显示的文字提示（来自 ZWO <textevent> 或 > 语法） */
export function activeWorkoutCue(step, tau) {
  const cues = step?.cues;
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(tau)) return null;
  let active = null;
  for (const c of cues) {
    const off = Math.max(0, Number(c.offset) || 0);
    const dur = Math.max(3, Number(c.duration) || 8);
    if (tau >= off && tau < off + dur) active = c;
  }
  return active;
}

export const findWorkout = (id, list = BUILTIN_WORKOUTS) => (id && list.find((w) => w.id === id)) || null;

/** 新建或更新用户课表（校验文本） */
export function makeWorkout({ id, name, note = '', text, source = 'text' }, now = Date.now()) {
  const { steps, errors } = parseWorkoutText(text);
  if (errors.length) throw new Error(errors[0].line ? t`第 ${errors[0].line} 行：${errors[0].msg}` : errors[0].msg);
  if (!String(name || '').trim()) throw new Error(t`请填写课表名称`);
  return { id: id || `w-${now.toString(36)}`, name: name.trim(), note: String(note || '').trim(), text, source, steps, updatedAt: new Date(now).toISOString() };
}

// ---------- 时间轴与目标 ----------
/** 时间轴：每步的起止秒数与总时长。adjust[i] 为第 i 步的增减秒数（训练中延长 / 跳过），步长不小于 0。 */
export function timeline(workout, adjust = {}) {
  let at = 0;
  const steps = workout.steps.map((s, i) => {
    const dur = Math.max(0, Math.round(s.dur + (adjust[i] || 0)));
    const out = { ...s, index: i, dur, start: at, end: at + dur };
    at += dur;
    return out;
  });
  return { steps, total: at };
}

/** 步骤在步内 τ 秒时的目标值（%FTP 或 W，与 unit 一致）；自由骑返回 null */
export function stepValue(s, tau) {
  if (s.kind === 'free') return null;
  if (s.kind === 'ramp') return s.a + (s.b - s.a) * Math.min(Math.max(s.dur > 0 ? tau / s.dur : 0, 0), 1);
  if (s.kind === 'range') return (s.a + s.b) / 2;
  return s.a;
}
/** 目标值换算为瓦数（含强度系数） */
export const toWatts = (s, v, ftp, scale = 1) => (v == null ? null : Math.round((s.unit === 'pct' ? (v / 100) * ftp : v) * scale));
/** 步骤的瓦数范围 [起, 止]（ramp 保持方向，其它为 [低, 高]）；自由骑为 null */
export function stepWatts(s, ftp, scale = 1) {
  if (s.kind === 'free') return null;
  const a = toWatts(s, s.a, ftp, scale), b = toWatts(s, s.b, ftp, scale);
  return s.kind === 'ramp' ? [a, b] : [Math.min(a, b), Math.max(a, b)];
}
/** 已执行部分以每秒记录的实际目标为准。中途换课时截去尚未骑到的步骤。 */
export function resolveWorkoutPart(wk, samples, ftp, trim = false) {
  if (!wk) return null;
  const groups = new Map();
  let last = -1;
  for (const sample of samples || []) {
    if (!Number.isInteger(sample.st)) continue;
    const index = sample.st - (wk.offset || 0);
    if (index < 0 || index >= wk.tl.steps.length) continue;
    last = Math.max(last, index);
    const group = groups.get(index) || { sec: 0, low: Infinity, high: -Infinity };
    group.sec++;
    if (Number.isFinite(sample.tw)) {
      group.low = Math.min(group.low, sample.tw);
      group.high = Math.max(group.high, sample.tw);
    }
    groups.set(index, group);
  }
  if (trim && last < 0) return null;
  const steps = (trim ? wk.tl.steps.slice(0, last + 1) : wk.tl.steps).map((s, i) => {
    const g = groups.get(i);
    const recorded = g && Number.isFinite(g.low);
    const watts = recorded
      ? (s.kind === 'ramp' && s.a > s.b ? [g.high, g.low] : [g.low, g.high])
      : stepWatts(s, ftp, wk.scale);
    return { label: s.label, intensity: s.intensity, kind: s.kind,
      dur: trim ? g?.sec || 0 : s.dur, plannedSec: Math.max(s.dur, wk.workout.steps[i].dur), watts };
  });
  return { id: wk.workout.id, name: wk.workout.name, scale: wk.varied ? null : wk.scale, steps };
}

export function combineWorkoutParts(parts) {
  const used = parts.filter(Boolean);
  if (used.length < 2) return used[0] || null;
  return {
    id: used.at(-1).id, name: used.map((part) => part.name).join(' → '), scale: null, mixed: true,
    steps: used.flatMap((part) => part.steps.map((step) => ({ ...step, label: `${part.name} · ${step.label}` }))),
  };
}

export function completedWorkout(wk) {
  return !!wk?.done && !wk.skipped && !Object.values(wk.adjust || {}).some((sec) => sec < 0);
}

/** 步骤的 %FTP 起止值（预览条用）；自由骑为 null */
export function stepPctRange(s, ftp) {
  if (s.kind === 'free') return null;
  const f = (v) => (s.unit === 'pct' ? v : (v / ftp) * 100);
  return s.kind === 'range' ? [f((s.a + s.b) / 2), f((s.a + s.b) / 2)] : [f(s.a), f(s.b)];
}

/**
 * 训练进行到 t 秒时的状态。
 * @returns {{done: boolean, index: number, step: object|null, next: object|null, watts: number|null, pct: number|null, stepLeft: number, totalLeft: number}}
 */
export function workoutAt(tl, sec, ftp, scale = 1) {
  if (sec >= tl.total) return { done: true, index: tl.steps.length, step: null, next: null, watts: null, pct: null, stepLeft: 0, totalLeft: 0 };
  const tt = Math.max(0, sec);
  const index = tl.steps.findIndex((s) => tt < s.end);
  const step = tl.steps[index];
  const watts = toWatts(step, stepValue(step, tt - step.start), ftp, scale);
  let j = index + 1;
  while (j < tl.steps.length && tl.steps[j].dur <= 0) j++;
  const next = tl.steps[j] || null;
  return { done: false, index, step, next, watts, pct: watts == null ? null : (watts / ftp) * 100, stepLeft: step.end - tt, totalLeft: tl.total - tt };
}

/** 课表按 FTP 的逐秒目标功率（自由骑记为 null） */
export function targetSeries(workout, ftp, scale = 1) {
  const out = [];
  for (const s of workout.steps) for (let tau = 0; tau < s.dur; tau++) out.push(toWatts(s, stepValue(s, tau + 0.5), ftp, scale));
  return out;
}

/** 预估：总时长、NP、IF、TSS（自由骑步骤不计入 NP/TSS） */
export function estimateWorkout(workout, ftp, scale = 1) {
  const series = targetSeries(workout, ftp, scale);
  const power = series.filter((w) => w != null);
  const np = normalizedPower(power);
  const IF = np != null && ftp > 0 ? np / ftp : null;
  return {
    total: series.length,
    freeSec: series.length - power.length,
    np, if: IF,
    tss: IF != null ? ((power.length * np * IF) / (ftp * 3600)) * 100 : null,
  };
}

// ---------- 可视化积木课表构建器（积木 ↔ 步骤 / 文本 DSL 双向转换） ----------
const clampBlockDur = (sec) => Math.max(5, Math.min(14400, Math.round(Number(sec) || 60)));
const clampBlockPct = (v, unit = 'pct') => {
  const hi = unit === 'w' ? 2000 : 300;
  const precision = unit === 'w' ? 1 : 10;
  return Math.max(10, Math.min(hi, Math.round((Number(v) || 60) * precision) / precision));
};

/** 按当前 FTP 等功率换算，拒绝超出编辑器上限的转换，避免静默截断。 */
export function convertBlockUnit(block, unit, ftp) {
  if (block.type === 'free' || (block.unit || 'pct') === unit) return block;
  const next = { ...block, unit };
  const keys = block.type === 'intervals' ? ['onPct', 'offPct'] : block.type === 'ramp' ? ['a', 'b'] : ['pct'];
  for (const key of keys) {
    const v = Number(block[key]);
    const value = unit === 'w' ? Math.round(v * ftp / 100) : Math.round(v * 1000 / ftp) / 10;
    if (!Number.isFinite(value) || clampBlockPct(value, unit) !== value) {
      throw new Error(t`换算结果超出范围，请先调整功率（10–300% FTP 或 10–2000 W）`);
    }
    next[key] = value;
  }
  return next;
}
const parseCadValue = (raw) => {
  if (Array.isArray(raw) && raw.length >= 2) {
    const a = Math.round(Number(raw[0])), b = Math.round(Number(raw[1]));
    return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? [Math.min(a, b), Math.max(a, b)] : null;
  }
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const m = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(s);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2] ?? m[1]);
  return a > 0 && b > 0 && a <= 220 && b <= 220 ? [Math.min(a, b), Math.max(a, b)] : null;
};
const sameStepSignature = (x, y) => (
  x && y
  && x.dur === y.dur
  && x.kind === y.kind
  && x.unit === y.unit
  && x.a === y.a
  && x.b === y.b
  && x.label === y.label
  && x.intensity === y.intensity
  && JSON.stringify(x.cad || null) === JSON.stringify(y.cad || null)
  && JSON.stringify(x.cues || null) === JSON.stringify(y.cues || null)
);

/**
 * 判断课表步骤能否在可视化积木编辑器中完全无损往返表达。
 * 包含 range 目标、绝对瓦数 unit='w'、多条或非零 offset 的 cues、恢复段 cues、
 * 3 步及以上重复组、超出积木范围（>300% 或 <5s）时返回 false，编辑时默认进入文本语法模式。
 */
export function isLosslessInBlocks(steps) {
  const arr = Array.isArray(steps) ? steps : [];
  if (!arr.length) return false;
  // 检测 3 步或 4 步重复组（如 2x 节奏+甜区+恢复）
  for (let i = 0; i < arr.length; i++) {
    for (const L of [3, 4]) {
      if (i + 2 * L <= arr.length && arr.slice(i, i + L).every((s, j) => sameStepSignature(s, arr[i + L + j]))) {
        return false;
      }
    }
  }
  for (const s of arr) {
    if (!s || typeof s !== 'object') return false;
    if (s.kind === 'range') return false;
    if (s.unit === 'w') return false;
    if (!(s.dur >= 5 && s.dur <= 14400)) return false;
    if (s.kind !== 'free') {
      const lo = Math.min(Number(s.a), Number(s.b));
      const hi = Math.max(Number(s.a), Number(s.b));
      if (!(lo >= 10 && hi <= 300)) return false;
    }
    if (Array.isArray(s.cues) && s.cues.length) {
      if (s.cues.length > 1) return false;
      if ((Number(s.cues[0]?.offset) || 0) > 0) return false;
    }
  }
  // 检验积木折叠→展开严格无损（拦截恢复段 cues 等折叠差异）
  const roundTrip = blocksToSteps(stepsToBlocks(arr));
  if (roundTrip.length !== arr.length) return false;
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i], b = roundTrip[i];
    if (
      a.dur !== b.dur
      || a.kind !== b.kind
      || a.unit !== b.unit
      || a.a !== b.a
      || a.b !== b.b
      || a.intensity !== b.intensity
      || JSON.stringify(a.cad || null) !== JSON.stringify(b.cad || null)
      || JSON.stringify((a.cues || []).map((c) => [c.offset || 0, c.text])) !== JSON.stringify((b.cues || []).map((c) => [c.offset || 0, c.text]))
    ) {
      return false;
    }
  }
  return true;
}

/** 将标准课表步骤数组折叠为可视化积木列表（识别连续重复的 2 步间歇组） */
export function stepsToBlocks(steps) {
  const arr = Array.isArray(steps) ? steps : [];
  const blocks = [];
  let i = 0;
  while (i < arr.length) {
    // 识别 2 步间歇重复（如 4x: 高强度 + 恢复），均非 ramp / free 且单位一致
    if (i + 3 < arr.length) {
      const s0 = arr[i], s1 = arr[i + 1];
      if (
        (s0.kind === 'fixed' || s0.kind === 'range')
        && (s1.kind === 'fixed' || s1.kind === 'range')
        && s0.unit === s1.unit
        && !sameStepSignature(s0, s1)
      ) {
        let reps = 1;
        while (i + (reps + 1) * 2 <= arr.length && sameStepSignature(arr[i + reps * 2], s0) && sameStepSignature(arr[i + reps * 2 + 1], s1)) {
          reps++;
        }
        if (reps >= 2) {
          blocks.push({
            type: 'intervals',
            reps,
            unit: s0.unit || 'pct',
            onDur: s0.dur,
            onPct: s0.kind === 'range' ? Math.round(((s0.a + s0.b) / 2) * 10) / 10 : s0.a,
            onLabel: s0.label || t`间歇`,
            onCad: s0.cad ? (s0.cad[0] === s0.cad[1] ? String(s0.cad[0]) : `${s0.cad[0]}-${s0.cad[1]}`) : '',
            offDur: s1.dur,
            offPct: s1.kind === 'range' ? Math.round(((s1.a + s1.b) / 2) * 10) / 10 : s1.a,
            offLabel: s1.label || t`恢复`,
            offCad: s1.cad ? (s1.cad[0] === s1.cad[1] ? String(s1.cad[0]) : `${s1.cad[0]}-${s1.cad[1]}`) : '',
            cue: s0.cues?.[0]?.text || '',
          });
          i += reps * 2;
          continue;
        }
      }
    }
    const s = arr[i++];
    const cadStr = s.cad ? (s.cad[0] === s.cad[1] ? String(s.cad[0]) : `${s.cad[0]}-${s.cad[1]}`) : '';
    const cueStr = s.cues?.[0]?.text || '';
    if (s.kind === 'free') {
      blocks.push({ type: 'free', dur: s.dur, label: s.label || t`自由骑`, intensity: s.intensity || 'active', cad: cadStr, cue: cueStr });
    } else if (s.kind === 'ramp') {
      blocks.push({ type: 'ramp', dur: s.dur, unit: s.unit || 'pct', a: s.a, b: s.b, label: s.label || t`斜坡`, intensity: s.intensity || 'warmup', cad: cadStr, cue: cueStr });
    } else {
      const pct = s.kind === 'range' ? Math.round(((s.a + s.b) / 2) * 10) / 10 : s.a;
      blocks.push({ type: 'steady', dur: s.dur, unit: s.unit || 'pct', pct, label: s.label || t`稳态`, intensity: s.intensity || 'active', cad: cadStr, cue: cueStr });
    }
  }
  return blocks;
}

/** 将可视化积木列表展开为标准课表步骤数组 */
export function blocksToSteps(blocks) {
  const steps = [];
  for (const blk of blocks || []) {
    if (!blk || typeof blk !== 'object') continue;
    const cue = String(blk.cue || '').trim();
    const makeCues = (txt) => (txt ? [{ offset: 0, text: txt, duration: 8 }] : undefined);
    if (blk.type === 'free') {
      steps.push({
        dur: clampBlockDur(blk.dur),
        label: String(blk.label || '').trim() || t`自由骑`,
        intensity: blk.intensity || 'active',
        kind: 'free',
        unit: null,
        a: null,
        b: null,
        cad: parseCadValue(blk.cad),
        ...(cue ? { cues: makeCues(cue) } : {}),
      });
    } else if (blk.type === 'ramp') {
      const unit = blk.unit === 'w' ? 'w' : 'pct';
      const a = clampBlockPct(blk.a, unit);
      const b = clampBlockPct(blk.b, unit);
      const intensity = blk.intensity || (b >= a ? 'warmup' : 'cooldown');
      steps.push({
        dur: clampBlockDur(blk.dur),
        label: String(blk.label || '').trim() || (b >= a ? t`热身` : t`放松`),
        intensity,
        kind: 'ramp',
        unit,
        a,
        b,
        cad: parseCadValue(blk.cad),
        ...(cue ? { cues: makeCues(cue) } : {}),
      });
    } else if (blk.type === 'intervals') {
      const unit = blk.unit === 'w' ? 'w' : 'pct';
      const reps = Math.max(1, Math.min(50, Math.round(Number(blk.reps) || 1)));
      const onDur = clampBlockDur(blk.onDur);
      const offDur = clampBlockDur(blk.offDur);
      const onPct = clampBlockPct(blk.onPct, unit);
      const offPct = clampBlockPct(blk.offPct, unit);
      const onLabel = String(blk.onLabel || '').trim() || t`间歇`;
      const offLabel = String(blk.offLabel || '').trim() || t`恢复`;
      const onCad = parseCadValue(blk.onCad);
      const offCad = parseCadValue(blk.offCad);
      for (let k = 0; k < reps; k++) {
        steps.push({
          dur: onDur, label: onLabel, intensity: 'active', kind: 'fixed', unit, a: onPct, b: onPct, cad: onCad,
          ...(cue ? { cues: makeCues(cue) } : {}),
        });
        steps.push({
          dur: offDur, label: offLabel, intensity: 'rest', kind: 'fixed', unit, a: offPct, b: offPct, cad: offCad,
        });
      }
    } else {
      const unit = blk.unit === 'w' ? 'w' : 'pct';
      const pct = clampBlockPct(blk.pct ?? blk.a, unit);
      steps.push({
        dur: clampBlockDur(blk.dur),
        label: String(blk.label || '').trim() || t`稳态`,
        intensity: blk.intensity || (unit === 'pct' && pct < 65 ? 'rest' : 'active'),
        kind: 'fixed',
        unit,
        a: pct,
        b: pct,
        cad: parseCadValue(blk.cad),
        ...(cue ? { cues: makeCues(cue) } : {}),
      });
    }
  }
  return steps;
}

/** 将可视化积木直接序列化为标准文本 DSL */
export function blocksToText(blocks) {
  return workoutToText(blocksToSteps(blocks));
}
