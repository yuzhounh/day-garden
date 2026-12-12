import * as THREE from 'three'
import { LILY_PAD_ICE_LIMIT, SWIMMING_ICE_LIMIT, sameSeasonBlend, seasonWeight, type SceneEvent, type SceneState } from '../../../services/scene'
import { createKit, createLoop, createRenderer, disposeTree, isLowPower, pageBackground, seeded } from './common'
import { GARDEN_OFFSET_Y, MAIN_TREE_SCALE } from '../geometry'
import { makeBambooGrove } from './bamboo'
import { gardenPalette, gardenRig, lighting } from './environment'
import { mixColor } from '../season-colors'
import {
  PINES, RIGHT_CEDAR, RIGHT_ROUND, TREE, TREE2, type LeafyTree,
  groundHeight, loadBarkGrain, makeCabin, makeDistantTrees, makeFence, makeFlowers, makeGrass, makeGround, makeGroundLeaves, makeLake, makeLeafyTree, makePine, makeRange, makeRock, makeTree, riverPoint, treeSpots,
} from './garden-models'
import {
  Butterfly, Dragonfly, Duck, FallingLeaves, Fireflies, Fish, Flock, Frog, Hedgehog, PerchedBird, Rabbit, Ripples, Smoke, Squirrel, Swallow,
} from './creatures'

export interface GardenWorld {
  prepare(): Promise<void>
  setState(state: SceneState, dark: boolean): void
  resize(width: number, height: number): void
  setActive(active: boolean): void
  setReducedMotion(reduced: boolean): void
  fire(event: SceneEvent): void
  dispose(): void
}

/** 页底 3D 花园：远山、缓坡、湖泊、木屋、四季树木与小动物 */
export async function createGardenWorld(canvas: HTMLCanvasElement): Promise<GardenWorld | null> {
  const lowPower = isLowPower()
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(26, 4, 0.5, 420)
  let disposed = false
  let prepared = false
  const kit = createKit(loadBarkGrain(() => {
    if (prepared && !disposed && reduced && active) loop.renderOnce()
  }))
  scene.fog = new THREE.Fog(0xf2f4f7, 40, 190)

  // 按实际建模时间分批，保留树种、随机种子和添加顺序。
  let deadline = performance.now() + 12
  async function yieldIfBusy() {
    if (performance.now() < deadline) return
    if (window.scheduler?.yield) await window.scheduler.yield()
    else await new Promise<void>(resolve => setTimeout(resolve, 0))
    deadline = performance.now() + 12
  }

  const hemi = new THREE.HemisphereLight(0xdcecff, 0xb5c4a2, 1.4)
  const sun = new THREE.DirectionalLight(0xfff3e2, 2.4)
  sun.castShadow = !lowPower
  sun.shadow.mapSize.set(1536, 1536)
  Object.assign(sun.shadow.camera, { left: -32, right: 32, top: 22, bottom: -14, near: 1, far: 160 })
  sun.shadow.bias = -0.0006
  sun.shadow.normalBias = 0.03
  sun.target.position.set(0, 0, -5)
  const moonlight = new THREE.DirectionalLight(0x9fb2ff, 0)
  moonlight.position.set(0.5, 0.9, 0.55)
  scene.add(hemi, sun, sun.target, moonlight)

  /* —— 地形与远景 —— */
  const ground = makeGround(lowPower)
  scene.add(ground.mesh)
  await yieldIfBusy()
  const ranges = [makeRange(-152, 36, 3, 9), makeRange(-118, 25, 7, 8), makeRange(-84, 15, 13, 6)]
  ranges.forEach(range => scene.add(range.mesh))
  const hills = makeRange(-48, 6.5, 17, 5)
  scene.add(hills.mesh)
  const distantTrees = makeDistantTrees(kit, lowPower ? 36 : 70)
  scene.add(distantTrees.group)
  await yieldIfBusy()

  /* —— 湖、木屋、栅栏、树 —— */
  const lake = makeLake(kit)
  scene.add(lake.group)
  const cabin = makeCabin(kit)
  scene.add(cabin.group)
  scene.add(makeFence(kit))
  function plantTree(seed: number, species: 'persimmon' | 'cherry', spot: { x: number; z: number }, scale: number) {
    const base = ground.heightAt(spot.x, spot.z)
    const planted = makeTree(kit, seed, species === 'persimmon', (x, z) => (ground.heightAt(spot.x + x * scale, spot.z + z * scale) - base) / scale, species)
    planted.group.position.set(spot.x, base, spot.z)
    planted.group.scale.setScalar(scale)
    scene.add(planted.group)
    return planted
  }
  const tree = plantTree(41, 'persimmon', TREE, MAIN_TREE_SCALE)
  await yieldIfBusy()
  const tree2 = plantTree(59, 'cherry', TREE2, TREE2.scale)
  await yieldIfBusy()
  const pines = PINES.map((p, i) => {
    const pine = makePine(kit, p.s, 321 + i)
    // 保留未平移时的包围盒，给强风下的枝尖留出余量。
    const bounds = new THREE.Box3().setFromObject(pine.group).expandByScalar(0.15)
    scene.add(pine.group)
    return { pine, spot: p, bounds }
  })
  const rockRand = seeded(3)
  for (let i = 0; i < 7; i++) {
    // 河岸卵石
    const bank = riverPoint(0.45 + rockRand() * 0.5, (rockRand() < 0.5 ? -1 : 1) * (1.15 + rockRand() * 0.3))
    const rock = makeRock(kit, 0.25 + rockRand() * 0.35, i)
    rock.position.set(bank.x, groundHeight(bank.x, bank.z) + 0.05, bank.z)
    scene.add(rock)
  }
  // 白桦、圆叶树、伞形树：随机错落在远近不同的位置
  const spots = treeSpots(lowPower ? 8 : 14, 77)
  // 沿用竹林前那棵圆叶树的种子、树形和朝向。
  const foregroundRound = spots.find(spot => spot.kind === 'round' && spot.z > 0 && spot.x < 0)
  spots.push(
    { x: -14, z: -20, kind: 'wutong', s: 0.94 },
    { x: 1, z: -21, kind: 'wutong', s: 0.86 },
    { x: 25, z: -15, kind: 'wutong', s: 0.97 },
  )
  const leafy: { tree: LeafyTree; spot: typeof spots[number]; phase: number; cosYaw: number; sinYaw: number }[] = []
  for (const [i, spot] of spots.entries()) {
    await yieldIfBusy()
    if (!canvas.isConnected || document.hidden) return null
    const t = makeLeafyTree(kit, spot.kind, 100 + i * 17)
    t.group.rotation.y = i * 1.3
    t.group.scale.setScalar(spot.s)
    scene.add(t.group)
    leafy.push({ tree: t, spot, phase: spot.x * 0.7 + spot.z, cosYaw: Math.cos(t.group.rotation.y), sinYaw: Math.sin(t.group.rotation.y) })
  }
  await yieldIfBusy()
  const bamboo = makeBambooGrove()
  scene.add(bamboo.root)
  await yieldIfBusy()
  const grass = makeGrass(lowPower ? 1500 : 3400)
  scene.add(grass.mesh)
  const flowers = makeFlowers(lowPower ? 90 : 200, ground.heightAt)
  const groundLeaves = makeGroundLeaves(ground.heightAt, lowPower)
  scene.add(flowers.group, groundLeaves.mesh)
  await yieldIfBusy()

  /* —— 小动物 —— */
  const squirrel = new Squirrel(kit)
  const flock = new Flock(kit)
  const swallow = new Swallow(kit)
  const rabbit = new Rabbit(kit, ground.heightAt)
  const hedgehog = new Hedgehog(kit, ground.heightAt)
  const ripples = new Ripples(28)
  const fish = new Fish(kit, p => ripples.spawn(p, 0.45))
  const ducks = [new Duck(kit, 1, p => ripples.spawn(p, 0.3, 1.8)), new Duck(kit, 2, p => ripples.spawn(p, 0.3, 1.8))]
  const padPositions = lake.pads.children.slice(0, 5).map(pad => pad.position.clone().setY(0.06))
  const frog = new Frog(kit, padPositions)
  const butterflies = [
    new Butterfly(kit, new THREE.Vector3(-1.5, groundHeight(-1.5, 3), 3), [0xf2b6c9, 0xf6d77a], 1),
    new Butterfly(kit, new THREE.Vector3(6.5, groundHeight(6.5, 1.5), 1.5), [0x9ec5e8, 0xf3c160], 2),
  ]
  const dragonfly = new Dragonfly(kit)
  const fireflies = new Fireflies(lowPower ? 9 : 16)
  const leaves = new FallingLeaves(10, ground.heightAt)
  const smoke = new Smoke(cabin.chimneyTop)
  const perched = new PerchedBird(kit)
  perched.object.position.copy(tree.perch).sub(tree.crown.position)
  perched.object.scale.setScalar(1 / MAIN_TREE_SCALE)
  perched.object.rotation.y = Math.PI * 0.72
  tree.crown.add(perched.object)
  scene.add(squirrel.object, flock.object, swallow.object, rabbit.object, hedgehog.object, fish.object, ripples.object, frog.object, dragonfly.object, fireflies.object, leaves.object, smoke.object)
  ducks.forEach(duck => scene.add(duck.object))
  butterflies.forEach(b => scene.add(b.object))

  // 建模期间可能切到后台或卸载，确认仍需要画布后才占用 WebGL 上下文。
  await yieldIfBusy()
  if (!canvas.isConnected || document.hidden) return null
  const renderer = createRenderer(canvas, lowPower)
  renderer.shadowMap.enabled = !lowPower
  renderer.shadowMap.type = THREE.PCFShadowMap

  let current: SceneState | null = null
  let reduced = false
  let active = false
  const air = { x: 0, z: 0 }
  let rainIntensity = 0
  let openChannel = 1
  let leafColor = 0xdca24a
  const fallenLeafColors = { spring: 0xf4bfcc, summer: 0x86b873, autumn: 0xdca24a, winter: 0xa8957a }
  /** 松鼠一会儿上树、一会儿下树 */
  let squirrelMode: 'up' | 'down' = 'up'

  function applyState(state: SceneState, dark: boolean) {
    const blend = state.seasonBlend
    const snowy = state.sky === 'snow'
    const seasonChanged = !sameSeasonBlend(current?.seasonBlend, blend)
    const snow = Math.round(state.surface.snow * 40) / 40
    const paletteChanged = seasonChanged || !current || Math.round(current.surface.snow * 40) / 40 !== snow
    const iceChanged = current?.riverIce !== state.riverIce
    if (!current || reduced || !active) Object.assign(air, state.airflow)
    current = state
    const wet = state.sky === 'drizzle' || state.sky === 'rain' || state.sky === 'storm'
    const palette = gardenPalette(blend, snow)
    const winter = seasonWeight(blend, 'winter')
    const ice = state.riverIce
    openChannel = 1 - ice
    const lit = state.phase !== 'night'

    if (seasonChanged) ground.recolor(gardenPalette(blend, false))
    ground.setSurface(state.surface)
    cabin.setSurface(state.surface)
    if (paletteChanged) {
      const middleMountain = new THREE.Color(palette.mountainFar).lerp(new THREE.Color(palette.mountainNear), 0.46).getHex()
      const mountainColors = [palette.mountainFar, middleMountain, palette.mountainNear]
      ranges.forEach((range, i) => range.recolor(mountainColors[i]!, palette.snowLine + i * 0.06))
      hills.recolor(palette.hill, 2)
      distantTrees.setSeason(palette, snow, blend)
      grass.recolor(palette.grass)
      flowers.setSeason(palette.flowers, winter, snow)
      groundLeaves.setSeason(blend, snow)
      tree.setSeason(palette, snow, blend)
      tree2.setSeason(palette, snow, blend)
      leafy.forEach(({ tree: t }) => t.setSeason(snow, blend))
      pines.forEach(({ pine }) => pine.setColors(palette.pine, snow))
    }
    const light = lighting(state, dark)
    cabin.window.emissiveIntensity = 1.4 * light.windowGlow
    cabin.light.intensity = 6 * light.windowGlow
    smoke.enabled = state.cooking
    smoke.setTint(mixColor(dark ? 0xb3b3ad : 0x9e9b94, dark ? 0x9399a6 : 0x9297a1, light.nightWeight))
    smoke.update(0, air)

    lake.setConditions(ice, winter, palette, mixColor(light.sunColor, 0x8fa8dc, light.nightWeight), state.wind)
    sun.color.setHex(light.sunColor)
    sun.intensity = light.sunIntensity
    moonlight.intensity = light.moonIntensity
    sun.position.set(light.sunDir[0] * 80, light.sunDir[1] * 80, light.sunDir[2] * 80 - 5)
    hemi.color.setHex(light.hemiSky)
    hemi.groundColor.setHex(light.hemiGround)
    hemi.intensity = light.hemiIntensity

    const fog = scene.fog as THREE.Fog
    fog.color.copy(pageBackground())
    ;[fog.near, fog.far] = state.sky === 'fog' ? [14, 75] : wet || snowy ? [28, 130] : [42, 200]

    grass.uniforms.uAirflow.value.set(air.x, air.z)
    rainIntensity = (1 - ice) * ({ drizzle: 0.7, rain: 1.6, storm: 2.6 }[state.sky as 'drizzle'] ?? 0)
    leafColor = mixColor(fallenLeafColors[blend.from], fallenLeafColors[blend.to], blend.progress)

    butterflies.forEach(b => { b.object.visible = lit && state.sky === 'clear' && winter < 1 && ice === 0 })
    dragonfly.object.visible = lit && (state.sky === 'partly' || state.sky === 'overcast') && winter < 1 && ice === 0
    fireflies.object.visible = state.phase === 'night' && state.warm
    const swimming = ice < SWIMMING_ICE_LIMIT && state.sky !== 'storm'
    if (!swimming) fish.hide()
    ripples.object.visible = ice < 1
    ducks.forEach(duck => {
      if (swimming && (iceChanged || !duck.object.visible)) duck.update(worldTime, 0, openChannel)
      duck.object.visible = swimming
    })
    frog.object.visible = wet && winter < 1 && ice < LILY_PAD_ICE_LIMIT
    perched.set(wet || state.wind >= 2 ? 'none' : !lit ? 'owl' : winter === 1 || snowy ? 'robin' : 'sparrow')
    if (!lit) squirrel.object.visible = false
    if (prepared && active && reduced) loop.renderOnce()
  }

  let worldTime = 0
  function sway(node: THREE.Object3D, phase: number, flexibility: number, cosYaw = 1, sinYaw = 0) {
    const gust = (0.66 + 0.22 * Math.sin(worldTime * 0.91 + phase) + 0.12 * Math.sin(worldTime * 1.51 + phase)) * flexibility
    node.rotation.z = -(cosYaw * air.x - sinYaw * air.z) * gust + Math.sin(worldTime * 0.83 + phase) * 0.008 * flexibility
    node.rotation.x = (sinYaw * air.x + cosYaw * air.z) * gust + Math.sin(worldTime * 0.59 + phase) * 0.006 * flexibility
  }
  function frame(_time: number, rawDt: number) {
    // 调试：预览时可设 window.__gardenTimeScale = 0.1 慢放，逐帧检查动作
    const debug = globalThis as { __gardenTimeScale?: number; __gardenDebug?: { squirrel: number; butterflies: { x: number; y: number }[] } }
    const dt = rawDt * (debug.__gardenTimeScale ?? 1)
    worldTime += dt
    if (debug.__gardenTimeScale !== undefined) {
      const toScreen = (v: THREE.Vector3) => { const p = v.clone().project(camera); return { x: ((p.x + 1) / 2) * canvas.clientWidth, y: ((1 - p.y) / 2) * canvas.clientHeight } }
      debug.__gardenDebug = { squirrel: squirrel.elapsed, butterflies: butterflies.map(b => toScreen(b.object.position)) }
    }
    const time = worldTime
    if (current) {
      const response = 1 - Math.exp(-dt * 1.3)
      air.x += (current.airflow.x - air.x) * response
      air.z += (current.airflow.z - air.z) * response
      grass.uniforms.uAirflow.value.set(air.x, air.z)
      sway(tree.crown, 0, 0.083)
      sway(tree2.crown, 1.9, 0.095)
      leafy.forEach(({ tree: t, phase, cosYaw, sinYaw }) => sway(t.leaves, phase, 0.077, cosYaw, sinYaw))
      pines.forEach(({ pine, spot }) => sway(pine.group, spot.x, 0.025))
      bamboo.root.children.forEach((clump, i) => sway(clump, i * 0.72, 0.067))
    }
    if (dt > 0) {
      grass.uniforms.uTime.value = time
      lake.advance(dt)
      squirrel.update(dt)
      flock.update(dt)
      swallow.update(dt)
      rabbit.update(dt)
      hedgehog.update(dt)
      frog.update(dt)
      fish.update(dt)
      perched.update(time, dt)
      if (ducks[0]!.object.visible) ducks.forEach(duck => duck.update(time, dt, openChannel))
      butterflies.forEach(b => { if (b.object.visible) b.update(time) })
      if (dragonfly.object.visible) dragonfly.update(time, dt)
      if (fireflies.object.visible) fireflies.update(time)
      leaves.update(dt, air)
      smoke.update(dt, air)
      ripples.rain(rainIntensity, dt, openChannel)
      ripples.update(dt)
    }
    renderer.render(scene, camera)
  }
  const loop = createLoop(frame, lowPower ? 30 : 60)

  function syncActivity() {
    if (!prepared) return
    if (active && !reduced) loop.start()
    else {
      loop.stop()
      if (active) loop.renderOnce()
    }
  }

  return {
    async prepare() {
      // 相机、天气、灯光已设置。编译期间仍接收尺寸/主题变化，只在结束后绘制一次。
      await renderer.compileAsync(scene, camera)
      if (disposed) return
      prepared = true
      if (!document.hidden) loop.renderOnce()
      if (active && !reduced) loop.start()
    },
    setState: applyState,
    resize(width, height) {
      if (width < 2 || height < 2) return
      renderer.setSize(width, height, false)
      const rig = gardenRig(width / height)
      camera.fov = rig.fov
      camera.position.set(...rig.position)
      camera.lookAt(new THREE.Vector3(...rig.target))
      // 偏移构图而非画布，渐隐带始终留在画框顶部。这里的尺寸为 CSS 像素。
      camera.setViewOffset(width, height, 0, -GARDEN_OFFSET_Y, width, height)
      camera.updateMatrixWorld()
      const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      // 约 1920 × 340 以上才向外展开。每次都从原始落点计算，保留河谷和木屋前的空地。
      const spread = THREE.MathUtils.clamp(camera.aspect - 5.65, 0, 2.4)
      const horizontalSlope = Math.tan(camera.fov * Math.PI / 360) * camera.aspect
      const cedarX = RIGHT_CEDAR.x + RIGHT_CEDAR.spread * spread
      // 桌面变窄时两棵树一起后退，窄屏保留主树与河岸的取景。
      const pairZ = THREE.MathUtils.clamp(camera.position.z - (cedarX + 4.5 - camera.position.x) / horizontalSlope, -11, RIGHT_CEDAR.z)
      for (const { pine, spot, bounds } of pines) {
        const x = spot.x + spot.spread * spread
        const z = spot === RIGHT_CEDAR ? pairZ : spot.z
        pine.group.position.set(x, ground.heightAt(x, z) - 0.02, z)
        const box = bounds.clone().translate(pine.group.position).applyMatrix4(viewProjection)
        const inset = (1 - Math.max(-box.min.x, box.max.x)) * width / 2
        pine.group.visible = inset >= 8
      }
      for (const { tree: t, spot } of leafy) {
        const front = spot === foregroundRound
        const x = front ? RIGHT_ROUND.x + RIGHT_ROUND.spread * spread
          : Math.abs(spot.x) > 16 ? spot.x * (1 + 0.105 * spread) : spot.x
        const z = front ? pairZ : spot.z
        t.group.position.set(x, ground.heightAt(x, z) - 0.05, z)
      }
      bamboo.fit(camera, -3 * spread)
      if (prepared && active) loop.renderOnce()
    },
    setActive(next) {
      active = next
      syncActivity()
    },
    setReducedMotion(next) {
      reduced = next
      syncActivity()
    },
    fire(event) {
      if (reduced || !current) return
      const dir = Math.random() > 0.5 ? 1 : -1
      switch (event) {
        case 'squirrel': if (!squirrel.active && current.phase !== 'night') { squirrel.run(tree.group.position.clone(), camera.position, squirrelMode); squirrelMode = squirrelMode === 'up' ? 'down' : 'up' } break
        case 'rabbit': rabbit.run(dir); break
        case 'hedgehog': hedgehog.walk(dir); break
        case 'frog': if (frog.object.visible) frog.hop(); break
        case 'birds': flock.fly(dir); break
        case 'swallow': swallow.skim(); break
        case 'perch': perched.hopNow(); break
        case 'fish': if (ducks[0]!.object.visible) fish.jump(openChannel); break
        case 'leaf': {
          const from = tree.crown.localToWorld(new THREE.Vector3(0, 0.8, 0.4))
          leaves.drop(from, leafColor, Math.round(3 - 2 * seasonWeight(current.seasonBlend, 'winter')))
          break
        }
        default: break
      }
    },
    dispose() {
      disposed = true
      loop.stop()
      disposeTree(scene)
      kit.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}
