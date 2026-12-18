// 3D 实景纯几何与数据处理单测。运行：node --test app/test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeProjector, mercPx, tileRange, tileCount, pickZoom, decodeTerrarium, DemMosaic, visualRoadProfile, chaikin,
  bisect, PolylineIndex, blendGround, ROAD_HALF_W, classifyVegetation, buildingHeight, joinRings, parseOsm, highwayWidth, overpassQuery,
  pointInRing, prepareWater, isNearlyRectangular, singleLapRoute, waterLevelFromShore,
} from '../js/scene3d-geo.js';

test('局部投影：往返误差小于 1 cm，东为 +x、北为 -z', () => {
  const p = makeProjector(116.09, 39.88);
  const [x, z] = p.toLocal(116.1, 39.89);
  assert.ok(x > 800 && x < 900, `x=${x}`);
  assert.ok(z < -1100 && z > -1120, `z=${z}`);
  const [lon, lat] = p.toLonLat(x, z);
  assert.ok(Math.abs(lon - 116.1) < 1e-7 && Math.abs(lat - 39.89) < 1e-7);
});

test('瓦片范围与缩放选择：在瓦片预算内取最高级别', () => {
  const bbox = [116.07, 39.86, 116.11, 39.90];
  const z = pickZoom(bbox, { maxZ: 17, maxTiles: 260 });
  assert.ok(tileCount(tileRange(bbox, z)) <= 260);
  assert.ok(tileCount(tileRange(bbox, z + 1)) > 260 || z === 17);
  const [gx, gy] = mercPx(0, 0, 0);
  assert.equal(gx, 128); assert.ok(Math.abs(gy - 128) < 1e-9);
});

test('Terrarium 解码与 DEM 双线性采样，坏点取邻值', () => {
  const rgba = new Uint8ClampedArray([128, 100, 0, 255]); // 32768+100-32768 = 100 m
  assert.equal(decodeTerrarium(rgba)[0], 100);
  const range = { z: 1, x0: 0, y0: 0, x1: 0, y1: 0 };
  const h = new Float32Array(256 * 256).fill(50);
  h[10] = -32768;
  const dem = new DemMosaic(range, h);
  assert.equal(dem.px(10, 0), 50);
  assert.ok(Math.abs(dem.sample(10, 10) - 50) < 1e-6);
});

test('画面路面高度：保留路线坡度，只吸收与 DEM 的大尺度偏差', () => {
  const d = Array.from({ length: 200 }, (_, i) => i * 10);
  const ele = d.map((x) => x * 0.05); // 5% 坡
  const dem = ele.map((e) => e + 16); // DEM 整体高 16 m
  const v = visualRoadProfile(d, ele, dem);
  assert.ok(Math.abs(v[100] - (ele[100] + 16)) < 0.01);
  assert.ok(Math.abs((v[120] - v[80]) / 400 - 0.05) < 1e-6);
});

test('Chaikin 平滑保留端点并按比例插值沿线距离', () => {
  const r = chaikin([0, 10, 10], [0, 0, 10], [0, 10, 20], 1);
  assert.deepEqual([r.x[0], r.z[0], r.d[0]], [0, 0, 0]);
  assert.deepEqual([r.x.at(-1), r.z.at(-1), r.d.at(-1)], [10, 10, 20]);
  assert.equal(r.x.length, 6);
  assert.equal(bisect([0, 1, 2, 3], 2.5), 2);
});

test('折线最近点：距离、沿线距离与 NaN 分隔', () => {
  const idx = new PolylineIndex([0, 100, NaN, 0, 100], [0, 0, NaN, 50, 50], [0, 100, NaN, 7, 7]);
  const n = idx.nearest(30, 4, 20);
  assert.ok(Math.abs(n.dist - 4) < 1e-9 && Math.abs(n.d - 30) < 1e-9);
  assert.ok(Math.abs(n.x - 30) < 1e-9 && Math.abs(n.z) < 1e-9);
  assert.equal(idx.nearest(30, 25, 10), null); // 两条线之间的“跨线段”不应存在
  assert.equal(idx.nearest(50, 47, 10).d, 7);
});

test('路肩过渡：路面平整，28 m 外回到原始地形', () => {
  assert.equal(blendGround(120, 100, 2), 100);
  assert.equal(blendGround(120, 100, ROAD_HALF_W + 1), 100);
  assert.equal(blendGround(120, 100, 40), 120);
  const mid = blendGround(120, 100, 15);
  assert.ok(mid > 100 && mid < 120);
});

test('按卫星影像颜色判断植被', () => {
  assert.equal(classifyVegetation(200, 200, 200), 0); // 灰白路面/房顶
  assert.equal(classifyVegetation(5, 5, 5), 0); // 阴影
  assert.equal(classifyVegetation(70, 95, 55), 1); // 阔叶林
  assert.equal(classifyVegetation(40, 55, 45), 2); // 深色针叶
});

test('OSM：建筑高度、道路宽度、多边形关系拼环与分类', () => {
  assert.equal(buildingHeight({ 'building:levels': '6' }), 19);
  assert.equal(buildingHeight({ height: '12' }), 12);
  assert.equal(buildingHeight({ building: 'house' }), 4.5);
  assert.equal(highwayWidth('tertiary_link'), 7);
  const A = { lat: 0, lon: 0 }, B = { lat: 0, lon: 1 }, C = { lat: 1, lon: 1 }, D = { lat: 1, lon: 0 };
  const rings = joinRings([[A, B], [C, B], [C, D, A]]);
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 5);
  const osm = parseOsm({ elements: [
    { type: 'way', tags: { building: 'yes' }, geometry: [A, B, C, A] },
    { type: 'way', tags: { highway: 'residential' }, geometry: [A, C] },
    { type: 'relation', tags: { natural: 'water' }, members: [{ type: 'way', role: 'outer', geometry: [A, B, C] }, { type: 'way', role: 'outer', geometry: [C, D, A] }] },
  ] });
  assert.equal(osm.buildings.length, 1);
  assert.deepEqual(osm.buildings[0].holes, []);
  assert.equal(osm.roads[0].width, 5);
  assert.equal(osm.water.length, 1);
  assert.deepEqual(osm.water[0].holes, []);
  assert.match(overpassQuery([116, 39, 117, 40]), /\(39\.00000,116\.00000,40\.00000,117\.00000\)/);
});

test('DemMosaic 缺瓦片修复：整块 256×256 坏瓦片与全空栅格均不产生 -32768 深坑', () => {
  // 2×2 瓦片拼接（512×512），右上整块 256×256 缺失（-32768），其余为 120..240 m
  const range = { z: 2, x0: 0, y0: 0, x1: 1, y1: 1 };
  const w = 512, h = 512;
  const raw = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      raw[y * w + x] = (x >= 256 && y < 256) ? -32768 : 120 + (x / w) * 60 + (y / h) * 60;
    }
  }
  const snapshot = raw[300]; // 验证不原地污染输入数组
  const dem = new DemMosaic(range, raw);
  assert.equal(raw[300], snapshot);
  // 缺失瓦片中心、角点与任意经纬度采样均处于合理海拔区间
  for (const [ix, iy] of [[256, 0], [380, 120], [511, 0], [511, 255]]) {
    const v = dem.px(ix, iy);
    assert.ok(v > 100 && v < 260, `px(${ix},${iy})=${v}`);
  }
  const s = dem.sample(90, 45); // 落在右上象限（x>=256, y<256）
  assert.ok(Number.isFinite(s) && s > 100 && s < 260, `sample=${s}`);

  // 3 块瓦片全缺（仅右下有效）也能两轮传播填满左上角
  const cornerOnly = new Float32Array(w * h).fill(-32768);
  for (let y = 256; y < 512; y++) for (let x = 256; x < 512; x++) cornerOnly[y * w + x] = 88;
  const demCorner = new DemMosaic(range, cornerOnly);
  assert.ok(Math.abs(demCorner.px(10, 10) - 88) < 1e-5);

  // 全部无效时回退为 0
  const allBad = new DemMosaic({ z: 0, x0: 0, y0: 0, x1: 0, y1: 0 }, new Float32Array(256 * 256).fill(-32768));
  assert.equal(allBad.px(128, 128), 0);
  assert.equal(allBad.sample(0, 0), 0);
});

test('发卡弯多趟路线融合：nearestBlend 在路基锁定本段高程、在山坡中线平滑无断崖', () => {
  // 模拟山坡上下两条平行发卡弯折返段：下段 z=0 (d:0..100, 海拔 100 m)，远端掉头后上段 z=16 (d:300..400, 海拔 116 m)
  const xs = [], zs = [], ds = [];
  for (let i = 0; i <= 20; i++) { xs.push(i * 5); zs.push(0); ds.push(i * 5); }
  xs.push(200, 200); zs.push(0, 16); ds.push(200, 216);
  for (let i = 0; i <= 20; i++) { xs.push(100 - i * 5); zs.push(16); ds.push(300 + i * 5); }
  const idx = new PolylineIndex(xs, zs, ds);
  const roadHAt = (d) => (d < 150 ? 100 : 116);

  // 单趟场景（远离上段 z=-10，maxR=24 只命中下段）
  const one = idx.nearestBlend(50, -10, 24, roadHAt);
  assert.ok(one && Math.abs(one.dist - 10) < 1e-6);
  assert.equal(one.roadH, 100);
  assert.equal(blendGround(130, one.roadH, one.dist, one.blendW), blendGround(130, 100, 10));

  // 下段路基上（z=1.5 <= ROAD_HALF_W=3.5）：下段权重占绝对主导 (>98%)
  const onLower = idx.nearestBlend(50, 1.5, 32, roadHAt);
  assert.ok(onLower.roadH < 100 + 16 * 0.02, `onLower.roadH=${onLower.roadH}`);
  assert.equal(onLower.blendW, 1);
  assert.equal(blendGround(140, onLower.roadH, onLower.dist, onLower.blendW), onLower.roadH);

  // 上段路基上（z=14.5，距上段 1.5 m <= ROAD_HALF_W）：上段权重占绝对主导 (>98%)
  const onUpper = idx.nearestBlend(50, 14.5, 32, roadHAt);
  assert.ok(onUpper.roadH > 116 - 16 * 0.02, `onUpper.roadH=${onUpper.roadH}`);

  // 两段正中间山坡中线两侧（z=7.99 vs z=8.01）：跨越 Voronoi 边界高差连续、零断崖
  const midA = idx.nearestBlend(50, 7.99, 32, roadHAt);
  const midB = idx.nearestBlend(50, 8.01, 32, roadHAt);
  assert.ok(Math.abs(midA.roadH - 108) < 0.2 && Math.abs(midB.roadH - 108) < 0.2);
  assert.ok(Math.abs(midB.roadH - midA.roadH) < 0.1, `cliff=${Math.abs(midB.roadH - midA.roadH)}`);

  // 超出半径返回 null
  assert.equal(idx.nearestBlend(50, -50, 28, roadHAt), null);
});

test('OSM inner 镂空环、pointInRing 与近似矩形屋脊主轴识别', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(pointInRing(5, 5, sq), true);
  assert.equal(pointInRing(15, 5, sq), false);

  // 带内院的回字形建筑与带湖心岛的水域 relation
  const outer = [
    { lat: 0, lon: 0 }, { lat: 0, lon: 10 }, { lat: 10, lon: 10 }, { lat: 10, lon: 0 }, { lat: 0, lon: 0 },
  ];
  const innerA = [{ lat: 3, lon: 3 }, { lat: 3, lon: 7 }, { lat: 7, lon: 7 }];
  const innerB = [{ lat: 7, lon: 7 }, { lat: 7, lon: 3 }, { lat: 3, lon: 3 }];
  const outsideHole = [
    { lat: 20, lon: 20 }, { lat: 20, lon: 22 }, { lat: 22, lon: 22 }, { lat: 22, lon: 20 }, { lat: 20, lon: 20 },
  ];
  const osm = parseOsm({
    elements: [
      {
        type: 'relation',
        tags: { building: 'apartments' },
        members: [
          { type: 'way', role: 'outer', geometry: outer },
          { type: 'way', role: 'inner', geometry: innerA },
          { type: 'way', role: 'inner', geometry: innerB },
          { type: 'way', role: 'inner', geometry: outsideHole },
        ],
      },
      {
        type: 'relation',
        tags: { natural: 'water' },
        members: [
          { type: 'way', role: 'outer', geometry: outer },
          { type: 'way', role: 'inner', geometry: [...innerA, ...innerB.slice(1)] },
        ],
      },
    ],
  });
  assert.equal(osm.buildings.length, 1);
  assert.equal(osm.buildings[0].holes.length, 1);
  assert.equal(osm.buildings[0].holes[0].length, 5);
  assert.equal(osm.water.length, 1);
  assert.equal(osm.water[0].holes.length, 1);

  // 旋转 37° 的 20 m × 8 m 矩形建筑：rectangular=true，u 恒为长轴 (20 m)，v 为短跨 (8 m)
  const ang = 37 * (Math.PI / 180), ca = Math.cos(ang), sa = Math.sin(ang);
  const cx0 = 35, cz0 = -20;
  // 按 (x, -z) 逆时针给出四个角点，有向面积应为 +160
  const localCorners = [[-10, 4], [10, 4], [10, -4], [-10, -4]];
  const rectPts = localCorners.map(([u, v]) => [cx0 + u * ca - v * sa, cz0 + u * sa + v * ca]);
  const r = isNearlyRectangular(rectPts);
  assert.equal(r.rectangular, true);
  assert.ok(Math.abs(r.area - 160) < 1e-6, `area=${r.area}`);
  assert.ok(Math.abs(r.obb.cx - cx0) < 1e-6 && Math.abs(r.obb.cz - cz0) < 1e-6);
  const uSpan = r.obb.u1 - r.obb.u0, vSpan = r.obb.v1 - r.obb.v0;
  assert.ok(uSpan >= vSpan && Math.abs(uSpan - 20) < 1e-6 && Math.abs(vSpan - 8) < 1e-6, `u=${uSpan}, v=${vSpan}`);
  assert.ok(Math.abs(Math.abs(r.obb.ux * ca + r.obb.uz * sa) - 1) < 1e-6);

  // 窄边较长、即初始主轴落在 v 时的 6 m × 18 m 矩形，仍保证 u 为 18 m 长轴
  const tallPts = [[0, 0], [6, 0], [6, -18], [0, -18]];
  const rt = isNearlyRectangular(tallPts);
  assert.equal(rt.rectangular, true);
  assert.ok(Math.abs((rt.obb.u1 - rt.obb.u0) - 18) < 1e-6 && Math.abs((rt.obb.v1 - rt.obb.v0) - 6) < 1e-6);

  // 细薄 L 形建筑：占空比明显低于 0.78，不应判为矩形
  const lShape = [[0, 0], [20, 0], [20, -4], [4, -4], [4, -20], [0, -20]];
  const rl = isNearlyRectangular(lShape);
  assert.equal(rl.rectangular, false);
});

test('多圈路线单圈截取 singleLapRoute 与水库岸线分位水位 waterLevelFromShore', () => {
  // 单圈 4 个点（3 段，长 300 m），拼成 3 圈共 3*3+1 = 10 个点
  const multi = {
    json: { laps: 3 },
    lon: [0, 1, 2, 0, 1, 2, 0, 1, 2, 0],
    lat: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    ele: [10, 20, 15, 10, 20, 15, 10, 20, 15, 10],
    d: [0, 100, 200, 300, 400, 500, 600, 700, 800, 900],
    length: 900,
  };
  const one = singleLapRoute(multi);
  assert.equal(one.singleLap, true);
  assert.equal(one.d.length, 4);
  assert.equal(one.length, 300);
  assert.deepEqual(one.d, [0, 100, 200, 300]);

  const single = singleLapRoute({ json: { laps: 1 }, lon: [0, 1], lat: [0, 1], ele: [5, 6], d: [0, 50], length: 50 });
  assert.equal(single.singleLap, false);
  assert.equal(single.length, 50);

  // 岸线大部分在 185~192 m，大坝下游混入 1 个 120 m 低点时，20% 分位保持在正常水位
  assert.equal(waterLevelFromShore([]), 0);
  assert.equal(waterLevelFromShore([NaN, Infinity]), 0);
  const shore = [120, 185, 186, 186.5, 187, 188, 189, 190, 191, 192];
  assert.equal(waterLevelFromShore(shore), 185);
});

test('水域不长树草，保留岛屿与岸边矮植被，小池塘不清空周边树林', () => {
  const ring = (a, b) => [[a, a], [a, b], [b, b], [b, a], [a, a]].map(([lon, lat]) => ({ lon, lat }));
  const { exclude, bed } = prepareWater([
    { ring: ring(0, 800), holes: [ring(300, 400)] },
    { ring: ring(1200, 1220) },
  ], { toLocal: (lon, lat) => [lon, lat] }, () => 10);
  assert.equal(bed(50, 50, 21), 9.5);
  assert.equal(bed(50, 50, 4), 4);
  assert.equal(bed(350, 350, 21), 21);
  assert.equal(bed(-5, 100, 21), 21);
  assert.equal(exclude(50, 50), true);
  assert.equal(exclude(50, 50, true), true);
  assert.equal(exclude(350, 350, true), false);
  assert.equal(exclude(-5, 100), false);
  assert.equal(exclude(-5, 100, true), true);
  assert.equal(exclude(-100, 100, true), false);
  assert.equal(exclude(1210, 1210), true);
  assert.equal(exclude(1195, 1210, true), false);
});
