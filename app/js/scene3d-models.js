// 3D 实景模型：多簇树冠阔叶树与分层针叶树、灌木草丛、精细公路车与骑手、波形护栏。全部程序化生成。
import * as THREE from '../vendor/three/three.module.js';
import { mergeGeometries } from '../vendor/three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './scene3d-geo.js';

const UP = new THREE.Vector3(0, 1, 0);
let riderShadowTexture = null;

// 给几何体每个顶点写同一个灰度值（作为环境光遮蔽/明暗系数）
function paint(geo, v) {
  const n = geo.attributes.position.count;
  const c = new Float32Array(n * 3).fill(v);
  geo.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return geo;
}

// 阔叶多簇树冠卡片：由 3-4 个偏移副树冠组成自然轮廓，融合副簇与整冠球面法线及内部 AO (0.50..1.0)
function lobedLeafCards({ lobes, crownCenter, crownSpan, size, seed }) {
  const rnd = mulberry32(seed);
  const geos = [];
  for (const lobe of lobes) {
    const { center, radii, count } = lobe;
    const rLen = radii.length();
    for (let k = 0; k < count; k++) {
      const u = rnd() * 2 - 1;
      const a = rnd() * Math.PI * 2;
      const rr = 0.52 + 0.48 * Math.cbrt(rnd());
      const s = Math.sqrt(1 - u * u);
      const p = new THREE.Vector3(
        Math.cos(a) * s * radii.x * rr,
        u * radii.y * rr,
        Math.sin(a) * s * radii.z * rr
      ).add(center);

      const sz = size * (0.84 + rnd() * 0.34);
      const g = new THREE.PlaneGeometry(sz, sz * (0.88 + rnd() * 0.2));
      const out = p.clone().sub(center).lerp(p.clone().sub(crownCenter), 0.38);
      if (out.lengthSq() < 1e-4) out.set(0, 1, 0);
      out.normalize();

      const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), out, UP);
      g.applyMatrix4(new THREE.Matrix4().makeRotationZ(rnd() * Math.PI * 2));
      g.applyMatrix4(new THREE.Matrix4().makeRotationX((rnd() - 0.5) * 0.42));
      g.applyMatrix4(m);
      g.translate(p.x, p.y, p.z);

      const pos = g.attributes.position;
      const nor = g.attributes.normal;
      const col = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const v = new THREE.Vector3().fromBufferAttribute(pos, i);
        const nLobe = v.clone().sub(center).normalize();
        const nCrown = v.clone().sub(crownCenter).normalize();
        const nrm = nLobe.multiplyScalar(0.58).addScaledVector(nCrown, 0.42);
        nrm.y += 0.16;
        nrm.normalize();
        nor.setXYZ(i, nrm.x, nrm.y, nrm.z);

        const lobeShell = Math.min(1, v.clone().sub(center).length() / rLen * 1.62);
        const crownShell = Math.min(1, v.clone().sub(crownCenter).length() / crownSpan);
        const sky = Math.max(0, Math.min(1, (v.y - (crownCenter.y - crownSpan * 0.75)) / (crownSpan * 1.5)));
        const ao = Math.min(1, 0.50 + 0.50 * (0.52 * lobeShell + 0.28 * crownShell + 0.20 * sky));
        col.set([ao, ao, ao], i * 3);
      }
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geos.push(g);
    }
  }
  return mergeGeometries(geos);
}

// 针叶分层圆锥卡片：带不规则轮生层阶与自然下垂枝条
function coniferTierCards({ base, height, radius, layers = 8, count, size, seed, droop = 0.52 }) {
  const rnd = mulberry32(seed);
  const geos = [];
  for (let k = 0; k < count; k++) {
    const layerIdx = Math.min(layers - 1, Math.floor((k / count) * layers));
    const layerT = layerIdx / layers;
    const intra = (((k / count) * layers) - layerIdx) / layers;
    const y = base + (layerT + intra * 0.72) * height + (rnd() - 0.5) * 0.22;
    const t = Math.max(0, Math.min(1, (y - base) / height));
    const tierWobble = 0.84 + 0.30 * Math.sin(layerIdx * 2.3 + seed);
    const r = radius * Math.pow(1 - t * 0.90, 0.88) * tierWobble * (0.58 + 0.48 * Math.sqrt(rnd()));
    const a = rnd() * Math.PI * 2;
    const p = new THREE.Vector3(Math.cos(a) * r * 0.72, y, Math.sin(a) * r * 0.72);

    const sz = size * (1.18 - t * 0.62) * (0.82 + rnd() * 0.36);
    const g = new THREE.PlaneGeometry(sz, sz * 0.72);
    const out = new THREE.Vector3(p.x, 0.22 * radius, p.z);
    if (out.lengthSq() < 1e-4) out.set(0, 0, 1);
    out.normalize();

    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), out, UP);
    g.applyMatrix4(new THREE.Matrix4().makeRotationZ((rnd() - 0.5) * 1.1));
    g.applyMatrix4(new THREE.Matrix4().makeRotationX(droop + (rnd() - 0.5) * 0.18));
    g.applyMatrix4(m);
    g.translate(p.x, p.y, p.z);

    const pos = g.attributes.position;
    const nor = g.attributes.normal;
    const col = new Float32Array(pos.count * 3);
    const axis = new THREE.Vector3(0, p.y, 0);
    const localMaxR = Math.max(0.35, radius * (1 - t * 0.85));
    for (let i = 0; i < pos.count; i++) {
      const v = new THREE.Vector3().fromBufferAttribute(pos, i);
      const nrm = v.clone().sub(axis);
      nrm.y = Math.max(nrm.y, 0) + 0.38;
      nrm.normalize();
      nor.setXYZ(i, nrm.x, nrm.y, nrm.z);

      const radial = Math.min(1, Math.hypot(v.x, v.z) / localMaxR);
      const heightFactor = Math.max(0, Math.min(1, (v.y - base) / height));
      const ao = Math.min(1, 0.50 + 0.50 * (0.68 * radial + 0.32 * heightFactor));
      col.set([ao, ao, ao], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geos.push(g);
  }
  return mergeGeometries(geos);
}

// 树干与伸向副树冠的分枝
function trunk({ height, r0, r1, lobes = null, branches = 0, seed = 1, crownY = 0 }) {
  const rnd = mulberry32(seed);
  const parts = [paint(new THREE.CylinderGeometry(r1, r0, height, 8, 1, true).translate(0, height / 2, 0), 0.9)];
  if (lobes && lobes.length) {
    for (let b = 0; b < lobes.length; b++) {
      const target = lobes[b].center;
      const start = new THREE.Vector3(0, height * (0.72 + 0.06 * (b % 3)), 0);
      const end = start.clone().lerp(target, 0.78);
      const dir = new THREE.Vector3().subVectors(end, start);
      const len = dir.length();
      if (len < 0.3) continue;
      const g = new THREE.CylinderGeometry(r1 * 0.34, r1 * 0.68, len, 6, 1, true).translate(0, len / 2, 0);
      const q = new THREE.Quaternion().setFromUnitVectors(UP, dir.normalize());
      g.applyMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(q));
      g.translate(start.x, start.y, start.z);
      parts.push(paint(g, 0.84));
    }
  } else {
    for (let b = 0; b < branches; b++) {
      const a = (b / branches) * Math.PI * 2 + rnd();
      const len = 1.4 + rnd() * 1.6;
      const g = new THREE.CylinderGeometry(r1 * 0.35, r1 * 0.7, len, 5, 1, true).translate(0, len / 2, 0);
      g.applyMatrix4(new THREE.Matrix4().makeRotationZ(0.58 + rnd() * 0.38));
      g.applyMatrix4(new THREE.Matrix4().makeRotationY(a));
      g.translate(0, crownY - 0.8 - rnd() * 1.2, 0);
      parts.push(paint(g, 0.85));
    }
  }
  return mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)));
}

// 树木变体：阔叶树高 11.5-13.8 m（3-4 簇树冠，64-72 片卡片），针叶树高 13.2-15.0 m（分层锥冠）
export function treeVariants() {
  const broadSpecs = [
    {
      // 约 12.5 m 高的自然分簇阔叶树（68 张卡片）
      trunkH: 5.2,
      size: 2.08,
      crownCenter: new THREE.Vector3(0, 9.2, 0),
      crownSpan: 3.9,
      lobes: [
        { center: new THREE.Vector3(-1.35, 8.3, 0.65), radii: new THREE.Vector3(2.25, 1.95, 2.15), count: 18 },
        { center: new THREE.Vector3(1.42, 8.7, -0.55), radii: new THREE.Vector3(2.2, 2.05, 2.1), count: 18 },
        { center: new THREE.Vector3(0.15, 10.35, 0.2), radii: new THREE.Vector3(2.3, 2.1, 2.25), count: 19 },
        { center: new THREE.Vector3(-0.35, 8.9, -1.28), radii: new THREE.Vector3(1.95, 1.8, 1.95), count: 13 },
      ],
    },
    {
      // 约 13.7 m 高的挺拔高冠阔叶树（72 张卡片）
      trunkH: 5.8,
      size: 1.98,
      crownCenter: new THREE.Vector3(0, 10.1, 0),
      crownSpan: 4.1,
      lobes: [
        { center: new THREE.Vector3(-1.2, 8.9, -0.6), radii: new THREE.Vector3(2.05, 2.1, 2.0), count: 18 },
        { center: new THREE.Vector3(1.25, 9.4, 0.65), radii: new THREE.Vector3(2.1, 2.15, 2.05), count: 18 },
        { center: new THREE.Vector3(-0.25, 11.15, 0.25), radii: new THREE.Vector3(2.15, 2.15, 2.1), count: 21 },
        { center: new THREE.Vector3(0.45, 10.2, -1.15), radii: new THREE.Vector3(1.9, 1.95, 1.9), count: 15 },
      ],
    },
    {
      // 约 11.7 m 高的舒展宽冠阔叶树（66 张卡片）
      trunkH: 4.8,
      size: 2.2,
      crownCenter: new THREE.Vector3(0.1, 8.5, 0),
      crownSpan: 4.2,
      lobes: [
        { center: new THREE.Vector3(-1.65, 7.85, 0.45), radii: new THREE.Vector3(2.45, 1.85, 2.25), count: 22 },
        { center: new THREE.Vector3(1.7, 8.05, -0.4), radii: new THREE.Vector3(2.4, 1.9, 2.25), count: 22 },
        { center: new THREE.Vector3(0.1, 9.65, 0.15), radii: new THREE.Vector3(2.5, 2.0, 2.35), count: 22 },
      ],
    },
  ];

  const broad = broadSpecs.map((v, i) => ({
    kind: 1,
    leaves: lobedLeafCards({
      lobes: v.lobes,
      crownCenter: v.crownCenter,
      crownSpan: v.crownSpan,
      size: v.size,
      seed: 100 + i * 17,
    }),
    trunk: trunk({
      height: v.trunkH,
      r0: 0.27,
      r1: 0.16,
      lobes: v.lobes,
      seed: 200 + i * 13,
      crownY: v.crownCenter.y,
    }),
  }));

  const conifer = [
    // 树顶约 13.5 m 与 14.7 m
    { base: 2.2, height: 11.8, radius: 2.85, layers: 8, count: 68, size: 2.2 },
    { base: 1.9, height: 13.2, radius: 2.45, layers: 9, count: 72, size: 2.1 },
  ].map((v, i) => ({
    kind: 2,
    leaves: coniferTierCards({ ...v, seed: 300 + i * 19, droop: 0.5 }),
    trunk: trunk({ height: v.base + v.height * 0.9, r0: 0.25, r1: 0.06, seed: 400 + i * 11 }),
  }));

  return [...broad, ...conifer];
}

// 远景低模树（高度约 12.6-14.3 m）：阔叶由 3 个偏移二十面体融合，针叶由双层锥冠组成
export function farTreeGeometry(kind) {
  const parts = [];
  if (kind === 2) {
    const lower = new THREE.ConeGeometry(2.75, 7.2, 6).translate(0, 6.0, 0).toNonIndexed();
    const upper = new THREE.ConeGeometry(2.05, 7.6, 6).translate(0, 10.4, 0).toNonIndexed();
    for (const g of [lower, upper]) {
      const pos = g.attributes.position;
      const nor = g.attributes.normal;
      for (let i = 0; i < pos.count; i++) {
        const v = new THREE.Vector3().fromBufferAttribute(pos, i);
        const n = new THREE.Vector3(v.x, Math.max(0.35, (v.y - 7.5) * 0.25 + 0.55), v.z).normalize();
        nor.setXYZ(i, n.x, n.y, n.z);
      }
      parts.push(paint(g, 0.85));
    }
    parts.push(paint(new THREE.CylinderGeometry(0.14, 0.24, 5.2, 5, 1, true).translate(0, 2.6, 0).toNonIndexed(), 0.36));
  } else {
    const cCenter = new THREE.Vector3(0, 8.9, 0);
    const lobes = [
      { r: 2.45, sx: 1.08, sy: 0.92, sz: 1.05, p: [-1.35, 8.3, 0.55] },
      { r: 2.4, sx: 1.05, sy: 0.95, sz: 1.04, p: [1.38, 8.6, -0.5] },
      { r: 2.8, sx: 1.06, sy: 0.98, sz: 1.06, p: [0.05, 10.3, 0.1] },
    ];
    for (const l of lobes) {
      const g = new THREE.IcosahedronGeometry(l.r, 0)
        .scale(l.sx, l.sy, l.sz)
        .translate(l.p[0], l.p[1], l.p[2]);
      const nonIdx = g.index ? g.toNonIndexed() : g;
      const pos = nonIdx.attributes.position;
      const nor = nonIdx.attributes.normal;
      const lc = new THREE.Vector3(l.p[0], l.p[1], l.p[2]);
      for (let i = 0; i < pos.count; i++) {
        const v = new THREE.Vector3().fromBufferAttribute(pos, i);
        const n = v.clone().sub(lc).normalize().lerp(v.clone().sub(cCenter).normalize(), 0.45).normalize();
        nor.setXYZ(i, n.x, n.y, n.z);
      }
      parts.push(paint(nonIdx, 0.86));
    }
    parts.push(paint(new THREE.CylinderGeometry(0.15, 0.25, 6.2, 5, 1, true).translate(0, 3.1, 0).toNonIndexed(), 0.36));
  }
  return mergeGeometries(parts);
}

// 路侧灌木丛：约 18 张交叉倾斜叶片卡片组成的半球状体积灌木（半径 ~1.05 m，高度 ~0.92 m）
export function shrubGeometry(seed = 1) {
  const rnd = mulberry32(seed);
  const geos = [];
  const count = 18;
  const domeCenter = new THREE.Vector3(0, 0.14, 0);
  for (let k = 0; k < count; k++) {
    const ring = k / count;
    const a = k * 2.39996 + (rnd() - 0.5) * 0.45;
    const rad = (0.20 + 0.58 * Math.sqrt(ring)) * (0.86 + rnd() * 0.24);
    const y = 0.25 + (1 - ring * 0.55) * 0.28 + (rnd() - 0.5) * 0.08;
    const p = new THREE.Vector3(Math.cos(a) * rad, y, Math.sin(a) * rad);

    const w = 0.68 + rnd() * 0.24;
    const h = 0.54 + rnd() * 0.20;
    const g = new THREE.PlaneGeometry(w, h);
    const out = new THREE.Vector3(p.x, 0.36 + rnd() * 0.25, p.z).normalize();
    const m = new THREE.Matrix4().lookAt(new THREE.Vector3(), out, UP);
    g.applyMatrix4(new THREE.Matrix4().makeRotationZ((rnd() - 0.5) * 1.4));
    g.applyMatrix4(new THREE.Matrix4().makeRotationX((rnd() - 0.5) * 0.45));
    g.applyMatrix4(m);
    g.translate(p.x, Math.max(h * 0.36, p.y), p.z);

    const pos = g.attributes.position;
    const nor = g.attributes.normal;
    const col = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const v = new THREE.Vector3().fromBufferAttribute(pos, i);
      const nrm = v.clone().sub(domeCenter);
      nrm.y = Math.max(0.24, nrm.y + 0.18);
      nrm.normalize();
      nor.setXYZ(i, nrm.x, nrm.y, nrm.z);

      const shell = Math.min(1, Math.hypot(v.x / 1.05, Math.max(0, v.y) / 0.92, v.z / 1.05));
      const topLift = Math.max(0, Math.min(1, v.y / 0.92));
      const ao = Math.min(1, Math.max(0.52, 0.52 + 0.48 * (0.62 * shell + 0.38 * topLift)));
      col.set([ao, ao, ao], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geos.push(g);
  }
  return mergeGeometries(geos);
}

// 草丛：三片交叉卡片
export function grassClumpGeometry() {
  const geos = [];
  for (let k = 0; k < 3; k++) {
    const g = new THREE.PlaneGeometry(0.75, 0.48).translate(0, 0.24, 0);
    g.rotateY((k * Math.PI) / 3);
    const n = g.attributes.normal;
    for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
    geos.push(g);
  }
  return mergeGeometries(geos);
}

// W 型波形梁截面沿 z 拉伸 1 m（实例按段长缩放）
export function guardrailBeamGeometry() {
  const s = new THREE.Shape();
  const pts = [[0, -0.155], [0.035, -0.12], [0.012, -0.06], [0.04, 0], [0.012, 0.06], [0.035, 0.12], [0, 0.155]];
  s.moveTo(pts[0][0], pts[0][1]);
  for (const [x, y] of pts.slice(1)) s.lineTo(x, y);
  for (const [x, y] of pts.slice().reverse()) s.lineTo(x - 0.006, y);
  const g = new THREE.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false, steps: 1 });
  g.translate(0, 0, -0.5);
  return g;
}

// 双轮接地柔和阴影贴图（64x64 RGBA DataTexture，围绕前后轮接地点对称，侧倾时保持贴地）
function getRiderContactShadowTexture() {
  if (riderShadowTexture) return riderShadowTexture;
  const W = 64;
  const H = 64;
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const ny = (y + 0.5) / H * 2 - 1; // -1..+1 对应平面长度 1.85 m（半长 0.925 m）
    for (let x = 0; x < W; x++) {
      const nx = (x + 0.5) / W * 2 - 1; // -1..+1 对应平面宽度 0.55 m（半宽 0.275 m）
      // 前后轮接地点距离中心 z=0.08 均为 ±0.50 m -> ny = ±0.54
      const rearPatch = Math.exp(-(nx * nx / 0.065 + Math.pow(ny - 0.54, 2) / 0.065));
      const frontPatch = Math.exp(-(nx * nx / 0.065 + Math.pow(ny + 0.54, 2) / 0.065));
      const bodyAmbient = Math.exp(-(nx * nx / 0.26 + ny * ny / 0.42));
      const edgeFade = Math.max(0, 1 - Math.pow(Math.max(Math.abs(nx), Math.abs(ny)), 4));
      const alpha = Math.min(1, (0.42 * bodyAmbient + 0.46 * rearPatch + 0.46 * frontPatch) * edgeFade);
      const idx = (y * W + x) * 4;
      data[idx] = 10;
      data[idx + 1] = 14;
      data[idx + 2] = 20;
      data[idx + 3] = Math.round(alpha * 150);
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  riderShadowTexture = tex;
  return tex;
}

// 骑手 + 54 码气动公路车，面向 +z。返回 {group, inner, wheels, pose, crank, lean}
export function buildRider({ jersey = '#2f6fe4', accent = '#f5f7fa', ghost = false } = {}) {
  const g = new THREE.Group();
  const inner = new THREE.Group(); // 压弯侧倾组
  g.add(inner);

  if (!ghost) {
    const shadowMat = new THREE.MeshBasicMaterial({
      map: getRiderContactShadowTexture(),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 1.85).rotateX(-Math.PI / 2), shadowMat);
    shadowPlane.position.set(0, 0.008, 0.08);
    shadowPlane.renderOrder = 1;
    g.add(shadowPlane);
  }

  const std = (color, o = {}) => new THREE.MeshStandardMaterial({
    color,
    roughness: 0.6,
    metalness: 0,
    ...(ghost ? {
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      color: '#c4b5fd',
      emissive: '#6d5bd0',
      emissiveIntensity: 0.4,
    } : {}),
    ...o,
  });

  const mFrame = std('#16181d', { roughness: 0.32, metalness: 0.32 });
  const mAccent = std('#e11d48', { roughness: 0.34, metalness: 0.12 });
  const mRim = std('#101216', { roughness: 0.28, metalness: 0.42 });
  const mTire = std('#1d1e21', { roughness: 0.9 });
  const mMetal = std('#c0c6cf', { roughness: 0.26, metalness: 0.9, side: THREE.DoubleSide });
  const mDarkMetal = std('#343942', { roughness: 0.32, metalness: 0.82, side: THREE.DoubleSide });
  const mSkin = std('#d9a582', { roughness: 0.68 });
  const mJersey = std(jersey, { roughness: 0.74 });
  const mJersey2 = std(accent, { roughness: 0.72 });
  const mBib = std('#15161a', { roughness: 0.8 });
  const mShoe = std('#f8fafc', { roughness: 0.45 });
  const mSock = std('#f8fafc', { roughness: 0.78 });
  const mHelmet = std('#f8fafc', { roughness: 0.32 });
  const mGlass = std('#162330', { roughness: 0.08, metalness: 0.72, side: THREE.DoubleSide });

  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const addTo = (parent, mesh) => {
    mesh.castShadow = !ghost;
    parent.add(mesh);
    return mesh;
  };
  const add = (mesh) => addTo(inner, mesh);

  const tubeIn = (parent, a, b, rTop, rBot, m, seg = 10, scaleX = 1, scaleZ = 1) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const mesh = addTo(parent, new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, 1, seg), m));
    mesh.position.copy(a).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
    mesh.scale.set(scaleX, len, scaleZ);
    return mesh;
  };
  const tube = (a, b, r, m, seg = 10) => tubeIn(inner, a, b, r, r, m, seg, 1, 1);
  const aeroTube = (a, b, rTop, rBot, m, sx = 0.72, sz = 1.28, seg = 12) => tubeIn(inner, a, b, rTop, rBot, m, seg, sx, sz);

  const limbIn = (parent, r, m, baseLen = 0.18) => addTo(parent, new THREE.Mesh(new THREE.CapsuleGeometry(r, baseLen, 6, 12), m));
  const placeLimb = (mesh, a, b, r, sx = 1, sz = 1, baseLen = 0.18) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    mesh.position.copy(a).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(UP, dir.normalize());
    mesh.scale.set(sx, Math.max(0.25, len / (baseLen + 2 * r)), sz);
  };

  // 精确对齐的前后轮与花鼓坐标：后轮 z=-0.42，前轮 z=0.58，五通 bb=(0, 0.275, 0)
  const bb = V(0, 0.275, 0);
  const rearHub = V(0, 0.335, -0.42);
  const frontHub = V(0, 0.335, 0.58);

  const wheels = [];
  for (let wi = 0; wi < 2; wi++) {
    const z = wi === 0 ? rearHub.z : frontHub.z;
    const w = new THREE.Group();
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.321, 0.0145, 10, 48), mTire);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.292, 0.023, 8, 48), mRim);
    rim.scale.set(1, 1, 0.5);
    for (const m of [tire, rim]) {
      m.rotation.y = Math.PI / 2;
      m.castShadow = !ghost;
      w.add(m);
    }
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.092, 12).rotateZ(Math.PI / 2), mDarkMetal);
    w.add(hub);

    // 左侧镂空环形碟刹盘片与五爪支架 (x = -0.042，避免实心圆盘感)
    const rotorTrack = new THREE.Mesh(new THREE.RingGeometry(0.056, 0.075, 28).rotateY(Math.PI / 2), mMetal);
    rotorTrack.position.x = -0.042;
    w.add(rotorTrack);
    const rotorHub = new THREE.Mesh(new THREE.RingGeometry(0.020, 0.031, 16).rotateY(Math.PI / 2), mDarkMetal);
    rotorHub.position.x = -0.0415;
    w.add(rotorHub);
    for (let arm = 0; arm < 5; arm++) {
      const spArm = new THREE.Mesh(new THREE.BoxGeometry(0.0025, 0.034, 0.007), mDarkMetal);
      const aArm = (arm / 5) * Math.PI * 2 + 0.3;
      spArm.position.set(-0.0415, Math.cos(aArm) * 0.043, Math.sin(aArm) * 0.043);
      spArm.rotation.x = aArm + 0.32;
      w.add(spArm);
    }

    // 后轮右侧镂空阶梯飞轮组 (+x 传动侧)
    if (wi === 0) {
      for (const [ri, ro, ox] of [[0.019, 0.054, 0.029], [0.019, 0.046, 0.034], [0.018, 0.038, 0.039], [0.016, 0.029, 0.044]]) {
        const cog = new THREE.Mesh(new THREE.RingGeometry(ri, ro, 22).rotateY(Math.PI / 2), mMetal);
        cog.position.x = ox;
        w.add(cog);
      }
    }

    // 16 根编织气动辐条
    for (let k = 0; k < 16; k++) {
      const sp = new THREE.Mesh(new THREE.CylinderGeometry(0.0018, 0.0018, 0.275, 4), mMetal);
      sp.position.y = 0.138;
      const pivot = new THREE.Group();
      pivot.add(sp);
      pivot.rotation.x = (k / 16) * Math.PI * 2;
      pivot.position.x = (k % 2 ? 1 : -1) * 0.016;
      w.add(pivot);
    }
    w.position.set(0, 0.335, z);
    inner.add(w);
    wheels.push(w);
  }

  // 气动公路车架与前叉（无悬空错位）
  const seatTop = V(0, 0.755, -0.175);
  const stayDrop = V(0, 0.69, -0.151); // 落肩后上叉与立管交点
  const headTop = V(0, 0.79, 0.395);
  const headBot = V(0, 0.64, 0.44);

  const bbShell = add(new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.086, 14).rotateZ(Math.PI / 2), mFrame));
  bbShell.position.copy(bb);

  aeroTube(bb, seatTop, 0.018, 0.021, mFrame, 0.72, 1.32); // 气动立管
  aeroTube(seatTop, V(0, 0.778, 0.392), 0.016, 0.02, mFrame, 0.86, 1.18); // 压缩上管
  aeroTube(bb, headBot, 0.022, 0.027, mFrame, 0.74, 1.34); // 粗壮气动下管
  tube(headBot, headTop, 0.022, mAccent, 14); // 头管配色高亮

  for (const s of [-1, 1]) {
    // 后下叉 (y = 0.275 -> 0.335, z = 0 -> -0.42)
    aeroTube(V(s * 0.035, 0.275, -0.012), V(s * 0.048, rearHub.y, rearHub.z), 0.009, 0.014, mFrame, 0.68, 1.35, 10);
    // 落肩后上叉 (y = 0.69 -> 0.335, z = -0.151 -> -0.42)
    tube(V(s * 0.016, stayDrop.y, stayDrop.z), V(s * 0.048, rearHub.y, rearHub.z), 0.0075, mFrame, 8);
    // 锥形气动前叉 (headBot -> frontHub)
    aeroTube(V(s * 0.034, headBot.y - 0.006, headBot.z + 0.004), V(s * 0.046, frontHub.y, frontHub.z), 0.009, 0.016, mFrame, 0.58, 1.45, 10);
  }
  // 前叉肩桥与前后碟刹卡钳 (左侧 x = -0.044)
  tube(V(-0.034, headBot.y - 0.004, headBot.z + 0.003), V(0.034, headBot.y - 0.004, headBot.z + 0.003), 0.014, mFrame, 10);
  const rearCaliper = add(new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.034, 0.048), mDarkMetal));
  rearCaliper.position.set(-0.044, 0.372, -0.356);
  rearCaliper.rotation.x = -0.55;
  const frontCaliper = add(new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.042, 0.034), mDarkMetal));
  frontCaliper.position.set(-0.044, 0.392, 0.53);
  frontCaliper.rotation.x = -0.38;

  // 气动座管 + 雕塑感竞赛坐垫（弧形窄鼻 + 尾翼支撑 + 金属座弓）
  const saddleClamp = V(0, 0.872, -0.218);
  aeroTube(seatTop, saddleClamp, 0.013, 0.015, mFrame, 0.65, 1.35, 10);
  const saddleCurve = new THREE.CatmullRomCurve3([
    V(0, 0.886, -0.075),
    V(0, 0.883, -0.155),
    V(0, 0.889, -0.225),
    V(0, 0.896, -0.272),
  ]);
  const saddleSpine = add(new THREE.Mesh(new THREE.TubeGeometry(saddleCurve, 14, 0.022, 10, false), mBib));
  saddleSpine.scale.set(1.25, 0.46, 1);
  for (const s of [-1, 1]) {
    const wing = add(new THREE.Mesh(new THREE.SphereGeometry(0.046, 12, 10), mBib));
    wing.scale.set(0.88, 0.24, 1.48);
    wing.position.set(s * 0.034, 0.892, -0.238);
    wing.rotation.y = s * -0.18;
    wing.rotation.x = 0.08;
    tube(V(s * 0.018, 0.868, -0.245), V(s * 0.012, 0.874, -0.135), 0.003, mMetal, 6);
  }

  // 碗组垫圈、一体把立、弯把与 STI 手变头 (V(±0.20, 0.87, 0.57))
  const stemBase = V(0, 0.818, 0.386);
  const stemTip = V(0, 0.836, 0.498);
  tube(headTop, stemBase, 0.018, mFrame, 10);
  aeroTube(stemBase, stemTip, 0.015, 0.016, mFrame, 0.95, 1.15, 10);

  for (const s of [-1, 1]) {
    const barCurve = new THREE.CatmullRomCurve3([
      stemTip,
      V(s * 0.175, 0.836, 0.498),
      V(s * 0.20, 0.842, 0.562),
      V(s * 0.20, 0.755, 0.602),
      V(s * 0.20, 0.702, 0.535),
    ]);
    add(new THREE.Mesh(new THREE.TubeGeometry(barCurve, 20, 0.0125, 8, false), mFrame));

    // STI 手变头主体与刹车拨杆
    const hood = add(new THREE.Mesh(new THREE.CapsuleGeometry(0.019, 0.052, 5, 10), mBib));
    hood.position.set(s * 0.20, 0.866, 0.568);
    hood.rotation.x = 0.62;
    const hoodPeak = add(new THREE.Mesh(new THREE.SphereGeometry(0.019, 10, 8), mBib));
    hoodPeak.position.set(s * 0.20, 0.888, 0.586);
    tube(V(s * 0.20, 0.862, 0.588), V(s * 0.20, 0.772, 0.608), 0.0042, mDarkMetal, 6);
  }

  // 右侧 (+x = 0.055) 镂空四爪 52/36T 双盘牙盘、后拨与上下链条
  const outerRing = add(new THREE.Mesh(new THREE.RingGeometry(0.078, 0.105, 32).rotateY(Math.PI / 2), mDarkMetal));
  outerRing.position.set(0.055, bb.y, bb.z);
  const outerTeeth = add(new THREE.Mesh(new THREE.TorusGeometry(0.104, 0.0022, 6, 36).rotateY(Math.PI / 2), mMetal));
  outerTeeth.position.set(0.055, bb.y, bb.z);
  const innerRing = add(new THREE.Mesh(new THREE.RingGeometry(0.054, 0.074, 24).rotateY(Math.PI / 2), mMetal));
  innerRing.position.set(0.048, bb.y, bb.z);
  for (let arm = 0; arm < 4; arm++) {
    const spider = add(new THREE.Mesh(new THREE.BoxGeometry(0.0045, 0.082, 0.017), mDarkMetal));
    const aArm = (arm / 4) * Math.PI * 2 + 0.42;
    spider.position.set(0.054, bb.y + Math.cos(aArm) * 0.046, bb.z + Math.sin(aArm) * 0.046);
    spider.rotation.x = aArm;
  }

  // 后拨导轮架与上下链条连接
  tube(V(0.048, rearHub.y, rearHub.z), V(0.052, 0.258, -0.426), 0.007, mDarkMetal, 6);
  const pulley = add(new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.005, 12).rotateZ(Math.PI / 2), mDarkMetal));
  pulley.position.set(0.052, 0.256, -0.426);
  tube(V(0.044, 0.376, rearHub.z), V(0.055, bb.y + 0.103, bb.z), 0.0038, mMetal, 6); // 上链条
  tube(V(0.052, 0.242, -0.426), V(0.055, bb.y - 0.103, bb.z), 0.0038, mMetal, 6); // 下链条

  // 骑手人体：骨盆稳坐坐垫，上半身置于以 hip 为枢轴的 upper 子组中以支持踩踏微幅律动
  const hip = V(0, 0.93, -0.18);
  const pelvis = add(new THREE.Mesh(new THREE.SphereGeometry(0.136, 14, 12), mBib));
  pelvis.position.set(0, 0.94, -0.168);
  pelvis.scale.set(1.06, 0.8, 1.14);

  const upper = new THREE.Group();
  upper.position.copy(hip);
  inner.add(upper);
  const U = (x, y, z) => new THREE.Vector3(x - hip.x, y - hip.y, z - hip.z);

  // 自然弓背曲线：腰背段 + 胸背段两截平滑重叠胶囊体
  const lumbarA = U(0, 0.945, -0.17);
  const midBack = U(0, 1.135, 0.025);
  const chestA = U(0, 1.105, 0.0);
  const shoulderCenter = U(0, 1.248, 0.268);

  const placeTorsoSeg = (a, b, r, lenSeg, sx, sz, mat) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const mesh = addTo(upper, new THREE.Mesh(new THREE.CapsuleGeometry(r, lenSeg, 7, 16), mat));
    mesh.position.copy(a).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(UP, dir.clone().normalize());
    mesh.scale.set(sx, 1, sz);
    return mesh;
  };
  const lumbarMesh = placeTorsoSeg(lumbarA, midBack, 0.134, 0.16, 1.0, 0.78, mJersey);
  const chestMesh = placeTorsoSeg(chestA, shoulderCenter, 0.144, 0.19, 1.07, 0.76, mJersey);

  // 胸背撞色环带
  const stripe = addTo(upper, new THREE.Mesh(new THREE.CapsuleGeometry(0.147, 0.055, 5, 16), mJersey2));
  stripe.scale.set(1.08, 1, 0.77);
  stripe.position.copy(chestA).lerp(shoulderCenter, 0.48);
  stripe.quaternion.copy(chestMesh.quaternion);

  // 骑行服后背三联口袋
  for (const px of [-0.072, 0, 0.072]) {
    const pocket = addTo(upper, new THREE.Mesh(new THREE.BoxGeometry(0.064, 0.105, 0.026), mJersey));
    pocket.position.copy(U(px, 1.065, -0.135));
    pocket.quaternion.copy(lumbarMesh.quaternion);
    const trim = addTo(upper, new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.012, 0.028), mJersey2));
    trim.position.copy(U(px, 1.102, -0.098));
    trim.quaternion.copy(lumbarMesh.quaternion);
  }

  // 颈部、头部、带进气孔与 Kamm 气动尾锥的头盔、环绕式骑行风镜
  tubeIn(upper, U(0, 1.248, 0.275), U(0, 1.328, 0.368), 0.046, 0.052, mSkin, 10);
  const head = addTo(upper, new THREE.Mesh(new THREE.SphereGeometry(0.093, 16, 14), mSkin));
  head.position.copy(U(0, 1.385, 0.425));
  head.scale.set(0.93, 1.02, 1.06);

  const helmetGroup = new THREE.Group();
  helmetGroup.position.copy(U(0, 1.415, 0.412));
  helmetGroup.rotation.x = 0.22;
  upper.add(helmetGroup);

  const helmetShell = addTo(helmetGroup, new THREE.Mesh(new THREE.SphereGeometry(0.122, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.56), mHelmet));
  helmetShell.scale.set(0.95, 0.88, 1.26);

  // Kamm-tail 黑色气动尾锥与顶部黑色散热风道
  const kammTail = addTo(helmetGroup, new THREE.Mesh(new THREE.ConeGeometry(0.068, 0.095, 10), mFrame));
  kammTail.scale.set(1.05, 1, 0.68);
  kammTail.rotation.x = -Math.PI * 0.46;
  kammTail.position.set(0, 0.024, -0.145);

  for (const vx of [-0.046, 0, 0.046]) {
    const vent = addTo(helmetGroup, new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.016, 0.14), mFrame));
    vent.position.set(vx, 0.088 - Math.abs(vx) * 0.24, 0.03);
    vent.rotation.x = 0.18;
  }

  // 环绕弧面风镜镜片 + 上镜框
  const visor = addTo(upper, new THREE.Mesh(new THREE.CylinderGeometry(0.096, 0.096, 0.042, 18, 1, true, -0.92, 1.84), mGlass));
  visor.position.copy(U(0, 1.388, 0.428));
  visor.rotation.x = 0.12;
  const visorBrow = addTo(upper, new THREE.Mesh(new THREE.CylinderGeometry(0.0975, 0.0975, 0.008, 18, 1, true, -0.92, 1.84), mJersey2));
  visorBrow.position.copy(U(0, 1.409, 0.43));
  visorBrow.rotation.x = 0.12;

  // 双臂：贴身短袖 + 袖口边条 + 微曲手肘 + 双手自然握住 STI 手变头 (V(±0.20, 0.87, 0.57))
  for (const s of [-1, 1]) {
    const sh = U(s * 0.175, 1.23, 0.262);
    const el = U(s * 0.22, 1.03, 0.39);
    const hand = U(s * 0.20, 0.87, 0.57);
    const sleeveEnd = sh.clone().lerp(el, 0.56);
    const cuffA = sh.clone().lerp(el, 0.50);

    const shCap = addTo(upper, new THREE.Mesh(new THREE.SphereGeometry(0.050, 12, 10), mJersey));
    shCap.position.copy(sh);
    placeLimb(limbIn(upper, 0.048, mJersey, 0.10), sh, sleeveEnd, 0.048, 1, 1, 0.10);
    tubeIn(upper, cuffA, sleeveEnd, 0.049, 0.047, mJersey2, 10);
    placeLimb(limbIn(upper, 0.040, mSkin, 0.10), sh.clone().lerp(el, 0.48), el, 0.040, 1, 1, 0.10);
    const elCap = addTo(upper, new THREE.Mesh(new THREE.SphereGeometry(0.038, 12, 10), mSkin));
    elCap.position.copy(el);
    placeLimb(limbIn(upper, 0.035, mSkin, 0.16), el, hand, 0.035, 1, 1, 0.16);

    const glove = addTo(upper, new THREE.Mesh(new THREE.SphereGeometry(0.036, 10, 8), mBib));
    glove.scale.set(0.92, 0.82, 1.22);
    glove.position.copy(hand);
  }

  // 双腿、白色中筒骑行袜（覆盖小腿下段 38%）、锁鞋（碳纤底 + 锥形鞋头 + 后跟杯）、水平锁踏与曲柄
  const THIGH_LEN = 0.415;
  const SHIN_LEN = 0.395;

  const legs = [-1, 1].map((s) => {
    const shoe = new THREE.Group(); // 原点在锁片/脚踏轴心正上方，踝关节随脚背俯仰联动
    inner.add(shoe);

    const sole = addTo(shoe, new THREE.Mesh(new THREE.BoxGeometry(0.074, 0.010, 0.225), mFrame));
    sole.position.set(0, 0.005, -0.025);
    const toeBox = addTo(shoe, new THREE.Mesh(new THREE.SphereGeometry(0.037, 12, 10), mShoe));
    toeBox.scale.set(0.96, 0.58, 1.65);
    toeBox.position.set(0, 0.022, 0.032);
    const instep = addTo(shoe, new THREE.Mesh(new THREE.CapsuleGeometry(0.033, 0.065, 5, 10), mShoe));
    instep.rotation.x = 1.18;
    instep.scale.set(1.02, 1, 0.82);
    instep.position.set(0, 0.032, -0.042);
    const heelCup = addTo(shoe, new THREE.Mesh(new THREE.CylinderGeometry(0.033, 0.036, 0.052, 12), mShoe));
    heelCup.position.set(0, 0.034, -0.098);

    const pedal = new THREE.Group();
    inner.add(pedal);
    const pedalBody = addTo(pedal, new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.012, 0.066), mDarkMetal));
    pedalBody.position.set(0, -0.003, 0);
    const spindle = addTo(pedal, new THREE.Mesh(new THREE.CylinderGeometry(0.005, 0.005, 0.038, 8).rotateZ(Math.PI / 2), mMetal));
    spindle.position.set(-s * 0.022, 0, 0);

    const crankArm = add(new THREE.Mesh(new THREE.BoxGeometry(0.013, 0.19, 0.030), mDarkMetal));

    return {
      s,
      bibThigh: limbIn(inner, 0.067, mBib, 0.22),
      bibGripper: add(new THREE.Mesh(new THREE.CylinderGeometry(0.058, 0.056, 1, 12), mJersey2)),
      lowerThigh: limbIn(inner, 0.052, mSkin, 0.08),
      kneeCap: add(new THREE.Mesh(new THREE.SphereGeometry(0.049, 12, 10), mSkin)),
      calf: limbIn(inner, 0.046, mSkin, 0.18),
      sock: limbIn(inner, 0.041, mSock, 0.12),
      sockCuff: add(new THREE.Mesh(new THREE.CylinderGeometry(0.0435, 0.0425, 0.018, 12), mSock)),
      shoe,
      pedal,
      crank: crankArm,
    };
  });

  const pose = (crank, motion = {}) => {
    for (const L of legs) {
      // 正向踩踏运动学：crank 增大时，最高点 (+y) 向前 (+z) 推入发力下踩，与车轮 rotation.x += spin 完全一致
      const a = crank + (L.s > 0 ? 0 : Math.PI);
      const H = V(L.s * 0.095, hip.y - 0.02, hip.z + 0.02);
      const P = V(L.s * 0.105, bb.y + 0.17 * Math.cos(a), bb.z + 0.17 * Math.sin(a));

      // 动态脚踝俯仰角（锁踏保持水平，锁鞋绕锁片自然压脚背/提踵）
      const shoePitch = 0.08 - 0.20 * Math.sin(a + 1.2);
      L.pedal.position.copy(P);
      L.shoe.position.set(P.x, P.y + 0.008, P.z);
      L.shoe.rotation.x = shoePitch;

      // 由锁鞋局部踝关节坐标 (0, 0.050, -0.096) 计算当前踝部位置
      const cosP = Math.cos(shoePitch);
      const sinP = Math.sin(shoePitch);
      const ankle = V(
        P.x,
        P.y + 0.008 + (0.050 * cosP + 0.096 * sinP),
        P.z + (0.050 * sinP - 0.096 * cosP)
      );

      // 双骨骼余弦定理求解膝关节位置
      const ha = new THREE.Vector3().subVectors(ankle, H);
      const d = Math.min(THIGH_LEN + SHIN_LEN - 0.006, Math.max(0.22, ha.length()));
      const dir = ha.normalize();
      const xProj = (THIGH_LEN * THIGH_LEN - SHIN_LEN * SHIN_LEN + d * d) / (2 * d);
      const hKnee = Math.sqrt(Math.max(0, THIGH_LEN * THIGH_LEN - xProj * xProj));
      const perp = new THREE.Vector3(L.s * 0.015, dir.z, -dir.y).normalize();
      const knee = H.clone().addScaledVector(dir, xProj).addScaledVector(perp, hKnee);

      // 大腿骑行裤 + 防滑裤口环 + 膝关节圆滑球面过渡
      const bibEnd = H.clone().lerp(knee, 0.78);
      const gripA = H.clone().lerp(knee, 0.74);
      placeLimb(L.bibThigh, H, bibEnd, 0.067, 0.96, 1.05, 0.22);
      const gripDir = new THREE.Vector3().subVectors(bibEnd, gripA);
      L.bibGripper.position.copy(gripA).addScaledVector(gripDir, 0.5);
      L.bibGripper.quaternion.setFromUnitVectors(UP, gripDir.clone().normalize());
      L.bibGripper.scale.set(1, Math.max(0.016, gripDir.length()), 1);
      placeLimb(L.lowerThigh, H.clone().lerp(knee, 0.72), knee, 0.052, 1, 1, 0.08);
      L.kneeCap.position.copy(knee);

      // 小腿肌肉 + 下段 38% 白色骑行袜
      const sockTop = knee.clone().lerp(ankle, 0.62);
      const calfEnd = knee.clone().lerp(ankle, 0.66);
      placeLimb(L.calf, knee, calfEnd, 0.046, 0.96, 1.06, 0.18);
      placeLimb(L.sock, sockTop, ankle, 0.041, 1, 1, 0.12);
      const shinDir = new THREE.Vector3().subVectors(ankle, knee).normalize();
      L.sockCuff.position.copy(sockTop);
      L.sockCuff.quaternion.setFromUnitVectors(UP, shinDir);

      // 曲柄（长轴沿局部 Y，rotation.x = a 时精确指向脚踏 P）
      L.crank.position.set(L.s * 0.074, bb.y + 0.085 * Math.cos(a), bb.z + 0.085 * Math.sin(a));
      L.crank.rotation.x = a;
    }

    // 骑行时上半身随踏频微幅摆动，爬陡坡时幅度略增；静止时归零
    const moving = motion && motion.moving !== false && ((motion.speed || 0) > 0.2 || (motion.cadence || 0) > 1);
    if (moving) {
      const amp = (motion.grade || 0) > 0.06 ? 0.036 : 0.018;
      upper.rotation.z = amp * Math.sin(crank);
      upper.rotation.x = 0.008 * Math.cos(crank * 2);
    } else {
      upper.rotation.z = 0;
      upper.rotation.x = 0;
    }
  };

  pose(0);
  return { group: g, inner, wheels, pose, crank: 0, lean: 0 };
}
