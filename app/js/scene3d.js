// 3D 实景（L1）：按真实地图程序化生成第三人称骑行场景。
// 数据：Terrarium DEM 地形 + Esri 卫星影像 + 路线轨迹压出的路面 + OSM 建筑/道路/水面（预置路线随包，导入路线在线查询）
// + 按卫星影像绿地分布种树、种草，树草颜色取自影像。
// 画面：物理天空 + 天空环境光（IBL）+ 跟随骑手的阴影 + 地形环境光遮蔽（按 DEM 预计算）+ 坡度材质 + 风动草木。
// 路面坡度沿用路线校准后的海拔（与骑行台阻力一致），只叠加与 DEM 的大尺度偏差让路面贴合地形。
import * as THREE from '../vendor/three/three.module.js';
import { installHeightFog, createSky, sampleHorizonColor, createClouds, createPost } from './scene3d-post.js';
import { GrassField } from './scene3d-grass.js';
import { ezTreeVariants } from './scene3d-trees.js';
import { defaultTileCache } from './tile-cache.js';
import { t } from './i18n.js';
import {
  makeProjector, mercPx, tileRange, tileCount, terrainBatches, pickZoom, decodeTerrarium, DemMosaic, visualRoadProfile,
  chaikin, extendRoadPath, bisect, PolylineIndex, blendGround, drapeSideRoad, ROAD_HALF_W, classifyVegetation, mulberry32, buildingHeight,
  overpassQuery, parseOsm, smoothstep, pointInRing, prepareWater, isNearlyRectangular, singleLapRoute,
} from './scene3d-geo.js';
import { groundTextures, roadTextures, leafCardTexture, barkTexture, facadeTexture, ruralFacadeTexture, roofTileTexture, curveSignTexture } from './scene3d-textures.js';
import { treeVariants, farTreeGeometry, shrubGeometry, guardrailBeamGeometry, buildRider } from './scene3d-models.js';

const SAT_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
// 公共 Overpass 实例经常满载，只在导入路线（无随包 osm3d.json）时使用；只发送路线外框坐标
const OVERPASS_URLS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const ROUTES_BASE = '../routes/';
const CHUNK = 256; // 路线附近高精度地形块边长（米），须为 CHUNK_STEP 的整数倍
const CHUNK_STEP = 4; // 高精度地形网格间距（米）
const OUTER_PAD = 7000; // 远景地形外扩（米）
const INNER_PAD = 450; // 高清影像、OSM、树木外扩（米）
const RIDE_OFFSET = 1.75; // 骑手靠右行驶，离中线（米）
const ROAD_EDGE = ROAD_HALF_W + 0.22;
const roadCrown = (offset) => 0.004 + 0.032 * (1 - (offset / ROAD_EDGE) ** 2);
const TREE_BUCKET = 300; // 树木分桶（米），按桶做视锥剔除与远近细节切换
const TREE_NEAR = 480; // 叶片卡片树的可见距离（米），更远用低模
const EZ_R = 102; // 骑手周围这个半径内用 ez-tree 真实树种模型，外沿 14 m 与多簇卡片树平滑交接
const EZ_FADE = 14; // 近景树与中景卡片树的交叉渐变带宽（米）
const EZ_MOVE = 5; // 骑手移动超过这个距离（米）刷新一次近景树
const SHADOW_HALF = 75; // 阴影覆盖半径（米），提高路面树影与车轮阴影锐度
const DEFAULT_VIEW = { yaw: 0, pitch: 0.17, dist: 6.5 };
const SUN = { elevation: 34, azimuth: 208 }; // 度；方位角从正北顺时针

const expandUrl = (tpl, z, x, y) => tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
const yieldUI = () => new Promise((r) => setTimeout(r, 0));
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
/**
 * 植被颜色：色相取植被基准色并随机轻微偏移（黄绿到蓝绿），明暗取卫星影像相对亮度。
 * 冬季影像普遍偏灰，直接用作颜色会让树草发灰，只借它的明暗与区域差异。
 */
function foliageColor(c, base, rnd) {
  const lum = (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
  const k = Math.max(0.65, Math.min(1.45, 0.55 + lum * 2.2));
  const hsl = {};
  base.getHSL(hsl);
  return new THREE.Color().setHSL(hsl.h + (rnd() - 0.5) * 0.06, Math.min(1, hsl.s * (0.85 + rnd() * 0.3)), hsl.l).multiplyScalar(k);
}
const linColor = (c, k = 1) => new THREE.Color(srgbToLinear(c[0] / 255) * k, srgbToLinear(c[1] / 255) * k, srgbToLinear(c[2] / 255) * k);

function expandBbox([w, s, e, n], meters) {
  const lat = (s + n) / 2;
  const dLat = meters / 111320, dLon = meters / (111320 * Math.cos((lat * Math.PI) / 180));
  return [w - dLon, s - dLat, e + dLon, n + dLat];
}

async function pool(items, n, fn, signal) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !signal?.aborted) { const k = i++; await fn(items[k], k); }
  }));
}

/** 按瓦片区间拼接一张画布；失败的瓦片留底色并计数 */
async function mosaic(range, tpl, { fill = '#4b5a3c', signal, onTile } = {}) {
  const cols = range.x1 - range.x0 + 1, rows = range.y1 - range.y0 + 1;
  const canvas = document.createElement('canvas');
  canvas.width = cols * 256; canvas.height = rows * 256;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = fill; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const jobs = [];
  for (let y = range.y0; y <= range.y1; y++) for (let x = range.x0; x <= range.x1; x++) jobs.push([x, y]);
  let failed = 0;
  await pool(jobs, 8, async ([x, y]) => {
    if (signal?.aborted) return;
    try {
      const res = await defaultTileCache.fetchAndCacheTile(expandUrl(tpl, range.z, x, y), { signal });
      if (signal?.aborted) return;
      const bmp = await createImageBitmap(new Blob([res.bytes], { type: res.contentType || 'image/png' }));
      ctx.drawImage(bmp, (x - range.x0) * 256, (y - range.y0) * 256);
      bmp.close();
    } catch { failed++; }
    if (!signal?.aborted) onTile?.();
  }, signal);
  return { canvas, ctx, failed, total: jobs.length };
}

/**
 * 风动：叶片在顶点着色器里按实例位置与高度摆动。
 * cull（可选，共享 uniform：x, z, 半径）：该圆内的实例收成一点——近处已由 ez-tree 模型替代。
 */
function addWind(mat, { amp, freq, heightScale, cull = null }) {
  const uniforms = { uTime: { value: 0 } };
  mat.onBeforeCompile = (sh) => {
    // 叶片是双面卡片，避免背面法线翻转带来的明暗跳变及逐叶天空反光。
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal *= faceDirection;')
      .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\nmaterial.specularColor = material.specularColorBlended = vec3(0.0); material.specularF90 = 0.0;');
    sh.uniforms.uTime = uniforms.uTime;
    if (cull) sh.uniforms.uCull = cull;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>\nuniform float uTime;${cull ? '\nuniform vec3 uCull;' : ''}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec3 ip = instanceMatrix[3].xyz;
        #else
          vec3 ip = vec3(0.0);
        #endif
        ${cull ? `float cullW = uCull.z > 0.0 ? smoothstep(uCull.z - ${EZ_FADE.toFixed(1)}, uCull.z, distance(ip.xz, uCull.xy)) : 1.0;\n        transformed *= cullW;` : ''}
        float hw = clamp(position.y * ${heightScale.toFixed(3)}, 0.0, 1.5);
        float ph = ip.x * 0.21 + ip.z * 0.17;
        transformed.x += (sin(uTime * ${freq.toFixed(2)} + ph) + 0.35 * sin(uTime * ${(freq * 2.7).toFixed(2)} + ph * 3.1)) * ${amp.toFixed(3)} * hw;
        transformed.z += cos(uTime * ${(freq * 0.8).toFixed(2)} + ph * 1.3) * ${(amp * 0.7).toFixed(3)} * hw;`);
  };
  mat.customProgramCacheKey = () => `wind-${amp}-${freq}-${heightScale}-${cull ? 'cull2' : ''}`;
  return uniforms;
}

/** 平滑收起近处实例（卡片树树干在过渡带内渐入） */
function addCull(mat, cull) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uCull = cull;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uCull;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          float cullW = uCull.z > 0.0 ? smoothstep(uCull.z - ${EZ_FADE.toFixed(1)}, uCull.z, distance(instanceMatrix[3].xz, uCull.xy)) : 1.0;
          transformed *= cullW;
        #endif`);
  };
  mat.customProgramCacheKey = () => 'velorealm-cull2';
}

/**
 * 地形材质：卫星影像为底色，近处按坡度与植被混入草、土、岩石、碎石路肩细节，乘预计算的环境光遮蔽。
 * 细节纹理归一到均值约 1，只调制亮度并带一点色相，颜色仍以卫星影像为准；
 * 陡坡（路堑、山崖）用三平面映射的岩石，亮度向卫星影像靠拢；路肩按 aVerge 混入碎石。
 * aSun 为预计算的山体遮阴（沿太阳方向在 DEM 上步进），只削弱直射光，天空光照常保留。
 * 卫星影像本身已含拍摄时的光影且饱和度偏高，整体略降饱和，避免与实时光照叠加后发艳。
 */
function terrainMaterial({ satO, satI, gt }) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.97, metalness: 0 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, {
      satO: { value: satO }, satI: { value: satI },
      tGrass: { value: gt.grass }, tDirt: { value: gt.dirt }, tGravel: { value: gt.gravel }, tRock: { value: gt.rock },
    });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec2 uvO; attribute vec2 uvI; attribute float aAO; attribute float aVerge; attribute float aSun;
        varying vec2 vUvO; varying vec2 vUvI; varying float vAO; varying float vVerge; varying float vSun; varying vec3 vWPos; varying vec3 vWN;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vUvO = uvO; vUvI = uvI; vAO = aAO; vVerge = aVerge; vSun = aSun;
        vWPos = (modelMatrix * vec4(position, 1.0)).xyz; vWN = normalize(mat3(modelMatrix) * normal);`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D satO; uniform sampler2D satI; uniform sampler2D tGrass; uniform sampler2D tDirt; uniform sampler2D tGravel; uniform sampler2D tRock;
        varying vec2 vUvO; varying vec2 vUvI; varying float vAO; varying float vVerge; varying float vSun; varying vec3 vWPos; varying vec3 vWN;
        float lumOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
        vec3 triplanar(sampler2D t, vec3 p, vec3 n, float s) {
          vec3 w = pow(abs(n), vec3(4.0)); w /= (w.x + w.y + w.z);
          return texture2D(t, p.zy / s).rgb * w.x + texture2D(t, p.xz / s).rgb * w.y + texture2D(t, p.xy / s).rgb * w.z;
        }`)
      .replace('#include <map_fragment>', `
        vec3 sat = texture2D(satO, vUvO).rgb;
        if (all(greaterThan(vUvI, vec2(0.002))) && all(lessThan(vUvI, vec2(0.998)))) sat = texture2D(satI, vUvI).rgb;
        float dist = length(vWPos - cameraPosition);
        float nearW = 1.0 - smoothstep(160.0, 900.0, dist);
        float satL = max(lumOf(sat), 0.004);
        float veg = clamp((sat.g - max(sat.r * 0.9, sat.b)) * 30.0 + 0.45, 0.0, 1.0);
        vec3 grass = texture2D(tGrass, vWPos.xz / 2.6).rgb * texture2D(tGrass, vWPos.xz / 17.0).rgb * 25.0;
        vec3 dirt = texture2D(tDirt, vWPos.xz / 3.4).rgb * 5.3;
        vec3 det = mix(dirt, grass, veg);
        vec3 col = sat * mix(vec3(1.0), mix(vec3(lumOf(det)), det, 0.25), nearW);
        float slope = 1.0 - clamp(vWN.y, 0.0, 1.0);
        float rn = texture2D(tDirt, vWPos.xz / 23.0).r;
        float rockW = smoothstep(0.24, 0.42, slope + (rn - 0.2) * 0.18);
        vec3 rock = triplanar(tRock, vWPos, vWN, 7.0);
        rock = rock / max(lumOf(rock), 0.01) * mix(satL * 1.1, 0.12, 0.35);
        col = mix(col, rock, rockW);
        vec3 gravel = texture2D(tGravel, vWPos.xz / 1.6).rgb;
        col = mix(col, gravel * 0.62, vVerge * 0.9);
        col = mix(vec3(lumOf(col)), col, 0.8);
        col *= mix(0.42, 1.0, vAO);
        diffuseColor.rgb *= col;`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= vSun; reflectedLight.directSpecular *= vSun;`);
  };
  mat.customProgramCacheKey = () => 'velorealm-terrain-v3';
  return mat;
}

export class Scene3D extends EventTarget {
  constructor(container) {
    super();
    this.container = container;
    installHeightFog();
    // 抗锯齿与色调映射交给后处理（多重采样渲染目标 + ACES），默认帧缓冲不再做
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance', stencil: false }));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NoToneMapping;
    r.toneMappingExposure = 0.80;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(r.domElement);
    this.camera = new THREE.PerspectiveCamera(52, 1, 0.3, 60000);
    this.scene = new THREE.Scene();
    this.fogColor = new THREE.Color('#b4c3d2');
    this.scene.fog = new THREE.FogExp2(this.fogColor, 0.00017);
    this.time = 0;
    this.winds = [];
    this.treeBuckets = [];
    this.buildToken = 0;
    this.ready = false;
    this.view = { ...DEFAULT_VIEW };
    this.camPos = null; this.camYaw = null;
    this.ghostDist = null;
    this.perf = { acc: 0, n: 0, level: 0 };
    this.tex = {
      ground: groundTextures(), road: roadTextures(),
      leaf: [leafCardTexture(3), leafCardTexture(4, true)], bark: barkTexture(), facade: facadeTexture(), rural: ruralFacadeTexture(), roofTile: roofTileTexture(),
      signL: curveSignTexture(-1), signR: curveSignTexture(1),
    };
    this.setupSky();
    this.post = createPost(r, this.scene, this.camera);
    this.bindInput();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
  }

  /**
   * 物理天空 + 以天空生成的环境光照；太阳方向与平行光一致。
   * 雾色取同一天空在地平线附近的平均颜色，远山自然融进天空；云层为程序化积云。
   */
  setupSky() {
    const { sky, sunDir } = createSky(SUN);
    this.sky = sky;
    this.sunDir = sunDir;
    this.scene.add(sky);
    this.fogColor.copy(sampleHorizonColor(this.renderer, sky, sunDir));
    this.scene.fog.color.copy(this.fogColor);
    this.clouds = createClouds({ sunDir, horizon: this.fogColor });
    this.scene.add(this.clouds.mesh);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envScene = new THREE.Scene();
    const { sky: sky2 } = createSky(SUN);
    sky2.scale.setScalar(1000);
    for (const k of Object.keys(sky.material.uniforms)) sky2.material.uniforms[k].value = sky.material.uniforms[k].value;
    if (sky2.material.uniforms.showSunDisc) sky2.material.uniforms.showSunDisc.value = 0;
    envScene.add(sky2);
    this.envRT = pmrem.fromScene(envScene, 0, 0.1, 2000);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.50;
    pmrem.dispose();
    this.hemi = new THREE.HemisphereLight('#d6e6fa', '#6b6150', 0.52);
    const sun = (this.sun = new THREE.DirectionalLight('#fff3de', 3.05));
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    const sc = sun.shadow.camera;
    sc.left = -SHADOW_HALF; sc.right = SHADOW_HALF; sc.top = SHADOW_HALF; sc.bottom = -SHADOW_HALF; sc.near = 10; sc.far = 900;
    sun.shadow.bias = -0.00018;
    sun.shadow.normalBias = 0.06;
    this.scene.add(this.hemi, sun, sun.target);
  }

  bindInput() {
    const el = this.renderer.domElement;
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      this.resetFrom = null;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (drag?.id !== e.pointerId) return;
      this.view.yaw -= (e.clientX - drag.x) * 0.006;
      this.view.pitch = Math.max(-0.08, Math.min(1.35, this.view.pitch + (e.clientY - drag.y) * 0.004));
      drag.x = e.clientX;
      drag.y = e.clientY;
    });
    el.addEventListener('lostpointercapture', (e) => { if (drag?.id === e.pointerId) drag = null; });
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.resetFrom = null;
      this.view.dist = Math.max(2.5, Math.min(160, this.view.dist * Math.exp(e.deltaY * 0.0012)));
    }, { passive: false });
    el.addEventListener('dblclick', () => this.resetCamera());
  }

  resetCamera() {
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.resetFrom = null;
      this.view = { ...DEFAULT_VIEW };
      this.snapCamera();
      return;
    }
    const yaw = Math.atan2(Math.sin(this.view.yaw), Math.cos(this.view.yaw));
    this.resetFrom = { ...this.view, yaw, start: performance.now() };
  }

  updateView() {
    const from = this.resetFrom;
    if (!from) return;
    const t = smoothstep(0, 480, performance.now() - from.start);
    this.view.yaw = from.yaw * (1 - t);
    this.view.dist = from.dist + (DEFAULT_VIEW.dist - from.dist) * t;
    this.view.pitch = from.pitch + (DEFAULT_VIEW.pitch - from.pitch) * t;
    if (t === 1) this.resetFrom = null;
  }

  resize() {
    // 隐藏实景时保留已有缓冲区，避免每次换视图都销毁并重建整套渲染目标。
    const w = this.container.clientWidth || window.innerWidth, h = this.container.clientHeight || window.innerHeight;
    if (!(w > 0 && h > 0)) return;
    this.renderer.setSize(w, h, false);
    this.post?.setSize(w, h);
    this.camera.aspect = w / h;
    // 被界面遮住的边距：把画面整体平移，骑手落在剩余区域正中
    const { top = 0, right = 0, bottom = 0 } = this.viewInset || {};
    const dx = Math.min(right, w * 0.6) / 2, dy = Math.max(-h * 0.3, Math.min(h * 0.3, (bottom - top) / 2));
    if (dx || dy) this.camera.setViewOffset(w, h, dx, dy, w, h); else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }

  progress(text) { this.dispatchEvent(new CustomEvent('progress', { detail: { text } })); }

  cancelBuild() {
    this.buildToken++;
    this.abort?.abort();
    this.abort = null;
    if (!this.ready) this.clearWorld();
  }

  clearWorld() {
    if (this.world) this.scene.remove(this.world);
    const seen = new Set();
    this.world?.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
      if (o.geometry && !seen.has(o.geometry)) { seen.add(o.geometry); o.geometry.dispose(); }
      for (const m of [].concat(o.material || [])) if (!seen.has(m)) { seen.add(m); m.dispose(); }
    });
    for (const tx of this.worldTextures || []) tx.dispose();
    this.worldTextures = [];
    this.world = null;
    this.route = this.path = this.proj = this.index = null;
    this.water = this.ground = this.satColor = this.sunVis = null;
    this.inBuilding = this.onOtherRoad = this.roadHAt = null;
    this.buildingCount = 0;
    this.rider = this.ghost = null;
    this.snapCamera();
    this.geomKey = null;
    this.ready = false;
    this.winds = [];
    this.treeBuckets = [];
    this.grass?.dispose();
    this.grass = null; this.ez = null;
  }

  /** 生成整条路线的场景；环线仅改变圈数时直接复用单圈场景，重复调用会取消上一次未完成的生成 */
  async setRoute(route) {
    const baseRoute = singleLapRoute(route);
    const geomKey = `${route.json?.base_id || route.id}|${route.json?.reversed ? 1 : 0}|${baseRoute.length}|${baseRoute.lon[0]}|${baseRoute.lat[0]}`;
    if (this.ready && this.world && this.geomKey === geomKey) {
      this.route = route;
      this.singleLapLen = baseRoute.singleLap ? baseRoute.length : 0;
      this.dispatchEvent(new CustomEvent('ready', { detail: this.lastReadyDetail }));
      return;
    }
    const token = ++this.buildToken;
    this.abort?.abort();
    const abort = (this.abort = new AbortController());
    const stale = () => token !== this.buildToken;
    this.clearWorld();
    this.route = route;
    this.singleLapLen = baseRoute.singleLap ? baseRoute.length : 0;
    const t0 = performance.now();

    // ---------- 范围与投影（按单圈几何建场景，避免多圈环线重复铺设路面与护栏） ----------
    const rb = [Math.min(...baseRoute.lon), Math.min(...baseRoute.lat), Math.max(...baseRoute.lon), Math.max(...baseRoute.lat)];
    const proj = (this.proj = makeProjector((rb[0] + rb[2]) / 2, (rb[1] + rb[3]) / 2));
    const inner = expandBbox(rb, INNER_PAD), outer = expandBbox(rb, OUTER_PAD);

    // ---------- 下载 DEM、卫星影像（走本地瓦片缓存）与 OSM ----------
    const demR = tileRange(outer, pickZoom(outer, { maxZ: 14, maxTiles: 130 }));
    const satOR = tileRange(outer, pickZoom(outer, { maxZ: 15, maxTiles: 110 }));
    // 首屏用较小的影像拼图。z17 细节仅在首帧后加载沿途地块。
    let innerZ = pickZoom(inner, { maxZ: 16, maxTiles: 100 });
    while (innerZ > 12) {
      const r = tileRange(inner, innerZ);
      if ((r.x1 - r.x0 + 1) * 256 <= 4096 && (r.y1 - r.y0 + 1) * 256 <= 4096) break;
      innerZ--;
    }
    const satIR = tileRange(inner, innerZ);
    const total = tileCount(demR) + tileCount(satOR) + tileCount(satIR);
    let done = 0;
    const tick = () => { done++; if (done % 8 === 0 || done === total) this.progress(t`正在下载地形与卫星影像 ${done}/${total}…`); };
    this.progress(t`正在下载地形与卫星影像 ${0}/${total}…`);
    const osmPromise = this.loadOsm(route, inner, abort.signal).catch((e) => ({ error: e }));
    const [demM, satO, satI] = await Promise.all([
      mosaic(demR, DEM_URL, { fill: '#000000', signal: abort.signal, onTile: tick }),
      mosaic(satOR, SAT_URL, { signal: abort.signal, onTile: tick }),
      mosaic(satIR, SAT_URL, { signal: abort.signal, onTile: tick }),
    ]);
    if (stale()) return;
    if (demM.failed > demM.total * 0.3) {
      this.cancelBuild();
      throw new Error(t`地形瓦片下载失败 ${demM.failed}/${demM.total}，请检查网络`);
    }
    const dem = new DemMosaic(demR, decodeTerrarium(demM.ctx.getImageData(0, 0, demM.canvas.width, demM.canvas.height).data));
    const satIPix = satI.ctx.getImageData(0, 0, satI.canvas.width, satI.canvas.height).data;
    this.progress(t`正在生成 3D 场景…`);
    await yieldUI();
    if (stale()) return;

    const mkSatTex = (cv) => {
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      tx.flipY = false;
      tx.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      return tx;
    };
    const texO = mkSatTex(satO.canvas), texI = mkSatTex(satI.canvas);
    this.worldTextures = [texO, texI];
    const uvOf = (range, lon, lat) => {
      const [gx, gy] = mercPx(lon, lat, range.z);
      return [(gx - range.x0 * 256) / ((range.x1 - range.x0 + 1) * 256), (gy - range.y0 * 256) / ((range.y1 - range.y0 + 1) * 256)];
    };
    /** 卫星影像 3×3 均值（sRGB 0–255）；超出高清范围返回 null */
    const satColor = (this.satColor = (lon, lat) => {
      const [u, v] = uvOf(satIR, lon, lat);
      const W = satI.canvas.width, H = satI.canvas.height;
      const x = Math.floor(u * W), y = Math.floor(v * H);
      if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) return null;
      let r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const i = ((y + dy) * W + x + dx) * 4;
        r += satIPix[i]; g += satIPix[i + 1]; b += satIPix[i + 2];
      }
      return [r / 9, g / 9, b / 9];
    });

    // ---------- 路面中线与高度 ----------
    const demAt = baseRoute.lon.map((lon, i) => dem.sample(lon, baseRoute.lat[i]));
    const roadEle = visualRoadProfile(baseRoute.d, baseRoute.ele, demAt);
    const base = (this.base = Math.min(...roadEle));
    const roadHAt = (this.roadHAt = (d) => {
      const i = bisect(baseRoute.d, d);
      const f = baseRoute.d[i + 1] > baseRoute.d[i] ? (d - baseRoute.d[i]) / (baseRoute.d[i + 1] - baseRoute.d[i]) : 0;
      return roadEle[i] + (roadEle[i + 1] - roadEle[i]) * Math.max(0, Math.min(1, f)) - base;
    });
    const loc = baseRoute.lon.map((lon, i) => proj.toLocal(lon, baseRoute.lat[i]));
    const path = (this.path = chaikin(loc.map((p) => p[0]), loc.map((p) => p[1]), baseRoute.d.slice(), 3));
    this.loopClosed = route.isLoop && Math.hypot(path.x[0] - path.x.at(-1), path.z[0] - path.z.at(-1)) < 18;
    const visualRoad = this.loopClosed ? path : extendRoadPath(path);
    const index = (this.index = new PolylineIndex(visualRoad.x, visualRoad.z, visualRoad.d));
    const demLocal = (x, z) => { const [lon, lat] = proj.toLonLat(x, z); return dem.sample(lon, lat) - base; };

    // 高精度地形块：路线两侧约 250–500 m
    const chunks = new Set();
    const ck = (cx, cz) => `${cx},${cz}`;
    for (let i = 0; i < path.x.length; i += 4) {
      const cx0 = Math.floor(path.x[i] / CHUNK), cz0 = Math.floor(path.z[i] / CHUNK);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) chunks.add(ck(cx0 + a, cz0 + b));
    }
    const inChunks = (x, z) => chunks.has(ck(Math.floor(x / CHUNK), Math.floor(z / CHUNK)));
    // 其它道路（OSM，不含骑行路线本身）压进地形：路面横向放平到中线处的 DEM 高度，路肩 5 m 内过渡
    let sideIdx = null;
    const carveSide = (x, z, h) => {
      const s = sideIdx?.nearest(x, z, 14);
      if (!s) return h;
      const w = 1 - smoothstep(s.d + 0.4, s.d + 5, s.dist);
      return w > 0 ? h + (demLocal(s.x, s.z) - h) * w : h;
    };
    const roadBlendAt = (x, z) => (index.nearest(x, z, 30) ? index.nearestBlend(x, z, 30, roadHAt) : null);
    const ground = (this.ground = (x, z) => {
      if (!inChunks(x, z)) return demLocal(x, z);
      const h = carveSide(x, z, demLocal(x, z));
      const nb = roadBlendAt(x, z);
      return nb ? blendGround(h, nb.roadH, nb.dist, nb.blendW) : h;
    });
    /** 天空可见度（0–1）：8 个方向上地形遮挡的平均仰角 */
    const skyVis = (x, z, h) => {
      let occ = 0;
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
        let m = 0;
        for (const r of [10, 26, 60, 140, 320]) m = Math.max(m, (demLocal(x + cx * r, z + cz * r) - h) / r);
        occ += Math.sin(Math.atan(Math.max(0, m)));
      }
      return Math.max(0, 1 - (occ / 8) * 1.25);
    };
    // 山体遮阴：沿太阳方向在 DEM 上步进，前方地形高出太阳视线即在阴影里；按高出的余量软化边缘
    const sH = Math.hypot(this.sunDir.x, this.sunDir.z), sdx = this.sunDir.x / sH, sdz = this.sunDir.z / sH, tanEl = this.sunDir.y / sH;
    const sunVis = (this.sunVis = (x, z, h) => {
      let m = -1;
      for (const r of [12, 30, 65, 130, 260, 520, 1000, 1800]) m = Math.max(m, (demLocal(x + sdx * r, z + sdz * r) - h - 1.5) / r - tanEl);
      return 1 - smoothstep(-0.03, 0.04, m);
    });

    const world = (this.world = new THREE.Group());
    const tMat = terrainMaterial({ satO: texO, satI: texI, gt: this.tex.ground });
    const geoFromGrid = (xs, zs, hs, nx, nz, { ao, verge, sun, skirt = 0 }) => {
      const N = nx * nz;
      const border = [];
      if (skirt > 0) {
        for (let i = 0; i < nx - 1; i++) border.push([i, i + 1]);
        for (let j = 0; j < nz - 1; j++) border.push([j * nx + (nx - 1), (j + 1) * nx + (nx - 1)]);
        for (let i = nx - 1; i > 0; i--) border.push([(nz - 1) * nx + i, (nz - 1) * nx + i - 1]);
        for (let j = nz - 1; j > 0; j--) border.push([j * nx, (j - 1) * nx]);
      }
      const S = border.length;
      const totalV = N + S * 2;
      const pos = new Float32Array(totalV * 3), uvO = new Float32Array(totalV * 2), uvI = new Float32Array(totalV * 2);
      const aoAll = new Float32Array(totalV), vgAll = new Float32Array(totalV), sunAll = new Float32Array(totalV);
      aoAll.set(ao, 0); vgAll.set(verge, 0); sunAll.set(sun, 0);
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i, x = xs[i], z = zs[j];
        pos[k * 3] = x; pos[k * 3 + 1] = hs[k]; pos[k * 3 + 2] = z;
        const [lon, lat] = proj.toLonLat(x, z);
        uvO.set(uvOf(satOR, lon, lat), k * 2);
        uvI.set(uvOf(satIR, lon, lat), k * 2);
      }
      const idx = new Uint32Array((nx - 1) * (nz - 1) * 6 + S * 6);
      let p = 0;
      for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        idx.set([a, c, b, b, c, d], p); p += 6;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uvO', new THREE.BufferAttribute(uvO, 2));
      geo.setAttribute('uvI', new THREE.BufferAttribute(uvI, 2));
      geo.setAttribute('aAO', new THREE.BufferAttribute(aoAll, 1));
      geo.setAttribute('aVerge', new THREE.BufferAttribute(vgAll, 1));
      geo.setAttribute('aSun', new THREE.BufferAttribute(sunAll, 1));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeVertexNormals();
      // 近景块四周边沿向下拉出裙边，封闭与远景粗网格交界处的 T-junction 裂缝并沿用顶面边界法线
      if (S > 0) {
        const nor = geo.attributes.normal.array;
        for (let s = 0; s < S; s++) {
          const [u, v] = border[s];
          const b0 = N + s * 2, b1 = b0 + 1;
          for (const [src, dst] of [[u, b0], [v, b1]]) {
            pos[dst * 3] = pos[src * 3]; pos[dst * 3 + 1] = pos[src * 3 + 1] - skirt; pos[dst * 3 + 2] = pos[src * 3 + 2];
            uvO[dst * 2] = uvO[src * 2]; uvO[dst * 2 + 1] = uvO[src * 2 + 1];
            uvI[dst * 2] = uvI[src * 2]; uvI[dst * 2 + 1] = uvI[src * 2 + 1];
            aoAll[dst] = aoAll[src]; vgAll[dst] = vgAll[src]; sunAll[dst] = sunAll[src];
            nor[dst * 3] = nor[src * 3]; nor[dst * 3 + 1] = nor[src * 3 + 1]; nor[dst * 3 + 2] = nor[src * 3 + 2];
          }
          idx.set([u, b0, v, v, b0, b1], p); p += 6;
        }
      }
      return geo;
    };

    const osm = await osmPromise;
    if (stale()) return;
    const osmOk = !!osm && !osm.error;
    const water = (this.water = prepareWater(osmOk ? osm.water : [], proj, demLocal));

    // 远景地形：粗网格，被高精度块完全覆盖的顶点下压，避免穿插
    const [ox0, oz1] = proj.toLocal(outer[0], outer[1]);
    const [ox1, oz0] = proj.toLocal(outer[2], outer[3]);
    const step = Math.max(22, Math.max(ox1 - ox0, oz1 - oz0) / 460);
    const nx = Math.ceil((ox1 - ox0) / step) + 1, nz = Math.ceil((oz1 - oz0) / step) + 1;
    const xs = Array.from({ length: nx }, (_, i) => ox0 + i * step), zs = Array.from({ length: nz }, (_, j) => oz0 + j * step);
    const hs = new Float32Array(nx * nz), aoO = new Float32Array(nx * nz), sunO = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const x = xs[i], z = zs[j];
        let h = water.bed(x, z, demLocal(x, z));
        aoO[j * nx + i] = skyVis(x, z, h);
        sunO[j * nx + i] = sunVis(x, z, h);
        const covered = inChunks(x - step, z - step) && inChunks(x + step, z - step) && inChunks(x - step, z + step) && inChunks(x + step, z + step);
        if (covered) h -= 8;
        hs[j * nx + i] = h;
      }
      if (j % 60 === 0) { await yieldUI(); if (stale()) return; }
    }
    const outerMat = terrainMaterial({ satO: texO, satI: texI, gt: this.tex.ground });
    outerMat.polygonOffset = true; outerMat.polygonOffsetFactor = 2; outerMat.polygonOffsetUnits = 4;
    const outerMesh = new THREE.Mesh(geoFromGrid(xs, zs, hs, nx, nz, { ao: aoO, verge: new Float32Array(nx * nz), sun: sunO }), outerMat);
    outerMesh.receiveShadow = true;
    world.add(outerMesh);
    if (stale()) return;

    // 先用整幅影像绘制全部地形，首帧之后按路线顺序换成 z17 近景。
    const detailChunks = [];
    // ---------- OSM（预置路线随包；导入路线在线查询） ----------
    // 其它道路的折线索引（用来避开种树、种草），d 存道路半宽
    const rx = [], rz = [], rw = [];
    if (osmOk) for (const r of osm.roads) {
      for (const p of r.line) { const [x, z] = proj.toLocal(p.lon, p.lat); rx.push(x); rz.push(z); rw.push(r.width / 2); }
      rx.push(NaN); rz.push(NaN); rw.push(NaN);
    }
    const roadIdx = rx.length ? new PolylineIndex(rx, rz, rw, 30) : null;
    // 用于压地形的侧路：排除与骑行路线重合的那条（多数点在路线 6 m 内）
    const sx = [], sz = [], sw = [];
    if (osmOk) for (const r of osm.roads) {
      const pts = r.line.map((p) => proj.toLocal(p.lon, p.lat));
      if (pts.filter((q) => index.nearest(q[0], q[1], 6)).length > pts.length * 0.6) continue;
      for (const [x, z] of pts) { sx.push(x); sz.push(z); sw.push(r.width / 2); }
      sx.push(NaN); sz.push(NaN); sw.push(NaN);
    }
    if (sx.length) sideIdx = new PolylineIndex(sx, sz, sw, 30);
    // 建筑轮廓网格索引（支持内院 holes 镂空，保留院内树木与草地）
    const bGrid = new Map();
    if (osmOk) for (const b of osm.buildings) {
      const pts = b.ring.slice(0, -1).map((p) => proj.toLocal(p.lon, p.lat));
      if (pts.length < 3) continue;
      const holes = (b.holes || []).map((h) => h.slice(0, -1).map((p) => proj.toLocal(p.lon, p.lat))).filter((h) => h.length >= 3);
      const xs2 = pts.map((p) => p[0]), zs2 = pts.map((p) => p[1]);
      const bb = [Math.min(...xs2) - 2, Math.min(...zs2) - 2, Math.max(...xs2) + 2, Math.max(...zs2) + 2];
      for (let gx = Math.floor(bb[0] / 50); gx <= Math.floor(bb[2] / 50); gx++) for (let gz = Math.floor(bb[1] / 50); gz <= Math.floor(bb[3] / 50); gz++) {
        const k = `${gx},${gz}`;
        if (!bGrid.has(k)) bGrid.set(k, []);
        bGrid.get(k).push({ pts, holes, bb });
      }
    }
    const inBuilding = (this.inBuilding = (x, z) => {
      for (const b of bGrid.get(`${Math.floor(x / 50)},${Math.floor(z / 50)}`) || []) {
        if (x < b.bb[0] || x > b.bb[2] || z < b.bb[1] || z > b.bb[3]) continue;
        if (pointInRing(x, z, b.pts) && !b.holes.some((h) => pointInRing(x, z, h))) return true;
      }
      return false;
    });
    const onOtherRoad = (this.onOtherRoad = (x, z, margin) => { const n = roadIdx?.nearest(x, z, 9); return !!n && n.dist < n.d + margin; });

    const n1 = CHUNK / CHUNK_STEP + 1;
    const gridHeights = new Map();
    const heightAt = (x, z) => {
      const cx = Math.floor(x / CHUNK), cz = Math.floor(z / CHUNK);
      const grid = gridHeights.get(ck(cx, cz));
      if (!grid) return ground(x, z);
      return grid[((z - cz * CHUNK) / CHUNK_STEP) * n1 + (x - cx * CHUNK) / CHUNK_STEP];
    };
    let ci = 0;
    for (const key of chunks) {
      const [cx, cz] = key.split(',').map(Number);
      const cxs = Array.from({ length: n1 }, (_, i) => cx * CHUNK + i * CHUNK_STEP);
      const czs = Array.from({ length: n1 }, (_, j) => cz * CHUNK + j * CHUNK_STEP);
      const chs = new Float32Array(n1 * n1), cao = new Float32Array(n1 * n1), cvg = new Float32Array(n1 * n1), csun = new Float32Array(n1 * n1);
      for (let j = 0; j < n1; j++) for (let i = 0; i < n1; i++) {
        const x = cxs[i], z = czs[j], k = j * n1 + i;
        const h = demLocal(x, z);
        const hc = carveSide(x, z, water.bed(x, z, h));
        const nb = roadBlendAt(x, z);
        // 路床中心略压低 4 cm、在路缘处平滑归零，使羽化沥青边紧贴碎石路肩不悬浮
        const bedDip = nb ? 0.04 * (1 - smoothstep(ROAD_HALF_W - 0.1, ROAD_HALF_W + 0.45, nb.dist)) : 0;
        const gh = nb ? blendGround(hc, nb.roadH, nb.dist, nb.blendW) - bedDip : hc;
        chs[k] = gh;
        cao[k] = nb && nb.dist < 30 ? Math.min(1, skyVis(x, z, gh) + 0.1) : skyVis(x, z, h);
        csun[k] = sunVis(x, z, gh);
        cvg[k] = nb ? 1 - smoothstep(ROAD_HALF_W + 0.05, ROAD_HALF_W + 2.5, nb.dist) : 0;
        // 侧路两旁的土石路肩
        const sd = sideIdx?.nearest(x, z, 8);
        if (sd) cvg[k] = Math.max(cvg[k], 0.55 * (1 - smoothstep(sd.d + 0.1, sd.d + 1.6, sd.dist)));
      }
      gridHeights.set(key, chs);
      const m = new THREE.Mesh(geoFromGrid(cxs, czs, chs, n1, n1, { ao: cao, verge: cvg, sun: csun, skirt: 14 }), tMat);
      if (innerZ < 17) detailChunks.push({ cx, cz, mesh: m });
      m.receiveShadow = true;
      world.add(m);
      if (++ci % 6 === 0) { this.progress(t`正在生成近景地形 ${ci}/${chunks.size}…`); await yieldUI(); if (stale()) return; }
    }


    // ---------- 路面、路侧设施 ----------
    this.progress(t`正在铺设路面与护栏…`);
    await yieldUI();
    if (stale()) return;
    world.add(this.buildRoad(visualRoad, roadHAt));
    world.add(this.buildRoadside(path, roadHAt, demLocal));

    // ---------- 树：按高清卫星影像的绿地位置种植，颜色取自影像 ----------
    this.progress(t`正在按卫星影像种树…`);
    await yieldUI();
    if (stale()) return;
    world.add(this.buildTrees({ chunks, inChunks, index, ground, demLocal, satColor, proj, inner, onOtherRoad, inBuilding, sunVis }));
    if (stale()) return;

    // ---------- 建筑、其它道路、水面 ----------
    if (osmOk) world.add(this.buildOsm(osm, { proj, ground, demLocal, index, satColor, inChunks, heightAt }));
    gridHeights.clear();

    // ---------- 草、骑手 ----------
    this.grass = this.setupGrass(world);
    this.rider = buildRider();
    this.ghost = buildRider({ ghost: true });
    this.ghost.group.visible = false;
    world.add(this.rider.group, this.ghost.group);
    // 编译期间继续显示地图，用户切回时仍可取消。场景只有在准备好后才加入渲染。
    await this.renderer.compileAsync(world, this.camera, this.scene);
    if (stale()) return;
    this.geomKey = geomKey;
    this.scene.add(world);
    this.ready = true;
    this.frame(0, 0.016, { speed: 0, cadence: 0, moving: false });
    this.snapCamera(); // 上面一帧预热阴影与后处理；真正的第一帧镜头直接定位到骑手身后
    this.lastReadyDetail = {
      ms: Math.round(performance.now() - t0), chunks: chunks.size, satZoom: innerZ, trees: this.treeCount,
      buildings: this.buildingCount || 0, osmSource: osmOk ? osm.source : null, osmError: osmOk ? null : String(osm?.error?.message || osm?.error || ''),
    };
    this.dispatchEvent(new CustomEvent('ready', { detail: this.lastReadyDetail }));

    // 后台下载不阻塞 setRoute，缺瓦片时保留完整底图，切换路线后不再写入旧场景。
    if (detailChunks.length) {
      const batches = terrainBatches(detailChunks, proj, CHUNK);
      pool(batches, 2, async ({ range, meshes }) => {
        const mos = await mosaic(range, SAT_URL, { signal: abort.signal });
        if (stale() || mos.failed) return;
        const tx = mkSatTex(mos.canvas);
        this.worldTextures.push(tx);
        const material = terrainMaterial({ satO: texO, satI: tx, gt: this.tex.ground });
        for (const mesh of meshes) {
          const { position, uvI } = mesh.geometry.attributes;
          for (let i = 0; i < position.count; i++) {
            const [lon, lat] = proj.toLonLat(position.getX(i), position.getZ(i));
            uvI.setXY(i, ...uvOf(range, lon, lat));
          }
          uvI.needsUpdate = true;
          mesh.material = material;
        }
      }, abort.signal).finally(() => {
        if (!stale() && detailChunks.every(({ mesh }) => mesh.material !== tMat)) tMat.dispose();
      }).catch((err) => console.warn('3D terrain detail', err));
    }
  }

  /** 预置路线读随包的 routes/<id>/osm3d.json；导入路线在线查询 Overpass 并缓存到 localStorage */
  async loadOsm(route, bbox, signal) {
    const baseId = String(route.id || '').split('@')[0];
    if (baseId) {
      try {
        const res = await fetch(`${ROUTES_BASE}${encodeURIComponent(baseId)}/osm3d.json`, { signal });
        if (res.ok) { const j = await res.json(); return { ...parseOsm(j), source: t`随包 OSM（${j.fetched}）` }; }
      } catch (e) { if (signal.aborted) throw e; }
    }
    const key = `velorealm.osm3d.${baseId}.${bbox.map((v) => v.toFixed(3)).join(',')}`;
    try { const hit = localStorage.getItem(key); if (hit) return { ...parseOsm(JSON.parse(hit)), source: t`OSM 本地缓存` }; } catch { /* 忽略缓存异常 */ }
    let lastErr = null;
    // 建筑属于可选图层。限制总等待时间，避免外部服务不可达时长时间阻塞骑行。
    const deadline = performance.now() + 12000;
    for (const url of OVERPASS_URLS) {
      if (signal.aborted || performance.now() >= deadline) break;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), Math.min(6000, deadline - performance.now()));
      const onAbort = () => ctl.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: overpassQuery(bbox) }), signal: ctl.signal });
        if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
        const text = await res.text();
        const j = JSON.parse(text);
        try { if (text.length < 4e6) localStorage.setItem(key, text); } catch { /* 超出配额时不缓存 */ }
        return { ...parseOsm(j), source: 'Overpass' };
      } catch (e) {
        lastErr = e;
        if (signal.aborted) throw e;
      } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
    }
    throw lastErr || new Error('Overpass');
  }

  /** 路面：带 3.2 cm 路拱与外侧碎石羽化边的 5 列网格，沥青纹理 + 无缝法线 + 车辙微粗糙度 */
  buildRoad(path, roadHAt) {
    const n = path.x.length, cols = [-1, -0.5, 0, 0.5, 1], C = cols.length;
    const halfW = ROAD_EDGE; // 含外侧 22 cm 羽化沥青路肩，行车道保持 7 m 宽
    const pos = new Float32Array(n * C * 3), uv = new Float32Array(n * C * 2);
    const colors = this.loopClosed ? null : new Uint8Array(n * C * 4).fill(255);
    const prevRow = cols.map(() => [0, 0]);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
      let tx = path.x[b] - path.x[a], tz = path.z[b] - path.z[a];
      const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
      const rx = -tz, rz = tx;
      const y = roadHAt(path.d[i]);
      const fade = smoothstep(0, 12, Math.min(path.d[i] - path.d[0], path.d[n - 1] - path.d[i]));
      cols.forEach((c, k) => {
        const o = c * halfW;
        let px = path.x[i] + rx * o, pz = path.z[i] + rz * o;
        // 急发卡弯内侧防折叠反转：若相邻截面点相对切向倒退，夹紧到上一截面点以保持路面单调展开
        if (i > 0) {
          const fwd = (px - prevRow[k][0]) * tx + (pz - prevRow[k][1]) * tz;
          if (fwd < 0.02) {
            px -= tx * (fwd - 0.02);
            pz -= tz * (fwd - 0.02);
          }
        }
        prevRow[k] = [px, pz];
        if (colors) colors[(i * C + k) * 4 + 3] = Math.round(fade * 255);
        pos.set([px, y + roadCrown(c * halfW), pz], (i * C + k) * 3);
        uv.set([(c + 1) / 2, path.d[i] / 28], (i * C + k) * 2);
      });
    }
    const idx = [];
    for (let i = 0; i < n - 1; i++) for (let k = 0; k < C - 1; k++) {
      const a = i * C + k, b = a + 1, c = a + C, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    if (colors) geo.setAttribute('color', new THREE.BufferAttribute(colors, 4, true));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const { map, normal, roughness, alpha } = this.tex.road;
    const mat = new THREE.MeshStandardMaterial({
      map, normalMap: normal, normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: roughness, roughness: 1.0, metalness: 0,
      alphaMap: alpha, alphaTest: 0.05, alphaToCoverage: true, vertexColors: !!colors,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** 路侧：陡坡外侧的 W 型波形护栏、弯道外侧轮廓标、急弯前的警告标志 */
  buildRoadside(path, roadHAt, demLocal) {
    const g = new THREE.Group();
    const n = path.x.length;
    const frameAt = (i) => {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
      let tx = path.x[b] - path.x[a], tz = path.z[b] - path.z[a];
      const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
      return { tx, tz, rx: -tz, rz: tx };
    };
    const heading = path.x.map((_, i) => { const f = frameAt(i); return Math.atan2(f.tx, f.tz); });
    const dstep = (path.d[n - 1] - path.d[0]) / (n - 1);
    // 正值为右转（x 东 z 南，atan2(tx, tz) 随右转减小，取反）
    const turnOver = (i, meters) => {
      const j = Math.min(n - 1, i + Math.round(meters / dstep));
      return -(((heading[j] - heading[i] + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    };
    // 护栏：立柱位于波形梁外后侧，顶高 0.72 m 低于波形梁上沿（0.75 m），避免立柱穿出护栏顶部
    const posts = [], beams = [];
    for (const s of [-1, 1]) {
      let run = [];
      const flush = () => {
        if (run.length >= 5) {
          posts.push(...run.filter((_, k) => k % 2 === 0));
          for (let k = 0; k < run.length - 1; k++) beams.push([run[k], run[k + 1]]);
        }
        run = [];
      };
      let lastD = -1e9;
      for (let i = 0; i < n; i++) {
        if (path.d[i] - lastD < 2) continue;
        lastD = path.d[i];
        const f = frameAt(i), rx = f.rx * s, rz = f.rz * s;
        const y = roadHAt(path.d[i]);
        const near = y - demLocal(path.x[i] + rx * 7, path.z[i] + rz * 7);
        const far = y - demLocal(path.x[i] + rx * 15, path.z[i] + rz * 15);
        if (near > 1.2 && far > 4) {
          run.push({
            bx: path.x[i] + rx * (ROAD_HALF_W + 0.52),
            bz: path.z[i] + rz * (ROAD_HALF_W + 0.52),
            px: path.x[i] + rx * (ROAD_HALF_W + 0.60),
            pz: path.z[i] + rz * (ROAD_HALF_W + 0.60),
            y,
            s,
          });
        } else flush();
      }
      flush();
    }
    const steel = new THREE.MeshStandardMaterial({ color: '#cfd4da', metalness: 0.72, roughness: 0.36 });
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), mid = new THREE.Vector3();
    const pm = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.055, 0.055, 0.88, 10), steel, Math.max(1, posts.length));
    posts.forEach((p, i) => { m.makeTranslation(p.px, p.y + 0.28, p.pz); pm.setMatrixAt(i, m); });
    pm.count = posts.length;
    const bm = new THREE.InstancedMesh(guardrailBeamGeometry(), steel, Math.max(1, beams.length));
    beams.forEach(([a, b], i) => {
      const va = new THREE.Vector3(a.bx, a.y, a.bz), vb = new THREE.Vector3(b.bx, b.y, b.bz);
      const dir = new THREE.Vector3().subVectors(vb, va);
      const len = dir.length();
      // W 截面鼓起朝向路面内侧：左/右侧按 s 翻转局部 x 轴
      q.setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), dir.normalize(), new THREE.Vector3(0, 1, 0)));
      mid.addVectors(va, vb).multiplyScalar(0.5); mid.y += 0.595;
      m.compose(mid, q, sc.set(a.s > 0 ? -1 : 1, 1, len + 0.03));
      bm.setMatrixAt(i, m);
    });
    bm.count = beams.length;
    for (const x of [pm, bm]) { x.castShadow = true; x.receiveShadow = true; x.computeBoundingSphere(); }
    g.add(pm, bm);

    // 弯道外侧轮廓标（白色柱 + 黄色反光片），每 18 m
    const dl = [];
    let lastDl = -1e9;
    for (let i = 0; i < n; i++) {
      if (path.d[i] - lastDl < 18) continue;
      const turn = turnOver(Math.max(0, i - Math.round(30 / dstep)), 60);
      if (Math.abs(turn) < 0.35) continue;
      lastDl = path.d[i];
      const s = turn > 0 ? -1 : 1; // 右转弯外侧在左
      const f = frameAt(i);
      dl.push(new THREE.Vector3(path.x[i] + f.rx * s * (ROAD_HALF_W + 0.9), roadHAt(path.d[i]), path.z[i] + f.rz * s * (ROAD_HALF_W + 0.9)));
    }
    const postMat = new THREE.MeshStandardMaterial({ color: '#f4f4f0', roughness: 0.6 });
    const refl = new THREE.MeshStandardMaterial({ color: '#ffb020', emissive: '#ff9a00', emissiveIntensity: 0.6, roughness: 0.3 });
    const dlm = new THREE.InstancedMesh(new THREE.BoxGeometry(0.1, 1.05, 0.1), postMat, Math.max(1, dl.length));
    const dlr = new THREE.InstancedMesh(new THREE.BoxGeometry(0.11, 0.16, 0.11), refl, Math.max(1, dl.length));
    dl.forEach((p, i) => { m.makeTranslation(p.x, p.y + 0.5, p.z); dlm.setMatrixAt(i, m); m.makeTranslation(p.x, p.y + 0.88, p.z); dlr.setMatrixAt(i, m); });
    dlm.count = dlr.count = dl.length;
    dlm.castShadow = true;
    for (const x of [dlm, dlr]) x.computeBoundingSphere();
    g.add(dlm, dlr);

    // 急弯警告标志：前方 80 m 内转角超过 60°，提前 70 m 立在右侧，相隔至少 250 m
    let lastSign = -1e9;
    const poleMat = new THREE.MeshStandardMaterial({ color: '#9aa1a8', metalness: 0.6, roughness: 0.45 });
    const signMats = { L: new THREE.MeshStandardMaterial({ map: this.tex.signL, alphaTest: 0.3, roughness: 0.5, side: THREE.DoubleSide }), R: new THREE.MeshStandardMaterial({ map: this.tex.signR, alphaTest: 0.3, roughness: 0.5, side: THREE.DoubleSide }) };
    this.signCount = 0;
    for (let i = 0; i < n; i++) {
      const turn = turnOver(i, 80);
      if (Math.abs(turn) < 1.05 || path.d[i] - lastSign < 250) continue;
      const j = bisect(path.d, Math.max(0, path.d[i] - 70));
      lastSign = path.d[i];
      const f = frameAt(j);
      const x = path.x[j] + f.rx * (ROAD_HALF_W + 1.4), z = path.z[j] + f.rz * (ROAD_HALF_W + 1.4), y = roadHAt(path.d[j]);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 2.3, 8), poleMat);
      pole.position.set(x, y + 1.15, z); pole.castShadow = true;
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.95, 0.95), turn > 0 ? signMats.R : signMats.L);
      sign.position.set(x, y + 2.2, z);
      sign.lookAt(x - f.tx * 10, y + 2.2, z - f.tz * 10); // 正对来车
      sign.castShadow = true;
      g.add(pole, sign);
      this.signCount++;
    }
    return g;
  }

  /**
   * 树：按高清卫星影像的绿地位置种植，颜色取自影像明暗。
   * 三级细节：骑手 EZ_R 内为 ez-tree 真实树种模型（每 EZ_MOVE 米重排一次），往外到 TREE_NEAR 为叶片卡片树，再远为低模。
   * 树冠按半径做空间散列避免互相穿插；近路的树按树冠半径退让，枝叶不伸进路面；林缘与路边加灌木。
   */
  buildTrees({ chunks, inChunks, index, ground, demLocal, satColor, proj, inner, onOtherRoad, inBuilding, sunVis }) {
    const rnd = mulberry32(42);
    const items = [];
    const occ = new Map(); // 4 m 格子 → 已种的树（防树冠重叠）
    const fits = (x, z, r) => {
      const gx = Math.floor(x / 4), gz = Math.floor(z / 4), R = Math.ceil((r + 4.5) / 4);
      for (let a = -R; a <= R; a++) for (let b = -R; b <= R; b++) {
        for (const o of occ.get(`${gx + a},${gz + b}`) || []) if (Math.hypot(o.x - x, o.z - z) < (o.r + r) * 0.62) return false;
      }
      return true;
    };
    const consider = (x, z, near) => {
      const [lon, lat] = proj.toLonLat(x, z);
      const c = satColor(lon, lat);
      if (!c) return;
      const kind = classifyVegetation(c[0], c[1], c[2]);
      if (!kind || this.water.exclude(x, z, true)) return;
      const s = kind === 2 ? 0.7 + rnd() * 0.55 : 0.6 + rnd() * 0.65;
      const r = (kind === 2 ? 2.6 : 3.6) * s; // 树冠半径（米）
      if (near) { const n = index.nearest(x, z, ROAD_HALF_W + 1 + r); if (n) return; } // 枝叶不伸进路面
      if (onOtherRoad(x, z, 1.5) || inBuilding(x, z)) return;
      if (near && !fits(x, z, r)) return;
      const y = near ? ground(x, z) : demLocal(x, z);
      const it = { x, z, y, kind, c, s, r, near };
      items.push(it);
      if (near) { const k = `${Math.floor(x / 4)},${Math.floor(z / 4)}`; if (!occ.has(k)) occ.set(k, []); occ.get(k).push(it); }
    };
    for (const key of chunks) {
      const [cx, cz] = key.split(',').map(Number);
      for (let a = 0; a < CHUNK; a += 5.5) for (let b = 0; b < CHUNK; b += 5.5) consider(cx * CHUNK + a + rnd() * 5.5, cz * CHUNK + b + rnd() * 5.5, true);
    }
    const [ix0, iz1] = proj.toLocal(inner[0], inner[1]);
    const [ix1, iz0] = proj.toLocal(inner[2], inner[3]);
    for (let x = ix0; x < ix1; x += 14) for (let z = iz0; z < iz1; z += 14) {
      const px = x + rnd() * 14, pz = z + rnd() * 14;
      if (!inChunks(px, pz)) consider(px, pz, false);
    }
    const MAX = 90000;
    const keep = items.length > MAX ? items.filter(() => rnd() < MAX / items.length) : items;

    // 灌木：路边 5–14 m、林缘（周围树少）按植被影像加一层低矮灌丛
    const shrubs = [];
    for (const key of chunks) {
      const [cx, cz] = key.split(',').map(Number);
      for (let a = 0; a < CHUNK; a += 4) for (let b = 0; b < CHUNK; b += 4) {
        const x = cx * CHUNK + a + rnd() * 4, z = cz * CHUNK + b + rnd() * 4;
        const n = index.nearest(x, z, 16);
        if (!n || n.dist < ROAD_HALF_W + 1.8 || rnd() > 0.55) continue;
        const [lon, lat] = proj.toLonLat(x, z);
        const c = satColor(lon, lat);
        if (!c || !classifyVegetation(c[0], c[1], c[2]) && rnd() > 0.25) continue;
        const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
        if (lum > 120 || this.water.exclude(x, z) || onOtherRoad(x, z, 1) || inBuilding(x, z) || !fits(x, z, 0.9)) continue;
        shrubs.push({ x, z, y: ground(x, z), c, s: 0.65 + rnd() * 0.6, kind: 1, sv: rnd() < 0.5 ? 0 : 1, rot: rnd() * Math.PI * 2 });
      }
    }

    const variants = treeVariants();
    const byKind = { 1: variants.filter((v) => v.kind === 1), 2: variants.filter((v) => v.kind === 2) };
    this.ezCull = { value: new THREE.Vector3(0, 0, -1) };
    const leafMats = { 1: null, 2: null };
    for (const kind of [1, 2]) {
      // 多簇卡片树色调与近景 ez-tree 对齐，配合 14 m 交叉渐变带消除 95 m 分界跳变
      const mat = new THREE.MeshStandardMaterial({ map: this.tex.leaf[kind - 1], color: kind === 2 ? '#c9d1bf' : '#e2e5cc', alphaTest: 0.25, alphaToCoverage: true, side: THREE.DoubleSide, vertexColors: true, roughness: 0.95, envMapIntensity: 0.35 });
      this.winds.push(addWind(mat, { amp: 0.06, freq: 1.3, heightScale: 0.10, cull: this.ezCull }));
      leafMats[kind] = mat;
    }
    const shrubMat = new THREE.MeshStandardMaterial({ map: this.tex.leaf[0], color: '#eef0d6', alphaTest: 0.26, alphaToCoverage: true, side: THREE.DoubleSide, vertexColors: true, roughness: 0.92, envMapIntensity: 0.38 });
    this.winds.push(addWind(shrubMat, { amp: 0.035, freq: 1.6, heightScale: 0.45 }));
    const trunkMat = new THREE.MeshStandardMaterial({ map: this.tex.bark, vertexColors: true, roughness: 0.95 });
    addCull(trunkMat, this.ezCull);
    const farMat = new THREE.MeshStandardMaterial({ color: '#7d8870', vertexColors: true, roughness: 1, envMapIntensity: 0.32 });
    const farGeo = { 1: farTreeGeometry(1), 2: farTreeGeometry(2) };
    const tint = { 1: new THREE.Color('#4f7a26'), 2: new THREE.Color('#2f5a2a') };
    const ez = ezTreeVariants();
    const ezByKind = { 1: ez.map((v, i) => i).filter((i) => ez[i].kind === 1), 2: ez.map((v, i) => i).filter((i) => ez[i].kind === 2) };
    const shrubTint = new THREE.Color(0.45, 0.56, 0.32);
    for (const it of [...keep, ...shrubs]) {
      it.rot ??= rnd() * Math.PI * 2;
      it.v = Math.floor(rnd() * byKind[it.kind].length);
      it.ev = ezByKind[it.kind][Math.floor(rnd() * ezByKind[it.kind].length)];
      it.col = foliageColor(it.c, tint[it.kind], rnd);
      // 叶簇纹理本身已有绿底和阴影，实例只做轻微调色，避免重复相乘变黑。
      if (it.sv != null) it.col.lerp(shrubTint, 0.78);
      // 山体阴影里的树压暗（平行光阴影只覆盖骑手附近）
      it.col.multiplyScalar(0.66 + 0.34 * sunVis(it.x, it.z, it.y + 4));
    }
    const buckets = new Map();
    for (const it of keep) {
      const bx = Math.floor(it.x / TREE_BUCKET), bz = Math.floor(it.z / TREE_BUCKET), k = `${bx},${bz}`;
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = { items: [], shrubs: [], cx: (bx + 0.5) * TREE_BUCKET, cz: (bz + 0.5) * TREE_BUCKET }));
      b.items.push(it);
    }
    for (const it of shrubs) {
      const k = `${Math.floor(it.x / TREE_BUCKET)},${Math.floor(it.z / TREE_BUCKET)}`;
      buckets.get(k)?.shrubs.push(it);
    }
    const root = new THREE.Group();
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    const inst = (geo, mat, list, colored, shadow, scaleOf = (it) => s.setScalar(it.s), dy = -0.15) => {
      const mesh = new THREE.InstancedMesh(geo, mat, list.length);
      list.forEach((it, i) => {
        m.compose(p.set(it.x, it.y + dy, it.z), q.setFromAxisAngle(Y, it.rot), scaleOf(it));
        mesh.setMatrixAt(i, m);
        if (colored) mesh.setColorAt(i, it.col);
      });
      mesh.computeBoundingSphere();
      mesh.castShadow = shadow; mesh.receiveShadow = true;
      return mesh;
    };
    // 灌木：半球状多卡片立体灌丛（取代压扁树冠饼）
    const shrubGeos = [shrubGeometry(17), shrubGeometry(53)];
    for (const b of buckets.values()) {
      const near = new THREE.Group(), far = new THREE.Group();
      for (const kind of [1, 2]) {
        byKind[kind].forEach((v, vi) => {
          const list = b.items.filter((it) => it.kind === kind && it.v === vi);
          if (!list.length) return;
          // 卡片树只出现在 EZ_R 过渡带及以外，不投平行光阴影
          near.add(inst(v.leaves, leafMats[kind], list, true, false));
          near.add(inst(v.trunk, trunkMat, list, false, false));
        });
        const list = b.items.filter((it) => it.kind === kind);
        if (list.length) far.add(inst(farGeo[kind], farMat, list, true, false));
      }
      shrubGeos.forEach((sg, si) => {
        const slist = b.shrubs.filter((it) => (it.sv || 0) === si);
        if (slist.length) near.add(inst(sg, shrubMat, slist, true, true, (it) => s.set(it.s, it.s * 0.92, it.s), -0.06));
      });
      far.visible = false;
      root.add(near, far);
      this.treeBuckets.push({ cx: b.cx, cz: b.cz, near, far, isNear: true });
    }

    // ez-tree 近景：每个变体一对实例化网格（枝干 + 叶片），容量按变体在近景出现的最大可能数
    const nearItems = keep.filter((it) => it.near);
    const grid = new Map();
    for (const it of nearItems) {
      const k = `${Math.floor(it.x / 32)},${Math.floor(it.z / 32)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(it);
    }
    const ezRoot = new THREE.Group();
    const cap = 2600;
    const ezMeshes = ez.map((v) => {
      const bark = new THREE.MeshStandardMaterial({ map: v.barkMap, normalMap: v.barkNormal, vertexColors: true, roughness: 0.92, color: v.kind === 2 ? '#b0a090' : '#c8c0b4' });
      const leaf = new THREE.MeshStandardMaterial({ map: v.leafMap, color: '#cbd4bc', alphaTest: 0.29, alphaToCoverage: true, side: THREE.DoubleSide, vertexColors: true, roughness: 0.88, envMapIntensity: 0.42 });
      this.winds.push(addWind(leaf, { amp: 0.09, freq: 1.2, heightScale: 0.07 }));
      const mk = (geo, mat) => {
        const mesh = new THREE.InstancedMesh(geo, mat, cap);
        mesh.count = 0; mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false;
        mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
        ezRoot.add(mesh);
        return mesh;
      };
      return { branches: mk(v.branches, bark), leaves: mk(v.leaves, leaf) };
    });
    this.ez = { grid, meshes: ezMeshes, center: null, camKey: '' };
    root.add(ezRoot);
    this.treeCount = keep.length;
    this.shrubCount = shrubs.length;
    return root;
  }

  /** 骑手移动超过 EZ_MOVE 米或镜头靠近树冠时，重排近景 ez-tree 实例，并在外沿过渡带平滑缩放衔接卡片树 */
  updateEzTrees(x, z) {
    const E = this.ez;
    if (!E) return;
    const cam = this.camPos;
    const camMoved = cam && E.camPos ? Math.hypot(cam.x - E.camPos[0], cam.z - E.camPos[1]) > 1.8 : false;
    if (E.center && Math.hypot(E.center[0] - x, E.center[1] - z) < EZ_MOVE && !camMoved) return;
    E.center = [x, z];
    if (cam) E.camPos = [cam.x, cam.z];
    const counts = E.meshes.map(() => 0);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    const white = new THREE.Color(1, 1, 1);
    const tc = new THREE.Color();
    const R = Math.ceil(EZ_R / 32);
    const gx = Math.floor(x / 32), gz = Math.floor(z / 32);
    for (let a = -R; a <= R; a++) for (let b = -R; b <= R; b++) {
      for (const it of E.grid.get(`${gx + a},${gz + b}`) || []) {
        const dist = Math.hypot(it.x - x, it.z - z);
        if (dist >= EZ_R) continue;
        // 环绕镜头转入林间时，自动收起距镜头 2.3 m 内的遮视线单棵树
        if (cam && Math.hypot(it.x - cam.x, it.z - cam.z) < 2.3 && cam.y < it.y + 13 * it.s) continue;
        const k = it.ev, n = counts[k];
        if (n >= E.meshes[k].leaves.instanceMatrix.count) continue;
        const fadeOut = 1 - smoothstep(EZ_R - EZ_FADE, EZ_R, dist);
        const scVal = it.s * 0.94 * (0.35 + 0.65 * fadeOut);
        m.compose(p.set(it.x, it.y - 0.08, it.z), q.setFromAxisAngle(Y, it.rot), s.setScalar(scVal));
        const M = E.meshes[k];
        M.leaves.setMatrixAt(n, m); M.branches.setMatrixAt(n, m);
        // 叶片：保留自然绿意与卫星明暗层次，避免向纯白过度插值产生灰白颗粒感
        const L = Math.max(1e-3, it.col.r * 0.2126 + it.col.g * 0.7152 + it.col.b * 0.0722);
        tc.copy(it.col).multiplyScalar(1 / L).lerp(white, 0.23).multiplyScalar(Math.max(0.42, Math.min(0.85, 0.30 + L * 1.8)));
        M.leaves.setColorAt(n, tc);
        M.branches.setColorAt(n, white);
        counts[k] = n + 1;
      }
    }
    E.meshes.forEach((M, k) => {
      for (const mesh of [M.leaves, M.branches]) { mesh.count = counts[k]; mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true; }
    });
    this.ezCull.value.set(x, z, EZ_R);
  }

  buildOsm(osm, { proj, ground, demLocal, index, satColor, inChunks, heightAt }) {
    const g = new THREE.Group();
    const toXZ = (pt) => proj.toLocal(pt.lon, pt.lat);
    // 建筑：未标层数的小建筑按京郊农村平房处理（檐高约 3.3 m、灰瓦双坡顶、白灰墙），
    // 其余按楼房处理（窗格立面 + 平屋顶，屋顶颜色取卫星影像）。层数、高度以 OSM 标注为准。
    const wall = { pos: [], uv: [], col: [] }, roof = { pos: [], col: [] };
    const rWall = { pos: [], uv: [], col: [] }, tile = { pos: [], uv: [], col: [] };
    const c = new THREE.Color();
    let nB = 0;
    const rnd = mulberry32(5);
    const RURAL = new Set(['yes', 'house', 'detached', 'residential', 'farm', 'farm_auxiliary', 'hut', 'shed', 'barn', 'garage', 'cabin', 'bungalow', 'semidetached_house', 'terrace', 'temple', 'religious']);
    const pushQuad = (dst, a, q, y0, y1, uScale, vScale, col, bay) => {
      const u1 = Math.max(1, Math.round(Math.hypot(q[0] - a[0], q[1] - a[1]) / uScale));
      const v1 = (y1 - y0) / vScale;
      for (const [x, y, z, u, v] of [[a[0], y0, a[1], 0, 0], [q[0], y0, q[1], u1, 0], [q[0], y1, q[1], u1, v1], [a[0], y0, a[1], 0, 0], [q[0], y1, q[1], u1, v1], [a[0], y1, a[1], 0, v1]]) {
        dst.pos.push(x, y, z); dst.uv.push(u + bay, 1 - v1 + v); dst.col.push(col.r, col.g, col.b);
      }
    };
    const tri = (dst, A, B, C, col, uv = [[0, 0], [1, 0], [0.5, 1]]) => {
      for (const [k, P] of [A, B, C].entries()) { dst.pos.push(...P); dst.uv?.push(...uv[k]); dst.col.push(col.r, col.g, col.b); }
    };
    const orientRing = (ringPts, wantPositive) => {
      const a = ringPts.reduce((acc, q, i) => { const r = ringPts[(i + 1) % ringPts.length]; return acc + (q[0] * -r[1] - r[0] * -q[1]); }, 0) / 2;
      return (a >= 0) === wantPositive ? ringPts : ringPts.slice().reverse();
    };
    for (const b of osm.buildings) {
      let pts = b.ring.slice(0, -1).map(toXZ);
      if (pts.length < 3) continue;
      const cx = pts.reduce((a, q) => a + q[0], 0) / pts.length, cz = pts.reduce((a, q) => a + q[1], 0) / pts.length;
      const bay = (Math.floor(cx) * 31 + Math.floor(cz)) & 3;
      if (index.nearest(cx, cz, 6)) continue; // 轮廓压在路线上：多半是数据误差
      pts = orientRing(pts, true);
      const holeRings = (b.holes || []).map((h) => h.slice(0, -1).map(toXZ)).filter((h) => h.length >= 3).map((h) => orientRing(h, false));
      const rectInfo = isNearlyRectangular(pts, 0.78);
      const hs = pts.map((q) => ground(q[0], q[1]));
      const hi = Math.max(...hs);
      const tagged = b.tags.height || b.tags['building:levels'];
      const isSmallRural = !tagged && Math.abs(rectInfo.area) < 320 && RURAL.has(b.tags.building || 'yes');
      // 仅无内院且接近矩形的农房才建双坡顶；L 形、四合院按真实轮廓+院落镂空拉伸，避免把院子封成整块厂房
      if (isSmallRural && rectInfo.rectangular && !holeRings.length) {
        const { cx: ocx, cz: ocz, ux, uz, vx, vz, u0, u1, v0, v1 } = rectInfo.obb;
        const P = (u, v) => [ocx + ux * u + vx * v, ocz + uz * u + vz * v];
        let corners = [P(u0, v0), P(u1, v0), P(u1, v1), P(u0, v1)];
        corners = orientRing(corners, true);
        const cornerHs = corners.map((q) => ground(q[0], q[1]));
        const lo = Math.min(...hs, ...cornerHs) - 0.85;
        const eave = hi + 3.1 + rnd() * 0.5;
        const half = Math.max(1.2, (v1 - v0) / 2), ridgeH = eave + half * (0.42 + rnd() * 0.12);
        const shade = 0.9 + rnd() * 0.1;
        c.setRGB(shade, shade * 0.98, shade * 0.93);
        for (let i = 0; i < 4; i++) pushQuad(rWall, corners[i], corners[(i + 1) % 4], lo, eave, 3.5, eave - hi, c, bay);
        const vm = (v0 + v1) / 2;
        for (const u of [u0, u1]) {
          const A = P(u, v0), B = P(u, v1), M = P(u, vm);
          const seq = u === u0 ? [B, A] : [A, B];
          tri(rWall, [seq[0][0], eave, seq[0][1]], [seq[1][0], eave, seq[1][1]], [M[0], ridgeH, M[1]], c, [[0, 1], [1, 1], [0.5, 1.2]]);
        }
        const o = 0.35, dropH = (o / half) * (ridgeH - eave);
        const tc = new THREE.Color().setRGB(0.5 + rnd() * 0.12, 0.5 + rnd() * 0.1, 0.52 + rnd() * 0.1);
        const len = u1 - u0 + 2 * o, slope = Math.hypot(half + o, ridgeH - eave + dropH);
        for (const side of [-1, 1]) {
          const vE = side < 0 ? v0 - o : v1 + o;
          const a0 = P(u0 - o, vE), a1 = P(u1 + o, vE), r0 = P(u0 - o, vm), r1 = P(u1 + o, vm);
          const yE = eave - dropH;
          const quad = side < 0
            ? [[a0, yE, 0, 0], [a1, yE, len, 0], [r1, ridgeH, len, slope], [a0, yE, 0, 0], [r1, ridgeH, len, slope], [r0, ridgeH, 0, slope]]
            : [[a1, yE, 0, 0], [a0, yE, len, 0], [r0, ridgeH, len, slope], [a1, yE, 0, 0], [r0, ridgeH, len, slope], [r1, ridgeH, 0, slope]];
          for (const [[x, z], y, u, v] of quad) { tile.pos.push(x, y, z); tile.uv.push(u, v); tile.col.push(tc.r, tc.g, tc.b); }
        }
      } else {
        const holeHs = holeRings.flatMap((h) => h.map((q) => ground(q[0], q[1])));
        const lo = Math.min(...hs, ...holeHs) - 0.85;
        const top = hi + (isSmallRural ? 3.5 + rnd() * 0.4 : buildingHeight(b.tags));
        const shade = 0.82 + rnd() * 0.2, warm = rnd();
        c.setRGB(shade, shade * (0.96 + warm * 0.03), shade * (0.9 + warm * 0.05));
        const wallDst = isSmallRural ? rWall : wall;
        const vScale = isSmallRural ? top - hi : 3;
        for (let i = 0; i < pts.length; i++) pushQuad(wallDst, pts[i], pts[(i + 1) % pts.length], lo, top, 3.5, vScale, c, bay);
        for (const h of holeRings) {
          for (let i = 0; i < h.length; i++) pushQuad(wallDst, h[i], h[(i + 1) % h.length], lo, top, 3.5, vScale, c, bay);
        }
        const shape = new THREE.Shape(pts.map((q) => new THREE.Vector2(q[0], -q[1])));
        for (const h of holeRings) shape.holes.push(new THREE.Path(h.map((q) => new THREE.Vector2(q[0], -q[1]))));
        const rg = new THREE.ShapeGeometry(shape);
        rg.rotateX(-Math.PI / 2);
        const [lon, lat] = proj.toLonLat(cx, cz);
        const rc = linColor(satColor(lon, lat) || [150, 146, 140], 1.35);
        const P = rg.attributes.position.array, I = rg.index?.array;
        const pushV = (k) => { roof.pos.push(P[k * 3], top, P[k * 3 + 2]); roof.col.push(rc.r, rc.g, rc.b); };
        if (I) for (let k = 0; k < I.length; k += 3) { pushV(I[k]); pushV(I[k + 1]); pushV(I[k + 2]); }
        rg.dispose();
      }
      nB++;
    }
    const meshOf = (attrs, mat) => {
      const geo = new THREE.BufferGeometry();
      for (const [k, v, n] of attrs) geo.setAttribute(k, new THREE.Float32BufferAttribute(v, n));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true; mesh.receiveShadow = true;
      return mesh;
    };
    if (wall.pos.length) g.add(meshOf([['position', wall.pos, 3], ['uv', wall.uv, 2], ['color', wall.col, 3]], new THREE.MeshStandardMaterial({ map: this.tex.facade, vertexColors: true, roughness: 0.8, side: THREE.DoubleSide })));
    if (rWall.pos.length) g.add(meshOf([['position', rWall.pos, 3], ['uv', rWall.uv, 2], ['color', rWall.col, 3]], new THREE.MeshStandardMaterial({ map: this.tex.rural, vertexColors: true, roughness: 0.9, side: THREE.DoubleSide })));
    if (tile.pos.length) g.add(meshOf([['position', tile.pos, 3], ['uv', tile.uv, 2], ['color', tile.col, 3]], new THREE.MeshStandardMaterial({ map: this.tex.roofTile, vertexColors: true, roughness: 0.75, side: THREE.DoubleSide })));
    if (roof.pos.length) g.add(meshOf([['position', roof.pos, 3], ['color', roof.col, 3]], new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide })));
    // 其它道路：按 OSM 等级给宽度，靠近主路时喇叭口渐宽并压低到主路边缘之下，不遮盖主路白边线
    const rp = [], ruv = [], ri = [];
    for (const r of osm.roads) {
      const pts = r.line.map(toXZ);
      if (pts.filter((q) => index.nearest(q[0], q[1], 6)).length > pts.length * 0.6) continue; // 就是骑行路线本身
      const X = [], Z = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, az] = pts[i], [bx, bz] = pts[i + 1];
        const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 3));
        for (let j = 0; j < k; j++) { X.push(ax + ((bx - ax) * j) / k); Z.push(az + ((bz - az) * j) / k); }
      }
      X.push(pts[pts.length - 1][0]); Z.push(pts[pts.length - 1][1]);
      if (X.length < 2) continue;
      // 拆掉整段压入主路行车道内部的截面，避免灰带压在主路标线上
      const runs = [];
      let cur = [];
      for (let i = 0; i < X.length; i++) {
        const nMain = index.nearest(X[i], Z[i], ROAD_HALF_W - 0.55);
        if (nMain) {
          if (cur.length >= 2) {
            cur.push([X[i], Z[i]]);
            runs.push(cur);
          }
          cur = [];
        } else {
          // 路口多取一个截面，末端埋在主路下，避免侧路与白边线之间留缝。
          if (!cur.length && i) cur.push([X[i - 1], Z[i - 1]]);
          cur.push([X[i], Z[i]]);
        }
      }
      if (cur.length >= 2) runs.push(cur);
      for (const seg of runs) {
        const baseHalf = r.width / 2;
        let along = 0, prev = null, prevNear = false, lastRow = -1;
        for (let i = 0; i < seg.length; i++) {
          const a = Math.max(0, i - 1), b = Math.min(seg.length - 1, i + 1);
          let tx = seg[b][0] - seg[a][0], tz = seg[b][1] - seg[a][1];
          const L = Math.hypot(tx, tz) || 1; tx /= L; tz /= L;
          if (i) along += Math.hypot(seg[i][0] - seg[i - 1][0], seg[i][1] - seg[i - 1][1]);
          const [cx, cz] = seg[i];
          const main = index.nearest(cx, cz, 32);
          // 只有真正横向汇入的路口才加宽，平行的对向车道保留碎石分隔带。
          const cross = main ? Math.abs((cx - main.x) * tx + (cz - main.z) * tz) / Math.max(0.01, main.dist) : 0;
          const flare = main ? smoothstep(0.2, 0.8, cross) * (1 - smoothstep(ROAD_HALF_W, ROAD_HALF_W + 9, main.dist)) : 0;
          const half = baseHalf * (1 + 0.55 * flare);
          const row = [[cx + tz * half, cz - tx * half, 0.14, along / 28], [cx - tz * half, cz + tx * half, 0.44, along / 28]];
          if (prev && (main || prevNear)) {
            drapeSideRoad([prev[0], prev[1], row[1], row[0]], CHUNK_STEP, heightAt, rp, ruv, ri);
            lastRow = -1;
          } else if (prev) {
            // 远处保持每个截面两个顶点的低模。
            const a = lastRow < 0 ? rp.length / 3 : lastRow;
            for (const [x, z, u, v] of lastRow < 0 ? [...prev, ...row] : row) {
              rp.push(x, inChunks(x, z) ? ground(x, z) + 0.028 : demLocal(x, z) + 0.4, z);
              ruv.push(u, v);
            }
            ri.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
            lastRow = a + 2;
          }
          prev = row;
          prevNear = !!main;
        }
      }
    }
    if (rp.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(ruv, 2));
      geo.setIndex(ri);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        map: this.tex.road.map, color: '#cbc9c4', roughness: 0.92,
        alphaMap: this.tex.road.alpha, alphaTest: 0.05, alphaToCoverage: true,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2, side: THREE.DoubleSide,
      }));
      mesh.receiveShadow = true;
      g.add(mesh);
    }
    // 水面：取岸线采样 20% 分位水位（避免大坝下游单个低点把整座水库拉进地下），支持湖心岛 holes 镂空与微涟漪反射
    const waterNormal = this.tex.ground.rockN;
    const waterMat = new THREE.MeshStandardMaterial({
      color: '#17465a', normalMap: waterNormal, normalScale: new THREE.Vector2(0.06, 0.06),
      roughness: 0.27, metalness: 0.08, envMapIntensity: 0.65, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
    });
    for (const lake of this.water.lakes) {
      const pts = orientRing(lake.pts, true);
      const holeRings = lake.holes.map(h => orientRing(h, false));
      const level = lake.level;
      const shape = new THREE.Shape(pts.map((q) => new THREE.Vector2(q[0], -q[1])));
      for (const h of holeRings) shape.holes.push(new THREE.Path(h.map((q) => new THREE.Vector2(q[0], -q[1]))));
      const geo = new THREE.ShapeGeometry(shape);
      geo.rotateX(-Math.PI / 2);
      geo.translate(0, level + 0.55, 0);
      // 按世界坐标铺设微涟漪法线 UV
      const wp = geo.attributes.position;
      const wuv = new Float32Array(wp.count * 2);
      for (let i = 0; i < wp.count; i++) { wuv[i * 2] = wp.getX(i) / 18; wuv[i * 2 + 1] = wp.getZ(i) / 18; }
      geo.setAttribute('uv', new THREE.BufferAttribute(wuv, 2));
      const mesh = new THREE.Mesh(geo, waterMat);
      mesh.receiveShadow = true;
      g.add(mesh);
    }
    this.buildingCount = nB;
    return g;
  }

  /**
   * GPU 草叶（scene3d-grass.js）：密度取卫星影像的植被程度，避开路面、其它道路与建筑；颜色直接取影像。
   * 偏绿处密、黄褐（冬季枯草、农田）处稀，灰白硬化地面与房顶不长。
   */
  setupGrass(world) {
    const field = new GrassField({
      ground: this.ground,
      density: (x, z) => {
        const n = this.index.nearest(x, z, 70);
        if (!n || n.dist < ROAD_HALF_W + 0.7) return 0;
        if (this.water.exclude(x, z) || this.onOtherRoad(x, z, 0.4) || this.inBuilding(x, z)) return 0;
        const [lon, lat] = this.proj.toLonLat(x, z);
        const c = this.satColor(lon, lat);
        if (!c) return 0;
        const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
        const sat = (Math.max(...c) - Math.min(...c)) / Math.max(1, Math.max(...c));
        if (lum > 135 || lum < 20 || sat < 0.1) return 0;
        const veg = (c[1] - Math.max(c[0] * 0.95, c[2])) / 20 + 0.35;
        return Math.max(0, Math.min(1, veg)) * smoothstep(ROAD_HALF_W + 0.7, ROAD_HALF_W + 2, n.dist);
      },
      color: (x, z) => { const [lon, lat] = this.proj.toLonLat(x, z); return this.satColor(lon, lat); },
      sun: (x, z, h) => this.sunVis(x, z, h),
      floatLinear: this.renderer.extensions.has('OES_texture_float_linear'),
    });
    world.add(field.group);
    return field;
  }

  /** 路线距离 d 处的位置、朝向（骑手靠右；多圈环线自动折算到单圈物理路线） */
  poseAt(dist) {
    const p = this.route.atTrack(dist);
    const dir = p.dir;
    const L1 = this.singleLapLen || this.path.d[this.path.d.length - 1];
    let d = p.routeDist;
    if (this.singleLapLen > 0 && L1 > 0 && d > L1) d %= L1;
    const P = this.path;
    const span = P.d[P.d.length - 1] || 1;
    const wrapD = (dd) => (this.loopClosed ? ((dd % span) + span) % span : Math.max(0, Math.min(span, dd)));
    const at = (rawD) => {
      const dd = wrapD(rawD);
      const i = bisect(P.d, dd);
      const f = P.d[i + 1] > P.d[i] ? Math.max(0, Math.min(1, (dd - P.d[i]) / (P.d[i + 1] - P.d[i]))) : 0;
      return [P.x[i] + (P.x[i + 1] - P.x[i]) * f, P.z[i] + (P.z[i + 1] - P.z[i]) * f];
    };
    const a = at(d - 3 * dir), b = at(d + 3 * dir), c = at(d);
    let fx = b[0] - a[0], fz = b[1] - a[1];
    const L = Math.hypot(fx, fz) || 1; fx /= L; fz /= L;
    const x = c[0] - fz * RIDE_OFFSET, z = c[1] + fx * RIDE_OFFSET;
    // 按前后轮真实接地点的高度确定姿态，起点、坡折和折返处都贴着路拱。
    const rear = this.roadHAt(wrapD(d - 0.42 * dir));
    const front = this.roadHAt(wrapD(d + 0.58 * dir));
    const y = rear + (front - rear) * 0.42 + roadCrown(RIDE_OFFSET);
    return { x, y, z, fx, fz, slope: Math.atan2(front - rear, 1) };
  }

  setGhost(dist) { this.ghostDist = dist; }

  /** 被界面遮住的边距（像素，{ top, right, bottom }） */
  setViewInset(inset) {
    this.viewInset = inset;
    this.resize();
  }

  /** 下一帧镜头直接就位（不平滑过渡），用于刚生成完或从地图切回 */
  snapCamera() {
    this.camPos = null;
    this.camYaw = null;
    this.lastHeading = null;
    this.lastFrameAt = null;
  }

  /** 画面太慢时逐级降低：环境光遮蔽半分辨率 → 关遮蔽、降多重采样与分辨率 → 降阴影精度 */
  adaptQuality(dt) {
    const P = this.perf;
    P.acc += dt; P.n++;
    if (P.acc < 3) return;
    const avg = P.acc / P.n;
    P.acc = 0; P.n = 0;
    // 以持续帧耗时判定，优先保留道路清晰度，最末档才降低渲染分辨率。
    const threshold = [48, 40, 34, 29][P.level];
    if (threshold && avg > 1 / threshold) {
      P.level++;
      if (P.level <= 2) this.post.setLevel(P.level);
      if (P.level === 2) { this.renderer.setPixelRatio(1); this.resize(); }
      if (P.level === 3) { this.sun.shadow.mapSize.set(2048, 2048); this.sun.shadow.map?.dispose(); this.sun.shadow.map = null; }
      if (P.level === 4) { this.renderer.setPixelRatio(0.82); this.resize(); }
      this.dispatchEvent(new CustomEvent('quality', { detail: { level: P.level, fps: Math.round(1 / avg) } }));
    }
  }

  /** 每帧：dist 为骑手距离（米），motion 含 speed（m/s）、cadence（rpm）、grade、moving */
  frame(dist, dt, motion = {}) {
    if (!this.ready) return;
    this.time += dt;
    for (const w of this.winds) w.uTime.value = this.time;
    const pose = this.poseAt(dist);
    const R = this.rider;
    const heading = Math.atan2(pose.fx, pose.fz);
    const moving = motion.moving !== false && ((motion.speed || 0) > 0.08 || (motion.cadence || 0) > 0.5);
    // 过弯侧倾：tan(lean) = v · 角速度 / g；暂停或静止时平滑回正
    if (this.lastHeading != null && dt > 0) {
      const dh = ((heading - this.lastHeading + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      const want = moving ? Math.max(-0.45, Math.min(0.45, Math.atan(((motion.speed || 0) * (dh / dt)) / 9.81))) : 0;
      R.lean += (want - R.lean) * (1 - Math.exp(-dt / 0.35));
    }
    this.lastHeading = heading;
    R.group.position.set(pose.x, pose.y, pose.z);
    R.group.rotation.set(0, heading, 0);
    R.group.rotateX(-pose.slope);
    R.inner.rotation.z = -R.lean;
    const cad = !moving ? 0 : (motion.cadence > 0 ? motion.cadence : (motion.speed > 0.5 ? 85 : 0));
    R.crank += (cad / 60) * Math.PI * 2 * dt;
    R.pose(R.crank, { speed: moving ? (motion.speed || 0) : 0, cadence: cad, grade: motion.grade ?? pose.slope, moving });
    const spin = moving ? ((motion.speed || 0) / 0.335) * dt : 0;
    for (const w of R.wheels) w.rotation.x += spin;

    if (this.ghostDist != null) {
      const gp = this.poseAt(this.ghostDist);
      const gSpd = (this.lastGhostDist != null && dt > 1e-4) ? Math.max(0, (this.ghostDist - this.lastGhostDist) / dt) : (moving ? 6 : 0);
      this.lastGhostDist = this.ghostDist;
      const gMoving = moving && gSpd > 0.05;
      this.ghost.group.visible = true;
      this.ghost.group.position.set(gp.x + gp.fz * 1.2, gp.y, gp.z - gp.fx * 1.2);
      this.ghost.group.rotation.set(0, Math.atan2(gp.fx, gp.fz), 0);
      this.ghost.group.rotateX(-gp.slope);
      const gCad = gMoving ? 85 : 0;
      this.ghost.crank += (gCad / 60) * Math.PI * 2 * dt;
      this.ghost.pose(this.ghost.crank, { speed: gMoving ? gSpd : 0, cadence: gCad, grade: gp.slope, moving: gMoving });
      const gSpin = gMoving ? (gSpd / 0.335) * dt : 0;
      for (const w of this.ghost.wheels) w.rotation.x += gSpin;
    } else {
      this.ghost.group.visible = false;
      this.lastGhostDist = null;
    }

    // 第三人称镜头：默认追尾微前瞻；侧转环绕或拉近特写时注视点自动收回到骑手中心，防止骑手偏出画面
    if (this.camYaw == null) this.camYaw = heading;
    const dy = ((heading - this.camYaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    this.camYaw += dy * (1 - Math.exp(-dt / 0.75));
    this.updateView();
    const yaw = this.camYaw + this.view.yaw, pitch = this.view.pitch, D = this.view.dist;
    const cam = new THREE.Vector3(
      pose.x - Math.sin(yaw) * Math.cos(pitch) * D,
      pose.y + 1.22 + Math.sin(pitch) * D,
      pose.z - Math.cos(yaw) * Math.cos(pitch) * D,
    );
    let floor = this.ground(cam.x, cam.z) + 0.85;
    // 拉远时沿视线检查路堑两岸，按比例抬升镜头，避免山坡挡住骑手。
    const targetY = pose.y + 1.05;
    const steps = Math.min(10, Math.max(2, Math.ceil(D / 8)));
    for (let i = 1; i < steps; i++) {
      const f = i / steps;
      const h = this.ground(pose.x + (cam.x - pose.x) * f, pose.z + (cam.z - pose.z) * f);
      floor = Math.max(floor, targetY + (h + 0.65 - targetY) / f);
    }
    if (cam.y < floor) cam.y = floor;
    if (!this.camPos) this.camPos = cam.clone();
    else this.camPos.lerp(cam, 1 - Math.exp(-dt / 0.1));
    this.camera.position.copy(this.camPos);
    const chaseAlign = Math.max(0, Math.cos(this.view.yaw)) ** 2;
    const distLead = smoothstep(2.6, 8.5, D);
    const lookAhead = 2.6 * chaseAlign * distLead;
    const lookY = pose.y + 0.98 + 0.16 * distLead;
    this.camera.lookAt(
      pose.x + Math.sin(this.camYaw) * lookAhead,
      lookY,
      pose.z + Math.cos(this.camYaw) * lookAhead,
    );

    // 阴影跟随骑手；按阴影贴图像素对齐避免闪烁
    const texel = (2 * SHADOW_HALF) / this.sun.shadow.mapSize.x;
    const tx = Math.round(pose.x / texel) * texel, tz = Math.round(pose.z / texel) * texel;
    this.sun.target.position.set(tx, pose.y, tz);
    this.sun.position.set(tx, pose.y, tz).addScaledVector(this.sunDir, 450);
    this.sky.position.copy(this.camera.position);
    this.clouds.mesh.position.set(this.camera.position.x, Math.max(1700, this.camera.position.y + 1100), this.camera.position.z);
    this.clouds.mat.uniforms.uTime.value = this.time;

    // 树木远近切换（带 40 m 回差），草地按骑手位置刷新
    for (const b of this.treeBuckets) {
      const d = Math.hypot(b.cx - this.camPos.x, b.cz - this.camPos.z);
      const near = b.isNear ? d < TREE_NEAR + 40 : d < TREE_NEAR;
      if (near !== b.isNear) { b.isNear = near; b.near.visible = near; b.far.visible = !near; }
    }
    this.updateEzTrees(pose.x, pose.z);
    this.grass.update(pose, this.time);
    this.post.render(dt);
    // 主循环的物理步长封顶 100 ms，直接用它会严重低估低帧率设备的耗时。
    const now = performance.now();
    const elapsed = (now - this.lastFrameAt) / 1000;
    if (this.lastFrameAt != null && elapsed > 0 && elapsed < 2 && !document.hidden) this.adaptQuality(elapsed);
    this.lastFrameAt = now;
  }

  dispose() {
    this.buildToken++;
    this.abort?.abort();
    this.clearWorld();
    this.envRT?.dispose();
    this.post.dispose();
    this.ro.disconnect();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
