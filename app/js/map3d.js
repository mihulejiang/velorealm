// 3D 地图视图：MapLibre GL + AWS Terrarium 地形（与 VeloTrace 同一套免 Key 底图），
// 支持 velotile:// 离线瓦片缓存协议、按坡度着色的路线、已骑轨迹、带方向指示的骑手标记，
// 以及逐帧平滑的第一人称 / 跟随 / 俯视 / 自由镜头。
import * as maplibregl from '../vendor/maplibre/maplibre-gl.mjs';
import { defaultTileCache, fromVeloTileUrl, toVeloTileUrl, TERRARIUM_URL_TEMPLATE } from './tile-cache.js';
import { t } from './i18n.js';

maplibregl.setWorkerUrl(new URL('../vendor/maplibre/maplibre-gl-worker.mjs', import.meta.url).href);

let protocolRegistered = false;
function ensureVeloTileProtocol() {
  if (protocolRegistered || typeof maplibregl.addProtocol !== 'function') return;
  protocolRegistered = true;
  maplibregl.addProtocol('velotile', async (params, abortController) => {
    const realUrl = fromVeloTileUrl(params.url);
    if (!realUrl) throw new Error(t`拒绝访问非白名单瓦片源：${params.url}`);
    const res = await defaultTileCache.fetchAndCacheTile(realUrl, {
      signal: abortController?.signal || null,
    });
    return { data: res.bytes };
  });
}
ensureVeloTileProtocol();

const TERRARIUM = [TERRARIUM_URL_TEMPLATE];
export const BASEMAPS = {
  satellite: { label: t`卫星`, tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], attribution: '© Esri, Maxar, Earthstar Geographics', maxzoom: 18, bg: '#161b22' },
  topo: { label: t`地形`, tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'], attribution: '© Esri, HERE, Garmin, OpenStreetMap contributors', maxzoom: 18, bg: '#ebe8e0' },
  dark: { label: t`暗色`, tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'], attribution: '© Esri, HERE, Garmin, OpenStreetMap contributors', maxzoom: 16, bg: '#222326' },
};

/** 坡度配色，与 VeloTrace gradeColor 一致的经典爬坡色阶 */
export function gradeColor(g) {
  if (g <= -4) return '#0ea5e9';
  if (g < 1.5) return '#22c55e';
  if (g < 4) return '#84cc16';
  if (g < 6.5) return '#eab308';
  if (g < 9.5) return '#f97316';
  if (g < 13) return '#ef4444';
  return '#a855f7';
}

function buildStyle(basemapId, terrain, exaggeration) {
  const b = BASEMAPS[basemapId] ?? BASEMAPS.satellite;
  const sky = basemapId === 'dark'
    ? { 'sky-color': '#0d1320', 'horizon-color': '#182233', 'fog-color': '#141922', 'sky-horizon-blend': 0.55, 'horizon-fog-blend': 0.75, 'fog-ground-blend': 0.85 }
    : { 'sky-color': '#7fa7d6', 'horizon-color': '#d9e4ef', 'fog-color': '#c9d6e3', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.8, 'fog-ground-blend': 0.85 };
  return {
    version: 8,
    sources: {
      basemap: { type: 'raster', tiles: b.tiles.map(toVeloTileUrl), tileSize: 256, maxzoom: b.maxzoom, attribution: b.attribution },
      dem: { type: 'raster-dem', tiles: TERRARIUM.map(toVeloTileUrl), tileSize: 256, maxzoom: 14, encoding: 'terrarium' },
      hillshade: { type: 'raster-dem', tiles: TERRARIUM.map(toVeloTileUrl), tileSize: 256, maxzoom: 14, encoding: 'terrarium' },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': b.bg } },
      { id: 'basemap', type: 'raster', source: 'basemap', paint: { 'raster-fade-duration': 200 } },
      { id: 'hillshade', type: 'hillshade', source: 'hillshade', layout: { visibility: terrain ? 'visible' : 'none' },
        paint: { 'hillshade-exaggeration': basemapId === 'dark' ? 0.35 : 0.4, 'hillshade-shadow-color': '#0f172a', 'hillshade-highlight-color': '#ffffff' } },
    ],
    terrain: terrain ? { source: 'dem', exaggeration } : undefined,
    sky,
  };
}

const toRad = Math.PI / 180;
function bearing(lon1, lat1, lon2, lat2) {
  const p1 = lat1 * toRad, p2 = lat2 * toRad, dl = (lon2 - lon1) * toRad;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / toRad + 360) % 360;
}
const angleDelta = (from, to) => ((to - from + 540) % 360) - 180;

export const CAMERA_MODES = {
  'first-person': { label: t`第一人称`, pitch: 74, zoom: 17.6, lookAheadM: 180, centerLeadM: 28, bearingTau: 0.55 },
  chase: { label: t`跟随`, pitch: 62, zoom: 16.3, lookAheadM: 120, centerLeadM: 0, bearingTau: 0.9 },
  overhead: { label: t`俯视`, pitch: 0, zoom: 15.2 },
  free: { label: t`自由` },
};

export class RideMap extends EventTarget {
  constructor(container, { basemap = 'satellite', terrain = true, exaggeration = 1.5 } = {}) {
    super();
    this.opts = { basemap, terrain, exaggeration };
    this.mode = 'chase';
    this.route = null;
    this.camBearing = null;
    this.camCenter = null;
    this.progressPainted = -1;
    this.styleReady = false;
    this.styleTerrain = terrain;
    this.map = new maplibregl.Map({
      container,
      style: buildStyle(basemap, terrain, exaggeration),
      center: [116.08, 39.88],
      zoom: 13,
      pitch: 0,
      maxPitch: 80,
      attributionControl: false,
      fadeDuration: 150,
      canvasContextAttributes: { antialias: true },
    });
    this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    this.ready = new Promise((resolve) => {
      let settled = false;
      const done = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.dispatchEvent(new CustomEvent('loading', { detail: { loading: false } }));
        resolve(reason);
      };
      // 离线或瓦片超时时绝不永久阻塞 boot()，5 秒兜底放行，同时 style.load 就绪即可提前放行
      const timer = setTimeout(() => done('timeout'), 5000);
      this.map.once('load', () => done('load'));
      this.map.once('style.load', () => done('style'));
      this.map.on('error', (e) => {
        const msg = String(e?.error?.message || e?.error || '');
        if (!settled && /webgl|context|style/i.test(msg)) done('error');
      });
    });
    // 用户手动拖动 / 缩放 / 旋转时，镜头交还给用户
    const release = (e) => { if (e.originalEvent && this.mode !== 'free') this.setMode('free', true); };
    ['dragstart', 'rotatestart', 'pitchstart'].forEach((ev) => this.map.on(ev, release));
    // 滚轮 / 双指缩放不退出跟随：缩放期间镜头让路，结束后记住该模式的跟随距离
    this.zoomPref = {};
    this.userZooming = false;
    this.map.on('zoomstart', (e) => { if (e.originalEvent) this.userZooming = true; });
    this.map.on('zoomend', (e) => {
      if (!this.userZooming) return;
      this.userZooming = false;
      if (this.mode !== 'free') this.zoomPref[this.mode] = this.map.getZoom();
    });
    this.map.on('style.load', () => {
      // style.load 后即可操作图层。isStyleLoaded 还等待瓦片和数据源，骑行中可能一直为 false。
      clearTimeout(this._loadFallback);
      this.styleReady = true;
      if (this.styleTerrain !== this.opts.terrain) this.setTerrain(this.opts.terrain);
      this.addRouteLayers();
      this.dispatchEvent(new CustomEvent('loading', { detail: { loading: false } }));
    });
    this.map.on('load', () => this.dispatchEvent(new CustomEvent('loading', { detail: { loading: false } })));
    this.map.on('idle', () => this.dispatchEvent(new CustomEvent('loading', { detail: { loading: false } })));

    const el = document.createElement('div');
    el.className = 'rider-marker';
    el.innerHTML = '<span class="pulse"></span><span class="heading-arrow" aria-hidden="true"></span><span class="dot"></span>';
    this.markerEl = el;
    this.marker = new maplibregl.Marker({ element: el, pitchAlignment: 'map', rotationAlignment: 'map' });
    this.riderBearing = 0;
    const gel = document.createElement('div');
    gel.className = 'ghost-marker';
    gel.title = t`幽灵骑手：个人最好`;
    this.ghostMarker = new maplibregl.Marker({ element: gel, pitchAlignment: 'map', rotationAlignment: 'map' });
    this.ghostShown = false;
    const dot = document.createElement('div');
    dot.className = 'route-preview-marker';
    this.previewMarker = new maplibregl.Marker({ element: dot });
  }

  /** 仅标记剖面上的悬停位置，不改变跟随模式或相机。 */
  setPreview(dist) {
    if (dist == null || !this.route) {
      if (this.previewVisible) this.previewMarker.remove();
      this.previewVisible = false;
      return;
    }
    const p = this.route.at(dist);
    this.previewMarker.setLngLat([p.lon, p.lat]);
    if (!this.previewVisible) this.previewMarker.addTo(this.map);
    this.previewVisible = true;
  }

  /** 幽灵骑手位置；null 隐藏 */
  setGhost(dist) {
    if (this.lastGhostDist === dist) return;
    this.lastGhostDist = dist;
    if (dist == null || !this.route) {
      if (this.ghostShown) { this.ghostMarker.remove(); this.ghostShown = false; }
      return;
    }
    const p = this.route.at(dist);
    this.ghostMarker.setLngLat([p.lon, p.lat]);
    if (!this.ghostShown) { this.ghostMarker.addTo(this.map); this.ghostShown = true; }
  }

  setMode(mode, byUser = false) {
    this.mode = mode;
    this.camBearing = null;
    this.camCenter = null;
    this.dispatchEvent(new CustomEvent('mode', { detail: { mode, byUser } }));
  }

  setBasemap(id) {
    if (this.opts.basemap === id) return;
    this.opts.basemap = id;
    this.dispatchEvent(new CustomEvent('loading', { detail: { loading: true, text: BASEMAPS[id]?.label ? t`正在加载${BASEMAPS[id].label}底图…` : t`正在加载底图…` } }));
    clearTimeout(this._loadFallback);
    this._loadFallback = setTimeout(() => this.dispatchEvent(new CustomEvent('loading', { detail: { loading: false } })), 4000);
    this.styleReady = false;
    this.styleTerrain = this.opts.terrain;
    this.layerRoute = null;
    this.map.setStyle(buildStyle(id, this.opts.terrain, this.opts.exaggeration), { diff: false });
  }

  setTerrain(on) {
    this.opts.terrain = on;
    if (!this.styleReady) return;
    this.map.setTerrain(on ? { source: 'dem', exaggeration: this.opts.exaggeration } : null);
    if (this.map.getLayer('hillshade')) this.map.setLayoutProperty('hillshade', 'visibility', on ? 'visible' : 'none');
  }

  async setRoute(route) {
    this.setPreview(null);
    this.setGhost(null);
    this.route = route;
    this.lastDist = null;
    this.progressPainted = -1;
    // 每次换线都同步着色，坡度相同的相邻区间合并。
    const stops = [gradeColor(route.grade[0])];
    let lastD = 0;
    for (let i = 1; i < route.d.length - 1; i++) {
      const color = gradeColor(route.grade[i]);
      if (color !== stops.at(-1) && route.d[i] > lastD) {
        stops.push(route.d[i] / route.length, color);
        lastD = route.d[i];
      }
    }
    this.gradeGradient = ['step', ['line-progress'], ...stops];
    if (stops.length === 1) this.gradeGradient.push(1, stops[0]);
    this.geojson = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: route.lon.map((lon, i) => [lon, route.lat[i]]) } };
    await this.ready;
    if (this.route !== route) return;
    this.addRouteLayers();
    this.marker.setLngLat([route.lon[0], route.lat[0]]).addTo(this.map);
    // 概览由 resetRide 在切换到自由镜头时执行，避免调用两次 fitBounds。
  }

  addRouteLayers() {
    const m = this.map;
    if (!this.geojson || !this.styleReady || this.layerRoute === this.route) return;
    if (m.getSource('route')) {
      m.getSource('route').setData(this.geojson);
      m.setPaintProperty('route-line', 'line-gradient', this.gradeGradient);
      for (const id of ['route-done', 'route-done-glow']) m.setPaintProperty(id, 'line-gradient', this.doneGradient(0));
    } else {
      m.addSource('route', { type: 'geojson', data: this.geojson, lineMetrics: true });
      m.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#090d16', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 6, 17, 13], 'line-opacity': 0.5 } });
      m.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-gradient': this.gradeGradient, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 8] } });
      m.addLayer({ id: 'route-done-glow', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-gradient': this.doneGradient(0), 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 9, 17, 18], 'line-blur': 4, 'line-opacity': 0.45 } });
      m.addLayer({ id: 'route-done', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-gradient': this.doneGradient(0), 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 3.5, 17, 8] } });
    }
    const ends = { type: 'FeatureCollection', features: [0, this.route.d.length - 1].map((i, k) => ({ type: 'Feature', properties: { role: k ? 'end' : 'start' }, geometry: { type: 'Point', coordinates: [this.route.lon[i], this.route.lat[i]] } })) };
    if (m.getSource('ends')) m.getSource('ends').setData(ends);
    else {
      m.addSource('ends', { type: 'geojson', data: ends });
      m.addLayer({ id: 'ends', type: 'circle', source: 'ends', paint: { 'circle-radius': 6.5, 'circle-color': ['match', ['get', 'role'], 'start', '#22c55e', '#ef4444'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5, 'circle-pitch-alignment': 'map' } });
    }
    this.layerRoute = this.route;
    this.progressPainted = -1;
  }

  doneGradient(frac) {
    const f = Math.min(0.9999, Math.max(0.0001, frac));
    return ['step', ['line-progress'], 'rgba(91,155,255,0.95)', f, 'rgba(91,155,255,0)'];
  }

  /** 全路线概览 */
  overview(duration = 900) {
    if (!this.route) return;
    try {
      const lons = this.route.lon, lats = this.route.lat;
      const bounds = [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
      // 边距随窗口变化：底部让出剖面栏；右侧数据栏已由 setViewInset 的地图内边距让出（fitBounds 会叠加）
      const { clientWidth: w, clientHeight: h } = this.map.getContainer();
      const side = Math.round(Math.min(60, w * 0.05)), bottom = Math.round(Math.min(220, h * 0.24));
      this.map.fitBounds(bounds, { padding: { top: Math.round(Math.min(110, h * 0.14)), bottom, left: side, right: side }, pitch: 50, bearing: -18, duration });
    } catch { /* 忽略离线或未就绪容器尺寸异常 */ }
  }

  /** 每帧调用：dist 为平滑后的骑手位置（米），dt 秒 */
  frame(dist, dt) {
    const r = this.route;
    if (!r) return;
    const p = r.atTrack(dist);
    const rd = p.routeDist;
    const dir = p.dir;
    if (dist !== this.lastDist) {
      this.lastDist = dist;
      this.updateMarker(r, p, rd, dir);
    }
    const frac = Math.min(1, dist / r.length);
    if (Math.abs(frac - this.progressPainted) > 0.0004 && this.styleReady && this.map.getLayer('route-done')) {
      const g = this.doneGradient(frac);
      this.map.setPaintProperty('route-done', 'line-gradient', g);
      this.map.setPaintProperty('route-done-glow', 'line-gradient', g);
      this.progressPainted = frac;
    }

    if (this.mode === 'free' || this.userZooming) return;
    this.follow(r, p, rd, dir, dt);
  }

  updateMarker(r, p, rd, dir) {
    this.marker.setLngLat([p.lon, p.lat]);
    const headPt = r.at(rd + 25 * dir);
    if (Math.hypot(headPt.lon - p.lon, headPt.lat - p.lat) > 1e-6) {
      this.riderBearing = bearing(p.lon, p.lat, headPt.lon, headPt.lat);
      if (typeof this.marker.setRotation === 'function') this.marker.setRotation(this.riderBearing);
    }
  }

  follow(r, p, rd, dir, dt) {
    const cfg = CAMERA_MODES[this.mode] || CAMERA_MODES.chase;
    const zoomTarget = this.zoomPref[this.mode] ?? cfg.zoom;
    const lookAheadM = cfg.lookAheadM || 120;
    const centerLeadM = cfg.centerLeadM || 0;
    // 镜头中心：第一人称沿路线略微前瞻；跟随模式前后 30 m 平均抹掉急弯抖动
    const cBase = centerLeadM > 0 ? r.at(rd + centerLeadM * dir) : p;
    const a = r.at(rd + (centerLeadM - 30) * dir), b = r.at(rd + (centerLeadM + 30) * dir);
    const ahead = r.at(rd + lookAheadM * dir);
    const target = [(a.lon + b.lon + cBase.lon) / 3, (a.lat + b.lat + cBase.lat) / 3];
    const k = 1 - Math.exp(-dt / (this.mode === 'first-person' ? 0.25 : 0.35));
    if (!this.camCenter) this.camCenter = target;
    else this.camCenter = [this.camCenter[0] + (target[0] - this.camCenter[0]) * k, this.camCenter[1] + (target[1] - this.camCenter[1]) * k];
    let brg = 0;
    if (this.mode === 'chase' || this.mode === 'first-person') {
      const moved = Math.hypot(ahead.lon - p.lon, ahead.lat - p.lat) > 1e-5;
      const want = moved ? bearing(p.lon, p.lat, ahead.lon, ahead.lat) : (this.camBearing ?? this.riderBearing ?? 0);
      const kb = 1 - Math.exp(-dt / (cfg.bearingTau || 0.9));
      this.camBearing = this.camBearing == null ? want : (this.camBearing + angleDelta(this.camBearing, want) * kb + 360) % 360;
      brg = this.camBearing;
    }
    const center = this.map.getCenter();
    if (Math.abs(this.camCenter[0] - center.lng) < 1e-8 && Math.abs(this.camCenter[1] - center.lat) < 1e-8
        && Math.abs(angleDelta(this.map.getBearing(), brg)) < 0.001 && Math.abs(this.map.getPitch() - cfg.pitch) < 0.001
        && Math.abs(this.map.getZoom() - zoomTarget) < 0.0001) return;
    const kz = 1 - Math.exp(-dt / 0.6);
    this.map.jumpTo({
      center: this.camCenter,
      bearing: brg,
      pitch: this.map.getPitch() + (cfg.pitch - this.map.getPitch()) * kz,
      zoom: this.map.getZoom() + (zoomTarget - this.map.getZoom()) * kz,
    });
  }

  resize() { this.map.resize(); }

  /** 被界面遮住的边距（像素，{ top, right, bottom }）：镜头中心与骑手落在剩余区域正中 */
  setViewInset({ top = 0, right = 0, bottom = 0 }) {
    const key = `${top},${right},${bottom}`;
    if (this.viewInsetKey === key) return;
    this.viewInsetKey = key;
    this.map.setPadding({ top, bottom, left: 0, right });
  }
}
