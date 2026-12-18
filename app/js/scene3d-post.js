// 3D 实景的画面管线与大气：后处理（多重采样、N8AO 接触环境光遮蔽、克制高光泛光、ACES 色调映射，去掉与 CSS 叠加的二次暗角）、
// 与天空同色的解析式高度雾、晴朗积云层、避开日盘核心的地平线雾色采样。
import * as THREE from '../vendor/three/three.module.js';
import { Sky } from '../vendor/three/addons/objects/Sky.js';
import { EffectComposer, RenderPass, EffectPass, BloomEffect, ToneMappingEffect, ToneMappingMode } from 'postprocessing';
import { N8AOPostPass } from '../vendor/n8ao/N8AO.js';

// ---------- 高度雾 ----------
// 雾的浓度随海拔指数衰减（谷底更浓、山顶更通透），沿视线解析积分；颜色取天空地平线色，远山与天空无缝衔接。
// 场景坐标以路线最低点为海拔 0，因此衰减常数可以写死在着色器里。
export const FOG_FALLOFF = 1 / 420; // 每米
let fogInstalled = false;
export function installHeightFog() {
  if (fogInstalled) return;
  fogInstalled = true;
  const C = THREE.ShaderChunk;
  C.fog_pars_vertex = '#ifdef USE_FOG\n varying float vFogDepth;\n varying vec3 vFogRay;\n#endif';
  C.fog_vertex = '#ifdef USE_FOG\n vFogDepth = - mvPosition.z;\n vFogRay = transpose(mat3(viewMatrix)) * mvPosition.xyz;\n#endif';
  C.fog_pars_fragment = `#ifdef USE_FOG
    uniform vec3 fogColor;
    varying float vFogDepth;
    varying vec3 vFogRay;
    #ifdef FOG_EXP2
      uniform float fogDensity;
    #else
      uniform float fogNear;
      uniform float fogFar;
    #endif
  #endif`;
  C.fog_fragment = `#ifdef USE_FOG
    #ifdef FOG_EXP2
      float fDist = length(vFogRay);
      float fDirY = vFogRay.y / max(fDist, 1e-3);
      float fb = ${FOG_FALLOFF.toFixed(6)};
      float fH = exp(-max(cameraPosition.y, -200.0) * fb);
      float fK = abs(fDirY * fb) > 1e-5 ? (1.0 - exp(-fDist * fDirY * fb)) / (fDirY * fb) : fDist;
      float fogFactor = 1.0 - exp(-fogDensity * fH * max(fK, 0.0));
      fogFactor = max(fogFactor, 1.0 - exp(-pow(fDist * fogDensity * 0.45, 2.0)));
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, clamp(fogFactor, 0.0, 1.0));
  #endif`;
}

// ---------- 天空 ----------
export function createSky({ elevation, azimuth }) {
  const sky = new Sky();
  sky.scale.setScalar(45000);
  const u = sky.material.uniforms;
  u.turbidity.value = 2.0; u.rayleigh.value = 1.45; u.mieCoefficient.value = 0.0028; u.mieDirectionalG.value = 0.82;
  if (u.cloudCoverage) u.cloudCoverage.value = 0.24;
  if (u.cloudDensity) u.cloudDensity.value = 0.32;
  const el = THREE.MathUtils.degToRad(elevation), az = THREE.MathUtils.degToRad(azimuth);
  const sunDir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
  u.sunPosition.value.copy(sunDir);
  return { sky, sunDir };
}

/** 用同一套天空参数渲染避开日盘核心的四个水平方向，取平均作为雾色（线性、色调映射前，与材质里的雾同一空间） */
export function sampleHorizonColor(renderer, skyMesh, sunDir) {
  const scene = new THREE.Scene();
  const sky = new Sky();
  sky.scale.setScalar(100);
  for (const k of Object.keys(skyMesh.material.uniforms)) sky.material.uniforms[k].value = skyMesh.material.uniforms[k].value;
  scene.add(sky);
  const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.FloatType });
  const cam = new THREE.PerspectiveCamera(8, 1, 0.1, 1000);
  const sunAz = Math.atan2(sunDir.x, -sunDir.z);
  const buf = new Float32Array(4 * 4 * 4);
  const acc = new THREE.Vector3();
  const prev = renderer.getRenderTarget(), prevTM = renderer.toneMapping;
  renderer.toneMapping = THREE.NoToneMapping;
  const dirs = [0.35, 0.75, 1.25, 1.65].map((k) => sunAz + Math.PI * k);
  for (const a of dirs) {
    cam.position.set(0, 0, 0);
    cam.lookAt(Math.sin(a), Math.tan(THREE.MathUtils.degToRad(2.5)), -Math.cos(a));
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    renderer.readRenderTargetPixels(rt, 0, 0, 4, 4, buf);
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < 16; i++) { r += buf[i * 4]; g += buf[i * 4 + 1]; b += buf[i * 4 + 2]; }
    acc.x += r / 16; acc.y += g / 16; acc.z += b / 16;
  }
  renderer.setRenderTarget(prev);
  renderer.toneMapping = prevTM;
  rt.dispose(); sky.geometry.dispose(); sky.material.dispose();
  acc.multiplyScalar(1 / dirs.length);
  return new THREE.Color(acc.x, acc.y, acc.z);
}

// ---------- 云 ----------
/**
 * 程序化积云层：分形噪声 + 迎光面提亮、背光面发灰，远处与地平线融合；跟随镜头平移但纹理固定在世界坐标。
 * 着色器里朝太阳方向偏移再采样一次噪声，估算云的厚度：厚处背光更暗。
 */
export function createClouds({ sunDir, horizon }) {
  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 }, uSun: { value: sunDir.clone() }, uHorizon: { value: horizon.clone() }, uCover: { value: 0.49 } },
    vertexShader: `varying vec3 vW; void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `
      uniform float uTime; uniform vec3 uSun; uniform vec3 uHorizon; uniform float uCover; varying vec3 vW;
      float h2(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
      float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
        return mix(mix(h2(i), h2(i+vec2(1,0)), f.x), mix(h2(i+vec2(0,1)), h2(i+vec2(1,1)), f.x), f.y); }
      float fbm(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 6; i++){ s += a * vn(p); p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; } return s; }
      void main(){
        vec2 p = vW.xz / 2600.0 + vec2(uTime * 0.0035, uTime * 0.0012);
        float n = fbm(p);
        float d = smoothstep(uCover, uCover + 0.21, n);
        if (d < 0.003) discard;
        float n2 = fbm(p + uSun.xz * 0.06);
        float lit = clamp(0.58 + (n - n2) * 3.8, 0.30, 1.20);
        vec3 col = mix(uHorizon * 0.96, vec3(1.0, 0.985, 0.96) * 1.42, lit);
        col = mix(col, uHorizon * 0.88, smoothstep(0.56, 0.9, n) * 0.28);
        float dist = length(vW.xz - cameraPosition.xz);
        float fade = 1.0 - smoothstep(20000.0, 32000.0, dist);
        col = mix(uHorizon, col, 1.0 - smoothstep(9000.0, 30000.0, dist) * 0.8);
        gl_FragColor = vec4(col, d * 0.90 * fade);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(64000, 64000).rotateX(-Math.PI / 2), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return { mesh, mat };
}

// ---------- 后处理 ----------
/**
 * 画质分级：0 最高（MSAA×4 + 全分辨率 AO），1 半分辨率 AO，2 关闭 AO、MSAA×2，3 不用后处理只靠硬件抗锯齿。
 * 失败（如 WebGL 扩展缺失）时自动退回直接渲染。
 */
export function createPost(renderer, scene, camera) {
  const size = new THREE.Vector2();
  renderer.getSize(size);
  let composer = null, ao = null, level = 0;
  try {
    composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 4 });
    composer.addPass(new RenderPass(scene, camera));
    ao = new N8AOPostPass(scene, camera, size.x, size.y);
    Object.assign(ao.configuration, { aoRadius: 1.35, distanceFalloff: 0.85, intensity: 1.25, color: new THREE.Color(0.04, 0.05, 0.07), screenSpaceRadius: false });
    ao.setQualityMode('Medium');
    composer.addPass(ao);
    composer.addPass(new EffectPass(camera,
      new BloomEffect({ intensity: 0.18, luminanceThreshold: 0.95, luminanceSmoothing: 0.22, mipmapBlur: true }),
      new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC }),
    ));
  } catch (e) {
    composer = null; ao = null;
    console.warn('[scene3d] postprocessing unavailable, fallback to direct render', e);
  }
  return {
    get level() { return level; },
    get enabled() { return !!composer && level < 3; },
    setSize(w, h) { composer?.setSize(w, h, false); }, // CSS 尺寸；内部按像素比换算
    setLevel(l) {
      level = l;
      if (!composer) return;
      if (l >= 1 && ao) ao.configuration.halfRes = true;
      if (l >= 2) { if (ao) ao.enabled = false; composer.multisampling = 2; }
    },
    render(dt) {
      if (composer && level < 3) composer.render(dt);
      else {
        const tm = renderer.toneMapping;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.render(scene, camera);
        renderer.toneMapping = tm;
      }
    },
    dispose() { composer?.dispose(); },
  };
}
