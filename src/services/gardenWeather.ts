import type { CurrentWeather, WeatherDay } from '../types'
import { cityNow } from './weatherInsights'

export type SkyKind = 'clear' | 'partly' | 'overcast' | 'fog' | 'drizzle' | 'rain' | 'storm' | 'snow'
export interface SurfaceWeather { wetness: number; snow: number; shelteredSnow: number }
export interface Airflow { x: number; z: number }

export function skyFromWeatherCode(code: number): SkyKind {
  if (code <= 1) return 'clear'
  if (code === 2) return 'partly'
  if (code === 3) return 'overcast'
  if (code === 45 || code === 48) return 'fog'
  if (code >= 51 && code <= 57) return 'drizzle'
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return 'rain'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow'
  if (code >= 95) return 'storm'
  return 'partly'
}

export const isRain = (sky: SkyKind) => sky === 'rain' || sky === 'drizzle' || sky === 'storm'
export const roofSnowCover = (s: SurfaceWeather) => 0.35 * s.snow + 0.65 * s.shelteredSnow

/** 正 x 向东，正 z 朝南。天气风向是来向，场景需要去向。 */
export function downwind(speed: number, bearing?: number | null): Airflow {
  if (!Number.isFinite(speed) || speed < 1 || bearing == null || !Number.isFinite(bearing)) return { x: 0, z: 0 }
  const strength = Math.min(1, speed / 45), radians = bearing * Math.PI / 180
  return { x: -Math.sin(radians) * strength, z: Math.cos(radians) * strength }
}

const HOUR = 3_600_000
const LOOKBACK = 48 * HOUR
const clamp = (n: number) => Math.max(0, Math.min(1, n))

/** API 的小时记录使用城市的墙上时间，按与日出、日落相同的偏移对齐。 */
function localStamp(iso: string): number {
  return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), +iso.slice(11, 13), +iso.slice(14, 16))
}

export function recentPrecipitation(previous: WeatherDay['recentPrecipitation'], current: CurrentWeather, offset?: number): NonNullable<WeatherDay['recentPrecipitation']> {
  const recent: NonNullable<WeatherDay['recentPrecipitation']> = {}
  for (const key of ['rain', 'snow'] as const) {
    const at = previous?.[key]
    if (typeof at === 'number' && at <= current.fetchedAt && at > current.fetchedAt - LOOKBACK) recent[key] = at
  }
  const sky = skyFromWeatherCode(current.weatherCode)
  const reported = current.time && typeof offset === 'number' ? localStamp(current.time) - offset * 1000 : current.fetchedAt
  const at = Number.isFinite(reported) ? Math.min(reported, current.fetchedAt) : current.fetchedAt
  if (at > current.fetchedAt - LOOKBACK) {
    if (sky === 'snow') recent.snow = Math.max(recent.snow ?? 0, at)
    else if (isRain(sky)) recent.rain = Math.max(recent.rain ?? 0, at)
  }
  return recent
}

/** 按时间顺序重放过去的逐时降水。暴露处先干、先融，树荫和屋面保留积雪久一些。 */
export function groundConditions(now: Date, weather: WeatherDay | null | undefined, days: readonly WeatherDay[], sky: SkyKind): SurfaceWeather {
  const surface = { wetness: 0, snow: 0, shelteredSnow: 0 }
  if (!weather || weather.dataSource === 'demo') {
    return { wetness: isRain(sky) ? 0.88 : 0, snow: sky === 'snow' ? 0.75 : 0, shelteredSnow: sky === 'snow' ? 0.84 : 0 }
  }
  const clock = cityNow(weather.utcOffsetSeconds, now)
  const end = localStamp(clock), start = end - LOOKBACK
  const earliest = new Date(start).toISOString().slice(0, 16)
  type Sample = { time: number; sky: SkyKind; amount: number; temp?: number; observation?: boolean }
  const samples: Sample[] = []
  for (const day of days.length ? days : [weather]) {
    if (day.dataSource === 'demo' || day.date < earliest.slice(0, 10) || day.date > clock.slice(0, 10)) continue
    for (const h of day.hours ?? []) {
      if (h.time < earliest || h.time > clock) continue
      samples.push({ time: localStamp(h.time), sky: skyFromWeatherCode(h.code), amount: Math.max(0, h.precip || 0), temp: h.temp })
    }
  }
  for (const kind of ['rain', 'snow'] as const) {
    const at = weather.recentPrecipitation?.[kind]
    if (typeof at === 'number' && at <= now.getTime() && at > now.getTime() - LOOKBACK) {
      samples.push({ time: end - (now.getTime() - at), sky: kind, amount: 0, observation: true })
    }
  }
  // 当前实况只设一个下限，同一场降水的实况与小时累计不会重复相加。
  samples.push({ time: end, sky, amount: 0, observation: true,
    temp: weather.current && Math.abs(now.getTime() - weather.current.fetchedAt) < 3 * HOUR ? weather.current.temp : undefined })
  samples.sort((a, b) => a.time - b.time)
  let last = start, temp = weather.current?.temp ?? ((weather.tempMin + weather.tempMax) / 2)
  if (!Number.isFinite(temp)) temp = 4
  for (const sample of samples) {
    const dt = Math.max(0, (sample.time - last) / HOUR)
    const nextTemp = sample.temp !== undefined && Number.isFinite(sample.temp) ? sample.temp : temp
    const warmth = Math.max(0, (temp + nextTemp) / 2)
    const oldSnow = surface.snow
    surface.snow = Math.max(0, oldSnow - dt * (0.034 + warmth * 0.042))
    surface.shelteredSnow = Math.max(0, surface.shelteredSnow - dt * (0.022 + warmth * 0.017))
    surface.wetness = clamp(surface.wetness * Math.exp(-dt * (0.23 + warmth * 0.036)) + (oldSnow - surface.snow) * 0.40)
    if (sample.sky === 'snow') {
      const add = Math.min(1, sample.amount * 0.48)
      surface.snow = sample.observation ? Math.max(surface.snow, 0.75) : clamp(surface.snow + add)
      surface.shelteredSnow = sample.observation ? Math.max(surface.shelteredSnow, 0.84) : clamp(surface.shelteredSnow + add)
    } else if (sample.amount > 0 || isRain(sample.sky)) {
      surface.wetness = sample.observation ? Math.max(surface.wetness, sample.sky === 'drizzle' ? 0.46 : 0.88) : clamp(surface.wetness + sample.amount * 0.72)
    }
    last = sample.time
    temp = nextTemp
  }
  return surface
}
