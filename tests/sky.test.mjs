import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { resolve } from 'node:path'
import * as THREE from 'three'

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '..')
const state = { sky: 'partly', phase: 'night', season: 'autumn', wind: 1, airflow: {x: 0.4, z: 0}, horizonMinutes: -90, sunTrack: 1, moon: 0.15, altitude: 0.8, dayProgress: null, warm: false, live: true }

// Use real geometry, projection and scene code; replace only the GPU and animation scheduler.
async function sky(initial = state) {
  const textures = []
  class TextureLoader {
    load(url) { textures.push(url); return new THREE.Texture() }
  }
  const compile = async (entry, external = []) => {
    const result = await build({ entryPoints: [resolve(root, entry)], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['three', ...external], loader: { '.jpg': 'dataurl', '.webp': 'dataurl' }, logLevel: 'silent' })
    const module = { exports: {} }
    vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require: name => name.endsWith('/common') ? common : name === 'three' ? { ...THREE, TextureLoader } : require(name), console })
    return module.exports
  }
  const realCommon = await compile('src/components/scene/three/common.ts')
  let frame, scene, camera, moon
  const common = {
    ...realCommon,
    isLowPower: () => false,
    radialTexture: () => new THREE.Texture(),
    streakTexture: () => new THREE.Texture(),
    createRenderer: () => ({ setSize() {}, clear() {}, dispose() {}, forceContextLoss() {}, render(s, c) { scene = s; camera = c; moon = s.getObjectByName('moon') || moon } }),
    createLoop: callback => { frame = callback; return { start() {}, stop() {}, renderOnce: () => callback(0, 0) } },
  }
  const { createSkyWorld } = await compile('src/components/scene/three/sky.ts', ['./common'])
  const world = createSkyWorld({})
  world.setLayout(1440, 400, { x: 900, y: 90, r: 32 })
  world.setState(initial, false)
  const clouds = scene.children.filter(child => child.name === 'cloud' && child.visible)
  assert.equal(clouds.length, 5)
  return { world, clouds, camera, frame, moon, scene, textures }
}

test('The lunar texture is deferred through daylight and a rainy night, then requested once', async () => {
  const { world, textures, moon } = await sky({ ...state, phase: 'day', dayProgress: 0.6, sunTrack: 0.6, horizonMinutes: 90 })
  const requests = () => textures.filter(url => url.startsWith('data:image/jpeg')).length
  assert.equal(requests(), 0)
  world.setState({ ...state, sky: 'rain' }, true)
  assert.equal(requests(), 0)
  world.setState(state, true)
  world.setState({ ...state, moon: 0.4 }, false)
  assert.equal(requests(), 1)
  assert.ok(moon.visible && moon.material.uniforms.uOpacity.value > 0, 'phase stays visible while the texture is pending')
  world.dispose()
})

test('Fog keeps drifting across clock and theme updates, rain fades into snow, reduced motion settles immediately', async () => {
  const { world, scene, frame } = await sky()
  world.setState({ ...state, sky: 'fog' }, false)
  world.setActive(true)
  const fog = scene.children.find(o => o.isSprite && o.material.opacity > 0)
  const start = fog.position.x
  for (let i = 1; i <= 30; i++) frame(i / 10, 0.1)
  const drifted = fog.position.x
  assert.notEqual(drifted, start)
  world.setState({ ...state, sky: 'fog', horizonMinutes: -91 }, true)
  assert.equal(fog.position.x, drifted)
  const rain = scene.children.find(o => o.isLineSegments)
  const snow = scene.children.find(o => o.isPoints)
  world.setState({ ...state, sky: 'rain' }, true)
  for (let i = 1; i <= 13; i++) frame(3 + i / 10, 0.1)
  const fullRain = rain.geometry.drawRange.count
  world.setState({ ...state, sky: 'snow' }, true)
  for (let i = 1; i <= 6; i++) frame(4.3 + i / 10, 0.1)
  assert.ok(rain.visible && rain.geometry.drawRange.count < fullRain && snow.visible)
  const partialSnow = snow.geometry.drawRange.count
  world.setReducedMotion(true)
  assert.ok(!rain.visible && snow.geometry.drawRange.count > partialSnow)
  world.dispose()
})

test('Moving the moon and updating time or theme preserve every cloud position', async () => {
  const { world, clouds, frame } = await sky()
  frame(50, 0.1)
  const before = clouds.map(cloud => cloud.position.toArray())
  world.setLayout(1440, 400, { x: 900, y: 91, r: 32 })
  world.setState({ ...state, altitude: 0.79, moon: 0.16 }, true)
  assert.deepEqual(clouds.map(cloud => cloud.position.toArray()), before)
  frame(50.1, 0.1)
  clouds.forEach((cloud, i) => assert.ok(cloud.position.x > before[i][0], 'clouds keep moving right'))
  world.dispose()
})

test('A real viewport resize preserves drift progress instead of restoring the seed positions', async () => {
  const { world, clouds, frame } = await sky()
  frame(50, 0.1)
  const before = clouds.map(cloud => cloud.position.x)
  world.setLayout(1200, 400, { x: 800, y: 90, r: 32 })
  clouds.forEach((cloud, i) => assert.ok(Math.abs(cloud.position.x - before[i] * 1200 / 1440) < 1e-9))
  world.dispose()
})

test('Clouds wrap only while fully outside the viewport and keep the overshoot distance', async () => {
  const { world, clouds, camera, frame } = await sky()
  for (const width of [1440, 390]) {
    world.setLayout(width, 400, { x: width * 0.65, y: 90, r: 32 })
    for (const cloud of clouds.filter(cloud => cloud.visible)) {
      const halfWidth = cloud.geometry.parameters.width * cloud.scale.x / 2
      const edge = (camera.position.z - cloud.position.z) * Math.tan(camera.fov * Math.PI / 360) * camera.aspect + halfWidth + 0.16
      cloud.position.x = edge - 0.001
      const left = cloud.position.clone().add(new THREE.Vector3(-halfWidth, 0, 0)).project(camera)
      assert.ok(left.x > 1, 'the cloud fully exits before wrapping')
      const previous = cloud.position.x
      frame(60, 0.1)
      assert.ok(cloud.position.x < 0, 'the cloud wraps')
      const travelled = cloud.position.x + 2 * edge - previous
      assert.ok(travelled > 0 && travelled < 0.1, 'wrap keeps the small forward step')
      const right = cloud.position.clone().add(new THREE.Vector3(halfWidth, 0, 0)).project(camera)
      assert.ok(right.x < -1, 'the whole cloud is outside on re-entry')
    }
  }
  world.dispose()
})

test('The moon faces the observer at both edges so the phase does not depend on screen position', async () => {
  const { world, moon, camera } = await sky()
  for (const x of [100, 720, 1340]) {
    world.setLayout(1440, 400, { x, y: 90, r: 32 })
    const front = new THREE.Vector3(0, 0, 1).applyQuaternion(moon.quaternion)
    const observer = camera.position.clone().sub(moon.position).normalize()
    assert.ok(front.dot(observer) > 0.99999)
  }
  world.dispose()
})

test('A stationary sky displays the current precipitation and drops a paused lightning flash', async () => {
  const { world, scene, clouds, frame } = await sky()
  const rain = scene.children.find(object => object.isLineSegments)
  const snow = scene.children.find(object => object.isPoints)
  world.setState({ ...state, sky: 'storm' }, true)
  world.fire('lightning')
  frame(0.04, 0.04)
  assert.ok(clouds[0].material.uniforms.uFlash.value > 0)
  world.setReducedMotion(true)
  assert.equal(clouds[0].material.uniforms.uFlash.value, 0)
  for (const kind of ['snow', 'rain', 'clear']) {
    world.setState({ ...state, sky: kind }, false)
    for (const [object, visible] of [[snow, kind === 'snow'], [rain, kind === 'rain']]) {
      assert.equal(object.visible, visible)
      assert.equal(object.geometry.drawRange.count > 0, visible)
      if (visible) assert.ok(object.geometry.attributes.position.array.some(value => value !== 0))
    }
  }
  world.dispose()
})
