// 界面语言：中文为源文案，英文由 i18n/en-*.js 的词典按“中文原文 → 英文”查表。
// 用法：t`连接中断，重连第 ${i} 次…`（词典键为「连接中断，重连第 {0} 次…」）或 t('骑行台')。
// 语言在模块求值时确定（本机保存的选择 > 浏览器语言），切换后刷新页面生效；Node 测试环境固定为中文。
import { EN } from './i18n/en.js';

const LANG_KEY = 'velorealm.lang';
export const LANGS = ['zh', 'en'];
const CJK = /[㐀-鿿]/;

function detectLang() {
  if (typeof document === 'undefined') return 'zh';
  try {
    const saved = globalThis.localStorage?.getItem(LANG_KEY);
    if (LANGS.includes(saved)) return saved;
  } catch { /* 私密模式下读不到就按浏览器语言 */ }
  const nav = globalThis.navigator?.language || globalThis.navigator?.languages?.[0] || '';
  return /^zh\b/i.test(nav) ? 'zh' : 'en';
}

let lang = detectLang();
const missing = new Set();

export const getLang = () => lang;
export const isEn = () => lang === 'en';
/** 日期、数字格式化用的 BCP 47 标签 */
export const localeTag = () => (lang === 'en' ? 'en-US' : 'zh-CN');

/** 只改内存中的语言（供测试与启动用）；界面切换请用 saveLang 后刷新 */
export function setLang(next) {
  if (LANGS.includes(next)) lang = next;
  return lang;
}

/** 保存语言选择；调用方负责刷新页面 */
export function saveLang(next) {
  if (!LANGS.includes(next)) return false;
  try { globalThis.localStorage?.setItem(LANG_KEY, next); } catch { return false; }
  return true;
}

/** 模板字面量各段拼成词典键：第 i 个插值写作 {i} */
export function keyOf(strings) {
  let key = strings[0];
  for (let i = 1; i < strings.length; i++) key += `{${i - 1}}${strings[i]}`;
  return key;
}

const fill = (tpl, vals) => (vals.length ? tpl.replace(/\{(\d+)\}/g, (m, i) => (i < vals.length ? String(vals[i] ?? '') : m)) : tpl);

/** 翻译：标签模板或普通字符串；英文缺词条时回退中文原文并记入 missingKeys() */
export function t(strings, ...vals) {
  const key = typeof strings === 'string' ? strings : keyOf(strings);
  if (lang !== 'en') return fill(key, vals);
  const hit = EN[key];
  if (hit == null) {
    if (CJK.test(key)) missing.add(key);
    return fill(key, vals);
  }
  return fill(hit, vals);
}

/** 运行期遇到的缺失词条（调试与冒烟测试用） */
export const missingKeys = () => [...missing];

const ATTRS = ['title', 'aria-label', 'placeholder', 'label'];

function translateText(raw) {
  const s = raw.trim();
  if (!s || !CJK.test(s)) return null;
  const hit = EN[s];
  if (hit == null) { missing.add(s); return null; }
  return raw.replace(s, hit);
}

/** 把静态 HTML（index.html）里的中文文本节点与提示属性换成英文；中文界面不做任何事 */
export function translateDom(root = globalThis.document?.body) {
  if (lang !== 'en' || !root) return;
  const doc = root.ownerDocument || globalThis.document;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const el = n.parentElement;
    if (el?.closest('script,style')) continue;
    // 同一中文在不同位置含义不同时（如“关闭”= Off / Close），在元素上用 data-i18n-en 指定这一处的译文
    if (el?.dataset?.i18nEn && n.nodeValue.trim()) { n.nodeValue = el.dataset.i18nEn; continue; }
    const next = translateText(n.nodeValue);
    if (next != null) n.nodeValue = next;
  }
  const els = root.querySelectorAll ? [root, ...root.querySelectorAll('*')] : [];
  for (const el of els) {
    for (const a of ATTRS) {
      const v = el.getAttribute?.(a);
      if (!v) continue;
      const next = translateText(v);
      if (next != null) el.setAttribute(a, next);
    }
  }
}

/** 预置路线数据带 name_en / region_en / description_en（含计时段）时，英文界面改用英文字段；导入路线原样返回 */
export function localizeRoute(obj) {
  if (lang !== 'en' || !obj || typeof obj !== 'object') return obj;
  const pick = (o) => {
    const out = { ...o };
    for (const k of ['name', 'region', 'description']) if (typeof o[`${k}_en`] === 'string' && o[`${k}_en`]) out[k] = o[`${k}_en`];
    return out;
  };
  const out = pick(obj);
  if (Array.isArray(obj.segments)) out.segments = obj.segments.map(pick);
  return out;
}
