// 英文界面完整性扫描：找出 (1) 没有包在 t`…` / t('…') 里的中文字符串，(2) 英文词典缺失的词条。
// 命令行：node app/test/i18n-scan.mjs [--keys]；也被 i18n.test.mjs 引用。
// 行尾写 `// i18n-ignore` 可豁免该行（解析关键字、中文语音专用文案等确实不该翻译的内容）。
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[㐀-鿿]/;
const REGEX_PREV = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'else', 'do']);

const cook = (raw, quote) => {
  try { return new Function(`return ${quote}${raw}${quote}`)(); } catch { return raw; }
};
const keyOf = (quasis) => quasis.slice(1).reduce((k, q, i) => `${k}{${i}}${q}`, quasis[0]);

/** 扫描一段 JS 源码，返回字符串字面量与模板字面量列表 */
export function scanJs(src) {
  const out = [];
  let i = 0;
  let line = 1;
  let lastSig = '';
  let lastWord = '';
  const lineIgnored = (ln) => /i18n-ignore/.test(src.split('\n')[ln - 1] || '');
  const adv = (n = 1) => { for (let k = 0; k < n; k++) { if (src[i] === '\n') line++; i++; } };

  function readString(q) {
    const start = line;
    adv();
    let raw = '';
    while (i < src.length && src[i] !== q) {
      if (src[i] === '\\') { raw += src[i]; adv(); }
      raw += src[i]; adv();
    }
    adv();
    return { raw, line: start };
  }

  function readTemplate(tag) {
    const start = line;
    adv();
    const quasis = [];
    let raw = '';
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') { raw += src[i]; adv(); raw += src[i]; adv(); continue; }
      if (src[i] === '$' && src[i + 1] === '{') {
        quasis.push(cook(raw, '`')); raw = '';
        adv(2);
        const saveSig = lastSig, saveWord = lastWord;
        lastSig = '{'; lastWord = '';
        code(true);
        lastSig = saveSig; lastWord = saveWord;
        continue;
      }
      raw += src[i]; adv();
    }
    adv();
    quasis.push(cook(raw, '`'));
    out.push({ kind: 'tpl', tag, quasis, key: keyOf(quasis), line: start, ignored: lineIgnored(start) });
  }

  function code(inExpr) {
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') adv(); continue; }
      if (c === '/' && src[i + 1] === '*') { adv(2); while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) adv(); adv(2); continue; }
      if (c === '\'' || c === '"') {
        const call = lastSig === '(' ? lastWord : '';
        const s = readString(c);
        out.push({ kind: 'str', tag: call, quasis: [cook(s.raw, c)], key: cook(s.raw, c), line: s.line, ignored: lineIgnored(s.line) });
        lastSig = c; lastWord = '';
        continue;
      }
      if (c === '`') {
        const tag = /[\w$]/.test(lastSig) ? lastWord : (lastSig === '(' ? `(${lastWord}` : '');
        readTemplate(tag);
        lastSig = '`'; lastWord = '';
        continue;
      }
      if (c === '/' && (lastSig === '' || REGEX_PREV.has(lastSig) || (/[\w$]/.test(lastSig) && REGEX_WORDS.has(lastWord)))) {
        adv();
        let inClass = false;
        while (i < src.length && src[i] !== '\n' && (inClass || src[i] !== '/')) {
          if (src[i] === '\\') adv();
          else if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          adv();
        }
        adv();
        while (/[a-z]/i.test(src[i] || '')) adv();
        lastSig = '/'; lastWord = '';
        continue;
      }
      if (c === '{') depth++;
      if (c === '}') {
        if (inExpr && depth === 0) { adv(); return; }
        depth--;
      }
      if (/[\w$]/.test(c)) {
        let w = '';
        while (i < src.length && /[\w$]/.test(src[i])) { w += src[i]; adv(); }
        lastWord = w; lastSig = w[w.length - 1];
        continue;
      }
      if (!/\s/.test(c)) {
        if (c === '(') { /* 保留 lastWord，供识别 t('…') */ } else lastWord = c === '.' ? lastWord : '';
        lastSig = c;
      }
      adv();
    }
  }
  code(false);
  return out;
}

const isT = (tag) => tag === 't' || tag === '(t';

/** 汇总整个 app：用到的词条键、未包裹的中文字符串 */
export function scanApp() {
  const dir = path.join(APP, 'js');
  const keys = new Map(); // key → 'file:line'
  const unwrapped = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) {
    const src = readFileSync(path.join(dir, f), 'utf8');
    for (const s of scanJs(src)) {
      const where = `${f}:${s.line}`;
      if (s.kind === 'tpl' && s.tag === 't') { if (CJK.test(s.key) && !keys.has(s.key)) keys.set(s.key, where); continue; }
      if (s.kind === 'str' && s.tag === 't') { if (CJK.test(s.key) && !keys.has(s.key)) keys.set(s.key, where); continue; }
      if (s.kind === 'tpl' && s.tag === '(t' && s.quasis.length === 1) { if (CJK.test(s.key) && !keys.has(s.key)) keys.set(s.key, where); continue; }
      if (s.ignored) continue;
      for (const q of s.quasis) if (CJK.test(q)) { unwrapped.push({ where, text: q.trim().slice(0, 60) }); break; }
    }
  }
  return { keys, unwrapped };
}

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&amp;/g, '&');

/** index.html 里需要翻译的文本节点与提示属性 */
export function scanHtml(file = path.join(APP, 'index.html')) {
  const html = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
  const keys = new Set();
  for (const m of html.matchAll(/>([^<]+)</g)) { const s = decode(m[1]).trim(); if (CJK.test(s)) keys.add(s); }
  for (const m of html.matchAll(/\s(?:title|aria-label|placeholder|label)="([^"]*)"/g)) { const s = decode(m[1]).trim(); if (CJK.test(s)) keys.add(s); }
  return keys;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { EN } = await import('../js/i18n/en.js');
  const { keys, unwrapped } = scanApp();
  const htmlKeys = scanHtml();
  const missing = [...keys].filter(([k]) => EN[k] == null);
  const missingHtml = [...htmlKeys].filter((k) => EN[k] == null);
  const only = process.argv[3];
  const show = (w) => !only || w.startsWith(only);
  if (process.argv.includes('--keys')) for (const [k, w] of keys) if (show(w)) console.log(`${w}\t${JSON.stringify(k)}`);
  for (const u of unwrapped) if (show(u.where)) console.log(`未包裹  ${u.where}  ${u.text}`);
  for (const [k, w] of missing) if (show(w)) console.log(`缺词条  ${w}  ${JSON.stringify(k)}`);
  for (const k of missingHtml) if (!only || only === 'index.html') console.log(`缺词条  index.html  ${JSON.stringify(k)}`);
  console.log(`\n词条 ${keys.size + htmlKeys.size} · 未包裹 ${unwrapped.length} · 缺词条 ${missing.length + missingHtml.length}`);
  process.exitCode = unwrapped.length || missing.length || missingHtml.length ? 1 : 0;
}
