import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { type Kit, jitter, seeded, smoothstep, lerp } from './common'
import type { GardenPalette } from './environment'

/** 花园布局（世界坐标，单位约等于米；相机朝 -z 看，左西右东） */
/** 小河：从远山脚下蜿蜒流向近处，越近越宽（中心线控制点，从远到近） */
const RIVER_POINTS: [number, number][] = [[-17, -78], [-10, -56], [-16, -38], [-8, -24], [-12, -13], [-5, -4], [-8, 5], [-4, 16]]
const RIVER_CURVE = new THREE.CatmullRomCurve3(RIVER_POINTS.map(([x, z]) => new THREE.Vector3(x, 0, z)))
const RIVER_SAMPLES = RIVER_CURVE.getSpacedPoints(240)
/** 河面半宽：上游 0.575、下游 2.415 */
export const riverHalfWidth = (t: number) => lerp(0.575, 2.415, t * t * 0.6 + t * 0.4)
export const CABIN = { x: 4.8, z: -8.5, yaw: -0.5 }
export const TREE = { x: 11, z: -1.2, height: 3.2, rBase: 0.42, rTop: 0.28 }
export const TREE2 = { x: 17.5, z: -10, scale: 0.72 }
export const PINES = [
  { x: -17.8, z: -3, s: 1.1 }, // 竹林旁的前景雪松
  { x: -23.5, z: -7.5, s: 1.3 },
  { x: -15.5, z: -11, s: 0.85 },
  { x: 21.5, z: -4.5, s: 1.0 },
  { x: -28.5, z: -2, s: 0.95 },
  { x: 26, z: -12, s: 1.2 },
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

export interface Ground { mesh: THREE.Mesh; recolor(palette: GardenPalette, wet: boolean): void }

export function makeGround(lowPower: boolean): Ground {
  const geometry = new THREE.PlaneGeometry(220, 96, lowPower ? 90 : 140, lowPower ? 40 : 60)
  geometry.rotateX(-Math.PI / 2)
  geometry.translate(0, 0, -34)
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) pos.setY(i, groundHeight(pos.getX(i), pos.getZ(i)))
  geometry.computeVertexNormals()
  const colors = new Float32Array(pos.count * 3)
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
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
    recolor(palette, wet) {
      a.setHex(palette.ground)
      b.setHex(palette.groundAlt)
      const shore = new THREE.Color(palette.shore)
      for (let i = 0; i < pos.count; i++) {
        c.copy(a).lerp(b, tones[i]!).lerp(shore, banks[i]!)
        if (wet) c.multiplyScalar(0.86)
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
  setConditions(frozen: boolean, palette: GardenPalette, highlight: number, wind: number): void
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
  }
  water.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = 'varying vec2 vRiverUv;\n' + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nvRiverUv = uv;')
    shader.fragmentShader = `
      varying vec2 vRiverUv;
      uniform float uRiverTime, uRiverFlow;
      uniform vec3 uRiverLight;
    ` + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      float edge = min(vRiverUv.x, 1.0 - vRiverUv.x);
      float center = smoothstep(0.02, 0.37, edge);
      diffuseColor.rgb *= mix(vec3(0.90, 1.10, 0.95), vec3(0.63, 0.83, 0.94), center);
      diffuseColor.a *= smoothstep(0.0, 0.13, edge);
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
      totalEmissiveRadiance += uRiverLight * sheen * min(1.0, uRiverFlow);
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
  group.add(pads)
  return {
    group,
    pads,
    advance(dt) { uniforms.uRiverTime.value += dt * uniforms.uRiverFlow.value },
    setConditions(frozen, palette, highlight, wind) {
      water.color.setHex(frozen ? 0xdde9ef : palette.lake)
      water.shininess = frozen ? 140 : 90
      water.opacity = frozen ? 0.98 : 0.95
      uniforms.uRiverFlow.value = frozen ? 0 : 0.75 + wind * 0.24
      uniforms.uRiverLight.value.setHex(highlight)
      pads.visible = !frozen
    },
  }
}

export interface Cabin { group: THREE.Group; window: THREE.MeshLambertMaterial; light: THREE.PointLight; roofSnow: THREE.Mesh; chimneyTop: THREE.Vector3 }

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
  terracotta.onBeforeCompile = shader => {
    shader.vertexShader = 'varying vec3 vRoofPoint;\nvarying vec3 vRoofNormal;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\nvRoofPoint = position;\nvRoofNormal = normal;',
    )
    shader.fragmentShader = 'varying vec3 vRoofPoint;\nvarying vec3 vRoofNormal;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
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
  const roofSnow = new THREE.Mesh(roofGeometry.clone(), kit.matte(0xf6f8fa))
  roofSnow.scale.set(1.02, 0.98, 1.02)
  roofSnow.position.y = h + 0.12
  roofSnow.visible = false
  group.add(roofSnow)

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
  return { group, window: windowMaterial, light, roofSnow, chimneyTop }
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
  /** 侧枝末端：小鸟、猫头鹰的落脚点（本地坐标） */
  perch: THREE.Vector3
  setSeason(palette: GardenPalette, snowy: boolean): void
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

/** 圆柱 UV 随各枝段的轴线延伸；远处细裂纹小于像素时淡出。 */
function barkMaterial(parameters: THREE.MeshLambertMaterialParameters, strength: number) {
  const material = new THREE.MeshLambertMaterial(parameters)
  material.onBeforeCompile = shader => {
    shader.uniforms.uBarkRelief = { value: strength }
    shader.vertexShader = 'varying vec2 vBarkUv;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\nvBarkUv = uv;',
    )
    shader.fragmentShader = 'varying vec2 vBarkUv;\nuniform float uBarkRelief;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      float azimuth = vBarkUv.x * 6.2831853;
      float height = vBarkUv.y;
      float warp = 0.44 * sin(azimuth * 3.0 + height * 5.0)
                 + 0.17 * sin(azimuth * 7.0 - height * 12.0)
                 + 0.055 * sin(azimuth * 4.0 + height * 31.0);
      float course = vBarkUv.x * 11.0 + warp;
      float footprint = fwidth(course);
      float seam = abs(fract(course + 0.5) - 0.5);
      float opening = smoothstep(-0.60, 0.75, sin(azimuth * 4.0 + height * 13.0) + 0.5 * cos(azimuth - height * 19.0));
      float groove = 1.0 - smoothstep(0.015, 0.07 + 0.10 * opening + min(footprint, 0.18), seam);
      float ridge = 1.0 - smoothstep(0.025, 0.18 + min(footprint, 0.15), abs(fract(course + 0.32) - 0.5));
      float visible = 1.0 - smoothstep(0.20, 0.78, footprint);
      float fibre = sin(course * 18.84956 + sin(height * 16.0 + azimuth * 5.0));
      float relief = (0.30 * ridge - (0.24 + 0.37 * opening) * groove) * visible;
      relief += 0.057 * fibre * (1.0 - smoothstep(0.08, 0.24, footprint));
      diffuseColor.rgb *= 1.0 + uBarkRelief * relief;
    `)
  }
  return material
}

/** 分叉枝条长出交替排列的叶片。落叶以后，同一套枝条构成冬季剪影。 */
export function makeTree(kit: Kit, seed: number, withPerch: boolean): Tree {
  const rand = seeded(seed)
  const group = new THREE.Group()
  const bark = barkMaterial({ color: 0x806149 }, withPerch ? 0.97 : 0.63)
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(TREE.rTop, TREE.rBase, TREE.height, 16), bark)
  trunk.position.y = TREE.height / 2
  trunk.castShadow = true
  group.add(trunk)

  const crown = new THREE.Group()
  crown.position.y = TREE.height - 0.2
  group.add(crown)
  const bare = new THREE.Group(), snow = new THREE.Group(), leaves = new THREE.Group()
  crown.add(bare, snow, leaves)
  const woodParts: THREE.BufferGeometry[] = []
  const leafMatrices: THREE.Matrix4[] = []
  const tones: number[] = []
  const accents = new THREE.Group()
  const pose = new THREE.Object3D()
  const up = new THREE.Vector3(0, 1, 0)
  function wood(from: THREE.Vector3, to: THREE.Vector3, base: number, tip: number) {
    const axis = to.clone().sub(from)
    const piece = new THREE.CylinderGeometry(tip, base, axis.length(), base > 0.1 ? 9 : 5)
    piece.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, axis.normalize()))
    piece.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2)
    woodParts.push(piece)
  }
  for (let i = 0; i < 9; i++) {
    const level = i / 8
    const angle = i * 2.4 + rand() * 0.35
    const start = new THREE.Vector3(0, -0.56 + level * 1.20, 0)
    const reach = (1.4 - level * 0.80) * (0.85 + rand() * 0.25)
    const joint = new THREE.Vector3(reach * Math.cos(angle), 0.65 + level * 1.4, reach * Math.sin(angle))
    wood(start, joint, 0.19 - level * 0.09, 0.065)
    for (let j = 0; j < 4; j++) {
      const bearing = angle + (j - 1.5) * 0.68 + rand() * 0.28
      const fork = joint.clone().add(new THREE.Vector3(0.58 * Math.cos(bearing), 0.25 + rand() * 0.40, 0.58 * Math.sin(bearing)))
      wood(joint, fork, 0.064, 0.025)
      for (let k = 0; k < 5; k++) {
        const heading = bearing + (k - 2) * 0.56 + rand() * 0.30
        const length = 0.50 + rand() * 0.45
        const tip = fork.clone().add(new THREE.Vector3(length * Math.cos(heading), (rand() - 0.32) * 0.65, length * Math.sin(heading)))
        wood(fork, tip, 0.026, 0.007)
        for (let n = 0; n < 11; n++) {
          const t = 0.10 + n * 0.085
          const side = n % 2 ? 1 : -1
          pose.position.lerpVectors(fork, tip, t)
          pose.rotation.set((rand() - 0.5) * 1.5, -heading - side * (0.4 + rand() * 0.8), (rand() - 0.58) * 1.25, 'YXZ')
          const size = (0.34 + rand() * 0.18) * (1 - t * 0.20)
          pose.scale.set(size, size, size * (0.95 + rand() * 0.3))
          pose.updateMatrix()
          leafMatrices.push(pose.matrix.clone())
          tones.push(0.16 + level * 0.32 + (fork.y / 3) * 0.18 + rand() * 0.32)
        }
      }
      if (j === 1) {
        const accent = kit.blob([0.095, 0.085, 0.095], 0xe8792f, [fork.x, fork.y - 0.08, fork.z], [10, 8])
        accents.add(accent)
        const cap = kit.blob([0.14, 0.045, 0.095], 0xf6f8fa, [fork.x, fork.y + 0.03, fork.z])
        snow.add(cap)
      }
    }
  }
  const perch = new THREE.Vector3(-1.75, 2.45, 0.55)
  if (withPerch) wood(new THREE.Vector3(0, 2.10 - crown.position.y, 0.15), perch.clone().sub(crown.position), 0.09, 0.024)
  const branches = new THREE.Mesh(mergeGeometries(woodParts)!, bark)
  woodParts.forEach(piece => piece.dispose())
  branches.castShadow = true
  bare.add(branches)
  const leafMaterial = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, emissiveIntensity: 0.13 })
  const foliage = new THREE.InstancedMesh(leafBlade(), leafMaterial, leafMatrices.length)
  leafMatrices.forEach((matrix, index) => foliage.setMatrixAt(index, matrix))
  foliage.castShadow = true
  leaves.add(foliage, accents)
  return {
    group, crown, leaves, bare, snow, perch,
    setSeason(palette, snowy) {
      leaves.visible = palette.canopy !== null
      snow.visible = snowy
      if (!palette.canopy) return
      const shade = new THREE.Color(palette.canopy[1]!)
      const sunlit = new THREE.Color(palette.canopy[2]!)
      const tint = new THREE.Color()
      tones.forEach((tone, index) => foliage.setColorAt(index, tint.copy(shade).lerp(sunlit, tone)))
      foliage.instanceColor!.needsUpdate = true
      leafMaterial.emissive.setHex(palette.canopy[0]!)
      accents.visible = palette.accent !== null
      if (palette.accent !== null) accents.children.forEach(child => { (child as THREE.Mesh).material = kit.matte(palette.accent!) })
    },
  }
}

/** 树干在高度 h 处的半径（松鼠沿树皮爬时贴着这条曲线） */
export function trunkRadius(h: number): number {
  return lerp(TREE.rBase, TREE.rTop, Math.min(1, Math.max(0, h / TREE.height)))
}

export interface Pine { group: THREE.Group; setColors(pine: [number, number], snowy: boolean): void }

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

export function makePine(scale: number, seed: number): Pine {
  const group = new THREE.Group()
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.17, 0.90, 10), barkMaterial({ color: 0x745c45 }, 0.47))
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
    setColors([light, dark], snowy) {
      const top = new THREE.Color(snowy ? 0xf2f6f7 : light)
      const base = new THREE.Color(dark).multiplyScalar(0.68)
      const tint = new THREE.Color()
      tones.forEach((tone, i) => {
        tint.copy(base).lerp(top, snowy ? smoothstep(0.28, 0.68, tone) : tone)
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

export interface Grass { mesh: THREE.InstancedMesh; uniforms: { uTime: { value: number }; uWind: { value: number }; uLean: { value: number } }; recolor(colors: number[]): void }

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
  const uniforms = { uTime: { value: 0 }, uWind: { value: 0.12 }, uLean: { value: 0 } }
  const material = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide })
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = 'uniform float uTime;\nuniform float uWind;\nuniform float uLean;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vec3 grassRoot = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float sway = sin(uTime * 1.7 + grassRoot.x * 0.35 + grassRoot.z * 0.27) * 0.5 + 0.5 + sin(uTime * 3.1 + grassRoot.x * 1.3) * 0.18;
      float bend = position.y * position.y;
      transformed.x += (sway * uWind + uLean) * bend * 2.2;
      transformed.y -= abs(sway * uWind + uLean) * bend * 0.6;`,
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
    const x = (rand() - 0.5) * 70
    if (lakeDistance(x, z, 0.4) < 1.05) continue
    if (Math.hypot(x - CABIN.x, z - CABIN.z) < 3.1) continue
    const s = 0.7 + rand() * 0.7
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

export interface Flowers { group: THREE.Group; recolor(colors: number[]): void }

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

export function makeFlowers(count: number): Flowers {
  const group = new THREE.Group()
  const stems = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.010, 0.017, 0.41, 5).translate(0, 0.204, 0),
    new THREE.MeshLambertMaterial({ color: 0x69864e }), count)
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  const heads = [
    new THREE.InstancedMesh(petalCrown(false), material, Math.ceil(count / 2)),
    new THREE.InstancedMesh(petalCrown(true), material, Math.floor(count / 2)),
  ]
  group.add(stems, ...heads)
  const rand = seeded(19)
  const pose = new THREE.Object3D()
  const tones: number[] = []
  while (tones.length < count) {
    const z = -12 + rand() * 24
    const x = (rand() - 0.5) * 60
    if (lakeDistance(x, z, 0.6) < 1.05 || Math.hypot(x - CABIN.x, z - CABIN.z) < 3.2) continue
    pose.position.set(x, groundHeight(x, z) - 0.015, z)
    pose.rotation.set((rand() - 0.5) * 0.36, rand() * Math.PI * 2, (rand() - 0.5) * 0.40)
    pose.scale.setScalar(0.80 + rand() * 0.55)
    pose.updateMatrix()
    const index = tones.length
    stems.setMatrixAt(index, pose.matrix)
    heads[index % 2]!.setMatrixAt(index >> 1, pose.matrix)
    tones.push(rand())
  }
  const tint = new THREE.Color()
  return {
    group,
    recolor(colors) {
      group.visible = colors.length > 0
      if (!colors.length) return
      tones.forEach((tone, i) => heads[i % 2]!.setColorAt(i >> 1, tint.setHex(colors[Math.floor(tone * colors.length)]!)))
      for (const head of heads) if (head.instanceColor) head.instanceColor.needsUpdate = true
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
    const tree = makeLeafyTree(kit, kind, 53 + 18 * i, true)
    const stand = stands[i + 1]!
    plant(tree.wood.geometry, tree.wood.material, stand)
    const leaves = tree.leaves
    leaves.geometry.translate(leaves.position.x, leaves.position.y, leaves.position.z)
    const batch = plant(leaves.geometry, leaves.material, stand)
    return { tree, batch }
  })
  return {
    group,
    setSeason(palette: GardenPalette, snowy: boolean, season: string) {
      conifer.color.setHex(snowy ? 0xdfe6e3 : palette.pine[0])
      broadleaves.forEach(({ tree, batch }) => {
        tree.setSeason(palette, snowy, season)
        batch.visible = tree.leaves.visible
      })
    },
  }
}

export type LeafyKind = 'birch' | 'round' | 'acacia' | 'wutong'
export interface LeafyTree { group: THREE.Group; wood: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>; leaves: THREE.Mesh<THREE.BufferGeometry, THREE.MeshLambertMaterial>; setSeason(palette: GardenPalette, snowy: boolean, season: string): void }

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
  const up = new THREE.Vector3(0, 1, 0)
  const limb = (from: THREE.Vector3, to: THREE.Vector3, r: number, tipRadius = r * 0.65) => {
    const dir = to.clone().sub(from)
    const geometry = new THREE.CylinderGeometry(tipRadius, r, dir.length(), r > 0.1 ? 10 : 6)
    geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, dir.normalize()))
    geometry.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2)
    const vertices = geometry.getAttribute('position')
    const colors = new THREE.Float32BufferAttribute(new Float32Array(vertices.count * 3), 3)
    for (let i = 0; i < vertices.count; i++) {
      tint.copy(barkColor).lerp(twigColor, smoothstep(2.4, 4.8, vertices.getY(i)))
      colors.setXYZ(i, tint.r, tint.g, tint.b)
    }
    geometry.setAttribute('color', colors)
    woodParts.push(geometry)
  }
  const height = { birch: 4.9, acacia: 2.4, round: 2.6, wutong: 3.25 }[kind]
  const lean = new THREE.Vector3((rand() - 0.5) * 0.5, height, (rand() - 0.5) * 0.3)
  const curve = (rand() - 0.5) * 0.75
  const stemPoint = (t: number) => new THREE.Vector3(
    lean.x * t + (isBirch ? curve * t * t : 0), height * t, lean.z * t,
  )
  const stemRadius = (t: number) => 0.16 * (1 - t) ** 1.25 + 0.004
  const tips: THREE.Vector3[] = []
  if (isBirch) {
    const knots = [0, 0.40, 0.66, 0.84, 1]
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1]!, b = knots[i]!
      limb(stemPoint(a), stemPoint(b), stemRadius(a), stemRadius(b))
    }
    tips.push(stemPoint(1))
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
      limb(from, tip, stemRadius(from.y / height) * 0.57, 0.012)
      tips.push(tip)
    } else {
      const reach = i % 3 === 0 ? 0.23 + rand() * 0.16 : 0.68 + rand() * 0.27
      const joint = new THREE.Vector3(lean.x + Math.cos(angle) * radiusX * reach * 0.62, from.y + 0.52, lean.z + Math.sin(angle) * radiusZ * reach * 0.62)
      limb(from, joint, 0.12, 0.064)
      for (let fork = 0; fork < 3; fork++) {
        const bearing = angle + (fork - 1) * 0.34
        const radius = reach * (0.85 + rand() * 0.15)
        const x = lean.x + Math.cos(bearing) * radiusX * radius
        const z = lean.z + Math.sin(bearing) * radiusZ * radius
        const tip = new THREE.Vector3(x, crownTop(x, z) - 0.30 - rand() * 0.62, z)
        limb(joint, tip, 0.055, 0.016)
        tips.push(tip)
      }
    }
  }
  const parts: THREE.BufferGeometry[] = []
  const pose = new THREE.Object3D()
  const card = kind === 'wutong' ? wutongLeaf() : leafBlade()
  for (const tip of tips) {
    const radial = Math.atan2(tip.z - lean.z, tip.x - lean.x)
    const sprays = distant ? 3 : isBirch ? 6 : 7
    for (let j = 0; j < sprays; j++) {
      const bearing = radial + j * 2.4 + rand() * 0.45
      const reach = (isBirch ? 0.46 : 0.64) * (0.72 + rand() * 0.56)
      const end = tip.clone().add(new THREE.Vector3(Math.cos(bearing) * reach, (rand() - 0.5) * 0.65, Math.sin(bearing) * reach))
      if (!isBirch) end.y = Math.min(tip.y + 0.48, crownTop(end.x, end.z)) - rand() * 0.48
      limb(tip, end, isBirch ? 0.016 : 0.021, 0.005)
      const leafCount = distant || kind === 'wutong' ? 5 : 10
      for (let k = 0; k < leafCount; k++) {
        pose.position.lerpVectors(tip, end, (k + 1) / (leafCount + 1))
        const yaw = bearing + (k % 2 ? 1 : -1) * (0.6 + rand() * 0.6)
        const size = (kind === 'wutong' ? 0.52 : distant ? 0.48 : isBirch ? 0.22 : broad ? 0.30 : 0.36) * (0.8 + rand() * 0.44)
        pose.rotation.set((rand() - 0.5) * 1.7, -yaw, (rand() - 0.55) * 1.3, 'YXZ')
        pose.scale.set(size, size, size * (isBirch ? 0.94 : 1.20))
        pose.updateMatrix()
        parts.push(card.clone().applyMatrix4(pose.matrix))
      }
    }
  }
  const leafGeometry = mergeGeometries(parts)!
  parts.forEach(g => g.dispose())
  const smoothBark = isBirch || kind === 'wutong'
  const woodMaterial = distant ? new THREE.MeshLambertMaterial({ vertexColors: true }) : barkMaterial({ vertexColors: true }, smoothBark ? 0.18 : 0.55)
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
  const seasonal: Record<LeafyKind, Record<string, number>> = {
    birch: { spring: 0xb9d98f, autumn: 0xe8c65a },
    round: {},
    wutong: { spring: 0x9ab775, summer: 0x719757, autumn: 0xdeb858 },
    acacia: { spring: 0xa9cf7d, autumn: 0xd99a45 },
  }
  return {
    group, wood, leaves,
    setSeason(palette, snowy, season) {
      leaves.visible = palette.canopy !== null
      if (!palette.canopy) return
      const tone = kind === 'birch' ? palette.canopy[2]! : kind === 'acacia' ? palette.canopy[0]! : palette.canopy[1]!
      leafMaterial.color.setHex(seasonal[kind][season] ?? tone)
      if (snowy) leafMaterial.color.lerp(new THREE.Color(0xf4f6f8), 0.45)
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
    if (Math.hypot(x - CABIN.x, z - CABIN.z) < 5.5 || Math.hypot(x - TREE.x, z - TREE.z) < 4) continue
    if (z > -6 && x > -1 && x < 9) continue
    if (spots.some(p => Math.hypot(p.x - x, p.z - z) < 4.5)) continue
    if (PINES.some(p => Math.hypot(p.x - x, p.z - z) < 3.5)) continue
    spots.push({ x, z, kind: kinds[spots.length % 3]!, s: 0.8 + rand() * 0.45 })
  }
  return spots
}
