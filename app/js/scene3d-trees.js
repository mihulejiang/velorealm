// 3D 实景近景树：用 ez-tree（MIT）按真实树种参数生成橡树、白蜡、山杨、松树的枝干与叶片几何，
// 只取几何与它自带的树皮/叶片纹理，材质换成支持实例化、风动与实例着色的 MeshStandardMaterial。
// 树干底部追加锥形入土树根裙边，避免陡坡路堑上粗树干半边悬空；骑手周围约 95 m 内用这些模型。
import * as THREE from '../vendor/three/three.module.js';
import { mergeGeometries } from '../vendor/three/addons/utils/BufferGeometryUtils.js';
import { Tree } from '../vendor/ez-tree/ez-tree.es.js';

// kind 1 阔叶，2 针叶；height 为归一化后的树高（米）
const SPECIES = [
  { kind: 1, preset: 'Oak Medium', seeds: [11, 23], height: 12.5 },
  { kind: 1, preset: 'Ash Medium', seeds: [5, 31], height: 14 },
  { kind: 1, preset: 'Aspen Medium', seeds: [7], height: 13 },
  { kind: 2, preset: 'Pine Medium', seeds: [3, 19], height: 15 },
];

/** 降低分段与叶片数量（单棵约 4–7 千三角形），叶片放大补偿覆盖率 */
function lighten(o) {
  for (const k of Object.keys(o.branch.sections)) o.branch.sections[k] = Math.max(3, Math.round(o.branch.sections[k] * 0.5));
  for (const k of Object.keys(o.branch.segments)) o.branch.segments[k] = Math.max(3, Math.round(o.branch.segments[k] * 0.5));
  o.leaves.count = Math.max(1, Math.round(o.leaves.count * 0.4));
  o.leaves.size *= 1.5;
}

/**
 * 叶片法线改为从树冠中心向外偏上（与原法线混合），树冠受光圆润自然；
 * 顶点颜色写入柔和的树冠内部遮蔽，避免背光面死黑或泛白噪点。
 */
function crownShading(geo) {
  geo.computeBoundingBox();
  const bb = geo.boundingBox, c = new THREE.Vector3(), size = new THREE.Vector3();
  bb.getCenter(c); bb.getSize(size);
  const P = geo.attributes.position, N = geo.attributes.normal, n = P.count;
  const col = new Float32Array(n * 3), v = new THREE.Vector3(), nn = new THREE.Vector3();
  const rx = size.x / 2 || 1, ry = size.y / 2 || 1, rz = size.z / 2 || 1;
  for (let i = 0; i < n; i++) {
    v.set((P.getX(i) - c.x) / rx, (P.getY(i) - c.y) / ry, (P.getZ(i) - c.z) / rz);
    const r = Math.min(1, v.length());
    const vy = v.y;
    v.y += 0.24;
    v.normalize();
    nn.set(N.getX(i), N.getY(i), N.getZ(i)).multiplyScalar(0.35).addScaledVector(v, 0.65).normalize();
    N.setXYZ(i, nn.x, nn.y, nn.z);
    const ao = 0.56 + 0.44 * r * (0.78 + 0.22 * (vy * 0.5 + 0.5));
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = ao;
  }
  N.needsUpdate = true;
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
}

/** 仅保留 position / normal / uv / color 并统一为非索引几何，追加地下 0.9 m 锥形树根裙边防止陡坡树干悬空 */
function withRootSkirt(branches) {
  const P = branches.attributes.position;
  let sumR = 0, cntR = 0;
  for (let i = 0; i < P.count; i++) {
    const y = P.getY(i);
    if (y >= 0 && y < 0.65) {
      const r = Math.hypot(P.getX(i), P.getZ(i));
      if (r > 0.03 && r < 0.9) { sumR += r; cntR++; }
    }
  }
  const rBase = Math.max(0.14, Math.min(0.42, cntR ? sumR / cntR : 0.22));
  const skirt = new THREE.CylinderGeometry(rBase * 0.96, rBase * 1.38, 0.95, 8, 1, true).translate(0, -0.42, 0);
  const sp = skirt.attributes.position;
  const sc = new Float32Array(sp.count * 3);
  for (let i = 0; i < sp.count; i++) {
    const shade = sp.getY(i) > -0.1 ? 0.96 : 0.72;
    sc[i * 3] = sc[i * 3 + 1] = sc[i * 3 + 2] = shade;
  }
  skirt.setAttribute('color', new THREE.BufferAttribute(sc, 3));

  const clean = (g) => {
    const ni = g.index ? g.toNonIndexed() : g;
    const out = new THREE.BufferGeometry();
    for (const k of ['position', 'normal', 'uv', 'color']) {
      if (ni.attributes[k]) out.setAttribute(k, ni.attributes[k]);
    }
    return out;
  };
  const merged = mergeGeometries([clean(branches), clean(skirt)], false);
  branches.dispose();
  skirt.dispose();
  return merged;
}

/** 生成全部树种变体：{ kind, preset, branches, leaves, barkMap, barkNormal, leafMap, crownR, height } */
export function ezTreeVariants() {
  const out = [];
  for (const sp of SPECIES) {
    for (const seed of sp.seeds) {
      const tree = new Tree();
      tree.loadPreset(sp.preset);
      tree.options.seed = seed;
      lighten(tree.options);
      tree.generate();
      let branches = tree.branchesMesh.geometry;
      const leaves = tree.leavesMesh.geometry;
      const bb = new THREE.Box3().setFromBufferAttribute(branches.attributes.position);
      bb.union(new THREE.Box3().setFromBufferAttribute(leaves.attributes.position));
      const k = sp.height / Math.max(1, bb.max.y - bb.min.y);
      for (const g of [branches, leaves]) { g.translate(0, -bb.min.y, 0); g.scale(k, k, k); }
      crownShading(leaves);
      const bc = new Float32Array(branches.attributes.position.count * 3).fill(1);
      branches.setAttribute('color', new THREE.BufferAttribute(bc, 3));
      branches = withRootSkirt(branches);
      leaves.computeBoundingBox();
      const lb = leaves.boundingBox;
      const crownR = Math.max(lb.max.x - lb.min.x, lb.max.z - lb.min.z) / 2;
      const bm = tree.branchesMesh.material, lm = tree.leavesMesh.material;
      for (const tx of [bm.map, bm.normalMap, lm.map]) {
        if (tx) tx.anisotropy = Math.max(tx.anisotropy || 1, 4);
      }
      out.push({ kind: sp.kind, preset: sp.preset, branches, leaves, barkMap: bm.map, barkNormal: bm.normalMap, leafMap: lm.map, crownR, height: sp.height });
      bm.dispose(); lm.dispose();
    }
  }
  return out;
}
