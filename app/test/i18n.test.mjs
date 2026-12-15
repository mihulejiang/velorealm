// 英文界面与单位：词典完整性（靠源码扫描把关，新增中文文案漏翻会让这里失败）、翻译函数与单位换算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanApp, scanHtml } from './i18n-scan.mjs';
import { EN } from '../js/i18n/en.js';
import { t, keyOf, setLang, getLang, missingKeys, localizeRoute, localeTag } from '../js/i18n.js';
import {
  setUnits, getUnits, fmtDist, fmtDistU, distUnit, fmtEle, fmtEleU, eleUnit, fmtSpeed, speedUnit,
  weightUnit, kgToDisplay, displayToKg, distUnitMeters,
} from '../js/units.js';

test('英文词典完整：源码里的中文文案都包在 t 里，且都有英文词条', () => {
  const { keys, unwrapped } = scanApp();
  assert.deepEqual(unwrapped.map((u) => `${u.where} ${u.text}`), [], '有中文字符串没有包在 t`…` 里（确实不该翻译的在行尾加 // i18n-ignore）');
  const missing = [...keys].filter(([k]) => EN[k] == null).map(([k, where]) => `${where} ${k}`);
  assert.deepEqual(missing, [], '有词条缺英文');
  assert.deepEqual([...scanHtml()].filter((k) => EN[k] == null), [], 'index.html 有文案缺英文');
  assert.ok(keys.size > 1000);
});

test('英文词典：占位符与中文键一致，译文不含中文、不含会破坏 HTML 属性的双引号', () => {
  const ph = (s) => [...new Set([...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]))].sort().join(',');
  for (const [k, v] of Object.entries(EN)) {
    assert.equal(typeof v, 'string', k);
    assert.equal(ph(v), ph(k), `占位符不一致：${k}`);
    if (k !== '中文') assert.ok(!/[㐀-鿿]/.test(v), `译文含中文：${k}`);
    assert.ok(!v.includes('"'), `译文含双引号：${k}`);
  }
});

test('t：中文原样返回并填入插值；英文查词典、可调换占位符顺序，缺词条回退中文并记录', () => {
  assert.equal(getLang(), 'zh');
  const n = 3;
  assert.equal(t`连接中断，重连第 ${n} 次…`, '连接中断，重连第 3 次…');
  assert.equal(t('骑行台'), '骑行台');
  assert.equal(keyOf(Object.assign(['甲', '乙', '丙'], { raw: [] })), '甲{0}乙{1}丙');
  try {
    setLang('en');
    assert.equal(localeTag(), 'en-US');
    assert.equal(t('骑行台'), 'Trainer');
    assert.equal(t`连接中断，重连第 ${n} 次…`, EN['连接中断，重连第 {0} 次…'].replace('{0}', '3'));
    assert.equal(t`这条文案没有词条 ${n}`, '这条文案没有词条 3');
    assert.ok(missingKeys().includes('这条文案没有词条 {0}'));
    const route = { name: '戒台寺爬坡', name_en: 'Jietai Temple Climb', region: '北京', segments: [{ id: 'climb', name: '爬坡', name_en: 'Climb' }, { id: 'x', name: '无英文' }] };
    const en = localizeRoute(route);
    assert.deepEqual([en.name, en.region, en.segments[0].name, en.segments[1].name], ['Jietai Temple Climb', '北京', 'Climb', '无英文']);
    assert.equal(route.name, '戒台寺爬坡', '不改原对象');
  } finally {
    setLang('zh');
  }
  assert.equal(localizeRoute({ name: '戒台寺爬坡', name_en: 'Jietai Temple Climb' }).name, '戒台寺爬坡');
  assert.equal(setLang('fr'), 'zh');
});

test('单位：公制显示不变；英制换算距离、海拔、速度与体重，体重可换回千克', () => {
  try {
    assert.equal(getUnits(), 'metric');
    assert.deepEqual([fmtDist(6698.8, 2), distUnit(), fmtDistU(6698.8), fmtEle(240.1), eleUnit(), fmtSpeed(31.26), speedUnit(), weightUnit()],
      ['6.70', 'km', '6.7 km', '240', 'm', '31.3', 'km/h', 'kg']);
    assert.equal(kgToDisplay(70), 70);
    assert.equal(displayToKg('70'), 70);
    assert.equal(distUnitMeters(), 1000);
    setUnits('imperial');
    assert.deepEqual([fmtDist(6698.8, 2), distUnit(), fmtDistU(6698.8), fmtEleU(240.1), fmtSpeed(32.19), speedUnit(), weightUnit()],
      ['4.16', 'mi', '4.2 mi', '788 ft', '20.0', 'mph', 'lb']);
    assert.equal(kgToDisplay(70), 154.3);
    assert.ok(Math.abs(displayToKg(154.3) - 70) < 0.02);
    assert.ok(Number.isNaN(displayToKg('abc')));
    assert.equal(setUnits('nonsense'), 'metric');
  } finally {
    setUnits('metric');
  }
});
