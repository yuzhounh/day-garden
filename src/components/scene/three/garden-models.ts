import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { LILY_PAD_ICE_LIMIT, seasonWeight, type Season, type SeasonBlend } from '../../../services/scene'
import { litterCover, MAIN_TREE_SCALE, treeSeason, treeTiming, type DeciduousKind } from '../geometry'
import { type Kit, jitter, seeded, smoothstep, lerp } from './common'
import { canopyTones, type GardenPalette } from './environment'
import { roofSnowCover, type SurfaceWeather } from '../../../services/gardenWeather'
import barkGrainUrl from '../../../assets/bark-grain.webp'

/** 花园布局（世界坐标，单位约等于米；相机朝 -z 看，左西右东） */
/** 小河：从远山脚下蜿蜒流向近处，越近越宽（中心线控制点，从远到近） */
const RIVER_POINTS: [number, number][] = [[-17, -78], [-10, -56], [-16, -38], [-8, -24], [-12, -13], [-5, -4], [-8, 5], [-4, 16]]
const RIVER_CURVE = new THREE.CatmullRomCurve3(RIVER_POINTS.map(([x, z]) => new THREE.Vector3(x, 0, z)))
const RIVER_SAMPLES = RIVER_CURVE.getSpacedPoints(240)
/** 河面半宽：上游 0.575、下游 2.415 */
export const riverHalfWidth = (t: number) => lerp(0.575, 2.415, t * t * 0.6 + t * 0.4)
export const CABIN = { x: 4.8, z: -8.5, yaw: -0.5 }
export const TREE = { x: 11, z: -1.2, height: 3.2, rBase: 0.42, rTop: 0.28 }
export const TREE2 = { x: 0.35, z: -12.55, scale: 0.72 }
// 圆叶树接替原来最右侧的前景雪松，两株沿同一段缓坡错开树冠。
export const RIGHT_ROUND = { x: 21.5, z: -4.5, spread: 6.3 }
export const RIGHT_CEDAR = { x: 27.1, z: RIGHT_ROUND.z, s: 1, spread: 6.85 }
// spread 是超宽取景时的横向位移系数。右岸两株前后错开，左岸给竹林留出间隔。
export const PINES = [
  { x: -17.8, z: -3, s: 1.1, spread: 1 }, // 竹林旁的前景雪松
  { x: -23.5, z: -7.5, s: 1.3, spread: -1.2 },
  { x: -15.5, z: -11, s: 0.85, spread: -1 },
  RIGHT_CEDAR,
  { x: -28.5, z: -2, s: 0.95, spread: -2 },
  { x: 20.5, z: -12, s: 1.2, spread: 7.6 },
]
export const FENCE = { from: [0.6, -4.2] as const, to: [7.2, -3.4] as const }

/** 水面上一点：到河中心线的距离除以（半宽 + pad），<1 即在河里；t 为沿河参数（0 远 → 1 近） */
export function riverInfo(x: number, z: number, pad = 0): { d: number; t: number } {
  let best = Infinity
  let bestI = 0
  for (let i = 0; i < RIVER_SAMPLES.length; i++) {
    const p = RIVER_SAMPLES[i]!
    const dd = (p.x - x) ** 2 + (p.z - z) ** 2
    if (dd < best) { best = dd; bestI = i }
  }
  const t = bestI / (RIVER_SAMPLES.length - 1)
  return { d: Math.sqrt(best) / (riverHalfWidth(t) + pad), t }
}
export function lakeDistance(x: number, z: number, pad = 0): number {
  return riverInfo(x, z, pad).d
}

/** 河上一点：沿河参数 t，横向偏移 offset（-1 一岸 … 1 另一岸，按半宽计） */
export function riverPoint(t: number, offset = 0, y = 0.05): THREE.Vector3 {
  const tt = Math.min(1, Math.max(0, t))
  const p = RIVER_CURVE.getPointAt(tt)
  const tangent = RIVER_CURVE.getTangentAt(tt)
  const normal = new THREE.Vector3(-tangent.z, 0, tangent.x)
  return p.addScaledVector(normal, offset * riverHalfWidth(tt)).setY(y)
}
/** 顺流方向（水平单位向量） */
export function riverFlow(t: number): THREE.Vector3 {
  return RIVER_CURVE.getTangentAt(Math.min(1, Math.max(0, t))).setY(0).normalize()
}

const PADS: { x: number; z: number; r: number }[] = [
  { x: CABIN.x, z: CABIN.z, r: 4.2 },
  { x: TREE.x, z: TREE.z, r: 1.6 },
]

/** 地面高度：缓坡起伏、越往后越高；湖底下凹，小屋与大树处放平 */
export function groundHeight(x: number, z: number): number {
  let h = 0.32 * Math.sin(x * 0.13 + 0.6) * Math.cos(z * 0.17) + 0.22 * Math.sin(x * 0.31 + z * 0.23)
  h += Math.max(0, -z - 18) * 0.07
  for (const pad of PADS) {
    const d = Math.hypot(x - pad.x, z - pad.z)
    h = lerp(0.05, h, smoothstep(pad.r * 0.6, pad.r, d))
  }
  const ld = lakeDistance(x, z, 1.2)
  if (ld < 1) h = lerp(-0.35, h, smoothstep(0.55, 1, ld))
  return h
}

type TerrainHeight = (x: number, z: number) => number
export interface Ground { mesh: THREE.Mesh; heightAt: TerrainHeight; recolor(palette: GardenPalette): void; setSurface(weather: SurfaceWeather): void }

export function makeGround(lowPower: boolean): Ground {
  const geometry = new THREE.PlaneGeometry(220, 96, lowPower ? 90 : 140, lowPower ? 40 : 60)
  geometry.rotateX(-Math.PI / 2)
  geometry.translate(0, 0, -34)
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) pos.setY(i, groundHeight(pos.getX(i), pos.getZ(i)))
  geometry.computeVertexNormals()
  const colors = new Float32Array(pos.count * 3)
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  const rand = seeded(6328)
  const lattice = Float32Array.from({ length: 32 * 32 }, () => rand())
  const cell = (x: number, z: number) => lattice[(z & 31) * 32 + (x & 31)]!
  function snowField(x: number, z: number) {
    const ix = Math.floor(x), iz = Math.floor(z)
    const tx = smoothstep(0, 1, x - ix), tz = smoothstep(0, 1, z - iz)
    return lerp(lerp(cell(ix, iz), cell(ix + 1, iz), tx), lerp(cell(ix, iz + 1), cell(ix + 1, iz + 1), tx), tz)
  }
  const melt = new Float32Array(pos.count)
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i)
    melt[i] = 0.68 * snowField(x * 0.17, z * 0.16) + 0.32 * snowField(x * 0.43 + 7, z * 0.39 - 4)
  }
  geometry.setAttribute('meltPattern', new THREE.BufferAttribute(melt, 1))
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
  const surface = { value: new THREE.Vector3() }
  material.onBeforeCompile = shader => {
    shader.uniforms.uSurface = surface
    shader.vertexShader = 'attribute float meltPattern;\nvarying float vMelt;\nvarying vec2 vGroundXZ;\n' + shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvGroundXZ = position.xz; vMelt = meltPattern;')
    shader.fragmentShader = 'varying float vMelt;\nvarying vec2 vGroundXZ;\nuniform vec3 uSurface;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 p = vGroundXZ;
      float wave = vMelt + 0.025 * sin(p.x * 2.7 + p.y * 1.2) * cos(p.y * 3.3 - p.x);
      float shade = max(1.0 - smoothstep(0.4, 2.45, length((p - vec2(${TREE.x.toFixed(2)}, ${(TREE.z - 0.6).toFixed(2)})) * vec2(0.82, 1.16))),
                        1.0 - smoothstep(0.5, 2.9, length((p - vec2(${CABIN.x.toFixed(2)}, ${(CABIN.z - 2).toFixed(2)})) * vec2(0.7, 1.1))));
      float snow = mix(uSurface.y, uSurface.z, shade);
      float cover = smoothstep(0.0, 0.16, snow - (0.08 + wave * 0.69));
      float hollow = min(length((p - vec2(5.8, 1.4)) * vec2(0.65, 1.85)), length((p - vec2(-1.0, -5.0)) * vec2(0.74, 2.3)));
      float pool = (1.0 - smoothstep(0.76, 1.0, hollow / max(0.001, sqrt(uSurface.x)) + wave * 0.16)) * smoothstep(0.025, 0.27, uSurface.x);
      diffuseColor.rgb *= 1.0 - 0.16 * uSurface.x;
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.39, 0.54, 0.60), 0.82 * pool);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.87,0.91,0.94) * (0.93 + 0.07 * wave), cover);
    `)
  }
  const mesh = new THREE.Mesh(geometry, material)
  mesh.receiveShadow = true
  const tones = new Float32Array(pos.count)
  const banks = new Float32Array(pos.count)
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i)
    const z = pos.getZ(i)
    tones[i] = 0.45 + 0.24 * Math.sin(x * 0.22 + z * 0.14) + 0.19 * Math.cos(x * 0.42 - z * 0.27)
    banks[i] = smoothstep(1.08, 0.76, lakeDistance(x, z, 1.4)) * 0.8
  }
  const a = new THREE.Color()
  const b = new THREE.Color()
  const c = new THREE.Color()
  return {
    mesh,
    heightAt(x, z) {
      // 与 PlaneGeometry 的两块三角面做同样的插值，使根部和落叶贴合实际绘出的坡面。
      const { width, height, widthSegments: nx, heightSegments: nz } = geometry.parameters
      const u = THREE.MathUtils.clamp((x / width + 0.5) * nx, 0, nx)
      const v = THREE.MathUtils.clamp(((z + 34) / height + 0.5) * nz, 0, nz)
      const ix = Math.min(Math.floor(u), nx - 1), iz = Math.min(Math.floor(v), nz - 1)
      const dx = u - ix, dz = v - iz, a = iz * (nx + 1) + ix, b = a + nx + 1
      return dx + dz <= 1
        ? pos.getY(a) * (1 - dx - dz) + pos.getY(a + 1) * dx + pos.getY(b) * dz
        : pos.getY(b + 1) * (dx + dz - 1) + pos.getY(b) * (1 - dx) + pos.getY(a + 1) * (1 - dz)
    },
    setSurface(weather) { surface.value.set(weather.wetness, weather.snow, weather.shelteredSnow) },
    recolor(palette) {
      a.setHex(palette.ground)
      b.setHex(palette.groundAlt)
      const shore = new THREE.Color(palette.shore)
      for (let i = 0; i < pos.count; i++) {
        c.copy(a).lerp(b, tones[i]!).lerp(shore, banks[i]!)
        colors[i * 3] = c.r
        colors[i * 3 + 1] = c.g
        colors[i * 3 + 2] = c.b
      }
      ;(geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true
    },
  }
}

export interface Range { mesh: THREE.Mesh; recolor(color: number, snowLine: number): void }

/** 连续山脊与多层山坡共享顶点，远处雾气和积雪沿坡面渐变。 */
export function makeRange(z: number, peak: number, seed: number, spread = 7): Range {
  const columns = Math.ceil(380 / (spread / 3))
  const rows = 6
  const vertices: number[] = []
  const indices: number[] = []
  const tops: number[] = []
  for (let i = 0; i <= columns; i++) {
    const x = lerp(-190, 190, i / columns)
    const ridge = 0.63 + 0.20 * Math.sin(x * 0.042 + seed) + 0.13 * Math.sin(x * 0.083 - seed * 0.6) + 0.045 * Math.cos(x * 0.19 + seed)
    // 山脊在模型两端逐渐沉入山脚，宽屏时也不会露出竖直截面。
    const ridgeHeight = lerp(-2, peak * ridge, 1 - smoothstep(137, 190, Math.abs(x)))
    for (let j = 0; j <= rows; j++) {
      const progress = j / rows
      const height = lerp(-2, ridgeHeight, progress)
      const folds = Math.sin(x * 0.062 + seed + progress) * Math.sin(Math.PI * progress)
      vertices.push(x + progress * 2, height, z - progress * 12 + folds * 2.8)
      tops.push(height / peak)
      if (i < columns && j < rows) {
        const a = i * (rows + 1) + j
        const b = a + rows + 1
        indices.push(a, b, b + 1, a, b + 1, a + 1)
      }
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  const colors = new Float32Array(tops.length * 3)
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true }))
  const base = new THREE.Color()
  const snow = new THREE.Color(0xf5f7fa)
  const c = new THREE.Color()
  return {
    mesh,
    recolor(color, snowLine) {
      base.setHex(color)
      tops.forEach((t, i) => {
        c.copy(base).multiplyScalar(0.94 + t * 0.12)
        c.lerp(snow, smoothstep(snowLine - 0.08, snowLine + 0.12, t) * 0.82)
        colors[i * 3] = c.r
        colors[i * 3 + 1] = c.g
        colors[i * 3 + 2] = c.b
      })
      ;(geometry.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true
    },
  }
}

export interface Lake {
  group: THREE.Group
  pads: THREE.Group
  advance(dt: number): void
  setConditions(ice: number, winter: number, palette: GardenPalette, highlight: number, wind: number): void
}

/** 河面：沿中心线铺一条带状网格，宽度随下游渐宽，岸线微微起伏 */
export function makeLake(kit: Kit): Lake {
  const n = RIVER_SAMPLES.length
  const positions: number[] = []
  const indices: number[] = []
  const uv: number[] = []
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1)
    const wobble = 1.05 + 0.045 * Math.sin(t * 31) + 0.025 * Math.cos(t * 68)
    for (const side of [-1, 1]) {
      const p = riverPoint(t, side * wobble, 0)
      positions.push(p.x, 0, p.z)
      uv.push((side + 1) / 2, t)
    }
    if (i < n - 1) { const a = i * 2; indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3) }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  const water = new THREE.MeshPhongMaterial({ color: 0x8fc0d6, specular: 0xbfd6e6, shininess: 90, transparent: true, opacity: 0.95, side: THREE.DoubleSide })
  const uniforms = {
    uRiverTime: { value: 0 },
    uRiverFlow: { value: 1 },
    uRiverLight: { value: new THREE.Color() },
    uBankIce: { value: 0 },
    uIceTint: { value: new THREE.Color(0xdde9ef) },
  }
  water.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = 'varying vec2 vRiverUv;\n' + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nvRiverUv = uv;')
    shader.fragmentShader = `
      varying vec2 vRiverUv;
      uniform float uRiverTime, uRiverFlow, uBankIce;
      uniform vec3 uRiverLight, uIceTint;
    ` + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      float edge = min(vRiverUv.x, 1.0 - vRiverUv.x);
      float center = smoothstep(0.02, 0.37, edge);
      diffuseColor.rgb *= mix(vec3(0.90, 1.10, 0.95), vec3(0.63, 0.83, 0.94), center);
      float shoreVariation = 0.052 * sin(vRiverUv.y * 53.0 + vRiverUv.x * 5.0) + 0.019 * sin(vRiverUv.y * 143.0);
      float iceEdge = uBankIce + 4.0 * uBankIce * (1.0 - uBankIce) * shoreVariation;
      float feather = max(0.001, min(0.035, min(uBankIce, 1.0 - uBankIce)));
      float iceMask = uBankIce <= 0.0 ? 0.0 : uBankIce >= 1.0 ? 1.0 : 1.0 - smoothstep(iceEdge - feather, iceEdge + feather, 2.0 * edge);
      diffuseColor.rgb = mix(diffuseColor.rgb, uIceTint * (0.94 + 0.06 * center), iceMask);
      diffuseColor.a = mix(diffuseColor.a, 0.98, iceMask) * smoothstep(0.0, 0.095, edge);
    `).replace('#include <emissivemap_fragment>', `
      #include <emissivemap_fragment>
      float travel = uRiverTime;
      float along = vRiverUv.y;
      float across = vRiverUv.x;
      float curl = sin(along * 32.0 + across * 4.2 - travel * 0.35);
      float band = along * 470.0 - travel * 2.8 + curl * 1.2 + across * 2.5;
      float crest = 0.5 + 0.5 * sin(band);
      float shimmerMask = sin(along * 75.0 + across * 14.0 + curl) * 0.55
                  + sin(along * 28.0 - across * 19.0 + travel * 0.31) * 0.45;
      float resolution = 1.0 - smoothstep(0.4, 1.6, fwidth(band));
      float glint = smoothstep(0.89, 0.995, crest) * smoothstep(0.02, 0.67, shimmerMask) * resolution;
      float sheen = (0.018 + glint * 0.115) * smoothstep(0.0, 0.17, edge);
      totalEmissiveRadiance += uRiverLight * sheen * min(1.0, uRiverFlow) * (1.0 - iceMask);
    `)
  }
  const surface = new THREE.Mesh(geometry, water)
  surface.receiveShadow = true
  const group = new THREE.Group()
  group.position.y = 0.03
  group.add(surface)

  // 荷叶长在下游河湾的缓水处
  const pads = new THREE.Group()
  const rand = seeded(23)
  for (let i = 0; i < 6; i++) {
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.3 + rand() * 0.1, 0.3, 0.03, 10, 1, false, 0.3, Math.PI * 1.85), kit.matte(0x5f9a58))
    pad.position.copy(riverPoint(0.72 + rand() * 0.12, 0.45 + rand() * 0.4, -0.01))
    pad.rotation.y = rand() * Math.PI * 2
    pad.receiveShadow = true
    pads.add(pad)
  }
  const bloom = kit.blob([0.11, 0.08, 0.11], 0xf3b6c8)
  bloom.position.copy(pads.children[0]!.position).setY(0.06)
  pads.add(bloom)
  const padScales = pads.children.map(pad => pad.scale.clone())
  group.add(pads)
  return {
    group,
    pads,
    advance(dt) { uniforms.uRiverTime.value += dt * uniforms.uRiverFlow.value },
    setConditions(ice, winter, palette, highlight, wind) {
      uniforms.uBankIce.value = ice
      water.color.setHex(palette.lake)
      water.shininess = lerp(90, 140, ice)
      uniforms.uRiverFlow.value = ice < 1 ? (0.75 + wind * 0.24) * (1 - 0.48 * ice) : 0
      uniforms.uRiverLight.value.setHex(highlight)
      const growth = (1 - winter) * (1 - smoothstep(0.12, LILY_PAD_ICE_LIMIT, ice))
      pads.visible = growth > 0
      pads.children.forEach((pad, i) => pad.scale.copy(padScales[i]!).multiplyScalar(growth))
    },
  }
}

export interface Cabin { group: THREE.Group; window: THREE.MeshLambertMaterial; light: THREE.PointLight; setSurface(weather: SurfaceWeather): void; chimneyTop: THREE.Vector3 }

/** 木屋：原木墙、坡屋顶、门、亮灯的窗与烟囱 */
export function makeCabin(kit: Kit): Cabin {
  const group = new THREE.Group()
  const w = 4.2
  const d = 3.2
  const h = 2.3
  const walls = kit.box([w, h, d], 0xb78961, [0, h / 2, 0])
  const timber = new THREE.MeshLambertMaterial({ color: 0xb78961 })
  timber.onBeforeCompile = shader => {
    shader.vertexShader = 'varying vec3 vBoard;\n' + shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvBoard = position;')
    shader.fragmentShader = 'varying vec3 vBoard;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      float along = vBoard.x + vBoard.z;
      float course = (vBoard.y + 1.15) / 0.42;
      float board = floor(course);
      float bend = sin(along * 2.2 + board) + 0.35 * sin(along * 5.1 + board * 3.0);
      float grain = course * 17.0 + 1.4 * bend;
      float detail = sin(grain) * (1.0 - smoothstep(0.7, 3.0, fwidth(grain)));
      diffuseColor.rgb *= 0.97 + 0.10 * sin(board * 9.4 + 1.5) + 0.10 * detail;
    `)
  }
  walls.material = timber
  group.add(walls)
  // 原木横纹
  for (let y = 0.35; y < h; y += 0.42) {
    group.add(kit.box([w + 0.06, 0.06, 0.04], 0x9a6e47, [0, y, d / 2 + 0.01]))
    const side = kit.box([0.04, 0.06, d + 0.06], 0x9a6e47, [w / 2 + 0.01, y, 0])
    group.add(side)
  }
  const roofShape = new THREE.Shape()
  roofShape.moveTo(-w / 2 - 0.45, 0)
  roofShape.lineTo(w / 2 + 0.45, 0)
  roofShape.lineTo(0, 1.75)
  roofShape.closePath()
  const roofGeometry = new THREE.ExtrudeGeometry(roofShape, { depth: d + 0.7, bevelEnabled: false })
  roofGeometry.translate(0, 0, -(d + 0.7) / 2)
  const terracotta = new THREE.MeshLambertMaterial({ color: 0x9a5848 })
  const roofSnow = { value: 0 }
  terracotta.onBeforeCompile = shader => {
    shader.uniforms.uRoofSnow = roofSnow
    shader.vertexShader = 'varying vec3 vRoofPoint;\nvarying vec3 vRoofNormal;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\nvRoofPoint = position;\nvRoofNormal = normal;',
    )
    shader.fragmentShader = 'varying vec3 vRoofPoint;\nvarying vec3 vRoofNormal;\nuniform float uRoofSnow;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      if (vRoofNormal.y > 0.45) {
        // 由屋脊向檐口逐排铺瓦，纵向弧面带出不同的受光。
        float course = (1.75 - vRoofPoint.y) * 3.75;
        float column = (vRoofPoint.z + 1.95) / 0.41 + mod(floor(course), 2.0) * 0.5;
        float roll = cos(column * 6.2831853);
        float aa = clamp(fwidth(course), 0.012, 0.20);
        float lip = 1.0 - smoothstep(0.025, 0.045 + aa, abs(fract(course + 0.5) - 0.5));
        float seam = 1.0 - smoothstep(0.015, 0.05 + min(fwidth(vRoofPoint.z / 0.41), 0.20), abs(fract(column + 0.5) - 0.5));
        float variation = fract(sin(dot(vec2(floor(column), floor(course)), vec2(13.1, 37.7))) * 1627.3);
        diffuseColor.rgb *= 1.02 + 0.13 * roll + 0.12 * variation - 0.22 * lip - 0.12 * seam;
        float meltLevel = 0.39 + 0.17 * sin(vRoofPoint.z * 3.0 + vRoofPoint.x * 1.4) + 0.11 * cos(vRoofPoint.x * 4.7 - vRoofPoint.z) + 0.13 * vRoofNormal.x + 0.08 * variation;
        float roofCover = smoothstep(0.0, 0.08, uRoofSnow) * smoothstep(meltLevel - 0.07, meltLevel + 0.10, uRoofSnow);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.90, 0.93, 0.96), roofCover);
      } else if (abs(vRoofNormal.z) > 0.8) {
        float board = (vRoofPoint.x + 2.55) / 0.39;
        float joint = 1.0 - smoothstep(0.02, 0.05 + min(fwidth(board), 0.18), abs(fract(board + 0.5) - 0.5));
        float grain = sin(board * 17.0 + sin(vRoofPoint.y * 2.4 + floor(board)));
        grain *= 1.0 - smoothstep(0.9, 3.0, fwidth(board * 17.0));
        float verge = 1.75 - abs(vRoofPoint.x) * (1.75 / 2.55) - vRoofPoint.y;
        float trim = 1.0 - smoothstep(0.07, 0.095, min(verge, vRoofPoint.y));
        diffuseColor.rgb *= vec3(0.96, 1.11, 1.04) * (0.89 + grain * 0.055 - joint * 0.18 - trim * 0.12);
      }
    `)
  }
  const roof = new THREE.Mesh(roofGeometry, terracotta)
  roof.position.y = h
  roof.castShadow = true
  group.add(roof)

  group.add(kit.box([0.85, 1.5, 0.08], 0x6b4a33, [-1.05, 0.75, d / 2 + 0.05]))
  group.add(kit.box([1.3, 0.16, 0.7], 0x8f7c66, [-1.05, 0.08, d / 2 + 0.35]))
  const windowMaterial = new THREE.MeshLambertMaterial({ color: 0xf3e3b6, emissive: 0xffbf66, emissiveIntensity: 0 })
  const front = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.72, 0.06), windowMaterial)
  front.position.set(0.95, 1.35, d / 2 + 0.04)
  group.add(front)
  const side = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.72, 0.9), windowMaterial)
  side.position.set(w / 2 + 0.04, 1.35, 0)
  group.add(side)
  group.add(kit.box([0.06, 0.72, 0.07], 0x6b4a33, [0.95, 1.35, d / 2 + 0.07]))
  group.add(kit.box([0.85, 0.06, 0.07], 0x6b4a33, [0.95, 1.35, d / 2 + 0.07]))
  const chimneyHeight = 1.4
  const chimney = kit.box([0.5, chimneyHeight, 0.5], 0x9a8f84, [1.15, h + 1.15, -0.6])
  group.add(chimney)

  const light = new THREE.PointLight(0xffb35c, 0, 7, 1.6)
  light.position.set(0.95, 1.3, d / 2 + 0.8)
  group.add(light)
  group.position.set(CABIN.x, groundHeight(CABIN.x, CABIN.z), CABIN.z)
  group.rotation.y = CABIN.yaw
  group.updateMatrixWorld(true)
  const chimneyTop = chimney.localToWorld(new THREE.Vector3(0, chimneyHeight / 2, 0))
  return { group, window: windowMaterial, light, setSurface(weather) { roofSnow.value = roofSnowCover(weather) }, chimneyTop }
}

export function makeFence(kit: Kit): THREE.Group {
  const group = new THREE.Group()
  const [x0, z0] = FENCE.from
  const [x1, z1] = FENCE.to
  const n = 8
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1)
    const x = lerp(x0, x1, t)
    const z = lerp(z0, z1, t)
    group.add(kit.box([0.12, 0.95, 0.12], 0xb39472, [x, groundHeight(x, z) + 0.45, z]))
  }
  const len = Math.hypot(x1 - x0, z1 - z0)
  const angle = Math.atan2(-(z1 - z0), x1 - x0)
  for (const y of [0.35, 0.7]) {
    const rail = kit.box([len, 0.07, 0.05], 0xa3845f, [(x0 + x1) / 2, groundHeight((x0 + x1) / 2, (z0 + z1) / 2) + y, (z0 + z1) / 2])
    rail.rotation.y = angle
    group.add(rail)
  }
  return group
}

export interface Tree {
  group: THREE.Group
  /** 树冠（含枝桠），随风摆动 */
  crown: THREE.Group
  leaves: THREE.Group
  bare: THREE.Group
  snow: THREE.Group
  /** 侧枝分叉内侧的落脚点（树的本地坐标）。 */
  perch: THREE.Vector3
  setSeason(palette: GardenPalette, snowCover: number, blend: SeasonBlend): void
}

/** 叶柄在原点，叶尖沿 +x；两侧叶缘绕中脉轻轻折起。 */
function leafBlade() {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0, 0.22, 0.025, -0.17, 0.51, 0.065, -0.24, 0.78, 0.025, -0.15,
    1, -0.11, 0.015, 0.76, 0.035, 0.15, 0.48, 0.055, 0.24, 0.19, 0.015, 0.14,
    0.48, 0.095, 0,
  ], 3))
  geometry.setIndex([0, 1, 8, 1, 2, 8, 2, 3, 8, 3, 4, 8, 4, 5, 8, 5, 6, 8, 6, 7, 8, 7, 0, 8])
  geometry.computeVertexNormals()
  return geometry
}

/** 梧桐的叶柄接在心形叶基；五个裂片由同一点发出。 */
function wutongLeaf() {
  const outline = [
    [0.0, 0.0], [-0.06, -0.22], [0.08, -0.46], [0.32, -0.34],
    [0.49, -0.58], [0.57, -0.30], [0.58, -0.17], [1.0, 0.02],
    [0.58, 0.20], [0.52, 0.33], [0.43, 0.57], [0.29, 0.31],
    [0.06, 0.43], [-0.07, 0.22],
  ] as const
  const positions = [0.29, 0.085, 0.0]
  const indices: number[] = []
  outline.forEach(([x, z], i) => {
    positions.push(x, -0.07 * x + 0.025 * Math.cos(i * 2.1), z)
    indices.push(0, (i + 1) % outline.length + 1, i + 1)
  })
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}

/** 三种树皮共用一张纹理，随页底场景加载，远处由 mipmap 过滤细纹。 */
export function loadBarkGrain(redraw: () => void) {
  const tile = document.createElement('canvas')
  tile.width = tile.height = 512
  const ctx = tile.getContext('2d')!
  ctx.fillStyle = '#808080'
  ctx.fillRect(0, 0, tile.width, tile.height)
  const texture = new THREE.CanvasTexture(tile)
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  new THREE.ImageLoader().load(barkGrainUrl, image => {
    ctx.drawImage(image, 0, 0, tile.width, tile.height)
    texture.needsUpdate = true
    redraw()
  })
  return texture
}

function barkMaterial(kit: Kit, parameters: THREE.MeshLambertMaterialParameters, contrast: number, coarseShare = 1, pine = false) {
  const material = new THREE.MeshLambertMaterial({ ...parameters, map: kit.barkGrain })
  if (!kit.barkGrain) return material
  material.onBeforeCompile = shader => {
    shader.uniforms.uBarkGrain = { value: new THREE.Vector3(contrast, coarseShare, pine ? 1 : 0) }
    shader.vertexShader = 'attribute float barkDiameter;\nvarying vec2 vBark;\n' + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vBark = vec2(barkDiameter * length(modelMatrix[0].xyz), 1.0);
      #ifdef USE_INSTANCING
        vBark.x *= length(instanceMatrix[0].xyz);
      #endif
      #ifdef ROOT_FLARE
        // 直立的树皮延续到近地处，向外隆起的根脊提前淡出。
        float flare = smoothstep(0.42, 0.66, length(position.xz));
        vBark.y = smoothstep(-0.11, 0.27, position.y) * (1.0 - flare);
      #endif
    `)
    shader.fragmentShader = 'uniform vec3 uBarkGrain;\nvarying vec2 vBark;\n' + shader.fragmentShader.replace('#include <map_fragment>', `
      vec3 grain = texture2D(map, vMapUv).rgb;
      float thick = smoothstep(0.07, 0.38, vBark.x);
      float plates = mix(grain.r, grain.g, uBarkGrain.z);
      float detail = mix(grain.b, plates, 0.90 * thick * uBarkGrain.y) - 0.5;
      diffuseColor.rgb *= 1.0 + detail * uBarkGrain.x * mix(0.60, 1.0, thick) * vBark.y;
    `)
  }
  return material
}

function setBarkCoordinates(geometry: THREE.BufferGeometry, base: number, tip: number, length: number, start: number, offset: number) {
  const uv = geometry.getAttribute('uv')
  const diameter = new Float32Array(uv.count)
  // 让较厚的树皮能展现整块裂皮，横向平铺整数圈以闭合接缝。
  const wraps = Math.max(1, Math.round(2 * Math.PI * base / 1.8))
  for (let i = 0; i < uv.count; i++) {
    const t = uv.getY(i)
    diameter[i] = 2 * lerp(base, tip, t)
    uv.setXY(i, uv.getX(i) * wraps + offset, (start + t * length) / 1.8)
  }
  geometry.setAttribute('barkDiameter', new THREE.BufferAttribute(diameter, 1))
}

function branchCurve(from: THREE.Vector3, to: THREE.Vector3, bend: number, lift: number) {
  const middle = from.clone().lerp(to, 0.5)
  middle.x += (to.z - from.z) * bend
  middle.z -= (to.x - from.x) * bend
  middle.y += lift
  return new THREE.QuadraticBezierCurve3(from, middle, to)
}

/** 环截面沿母枝的切线弯曲、收细，分枝和叶柄也取自这条中心线。 */
function branchGeometry(curve: THREE.QuadraticBezierCurve3, base: number, tip: number, sides: number, rings: number,
  barkStart = curve.v0.y, barkOffset = curve.v0.x * 0.37 + curve.v0.z * 0.19) {
  const { v0, v1, v2 } = curve
  const length = v0.distanceTo(v1) + v1.distanceTo(v2)
  const geometry = new THREE.CylinderGeometry(tip, base, length, sides, rings, true)
  const pos = geometry.getAttribute('position'), normals = geometry.getAttribute('normal')
  const start = v1.clone().sub(v0), end = v2.clone().sub(v1)
  const up = new THREE.Vector3(0, 1, 0), frame = new THREE.Quaternion()
  const center = new THREE.Vector3(), point = new THREE.Vector3()
  for (let ring = 0; ring <= rings; ring++) {
    const t = 1 - ring / rings
    curve.getPoint(t, center)
    frame.setFromUnitVectors(up, point.lerpVectors(start, end, t).normalize())
    for (let j = 0; j <= sides; j++) {
      const i = ring * (sides + 1) + j
      point.set(pos.getX(i), 0, pos.getZ(i)).applyQuaternion(frame).add(center)
      pos.setXYZ(i, point.x, point.y, point.z)
      point.fromBufferAttribute(normals, i).applyQuaternion(frame)
      normals.setXYZ(i, point.x, point.y, point.z)
    }
  }
  setBarkCoordinates(geometry, base, tip, length, barkStart, barkOffset)
  return geometry
}

/** 建模时打散一次绘制顺序，让每天增减的叶片分布在整棵树上。 */
function shuffleLeaves<T>(leaves: T[], rand: () => number) {
  for (let i = leaves.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const leaf = leaves[i]!
    leaves[i] = leaves[j]!
    leaves[j] = leaf
  }
}

const leafColorProgress = (progress: number, rank: number) => THREE.MathUtils.clamp((progress - 0.4 * rank) / 0.6, 0, 1)

/** 分叉枝条长出交替排列的叶片。落叶以后，同一套枝条构成冬季剪影。 */
function cherryBlossoms(blades: { matrix: THREE.Matrix4 }[]) {
  const shape = new THREE.Shape()
  const valley = 0.22, petal = 0.65
  shape.moveTo(valley, 0)
  for (let i = 0; i < 5; i++) {
    const a = i * Math.PI * 2 / 5, next = (i + 1) * Math.PI * 2 / 5
    shape.bezierCurveTo(petal * Math.cos(a + 0.15), petal * Math.sin(a + 0.15), petal * Math.cos(next - 0.15), petal * Math.sin(next - 0.15), valley * Math.cos(next), valley * Math.sin(next))
  }
  const mesh = new THREE.InstancedMesh(new THREE.ShapeGeometry(shape, 4).rotateX(-0.8), new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }), Math.floor(blades.length / 3))
  const tip = new THREE.Matrix4().makeTranslation(0.46, 0.14, 0.05), placement = new THREE.Matrix4(), tint = new THREE.Color()
  for (let i = 0; i < mesh.count; i++) {
    mesh.setMatrixAt(i, placement.multiplyMatrices(blades[i * 3]!.matrix, tip))
    mesh.setColorAt(i, tint.setHex([0xf1a7ba, 0xf9cad6, 0xffe3e9][i % 3]!))
  }
  mesh.computeBoundingSphere()
  mesh.name = 'Cherry blossoms'
  return mesh
}

export function makeTree(kit: Kit, seed: number, withPerch: boolean, groundLevel: TerrainHeight = () => 0, species: 'persimmon' | 'cherry' = 'persimmon'): Tree {
  const rand = seeded(seed)
  const group = new THREE.Group()
  const main = species === 'persimmon'
  group.name = main ? 'Persimmon tree' : 'Cottage cherry'
  const contrast = withPerch ? 1.65 : 1.8
  const bark = barkMaterial(kit, { color: 0x806a56 }, contrast)
  const sides = 48
  const levels = main ? [TREE.height, 2.94, 2.66, 2.38, 2.1, 1.8, 1.5, 1.2] : [TREE.height, 1.8]
  levels.push(0.92, 0.64, 0.39, 0.23, 0.12, 0.045, -0.09)
  const trunkShape = new THREE.CylinderGeometry(TREE.rTop, TREE.rBase, TREE.height, sides, levels.length - 1, true)
  const trunkPoints = trunkShape.getAttribute('position'), trunkUV = trunkShape.getAttribute('uv')
  levels.forEach((h, ring) => {
    for (let j = 0; j <= sides; j++) {
      const k = ring * (sides + 1) + j
      const angle = Math.atan2(trunkPoints.getZ(k), trunkPoints.getX(k))
      const radius = trunkRadius(h, angle - (withPerch ? 0 : 0.85), main)
      const x = Math.cos(angle) * radius, z = Math.sin(angle) * radius
      const slope = h < 0.64 ? groundLevel(x, z) * (1 - smoothstep(0, 0.64, h)) : 0
      trunkPoints.setXYZ(k, x, h + slope, z)
      trunkUV.setY(k, h / TREE.height)
    }
  })
  trunkShape.computeVertexNormals()
  const normals = trunkShape.getAttribute('normal'), seam = new THREE.Vector3(), other = new THREE.Vector3()
  levels.forEach((_, ring) => {
    const k = ring * (sides + 1)
    seam.fromBufferAttribute(normals, k).add(other.fromBufferAttribute(normals, k + sides)).normalize()
    normals.setXYZ(k, seam.x, seam.y, seam.z)
    normals.setXYZ(k + sides, seam.x, seam.y, seam.z)
  })
  setBarkCoordinates(trunkShape, TREE.rBase, TREE.rTop, TREE.height, 0, seed * 0.17)
  const roots = ROOT_RIDGES.map(([direction, reach], i) => {
    const angle = direction + (withPerch ? 0 : 0.85)
    const dx = Math.cos(angle), dz = Math.sin(angle), turn = i % 2 ? -0.19 : 0.16
    const onSlope = (distance: number, sideways: number, exposed: number) => {
      const x = distance * dx - sideways * dz, z = distance * dz + sideways * dx
      return new THREE.Vector3(x, groundLevel(x, z) + exposed, z)
    }
    // 从根脊内侧长出，沿坡面短暂显露，再弯入土中。
    const root = new THREE.QuadraticBezierCurve3(onSlope(0.47, 0, 0.16), onSlope(0.78 + reach * 0.42, turn, 0.065), onSlope(0.94 + reach, turn * 0.70, -0.09))
    return branchGeometry(root, 0.115 + reach * 0.045, 0.014, 8, 7)
  })
  // 柿树只在根颈渐隐裂纹。外露根使用独立的无贴图哑光材质，保留坡面和根脊的明暗。
  const stemBark = main ? barkMaterial(kit, { color: bark.color, vertexColors: true }, contrast) : bark
  const trunk = new THREE.Mesh(main ? trunkShape : mergeGeometries([trunkShape, ...roots])!, stemBark)
  trunk.castShadow = true
  group.add(trunk)
  if (main) {
    stemBark.defines = { ROOT_FLARE: 1 }
    const rootMesh = new THREE.Mesh(mergeGeometries(roots)!, new THREE.MeshLambertMaterial({ color: bark.color, vertexColors: true }))
    // 用到实际地表的距离压暗根脚，两部分在交接处保持同一底色。
    for (const geometry of [trunkShape, rootMesh.geometry]) {
      const pos = geometry.getAttribute('position')
      const colors = new THREE.BufferAttribute(new Float32Array(pos.count * 3), 3)
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i)
        const gap = y < 0.64 ? y - groundLevel(pos.getX(i), pos.getZ(i)) : y
        const shade = 0.62 + 0.22 * smoothstep(0, 0.28, gap) + 0.16 * smoothstep(0.28, 0.64, gap)
        colors.setXYZ(i, shade, shade, shade)
      }
      geometry.setAttribute('color', colors)
    }
    rootMesh.castShadow = true
    group.add(rootMesh)
  } else trunkShape.dispose()
  roots.forEach(piece => piece.dispose())

  const crown = new THREE.Group()
  crown.position.y = TREE.height - 0.2
  group.add(crown)
  const bare = new THREE.Group(), snow = new THREE.Group(), leaves = new THREE.Group()
  crown.add(bare, snow, leaves)
  const woodParts: THREE.BufferGeometry[] = []
  const blades: { matrix: THREE.Matrix4; tone: number }[] = []
  const accents = new THREE.Group()
  const accentMaterial = main ? new THREE.MeshLambertMaterial({ flatShading: true }) : null
  const pose = new THREE.Object3D()
  function wood(from: THREE.Vector3, to: THREE.Vector3, base: number, tip: number, bend: number, lift: number) {
    const curve = branchCurve(from, to, bend, lift)
    woodParts.push(branchGeometry(curve, base, tip, base > 0.1 ? 9 : 5, base > 0.04 ? 5 : 3))
    return curve
  }
  const collar = TREE.height - crown.position.y - 0.025
  const leader = new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, collar, 0), new THREE.Vector3(0, 0.88, 0), new THREE.Vector3(0.18, 1.35, -0.12))
  // 主干和延长枝共用接缝处的直径、环向起点及纹理高度。
  woodParts.push(branchGeometry(leader, TREE.rTop + 0.001, 0.052, 16, 6, collar + crown.position.y, seed * 0.17))
  for (let i = 0; i < 9; i++) {
    const level = i / 8
    const angle = i * 2.4 + rand() * 0.35
    const start = level < 0.4 ? new THREE.Vector3(0, -0.52 + level * 1.72, 0) : leader.getPoint((level - 0.4) / 0.6)
    const reach = (1.4 - level * 0.80) * (0.85 + rand() * 0.25)
    const joint = new THREE.Vector3(reach * Math.cos(angle), 0.85 + level * 1.45, reach * Math.sin(angle))
    const scaffold = wood(start, joint, 0.19 - level * 0.11, 0.040, rand() * 0.46 - 0.23, -0.22)
    for (let j = 0; j < 4; j++) {
      const side = j % 2 ? 1 : -1
      const at = scaffold.getPoint(j === 3 ? 1 : 0.44 + j * 0.16 + rand() * 0.08)
      const bearing = angle + side * (0.28 + rand() * 0.78)
      const span = 0.56 + rand() * 0.46
      const fork = at.clone().add(new THREE.Vector3(span * Math.cos(bearing), 0.28 + rand() * 0.56, span * Math.sin(bearing)))
      const bough = wood(at, fork, 0.060 - j * 0.006, 0.014, side * 0.22, -0.12)
      const twigCount = 3 + Math.floor(rand() * 3)
      for (let k = 0; k < twigCount; k++) {
        const shoot = bough.getPoint(k === twigCount - 1 ? 1 : 0.24 + k / twigCount * 0.77 + rand() * 0.06)
        const turn = k % 2 ? 1 : -1
        const heading = bearing + turn * (0.22 + rand() * 0.75)
        const length = 0.32 + rand() * 0.40
        const rise = 0.06 + level * 0.23 + (rand() - 0.25) * 0.47
        const tip = shoot.clone().add(new THREE.Vector3(length * Math.cos(heading), rise, length * Math.sin(heading)))
        const twig = wood(shoot, tip, 0.022 - k * 0.002, 0.0025, turn * 0.28, -0.10)
        if ((i + j + k) % 3 === 0) {
          const node = twig.getPoint(0.54 + rand() * 0.16)
          const az = heading - turn * (0.48 + rand() * 0.38)
          const spur = node.clone().add(new THREE.Vector3(0.20 * Math.cos(az), 0.08 + rand() * 0.12, 0.20 * Math.sin(az)))
          wood(node, spur, 0.008, 0.002, -turn * 0.20, 0.035)
        }
        for (let n = 0; n < 13; n++) {
          const t = 0.08 + n * 0.072
          const side = n % 2 ? 1 : -1
          twig.getPoint(t, pose.position)
          pose.rotation.set((rand() - 0.5) * 1.5, -heading - side * (0.4 + rand() * 0.8), (rand() - 0.58) * 1.25, 'YXZ')
          const size = (0.34 + rand() * 0.18) * (1 - t * 0.20)
          pose.scale.set(size, size, size * (0.95 + rand() * 0.3))
          pose.updateMatrix()
          blades.push({ matrix: pose.matrix.clone(), tone: 0.16 + level * 0.32 + (fork.y / 3) * 0.18 + rand() * 0.32 })
        }
      }
      if (j === 1) {
        if (accentMaterial) {
          const accent = kit.blob([0.095, 0.085, 0.095], 0xe8792f, [fork.x, fork.y - 0.08, fork.z], [10, 8])
          accent.material = accentMaterial
          accents.add(accent)
        }
        const cap = kit.blob([0.14, 0.045, 0.095], 0xf6f8fa, [fork.x, fork.y + 0.03, fork.z])
        snow.add(cap)
      }
    }
  }
  const perch = new THREE.Vector3()
  if (withPerch) {
    const limb = wood(new THREE.Vector3(0, 2.10 - crown.position.y, 0.15), new THREE.Vector3(-2.12, 2.56 - crown.position.y, 0.60), 0.105, 0.019, 0.16, -0.16)
    const fork = limb.getPoint(0.84)
    wood(fork, fork.clone().add(new THREE.Vector3(-0.25, 0.24, -0.18)), 0.024, 0.003, 0.16, -0.04)
    wood(limb.v2, limb.v2.clone().add(new THREE.Vector3(-0.27, 0.08, 0.12)), 0.019, 0.002, -0.16, 0.03)
    limb.getPoint(0.74, perch).add(crown.position)
    perch.y += lerp(0.105, 0.019, 0.74)
  }
  const branches = new THREE.Mesh(mergeGeometries(woodParts)!, bark)
  woodParts.forEach(piece => piece.dispose())
  if (main) {
    const grainScale = new THREE.Matrix3().makeScale(3, 3)
    for (const mesh of [trunk, branches]) {
      const uv = mesh.geometry.getAttribute('uv') as THREE.BufferAttribute
      uv.applyMatrix3(grainScale)
    }
  }
  branches.castShadow = true
  bare.add(branches)
  const leafMaterial = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, emissiveIntensity: 0.13 })
  shuffleLeaves(blades, rand)
  const foliage = new THREE.InstancedMesh(leafBlade(), leafMaterial, blades.length)
  blades.forEach(({ matrix }, i) => foliage.setMatrixAt(i, matrix))
  foliage.computeBoundingSphere() // 在初春只画几片叶时也保留完整树冠的包围球。
  foliage.castShadow = true
  leaves.add(foliage, accents)
  const blossoms = species === 'cherry' ? cherryBlossoms(blades) : null
  if (blossoms) leaves.add(blossoms)
  const timing = treeTiming('oak', seed)
  return {
    group, crown, leaves, bare, snow, perch,
    setSeason(palette, snowCover, gardenSeason) {
      const blend = treeSeason(gardenSeason, timing)
      const spring = seasonWeight(blend, 'spring'), autumn = seasonWeight(blend, 'autumn')
      foliage.count = Math.round(blades.length * (1 - seasonWeight(blend, 'winter')) * (blossoms ? 1 - 0.48 * spring : 1))
      if (blossoms) blossoms.count = Math.round(blossoms.instanceMatrix.count * spring * (1 - snowCover * 0.6))
      leaves.visible = foliage.count > 0 || (blossoms?.count ?? 0) > 0
      snow.visible = snowCover > 0.02
      if (snow.visible) snow.children.forEach(cap => cap.scale.set(0.14 * Math.sqrt(snowCover), 0.045 * snowCover, 0.095 * Math.sqrt(snowCover)))
      if (!palette.canopy) return
      const start = canopyTones(blend.from), end = canopyTones(blend.to)
      const shade = new THREE.Color(start[1]!), sunlit = new THREE.Color(start[2]!)
      const nextShade = new THREE.Color(end[1]!), nextSunlit = new THREE.Color(end[2]!)
      const tint = new THREE.Color(), nextTint = new THREE.Color()
      for (let i = 0; i < foliage.count; i++) {
        const { tone } = blades[i]!
        const progress = leafColorProgress(blend.progress, (i % 37) / 36)
        tint.copy(shade).lerp(sunlit, tone).lerp(nextTint.copy(nextShade).lerp(nextSunlit, tone), progress)
        foliage.setColorAt(i, tint)
      }
      if (foliage.instanceColor) foliage.instanceColor.needsUpdate = true
      leafMaterial.emissive.setHex(palette.canopy[0]!)
      accents.visible = autumn + spring > 0
      if (palette.accent !== null) accentMaterial?.color.setHex(palette.accent)
      const size = autumn > 0 ? 1 : 0.47
      accents.children.forEach((child, i) => {
        child.visible = i < Math.round(accents.children.length * (autumn + 0.45 * spring))
        child.scale.set(0.095 * size, 0.085 * size, 0.095 * size)
      })
    },
  }
}

const ROOT_RIDGES = [[0.30, 0.87], [2.54, 0.70], [-1.36, 0.56]] as const

/** 三道不等宽的根脊从树干连续收进土里。松鼠攀爬沿同一表面取点。 */
export function trunkRadius(h: number, angle = 0, main = true): number {
  const t = THREE.MathUtils.clamp(h / TREE.height, 0, 1)
  let stem = lerp(TREE.rBase, TREE.rTop, t)
  if (main) {
    // 轻微偏转并留下纵向起伏。各圈平均半径不变，根部和树冠接点保持原位。
    const bend = 0.065 * Math.sin(2 * Math.PI * t - 0.34) * Math.cos(angle - 0.25)
    const ridges = 0.019 * Math.cos(3 * angle + t) + 0.01 * Math.sin(5 * angle - 1.4 * t)
    stem += Math.sin(Math.PI * t) * (bend + ridges)
  }
  if (h >= 0.88) return stem
  const flare = (1 - Math.max(0, h) / 0.88) ** 3
  let width = 0.12
  for (const [direction, reach] of ROOT_RIDGES) width += reach * Math.max(0, Math.cos(angle - direction)) ** 24
  return stem + width * flare
}

export interface Pine { group: THREE.Group; setColors(pine: [number, number], snowCover: number): void }

/** 远近雪松使用同一种枝梢轮廓，远景减少细枝数。 */
function cedarNeedles(seed: number, distant: boolean) {
  const rand = seeded(seed)
  const tiers = distant ? 7 : 11
  const sidePairs = distant ? 1 : 4
  const points: number[] = []
  const indices: number[] = []
  const tones: number[] = []
  const spray = (x: number, y: number, z: number, angle: number, length: number, width: number, tone: number) => {
    const dx = Math.cos(angle), dz = Math.sin(angle)
    const i = points.length / 3
    const shoulder = length * 0.48
    points.push(x, y, z,
      x + dx * shoulder - dz * width, y - length * 0.13, z + dz * shoulder + dx * width,
      x + dx * shoulder, y + length * 0.11, z + dz * shoulder,
      x + dx * shoulder + dz * width, y - length * 0.13, z + dz * shoulder - dx * width,
      x + dx * length, y + length * 0.07, z + dz * length)
    indices.push(i, i + 2, i + 1, i, i + 3, i + 2, i + 1, i + 2, i + 4, i + 2, i + 3, i + 4)
    tones.push(tone * 0.55, tone * 0.72, tone, tone * 0.80, Math.min(1, tone + 0.18))
  }
  for (let tier = 0; tier < tiers; tier++) {
    const t = tier / tiers
    const height = 0.85 + 3.12 * t
    const rotation = rand() * Math.PI * 2
    const count = distant ? 6 : Math.round(10 - 4 * t)
    for (let branch = 0; branch < count; branch++) {
      const angle = rotation + (branch + rand() * 0.36) * Math.PI * 2 / count
      const radius = (1.52 - t * 1.40) * (0.76 + rand() * 0.34)
      const y = height + (rand() - 0.5) * 0.19
      const tone = 0.25 + t * 0.27 + rand() * 0.36
      const dx = Math.cos(angle), dz = Math.sin(angle)
      spray(0, y, 0, angle, radius, radius * (distant ? 0.31 : 0.18), tone)
      for (let k = 1; k <= sidePairs; k++) {
        const u = k / (sidePairs + 2)
        for (const side of [-1, 1]) {
          spray(dx * radius * u, y + 0.10 - 0.14 * u, dz * radius * u, angle + side * (0.64 + rand() * 0.27),
            radius * (0.58 - 0.31 * u), radius * (0.10 - 0.04 * u), tone + 0.03)
        }
      }
    }
  }
  if (distant) {
    // 缩小后细枝之间的空隙会超过一个像素。用连续的暗绿色内膛衔接枝梢。
    const sides = 9
    const rings = 8
    const start = points.length / 3
    for (let row = 0; row <= rings; row++) {
      const t = row / rings
      for (let k = 0; k < sides; k++) {
        const angle = k * Math.PI * 2 / sides
        const radius = (0.88 * (1 - t) ** 0.85 + 0.014) * (1 + 0.19 * Math.sin(3 * angle + row * 0.72))
        const y = 0.81 + t * 3.0 + 0.085 * (1 - t) * Math.cos(4 * angle + row)
        points.push(radius * Math.cos(angle), y, radius * Math.sin(angle))
        tones.push(0.23 + 0.25 * t + 0.07 * Math.sin(3 * angle))
        if (row < rings) {
          const current = start + row * sides + k
          const next = start + row * sides + (k + 1) % sides
          indices.push(current, current + sides, next, next, current + sides, next + sides)
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3))
  const colors = new THREE.Float32BufferAttribute(new Float32Array(tones.length * 3), 3)
  geometry.setAttribute('color', colors)
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return { geometry, colors, tones }
}

export function makePine(kit: Kit, scale: number, seed: number): Pine {
  const group = new THREE.Group()
  const trunkShape = new THREE.CylinderGeometry(0.105, 0.17, 0.90, 10)
  setBarkCoordinates(trunkShape, 0.17, 0.105, 0.90, 0, seed * 0.17)
  const trunk = new THREE.Mesh(trunkShape, barkMaterial(kit, { color: 0x745c45 }, 1.75, 1, true))
  trunk.position.y = 0.45
  trunk.castShadow = true
  group.add(trunk)
  const { geometry, colors, tones } = cedarNeedles(seed, false)
  const needles = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }))
  needles.castShadow = true
  group.add(needles)
  group.scale.setScalar(scale)
  return {
    group,
    setColors([light, dark], snowCover) {
      const top = new THREE.Color(light).lerp(new THREE.Color(0xf2f6f7), snowCover)
      const base = new THREE.Color(dark).multiplyScalar(0.68)
      const tint = new THREE.Color()
      tones.forEach((tone, i) => {
        tint.copy(base).lerp(top, lerp(tone, smoothstep(0.28, 0.68, tone), snowCover))
        colors.setXYZ(i, tint.r, tint.g, tint.b)
      })
      colors.needsUpdate = true
    },
  }
}

export function makeRock(kit: Kit, size: number, seed: number): THREE.Mesh {
  const mesh = new THREE.Mesh(jitter(new THREE.DodecahedronGeometry(size, 0), size * 0.35, seed), kit.matte(0xa9a69c))
  mesh.scale.y = 0.6
  mesh.castShadow = true
  mesh.receiveShadow = true
  return mesh
}

function distanceFromOak(x: number, z: number): number {
  return Math.min(Math.hypot(x - TREE.x, z - TREE.z) / MAIN_TREE_SCALE, Math.hypot(x - TREE2.x, z - TREE2.z) / TREE2.scale)
}

/** 三处背风的积叶随日历增减。落点、朝向和显露次序固定。 */
export function makeGroundLeaves(heightAt: TerrainHeight, lowPower: boolean) {
  const rand = seeded(223), pose = new THREE.Object3D(), up = new THREE.Vector3(0, 1, 0), normal = new THREE.Vector3()
  const shades = [0xae7642, 0xc9904f, 0x875934, 0xb99a69, 0x956845]
  const patches = [TREE, TREE2, null].map((tree, i) => {
    const count = (lowPower ? [66, 34, 45] : [116, 58, 83])[i]!
    const timing = tree ? treeTiming('oak', i === 0 ? 41 : 59) : 0
    const leaves: { matrix: THREE.Matrix4; color: number }[] = []
    for (let j = 0; j < count; j++) {
      let x: number, z: number
      if (tree) {
        const a = rand() * Math.PI * 2, r = (0.58 + rand() ** 1.15 * 2.4) * (i === 0 ? MAIN_TREE_SCALE : TREE2.scale)
        x = tree.x + r * Math.cos(a) + 0.22
        z = tree.z + r * Math.sin(a) * 0.78
      } else {
        const t = rand()
        x = lerp(FENCE.from[0], FENCE.to[0], t) + (rand() - 0.5) * 0.65
        z = lerp(FENCE.from[1], FENCE.to[1], t) + (rand() - 0.36) * (0.5 + rand() * 1.1)
      }
      if (distanceFromOak(x, z) < 0.53 || lakeDistance(x, z, 0.13) < 1) continue
      const size = 0.13 + rand() * 0.20
      normal.set(heightAt(x - 0.07, z) - heightAt(x + 0.07, z), 0.14, heightAt(x, z - 0.07) - heightAt(x, z + 0.07)).normalize()
      pose.position.set(x, heightAt(x, z) + 0.012 + rand() * 0.012, z)
      pose.quaternion.setFromUnitVectors(up, normal)
      pose.rotateY(rand() * Math.PI * 2)
      pose.rotateX((rand() - 0.48) * 0.68)
      pose.scale.set(size, size * 0.76, size * (1.05 + rand() * 0.65))
      pose.updateMatrix()
      leaves.push({ matrix: pose.matrix.clone(), color: shades[Math.floor(rand() * shades.length)]! })
    }
    return { timing, leaves }
  })
  const all = patches.flatMap(patch => patch.leaves)
  const mesh = new THREE.InstancedMesh(leafBlade(), new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }), all.length)
  mesh.name = 'Ground leaf litter'
  mesh.receiveShadow = true
  all.forEach((leaf, i) => mesh.setMatrixAt(i, leaf.matrix))
  mesh.computeBoundingSphere()
  const tint = new THREE.Color(), weathered = new THREE.Color(0x76573c)
  return {
    mesh,
    setSeason(blend: SeasonBlend, snowCover: number) {
      const winter = seasonWeight(blend, 'winter')
      let visible = 0
      for (const patch of patches) {
        const amount = litterCover(treeSeason(blend, patch.timing)) * (1 - 0.86 * snowCover)
        const limit = Math.round(patch.leaves.length * amount)
        for (let i = 0; i < limit; i++) {
          const leaf = patch.leaves[i]!
          mesh.setMatrixAt(visible, leaf.matrix)
          mesh.setColorAt(visible++, tint.setHex(leaf.color).lerp(weathered, winter * 0.62))
        }
      }
      mesh.count = visible
      mesh.visible = visible > 0
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    },
  }
}

export interface Grass { mesh: THREE.InstancedMesh; uniforms: { uTime: { value: number }; uAirflow: { value: THREE.Vector2 } }; recolor(colors: number[]): void }

/** 保留小动物经过草丛时的少量遮挡，把多余的花草分到两翼。 */
function meadowX(x: number, z: number, index: number) {
  if (x > -2.5 && x < 9.5 && z > -0.7 && z < 3.4 && index % 3 !== 0) {
    return (index % 2 ? -1 : 1) * (25 + (x + 2.5) * 0.8)
  }
  return x + Math.sign(x) * Math.max(0, Math.abs(x) - 20) * 0.55
}

/** 草叶：实例化的细三角片，顶点着色器里按风力摆动 */
export function makeGrass(count: number): Grass {
  const blade = new THREE.BufferGeometry()
  const vertices: number[] = [], triangles: number[] = []
  // 三片叶共用一丛根，短叶外翻，最高一片接近直立。
  for (const [angle, height, reach] of [[0.1, 0.61, 0.13], [2.3, 0.45, 0.25], [4.4, 0.35, 0.21]] as const) {
    const start = vertices.length / 3
    const dx = Math.cos(angle), dz = Math.sin(angle)
    for (const t of [0, 0.40, 0.76]) {
      const bend = reach * t * t
      const halfWidth = 0.037 * (1 - t * 0.77)
      for (const side of [-1, 1]) vertices.push(dx * bend - side * dz * halfWidth, height * t, dz * bend + side * dx * halfWidth)
    }
    vertices.push(dx * reach, height, dz * reach)
    triangles.push(start, start+1, start+2, start+1, start+3, start+2, start+2, start+3, start+4, start+3, start+5, start+4, start+4, start+5, start+6)
  }
  blade.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3))
  blade.setIndex(triangles)
  blade.computeVertexNormals()
  const uniforms = { uTime: { value: 0 }, uAirflow: { value: new THREE.Vector2() } }
  const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide })
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = 'uniform float uTime;\nuniform vec2 uAirflow;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vec3 grassRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float sway = sin(uTime * 1.7 + grassRoot.x * 0.35 + grassRoot.z * 0.27) * 0.5 + 0.5 + sin(uTime * 3.1 + grassRoot.x * 1.3) * 0.18;
      float bend = position.y * position.y;
      vec2 offset = uAirflow * (0.33 + sway * 0.34) + vec2(0.023 * sin(uTime + grassRoot.x), 0.014 * cos(uTime + grassRoot.z));
      // 草丛实例本身各有朝向，把世界风向投回该实例的局部坐标。
      vec3 worldBend = vec3(offset.x, -length(offset) * 0.25, offset.y) * bend;
      mat3 basis = mat3(instanceMatrix);
      transformed += vec3(dot(worldBend,basis[0])/dot(basis[0],basis[0]), dot(worldBend,basis[1])/dot(basis[1],basis[1]), dot(worldBend,basis[2])/dot(basis[2],basis[2]));`,
    )
  }
  const mesh = new THREE.InstancedMesh(blade, material, count)
  const rand = seeded(7)
  const matrix = new THREE.Matrix4()
  const q = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  const posv = new THREE.Vector3()
  let placed = 0
  let guard = 0
  while (placed < count && guard++ < count * 6) {
    const z = -16 + rand() ** 0.6 * 30
    const x = meadowX((rand() - 0.5) * 70, z, placed)
    if (lakeDistance(x, z, 0.4) < 1.05) continue
    if (Math.hypot(x - CABIN.x, z - CABIN.z) < 3.1) continue
    const s = (0.7 + rand() * 0.7) * lerp(0.08, 1, smoothstep(0.55, 2, distanceFromOak(x, z)))
    posv.set(x, groundHeight(x, z) - 0.02, z)
    // 各草丛的朝向和高度有自然差异
    q.setFromEuler(new THREE.Euler((rand() - 0.5) * 0.5, (rand() - 0.5) * Math.PI * 2, (rand() - 0.5) * 0.5))
    scale.set(s, s * (0.7 + rand() * 0.8), s)
    matrix.compose(posv, q, scale)
    mesh.setMatrixAt(placed, matrix)
    mesh.setColorAt(placed, new THREE.Color(0xffffff))
    placed++
  }
  mesh.count = placed
  const tones = Array.from({ length: placed }, () => Math.floor(rand() * 3))
  const color = new THREE.Color()
  return {
    mesh,
    uniforms,
    recolor(colors) {
      tones.forEach((tone, i) => { color.setHex(colors[tone] ?? colors[0]!); mesh.setColorAt(i, color) })
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    },
  }
}

export interface Flowers { group: THREE.Group; setSeason(colors: number[], winter: number, snowCover: number): void }

/** 花瓣从花托卷起，杯形花有六瓣，重瓣花有向内收拢的两圈。 */
function petalCrown(rosette: boolean) {
  const positions: number[] = []
  const indices: number[] = []
  const tones: number[] = []
  const rings = rosette ? [7, 5] : [3, 3]
  for (const [ring, count] of rings.entries()) {
    for (let petal = 0; petal < count; petal++) {
      const azimuth = petal * Math.PI * 2 / count + ring * Math.PI / count
      const start = positions.length / 3
      for (let row = 0; row <= 4; row++) {
        const t = row / 4
        const width = 0.018 + Math.sin(Math.PI * t * 0.82) * (rosette ? 0.103 : 0.077)
        for (let col = -1; col <= 1; col++) {
          const radius = rosette ? (0.018 + 0.18 * t ** 1.35) * (ring ? 0.55 : 1) : (0.014 + Math.sin(t * 2.14) * 0.115) * (ring ? 0.81 : 1)
          const r = radius - col * col * t * 0.024
          const side = col * width * (ring ? 0.82 : 1)
          const y = 0.40 + t * (rosette ? 0.12 + ring * 0.058 : 0.22 + ring * 0.014) - col * col * t * 0.035
          positions.push(r * Math.cos(azimuth) - side * Math.sin(azimuth), y, r * Math.sin(azimuth) + side * Math.cos(azimuth))
          tones.push(0.60 + 0.40 * t, 0.50 + 0.50 * t, 0.52 + 0.48 * t)
          if (row < 4 && col < 1) {
            const i = start + row * 3 + col + 1
            indices.push(i, i + 3, i + 1, i + 1, i + 3, i + 4)
          }
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(tones, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}

export function makeFlowers(count: number, heightAt: TerrainHeight = groundHeight): Flowers {
  const group = new THREE.Group()
  const stems = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.010, 0.017, 0.41, 5).translate(0, 0.204, 0),
    new THREE.MeshLambertMaterial({ color: 0x69864e }), count)
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  const heads = [
    new THREE.InstancedMesh(petalCrown(false), material, Math.ceil(count / 2)),
    new THREE.InstancedMesh(petalCrown(true), material, Math.floor(count / 2)),
  ]
  const husks: THREE.BufferGeometry[] = [stems.geometry.clone()]
  for (let i = 0; i < 6; i++) {
    const side = i % 2 ? 1 : -1
    husks.push(new THREE.SphereGeometry(1, 6, 4).scale(0.024, 0.059 - i * 0.003, 0.020)
      .rotateZ(-side * 0.38).translate(side * 0.017, 0.416 + i * 0.025, 0))
  }
  const dry = new THREE.InstancedMesh(mergeGeometries(husks)!, new THREE.MeshLambertMaterial({ color: 0xffffff }), count)
  dry.name = 'Dry seed heads'
  husks.forEach(part => part.dispose())
  group.add(stems, ...heads, dry)
  const rand = seeded(19)
  const pose = new THREE.Object3D()
  const tones: number[] = []
  while (tones.length < count) {
    const z = -12 + rand() * 24
    const x = meadowX((rand() - 0.5) * 60, z, tones.length)
    if (lakeDistance(x, z, 0.6) < 1.05 || Math.hypot(x - CABIN.x, z - CABIN.z) < 3.2 || distanceFromOak(x, z) < 1.25) continue
    pose.position.set(x, heightAt(x, z) - 0.012, z)
    pose.rotation.set((rand() - 0.5) * 0.36, rand() * Math.PI * 2, (rand() - 0.5) * 0.40)
    pose.scale.setScalar(0.80 + rand() * 0.55)
    pose.updateMatrix()
    const index = tones.length
    stems.setMatrixAt(index, pose.matrix)
    dry.setMatrixAt(index, pose.matrix)
    heads[index % 2]!.setMatrixAt(index >> 1, pose.matrix)
    tones.push(rand())
  }
  for (const mesh of [...heads, stems, dry]) mesh.computeBoundingSphere()
  const tint = new THREE.Color(), dryStem = new THREE.Color(0x9a8669)
  const dryColors = [0x90795c, 0xa69070, 0x826e59]
  return {
    group,
    setSeason(colors, winter, snowCover) {
      const open = Math.round(count * (1 - 0.95 * winter))
      const standing = Math.round(count * (1 - 0.47 * winter))
      const blooms = colors.length ? Math.round(open * (1 - snowCover) ** 2) : 0
      dry.count = Math.round((standing - open) * (1 - 0.45 * snowCover))
      stems.count = blooms
      group.visible = blooms + dry.count > 0
      heads[0]!.count = Math.ceil(blooms / 2)
      heads[1]!.count = Math.floor(blooms / 2)
      stems.material.color.setHex(0x69864e).lerp(dryStem, winter)
      for (let i = 0; i < blooms; i++) heads[i % 2]!.setColorAt(i >> 1, tint.setHex(colors[Math.floor(tones[i]! * colors.length)]!))
      for (const head of heads) if (head.instanceColor) head.instanceColor.needsUpdate = true
      for (let i = 0; i < dry.count; i++) {
        stems.getMatrixAt(open + i, pose.matrix)
        dry.setMatrixAt(i, pose.matrix)
        dry.setColorAt(i, tint.setHex(dryColors[Math.floor(tones[open + i]! * dryColors.length)]!))
      }
      dry.instanceMatrix.needsUpdate = true
      if (dry.instanceColor) dry.instanceColor.needsUpdate = true
    },
  }
}

/** 背景林复用近景树种，每种树共用几何体，在河道外错落种植。 */
export function makeDistantTrees(kit: Kit, count: number) {
  const group = new THREE.Group()
  const stands: THREE.Matrix4[][] = [[], [], []]
  const rand = seeded(31)
  const pose = new THREE.Object3D()
  for (let i = 0; i < count;) {
    const x = (rand() - 0.5) * 140
    const z = -24 - rand() * 26
    if (lakeDistance(x, z, 0.45) < 1.1) continue
    const species = [0, 1, 0, 2, 2, 0, 1][i % 7]!
    pose.position.set(x, groundHeight(x, z) - 0.02, z)
    pose.rotation.y = rand() * Math.PI * 2
    pose.scale.setScalar(0.38 + rand() * 0.38)
    pose.updateMatrix()
    stands[species]!.push(pose.matrix.clone())
    i++
  }
  function plant(geometry: THREE.BufferGeometry, material: THREE.Material, stand: THREE.Matrix4[]) {
    const batch = new THREE.InstancedMesh(geometry, material, stand.length)
    stand.forEach((matrix, i) => batch.setMatrixAt(i, matrix))
    group.add(batch)
    return batch
  }
  const { geometry: needles, colors, tones } = cedarNeedles(62, true)
  tones.forEach((tone, i) => {
    const shade = 0.68 + 0.38 * tone
    colors.setXYZ(i, shade, shade, shade)
  })
  const trunk = new THREE.CylinderGeometry(0.105, 0.17, 0.90, 5).translate(0, 0.45, 0)
  trunk.deleteAttribute('uv')
  const barkColors = new THREE.Float32BufferAttribute(new Float32Array(trunk.getAttribute('position').count * 3), 3)
  for (let i = 0; i < barkColors.count; i++) barkColors.setXYZ(i, 0.62, 0.48, 0.36)
  trunk.setAttribute('color', barkColors)
  const geometry = mergeGeometries([needles, trunk])!
  needles.dispose()
  trunk.dispose()
  const conifer = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  plant(geometry, conifer, stands[0]!)
  const broadleaves = (['birch', 'round'] as const).map((kind, i) => {
    const seed = 53 + 18 * i
    const tree = makeLeafyTree(kit, kind, seed, true)
    const stand = stands[i + 1]!
    plant(tree.wood.geometry, tree.wood.material, stand)
    const leaves = tree.leaves
    leaves.geometry.translate(leaves.position.x, leaves.position.y, leaves.position.z)
    const timings = stand.map((_, j) => treeTiming(kind, seed + 19 * j))
    const cover = new THREE.InstancedBufferAttribute(new Float32Array(stand.length), 1)
    leaves.geometry.setAttribute('treeCover', cover)
    leaves.material.onBeforeCompile = shader => {
      shader.vertexShader = 'attribute float treeCover, leafOrder;\n' + shader.vertexShader.replace('#include <begin_vertex>', `
        #include <begin_vertex>
        transformed *= step(leafOrder, treeCover);
      `)
    }
    const batch = plant(leaves.geometry, leaves.material, stand)
    return { tree, batch, timings, cover }
  })
  return {
    group,
    setSeason(palette: GardenPalette, snowCover: number, blend: SeasonBlend) {
      conifer.color.setHex(palette.pine[0]).lerp(new THREE.Color(0xdfe6e3), snowCover)
      broadleaves.forEach(({ tree, batch, timings, cover }) => {
        let fullest = 0
        timings.forEach((timing, i) => {
          const retained = 1 - seasonWeight(treeSeason(blend, timing), 'winter')
          cover.setX(i, retained)
          fullest = Math.max(fullest, retained)
        })
        cover.needsUpdate = true
        tree.setSeason(snowCover, blend, fullest)
        batch.visible = tree.leaves.visible
      })
    },
  }
}

export type LeafyKind = Exclude<DeciduousKind, 'oak'>
export interface LeafyTree { group: THREE.Group; wood: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>; leaves: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>; setSeason(snowCover: number, blend: SeasonBlend, batchCover?: number): void }

/** 同一树冠的叶形相同。按落叶顺序直接填充一个网格，省去逐片克隆和合并几何体。 */
function canopyGeometry(card: THREE.BufferGeometry, poses: THREE.Matrix4[]) {
  const pos = card.getAttribute('position'), normal = card.getAttribute('normal'), index = card.index!
  const count = pos.count * poses.length
  const positions = new THREE.BufferAttribute(new Float32Array(count * 3), 3)
  const normals = new THREE.BufferAttribute(new Float32Array(count * 3), 3)
  const indices = new THREE.BufferAttribute(count > 65535
    ? new Uint32Array(index.count * poses.length) : new Uint16Array(index.count * poses.length), 1)
  const v = new THREE.Vector3(), normalMatrix = new THREE.Matrix3()
  poses.forEach((matrix, leaf) => {
    const base = leaf * pos.count
    normalMatrix.getNormalMatrix(matrix)
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(matrix)
      positions.setXYZ(base + i, v.x, v.y, v.z)
      v.fromBufferAttribute(normal, i).applyNormalMatrix(normalMatrix)
      normals.setXYZ(base + i, v.x, v.y, v.z)
    }
    for (let i = 0; i < index.count; i++) indices.setX(leaf * index.count + i, base + index.getX(i))
  })
  return new THREE.BufferGeometry().setAttribute('position', positions).setAttribute('normal', normals).setIndex(indices)
}

/**
 * 更多树种：
 * birch  白桦：细高白干带黑斑，枝条上挑，叶片稀疏细碎；
 * round  圆叶树：几根粗枝撑开，枝头簇生椭圆叶团；
 * acacia 伞形树：主干分叉，树冠平展浓密。
 */
export function makeLeafyTree(kit: Kit, kind: LeafyKind, seed: number, distant = false): LeafyTree {
  const rand = seeded(seed)
  const group = new THREE.Group()
  const bark = { birch: 0xe9e5da, acacia: 0x5c4636, round: 0x6e5340, wutong: 0x99a883 }[kind]
  const isBirch = kind === 'birch'
  const woodParts: THREE.BufferGeometry[] = []
  const barkColor = new THREE.Color(bark)
  const twigColor = new THREE.Color(isBirch ? 0x887969 : bark)
  const tint = new THREE.Color()
  const limb = (from: THREE.Vector3, to: THREE.Vector3, r: number, tipRadius: number, bend = 0, lift = 0) => {
    const curve = branchCurve(from, to, bend, lift)
    const rings = distant ? 2 : r > 0.04 ? 4 : 3
    const geometry = branchGeometry(curve, r, tipRadius, r > 0.1 ? 10 : 5, rings)
    const vertices = geometry.getAttribute('position')
    const colors = new THREE.Float32BufferAttribute(new Float32Array(vertices.count * 3), 3)
    for (let i = 0; i < vertices.count; i++) {
      tint.copy(barkColor).lerp(twigColor, smoothstep(2.4, 4.8, vertices.getY(i)))
      colors.setXYZ(i, tint.r, tint.g, tint.b)
    }
    geometry.setAttribute('color', colors)
    woodParts.push(geometry)
    return curve
  }
  const height = { birch: 4.9, acacia: 2.4, round: 2.6, wutong: 3.25 }[kind]
  const lean = new THREE.Vector3((rand() - 0.5) * 0.5, height, (rand() - 0.5) * 0.3)
  const curve = (rand() - 0.5) * 0.75
  const stemPoint = (t: number) => new THREE.Vector3(
    lean.x * t + (isBirch ? curve * t * t : 0), height * t, lean.z * t,
  )
  const stemRadius = (t: number) => 0.16 * (1 - t) ** 1.25 + 0.004
  const boughs: THREE.QuadraticBezierCurve3[] = []
  if (isBirch) {
    const knots = [0, 0.40, 0.66, 0.84, 1]
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1]!, b = knots[i]!
      const stem = limb(stemPoint(a), stemPoint(b), stemRadius(a), stemRadius(b))
      if (i === knots.length - 1) boughs.push(stem)
    }
    for (let i = 0; !distant && i < 7; i++) {
      const t = (0.40 + i * 0.48 + rand() * 0.14) / height
      const r = stemRadius(t)
      const at = stemPoint(t)
      const band = kit.blob([r * 0.65, 0.017, r * 0.17], 0x736e62, [at.x, at.y, at.z + r * 0.90])
      band.castShadow = false
      group.add(band)
    }
  } else {
    const fork = stemPoint(0.64)
    limb(stemPoint(0), fork, 0.27, 0.14)
    limb(fork, lean, 0.14, 0.045)
  }

  const broad = kind === 'acacia'
  const radiusX = broad ? 2.45 : 1.95
  const radiusZ = broad ? 1.85 : 1.70
  const crownDepth = broad ? 1.38 : 1.75
  const crownTop = (x: number, z: number) => {
    const radiusSquared = ((x - lean.x) / radiusX) ** 2 + ((z - lean.z) / radiusZ) ** 2
    return height + 0.48 + crownDepth * Math.sqrt(Math.max(0, 1 - radiusSquared))
  }
  const branchCount = distant ? 5 : isBirch ? 6 : 8
  for (let i = 0; i < branchCount; i++) {
    const angle = i * 2.40 + rand() * 0.45
    const from = stemPoint(isBirch ? 0.39 + i / branchCount * 0.55 : 0.48 + rand() * 0.48)
    if (isBirch) {
      const reach = 0.8 + rand() * 0.5
      const tip = from.clone().add(new THREE.Vector3(Math.cos(angle) * reach, 0.9 + rand() * 0.6, Math.sin(angle) * reach * 0.8))
      boughs.push(limb(from, tip, stemRadius(from.y / height) * 0.57, 0.010, rand() * 0.30 - 0.15, 0.24))
    } else {
      const reach = i % 3 === 0 ? 0.23 + rand() * 0.16 : 0.68 + rand() * 0.27
      const joint = new THREE.Vector3(lean.x + Math.cos(angle) * radiusX * reach * 0.62, from.y + 0.52, lean.z + Math.sin(angle) * radiusZ * reach * 0.62)
      const scaffold = limb(from, joint, 0.12, 0.053, rand() * 0.44 - 0.22, -0.15)
      for (let fork = 0; fork < 3; fork++) {
        const at = scaffold.getPoint(fork === 2 ? 1 : 0.43 + fork * 0.28 + rand() * 0.11)
        const bearing = angle + (fork - 1) * (0.27 + rand() * 0.28)
        const radius = reach * (0.85 + rand() * 0.15)
        const x = lean.x + Math.cos(bearing) * radiusX * radius
        const z = lean.z + Math.sin(bearing) * radiusZ * radius
        const tip = new THREE.Vector3(x, crownTop(x, z) - 0.30 - rand() * 0.62, z)
        boughs.push(limb(at, tip, 0.065 - fork * 0.010, 0.013, (fork - 1) * 0.18, -0.13))
      }
    }
  }
  const poses: THREE.Matrix4[] = []
  const pose = new THREE.Object3D()
  const card = kind === 'wutong' ? wutongLeaf() : leafBlade()
  for (const bough of boughs) {
    const tip = bough.v2
    const radial = Math.atan2(tip.z - lean.z, tip.x - lean.x)
    const sprays = distant ? 3 : 4 + Math.floor(rand() * 3)
    for (let j = 0; j < sprays; j++) {
      const at = bough.getPoint(j === sprays - 1 ? 1 : 0.24 + (j + rand() * 0.40) / sprays * 0.75)
      const side = j % 2 ? 1 : -1
      const bearing = radial + side * (0.24 + rand() * 0.90)
      const reach = (isBirch ? 0.45 : 0.63) * (0.55 + rand() * 0.74)
      const rise = isBirch ? -0.08 - rand() * 0.23 : (broad ? 0.13 : 0.24) + rand() * 0.27
      const end = at.clone().add(new THREE.Vector3(Math.cos(bearing) * reach, rise, Math.sin(bearing) * reach))
      const twig = limb(at, end, isBirch ? 0.012 : 0.018, 0.0025, side * 0.26, isBirch ? 0.16 : -0.09)
      const leafCount = distant || kind === 'wutong' ? 5 : 10
      for (let k = 0; k < leafCount; k++) {
        twig.getPoint((k + 1) / (leafCount + 1), pose.position)
        const yaw = bearing + (k % 2 ? 1 : -1) * (0.6 + rand() * 0.6)
        const size = (kind === 'wutong' ? 0.52 : distant ? 0.48 : isBirch ? 0.22 : broad ? 0.30 : 0.36) * (0.8 + rand() * 0.44)
        pose.rotation.set((rand() - 0.5) * 1.7, -yaw, (rand() - 0.55) * 1.3, 'YXZ')
        pose.scale.set(size, size, size * (isBirch ? 0.94 : 1.20))
        pose.updateMatrix()
        poses.push(pose.matrix.clone())
      }
    }
  }
  shuffleLeaves(poses, rand)
  const totalLeaves = poses.length, indicesPerLeaf = card.index!.count
  const leafGeometry = canopyGeometry(card, poses)
  if (distant) {
    const verticesPerLeaf = card.getAttribute('position').count
    const order = new Float32Array(totalLeaves * verticesPerLeaf)
    for (let i = 0; i < totalLeaves; i++) order.fill((i + 0.5) / totalLeaves, i * verticesPerLeaf, (i + 1) * verticesPerLeaf)
    leafGeometry.setAttribute('leafOrder', new THREE.BufferAttribute(order, 1))
  }
  const coarseShare = isBirch ? 0.32 : kind === 'wutong' ? 0.58 : 1
  const woodMaterial = barkMaterial(kit, { vertexColors: true }, isBirch ? 1.10 : 1.85, coarseShare)
  const wood = new THREE.Mesh(mergeGeometries(woodParts)!, woodMaterial)
  woodParts.forEach(part => part.dispose())
  wood.castShadow = true
  group.add(wood)
  card.dispose()
  const pivot = lean.clone().multiplyScalar(0.8)
  leafGeometry.translate(-pivot.x, -pivot.y, -pivot.z)
  const leafMaterial = new THREE.MeshLambertMaterial({ color: 0x6aa25f, side: THREE.DoubleSide })
  const leaves = new THREE.Mesh(leafGeometry, leafMaterial)
  leaves.position.copy(pivot)
  leaves.castShadow = true
  group.add(leaves)
  const seasonal: Record<LeafyKind, Partial<Record<Season, number>>> = {
    birch: { spring: 0xb9d98f, autumn: 0xe8c65a },
    round: {},
    wutong: { spring: 0x9ab775, summer: 0x719757, autumn: 0xdeb858 },
    acacia: { spring: 0xa9cf7d, autumn: 0xd99a45 },
  }
  const toneIndex = kind === 'birch' ? 2 : kind === 'acacia' ? 0 : 1
  const toneFor = (season: Season) => seasonal[kind][season] ?? canopyTones(season)[toneIndex]!
  const colorRank = rand(), nextColor = new THREE.Color()
  const timing = treeTiming(kind, seed)
  return {
    group, wood, leaves,
    setSeason(snowCover, gardenSeason, batchCover) {
      const blend = treeSeason(gardenSeason, timing)
      const count = Math.round(totalLeaves * (batchCover ?? (1 - seasonWeight(blend, 'winter'))))
      leafGeometry.setDrawRange(0, count * indicesPerLeaf)
      leaves.visible = count > 0
      if (!leaves.visible) return
      leafMaterial.color.setHex(toneFor(blend.from)).lerp(nextColor.setHex(toneFor(blend.to)), leafColorProgress(blend.progress, colorRank))
      if (snowCover) leafMaterial.color.lerp(new THREE.Color(0xf4f6f8), 0.45 * snowCover)
    },
  }
}

/** 在远近不同的位置错落种下各种树（避开河、木屋、大树与栅栏前的空地） */
export function treeSpots(count: number, seed: number): { x: number; z: number; kind: LeafyKind; s: number }[] {
  const rand = seeded(seed)
  const kinds: LeafyKind[] = ['birch', 'round', 'acacia']
  const spots: { x: number; z: number; kind: LeafyKind; s: number }[] = []
  let guard = 0
  while (spots.length < count && guard++ < 800) {
    const z = -34 + rand() * 36
    const x = (rand() - 0.5) * (40 + -z * 1.4)
    if (lakeDistance(x, z, 2.2) < 1) continue
    if (Math.hypot(x - CABIN.x, z - CABIN.z) < 5.5 || Math.hypot(x - TREE.x, z - TREE.z) < 4 || Math.hypot(x - TREE2.x, z - TREE2.z) < 3.3) continue
    if (z > -6 && x > -1 && x < 9) continue
    if (spots.some(p => Math.hypot(p.x - x, p.z - z) < 4.5)) continue
    if (PINES.some(p => Math.hypot(p.x - x, p.z - z) < 3.5)) continue
    spots.push({ x, z, kind: kinds[spots.length % 3]!, s: 0.8 + rand() * 0.45 })
  }
  return spots
}
