import { Solar } from 'lunar-javascript'
import type { WeatherDay } from '../types'
import { downwind, groundConditions, skyFromWeatherCode, type Airflow, type SkyKind, type SurfaceWeather } from './gardenWeather'
import { cityNow } from './weatherInsights'

/** 天幕：由天气代码归并出的几类画面 */
export { skyFromWeatherCode, type SkyKind } from './gardenWeather'
export type DayPhase = 'dawn' | 'day' | 'dusk' | 'night'
export type Season = 'spring' | 'summer' | 'autumn' | 'winter'
export interface SeasonBlend { from: Season; to: Season; progress: number }
export type SceneEvent = 'birds' | 'swallow' | 'meteor' | 'leaf' | 'perch' | 'rabbit' | 'hedgehog' | 'frog' | 'squirrel' | 'fish' | 'lightning'

/** 天幕里只有天象与气象；其余小事件都发生在页底花园 */
export const SKY_EVENTS: ReadonlySet<SceneEvent> = new Set<SceneEvent>(['meteor', 'lightning'])

export interface SceneState {
  sky: SkyKind
  phase: DayPhase
  season: Season
  seasonBlend: SeasonBlend
  /** 河面从两岸向中央结冰的比例。 */
  riverIce: number
  /** 0 微风，1 和风（4–5 级），2 强风（6 级以上） */
  wind: 0 | 1 | 2
  airflow: Airflow
  surface: SurfaceWeather
  /** 距离最近一次日出或日落的分钟数。太阳在地平线上方时为正。 */
  horizonMinutes: number
  /** 日出前取 0，日落后取 1，为余光保留正确方位。 */
  sunTrack: number
  /** 月相：0 朔 → 0.5 望 → 1 */
  moon: number
  /** 太阳或月亮离地平线的高度，0–1 */
  altitude: number
  /** 白昼进度：日出 0 → 日落 1；夜里为 null（用于 3D 花园的光照方向） */
  dayProgress: number | null
  /** 夜晚是否暖到会有萤火虫 */
  warm: boolean
  /** 当地早餐、午餐或晚餐前的一小时。 */
  cooking: boolean
  /** 是否来自真实天气（否则为中性的默认画面） */
  live: boolean
}

/** 实况超过这个时长就退回到当天的天气代码 */
const CURRENT_MAX_AGE = 3 * 60 * 60 * 1000
const MEAL_HOURS = [7, 12, 18]
export const SWIMMING_ICE_LIMIT = 0.82
export const LILY_PAD_ICE_LIMIT = 0.58

export function smoothRange(low: number, high: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - low) / (high - low)))
  return t * t * (3 - 2 * t)
}

export function twilightLight(minutes: number) {
  return { sun: smoothRange(-35, 18, minutes), night: 1 - smoothRange(-42, 0, minutes),
    warmth: 1 - smoothRange(1, 60, minutes), windows: 1 - smoothRange(-30, 38, minutes) }
}

export function windLevel(kmh: number): 0 | 1 | 2 {
  return kmh >= 39 ? 2 : kmh >= 20 ? 1 : 0
}

function minutesOf(iso?: string): number | null {
  const match = iso?.match(/T(\d{2}):(\d{2})/)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

/** 城市当地的“一天中的第几分钟”；没有偏移信息时按浏览器本地时间 */
function localMinutes(now: Date, offsetSeconds?: number): number {
  if (typeof offsetSeconds !== 'number') return now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60
  const minutes = now.getTime() / 60000 + offsetSeconds / 60
  return ((minutes % 1440) + 1440) % 1440
}

export function dayPhase(now: Date, weather?: WeatherDay | null) {
  const hasSun = typeof weather?.utcOffsetSeconds === 'number'
  const sunrise = (hasSun ? minutesOf(weather?.sunrise) : null) ?? 6 * 60
  const sunset = (hasSun ? minutesOf(weather?.sunset) : null) ?? 18 * 60
  const t = localMinutes(now, hasSun ? weather?.utcOffsetSeconds : undefined)
  const dayLength = Math.max(60, sunset - sunrise)

  let phase: DayPhase
  if (t < sunrise - 30 || t >= sunset + 30) phase = 'night'
  else if (t < sunrise + 45) phase = 'dawn'
  else if (t < sunset - 45) phase = 'day'
  else phase = 'dusk'

  let altitude: number
  let progress: number | null = null
  if (t >= sunrise && t <= sunset) {
    progress = (t - sunrise) / dayLength
    altitude = Math.sin(Math.PI * progress)
  } else {
    const nightLength = 1440 - dayLength
    const sinceSunset = (t - sunset + 1440) % 1440
    altitude = Math.sin(Math.PI * Math.min(1, sinceSunset / nightLength))
  }
  return { phase, altitude: Math.max(0, Math.min(1, altitude)), progress,
    horizonMinutes: Math.min(t - sunrise, sunset - t), sunTrack: Math.max(0, Math.min(1, (t - sunrise) / dayLength)) }
}

const MONTH_SEASONS: Season[] = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter']
const TRANSITION_HALF_DAYS = 14

function seasonInMonth(month: number, lat: number): Season {
  return MONTH_SEASONS[(month + (lat < 0 ? 6 : 0)) % 12]!
}

export function seasonOf(date: Date, lat = 30): Season {
  return seasonInMonth(date.getMonth(), lat)
}

export function fullSeason(season: Season): SeasonBlend {
  return { from: season, to: season, progress: 0 }
}

/** 以当地日历上的换季日为中点，两侧各过渡两周。只用年月日，刷新和夏令时都不改变当天的画面。 */
export function seasonBlendOn(date: Date, lat = 30): SeasonBlend {
  const year = date.getFullYear(), month = date.getMonth()
  const boundaryMonth = month - month % 3 + 2 // 三月、六月、九月或十二月
  const days = (Date.UTC(year, month, date.getDate()) - Date.UTC(year, boundaryMonth, 1)) / 86_400_000
  if (Math.abs(days) >= TRANSITION_HALF_DAYS) return fullSeason(seasonInMonth(month, lat))
  const t = (days + TRANSITION_HALF_DAYS) / (2 * TRANSITION_HALF_DAYS)
  return { from: seasonInMonth(boundaryMonth - 1, lat), to: seasonInMonth(boundaryMonth, lat), progress: t * t * (3 - 2 * t) }
}

export function seasonWeight(blend: SeasonBlend, season: Season): number {
  return (blend.from === season ? 1 - blend.progress : 0) + (blend.to === season ? blend.progress : 0)
}

export function sameSeasonBlend(a: SeasonBlend | undefined, b: SeasonBlend): boolean {
  return a?.from === b.from && a.to === b.to && a.progress === b.progress
}

/** 暮光配色可以延续到日落后；太阳本身只在日出至日落之间显示。 */
export function sunAboveHorizon(state: Pick<SceneState, 'phase' | 'dayProgress'>): boolean {
  return state.phase !== 'night' && state.dayProgress !== null
}

/** 由农历日推算月相，初一为朔、十五前后为望 */
export function moonPhase(date: Date): number {
  try {
    const lunarDay = Solar.fromDate(date).getLunar().getDay()
    return Math.max(0, Math.min(1, (lunarDay - 0.5) / 29.53))
  } catch {
    return 0.5
  }
}

/** 用城市过去两天和当天的气温估计岸冰外观，只累计相邻的寒冷日。 */
export function riverIceOn(now: Date, days: readonly WeatherDay[], utcOffset?: number): number {
  if (!days.length) return 0
  const dayMs = 86_400_000
  const midnight = typeof utcOffset === 'number' && Number.isFinite(utcOffset)
    ? Math.floor((now.getTime() + utcOffset * 1000) / dayMs) * dayMs
    : Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  let ice = 0, previousCold = 0
  for (let back = 2; back >= 0; back--) {
    const date = new Date(midnight - back * dayMs).toISOString().slice(0, 10)
    const day = days.find(entry => entry.date === date)
    if (!day || day.dataSource === 'demo' || day.temperatureRangeMissing || !Number.isFinite(day.tempMin) || !Number.isFinite(day.tempMax) || day.tempMin > day.tempMax) {
      ice = 0
      previousCold = 0
      continue
    }
    const mean = (day.tempMin + day.tempMax) / 2
    const cold = Math.max(0, -mean)
    if (cold > 0 && previousCold > 0) ice += Math.min(0.5, Math.min(previousCold, cold) / 14)
    if (mean >= 0) ice = Math.max(0, ice - (1 + mean) / 10)
    previousCold = cold
  }
  return ice
}

export function deriveScene(now: Date, weather: WeatherDay | null | undefined, lat = 30, days: readonly WeatherDay[] = [], previewSky?: SkyKind): SceneState {
  const offset = weather?.utcOffsetSeconds ?? days.find(d => d.utcOffsetSeconds !== undefined)?.utcOffsetSeconds
  const clockHour = cityNow(offset, now).slice(0, 13)
  const localDay = days.find(d => d.date === clockHour.slice(0, 10)) ?? weather
  const live = Boolean(localDay && localDay.dataSource !== 'demo')
  const latest = weather?.current ?? localDay?.current
  const current = live && latest && Math.abs(now.getTime() - latest.fetchedAt) < CURRENT_MAX_AGE ? latest : undefined
  const hour = live ? localDay?.hours?.find(h => h.time.slice(0, 13) === clockHour) : undefined
  const sky = previewSky ?? (live ? skyFromWeatherCode(current?.weatherCode ?? hour?.code ?? localDay!.weatherCode) : 'partly')
  const speed = current?.windSpeed ?? hour?.windSpeed ?? 0
  const airflow = downwind(speed, current?.windDir ?? hour?.windDir ?? localDay?.windDirDominant)
  const baseWind = windLevel(speed)
  const wind = (sky === 'storm' ? Math.max(baseWind, 1) : baseWind) as 0 | 1 | 2
  const { phase, altitude, progress, horizonMinutes, sunTrack } = dayPhase(now, live ? localDay : null)
  const season = seasonOf(now, lat)
  const minutes = localMinutes(now, offset)
  const cooking = MEAL_HOURS.some(hour => minutes >= (hour - 1) * 60 && minutes < hour * 60)
  const wet = sky === 'drizzle' || sky === 'rain' || sky === 'storm' || sky === 'snow'
  const warm = season !== 'winter' && !wet && (live ? localDay!.tempMax >= 20 : season === 'summer')
  const riverIce = riverIceOn(now, days, offset)
  const surface = groundConditions(now, weather ?? localDay, days, sky)
  return { sky, phase, season, seasonBlend: seasonBlendOn(now, lat), riverIce, wind, airflow, surface, horizonMinutes, sunTrack, moon: moonPhase(now), altitude, dayProgress: progress, warm, cooking, live }
}

export const SCENE_EVENT_DURATION: Record<SceneEvent, number> = {
  birds: 18000,
  swallow: 7000,
  meteor: 1800,
  leaf: 10000,
  perch: 2600,
  rabbit: 11000,
  hedgehog: 24000,
  frog: 2400,
  squirrel: 7000,
  fish: 2000,
  lightning: 900,
}

/** 当前画面里说得通的偶发小事件 */
export function sceneEventsFor(state: SceneState): SceneEvent[] {
  const { sky, phase, season, wind } = state
  const blend = state.seasonBlend ?? fullSeason(season)
  const winter = seasonWeight(blend, 'winter')
  const lit = phase !== 'night'
  const wet = sky === 'drizzle' || sky === 'rain' || sky === 'storm'
  const events: SceneEvent[] = []
  if (lit && (sky === 'clear' || sky === 'partly' || sky === 'overcast') && wind < 2) events.push('birds')
  if (lit && (sky === 'drizzle' || sky === 'rain')) events.push('swallow')
  if (!lit && (sky === 'clear' || sky === 'partly')) events.push('meteor')
  if (winter < 1 && (seasonWeight(blend, 'autumn') > 0 || seasonWeight(blend, 'spring') > 0 || wind > 0)) events.push('leaf')
  if (lit && !wet && wind < 2) events.push('perch')
  if (lit && !wet) events.push('rabbit', 'squirrel')
  if ((phase === 'night' || phase === 'dusk') && !wet && sky !== 'snow') events.push('hedgehog')
  const ice = state.riverIce ?? 0
  if (winter < 1 && ice < LILY_PAD_ICE_LIMIT && (sky === 'drizzle' || sky === 'rain')) events.push('frog')
  if (ice < SWIMMING_ICE_LIMIT && sky !== 'storm' && sky !== 'snow') events.push('fish')
  if (sky === 'storm') events.push('lightning', 'lightning')
  return events
}

export function pickSceneEvent(state: SceneState, random: () => number = Math.random): SceneEvent | null {
  const events = sceneEventsFor(state)
  return events.length ? events[Math.floor(random() * events.length)]! : null
}
