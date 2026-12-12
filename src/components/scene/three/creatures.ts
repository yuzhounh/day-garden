import * as THREE from 'three'
import { type Kit, clamp, easeInOut, lerp, radialTexture, seeded, smoothstep } from './common'
import { MAIN_TREE_SCALE } from '../geometry'
import type { Airflow } from '../../../services/gardenWeather'
import { TREE, groundHeight, riverFlow, riverPoint, trunkRadius, type Ground } from './garden-models'

/**
 * 花园里的小动物。每只都在三维空间里运动：朝向跟随速度方向，
 * 翅膀绕身体纵轴扇动，松鼠贴着树皮爬升而不是“悬空”。
 * 本地坐标约定：+x 为前进方向，+y 为背部（上），+z 为左侧。
 */

const UP = new THREE.Vector3(0, 1, 0)
const Z_AXIS = new THREE.Vector3(0, 0, 1)
const X_AXIS = new THREE.Vector3(1, 0, 0)

/** 让物体的 +x 指向 dir（只绕竖直轴转向），可再叠加俯仰 pitch（绕本地 z 轴） */
function orient(obj: THREE.Object3D, dir: THREE.Vector3, pitch = 0, roll = 0) {
  const yaw = Math.atan2(-dir.z, dir.x)
  const q = new THREE.Quaternion().setFromAxisAngle(UP, yaw)
  if (pitch) q.multiply(new THREE.Quaternion().setFromAxisAngle(Z_AXIS, pitch))
  if (roll) q.multiply(new THREE.Quaternion().setFromAxisAngle(X_AXIS, roll))
  obj.quaternion.copy(q)
}

/** 翅膀：形状位于本地 xz 平面、向 +z（左）展开；右翼镜像。扇动 = 绕本地 x 轴（身体纵轴）旋转 */
function makeWings(kit: Kit, outline: [number, number][], color: number, at: [number, number, number] = [0, 0, 0]) {
  const shape = new THREE.Shape()
  outline.forEach(([x, z], i) => (i ? shape.lineTo(x, z) : shape.moveTo(x, z)))
  shape.closePath()
  const geometry = new THREE.ShapeGeometry(shape)
  geometry.rotateX(Math.PI / 2)
  const material = kit.matte(color, { side: THREE.DoubleSide, flat: false })
  const left = new THREE.Group()
  const right = new THREE.Group()
  const lw = new THREE.Mesh(geometry, material)
  const rw = new THREE.Mesh(geometry, material)
  rw.scale.z = -1
  lw.castShadow = rw.castShadow = true
  left.add(lw)
  right.add(rw)
  left.position.set(...at)
  right.position.set(...at)
  return {
    left,
    right,
    /** angle > 0 翅膀上抬 */
    flap(angle: number) { left.rotation.x = -angle; right.rotation.x = angle },
  }
}

export interface Creature { object: THREE.Object3D; update(time: number, dt: number): void }

/* ———————————————————— 松鼠 ———————————————————— */

export class Squirrel {
  object = new THREE.Group()
  private body = new THREE.Group()
  private legs: THREE.Mesh[] = []
  private t = -1
  private start = new THREE.Vector3()
  private ctrl = new THREE.Vector3()
  private base = new THREE.Vector3()
  private treeBase = new THREE.Vector3()
  /** 树干上朝向相机的一侧（水平单位向量），松鼠贴着这一侧爬 */
  private side = new THREE.Vector3(0, 0, 1)

  constructor(kit: Kit) {
    const fur = 0xb8743f
    // 原点在脚下；身体沿 +x
    this.body.add(kit.blob([0.2, 0.12, 0.12], fur, [0, 0.14, 0]))
    this.body.add(kit.blob([0.11, 0.095, 0.09], fur, [0.21, 0.21, 0]))
    this.body.add(kit.blob([0.06, 0.05, 0.05], 0xe9d2b4, [0.06, 0.08, 0]))
    for (const s of [1, -1]) {
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.08, 4), kit.matte(fur))
      ear.position.set(0.2, 0.31, 0.045 * s)
      this.body.add(ear)
      this.body.add(kit.blob([0.016, 0.016, 0.016], 0x1f1a16, [0.29, 0.23, 0.05 * s], [5, 4]))
    }
    this.body.add(kit.blob([0.02, 0.02, 0.02], 0x2b241d, [0.32, 0.2, 0], [5, 4]))
    const tailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.16, 0.13, 0), new THREE.Vector3(-0.32, 0.2, 0), new THREE.Vector3(-0.37, 0.38, 0),
      new THREE.Vector3(-0.28, 0.53, 0), new THREE.Vector3(-0.16, 0.52, 0),
    ])
    const tail = new THREE.Mesh(new THREE.TubeGeometry(tailCurve, 18, 0.07, 7), kit.matte(0xc98a5a, { flat: false }))
    tail.castShadow = true
    this.body.add(tail)
    for (const [x, s, w] of [[0.12, 1, 0.04], [0.12, -1, 0.04], [-0.1, 1, 0.07], [-0.1, -1, 0.07]] as const) {
      const leg = kit.box([w, 0.1, 0.04], fur, [x, 0.05, 0.07 * s])
      leg.geometry.translate(0, -0.03, 0)
      this.legs.push(leg)
      this.body.add(leg)
    }
    this.body.scale.setScalar(1.25)
    this.object.add(this.body)
    this.object.visible = false
  }

  get active() { return this.t >= 0 }
  /** 本次动作已进行的秒数（未在动作中为 -1） */
  get elapsed() { return this.t }

  private mode: 'up' | 'down' = 'up'
  private end = new THREE.Vector3()

  /** 树干表面上高度 h 处、在当前一侧（side）的点 */
  private onTrunk(h: number, out: THREE.Vector3) {
    const radius = trunkRadius(h / MAIN_TREE_SCALE, Math.atan2(this.side.z, this.side.x))
    return out.copy(this.treeBase).addScaledVector(this.side, radius * MAIN_TREE_SCALE + 0.03).setY(this.treeBase.y + h)
  }

  private bezier(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, u: number, out: THREE.Vector3, tangent: THREE.Vector3) {
    const k = 1 - u
    out.set(0, 0, 0).addScaledVector(a, k * k).addScaledVector(b, 2 * k * u).addScaledVector(c, u * u)
    tangent.copy(b).sub(a).multiplyScalar(2 * k).addScaledVector(c.clone().sub(b), 2 * u)
    tangent.y = 0
  }

  /**
   * up：从草地跑来，在树下以脚为支点转身，贴着树皮爬进树冠；
   * down：从树冠里出来，头朝下沿树干爬下，落地后转身跑开。
   * 每次随机从树干正面、左侧或右侧（相对相机）爬。
   */
  run(tree: THREE.Vector3, camera: THREE.Vector3, mode: 'up' | 'down') {
    this.mode = mode
    this.treeBase.copy(tree)
    const toCamera = new THREE.Vector3(camera.x - tree.x, 0, camera.z - tree.z).normalize()
    const angle = [0, -1.15, 1.15][Math.floor(Math.random() * 3)]!
    this.side.copy(toCamera).applyAxisAngle(UP, angle)
    this.onTrunk(0, this.base)
    this.ctrl.copy(tree).addScaledVector(this.side, 2.4)
    // 横穿方向：与 side 垂直，朝画面外侧
    const across = new THREE.Vector3(-this.side.z, 0, this.side.x)
    if (across.x < 0) across.negate()
    if (angle > 0) across.negate()
    const far = this.ctrl.clone().addScaledVector(across, 9)
    far.y = groundHeight(far.x, far.z)
    if (mode === 'up') this.start.copy(far)
    else this.end.copy(far)
    this.t = 0
    this.object.visible = true
    this.object.scale.setScalar(mode === 'up' ? 1 : 0)
  }

  private gait(t: number, dir: THREE.Vector3, p: THREE.Vector3) {
    const g = Math.abs(Math.sin(t * 13))
    p.y += g * 0.08
    this.object.position.copy(p)
    orient(this.object, dir, (g - 0.5) * 0.25)
    this.legs.forEach((leg, i) => { leg.rotation.z = Math.sin(t * 13 + (i < 2 ? 0 : Math.PI)) * 0.7 })
  }

  private climbPose(h: number, t: number, headUp: boolean, p: THREE.Vector3) {
    this.object.position.copy(this.onTrunk(h, p))
    // 头朝上：面向树干、俯仰 +90°；头朝下：背向树干、俯仰 -90°。背部始终朝外，腹部贴着树皮
    if (headUp) orient(this.object, this.side.clone().negate(), Math.PI / 2)
    else orient(this.object, this.side, -Math.PI / 2)
    this.legs.forEach((leg, i) => { leg.rotation.z = Math.sin(t * 16 + (i < 2 ? 0 : Math.PI)) * 0.6 })
  }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const t = this.t
    const p = new THREE.Vector3()
    const dir = new THREE.Vector3()
    const top = (TREE.height + 0.4) * MAIN_TREE_SCALE
    if (this.mode === 'up') {
      const runEnd = 3.0
      const turnEnd = 3.45
      const climbEnd = 6.8
      if (t < runEnd) {
        this.bezier(this.start, this.ctrl, this.base, easeInOut(t / runEnd), p, dir)
        p.y = groundHeight(p.x, p.z)
        this.gait(t, dir, p)
      } else if (t < turnEnd) {
        // 以脚为支点抬起身体（俯仰 0 → 90°），同时脚沿树皮上移，尾巴始终在地面之上
        const u = easeInOut((t - runEnd) / (turnEnd - runEnd))
        this.object.position.copy(this.onTrunk(lerp(0.02, 0.38, u), p))
        orient(this.object, this.side.clone().negate(), (u * Math.PI) / 2)
        this.legs.forEach(leg => { leg.rotation.z = 0 })
      } else if (t < climbEnd + 0.6) {
        const u = clamp((t - turnEnd) / (climbEnd - turnEnd), 0, 1.15)
        const h = 0.38 + (u + Math.sin(u * Math.PI * 9) * 0.025) * (top - 0.38)
        this.climbPose(h, t, true, p)
        if (t > climbEnd) this.object.scale.setScalar(clamp(1 - (t - climbEnd) / 0.6, 0, 1))
      } else this.finish()
      return
    }
    // 下树
    const appear = 0.5
    const descendEnd = 3.9
    const turnEnd = 4.4
    const runEnd = 7.2
    if (t < descendEnd) {
      const u = clamp((t - appear * 0.4) / (descendEnd - appear * 0.4), 0, 1)
      const h = top - (u + Math.sin(u * Math.PI * 9) * 0.025) * (top - 0.5)
      this.climbPose(h, t, false, p)
      this.object.scale.setScalar(clamp(t / appear, 0, 1))
    } else if (t < turnEnd) {
      // 落地：俯仰 -90° → 0，脚从树皮回到地面，头不会扎进土里
      const u = easeInOut((t - descendEnd) / (turnEnd - descendEnd))
      this.object.position.copy(this.onTrunk(lerp(0.5, 0.02, u), p))
      orient(this.object, this.side, (-1 + u) * (Math.PI / 2))
      this.legs.forEach(leg => { leg.rotation.z = 0 })
    } else if (t < runEnd) {
      this.bezier(this.base, this.ctrl, this.end, easeInOut((t - turnEnd) / (runEnd - turnEnd)), p, dir)
      p.y = groundHeight(p.x, p.z)
      this.gait(t, dir, p)
    } else this.finish()
  }

  private finish() {
    this.t = -1
    this.object.visible = false
  }
}

/* ———————————————————— 蝴蝶 ———————————————————— */

export class Butterfly {
  object = new THREE.Group()
  private wings: ReturnType<typeof makeWings>
  private phase: number
  private center: THREE.Vector3
  private velocity = new THREE.Vector3()

  constructor(kit: Kit, center: THREE.Vector3, colors: [number, number], seed: number) {
    this.center = center
    this.phase = seed * 1.7
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, 0.16, 5), kit.matte(0x3b3028))
    body.rotation.z = Math.PI / 2
    this.object.add(body)
    // 前翅 + 后翅（向 +z 展开），再镜像出右翼
    this.wings = makeWings(kit, [[0.02, 0], [0.09, 0.07], [0.07, 0.16], [0.0, 0.15], [-0.02, 0.05]], colors[0])
    const hind = makeWings(kit, [[-0.01, 0.01], [0.0, 0.08], [-0.07, 0.12], [-0.1, 0.05]], colors[1])
    this.wings.left.add(hind.left.children[0]!)
    this.wings.right.add(hind.right.children[0]!)
    this.object.add(this.wings.left, this.wings.right)
    this.object.scale.setScalar(2)
    this.update(0)
  }

  update(time: number) {
    const t = time + this.phase
    this.object.position.set(
      this.center.x + Math.sin(t * 0.5) * 1.7 + Math.sin(t * 1.9) * 0.25,
      this.center.y + 0.75 + Math.sin(t * 1.3) * 0.35 + Math.sin(t * 4.1) * 0.08,
      this.center.z + Math.sin(t * 0.37 + 1) * 1.1,
    )
    // 取轨迹的瞬时速度，低帧率下保持相同的俯仰角，滑翔前逐渐收住振翅幅度。
    this.velocity.set(
      0.85 * Math.cos(t * 0.5) + 0.475 * Math.cos(t * 1.9),
      0.455 * Math.cos(t * 1.3) + 0.328 * Math.cos(t * 4.1),
      0.407 * Math.cos(t * 0.37 + 1),
    )
    orient(this.object, this.velocity, this.velocity.y * 0.42)
    const glide = smoothstep(0.79, 0.95, Math.sin(t * 0.8))
    this.wings.flap(lerp(0.45 + Math.sin(t * 58) * 0.85, 0.35, glide))
  }
}

/* ———————————————————— 飞鸟 ———————————————————— */

function makeFlyingBird(kit: Kit, color: number) {
  const group = new THREE.Group()
  group.add(kit.blob([0.17, 0.055, 0.055], color, [0, 0, 0]))
  group.add(kit.blob([0.06, 0.05, 0.05], color, [0.16, 0.025, 0]))
  const beak = new THREE.Mesh(new THREE.ConeGeometry(0.018, 0.06, 4), kit.matte(0xd9a24a))
  beak.rotation.z = -Math.PI / 2
  beak.position.set(0.24, 0.02, 0)
  group.add(beak)
  const tail = makeWings(kit, [[-0.14, 0], [-0.3, 0.05], [-0.28, -0.0]], color)
  tail.left.rotation.x = -0.1
  group.add(tail.left)
  const wings = makeWings(kit, [[0.06, 0], [0.02, 0.32], [-0.06, 0.34], [-0.07, 0]], color, [0, 0.02, 0.03])
  group.add(wings.left, wings.right)
  return { group, wings }
}

/** 鸟群：三只排成斜线，从一侧飞过远山上空 */
export class Flock {
  object = new THREE.Group()
  private birds: { group: THREE.Group; wings: ReturnType<typeof makeWings>; offset: THREE.Vector3; phase: number }[] = []
  private t = -1
  private dir = 1
  private readonly duration = 18

  constructor(kit: Kit) {
    const offsets = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(-1.2, 0.35, -0.8), new THREE.Vector3(-2.1, -0.15, 0.6)]
    offsets.forEach((offset, i) => {
      const bird = makeFlyingBird(kit, 0x4a5260)
      bird.group.scale.setScalar(1.6 - i * 0.15)
      this.object.add(bird.group)
      this.birds.push({ ...bird, offset, phase: i * 0.7 })
    })
    this.object.visible = false
  }

  fly(direction: 1 | -1) { this.dir = direction; this.t = 0; this.object.visible = true }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const u = this.t / this.duration
    if (u >= 1) { this.t = -1; this.object.visible = false; return }
    const x = lerp(-48, 48, u) * this.dir
    const v = new THREE.Vector3(this.dir, Math.cos(u * 9) * 0.05, 0)
    this.birds.forEach(bird => {
      const p = new THREE.Vector3(x - bird.offset.x * this.dir, 8.5 + bird.offset.y + Math.sin(u * 9 + bird.phase) * 0.4, -22 + bird.offset.z)
      bird.group.position.copy(p)
      orient(bird.group, v, v.y * 4)
      const glide = Math.sin(this.t * 0.9 + bird.phase) > 0.55
      bird.wings.flap(glide ? 0.12 : Math.sin(this.t * 13 + bird.phase) * 0.75)
    })
  }
}

/** 燕子：雨天贴着湖面掠过 */
export class Swallow {
  object = new THREE.Group()
  private bird: ReturnType<typeof makeFlyingBird>
  private t = -1
  private readonly duration = 5

  constructor(kit: Kit) {
    this.bird = makeFlyingBird(kit, 0x2f3540)
    this.bird.group.scale.setScalar(1.3)
    this.object.add(this.bird.group)
    this.object.visible = false
  }

  skim() { this.t = 0; this.object.visible = true }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const u = this.t / this.duration
    if (u >= 1) { this.t = -1; this.object.visible = false; return }
    // 沿着河道贴水面掠过：从近处飞向上游，中途俯冲到水面
    const dip = Math.exp(-(((u - 0.5) * 6) ** 2))
    const along = (v: number) => lerp(0.98, 0.42, v)
    const p = riverPoint(along(u), Math.sin(u * 5) * 0.6, 3.4 - dip * 2.9)
    const next = riverPoint(along(u + 0.01), Math.sin((u + 0.01) * 5) * 0.6, 3.4 - Math.exp(-(((u + 0.01 - 0.5) * 6) ** 2)) * 2.9)
    orient(this.bird.group, next.sub(p), 0)
    this.bird.group.position.copy(p)
    this.bird.wings.flap(dip > 0.5 ? 0.15 : Math.sin(this.t * 16) * 0.8)
  }
}

/* ———————————————————— 枝头小鸟 / 猫头鹰 ———————————————————— */

export class PerchedBird {
  object = new THREE.Group()
  private sparrow = new THREE.Group()
  private owl = new THREE.Group()
  private head = new THREE.Group()
  private wings: THREE.Mesh[] = []
  private owlLids: THREE.Mesh[] = []
  private breast: THREE.Mesh
  private hop = -1

  constructor(kit: Kit) {
    // 麻雀：面朝 +x
    this.sparrow.add(kit.blob([0.13, 0.1, 0.09], 0xa7865f, [0, 0.12, 0]))
    this.breast = new THREE.Mesh(new THREE.SphereGeometry(1, 8, 6), new THREE.MeshLambertMaterial({ color: 0xecdfcd, flatShading: true }))
    this.breast.scale.set(0.09, 0.075, 0.075)
    this.breast.position.set(0.05, 0.1, 0)
    this.sparrow.add(this.breast)
    this.head.position.set(0.11, 0.21, 0)
    this.head.add(kit.blob([0.07, 0.065, 0.065], 0x8f6f4f))
    const beak = new THREE.Mesh(new THREE.ConeGeometry(0.018, 0.05, 4), kit.matte(0xe2a64a))
    beak.rotation.z = -Math.PI / 2
    beak.position.set(0.075, -0.005, 0)
    this.head.add(beak)
    for (const s of [1, -1]) this.head.add(kit.blob([0.012, 0.012, 0.012], 0x221c17, [0.04, 0.02, 0.045 * s], [5, 4]))
    this.sparrow.add(this.head)
    const tail = kit.box([0.12, 0.02, 0.06], 0x7d6246, [-0.15, 0.13, 0])
    tail.rotation.z = 0.35
    this.sparrow.add(tail)
    for (const s of [1, -1]) {
      const wing = kit.blob([0.1, 0.055, 0.025], 0x7d6246, [-0.01, 0.13, 0.07 * s])
      this.wings.push(wing)
      this.sparrow.add(wing)
    }
    this.sparrow.add(kit.box([0.01, 0.06, 0.01], 0x8a6f55, [0.0, 0.03, 0.03]), kit.box([0.01, 0.06, 0.01], 0x8a6f55, [0.0, 0.03, -0.03]))
    this.sparrow.scale.setScalar(1.6)

    // 猫头鹰：正面朝向相机（+z）
    this.owl.add(kit.blob([0.17, 0.24, 0.16], 0x8c7660, [0, 0.24, 0]))
    this.owl.add(kit.blob([0.12, 0.16, 0.06], 0xd8c7ae, [0, 0.2, 0.11]))
    for (const s of [1, -1]) {
      this.owl.add(kit.blob([0.055, 0.055, 0.02], 0xf2e3b0, [0.07 * s, 0.34, 0.14], [8, 6]))
      this.owl.add(kit.blob([0.024, 0.024, 0.01], 0x231d18, [0.07 * s, 0.34, 0.16], [6, 4]))
      const lid = kit.blob([0.058, 0.058, 0.02], 0x7d6853, [0.07 * s, 0.34, 0.15], [8, 6])
      lid.scale.y = 0.001
      this.owlLids.push(lid)
      this.owl.add(lid)
      const tuft = new THREE.Mesh(new THREE.ConeGeometry(0.035, 0.1, 4), kit.matte(0x8c7660))
      tuft.position.set(0.1 * s, 0.48, 0)
      tuft.rotation.z = -0.3 * s
      this.owl.add(tuft)
    }
    const owlBeak = new THREE.Mesh(new THREE.ConeGeometry(0.02, 0.05, 4), kit.matte(0xd39a45))
    owlBeak.rotation.x = Math.PI
    owlBeak.position.set(0, 0.29, 0.16)
    this.owl.add(owlBeak)
    this.owl.scale.setScalar(1.25)

    this.object.add(this.sparrow, this.owl)
  }

  set(mode: 'sparrow' | 'robin' | 'owl' | 'none') {
    this.object.visible = mode !== 'none'
    this.sparrow.visible = mode === 'sparrow' || mode === 'robin'
    this.owl.visible = mode === 'owl'
    ;(this.breast.material as THREE.MeshLambertMaterial).color.setHex(mode === 'robin' ? 0xe07a4f : 0xecdfcd)
  }

  hopNow() { this.hop = 0 }

  update(time: number, dt: number) {
    // 麻雀：歪头、啄羽；跳一下时张翅转身
    this.head.rotation.z = -0.5 * smoothstep(0.78, 0.91, Math.sin(time * 0.9))
    this.head.rotation.y = Math.sin(time * 0.6) * 0.5
    if (this.hop >= 0) {
      this.hop += dt
      const u = this.hop / 1.4
      if (u >= 1) { this.hop = -1; this.sparrow.position.set(0, 0, 0); this.sparrow.rotation.y = 0; this.wings.forEach(w => { w.rotation.x = 0 }) }
      else {
        const step = 1 - Math.abs(2 * u - 1)
        const turn = smoothstep(0.12, 0.88, step)
        const lift = 4 * step * (1 - step)
        this.sparrow.position.set(-turn * 0.25, lift * 0.18, 0)
        this.sparrow.rotation.y = Math.PI * turn
        this.wings.forEach((w, i) => { w.rotation.x = (i ? -1 : 1) * lift * (0.62 - 0.28 * Math.cos(step * Math.PI * 6)) })
      }
    }
    // 猫头鹰：每隔几秒眨一次眼
    const blink = 0.001 + 0.999 * smoothstep(0, 0.085, 0.1 - Math.abs(time % 5.5 - 5.38))
    this.owlLids.forEach(lid => { lid.scale.y = blink })
    this.owl.rotation.y = Math.sin(time * 0.35) * 0.4
  }
}

/* ———————————————————— 地面上的小动物 ———————————————————— */

type HeightAt = Ground['heightAt']

// 河湾右侧到主树之间，路径始终在栅栏前方。出入草丛时只淡化动物自己的材质。
function trailFade(group: THREE.Group) {
  const copies = new Map<THREE.Material, THREE.Material>()
  group.traverse(node => {
    if (!(node instanceof THREE.Mesh)) return
    const source = node.material
    if (!copies.has(source)) {
      const local = source.clone()
      local.transparent = true
      copies.set(source, local)
    }
    node.material = copies.get(source)!
  })
  return (opacity: number) => {
    for (const material of copies.values()) material.opacity = opacity
  }
}

const HOP_STARTS = [0.28, 0.86, 1.46, 2.8, 3.39, 4.03, 4.62, 6.18, 6.8, 7.96, 8.56, 9.16]

export class Rabbit {
  object = new THREE.Group()
  private body = new THREE.Group()
  private ears: THREE.Mesh[] = []
  private hindFeet: THREE.Mesh[] = []
  private foreFeet: THREE.Mesh[] = []
  private fade: (opacity: number) => void
  private heightAt: HeightAt
  private t = -1
  private dir = 1
  private readonly duration = 10

  constructor(kit: Kit, heightAt: HeightAt) {
    this.heightAt = heightAt
    const fur = 0xc9b39a
    this.body.add(kit.blob([0.3, 0.2, 0.2], fur, [0, 0.22, 0]))
    this.body.add(kit.blob([0.13, 0.12, 0.11], fur, [0.27, 0.36, 0]))
    for (const s of [1, -1]) {
      const ear = kit.blob([0.04, 0.17, 0.06], fur, [0.24, 0.55, 0.05 * s])
      ear.rotation.z = 0.25
      this.ears.push(ear)
      this.body.add(ear)
      this.body.add(kit.blob([0.015, 0.015, 0.015], 0x2a221c, [0.36, 0.39, 0.07 * s], [5, 4]))
      this.hindFeet.push(kit.blob([0.15, 0.07, 0.08], fur, [-0.1, 0.07, 0.1 * s]))
      this.foreFeet.push(kit.blob([0.08, 0.055, 0.05], fur, [0.19, 0.055, 0.08 * s]))
    }
    this.body.add(kit.blob([0.07, 0.07, 0.07], 0xf6f0e8, [-0.3, 0.27, 0]))
    this.body.add(...this.hindFeet, ...this.foreFeet)
    this.object.add(this.body)
    this.fade = trailFade(this.object)
    this.object.visible = false
  }

  run(direction: 1 | -1) { this.dir = direction; this.t = 0; this.object.visible = true }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const t = this.t
    if (t >= this.duration) { this.t = -1; this.object.visible = false; return }
    // 每串短跳之间停下来听一听。蓄力和落地时脚掌留在原地，腾空段走抛物线。
    let i = 0
    while (i + 1 < HOP_STARTS.length && t >= HOP_STARTS[i + 1]!) i++
    const phase = clamp((t - HOP_STARTS[i]!) / 0.54, 0, 1)
    const flight = clamp((phase - 0.16) / 0.68, 0, 1)
    const lift = 4 * flight * (1 - flight)
    const progress = (i + flight) / HOP_STARTS.length
    const x = lerp(-2.1, 10.1, this.dir > 0 ? progress : 1 - progress)
    const z = -0.55 + 0.58 * Math.sin(x * 0.53)
    const y = this.heightAt(x, z) + lift * (0.26 + 0.07 * Math.sin(i * 2.4))
    this.object.position.set(x, y, z)
    orient(this.object, new THREE.Vector3(this.dir, 0, 0.3074 * Math.cos(x * 0.53) * this.dir), 0.23 * Math.sin(flight * Math.PI * 2))
    const bend = Math.sin(Math.PI * Math.min(1, Math.min(phase, 1 - phase) / 0.16))
    this.body.scale.y = 1 - 0.15 * bend
    this.ears.forEach((ear, j) => { ear.rotation.z = 0.25 + 0.44 * lift + 0.08 * Math.sin(t * 6 + j) })
    this.hindFeet.forEach(foot => { foot.position.x = -0.1 - 0.16 * lift * (1 - flight) })
    this.foreFeet.forEach(foot => { foot.position.x = 0.19 + 0.10 * lift * flight })
    this.fade(smoothstep(0, 0.34, Math.min(t, this.duration - t)))
  }
}

export class Hedgehog {
  object = new THREE.Group()
  private head = new THREE.Group()
  private feet: THREE.Mesh[] = []
  private t = -1
  private readonly duration = 22
  private dir = 1
  private heightAt: HeightAt
  private fade: (opacity: number) => void

  constructor(kit: Kit, heightAt: HeightAt) {
    this.heightAt = heightAt
    // 背和腹都是封闭的椭球，背刺单独长在背面，刺间始终有毛皮衬底。
    const back = kit.blob([0.316, 0.202, 0.225], 0x79503b, [-0.078, 0.222, 0], [16, 10])
    const belly = kit.blob([0.305, 0.125, 0.207], 0xdab38a, [0.006, 0.156, 0], [12, 8])
    this.object.add(belly, back, hedgehogQuills(kit, back))

    this.head.position.set(0.207, 0.192, 0)
    const fur = 0xf1cd9d
    this.head.add(kit.blob([0.157, 0.14, 0.15], fur, [0, 0, 0], [12, 8]))
    const snout = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.108, 0.184, 10), kit.matte(fur))
    snout.rotation.z = -Math.PI / 2 - 0.3
    snout.position.set(0.143, -0.034, 0)
    this.head.add(snout, kit.blob([0.036, 0.031, 0.033], 0x291d1a, [0.236, -0.059, 0]))
    for (const side of [-1, 1]) {
      this.head.add(kit.blob([0.054, 0.062, 0.029], 0x8d5a3d, [-0.031, 0.099, 0.116 * side]))
      this.head.add(kit.blob([0.035, 0.042, 0.017], 0xe5a07e, [-0.026, 0.101, 0.135 * side]))
      this.head.add(kit.blob([0.024, 0.028, 0.022], 0x22191a, [0.09, 0.023, 0.117 * side]))
      for (const x of [-0.217, 0.159]) {
        const foot = kit.blob([0.061, 0.047, 0.044], 0x67432f, [x, 0.047, 0.105 * side])
        this.feet.push(foot)
      }
    }
    this.object.add(this.head, ...this.feet)
    this.fade = trailFade(this.object)
    this.object.visible = false
  }

  walk(direction: 1 | -1) { this.dir = direction; this.t = 0; this.object.visible = true }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const u = this.t / this.duration
    if (u >= 1) { this.t = -1; this.object.visible = false; return }
    const x = lerp(-1.8, 7.8, this.dir > 0 ? u : 1 - u)
    const z = 0.05 + Math.sin(x * 0.65) * 0.48
    const phase = this.t * 8
    this.object.position.set(x, this.heightAt(x, z), z)
    orient(this.object, new THREE.Vector3(this.dir, 0, Math.cos(x * 0.65) * 0.312 * this.dir), 0, Math.sin(phase) * 0.04)
    this.feet.forEach((foot, i) => {
      const stride = i === 0 || i === 3 ? 1 : -1
      foot.position.x = (i % 2 ? 0.159 : -0.217) + 0.045 * Math.sin(phase) * stride
      foot.position.y = 0.047 + 0.034 * Math.max(0, Math.cos(phase) * stride)
    })
    this.head.rotation.z = -0.32 * smoothstep(0.42, 1, Math.sin(this.t * 1.7)) + 0.045 * Math.sin(phase * 2)
    this.fade(smoothstep(0, 0.06, Math.min(u, 1 - u)))
  }
}

/** 短刺从背部向后倾斜，固定种子让两侧的疏密和颜色自然错开，整片只绘制一次。 */
function hedgehogQuills(kit: Kit, back: THREE.Mesh) {
  const count = 106
  const quills = new THREE.InstancedMesh(new THREE.ConeGeometry(0.043, 0.112, 5), kit.matte(0xffffff), count)
  const pose = new THREE.Object3D(), axis = new THREE.Vector3(), tint = new THREE.Color()
  const rand = seeded(5)
  let placed = 0
  for (let i = 0; i < count; i++) {
    const y = (i + 0.5) / count, r = Math.sqrt(1 - y * y)
    const angle = i * 2.4 + rand() * 0.12
    const x = r * Math.cos(angle), z = r * Math.sin(angle)
    if (x > 0.62 && y < 0.71) continue
    axis.set(x - 0.78, y + 0.22, z * 0.8).normalize()
    pose.scale.set(1, 0.77 + 0.43 * rand(), 1)
    pose.position.set(x, y, z).multiply(back.scale).add(back.position).addScaledVector(axis, 0.025 * pose.scale.y)
    pose.quaternion.setFromUnitVectors(UP, axis)
    pose.updateMatrix()
    quills.setMatrixAt(placed, pose.matrix)
    quills.setColorAt(placed++, tint.setHex(rand() < 0.23 ? 0xcfa678 : rand() < 0.5 ? 0x996c4b : 0x6b4431))
  }
  quills.count = placed
  quills.castShadow = true
  return quills
}

/** 青蛙：雨天蹲在荷叶上，偶尔跳到另一片 */
export class Frog {
  object = new THREE.Group()
  private from = new THREE.Vector3()
  private to = new THREE.Vector3()
  private t = -1
  private pads: THREE.Vector3[]

  constructor(kit: Kit, pads: THREE.Vector3[]) {
    this.pads = pads
    this.object.add(kit.blob([0.13, 0.08, 0.12], 0x6fa35f, [0, 0.07, 0]))
    this.object.add(kit.blob([0.08, 0.05, 0.08], 0xd9e8b8, [0.03, 0.05, 0]))
    for (const s of [1, -1]) {
      this.object.add(kit.blob([0.035, 0.035, 0.035], 0x8fbd7c, [0.08, 0.15, 0.05 * s], [6, 4]))
      this.object.add(kit.blob([0.015, 0.015, 0.015], 0x1f241c, [0.105, 0.16, 0.05 * s], [5, 4]))
    }
    this.object.scale.setScalar(1.5)
    this.object.position.copy(pads[0]!)
    this.from.copy(pads[0]!)
    this.object.rotation.y = -Math.PI / 2
  }

  hop() {
    this.from.copy(this.object.position)
    this.to.copy(this.pads[Math.floor(Math.random() * this.pads.length)]!)
    this.t = 0
  }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const u = clamp(this.t / 0.8, 0, 1)
    const p = new THREE.Vector3().lerpVectors(this.from, this.to, easeInOut(u))
    p.y += Math.sin(u * Math.PI) * 0.6
    this.object.position.copy(p)
    const dir = this.to.clone().sub(this.from)
    if (dir.lengthSq() > 0.01) orient(this.object, dir, (0.5 - u) * 0.8)
    if (u >= 1) this.t = -1
  }
}

/** 野鸭：沿湖面椭圆慢慢游，身后拖出涟漪 */
export class Duck {
  object = new THREE.Group()
  private angle: number
  private onWake: (p: THREE.Vector3) => void

  constructor(kit: Kit, seed: number, onWake: (p: THREE.Vector3) => void) {
    this.onWake = onWake
    this.angle = seed * 2.1
    this.object.add(kit.blob([0.24, 0.12, 0.14], seed % 2 ? 0x8b7258 : 0xe9e4da, [0, 0.07, 0]))
    this.object.add(kit.blob([0.07, 0.11, 0.06], seed % 2 ? 0x3d6b4a : 0xe9e4da, [0.17, 0.2, 0]))
    this.object.add(kit.blob([0.08, 0.075, 0.075], seed % 2 ? 0x2f6b47 : 0xf2efe8, [0.2, 0.3, 0]))
    const beak = new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.09, 4), kit.matte(0xe59a3a))
    beak.rotation.z = -Math.PI / 2
    beak.position.set(0.3, 0.29, 0)
    this.object.add(beak)
    this.object.add(kit.blob([0.08, 0.04, 0.09], 0x6d5a45, [-0.2, 0.1, 0]))
    this.update(0, 0, 1)
  }

  private wake = 0
  update(time: number, dt: number, openChannel: number) {
    this.angle += dt * 0.09
    // 在下游河湾里顺水漂一段、再逆水游回来，左右换着位置
    const a = this.angle
    const t = 0.62 + 0.28 * (0.5 + 0.5 * Math.sin(a))
    const p = riverPoint(t, 0.4 * openChannel * Math.sin(a * 2.3 + 1), 0.05 + Math.sin(time * 1.6 + a) * 0.012)
    const heading = dt ? p.clone().sub(this.object.position) : riverFlow(t).multiplyScalar(Math.sign(Math.cos(a)))
    const yaw = Math.atan2(-heading.z, heading.x)
    const delta = yaw - this.object.rotation.y
    this.object.rotation.y += Math.atan2(Math.sin(delta), Math.cos(delta)) * (dt ? 1 - Math.exp(-dt * 4) : 1)
    this.object.position.copy(p)
    this.wake += dt
    if (this.wake > 1.6) { this.wake = 0; this.onWake(p) }
  }
}

/** 湖里跃出的小鱼 */
export class Fish {
  object = new THREE.Group()
  private t = -1
  private from = new THREE.Vector3()
  private to = new THREE.Vector3()
  private onSplash: (p: THREE.Vector3) => void

  constructor(kit: Kit, onSplash: (p: THREE.Vector3) => void) {
    this.onSplash = onSplash
    this.object.add(kit.blob([0.16, 0.06, 0.04], 0xd98f4e, [0, 0, 0]))
    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.1, 4), kit.matte(0xd98f4e))
    tail.rotation.z = Math.PI / 2
    tail.position.x = -0.17
    this.object.add(tail)
    this.object.visible = false
  }

  jump(openChannel = 1) {
    const t = 0.55 + Math.random() * 0.4
    this.from.copy(riverPoint(t, (Math.random() - 0.5) * 1.1 * openChannel, 0.02))
    this.to.copy(this.from).addScaledVector(riverFlow(t), 0.9)
    this.t = 0
    this.object.visible = true
    this.onSplash(this.from)
  }

  hide() { this.t = -1; this.object.visible = false }

  update(dt: number) {
    if (this.t < 0) return
    this.t += dt
    const u = this.t / 0.9
    if (u >= 1) { this.t = -1; this.object.visible = false; this.onSplash(this.to); return }
    const p = new THREE.Vector3().lerpVectors(this.from, this.to, u)
    p.y = Math.sin(u * Math.PI) * 0.75
    this.object.position.copy(p)
    orient(this.object, this.to.clone().sub(this.from), Math.cos(u * Math.PI) * 1.1)
  }
}

/** 涟漪：水面上逐渐扩大、变淡的圆环（雨点、野鸭、跃鱼共用） */
export class Ripples {
  object = new THREE.Group()
  private rings: { mesh: THREE.Mesh; t: number; life: number; size: number }[] = []

  constructor(count: number) {
    const geometry = new THREE.RingGeometry(0.8, 1, 24)
    geometry.rotateX(-Math.PI / 2)
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }))
      mesh.visible = false
      this.object.add(mesh)
      this.rings.push({ mesh, t: -1, life: 1.6, size: 0.4 })
    }
  }

  spawn(p: THREE.Vector3, size = 0.4, life = 1.6) {
    const ring = this.rings.find(r => r.t < 0) ?? this.rings[0]!
    ring.t = 0
    ring.life = life
    ring.size = size
    ring.mesh.position.set(p.x, 0.045, p.z)
    ring.mesh.visible = true
  }

  /** 雨天：随机在湖面落下雨点 */
  rain(intensity: number, dt: number, openChannel = 1) {
    if (intensity <= 0) return
    const expected = intensity * dt * 6
    const count = Math.floor(expected) + (Math.random() < expected % 1 ? 1 : 0)
    for (let k = 0; k < count; k++) {
      this.spawn(riverPoint(0.35 + Math.random() * 0.65, (Math.random() * 2 - 1) * 0.85 * openChannel, 0), 0.25 * openChannel, 1.1)
    }
  }

  update(dt: number) {
    for (const ring of this.rings) {
      if (ring.t < 0) continue
      ring.t += dt
      const u = ring.t / ring.life
      if (u >= 1) { ring.t = -1; ring.mesh.visible = false; continue }
      ring.mesh.scale.setScalar(ring.size * (0.2 + u * 1.6))
      ;(ring.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - u) * 0.55
    }
  }
}

/** 萤火虫：暖夜在湖边草丛里一明一灭 */
export class Fireflies {
  object = new THREE.Group()
  private flies: { sprite: THREE.Sprite; base: THREE.Vector3; phase: number }[] = []

  constructor(count: number) {
    const texture = radialTexture([[0, 'rgba(255,250,190,1)'], [0.25, 'rgba(245,240,150,0.7)'], [1, 'rgba(240,230,120,0)']], 64)
    const rand = seeded(67)
    for (let i = 0; i < count; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }))
      const bank = riverPoint(0.5 + rand() * 0.5, (rand() < 0.5 ? -1 : 1) * (1.3 + rand() * 1.8))
      const base = new THREE.Vector3(bank.x, groundHeight(bank.x, bank.z) + 0.4 + rand() * 1.2, bank.z)
      sprite.scale.setScalar(0.32)
      this.object.add(sprite)
      this.flies.push({ sprite, base, phase: rand() * 20 })
    }
    this.update(0)
  }

  update(time: number) {
    for (const f of this.flies) {
      const t = time + f.phase
      f.sprite.position.set(f.base.x + Math.sin(t * 0.4) * 0.6, f.base.y + Math.sin(t * 0.7) * 0.3, f.base.z + Math.cos(t * 0.33) * 0.5)
      ;(f.sprite.material as THREE.SpriteMaterial).opacity = Math.max(0, Math.sin(t * 1.3)) ** 2
    }
  }
}

/** 落叶 / 花瓣：从树冠里飘落，翻转着落地后淡出 */
export class FallingLeaves {
  object = new THREE.Group()
  private readonly heightAt: typeof groundHeight
  private leaves: { mesh: THREE.Mesh; state: 'idle' | 'wait' | 'fall' | 'landed'; t: number; from: THREE.Vector3; offset: THREE.Vector2; drift: number; spin: number }[] = []

  constructor(count: number, heightAt = groundHeight) {
    this.heightAt = heightAt
    const geometry = new THREE.ShapeGeometry(new THREE.Shape().moveTo(0, 0).quadraticCurveTo(0.07, 0.06, 0.16, 0).quadraticCurveTo(0.07, -0.06, 0, 0))
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ color: 0xdca24a, side: THREE.DoubleSide, transparent: true }))
      mesh.visible = false
      mesh.castShadow = true
      this.object.add(mesh)
      this.leaves.push({ mesh, state: 'idle', t: 0, from: new THREE.Vector3(), offset: new THREE.Vector2(), drift: 0, spin: 0 })
    }
  }

  drop(from: THREE.Vector3, color: number, count = 3) {
    let n = 0
    for (const leaf of this.leaves) {
      if (leaf.state !== 'idle' || n >= count) continue
      leaf.state = 'wait'
      leaf.t = -n * 0.7
      leaf.offset.set(0, 0)
      leaf.from.copy(from).add(new THREE.Vector3((Math.random() - 0.5) * 2.4, Math.random() * 0.6, (Math.random() - 0.5) * 1.4))
      leaf.drift = 0.6 + Math.random() * 1.2
      leaf.spin = 2 + Math.random() * 3
      ;(leaf.mesh.material as THREE.MeshLambertMaterial).color.setHex(color)
      n++
    }
  }

  update(dt: number, air: Airflow) {
    for (const leaf of this.leaves) {
      if (leaf.state === 'idle') continue
      const material = leaf.mesh.material as THREE.MeshLambertMaterial
      leaf.t += dt
      if (leaf.t < 0) continue
      if (leaf.state === 'landed') {
        // 落地后停在原处，片刻后融入季节性积叶。
        material.opacity = Math.max(0, 1 - Math.max(0, leaf.t - 3) / 3)
        if (material.opacity === 0) { leaf.state = 'idle'; leaf.mesh.visible = false }
        continue
      }
      leaf.state = 'fall'
      const fall = leaf.t * 0.55
      leaf.offset.x += air.x * leaf.drift * 0.90 * dt
      leaf.offset.y += air.z * leaf.drift * 0.90 * dt
      const x = leaf.from.x + Math.sin(leaf.t * 1.7) * 0.30 + leaf.offset.x
      const z = leaf.from.z + Math.cos(leaf.t * 1.3) * 0.18 + leaf.offset.y
      const ground = this.heightAt(x, z) + 0.012
      const y = Math.max(ground, leaf.from.y - fall)
      leaf.mesh.visible = true
      leaf.mesh.position.set(x, y, z)
      material.opacity = 1
      if (y > ground) leaf.mesh.rotation.set(leaf.t * leaf.spin, leaf.t * 1.3, Math.sin(leaf.t * 3) * 0.8)
      else {
        leaf.mesh.rotation.set(-Math.PI / 2, 0, leaf.mesh.rotation.z)
        leaf.state = 'landed'
        leaf.t = 0
      }
    }
  }
}

function smokePuffTexture() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 64
  const ctx = canvas.getContext('2d')!
  // 偏心的薄烟边缘围绕一个较密的中心；相邻烟团的旋转和扩散各自独立。
  const lobes = [
    [32, 32, 31, 0.27], [30, 36, 20, 0.95], [21, 27, 16, 0.65],
    [42, 24, 17, 0.65], [34, 17, 12, 0.40],
  ] as const
  for (const [x, y, radius, opacity] of lobes) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
    gradient.addColorStop(0, `rgba(233,233,233,${opacity})`)
    gradient.addColorStop(0.46, `rgba(233,233,233,${opacity * 0.62})`)
    gradient.addColorStop(1, 'rgba(233,233,233,0)')
    ctx.fillStyle = gradient
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  return texture
}

/** 烟囱炊烟：先直升，再随风卷起、扩散。 */
export class Smoke {
  object = new THREE.Group()
  private puffs: { sprite: THREE.Sprite; age: number; variation: number }[] = []
  enabled = false
  private readonly lifetime = 5.6
  private elapsed = 0

  /** 夜里炊烟偏暗，不在暗处发白 */
  setTint(color: number) { this.puffs.forEach(p => (p.sprite.material as THREE.SpriteMaterial).color.setHex(color)) }

  constructor(origin: THREE.Vector3) {
    this.object.position.copy(origin)
    this.object.visible = false
    const texture = smokePuffTexture()
    const count = 16
    const rand = seeded(29)
    for (let i = 0; i < count; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, opacity: 0 }))
      this.object.add(sprite)
      this.puffs.push({ sprite, age: i / count * this.lifetime, variation: rand() - 0.5 })
    }
  }

  update(dt: number, air: Airflow) {
    if (!this.enabled) { this.object.visible = false; return }
    this.object.visible = true
    this.elapsed += dt
    for (const puff of this.puffs) {
      puff.age = (puff.age + dt) % this.lifetime
      const u = puff.age / this.lifetime
      const birth = this.elapsed - puff.age
      // 先靠浮力竖直上升；烟团脱离烟口后，侧风才逐渐接管。
      const driftAge = Math.max(0, (u - 0.19) / 0.81)
      const gust = 1 + 0.18 * Math.sin(birth * 0.82)
      const downwind = driftAge * driftAge * (2 - driftAge) * 3.9 * gust
      const spread = smoothstep(0.20, 0.92, u)
      const roll = Math.sin(birth * 1.3 + u * 3.6) + 0.36 * Math.sin(birth * 0.67 - u * 5.2)
      const x = air.x * downwind + spread * (roll * 0.30 + puff.variation * 0.20)
      const y = 2.95 * u * (1.20 - 0.20 * u) - 0.10 * (1 - spread)
      const z = air.z * downwind + spread * (0.17 * Math.sin(birth * 0.86 + u * 3.2) + puff.variation * 0.12)
      puff.sprite.position.set(x, y, z)
      const billow = spread * (1.08 + 0.16 * roll + puff.variation * 0.32)
      puff.sprite.scale.set(0.41 + 0.38 * u + 1.40 * billow, 0.44 + 0.54 * u + 0.77 * billow, 1)
      puff.sprite.material.rotation = puff.variation * 1.7 + spread * 0.55 * roll
      const density = smoothstep(0, 0.055, u) * (1 - smoothstep(0.22, 1, u))
      puff.sprite.material.opacity = density * (0.57 + puff.variation * spread * 0.12)
    }
  }
}

/** 蜻蜓：多云时在湖面上方悬停、突然换位 */
export class Dragonfly {
  object = new THREE.Group()
  private wings: THREE.Group[] = []
  private target = new THREE.Vector3()
  private center = riverPoint(0.75, 0, 0.9)
  private hold = 0

  constructor(kit: Kit) {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.018, 0.34, 5), kit.matte(0x4f8aa8))
    body.rotation.z = Math.PI / 2
    this.object.add(body)
    this.object.add(kit.blob([0.035, 0.03, 0.035], 0x3f7797, [0.18, 0, 0], [6, 4]))
    const wingMaterial = new THREE.MeshBasicMaterial({ color: 0xdfeef6, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false })
    for (const [x, s] of [[0.05, 1], [0.05, -1], [-0.02, 1], [-0.02, -1]] as const) {
      const hinge = new THREE.Group()
      hinge.position.set(x, 0.01, 0)
      const wing = new THREE.Mesh(new THREE.PlaneGeometry(0.05, 0.22), wingMaterial)
      wing.rotation.x = -Math.PI / 2
      wing.position.z = 0.11 * s
      hinge.add(wing)
      hinge.userData.side = s
      this.wings.push(hinge)
      this.object.add(hinge)
    }
    this.object.position.copy(this.center)
    this.target.copy(this.center)
  }

  update(time: number, dt: number) {
    this.hold -= dt
    if (this.hold <= 0) {
      this.hold += 1.5 + Math.random() * 2.5
      this.target.copy(riverPoint(0.6 + Math.random() * 0.35, (Math.random() * 2 - 1) * 0.9, 0.6 + Math.random() * 0.8))
      orient(this.object, this.target.clone().sub(this.center))
    }
    // 悬停起伏叠加在飞行轨迹上，不逐帧累加到下次的位置。
    this.center.lerp(this.target, 1 - Math.exp(-dt * 3))
    this.object.position.copy(this.center)
    this.object.position.y += Math.sin(time * 7) * 0.028
    this.wings.forEach((hinge, i) => { hinge.rotation.x = Math.sin(time * 70 + i) * 0.5 * (hinge.userData.side as number) })
  }
}

