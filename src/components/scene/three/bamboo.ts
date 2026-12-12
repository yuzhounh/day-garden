import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { seeded } from './common'
import { groundHeight, PINES } from './garden-models'

/** 左岸竹丛。竹节、侧枝和披针形叶片按丛合并，每丛绕根部轻摆。 */
export function makeBambooGrove() {
  const rand = seeded(83)
  const root = new THREE.Group()
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  const up = new THREE.Vector3(0, 1, 0)
  const blade = new THREE.BufferGeometry()
  blade.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, 0, 0.30, 0.03, -0.074, 0.64, 0.01, -0.079,
    1, -0.16, 0.018, 0.63, 0.02, 0.083, 0.28, 0.02, 0.06, 0.44, 0.065, 0,
  ], 3))
  blade.setIndex([0, 6, 1, 1, 6, 2, 2, 6, 3, 3, 6, 4, 4, 6, 5, 5, 6, 0])
  blade.computeVertexNormals()
  const pose = new THREE.Object3D()
  const placements: { clump: THREE.Mesh; x: number; z: number; feet: THREE.Vector3[] }[] = []
  for (const [x, z, stems] of [[-28.0, -6.3, 4], [-24.8, -5.0, 5], [-21.8, -4.4, 4]] as const) {
    const ground = groundHeight(x, z)
    const parts: THREE.BufferGeometry[] = []
    const feet: THREE.Vector3[] = []
    function add(part: THREE.BufferGeometry, hex: number) {
      const color = new THREE.Color(hex)
      const values = new THREE.Float32BufferAttribute(new Float32Array(part.getAttribute('position').count * 3), 3)
      for (let i = 0; i < values.count; i++) values.setXYZ(i, color.r, color.g, color.b)
      part.setAttribute('color', values)
      part.deleteAttribute('uv')
      parts.push(part)
    }
    function segment(from: THREE.Vector3, to: THREE.Vector3, bottom: number, top: number, color: number) {
      const axis = to.clone().sub(from)
      const part = new THREE.CylinderGeometry(top, bottom, axis.length(), 7)
      part.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, axis.normalize()))
      part.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2)
      add(part, color)
    }
    for (let stem = 0; stem < stems; stem++) {
      const angle = stem * 2.4 + rand() * 0.7
      const spread = 0.20 + rand() * 0.46
      const dx = Math.cos(angle), dz = Math.sin(angle)
      const foot = new THREE.Vector3(dx * spread, groundHeight(x + dx * spread, z + dz * spread) - ground - 0.02, dz * spread)
      feet.push(foot)
      const height = 4.25 + rand() * 1.90
      const lean = 0.28 + rand() * 0.48
      const radius = 0.053 + rand() * 0.022
      const culmColor = rand() > 0.5 ? 0x789253 : 0x637e4c
      const point = (t: number) => foot.clone().add(new THREE.Vector3(dx * lean * t * t, height * t, dz * lean * t * t))
      const sections = 11
      for (let j = 1; j <= sections; j++) {
        const t = j / sections, prev = (j - 1) / sections
        const joint = point(t)
        const r = radius * (1 - 0.86 * t)
        segment(point(prev), joint, radius * (1 - 0.86 * prev), r, culmColor)
        if (j < sections) segment(point(t - 0.009), joint, r * 1.24, r * 1.14, 0xa1aa6c)
        if (j < 7) continue
        const bearing = angle + j * 2.4 + rand() * 0.5
        const reach = (1.70 - 1.12 * t) * (0.86 + rand() * 0.28)
        const fork = joint.clone().add(new THREE.Vector3(Math.cos(bearing) * reach * 0.43, 0.30, Math.sin(bearing) * reach * 0.43))
        segment(joint, fork, 0.027, 0.015, culmColor)
        for (const side of [-1, 1]) {
          const az = bearing + side * 0.44
          const tip = fork.clone().add(new THREE.Vector3(Math.cos(az) * reach * 0.70, 0.26 - rand() * 0.40, Math.sin(az) * reach * 0.70))
          segment(fork, tip, 0.017, 0.004, 0x75834c)
          for (let k = 0; k < 7; k++) {
            pose.position.lerpVectors(fork, tip, (k + 1) / 8)
            pose.rotation.set(rand() - 0.5, -az + (k % 2 ? 1 : -1) * (0.45 + rand() * 0.48), -0.20 - rand() * 0.62, 'YXZ')
            pose.scale.setScalar(0.37 + rand() * 0.26)
            pose.updateMatrix()
            add(blade.clone().applyMatrix4(pose.matrix), [0x487451, 0x588157, 0x789c64][k % 3]!)
          }
        }
      }
    }
    const clump = new THREE.Mesh(mergeGeometries(parts)!, material)
    parts.forEach(p => p.dispose())
    clump.position.set(x, ground, z)
    clump.castShadow = true
    root.add(clump)
    placements.push({ clump, x, z, feet })
  }
  blade.dispose()
  return {
    root,
    fit(camera: THREE.PerspectiveCamera, offsetX: number) {
      // 窄屏只向远处退，超宽屏随左岸林木横移。
      const inner = placements[placements.length - 1]!
      const horizontalSlope = Math.tan(camera.fov * Math.PI / 360) * camera.aspect
      const cedar = PINES[0]!
      const cedarSlope = (camera.position.x - cedar.x) / (camera.position.z - cedar.z)
      // 雪松仍在镜头内时，竹丛靠它左侧；窄屏裁掉雪松时，在画面左缘保留竹影。
      const edgeSlope = THREE.MathUtils.clamp(cedarSlope + horizontalSlope * 0.08, horizontalSlope * 0.79, horizontalSlope * 0.92)
      const depthNeeded = (camera.position.x - (inner.x + offsetX)) / edgeSlope
      const retreat = Math.max(0, depthNeeded - (camera.position.z - inner.z))
      for (const { clump, x, z, feet } of placements) {
        const left = x + offsetX, back = z - retreat
        const base = Math.min(...feet.map(foot => groundHeight(left + foot.x, back + foot.z) - foot.y))
        clump.position.set(left, base - 0.02, back)
      }
    },
  }
}
