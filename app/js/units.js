// 公制 / 英制显示换算。内部数据、存档与 FIT 导出始终用公制（米、千克、km/h），这里只管界面显示与输入框。
import { getLang } from './i18n.js';

export const UNIT_SYSTEMS = ['metric', 'imperial'];
const KM_PER_MI = 1.609344;
const FT_PER_M = 3.280839895;
const LB_PER_KG = 2.2046226218;

let system = 'metric';

/** 没有保存过选择时的默认值：仅美式英语环境默认英制 */
export function defaultUnits() {
  const nav = globalThis.navigator?.language || '';
  return typeof document !== 'undefined' && getLang() === 'en' && /^en-US$/i.test(nav) ? 'imperial' : 'metric';
}

export function setUnits(next) {
  system = UNIT_SYSTEMS.includes(next) ? next : 'metric';
  return system;
}
export const getUnits = () => system;
export const isImperial = () => system === 'imperial';

/** 距离：传入米，返回当前单位下的数值（km 或 mi） */
export const distVal = (m) => (Number(m) || 0) / 1000 / (system === 'imperial' ? KM_PER_MI : 1);
export const distUnit = () => (system === 'imperial' ? 'mi' : 'km');
/** 距离文本，不带单位，如 "6.70" */
export const fmtDist = (m, digits = 2) => distVal(m).toFixed(digits);
/** 距离文本，带单位，如 "6.7 km" / "4.2 mi" */
export const fmtDistU = (m, digits = 1) => `${fmtDist(m, digits)} ${distUnit()}`;
/** 当前单位下 1 个距离单位等于多少米（用于“前方 1 km / 1 mi”之类的窗口） */
export const distUnitMeters = () => (system === 'imperial' ? KM_PER_MI * 1000 : 1000);

/** 海拔 / 爬升：传入米，返回当前单位下的数值（m 或 ft） */
export const eleVal = (m) => (Number(m) || 0) * (system === 'imperial' ? FT_PER_M : 1);
export const eleUnit = () => (system === 'imperial' ? 'ft' : 'm');
export const fmtEle = (m) => String(Math.round(eleVal(m)));
export const fmtEleU = (m) => `${fmtEle(m)} ${eleUnit()}`;

/** 速度：传入 km/h */
export const speedVal = (kmh) => (Number(kmh) || 0) / (system === 'imperial' ? KM_PER_MI : 1);
export const speedUnit = () => (system === 'imperial' ? 'mph' : 'km/h');
export const fmtSpeed = (kmh, digits = 1) => speedVal(kmh).toFixed(digits);

/** 体重 / 车重：内部千克 ↔ 输入框显示值 */
export const weightUnit = () => (system === 'imperial' ? 'lb' : 'kg');
export const kgToDisplay = (kg, digits = 1) => {
  const v = (Number(kg) || 0) * (system === 'imperial' ? LB_PER_KG : 1);
  const p = 10 ** digits;
  return Math.round(v * p) / p;
};
export const displayToKg = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return NaN;
  return system === 'imperial' ? n / LB_PER_KG : n;
};
