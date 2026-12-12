import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { root, json, memoryStorage } from './helpers.mjs'

const require = createRequire(import.meta.url)

async function load(globals = {}) {
  const source = [
    "export * as scene from './src/services/scene.ts'",
    "export * as geometry from './src/components/scene/geometry.ts'",
    "export * as weather from './src/services/weather.ts'",
  ].join('\n')
  const result = await build({ stdin: { contents: source, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['vue', 'lunar-javascript'], logLevel: 'silent' })
  const module = { exports: {} }
  vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require, console, AbortSignal, Response, setTimeout, clearTimeout, ...globals })
  return module.exports
}

const day = (overrides = {}) => ({ date: '2026-10-07', dayOfWeek: '今天', isToday: true, isPast: false, weatherCode: 0, weatherText: '晴朗', iconName: 'Sun', tempMax: 24, tempMin: 14, apparentTempMax: 24, apparentTempMin: 14, precipProb: 0, dataSource: 'live', ...overrides })

test('Weather codes map to sky scenes, including freezing rain and snow showers', async () => {
  const { scene } = await load()
  const expected = { 0: 'clear', 1: 'clear', 2: 'partly', 3: 'overcast', 45: 'fog', 53: 'drizzle', 63: 'rain', 66: 'rain', 81: 'rain', 73: 'snow', 85: 'snow', 95: 'storm', 99: 'storm' }
  for (const [code, sky] of Object.entries(expected)) assert.equal(scene.skyFromWeatherCode(Number(code)), sky, `code ${code}`)
  assert.deepEqual([10, 25, 45].map(scene.windLevel), [0, 1, 2])
})

test('Day and night follow the city’s own sunrise and sunset, not the browser clock', async () => {
  const { scene } = await load()
  const paris = day({ sunrise: '2026-10-07T07:58', sunset: '2026-10-07T19:15', utcOffsetSeconds: 7200 })
  const at = (h, m = 0) => new Date(Date.UTC(2026, 9, 7, h, m))
  assert.equal(scene.dayPhase(at(11, 30), paris).phase, 'day')
  assert.ok(scene.dayPhase(at(11, 36), paris).altitude > 0.99)
  assert.equal(scene.dayPhase(at(5, 50), paris).phase, 'dawn')
  assert.equal(scene.dayPhase(at(17, 0), paris).phase, 'dusk')
  assert.equal(scene.dayPhase(at(20, 0), paris).phase, 'night')
  assert.equal(scene.dayPhase(at(3, 0), paris).phase, 'night')
})

test('Fresh observations drive the scene; stale observations and demo data fall back', async () => {
  const { scene } = await load()
  const now = new Date()
  const fresh = scene.deriveScene(now, day({ weatherCode: 0, current: { weatherCode: 61, windSpeed: 45, fetchedAt: Date.now() } }))
  assert.equal(fresh.sky, 'rain')
  assert.equal(fresh.wind, 2)
  assert.equal(fresh.warm, false)
  const stale = scene.deriveScene(now, day({ weatherCode: 0, current: { weatherCode: 95, windSpeed: 60, fetchedAt: Date.now() - 4 * 3600 * 1000 } }))
  assert.equal(stale.sky, 'clear')
  assert.equal(stale.wind, 0)
  const demo = scene.deriveScene(now, day({ weatherCode: 95, dataSource: 'demo' }))
  assert.equal(demo.live, false)
  assert.equal(demo.sky, 'partly')
  assert.equal(scene.deriveScene(now, day({ weatherCode: 95 })).wind, 1, 'thunderstorms always bring at least a breeze')
})

test('Twilight keeps its colours but cannot draw a sun below the city horizon', async () => {
  const { scene } = await load()
  // Xinyang's Open-Meteo sunrise/sunset for the reported date, in UTC+8.
  const weather = day({ sunrise: '2026-10-23T06:33', sunset: '2026-10-23T17:42', utcOffsetSeconds: 28800 })
  const stateAt = (hour, minute) => scene.deriveScene(new Date(Date.UTC(2026, 9, 23, hour - 8, minute)), weather)
  assert.equal(scene.sunAboveHorizon(stateAt(6, 20)), false, 'pre-sunrise dawn has no sun')
  assert.equal(scene.sunAboveHorizon(stateAt(6, 33)), true)
  assert.equal(scene.sunAboveHorizon(stateAt(17, 41)), true)
  const twilight = stateAt(18, 4)
  assert.equal(twilight.phase, 'dusk', 'the existing thirty-minute twilight remains')
  assert.equal(scene.sunAboveHorizon(twilight), false, 'sunset, not the later night phase, hides the sun')
  assert.equal(stateAt(18, 12).phase, 'night')
  const lateSunset = { ...weather, sunset: '2026-10-23T19:15' }
  assert.equal(scene.sunAboveHorizon(scene.deriveScene(new Date(Date.UTC(2026, 9, 23, 10, 4)), lateSunset)), true, '18:00 alone is not a sunset rule')
  for (const phase of ['dawn', 'day', 'dusk']) {
    assert.equal(scene.sunAboveHorizon({ phase, dayProgress: { dawn: 0.04, day: 0.42, dusk: 0.96 }[phase] }), true, 'explicit scene previews retain their sun')
  }
  assert.equal(scene.sunAboveHorizon({ phase: 'night', dayProgress: null }), false)
  const { readFile } = await import('node:fs/promises')
  for (const path of ['src/components/scene/SceneSky.vue', 'src/components/scene/three/sky.ts']) {
    assert.match(await readFile(`${root}/${path}`, 'utf8'), /!sunAboveHorizon\((?:s\.value|state)\)/)
  }
})

test('Seasons flip south of the equator and the moon follows the lunar day', async () => {
  const { scene } = await load()
  const october = new Date(2026, 9, 7)
  assert.equal(scene.seasonOf(october, 39.9), 'autumn')
  assert.equal(scene.seasonOf(october, -33.9), 'spring')
  const midAutumn = scene.moonPhase(new Date(2026, 8, 25, 12))
  assert.ok(midAutumn > 0.45 && midAutumn < 0.52, `mid-autumn moon should be full, got ${midAutumn}`)
  assert.ok(scene.moonPhase(october) > 0.75, 'the 27th lunar day is a waning crescent')
})

test('Twilight keeps sunlight at the correct horizon and cross-fades the windows and moonlight', async () => {
  const { env, scene } = await load3d()
  const weather = day({ utcOffsetSeconds: 28800, sunrise:'2026-12-02T06:00', sunset:'2026-12-02T18:00' })
  for (const sunset of [true, false]) {
    let previous
    for (let minute = -55; minute <= 55; minute++) {
      const now = new Date(Date.UTC(2026, 11, 2, (sunset ? 18 : 6) - 8, minute))
      const state = scene.deriveScene(now, weather)
      const light = env.lighting(state, false)
      assert.ok(sunset ? light.sunDir[0] > .65 : light.sunDir[0] < -.65)
      if (previous) {
        assert.ok(Math.abs(light.sunDir[1] - previous.sunDir[1]) < .015)
        assert.ok(Math.abs(light.sunIntensity - previous.sunIntensity) < .10)
        assert.ok(sunset ? light.windowGlow >= previous.windowGlow : light.windowGlow <= previous.windowGlow)
        assert.ok(sunset ? light.moonIntensity >= previous.moonIntensity : light.moonIntensity <= previous.moonIntensity)
      }
      if ((sunset ? minute : -minute) >= 36) assert.equal(light.sunIntensity, 0)
      previous = light
    }
  }
})

test('The garden camera changes continuously across narrow and wide screens', async () => {
  const { env } = await load3d()
  for (const height of [260, 340]) {
    let previous = env.gardenRig(320 / height)
    for (let width = 321; width <= 1920; width++) {
      const rig = env.gardenRig(width / height)
      assert.ok(Math.abs(rig.position[0] - previous.position[0]) < .009)
      assert.ok(Math.abs(rig.position[2] - previous.position[2]) < .12)
      assert.ok(Math.abs(rig.fov - previous.fov) < .25)
      previous = rig
    }
  }
})

test('Hourly rainfall and snow leave local traces that dry or thaw without using future precipitation', async () => {
  const { scene } = await load()
  const y = '2026-12-01', t = '2026-12-02'
  const dates = (code, temp, amount) => [day({ date:y, utcOffsetSeconds:28800, hours:[{ time:y+'T23:00', temp, code, precip:amount }] }),
    day({date:t, utcOffsetSeconds:28800, tempMin:temp-1, tempMax:temp+1, hours:[{time:t+'T08:00', temp, code:75, precip:18}]})]
  const surfaceAt = (hour, rows) => scene.deriveScene(new Date(Date.UTC(2026,11,2,hour-8,1)),rows[1],32,rows).surface
  const rain=dates(63,9,2), snow=dates(75,2,3), warmSnow=dates(75,10,3)
  assert.ok(surfaceAt(0,rain).wetness > surfaceAt(2,rain).wetness && surfaceAt(2,rain).wetness > 0)
  const early=surfaceAt(0,snow), later=surfaceAt(3,snow)
  assert.ok(early.snow > later.snow && later.shelteredSnow > later.snow && later.snow > 0)
  assert.ok(surfaceAt(3,warmSnow).snow < later.snow)
  assert.equal(surfaceAt(6,rain).snow,0)
  assert.equal(surfaceAt(0, dates(75,1,9).map(row=>({...row,dataSource:'demo'}))).snow,0)
})

test('Weather bearings drive downwind movement and calm winds have no directional drift', async () => {
  const { scene }=await load()
  const now=new Date('2026-12-02T03:30:00Z')
  const model=(dir,speed)=>scene.deriveScene(now,day({current:{weatherCode:2,windDir:dir,windSpeed:speed,fetchedAt:+now}})).airflow
  assert.ok(model(270,32).x > .65 && model(90,32).x < -.65)
  assert.ok(model(0,32).z > .65 && model(180,32).z < -.65)
  assert.equal(model(90,0).x,0); assert.equal(model(undefined,32).x,0)
  const local=day({date:'2026-12-02', utcOffsetSeconds:8*3600, hours:[{time:'2026-12-02T11:00',windSpeed:30,windDir:90,code:2,precip:0,temp:5}]})
  assert.ok(scene.deriveScene(now,local,32,[local]).airflow.x < -.6)
})

test('A shower seen between hourly samples survives refresh in the same city only', async () => {
  const now = new Date(), pad = n => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  let code = 75
  const storage = memoryStorage()
  const fetch = async () => json({ current:{weather_code:code, temperature_2m:0}, utc_offset_seconds:0,
    daily:{time:[date],weathercode:[2],temperature_2m_max:[4],temperature_2m_min:[-2],apparent_temperature_max:[4],apparent_temperature_min:[-2],precipitation_probability_max:[0]} })
  const city = {name:'Garden',lat:32,lon:114}
  const {weather} = await load({localStorage:storage,fetch})
  const first = await weather.fetch7DayWeather(city)
  assert.ok(first[0].recentPrecipitation.snow > 0)
  code = 2
  const refreshed = await weather.fetch7DayWeather(city)
  assert.equal(refreshed[0].recentPrecipitation.snow, first[0].recentPrecipitation.snow)
  const nextCity = await weather.fetch7DayWeather({...city,lon:118})
  assert.equal(nextCity[0].recentPrecipitation.snow, undefined)
})

test('All four season boundaries blend over 28 local calendar days in both hemispheres', async () => {
  const { scene, env } = await load3d()
  const seasons = ['spring', 'summer', 'autumn', 'winter']
  for (const year of [2026, 2028]) {
    for (const lat of [32, -32]) {
      for (const [index, month] of [2, 5, 8, 11].entries()) {
        const incoming = seasons[(index + (lat < 0 ? 2 : 0)) % 4]
        let previous = 0
        for (let offset = -14; offset <= 14; offset++) {
          const at = hour => new Date(year, month, 1 + offset, hour)
          const blend = scene.seasonBlendOn(at(0), lat)
          const share = scene.seasonWeight(blend, incoming)
          assert.equal(share, scene.seasonWeight(scene.seasonBlendOn(at(23), lat), incoming))
          assert.ok(share >= previous && share - previous < 0.054, `gradual change at ${at(0)}`)
          if (offset === -14) assert.equal(share, 0)
          if (offset === 0) assert.equal(share, 0.5)
          if (offset === 14) assert.equal(share, 1)
          previous = share
        }
      }
    }
  }
  const today = scene.deriveScene(new Date(2026, 11, 2, 12), null)
  const leaves = 1 - scene.seasonWeight(today.seasonBlend, 'winter')
  assert.ok(leaves > 0.44 && leaves < 0.45)
  const palette = env.gardenPalette(today.seasonBlend, false)
  assert.ok(palette.canopy && palette.ground !== env.gardenPalette('autumn', false).ground && palette.ground !== env.gardenPalette('winter', false).ground)
  assert.equal(env.gardenPalette(today.seasonBlend, true).ground, 0xf1f4f6)
  assert.equal(scene.seasonWeight(scene.seasonBlendOn(new Date(2027, 0, 1)), 'winter'), 1)
})

test('Trees shed and regrow at different repeatable dates within the shared four-week window', async () => {
  const { scene, geometry } = await load()
  const timing = (kind, seed) => geometry.treeTiming(kind, seed)
  const offsets = [timing('oak', 41), timing('oak', 59), timing('birch', 53), timing('wutong', 134)]
  assert.equal(offsets[0], timing('oak', 41))
  const cover = (date, offset) => 1 - scene.seasonWeight(geometry.treeSeason(scene.seasonBlendOn(date), offset), 'winter')
  const middle = offsets.map(t => cover(new Date(2026, 11, 1), t))
  assert.ok(Math.max(...middle) - Math.min(...middle) > 0.25)
  for (const t of offsets) {
    let previous = 1
    for (let day = -14; day <= 14; day++) {
      const next = cover(new Date(2026, 11, 1 + day), t)
      assert.ok(next <= previous && previous - next < 0.10)
      previous = next
    }
    assert.equal(cover(new Date(2026, 10, 17), t), 1)
    assert.equal(previous, 0)
    assert.equal(cover(new Date(2027, 2, 15), t), 1)
  }
  const litter = date => geometry.litterCover(scene.seasonBlendOn(date))
  assert.ok(litter(new Date(2026, 11, 2)) > litter(new Date(2026, 10, 17)))
  assert.ok(litter(new Date(2026, 11, 2)) > litter(new Date(2026, 11, 15)))
  assert.ok(litter(new Date(2026, 11, 15)) > 0)
  assert.equal(litter(new Date(2027, 4, 1)), 0)
})

test('River ice uses only consecutive city dates with real temperatures and melts in a warm spell', async () => {
  const { scene } = await load()
  const instant = new Date(Date.UTC(2026, 11, 31, 18)) // Jan 1 in UTC+8
  const dates = ['2026-12-30', '2026-12-31', '2027-01-01']
  const weather = (means, source = 'live') => means.map((mean, i) => day({ date: dates[i], tempMin: mean - 2, tempMax: mean + 2, dataSource: source, utcOffsetSeconds: 28800 }))
  const ice = days => scene.riverIceOn(instant, days, 28800)
  assert.equal(ice(weather([4, 3, -8])), 0)
  const banks = ice(weather([4, -3, -5]))
  assert.ok(banks > 0 && banks < 0.5)
  assert.equal(ice(weather([-8, -9, -10], 'cached')), 1)
  assert.equal(ice(weather([-8, -8, 9])), 0)
  assert.equal(ice(weather([-8, -8, -8], 'demo')), 0)
  assert.equal(ice([]), 0)
  const days = weather([-8, -9, -10]); const tomorrow = day({ date: '2027-01-02', tempMin: -30, tempMax: -20 })
  assert.equal(ice([tomorrow, days[2], days[0]]), 0)
  for (const bad of [{ tempMin: null }, { tempMax: NaN }, { tempMin: 4, tempMax: -2 }, { temperatureRangeMissing: true }]) {
    assert.equal(ice([days[0], days[1], { ...days[2], ...bad }]), 0)
  }
  assert.equal(scene.deriveScene(instant, days[1], 32, days).riverIce, 1)
})

test('Chimney smoke follows the hour before each meal in city time, including across UTC midnight', async () => {
  const { scene } = await load()
  for (const offset of [-5 * 3600, 0, 8 * 3600]) {
    const city = day({ utcOffsetSeconds: offset })
    const cooksAt = (h, m) => scene.deriveScene(new Date(Date.UTC(2026, 11, 2, h, m) - offset * 1000), city).cooking
    for (const meal of [7, 12, 18]) {
      assert.equal(cooksAt(meal - 2, 59), false)
      assert.equal(cooksAt(meal - 1, 0), true)
      assert.equal(cooksAt(meal - 1, 59), true)
      assert.equal(cooksAt(meal, 0), false)
    }
    assert.equal(cooksAt(23, 30), false)
  }
  assert.equal(scene.deriveScene(new Date(2026, 6, 2, 11, 30), null).cooking, true)
  assert.equal(scene.deriveScene(new Date(2026, 11, 2, 15), day({ weatherCode: 75 })).cooking, false)
})

test('Occasional events only appear where they make sense', async () => {
  const { scene } = await load()
  const base = { phase: 'day', season: 'autumn', wind: 0, moon: 0.5, altitude: 0.8, warm: true, live: true }
  const storm = scene.sceneEventsFor({ ...base, sky: 'storm', wind: 1 })
  assert.ok(storm.includes('lightning') && !storm.includes('birds') && !storm.includes('rabbit'))
  const rain = scene.sceneEventsFor({ ...base, sky: 'rain' })
  assert.ok(rain.includes('frog') && rain.includes('swallow') && !rain.includes('perch'))
  const clearNight = scene.sceneEventsFor({ ...base, sky: 'clear', phase: 'night' })
  assert.ok(clearNight.includes('meteor') && clearNight.includes('hedgehog') && !clearNight.includes('birds'))
  assert.equal(scene.pickSceneEvent({ ...base, sky: 'clear' }, () => 0), 'birds')
  assert.ok(scene.sceneEventsFor({ ...base, sky: 'clear' }).includes('squirrel'))
  assert.ok(!scene.sceneEventsFor({ ...base, sky: 'clear', wind: 2 }).includes('perch'), 'no perched bird in a gale')
  // 天幕只有天象：流星与闪电；鸟兽与落叶都在页底花园
  assert.deepEqual([...scene.SKY_EVENTS].sort(), ['lightning', 'meteor'])
})

test('The sun sits in the open sky between greeting and date card; phones get a small corner sun', async () => {
  const { geometry } = await load()
  const desktop = {
    width: 1440, height: 2900, shellLeft: 160, shellRight: 1280,
    hero: { x: 160, y: 80, w: 1120, h: 214 }, textRight: 600,
    dateCard: { x: 950, y: 110, w: 330, h: 150 }, contentTop: 294, gardenHeight: 212,
  }
  assert.equal(geometry.isWrapped(desktop), false)
  const sun = geometry.sunAnchor(desktop)
  assert.ok(sun.x - sun.r > desktop.textRight && sun.x + sun.r < desktop.dateCard.x, 'the sun never overlaps the greeting or the date card')
  assert.ok(sun.top + sun.travel + sun.r < desktop.contentTop, 'even at dusk the sun stays above the cards')

  const phone = { ...desktop, width: 375, shellLeft: 18, shellRight: 357, textRight: 300, dateCard: { x: 18, y: 260, w: 339, h: 150 }, hero: { x: 18, y: 80, w: 339, h: 354 }, contentTop: 434 }
  assert.equal(geometry.isWrapped(phone), true)
  const phoneSun = geometry.sunAnchor(phone)
  assert.ok(phoneSun.x + phoneSun.r <= phone.shellRight && phoneSun.r < 20)
})

test('The garden keeps its trees, fence and puddle apart and inside the page', async () => {
  const { geometry } = await load()
  for (const [width, height] of [[1440, 212], [1920, 212], [768, 212], [390, 176], [320, 176]]) {
    const g = geometry.gardenLayout(width, height)
    const oakHalf = (geometry.OAK_SIZE / 2) * g.scale * geometry.MAIN_TREE_SCALE * 0.85
    const pineHalf = (geometry.PINE_SIZE.w / 2) * g.scale
    assert.equal(g.ridge, height - 46)
    assert.ok(g.pine.x - pineHalf >= 0 && g.oak.x + oakHalf <= width + 4, `${width}: trees stay on the page`)
    assert.ok(g.pine.x + pineHalf < g.fence.x, `${width}: the pine stands clear of the fence`)
    assert.ok(g.tall[g.tall.length - 1] < g.puddle.x - g.puddle.rx, `${width}: tall plants stay clear of the puddle`)
    assert.ok(g.frogX + 20 < g.oak.x - 8 && (g.frogX + 20 < g.puddle.x - g.puddle.rx || g.frogX > g.puddle.x + g.puddle.rx), `${width}: the frog sits beside the puddle, not in it or under the trunk`)
    assert.ok(g.puddle.x + g.puddle.rx < g.oak.x - oakHalf * 0.4, `${width}: the puddle is not under the big tree`)
    assert.ok(g.perch.y < g.oak.base && g.perch.x < g.oak.x, `${width}: the perch is on the left branch of the big tree`)
    if (g.sapling) {
      const saplingHalf = (geometry.OAK_SIZE / 2) * g.scale * 0.85 * geometry.SAPLING_SCALE
      assert.ok(g.sapling.x - saplingHalf > g.puddle.x + g.puddle.rx && g.sapling.x + saplingHalf < g.oak.x - oakHalf, `${width}: the sapling has its own space`)
    }
    assert.equal(g.narrow, width < 600)
  }
})

test('Weather fetch keeps sunrise, sunset, the city offset and today’s observation', async () => {
  const pad = n => String(n).padStart(2, '0')
  const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const dates = Array.from({ length: 18 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() + i - 2); return key(d) })
  let requested = ''
  const fetch = async url => {
    requested = url
    return json({
      utc_offset_seconds: 28800,
      current: { weather_code: 85, wind_speed_10m: 22.4 },
      daily: {
        time: dates,
        weathercode: dates.map((_, i) => (i === 3 ? 66 : 2)),
        temperature_2m_max: dates.map((_, i) => i === 0 ? null : 20), temperature_2m_min: dates.map(() => 10),
        apparent_temperature_max: dates.map(() => 20), apparent_temperature_min: dates.map(() => 10),
        precipitation_probability_max: dates.map(() => 10), uv_index_max: dates.map(() => 3),
        sunrise: dates.map(d => `${d}T06:10`), sunset: dates.map(d => `${d}T17:48`),
      },
    })
  }
  const { weather } = await load({ fetch, localStorage: memoryStorage() })
  const list = await weather.fetch7DayWeather({ name: '北京', province: '北京', lat: 39.9, lon: 116.4 })
  assert.match(requested, /past_days=2&forecast_days=16/)
  assert.equal(list.length, 18)
  assert.equal(list[0].temperatureRangeMissing, true)
  assert.equal(list[1].temperatureRangeMissing, false)
  assert.match(requested, /current=weather_code,[^&]*wind_speed_10m/)
  assert.match(requested, /sunrise,sunset/)
  const today = list.find(d => d.isToday)
  assert.equal(today.current.weatherCode, 85)
  assert.equal(today.current.windSpeed, 22.4)
  assert.equal(today.utcOffsetSeconds, 28800)
  assert.equal(today.sunrise, `${today.date}T06:10`)
  assert.equal(list.filter(d => d.current).length, 1, 'only today carries an observation')
  assert.equal(list[3].weatherText, '冻雨')
  assert.equal(weather.getWeatherMeta(85).text, '阵雪')
  assert.equal(weather.getWeatherMeta(81).icon, 'CloudRain')
})

test('Offline demo covers the same eighteen dates without fabricating cached observations', async () => {
  const { weather } = await load({ fetch: async () => { throw new Error('offline') }, localStorage: memoryStorage(), console: { ...console, warn() {} } })
  const list = await weather.fetch7DayWeather({ name: '北京', province: '北京', lat: 39.9, lon: 116.4 })
  assert.equal(list.length, 18)
  assert.equal(list.filter(day => day.isPast).length, 2)
  assert.equal(list.filter(day => day.isToday).length, 1)
  assert.equal(list.filter(day => !day.isPast && !day.isToday).length, 15)
  assert.ok(list.every(day => day.dataSource === 'demo'))
})

test('3D environment: day progress drives the sun side, seasons drive colours, and the camera frames every screen', async () => {
  const { scene, env } = await load3d()
  const paris = { date: '2026-10-07', isToday: true, isPast: false, weatherCode: 0, tempMax: 20, tempMin: 10, apparentTempMax: 20, apparentTempMin: 10, precipProb: 0, dataSource: 'live', sunrise: '2026-10-07T08:00', sunset: '2026-10-07T20:00', utcOffsetSeconds: 0 }
  const morning = scene.dayPhase(new Date(Date.UTC(2026, 9, 7, 9, 0)), paris)
  const evening = scene.dayPhase(new Date(Date.UTC(2026, 9, 7, 19, 0)), paris)
  assert.ok(Math.abs(morning.progress - 1 / 12) < 1e-6 && Math.abs(evening.progress - 11 / 12) < 1e-6)
  assert.equal(scene.dayPhase(new Date(Date.UTC(2026, 9, 7, 23, 0)), paris).progress, null)
  // 上午光从左（东）来，傍晚从右（西）来；夜里是偏蓝的月光
  const am = env.lighting({ sky: 'clear', phase: 'day', dayProgress: morning.progress }, false)
  const pm = env.lighting({ sky: 'clear', phase: 'dusk', dayProgress: evening.progress }, false)
  assert.ok(am.sunDir[0] < -0.5 && pm.sunDir[0] > 0.5)
  assert.ok(env.lighting({ sky: 'storm', phase: 'day', dayProgress: 0.5 }, false).sunIntensity < am.sunIntensity / 4)
  assert.equal(env.lighting({ sky: 'clear', phase: 'night', dayProgress: null }, false).night, true)
  assert.ok(env.lighting({ sky: 'clear', phase: 'day', dayProgress: 0.5 }, true).sunIntensity < env.lighting({ sky: 'clear', phase: 'day', dayProgress: 0.5 }, false).sunIntensity)
  // 冬天树冠落尽，雪天地面变白
  assert.equal(env.gardenPalette('winter', false).canopy, null)
  assert.equal(env.gardenPalette('autumn', true).ground, 0xf1f4f6)
  assert.ok(env.gardenPalette('summer', false).canopy.length === 3)
  // 宽屏把 ±24 的全景收进画面；手机把湖、木屋与大树（x ≈ -10 ~ 13）收进画面
  for (const [aspect, left, right] of [[4.8, -22, 22], [1.7, -9.5, 12.5], [2.7, -14, 14]]) {
    const rig = env.gardenRig(aspect)
    const tan = Math.tan((rig.fov / 2) * Math.PI / 180) * aspect
    const halfWidthAtZ0 = rig.position[2] * tan
    assert.ok(rig.position[0] - halfWidthAtZ0 <= left && rig.position[0] + halfWidthAtZ0 >= right, `aspect ${aspect} frames ${left}..${right}`)
  }
  assert.ok(scene.sceneEventsFor({ sky: 'clear', phase: 'day', season: 'summer', wind: 0, moon: 0.5, altitude: 0.8, dayProgress: 0.5, warm: true, live: true }).includes('fish'))
  const winterDay = { sky: 'clear', phase: 'day', season: 'winter', wind: 0, moon: 0.5, altitude: 0.8, dayProgress: 0.5, warm: false, live: true }
  assert.ok(scene.sceneEventsFor({ ...winterDay, riverIce: 0 }).includes('fish'), 'fish can use open water in a mild winter')
  assert.ok(!scene.sceneEventsFor({ ...winterDay, riverIce: 1 }).includes('fish'), 'fish cannot jump through ice')
})

test('The nearest strip of garden terrain fills the lower edge of narrow viewports', async () => {
  const { env } = await load3d()
  for (const width of [320, 390, 600]) {
    const { position, target, fov } = env.gardenRig(width / 260)
    const pitch = Math.atan2(position[1] - target[1], position[2] - target[2])
    const bottomAngle = pitch + fov * Math.PI / 360
    const groundZ = position[2] - position[1] / Math.tan(bottomAngle)
    assert.ok(groundZ < 14, `the foreground grid ends at z=14 at width ${width}`)
  }
})

async function load3d() {
  const source = "export * as scene from './src/services/scene.ts'\nexport * as env from './src/components/scene/three/environment.ts'"
  const result = await build({ stdin: { contents: source, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['vue', 'lunar-javascript'], logLevel: 'silent' })
  const module = { exports: {} }
  vm.runInNewContext(result.outputFiles[0].text, { module, exports: module.exports, require, console })
  return module.exports
}
