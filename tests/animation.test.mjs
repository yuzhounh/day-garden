import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import vm from 'node:vm'
import * as THREE from 'three'

// 与天幕测试一样使用实际模型和相机，仅由测试提供屏幕刷新时间。
const source = ['common', 'environment', 'garden-models', 'creatures', '../geometry']
  .map(name => `export * from './${name}'`).join('\n')
const result = await build({
  stdin: { contents: source, loader: 'ts', resolveDir: resolve(import.meta.dirname, '../src/components/scene/three') },
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['three'], loader: { '.webp': 'empty' },
})
const require = createRequire(import.meta.url)
let tick
const module = { exports: {} }
vm.runInNewContext(result.outputFiles[0].text, {
  module, exports: module.exports, require: name => name === 'three' ? THREE : require(name),
  requestAnimationFrame(fn) { tick = fn; return 1 }, cancelAnimationFrame() { tick = undefined },
})
const { createLoop, createKit, makeGround, lakeDistance, gardenRig, GARDEN_OFFSET_Y, Rabbit, Hedgehog } = module.exports

test('Frame caps preserve elapsed time and cadence across refresh rates and pauses', () => {
  for (const limit of [30, 60]) for (const hz of [60, 75, 90, 120, 144, 165]) {
    let frames = 0, elapsed = 0, lastDelta
    const loop = createLoop((time, dt) => { frames++; elapsed = time; lastDelta = dt }, limit)
    loop.start()
    for (let i = 0; i < hz * 5; i++) tick(i * 1000 / hz)
    assert.equal(frames, limit * 5, `${limit} fps on ${hz} Hz`)
    assert.ok(Math.abs(elapsed - 5) <= 1 / hz + 1e-6)
    loop.stop()
    loop.start()
    tick(60000)
    assert.ok(lastDelta <= 1 / limit, 'resuming must not advance the scene by the hidden interval')
    loop.stop()
  }
})

test('The hedgehog has no gaps through its torso between the quills', () => {
  const kit = createKit()
  const animal = new Hedgehog(kit, () => 0)
  animal.walk(1)
  animal.update(11)
  const body = animal.object
  body.updateMatrixWorld(true)
  const ray = new THREE.Raycaster()
  for (const side of [-1, 1]) {
    const direction = new THREE.Vector3(0, 0, -side).applyQuaternion(body.quaternion)
    for (let x = -0.16; x <= 0.12; x += 0.02) for (let y = 0.11; y <= 0.22; y += 0.02) {
      ray.set(body.localToWorld(new THREE.Vector3(x, y, side)), direction)
      assert.ok(ray.intersectObject(body).length, `open silhouette at ${x}, ${y} on side ${side}`)
    }
  }
  kit.dispose()
})

test('Ground animals stay on the bank and inside the camera view in both directions', () => {
  const kit = createKit()
  for (const [width, height] of [[390, 260], [1440, 340], [1920, 340], [2560, 340]]) {
    const { position, target, fov } = gardenRig(width / height)
    const cam = new THREE.PerspectiveCamera(fov, width / height, 0.5, 420)
    cam.position.set(...position)
    cam.lookAt(...target)
    cam.setViewOffset(width, height, 0, -GARDEN_OFFSET_Y, width, height)
    cam.updateMatrixWorld()
    const projection = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
    const { heightAt } = makeGround(width <= 720)
    for (const dir of [1, -1]) for (const animal of [new Rabbit(kit, heightAt), new Hedgehog(kit, heightAt)]) {
      if (animal instanceof Rabbit) animal.run(dir)
      else animal.walk(dir)
      const box = new THREE.Box3()
      let first, last
      for (let i = 0; i < 22 * 30; i++) {
        animal.update(1 / 30)
        if (!animal.object.visible) break
        const { x, y, z } = animal.object.position
        first ??= x
        last = x
        assert.ok(lakeDistance(x, z, 0.4) > 1 && y >= heightAt(x, z), 'stays clear of water and above the terrain')
        box.setFromObject(animal.object).applyMatrix4(projection)
        assert.ok(box.min.y > -1 && box.max.y < 1 && box.min.x > -1 && box.max.x < 1, `cropped at width ${width}`)
      }
      assert.ok((last - first) * dir > 5, 'a visible crossing takes place')
    }
  }
  kit.dispose()
})
