import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { SceneEvent, SceneState } from '../../../services/scene'
import { smoothRange, sunAboveHorizon, twilightLight } from '../../../services/scene'
import { createLoop, createRenderer, disposeTree, isLowPower, lerp, radialTexture, seeded, streakTexture } from './common'
import { CLOUD_PLAN } from './environment'
import cloudLightingUrl from '../../../assets/cloud-lighting.webp'
import moonSurfaceUrl from '../../../assets/moon-lroc-1k.jpg'

export interface SkyWorld {
  setState(state: SceneState, dark: boolean): void
  /** 画布尺寸与太阳/月亮在画布上的像素位置 */
  setLayout(width: number, height: number, body: { x: number; y: number; r: number }): void
  setActive(active: boolean): void
  setReducedMotion(reduced: boolean): void
  fire(event: SceneEvent): void
  dispose(): void
}

const CAMERA_Z = 20
const FOV = 40
const SUN_DEPTH = -40
const CLOUD_WIDTH = 11
const CLOUD_WRAP_MARGIN = 0.16

interface CloudLighting {
  uHighlight: { value: THREE.Color }
  uShade: { value: THREE.Color }
  uLightSide: { value: number }
  uFlash: { value: number }
  uCloudMap: { value: THREE.Texture }
  uMapLoaded: { value: number }
  uCloudTime: { value: number }
}

/** 云图保存两个光照方向与云层厚度，由天气和太阳位置决定颜色。 */
function makeCloudMaterial(index: number, seed: number, palette: CloudLighting) {
  const opacity = { value: 0 }
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { ...palette, uOpacity: opacity, uSeed: { value: seed }, uCell: { value: new THREE.Vector2(index % 2, Math.floor(index / 2) % 2) } },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 vUv;
      uniform vec3 uHighlight, uShade;
      uniform float uOpacity, uSeed, uFlash, uLightSide;

      uniform sampler2D uCloudMap;
      uniform vec2 uCell;
      uniform float uMapLoaded, uCloudTime;
      void main() {
        vec2 uv = vUv;
        float mirrored = step(0.0, uSeed);
        uv.x = mix(uv.x, 1.0 - uv.x, mirrored);
        // 云体内部缓慢变化，边缘位移渐消，采样始终留在本格。
        vec2 envelope = uv * (1.0 - uv);
        uv += envelope * vec2(0.065 * sin(uv.y * 5.0 + uCloudTime + uSeed),
                             0.09 * sin(uv.x * 6.0 - uCloudTime * 0.72 + uSeed));
        vec4 cloud = texture2D(uCloudMap, (uv + uCell) * 0.5);
        float side = mix(uLightSide, -uLightSide, mirrored);
        float light = mix(cloud.r, cloud.g, 0.5 + 0.5 * side);
        float alpha = cloud.a;
        if (uMapLoaded < 0.5) {
          alpha = 1.0 - smoothstep(0.46, 0.93, length((uv - 0.5) * vec2(2.1, 3.0)));
          light = uv.y;
        }
        vec3 color = mix(uShade, uHighlight, smoothstep(0.06, 0.88, light));
        color = mix(color, vec3(0.88, 0.91, 1.0), uFlash * 0.55);
        gl_FragColor = vec4(color, alpha * uOpacity);
        #include <colorspace_fragment>
      }`,
  })
  return { material, opacity }
}

/** 月相使用观察空间光照，背光面只保留微弱地照，不叠出一整块灰色圆盘。 */
function moonMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { uLight: { value: new THREE.Vector3(1, 0, 0) }, uOpacity: { value: 1 }, uTint: { value: new THREE.Color(0xfff8ed) }, uSurface: { value: null }, uMapReady: { value: 0 } },
    vertexShader: `
      varying vec3 vNormal;
      varying vec2 vUv;
      void main() {
        // 月球局部正面始终朝向相机，月相不受其在画面中的偏心位置影响。
        vNormal = normal;
        vUv = vec2(fract(uv.x + 0.25), uv.y);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform vec3 uLight;
      uniform float uOpacity;
      uniform vec3 uTint;
      varying vec3 vNormal;
      uniform sampler2D uSurface;
      uniform float uMapReady;
      varying vec2 vUv;
      void main() {
        float lit = dot(normalize(vNormal), normalize(uLight));
        float day = smoothstep(-0.015, 0.035, lit);
        vec3 surface = mix(vec3(0.72), texture2D(uSurface, vUv).rgb * 1.5, uMapReady);
        vec3 col = surface * uTint * (0.65 + 0.35 * sqrt(max(lit, 0.0)));
        gl_FragColor = vec4(col, mix(0.006, 1.0, day) * uOpacity);
        #include <colorspace_fragment>
      }`,
  })
}

export function createSkyWorld(canvas: HTMLCanvasElement): SkyWorld {
  let disposed = false
  const lowPower = isLowPower()
  const renderer = createRenderer(canvas, lowPower, THREE.NoToneMapping)
  renderer.autoClear = false
  const scene = new THREE.Scene()
  const moonScene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(FOV, 4, 0.1, 400)
  camera.position.set(0, 0, CAMERA_Z)
  camera.lookAt(0, 0, 0)

  /* —— 太阳 —— */
  const sunGroup = new THREE.Group()
  const sunCore = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), new THREE.MeshBasicMaterial({ color: 0xffe2a0, transparent: true }))
  const glowTexture = radialTexture([[0, 'rgba(255,225,150,0.95)'], [0.18, 'rgba(255,214,130,0.55)'], [0.45, 'rgba(255,205,120,0.18)'], [1, 'rgba(255,200,110,0)']])
  const sunGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture, transparent: true, depthWrite: false }))
  sunGroup.add(sunGlow, sunCore)
  scene.add(sunGroup)

  /* —— 月亮（单独场景，由月相角度的平行光照亮） —— */
  let moonSurface: THREE.Texture | null = null
  const moonShader = moonMaterial()
  const moon = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 48), moonShader)
  moon.name = 'moon'
  const moonGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: radialTexture([[0, 'rgba(225,232,255,0.5)'], [0.4, 'rgba(210,220,255,0.15)'], [1, 'rgba(200,210,255,0)']]), transparent: true, depthWrite: false }))
  moonScene.add(moonGlow, moon)

  /* —— 星星 —— */
  const starRand = seeded(97)
  let starOpacity = 0.14
  const starSets = [0, 1].map(k => {
    const count = lowPower ? (k ? 6 : 10) : (k ? 12 : 20)
    const positions = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (starRand() - 0.5) * 160
      positions[i * 3 + 1] = (starRand() - 0.1) * 40
      positions[i * 3 + 2] = -60
    }
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    const points = new THREE.Points(g, new THREE.PointsMaterial({
      map: radialTexture([[0, 'rgba(255,255,255,0.95)'], [0.18, 'rgba(255,255,255,0.65)'], [0.45, 'rgba(255,255,255,0.18)'], [1, 'rgba(255,255,255,0)']], 32),
      color: 0xfffbf3,
      size: k ? 4.5 : 3,
      sizeAttenuation: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
      opacity: starOpacity,
      depthWrite: false,
    }))
    points.renderOrder = -1
    moonScene.add(points)
    return points
  })

  /* —— 云 —— */
  const cloudMap = new THREE.TextureLoader().load(cloudLightingUrl, () => {
    if (disposed) return
    cloudPalette.uMapLoaded.value = 1
    loop.renderOnce()
  })
  const cloudPalette: CloudLighting = {
    uCloudMap: { value: cloudMap },
    uMapLoaded: { value: 0 },
    uCloudTime: { value: 0 },
    uHighlight: { value: new THREE.Color() },
    uShade: { value: new THREE.Color() },
    uLightSide: { value: 0 },
    uFlash: { value: 0 },
  }
  const cloudRand = seeded(67)
  const cloudPool = Array.from({ length: 10 }, (_, i) => {
    const { material, opacity } = makeCloudMaterial(i, cloudRand() * 2 - 1, cloudPalette)
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(CLOUD_WIDTH, 5.7), material)
    mesh.name = 'cloud'
    mesh.visible = false
    scene.add(mesh)
    return { mesh, opacity, speed: 0, depth: 0, scale: 1, target: { opacity: 0, scale: 1, y: 0 } }
  })

  /* —— 雨 —— */
  const RAIN_MAX = lowPower ? 420 : 760
  const rainPositions = new Float32Array(RAIN_MAX * 6)
  const rainGeometry = new THREE.BufferGeometry()
  rainGeometry.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3))
  const rainMaterial = new THREE.LineBasicMaterial({ color: 0x8fa3ba, transparent: true, opacity: 0.55, depthWrite: false })
  const rain = new THREE.LineSegments(rainGeometry, rainMaterial)
  rain.frustumCulled = false
  scene.add(rain)
  const rainDrops = Array.from({ length: RAIN_MAX }, () => ({ x: 0, y: 0, z: 0, speed: 1 }))

  /* —— 雪 —— */
  const SNOW_MAX = lowPower ? 260 : 520
  const snowPositions = new Float32Array(SNOW_MAX * 3)
  const snowGeometry = new THREE.BufferGeometry()
  snowGeometry.setAttribute('position', new THREE.BufferAttribute(snowPositions, 3))
  const snowMaterial = new THREE.PointsMaterial({ map: radialTexture([[0, 'rgba(255,255,255,1)'], [0.45, 'rgba(255,255,255,0.8)'], [1, 'rgba(255,255,255,0)']], 32), size: 0.26, transparent: true, depthWrite: false, color: 0xffffff })
  const snow = new THREE.Points(snowGeometry, snowMaterial)
  snow.frustumCulled = false
  scene.add(snow)
  const flakes = Array.from({ length: SNOW_MAX }, () => ({ x: 0, y: 0, z: 0, speed: 1, phase: 0 }))

  /* —— 风线、雾带、流星、闪电 —— */
  const streak = streakTexture()
  const windLines = Array.from({ length: 6 }, () => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(5, 0.07), new THREE.MeshBasicMaterial({ map: streak, transparent: true, opacity: 0, depthWrite: false, color: 0x9fb2c4 }))
    scene.add(mesh)
    return { mesh, speed: 0, life: 0 }
  })
  const fogTexture = radialTexture([[0, 'rgba(235,239,243,0.85)'], [0.6, 'rgba(230,235,240,0.35)'], [1, 'rgba(225,230,236,0)']])
  const fogBanks = Array.from({ length: 5 }, () => {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: fogTexture, transparent: true, opacity: 0, depthWrite: false }))
    scene.add(sprite)
    return sprite
  })
  const meteor = new THREE.Mesh(new THREE.PlaneGeometry(4.5, 0.06), new THREE.MeshBasicMaterial({ map: streak, transparent: true, opacity: 0, depthWrite: false }))
  moonScene.add(meteor)
  let meteorT = -1
  const boltMaterial = new THREE.MeshBasicMaterial({ color: 0xfffbe6, transparent: true, opacity: 0, depthWrite: false })
  let bolt: THREE.Mesh | null = null
  let lightningT = -1

  let width = 1
  let height = 1
  let current: SceneState | null = null
  let reduced = false
  let active = false
  let rainCount = 0
  let rainLength = 0.4
  let rainSpeed = 12
  let snowCount = 0
  const weatherTarget = {
    rain: 0, snow: 0, fog: 0, length: 0.45, speed: 12, opacity: 0.6,
    highlight: new THREE.Color(), shade: new THREE.Color(), sun: 0, glow: 0,
  }
  let rainLevel = 0, snowLevel = 0
  let transitionLeft = 0
  let fogTime = 0
  let windSpeed = 0
  let horizontalWind = 0
  const body = { x: 0, y: 0, r: 20 }

  /** 某一深度上可见区域的半宽、半高 */
  const halfAt = (z: number) => {
    const h = (CAMERA_Z - z) * Math.tan(((FOV / 2) * Math.PI) / 180)
    return { w: h * camera.aspect, h }
  }
  /** 画布像素 → 某一深度平面上的世界坐标 */
  const pxToWorld = (x: number, y: number, z: number) => {
    const v = new THREE.Vector3((x / width) * 2 - 1, -(y / height) * 2 + 1, 0.5).unproject(camera)
    const dir = v.sub(camera.position).normalize()
    const t = (z - camera.position.z) / dir.z
    return camera.position.clone().addScaledVector(dir, t)
  }

  function placeBodies() {
    const p = pxToWorld(body.x, body.y, SUN_DEPTH)
    const worldPerPx = (halfAt(SUN_DEPTH).h * 2) / height
    const r = body.r * worldPerPx
    sunGroup.position.copy(p)
    sunCore.scale.setScalar(r)
    sunGlow.scale.setScalar(r * 7.5)
    moon.position.copy(p)
    moon.lookAt(camera.position)
    moon.scale.setScalar(r * 0.85)
    moonGlow.position.copy(p)
    moonGlow.scale.setScalar(r * 5)
  }

  function layoutClouds(state: SceneState, aspectRatio = 1) {
    const plan = CLOUD_PLAN[state.sky]
    const rand = seeded(plan.count * 31 + (state.sky.length * 7))
    const narrow = width < 600
    const count = Math.min(cloudPool.length, Math.max(1, Math.round(plan.count * (narrow ? 0.6 : 1))))
    cloudPool.forEach((cloud, i) => {
      const wasVisible = cloud.mesh.visible
      cloud.mesh.position.x *= aspectRatio
      if (i >= count) { cloud.target.opacity = 0; return }
      cloud.mesh.visible = true
      const depth = -2 - rand() * 18
      if (!wasVisible) cloud.depth = depth
      const half = halfAt(cloud.depth)
      cloud.target.scale = (plan.scale[0] + rand() * (plan.scale[1] - plan.scale[0])) * (narrow ? 0.85 : 1.25)
      const frac = plan.band[0] + rand() * (plan.band[1] - plan.band[0])
      const slot = ((i + 0.25 + rand() * 0.5) / count) * 2 - 1
      const initialX = slot * half.w
      const band = narrow ? 0.46 + frac * 0.49 : 0.34 + frac * 0.59
      cloud.target.y = band * 2 * half.h - half.h
      if (!wasVisible) {
        cloud.mesh.position.set(initialX, cloud.target.y, cloud.depth)
        cloud.scale = cloud.target.scale
      }
      cloud.speed = (0.2 + rand() * 0.21) * (1 - cloud.depth / 60)
      cloud.target.opacity = plan.opacity * (0.96 + cloud.depth / 150)
    })
  }

  function placeFog() {
    fogBanks.forEach((sprite, i) => {
      const z = -6 - i * 4
      const half = halfAt(z)
      const drift = 0.065 * Math.sin(fogTime * (0.08 + i * 0.01) + i * 1.3)
      sprite.position.set((i * 0.4 - 0.8 + drift) * half.w, -half.h * (0.1 + (i % 3) * 0.25), z)
      sprite.scale.set(half.w * 0.9, half.h * 0.55, 1)
    })
  }

  // 从当前画面向目标天气过渡，途中再次切换也保留仍在空中的雨滴和雪花。
  function blendWeather(amount: number) {
    cloudPalette.uHighlight.value.lerp(weatherTarget.highlight, amount)
    cloudPalette.uShade.value.lerp(weatherTarget.shade, amount)
    sunCore.material.opacity = lerp(sunCore.material.opacity, weatherTarget.sun, amount)
    sunGlow.material.opacity = lerp(sunGlow.material.opacity, weatherTarget.glow, amount)
    sunGroup.visible = sunCore.material.opacity > 0
    cloudPool.forEach((cloud, i) => {
      if (!cloud.mesh.visible) return
      cloud.scale = lerp(cloud.scale, cloud.target.scale, amount)
      cloud.mesh.scale.set(cloud.scale, cloud.scale * (0.96 + 0.18 * Math.sin(i * 2.3)), 1)
      cloud.mesh.position.y = lerp(cloud.mesh.position.y, cloud.target.y, amount)
      cloud.opacity.value = lerp(cloud.opacity.value, cloud.target.opacity, amount)
      cloud.mesh.visible = cloud.opacity.value > 0
    })
    for (const sprite of fogBanks) sprite.material.opacity = lerp(sprite.material.opacity, weatherTarget.fog, amount)
    rainLength = lerp(rainLength, weatherTarget.length, amount)
    rainSpeed = lerp(rainSpeed, weatherTarget.speed, amount)
    rainMaterial.opacity = lerp(rainMaterial.opacity, weatherTarget.opacity, amount)
    const oldRain = rainCount, oldSnow = snowCount
    rainLevel = lerp(rainLevel, weatherTarget.rain, amount)
    snowLevel = lerp(snowLevel, weatherTarget.snow, amount)
    rainCount = Math.round(rainLevel)
    snowCount = Math.round(snowLevel)
    for (let i = oldRain; i < rainCount; i++) {
      const drop = rainDrops[i]!
      drop.z = -14 + Math.random() * 18
      const half = halfAt(drop.z)
      drop.x = (Math.random() * 2 - 1) * half.w
      drop.y = (Math.random() * 2 - 1) * half.h
      drop.speed = 0.8 + Math.random() * 0.4
    }
    for (let i = oldSnow; i < snowCount; i++) {
      const flake = flakes[i]!
      flake.z = -14 + Math.random() * 18
      const half = halfAt(flake.z)
      flake.x = (Math.random() * 2 - 1) * half.w
      flake.y = (Math.random() * 2 - 1) * half.h
      flake.speed = 0.6 + Math.random() * 0.8
      flake.phase = Math.random() * 10
    }
    rainGeometry.setDrawRange(0, rainCount * 2)
    snowGeometry.setDrawRange(0, snowCount)
  }

  function finishWeather() {
    transitionLeft = 0
    blendWeather(1)
    updatePrecipitation(0, 0)
  }

  function applyState(state: SceneState, isDark: boolean) {
    const skyChanged = !current || current.sky !== state.sky
    const immediate = !current || !active || reduced
    if (immediate) horizontalWind = state.airflow.x
    current = state
    const light = twilightLight(state.horizonMinutes)
    const night = light.night
    const sky = state.sky

    // 太阳：晴天明亮、多云半遮、阴雾朦胧；雨雪天藏在云后
    const sunMode = !sunAboveHorizon(state) ? 'none' : sky === 'clear' || sky === 'partly' ? 'bright' : sky === 'overcast' || sky === 'fog' || sky === 'snow' ? 'hazy' : 'none'
    const disc = sunMode === 'none' ? 0 : smoothRange(-0.5, 5, state.horizonMinutes)
    ;(sunCore.material as THREE.MeshBasicMaterial).color.setHex(0xffe2a0).lerp(new THREE.Color(0xffb27a), light.warmth)
    weatherTarget.sun = (sunMode === 'hazy' ? 0.55 : 1) * disc
    weatherTarget.glow = (sunMode === 'hazy' ? 0.35 : isDark ? 0.6 : 0.95) * disc
    ;(sunGlow.material as THREE.SpriteMaterial).color.setHex(0xffffff).lerp(new THREE.Color(0xffc39a), light.warmth)

    // 月亮：按月相角度从侧后方照亮，亮面形状即真实月相
    const moonClear = sky !== 'rain' && sky !== 'storm' && sky !== 'drizzle'
    const moonVisible = night > 0.001 && moonClear
    moon.visible = moonGlow.visible = moonVisible
    // 日落前五分钟或首次能看到月亮时再请求，加载中和失败时仍按月相着色。
    if (!moonSurface && moonClear && (moonVisible || (state.sunTrack > 0.5 && state.horizonMinutes <= 5))) {
      moonSurface = new THREE.TextureLoader().load(moonSurfaceUrl, texture => {
        if (disposed) return
        moonShader.uniforms.uSurface!.value = texture
        moonShader.uniforms.uMapReady!.value = 1
        if (moon.visible && (reduced || !active)) loop.renderOnce()
      })
      moonSurface.colorSpace = THREE.SRGBColorSpace
    }
    // 光源方向：朔（0）在月球背后，上弦（0.25）在右，望（0.5）在正前方，下弦（0.75）在左
    const a = state.moon * Math.PI * 2
    moonShader.uniforms.uLight!.value.set(Math.sin(a), 0, -Math.cos(a))
    const illuminated = (1 - Math.cos(a)) / 2
    ;(moonGlow.material as THREE.SpriteMaterial).opacity = moonVisible ? night * illuminated * (sky === 'clear' || sky === 'partly' ? 0.28 : 0.12) : 0
    moonShader.uniforms.uOpacity!.value = night * (sky === 'clear' || sky === 'partly' ? 1 : 0.5)
    ;(moonShader.uniforms.uTint!.value as THREE.Color).setHex(0xfff8ed)
    starOpacity = night * (isDark ? 0.5 : 0.14)
    starSets.forEach(points => { points.visible = night > 0.001 && (sky === 'clear' || sky === 'partly') })
    starSets.forEach(points => { points.material.opacity = starOpacity })

    const plan = CLOUD_PLAN[sky]
    weatherTarget.highlight.setHex(plan.shade)
      .lerp(new THREE.Color(0xe5effe).lerp(new THREE.Color(0xffcfae), light.warmth).lerp(new THREE.Color(0x9bafd6), night), 0.35 + 0.29 * night)
      .multiplyScalar(isDark ? 0.65 - 0.11 * night : 1 - 0.2 * night)
    weatherTarget.shade.copy(weatherTarget.highlight)
      .lerp(new THREE.Color(0x91acc4).lerp(new THREE.Color(0xa8a0b7), light.warmth).lerp(new THREE.Color(0x3d506e), night), 0.62 + 0.03 * night)
      .multiplyScalar(isDark ? 0.72 : 1)
    cloudPalette.uLightSide.value = (state.sunTrack - 0.5) * 1.7 * (1 - night) + 0.5 * night
    rainMaterial.color.setHex(isDark ? 0xaabbd2 : 0x7f93ab)
    snowMaterial.color.setHex(isDark ? 0xe6ecf5 : 0xc3cfdf)
    windSpeed = state.wind
    for (const sprite of fogBanks) sprite.material.color.setHex(isDark ? 0x5a6270 : 0xffffff)
    if (skyChanged) {
      layoutClouds(state)
      weatherTarget.rain = RAIN_MAX * (sky === 'drizzle' ? 0.35 : sky === 'rain' ? 0.7 : sky === 'storm' ? 1 : 0)
      weatherTarget.length = sky === 'drizzle' ? 0.28 : sky === 'storm' ? 0.65 : 0.45
      weatherTarget.speed = sky === 'drizzle' ? 7 : sky === 'storm' ? 17 : 12
      weatherTarget.opacity = sky === 'drizzle' ? 0.4 : 0.6
      weatherTarget.snow = sky === 'snow' ? SNOW_MAX : 0
      weatherTarget.fog = sky === 'fog' ? 0.55 : 0
      transitionLeft = 1.2
      if (sky !== 'storm') clearLightning()
    }
    if (immediate || !transitionLeft) finishWeather()
    if (reduced || !active) loop.renderOnce()
  }

  function clearLightning() {
    lightningT = -1
    cloudPalette.uFlash.value = 0
    boltMaterial.opacity = 0
    if (bolt) { scene.remove(bolt); bolt.geometry.dispose(); bolt = null }
  }

  function strikeLightning() {
    clearLightning()
    const half = halfAt(-8)
    const x0 = (Math.random() * 1.4 - 0.7) * half.w
    const points: THREE.Vector3[] = [new THREE.Vector3(x0, half.h * 0.55, -8)]
    let p = points[0]!.clone()
    while (p.y > -half.h - 1) {
      p = p.clone().add(new THREE.Vector3((Math.random() - 0.5) * 1.1, -(0.5 + Math.random() * 0.7), 0))
      points.push(p)
    }
    const path = new THREE.CurvePath<THREE.Vector3>()
    for (let i = 0; i < points.length - 1; i++) path.add(new THREE.LineCurve3(points[i]!, points[i + 1]!))
    const branchFrom = points[Math.floor(points.length / 3)]!
    const branchTo = branchFrom.clone().add(new THREE.Vector3(1.6 * Math.sign(Math.random() - 0.5), -1.8, 0))
    const geometry = mergeGeometries([
      new THREE.TubeGeometry(path, points.length * 2, 0.06, 4, false),
      new THREE.TubeGeometry(new THREE.LineCurve3(branchFrom, branchTo), 2, 0.035, 4, false),
    ])!
    bolt = new THREE.Mesh(geometry, boltMaterial)
    scene.add(bolt)
    lightningT = 0
  }

  function updatePrecipitation(time: number, dt: number) {
    // 雨：斜着落下，落到底部后回到顶部
    const slant = horizontalWind * 0.55
    for (let i = 0; i < rainCount; i++) {
      const drop = rainDrops[i]!
      const o = i * 6
      const half = halfAt(drop.z)
      drop.y -= rainSpeed * drop.speed * dt
      drop.x += rainSpeed * drop.speed * slant * dt
      if (drop.y < -half.h - 1) { drop.y = half.h + Math.random() * 2; drop.x = (Math.random() * 2 - 1) * half.w }
      if (drop.x > half.w) drop.x -= half.w * 2
      else if (drop.x < -half.w) drop.x += half.w * 2
      rainPositions[o] = drop.x
      rainPositions[o + 1] = drop.y
      rainPositions[o + 2] = drop.z
      rainPositions[o + 3] = drop.x - rainLength * slant
      rainPositions[o + 4] = drop.y + rainLength
      rainPositions[o + 5] = drop.z
    }
    if (rainCount) rainGeometry.attributes.position!.needsUpdate = true
    rain.visible = rainCount > 0
    // 雪：缓缓飘落、左右摇摆
    for (let i = 0; i < snowCount; i++) {
      const flake = flakes[i]!
      const o = i * 3
      const half = halfAt(flake.z)
      flake.y -= flake.speed * dt
      flake.x += (Math.sin(time * 0.8 + flake.phase) * 0.3 + horizontalWind * 1.2) * dt
      if (flake.y < -half.h - 0.5) { flake.y = half.h + 0.5; flake.x = (Math.random() * 2 - 1) * half.w }
      if (flake.x > half.w) flake.x -= half.w * 2
      else if (flake.x < -half.w) flake.x += half.w * 2
      snowPositions[o] = flake.x
      snowPositions[o + 1] = flake.y
      snowPositions[o + 2] = flake.z
    }
    if (snowCount) snowGeometry.attributes.position!.needsUpdate = true
    snow.visible = snowCount > 0
  }

  function frame(time: number, dt: number) {
    if (dt > 0 && current) {
      horizontalWind += (current.airflow.x - horizontalWind) * (1 - Math.exp(-1.3 * dt))
      if (transitionLeft > 0) {
        blendWeather(Math.min(1, dt / transitionLeft))
        transitionLeft = Math.max(0, transitionLeft - dt)
      }
      const windFactor = horizontalWind * 3.4
      cloudPalette.uCloudTime.value += dt * (0.10 + windSpeed * 0.035)
      // 云：按各自深度平移，越近越快（视差），出界后从另一侧回来
      for (const cloud of cloudPool) {
        if (!cloud.mesh.visible) continue
        cloud.mesh.position.x += cloud.speed * windFactor * dt
        const edge = halfAt(cloud.depth).w + CLOUD_WIDTH * cloud.scale / 2 + CLOUD_WRAP_MARGIN
        if (cloud.mesh.position.x > edge) cloud.mesh.position.x -= edge * 2
        else if (cloud.mesh.position.x < -edge) cloud.mesh.position.x += edge * 2
      }
      // 太阳呼吸
      const breath = 1 + Math.sin(time * 0.4) * 0.05
      sunGlow.scale.setScalar(sunCore.scale.x * 7.5 * breath)
      starSets.forEach((points, i) => { points.material.opacity = starOpacity * (0.88 + Math.sin(time * 0.45 + i * 2) * 0.12) })
      updatePrecipitation(time, dt)
      // 风线
      windLines.forEach((line, i) => {
        const material = line.mesh.material as THREE.MeshBasicMaterial
        if (windSpeed === 0 || Math.abs(horizontalWind) < 0.1 || (line.life > 0 && line.speed * horizontalWind < 0)) { line.life = 0; material.opacity = 0; return }
        line.life -= dt
        if (line.life <= 0 && windSpeed > 0 && i < windSpeed * 3) {
          const z = -2 - Math.random() * 12
          const half = halfAt(z)
          line.mesh.position.set(-Math.sign(horizontalWind) * (half.w + 3), (Math.random() * 1.4 - 0.5) * half.h, z)
          line.speed = (6 + Math.random() * 4) * 2 * horizontalWind
          line.life = (half.w * 2 + 6) / Math.abs(line.speed)
        }
        line.mesh.position.x += line.speed * dt
        material.opacity = line.life > 0 ? Math.min(0.55, line.life * 0.6) : 0
      })
      if (fogBanks[0]!.material.opacity > 0) {
        fogTime += dt
        placeFog()
      }
      // 闪电：两次明暗闪烁，同时照亮云层
      if (lightningT >= 0) {
        lightningT += dt
        const u = lightningT / 0.9
        const flash = u < 0.08 ? 1 : u < 0.2 ? 0.15 : u < 0.32 ? 0.8 : Math.max(0, 1 - (u - 0.32) * 1.6)
        boltMaterial.opacity = u < 0.45 ? flash : 0
        cloudPalette.uFlash.value = flash
        if (u >= 1) {
          clearLightning()
        }
      }
      // 流星
      if (meteorT >= 0) {
        meteorT += dt
        const u = meteorT / 1.3
        const material = meteor.material as THREE.MeshBasicMaterial
        material.opacity = Math.sin(Math.min(1, u) * Math.PI)
        meteor.position.x -= 9 * dt
        meteor.position.y -= 3.6 * dt
        if (u >= 1) { meteorT = -1; material.opacity = 0 }
      }
    }
    renderer.clear()
    renderer.render(moonScene, camera)
    renderer.render(scene, camera)
  }
  const loop = createLoop(frame, lowPower ? 30 : 60)

  return {
    setState: applyState,
    setLayout(w, h, next) {
      if (w < 2 || h < 2) return
      const resized = width !== w || height !== h
      const previousAspect = camera.aspect
      width = w
      height = h
      if (resized) {
        renderer.setSize(w, h, false)
        camera.aspect = w / h
        camera.updateProjectionMatrix()
      }
      Object.assign(body, next)
      placeBodies()
      if (resized) {
        placeFog()
        if (current) {
          const ratio = camera.aspect / previousAspect
          layoutClouds(current, ratio)
          for (let i = 0; i < rainCount; i++) rainDrops[i]!.x *= ratio
          for (let i = 0; i < snowCount; i++) flakes[i]!.x *= ratio
          if (!transitionLeft) finishWeather()
          else updatePrecipitation(0, 0)
        }
      }
      if (current) loop.renderOnce()
    },
    setActive(next) {
      active = next
      if (next && !reduced) loop.start()
      else { loop.stop(); loop.renderOnce() }
    },
    setReducedMotion(next) {
      reduced = next
      if (reduced) {
        loop.stop()
        if (transitionLeft) finishWeather()
        clearLightning()
        meteorT = -1
        meteor.material.opacity = 0
        if (current) loop.renderOnce()
      }
      else if (active) loop.start()
    },
    fire(event) {
      if (reduced || !current) return
      if (event === 'lightning') strikeLightning()
      if (event === 'meteor') {
        const half = halfAt(-30)
        meteor.position.set((0.2 + Math.random() * 0.6) * half.w, half.h * (0.4 + Math.random() * 0.4), -30)
        meteor.rotation.z = Math.atan2(-3.6, -9)
        meteorT = 0
      }
    },
    dispose() {
      disposed = true
      loop.stop()
      cloudMap.dispose()
      moonSurface?.dispose()
      if (bolt) bolt.geometry.dispose()
      disposeTree(scene)
      disposeTree(moonScene)
      boltMaterial.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}
