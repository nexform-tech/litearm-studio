import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TIME_DISPLAY,
  TIME_DISPLAY_STORAGE_KEY,
  formatClock,
  formatDateTime,
  formatFileStamp,
  formatZonedIso,
  commonTimeZones,
  formatZonedIsoFromNs,
  getTimeDisplayState,
  isValidTimeZone,
  normalizeTimeZone,
  setTimeDisplay,
  subscribeTimeDisplay,
  supportedTimeZones,
  systemTimeZone,
  timeZoneOffsetLabel,
  type TimeDisplaySettings,
} from './timeDisplay'

const UTC: TimeDisplaySettings = { timeZone: 'UTC', hour12: false }
const SHANGHAI: TimeDisplaySettings = { timeZone: 'Asia/Shanghai', hour12: false }
const NEW_YORK: TimeDisplaySettings = { timeZone: 'America/New_York', hour12: false }

/** 2023-11-14T22:13:20Z */
const EPOCH_MS = 1_700_000_000_000

beforeEach(() => {
  window.localStorage.clear()
  setTimeDisplay({ timeZone: null, hour12: false })
})

afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe('time zone validation', () => {
  it('accepts IANA names and canonicalises their spelling', () => {
    expect(normalizeTimeZone('Asia/Shanghai')).toBe('Asia/Shanghai')
    expect(normalizeTimeZone('  asia/shanghai  ')).toBe('Asia/Shanghai')
    expect(normalizeTimeZone('UTC')).toBe('UTC')
    expect(normalizeTimeZone('Etc/GMT+8')).toBe('Etc/GMT+8')
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true)
  })

  it('rejects empty names, unknown names and bare offsets', () => {
    expect(normalizeTimeZone('')).toBeNull()
    expect(normalizeTimeZone('   ')).toBeNull()
    expect(normalizeTimeZone('Mars/Olympus')).toBeNull()
    // 较新的 V8 会把 "+08:00" 当 timeZone 收下，但它不是 IANA 名字。
    expect(normalizeTimeZone('+08:00')).toBeNull()
    expect(normalizeTimeZone('-0500')).toBeNull()
    expect(isValidTimeZone('Not/AZone')).toBe(false)
  })

  it('offers a zone list that contains UTC and the system zone', () => {
    const zones = supportedTimeZones()
    expect(zones).toContain('UTC')
    expect(zones).toContain(systemTimeZone())
    expect(zones).toContain('Asia/Shanghai')
    // 没输入筛选词时下拉只展示常用的一组，系统时区排在里面。
    const common = commonTimeZones()
    expect(common).toContain(systemTimeZone())
    expect(common).toContain('Asia/Shanghai')
    expect(common.length).toBeLessThan(zones.length)
  })
})

describe('formatting in the chosen zone', () => {
  it('formats date and time in the explicit zone, not the system zone', () => {
    expect(formatDateTime(EPOCH_MS, UTC, 'en')).toBe('2023-11-14 22:13:20')
    expect(formatDateTime(EPOCH_MS, SHANGHAI, 'en')).toBe('2023-11-15 06:13:20')
    expect(formatDateTime(EPOCH_MS, SHANGHAI, 'zh')).toBe('2023-11-15 06:13:20')
  })

  it('follows the system zone when no zone is selected', () => {
    const settings: TimeDisplaySettings = { timeZone: null, hour12: false }
    const expected = new Intl.DateTimeFormat('en-US', {
      timeZone: systemTimeZone(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(EPOCH_MS))
      .filter((part) => part.type !== 'literal')
      .map((part) => part.value)
    expect(formatDateTime(EPOCH_MS, settings, 'en')).toBe(
      `${expected[2]}-${expected[0]}-${expected[1]} ${expected[3]}:${expected[4]}:${expected[5]}`,
    )
  })

  it('renders 12-hour times with the language day period', () => {
    const twelve: TimeDisplaySettings = { timeZone: 'Asia/Shanghai', hour12: true }
    expect(formatDateTime(EPOCH_MS, twelve, 'en')).toBe('2023-11-15 06:13:20 AM')
    expect(formatDateTime(EPOCH_MS, twelve, 'zh')).toBe('2023-11-15 06:13:20 上午')
  })

  it('formats clock-only values with optional milliseconds', () => {
    expect(formatClock(EPOCH_MS + 123, SHANGHAI, 'en')).toBe('06:13:20')
    expect(formatClock(EPOCH_MS + 123, SHANGHAI, 'en', { milliseconds: true })).toBe('06:13:20.123')
    expect(formatClock(EPOCH_MS, UTC, 'en')).toBe('22:13:20')
  })

  it('returns an empty string for non-finite or invalid instants', () => {
    expect(formatDateTime(Number.NaN, SHANGHAI, 'en')).toBe('')
    expect(formatClock(Number.POSITIVE_INFINITY, SHANGHAI, 'en')).toBe('')
    expect(formatZonedIso(Number.NaN, SHANGHAI)).toBe('')
    expect(formatZonedIsoFromNs(0, SHANGHAI)).toBe('')
  })

  it('reports the UTC offset of a zone at the given instant', () => {
    expect(timeZoneOffsetLabel('Asia/Shanghai', EPOCH_MS)).toBe('UTC+08:00')
    expect(timeZoneOffsetLabel('UTC', EPOCH_MS)).toBe('UTC+00:00')
    // 纽约冬令时 -05:00，夏令时 -04:00。
    expect(timeZoneOffsetLabel('America/New_York', Date.UTC(2024, 0, 15, 12))).toBe('UTC-05:00')
    expect(timeZoneOffsetLabel('America/New_York', Date.UTC(2024, 6, 15, 12))).toBe('UTC-04:00')
  })
})

describe('export timestamps', () => {
  it('writes ISO 8601 with the real offset in the chosen zone', () => {
    expect(formatZonedIso(EPOCH_MS, UTC)).toBe('2023-11-14T22:13:20.000+00:00')
    expect(formatZonedIso(EPOCH_MS, SHANGHAI)).toBe('2023-11-15T06:13:20.000+08:00')
    expect(formatZonedIso(Date.UTC(2024, 0, 15, 12), NEW_YORK)).toBe('2024-01-15T07:00:00.000-05:00')
    expect(formatZonedIso(Date.UTC(2024, 6, 15, 12), NEW_YORK)).toBe('2024-07-15T08:00:00.000-04:00')
  })

  it('ignores the 12-hour preference for exported ISO timestamps', () => {
    const twelve: TimeDisplaySettings = { timeZone: 'Asia/Shanghai', hour12: true }
    expect(formatZonedIso(EPOCH_MS, twelve)).toBe('2023-11-15T06:13:20.000+08:00')
  })

  it('converts log ts_ns to the chosen zone at millisecond precision', () => {
    // 纳秒纪元值在 JS number 里只保得住毫秒级（见 formatZonedIsoFromNs 的说明）；
    // 精确的 ts_ns 字段在导出 JSONL 里原样保留。
    const tsNs = 1_778_152_382_123_456_000
    expect(formatZonedIsoFromNs(tsNs, UTC)).toBe('2026-05-07T11:13:02.123+00:00')
    expect(formatZonedIsoFromNs(tsNs, SHANGHAI)).toBe('2026-05-07T19:13:02.123+08:00')
  })

  it('stamps export file names in the chosen zone', () => {
    expect(formatFileStamp(EPOCH_MS, UTC)).toBe('20231114-221320')
    expect(formatFileStamp(EPOCH_MS, SHANGHAI)).toBe('20231115-061320')
  })
})

describe('persistence and subscription', () => {
  it('defaults to following the system in 24-hour format', () => {
    expect(DEFAULT_TIME_DISPLAY).toEqual({ timeZone: null, hour12: false })
    expect(getTimeDisplayState()).toEqual({ settings: DEFAULT_TIME_DISPLAY, invalidZone: null })
  })

  it('saves the chosen zone and hour format and notifies subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeTimeDisplay(listener)

    const result = setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: true })

    expect(result).toEqual({
      settings: { timeZone: 'Asia/Shanghai', hour12: true },
      invalidZone: null,
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getTimeDisplayState().settings).toEqual({ timeZone: 'Asia/Shanghai', hour12: true })
    const stored = JSON.parse(window.localStorage.getItem(TIME_DISPLAY_STORAGE_KEY) ?? '{}')
    expect(stored).toMatchObject({ timeZone: 'Asia/Shanghai', hour12: true })
    unsubscribe()
  })

  it('falls back to the system zone when given an unknown zone, and says which one', () => {
    setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: false })
    const result = setTimeDisplay({ timeZone: 'Mars/Olympus' })
    expect(result.settings).toEqual({ timeZone: null, hour12: false })
    expect(result.invalidZone).toBe('Mars/Olympus')
    expect(getTimeDisplayState().invalidZone).toBe('Mars/Olympus')
    const stored = JSON.parse(window.localStorage.getItem(TIME_DISPLAY_STORAGE_KEY) ?? '{}')
    expect(stored.timeZone).toBeNull()
  })

  it('keeps the hour format when only the zone changes, and clears the error afterwards', () => {
    setTimeDisplay({ hour12: true })
    setTimeDisplay({ timeZone: 'Mars/Olympus' })
    expect(getTimeDisplayState().settings.hour12).toBe(true)
    const ok = setTimeDisplay({ timeZone: null })
    expect(ok.invalidZone).toBeNull()
    expect(ok.settings).toEqual({ timeZone: null, hour12: true })
  })

  it('does not throw when localStorage refuses the write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => setTimeDisplay({ timeZone: 'UTC' })).not.toThrow()
    expect(getTimeDisplayState().settings.timeZone).toBe('UTC')
  })
})

describe('loading from storage', () => {
  it('restores a saved zone after a restart', async () => {
    window.localStorage.setItem(
      TIME_DISPLAY_STORAGE_KEY,
      JSON.stringify({ version: 1, timeZone: 'Asia/Tokyo', hour12: true }),
    )
    vi.resetModules()
    const fresh = await import('./timeDisplay')
    expect(fresh.getTimeDisplayState()).toEqual({
      settings: { timeZone: 'Asia/Tokyo', hour12: true },
      invalidZone: null,
    })
  })

  it('falls back to the system zone with the bad name kept for the message', async () => {
    window.localStorage.setItem(
      TIME_DISPLAY_STORAGE_KEY,
      JSON.stringify({ version: 1, timeZone: 'Not/AZone', hour12: false }),
    )
    vi.resetModules()
    const fresh = await import('./timeDisplay')
    expect(fresh.getTimeDisplayState()).toEqual({
      settings: { timeZone: null, hour12: false },
      invalidZone: 'Not/AZone',
    })
  })

  it('falls back to defaults when the stored value is malformed', async () => {
    window.localStorage.setItem(TIME_DISPLAY_STORAGE_KEY, '{not json')
    vi.resetModules()
    const fresh = await import('./timeDisplay')
    expect(fresh.getTimeDisplayState()).toEqual({
      settings: { timeZone: null, hour12: false },
      invalidZone: null,
    })
  })
})
