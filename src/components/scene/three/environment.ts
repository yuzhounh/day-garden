import { smoothRange, twilightLight, type DayPhase, type SceneState, type Season, type SeasonBlend, type SkyKind } from '../../../services/scene'
import { mixColor } from '../season-colors'

/**
 * 3D 天气画卷的“环境参数”：配色、光照、相机取景与云量。
 * 纯函数、不依赖 three.js，便于单元测试。
 */

export interface GardenPalette {
  ground: number
  groundAlt: number
  grass: number[]
  /** 落叶乔木树冠；冬天为 null（只剩枝桠） */
  canopy: number[] | null
  /** 树冠上的点缀：春天的花、秋天的柿子 */
  accent: number | null
  flowers: number[]
  pine: [number, number]
  hill: number
  mountainNear: number
  mountainFar: number
  /** 山顶积雪线（相对山高的比例，越小积雪越多） */
  snowLine: number
  lake: number
  shore: number
}

const PALETTES: Record<Season, GardenPalette> = {
  spring: {
    ground: 0xa6cd8a, groundAlt: 0x93c07b, grass: [0x9fcf83, 0x86bd70, 0xb3da98],
    canopy: [0x9bb765, 0x8eae61, 0xc0d88a], accent: 0xece4b8, flowers: [0xffffff, 0xf0a3bd, 0xf2d06b],
    pine: [0x5f9468, 0x4f8058], hill: 0x9cc58a, mountainNear: 0x9fb8a6, mountainFar: 0xb4c4cc, snowLine: 0.8, lake: 0x8fc0d6, shore: 0xd8cfae,
  },
  summer: {
    ground: 0x8fc076, groundAlt: 0x7cb266, grass: [0x86bd6f, 0x6fab5d, 0x9acb83],
    canopy: [0x5f9e58, 0x4f8c4b, 0x76b267], accent: null, flowers: [0xffffff, 0xf2c94c, 0xe98aa8],
    pine: [0x56885e, 0x47744f], hill: 0x86b874, mountainNear: 0x91ad98, mountainFar: 0xaabcc6, snowLine: 0.92, lake: 0x7fb8d4, shore: 0xd6cba5,
  },
  autumn: {
    ground: 0xbcc07c, groundAlt: 0xa9b26d, grass: [0xb4bf7a, 0xc9c17a, 0x9fb46f],
    canopy: [0xe2a24a, 0xcf7a3b, 0xefc469], accent: 0xe8792f, flowers: [0xe9ad3f, 0xd8853a, 0xf3e6c4],
    pine: [0x5b8a62, 0x4b7654], hill: 0xb7b778, mountainNear: 0xa7ad94, mountainFar: 0xbac2c4, snowLine: 0.78, lake: 0x8ab5c8, shore: 0xd9cba3,
  },
  winter: {
    ground: 0xc4ceba, groundAlt: 0xb4c0aa, grass: [0xaab89f, 0xbab595, 0x9bab92],
    canopy: null, accent: 0xc94a3e, flowers: [0xc94a3e],
    pine: [0x55836a, 0x46705a], hill: 0xb9c4b4, mountainNear: 0xb4bec0, mountainFar: 0xc9d2d8, snowLine: 0.5, lake: 0xa9c8d6, shore: 0xd2ccbc,
  },
}

/** 枝头最后几片秋叶与最早一批春芽共用的暖褐底色。 */
const DORMANT_CANOPY = [0xb59168, 0x986f4d, 0xc5a781]
export const canopyTones = (season: Season) => PALETTES[season].canopy ?? DORMANT_CANOPY

function blendedPalette({ from, to, progress }: SeasonBlend): GardenPalette {
  const a = PALETTES[from], b = PALETTES[to]
  if (from === to) return a
  const mix = (start: number, end: number) => mixColor(start, end, progress)
  // 冬季只有一种花色，重复它以配对相邻季节的三种花色。
  const mixTones = (start: number[], end: number[]) => Array.from({ length: Math.max(start.length, end.length) },
    (_, i) => mix(start[i % start.length]!, end[i % end.length]!))
  return {
    ground: mix(a.ground, b.ground), groundAlt: mix(a.groundAlt, b.groundAlt), grass: mixTones(a.grass, b.grass),
    canopy: mixTones(canopyTones(from), canopyTones(to)),
    accent: a.accent === null || b.accent === null ? a.accent ?? b.accent : mix(a.accent, b.accent),
    flowers: mixTones(a.flowers, b.flowers), pine: [mix(a.pine[0], b.pine[0]), mix(a.pine[1], b.pine[1])],
    hill: mix(a.hill, b.hill), mountainNear: mix(a.mountainNear, b.mountainNear), mountainFar: mix(a.mountainFar, b.mountainFar),
    snowLine: a.snowLine + (b.snowLine - a.snowLine) * progress, lake: mix(a.lake, b.lake), shore: mix(a.shore, b.shore),
  }
}

/** 积雪覆盖当日的季节色，不改变树叶的生长进度。 */
export function gardenPalette(season: Season | SeasonBlend, snow: number | boolean): GardenPalette {
  const base = typeof season === 'string' ? PALETTES[season] : blendedPalette(season)
  const cover = Number(snow)
  if (!cover) return base
  return { ...base, ground: mixColor(base.ground, 0xf1f4f6, cover), groundAlt: mixColor(base.groundAlt, 0xe4eaee, cover),
    grass: base.grass.map((color, i) => mixColor(color, [0xdfe6e3, 0xcfd9d2, 0xb9c7bc][i]!, cover)),
    hill: mixColor(base.hill, 0xe8edf0, cover), snowLine: base.snowLine + (0.3 - base.snowLine) * cover, flowers: snow === true ? [] : base.flowers }
}

export interface Lighting {
  /** 光源方向（指向光源），已归一化 */
  sunDir: [number, number, number]
  sunColor: number
  sunIntensity: number
  moonIntensity: number
  nightWeight: number
  windowGlow: number
  hemiSky: number
  hemiGround: number
  hemiIntensity: number
  night: boolean
}

const SKY_LIGHT: Record<SkyKind, { sun: number; hemi: number; hemiSky: number }> = {
  clear: { sun: 2.6, hemi: 1.35, hemiSky: 0xdcecff },
  partly: { sun: 2.0, hemi: 1.5, hemiSky: 0xdde9f5 },
  overcast: { sun: 0.85, hemi: 2.0, hemiSky: 0xe4e9ee },
  fog: { sun: 0.7, hemi: 2.1, hemiSky: 0xe8ecef },
  drizzle: { sun: 0.7, hemi: 1.75, hemiSky: 0xcfd8e0 },
  rain: { sun: 0.55, hemi: 1.6, hemiSky: 0xc4ced8 },
  storm: { sun: 0.35, hemi: 1.2, hemiSky: 0x9ea9b8 },
  snow: { sun: 1.0, hemi: 2.0, hemiSky: 0xe8eef8 },
}

const normalize = (v: [number, number, number]): [number, number, number] => {
  const len = Math.hypot(...v) || 1
  return [v[0] / len, v[1] / len, v[2] / len]
}

/** 光照随天气、昼夜与主题变化；太阳从左（东）升起、向右（西）落下 */
export function lighting(state: Pick<SceneState, 'sky' | 'phase' | 'dayProgress'> & Partial<Pick<SceneState, 'horizonMinutes' | 'sunTrack'>>, dark: boolean): Lighting {
  const theme = dark ? 0.78 : 1
  const h = state.horizonMinutes ?? (state.phase === 'night' ? -60 : state.phase === 'day' ? 90 : 8)
  const light = twilightLight(h)
  const sky = SKY_LIGHT[state.sky]
  const p = state.sunTrack ?? state.dayProgress ?? (state.phase === 'dawn' ? 0 : 1)
  const sunDir = normalize([-Math.cos(Math.PI * p), Math.max(0.11, Math.sin(Math.PI * p)) * 1.3, 0.75])
  const hemi = sky.hemi * (1 - 0.15 * light.warmth)
  return {
    sunDir, sunColor: mixColor(0xfff3e2, 0xffbb89, light.warmth),
    sunIntensity: sky.sun * light.sun * (1 - 0.2 * light.warmth) * theme,
    moonIntensity: 0.55 * light.night * theme, nightWeight: light.night, windowGlow: light.windows,
    hemiSky: mixColor(mixColor(sky.hemiSky, 0xffd9c4, light.warmth), 0x34415f, light.night),
    hemiGround: mixColor(0xb5c4a2, 0x141a16, light.night),
    hemiIntensity: (hemi + (0.85 - hemi) * light.night) * theme, night: state.phase === 'night',
  }
}

export interface CameraRig { position: [number, number, number]; target: [number, number, number]; fov: number }

/** 花园取景：宽屏铺开全景，窄屏把湖、小屋与大树收在画面里 */
export function gardenRig(aspect: number): CameraRig {
  const wide = smoothRange(2.02, 3.32, aspect)
  const halfWidth = 12.65 + (Math.min(24, 10 + aspect * 3) - 12.65) * wide
  const centerX = 1.15 * (1 - wide)
  // 超宽屏向两侧展开，保留主树根部与栅栏前供小动物活动的草地。
  const halfHeight = Math.max(4.95, halfWidth / Math.max(aspect, 0.8))
  // 窄屏靠近河岸，并扩大垂直视角，避免页底进入地形网格的近端之外。
  const normalDistance = halfHeight / Math.tan(13 * Math.PI / 180)
  const nearDistance = Math.min(23, normalDistance)
  const distance = nearDistance + (normalDistance - nearDistance) * wide
  const fov = 2 * Math.atan(halfHeight / distance) * 180 / Math.PI
  const height = 3.2 + distance * 0.08
  return { position: [centerX, height, distance], target: [centerX, 2.6, -20], fov }
}

export interface CloudPlan { count: number; shade: number; scale: [number, number]; opacity: number; band: [number, number] }

/** 云量：count 为宽屏时的数量，shade 为云的颜色 */
export const CLOUD_PLAN: Record<SkyKind, CloudPlan> = {
  clear: { count: 2, shade: 0xffffff, scale: [0.7, 1.0], opacity: 0.85, band: [0.62, 0.95] },
  partly: { count: 5, shade: 0xffffff, scale: [0.8, 1.3], opacity: 0.95, band: [0.5, 0.97] },
  overcast: { count: 9, shade: 0xd9dee5, scale: [1.2, 1.9], opacity: 0.97, band: [0.45, 1.0] },
  fog: { count: 3, shade: 0xe6e9ec, scale: [1.2, 1.6], opacity: 0.6, band: [0.55, 1.0] },
  drizzle: { count: 8, shade: 0xc9d0d8, scale: [1.1, 1.8], opacity: 0.97, band: [0.45, 1.0] },
  rain: { count: 9, shade: 0xb4bcc6, scale: [1.2, 2.0], opacity: 0.95, band: [0.48, 1.0] },
  storm: { count: 10, shade: 0x9ba4b1, scale: [1.4, 2.2], opacity: 0.9, band: [0.5, 1.0] },
  snow: { count: 8, shade: 0xdde3ea, scale: [1.1, 1.8], opacity: 0.97, band: [0.45, 1.0] },
}

export function phaseTint(phase: DayPhase): number {
  return phase === 'dawn' ? 0xffd2c0 : phase === 'dusk' ? 0xffc29c : phase === 'night' ? 0x8090b8 : 0xffffff
}
