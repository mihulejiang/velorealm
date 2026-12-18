// 3D 实景的草地：参考《对马岛之魂》GDC 分享与 SimonDev Quick_Grass 的做法——单根草叶几何 + 实例化草块，
// 草叶在顶点着色器里按哈希摆放、弯曲、随风摆动，法线向两侧弧化让草叶有体积感。
// 与它们不同的是：这里的地面高度、草的密度和颜色都来自真实数据——
// 骑手周围 192 m 窗口按 0.75 m 采样地面高度（含路面切削），密度来自卫星影像植被判定并避开路面、
// 其它道路和建筑，颜色直接取卫星影像，所以草和地面颜色自然衔接。
import * as THREE from '../vendor/three/three.module.js';
import { mergeGeometries } from '../vendor/three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './scene3d-geo.js';

const WIN = 192; // 窗口边长（米）
const RES = 256; // 窗口采样数（0.75 m）
const PATCH = 8; // 草块边长（米）
const NEAR_R = 34; // 高密度草块半径
const FAR_R = 78; // 草地可见半径
const SLICE = 3500; // 每帧最多计算多少个窗口采样，避免卡顿

/** 一个草块：n 根草叶，每根 segs 段；属性 aBlade = (块内 x, 块内 z, 随机数, 段内高度 0–1)，aSide = 左右 -1/+1 */
function patchGeometry(n, segs, seed) {
  const rnd = mulberry32(seed);
  const pos = [], blade = [], side = [], idx = [];
  for (let b = 0; b < n; b++) {
    const bx = rnd() * PATCH, bz = rnd() * PATCH, r = rnd();
    const base = pos.length / 3;
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      if (s < segs) {
        for (const sd of [-1, 1]) { pos.push(0, t, 0); blade.push(bx, bz, r, t); side.push(sd); }
      } else { pos.push(0, 1, 0); blade.push(bx, bz, r, 1); side.push(0); }
    }
    for (let s = 0; s < segs - 1; s++) {
      const a = base + s * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    const a = base + (segs - 1) * 2;
    idx.push(a, a + 1, a + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aBlade', new THREE.Float32BufferAttribute(blade, 4));
  g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  return g;
}

// 草叶材质：按双尺度空间噪声聚合成自然草丛（避免冬季低密度区散成孤立黑刺），根部柔和提亮，兼容四季绿地与枯黄草坡。
function grassMaterial(uniforms, near) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, side: THREE.DoubleSide, envMapIntensity: 0.16 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 aBlade; attribute float aSide; attribute vec2 aPatch;
        uniform sampler2D tHeight; uniform sampler2D tColor; uniform vec4 uWin; uniform float uTime; uniform vec3 uRider;
        varying vec3 vGrassCol; varying float vH;
        float gh(vec2 p){ p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
        float gn2(vec2 p){
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(gh(i), gh(i + vec2(1.0, 0.0)), f.x), mix(gh(i + vec2(0.0, 1.0)), gh(i + vec2(1.0, 1.0)), f.x), f.y);
        }`)
      .replace('#include <beginnormal_vertex>', `
        vec2 wxz = aPatch + aBlade.xy;
        vec2 wuv = (wxz - uWin.xy) / uWin.z;
        vec4 hd = texture2D(tHeight, wuv);
        vec4 sc = texture2D(tColor, wuv);
        float rnd = aBlade.z;
        float distR = length(wxz - uRider.xz);
        float inWin = step(0.0, wuv.x) * step(wuv.x, 1.0) * step(0.0, wuv.y) * step(wuv.y, 1.0);
        float hasVeg = step(0.015, hd.g) * inWin;
        float clump = 0.58 * gn2(wxz * 0.30) + 0.42 * gn2(wxz * 0.92 + vec2(17.3, 9.1));
        float effD = pow(clamp(hd.g * 1.5, 0.0, 1.0), 0.60);
        float thresh = 1.0 - effD * 0.90;
        float tuft = smoothstep(thresh - 0.06, thresh + 0.24, clump + 0.16 * effD) * hasVeg;
        float keep = step(rnd, tuft * (0.48 + 0.52 * effD));
        float fade = 1.0 - smoothstep(${(FAR_R * 0.72).toFixed(1)}, ${FAR_R.toFixed(1)}, distR);
        float hgt = (0.16 + gh(wxz * 3.1) * 0.24) * keep * fade * (0.42 + 0.78 * tuft);
        float yaw = gh(wxz * 7.7) * 6.2832;
        vec2 dir = vec2(cos(yaw), sin(yaw));
        float t = aBlade.w;
        float gust = sin(uTime * 1.3 + wxz.x * 0.11 + wxz.y * 0.07) * 0.5 + 0.5;
        float lean = 0.24 + gh(wxz * 1.9) * 0.34 + gust * 0.34 + sin(uTime * 4.1 + rnd * 30.0) * 0.05;
        vec2 windDir = normalize(vec2(0.8, 0.6));
        vec2 bendDir = normalize(dir * 0.6 + windDir * gust);
        float bend = lean * t * t;
        float width = ${near ? '0.022' : '0.038'} * (1.0 - t * 0.78);
        vec2 sideV = vec2(-dir.y, dir.x);
        vec3 bladePos = vec3(wxz.x, hd.r - 0.035, wxz.y)
          + vec3(sideV.x, 0.0, sideV.y) * aSide * width
          + vec3(bendDir.x, 0.0, bendDir.y) * bend * hgt
          + vec3(0.0, t * hgt * (1.0 - bend * 0.34), 0.0);
        vec3 nrm = normalize(vec3(sideV.x, 0.0, sideV.y) * aSide * 0.50 + vec3(-bendDir.x, 0.0, -bendDir.y) * (0.18 + bend * 0.8) + vec3(0.0, 1.15, 0.0));
        vec3 objectNormal = nrm;
        #ifdef USE_TANGENT
          vec3 objectTangent = vec3(1.0, 0.0, 0.0);
        #endif
        vec3 base = sc.rgb;
        float gness = clamp((base.g - max(base.r * 0.92, base.b)) * 7.0 + 0.35, 0.0, 1.0);
        vec3 meadowTone = mix(vec3(0.30, 0.29, 0.16), vec3(0.18, 0.29, 0.09), gness);
        vec3 col = mix(max(base, vec3(0.06)) * 1.18, meadowTone, 0.46);
        col *= mix(0.48, 0.92, pow(t, 0.78)) * mix(0.66, 1.0, hd.b);
        col = mix(col, col * vec3(1.18, 1.12, 0.80), t * (0.25 + 0.55 * gh(wxz * 5.3)));
        vGrassCol = col; vH = t;`)
      .replace('#include <begin_vertex>', 'vec3 transformed = bladePos;')
      .replace('#include <project_vertex>', `vec4 mvPosition = viewMatrix * vec4(transformed, 1.0);
        gl_Position = projectionMatrix * mvPosition;`)
      .replace('#include <worldpos_vertex>', `#if defined( USE_SHADOWMAP ) || defined( USE_ENVMAP ) || defined( USE_TRANSMISSION )
        vec4 worldPosition = vec4(transformed, 1.0);
        #endif`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGrassCol; varying float vH;')
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal *= faceDirection;')
      .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\nmaterial.specularColor = material.specularColorBlended = vec3(0.0); material.specularF90 = 0.0;')
      .replace('#include <color_fragment>', 'diffuseColor.rgb = vGrassCol;');
  };
  mat.customProgramCacheKey = () => `velorealm-grass-${near ? 'near' : 'far'}`;
  return mat;
}

export class GrassField {
  /**
   * @param {object} o
   * @param {(x:number,z:number)=>number} o.ground 地面高度（含路面切削）
   * @param {(x:number,z:number)=>number} o.density 0–1 草的密度（已排除路面、建筑等）
   * @param {(x:number,z:number)=>number[]|null} o.color 卫星影像 sRGB 颜色 0–255
   * @param {(x:number,z:number,h:number)=>number} [o.sun] 山体遮阴 0–1
   * @param {boolean} [o.floatLinear] 是否支持浮点纹理线性过滤
   */
  constructor({ ground, density, color, sun = null, floatLinear = true }) {
    this.ground = ground; this.density = density; this.color = color; this.sun = sun; this.floatLinear = floatLinear;
    this.uniforms = {
      tHeight: { value: null }, tColor: { value: null },
      uWin: { value: new THREE.Vector4(0, 0, WIN, 0) }, uTime: { value: 0 }, uRider: { value: new THREE.Vector3() },
    };
    this.bufs = [0, 1].map(() => ({
      h: new Float32Array(RES * RES * 4), c: new Uint8Array(RES * RES * 4), x0: 0, z0: 0,
    }));
    this.front = null; this.job = null;
    this.group = new THREE.Group();
    const nearGeo = patchGeometry(3600, 4, 7), farGeo = patchGeometry(1100, 2, 9);
    const mkMesh = (geo, near, count) => {
      const ig = new THREE.InstancedBufferGeometry().copy(geo);
      ig.instanceCount = 0;
      ig.setAttribute('aPatch', new THREE.InstancedBufferAttribute(new Float32Array(count * 2), 2));
      const mesh = new THREE.Mesh(ig, grassMaterial(this.uniforms, near));
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      return mesh;
    };
    const nPatches = Math.ceil((2 * FAR_R) / PATCH + 2) ** 2;
    this.nearMesh = mkMesh(nearGeo, true, nPatches);
    this.farMesh = mkMesh(farGeo, false, nPatches);
    this.group.add(this.nearMesh, this.farMesh);
    this.lastPatchKey = null;
  }

  makeTextures(buf) {
    const ht = new THREE.DataTexture(buf.h, RES, RES, THREE.RGBAFormat, THREE.FloatType);
    ht.magFilter = ht.minFilter = this.floatLinear ? THREE.LinearFilter : THREE.NearestFilter; ht.needsUpdate = true;
    const ct = new THREE.DataTexture(buf.c, RES, RES, THREE.RGBAFormat, THREE.UnsignedByteType);
    ct.colorSpace = THREE.SRGBColorSpace; ct.magFilter = THREE.LinearFilter; ct.minFilter = THREE.LinearFilter; ct.needsUpdate = true;
    return { ht, ct };
  }

  /** 在后台缓冲区里计算以 (cx, cz) 为中心的窗口，分帧进行，算完再与前台交换 */
  startJob(cx, cz) {
    const buf = this.bufs[this.front === this.bufs[0] ? 1 : 0];
    buf.x0 = Math.round((cx - WIN / 2) / 4) * 4; buf.z0 = Math.round((cz - WIN / 2) / 4) * 4;
    this.job = { buf, i: 0 };
  }

  runJob(limit) {
    const J = this.job;
    const { buf } = J;
    const cell = WIN / RES;
    const end = Math.min(RES * RES, J.i + limit);
    for (; J.i < end; J.i++) {
      const gx = J.i % RES, gz = (J.i / RES) | 0;
      const x = buf.x0 + (gx + 0.5) * cell, z = buf.z0 + (gz + 0.5) * cell;
      const d = this.density(x, z);
      const k = J.i * 4;
      const h = d > 0 ? this.ground(x, z) : 0;
      buf.h[k] = h; buf.h[k + 1] = d; buf.h[k + 2] = d > 0 && this.sun ? this.sun(x, z, h) : 1;
      const c = d > 0 ? this.color(x, z) : null;
      if (c) { buf.c[k] = c[0]; buf.c[k + 1] = c[1]; buf.c[k + 2] = c[2]; buf.c[k + 3] = 255; }
    }
    if (J.i >= RES * RES) {
      // 草窗口完成：交换到前台
      const tex = this.makeTextures(buf);
      this.uniforms.tHeight.value?.dispose(); this.uniforms.tColor.value?.dispose();
      this.uniforms.tHeight.value = tex.ht; this.uniforms.tColor.value = tex.ct;
      this.uniforms.uWin.value.set(buf.x0, buf.z0, WIN, 0);
      this.front = buf;
      this.job = null;
      this.lastPatchKey = null;
    }
  }

  /** 每帧：rider 为骑手位置；必要时启动/推进下一个窗口的计算并刷新草块列表 */
  update(rider, time) {
    this.uniforms.uTime.value = time;
    this.uniforms.uRider.value.set(rider.x, rider.y, rider.z);
    if (!this.front && !this.job) this.startJob(rider.x, rider.z);
    if (this.job) this.runJob(this.front ? SLICE : RES * RES);
    if (this.front && !this.job) {
      const f = this.front;
      const cx = f.x0 + WIN / 2, cz = f.z0 + WIN / 2;
      if (Math.max(Math.abs(rider.x - cx), Math.abs(rider.z - cz)) > WIN / 2 - FAR_R - 6) this.startJob(rider.x, rider.z);
    }
    if (!this.front) return;
    const px = Math.floor(rider.x / PATCH), pz = Math.floor(rider.z / PATCH);
    const key = `${px},${pz},${this.front.x0},${this.front.z0}`;
    if (key === this.lastPatchKey) return;
    this.lastPatchKey = key;
    const R = Math.ceil(FAR_R / PATCH) + 1;
    const near = this.nearMesh.geometry.attributes.aPatch, far = this.farMesh.geometry.attributes.aPatch;
    let nn = 0, nf = 0;
    for (let a = -R; a <= R; a++) for (let b = -R; b <= R; b++) {
      const x = (px + a) * PATCH, z = (pz + b) * PATCH;
      const d = Math.hypot(x + PATCH / 2 - rider.x, z + PATCH / 2 - rider.z);
      if (d > FAR_R + PATCH) continue;
      if (d < NEAR_R) { near.setXY(nn++, x, z); } else { far.setXY(nf++, x, z); }
    }
    near.needsUpdate = true; far.needsUpdate = true;
    this.nearMesh.geometry.instanceCount = nn;
    this.farMesh.geometry.instanceCount = nf;
  }

  dispose() {
    this.uniforms.tHeight.value?.dispose(); this.uniforms.tColor.value?.dispose();
    for (const m of [this.nearMesh, this.farMesh]) { m.geometry.dispose(); m.material.dispose(); }
  }
}
