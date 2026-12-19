import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { RideMap, gradeColor } from '../js/map3d.js';
import { Profile } from '../js/profile.js';
import { Route } from '../js/ride.js';
import { routePersonalBests } from '../js/route-library-ui.js';
import { extendRoadPath, PolylineIndex, makeProjector, terrainBatches, tileCount, parseOsm, chaikin } from '../js/scene3d-geo.js';
import { setUnits } from '../js/units.js';

function route(grade = 2) {
  return new Route({
    id: String(grade),
    points: {
      fields: ['d', 'lat', 'lon', 'ele', 'grade'],
      data: [[0, 39, 116, 32, grade], [50, 39, 116.001, 33, -5], [100, 39, 116.002, 31, -5]],
    },
  });
}

test('路线库按方向与圈数区分个人最好，排除模拟和提前结束记录', () => {
  const best = routePersonalBests([
    { routeId: 'loop', elapsed: 800 },
    { routeId: 'loop', elapsed: 1200, extended: true, routeElapsed: 790 },
    { routeId: 'loop', elapsed: 200, partial: true },
    { routeId: 'loop', elapsed: 500, simulated: true },
    { routeId: 'loop', elapsed: 700, reversed: true },
    { routeId: 'loop@3', elapsed: 2250 },
    { routeId: 'loop@3', elapsed: 2310, reversed: true },
  ]);
  assert.equal(best('loop', 1, false), 790);
  assert.equal(best('loop', 1, true), 700);
  assert.equal(best('loop', 2, true), undefined);
  assert.equal(best('loop', 3, false), 2250);
  assert.equal(best('loop', 3, true), 2310);
});

function mockMap() {
  const sources = new Map(), layers = new Map();
  const marker = () => ({
    setLngLat(coords) { this.coords = coords; return this; },
    addTo() { this.shown = true; },
    remove() { this.shown = false; },
  });
  return Object.assign(Object.create(RideMap.prototype), {
    ready: Promise.resolve(), styleReady: false, marker: marker(), previewMarker: marker(),
    map: {
      isStyleLoaded: () => false, // 瓦片仍在下载
      getSource: id => sources.get(id),
      getLayer: id => layers.get(id),
      addLayer(layer) { layers.set(layer.id, layer); },
      addSource(id, source) { sources.set(id, { ...source, setData(data) { this.data = data; } }); },
      setPaintProperty(id, key, value) { layers.get(id).paint[key] = value; },
    },
  });
}

test('底图就绪前连续切线仅挂载最后一条，随后切线同步替换坡度颜色与已骑进度', async () => {
  const view = mockMap();
  const recent = route(11);
  await Promise.all([view.setRoute(route(1)), view.setRoute(recent)]);
  assert.equal(view.map.getSource('route'), undefined);
  view.styleReady = true;
  view.addRouteLayers();
  assert.equal(view.layerRoute, recent);
  const color = id => view.map.getLayer(id).paint['line-gradient'];
  assert.deepEqual(color('route-line'), ['step', ['line-progress'], gradeColor(11), 0.5, gradeColor(-5)]);
  view.map.setPaintProperty('route-done', 'line-gradient', view.doneGradient(0.6));
  const next = route(4);
  next.lon[2] += 0.01;
  await view.setRoute(next);
  assert.deepEqual(color('route-line'), ['step', ['line-progress'], gradeColor(4), 0.5, gradeColor(-5)]);
  assert.equal(view.map.getSource('route').data.geometry.coordinates[2][0], next.lon[2]);
  assert.equal(view.map.getSource('ends').data.features[1].geometry.coordinates[0], next.lon[2]);
  assert.deepEqual(color('route-done'), view.doneGradient(0));
});

test('剖面预览不移动骑手，换线自动隐藏标记', async () => {
  const view = mockMap();
  const r = route();
  await view.setRoute(r);
  view.setPreview(50);
  assert.deepEqual(view.previewMarker.coords, [r.lon[1], r.lat[1]]);
  assert.deepEqual(view.marker.coords, [r.lon[0], r.lat[0]]);
  assert.equal(view.previewMarker.shown, true);
  await view.setRoute(route(6));
  assert.equal(view.previewMarker.shown, false);
});

test('剖面绘制复用静态层，悬停离开时清除读数，切换单位和宽度会重建底图', (t) => {
  globalThis.ResizeObserver = class { observe() {} };
  globalThis.devicePixelRatio = 2;
  t.after(() => { delete globalThis.ResizeObserver; delete globalThis.devicePixelRatio; setUnits('metric'); });
  const handlers = {};
  const canvas = {
    ownerDocument: { createElement: () => ({ getContext: () => ({ setTransform() {} }) }) },
    clientWidth: 244, clientHeight: 88,
    getContext: () => new Proxy({}, { get: () => () => {} }),
    addEventListener: (name, fn) => { handlers[name] = fn; },
  };
  const tip = { offsetWidth: 110, style: {}, classList: { add() {}, remove() {} } };
  const preview = [];
  const profile = new Profile(canvas, tip, d => preview.push(d));
  const base = t.mock.method(profile, 'drawBase', () => {});
  profile.setRoute(route());
  profile.draw();
  handlers.pointermove({ offsetX: 136 });
  profile.draw();
  profile.setDist(4);
  profile.draw();
  assert.deepEqual(preview, [50]);
  assert.equal(base.mock.callCount(), 1);
  handlers.pointerleave();
  assert.deepEqual(preview, [50, null]);
  setUnits('imperial');
  profile.draw();
  assert.equal(base.mock.callCount(), 2);
  canvas.clientWidth = 344;
  profile.setDist(8);
  profile.draw();
  assert.equal(base.mock.callCount(), 3);
});

test('场景路床沿两端切向延伸，跳过重叠采样点并保留原始里程', () => {
  const path = { x: [0, 0, 20, 20], z: [0, 0, 0, 20], d: [0, 1, 20, 40] };
  const original = structuredClone(path);
  const extended = extendRoadPath(path);
  const index = new PolylineIndex(extended.x, extended.z, extended.d);
  assert.deepEqual(path, original);
  assert.equal(index.nearest(-8, 0, 1).d, -8);
  assert.equal(index.nearest(20, 26, 1).d, 46);
  assert.equal(index.nearest(10, 0, 1).d, 10.5);
});

test('相邻地形块共享同一张影像，保留负坐标块和路线顺序', () => {
  const projector = makeProjector(116.2, 39.9);
  const chunks = [-1, 0, 1, 2].map(cx => ({ cx, cz: 0, mesh: cx }));
  const groups = terrainBatches(chunks, projector, 256);
  assert.deepEqual(groups.map(g => g.meshes), [[-1], [0, 1, 2]]);
  const separate = chunks.map(c => terrainBatches([c], projector, 256)[0]);
  const tiles = list => list.reduce((n, g) => n + tileCount(g.range), 0);
  assert.ok(tiles(groups) < tiles(separate));
  for (const { range } of separate.slice(1)) {
    const union = groups[1].range;
    assert.equal(union.z, 17);
    assert.ok(union.x0 <= range.x0 && union.x1 >= range.x1 && union.y0 <= range.y0 && union.y1 >= range.y1);
  }
});

// Node 跟随应用的 importmap 解析 Three.js。只测试场景状态，无 WebGL 和外部图片请求。
async function loadScene() {
  const base = new URL('../index.html', import.meta.url);
  const { imports } = JSON.parse(readFileSync(base, 'utf8').match(/<script type="importmap">([^<]+)<\/script>/)[1]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(imports[specifier] ? new URL(imports[specifier], base).href : specifier, context);
    },
  });
  globalThis.document = { createElementNS: () => new EventTarget() };
  try { return (await import('../js/scene3d.js')).Scene3D; }
  finally { hooks.deregister(); delete globalThis.document; }
}

test('实景取消中断旧请求并释放未挂载资源，已完成场景可复用', async () => {
  const Scene3D = await loadScene();
  const scene = Object.create(Scene3D.prototype);
  const controller = new AbortController();
  let disposed = 0;
  Object.assign(scene, { buildToken: 1, abort: controller, worldTextures: [{ dispose() { disposed++; } }] });
  scene.cancelBuild();
  assert.equal(scene.buildToken, 2);
  assert.ok(controller.signal.aborted);
  assert.equal(disposed, 1);
  scene.ready = true;
  scene.cancelBuild();
  assert.equal(scene.ready, true);
  assert.equal(disposed, 1);
});

test('实景镜头沿最短方向复位', async () => {
  const Scene3D = await loadScene();
  const scene = Object.create(Scene3D.prototype);
  scene.view = { yaw: 5 * Math.PI + 0.2, pitch: 0.9, dist: 42 };
  scene.resetCamera();
  assert.ok(Math.abs(scene.resetFrom.yaw) < Math.PI);
  scene.resetFrom.start -= 500;
  scene.updateView();
  assert.equal(scene.resetFrom, null);
  assert.equal(Math.abs(scene.view.yaw), 0);
  assert.ok(Math.abs(scene.view.pitch - 0.17) < 1e-9);
  assert.equal(scene.view.dist, 6.5);
});

test('戒台寺起点平行车道和右侧支路的每个近景三角形都贴合地形', async () => {
  const Scene3D = await loadScene();
  const scene = Object.create(Scene3D.prototype);
  scene.tex = { road: { map: null, alpha: null }, ground: { rockN: null } };
  scene.water = { lakes: [] };
  const load = file => JSON.parse(readFileSync(new URL(`../../routes/jietaisi/${file}.json`, import.meta.url), 'utf8'));
  const r = new Route(load('route'));
  const proj = makeProjector((Math.min(...r.lon) + Math.max(...r.lon)) / 2, (Math.min(...r.lat) + Math.max(...r.lat)) / 2);
  const pts = r.lon.map((lon, i) => proj.toLocal(lon, r.lat[i]));
  const path = extendRoadPath(chaikin(pts.map(p => p[0]), pts.map(p => p[1]), r.d, 3));
  const index = new PolylineIndex(path.x, path.z, path.d);
  const [x0, z0] = pts[0];
  const roads = parseOsm(load('osm3d')).roads.filter(road => road.line.some(p => {
    const [x, z] = proj.toLocal(p.lon, p.lat);
    return Math.hypot(x - x0, z - z0) < 12;
  }));
  // 实际随包路网，叠加有起伏的模拟地形。按渲染网格的同一条对角线计算真实表面。
  const heightAt = (x, z) => Math.sin(x / 6) + Math.cos(z / 4) + 3;
  const group = scene.buildOsm({ roads, buildings: [] }, {
    proj, index, heightAt, demLocal: heightAt, ground: heightAt, inChunks: () => true,
  });
  const geo = group.children[0].geometry;
  const pos = geo.attributes.position, ids = geo.index.array;
  let left = 0, right = 0;
  for (let i = 0; i < ids.length; i += 3) {
    const [a, b, c] = ids.subarray(i, i + 3);
    const x = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3;
    const z = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3;
    if (Math.hypot(x - x0, z - z0) > 18) continue;
    if ((x - x0) * (pts[1][1] - z0) > (z - z0) * (pts[1][0] - x0)) left++;
    else right++;
    const gx = Math.floor(x / 4) * 4, gz = Math.floor(z / 4) * 4;
    const u = (x - gx) / 4, v = (z - gz) / 4;
    const h = u + v <= 1
      ? (1 - u - v) * heightAt(gx, gz) + u * heightAt(gx + 4, gz) + v * heightAt(gx, gz + 4)
      : (u + v - 1) * heightAt(gx + 4, gz + 4) + (1 - u) * heightAt(gx, gz + 4) + (1 - v) * heightAt(gx + 4, gz);
    const y = (pos.getY(a) + pos.getY(b) + pos.getY(c)) / 3;
    assert.ok(Math.abs(y - h - 0.004) < 0.0001);
  }
  assert.ok(left > 0 && right > 0);
});

test('起点前后轮分别落在平坦延长线和上坡路面', async () => {
  const Scene3D = await loadScene();
  const scene = Object.create(Scene3D.prototype);
  scene.route = route();
  scene.path = { x: [0, 0], z: [0, 100], d: [0, 100] };
  scene.roadHAt = d => d * 0.08;
  const { y, slope } = scene.poseAt(0);
  const crown = 0.004 + 0.032 * (1 - (1.75 / 3.72) ** 2);
  assert.ok(Math.abs(y - 0.42 * Math.tan(slope) - crown) < 1e-6);
  assert.ok(Math.abs(y + 0.58 * Math.tan(slope) - crown - scene.roadHAt(0.58)) < 1e-6);
});
