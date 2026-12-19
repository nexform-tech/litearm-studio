/**
 * 界面时间显示设置（issue #290，R-U-22「时间时区」）。
 *
 * 只改**显示与导出**的格式：所有存储值仍然是 UTC / epoch（遥测 IndexedDB 的秒、
 * 日志的 `ts_ns`、更新状态的 `lastCheckedAt`），这里只负责把它们按操作员选的时区与
 * 12/24 小时制写成人读的字符串。控制器没有时间命令，这里也不碰控制器。
 *
 * 设置存在 localStorage（与遥测保留上限同一套做法），并用模块级订阅让设置页的改动
 * 立刻反映到日志页、更新区、曲线图 —— 不需要重启或刷新。
 */
import { useSyncExternalStore } from 'react'

export type TimeDisplaySettings = {
  /** IANA 时区名；`null` = 跟随系统。 */
  timeZone: string | null
  /** `true` = 12 小时制，`false` = 24 小时制。 */
  hour12: boolean
}

export type TimeDisplayState = {
  settings: TimeDisplaySettings
  /** 被拒绝的时区名（存储里的或操作员刚输入的），用来给界面提示；没有则为 null。 */
  invalidZone: string | null
}

export const DEFAULT_TIME_DISPLAY: TimeDisplaySettings = { timeZone: null, hour12: false }
export const TIME_DISPLAY_STORAGE_KEY = 'litearm-studio:time-display'

/**
 * IANA 名字的粗略形状：字母开头，可带 `/` 分段与 `+`/`-`/`_`（如 `Etc/GMT+8`）。
 *
 * ⚠ 必须自己先挡一下纯偏移串：较新的 V8 把 `+08:00` 也当 `timeZone` 接受并原样
 * 返回，可它不是 IANA 名字，换一台机器/换一个运行时就不认了。
 */
const IANA_NAME_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/

/** 规范化一个 IANA 时区名；不认识或为空返回 `null`。 */
export function normalizeTimeZone(value: string): string | null {
  const zone = value.trim()
  if (!zone || !IANA_NAME_RE.test(zone)) return null
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone
    return typeof resolved === 'string' && resolved ? resolved : null
  } catch {
    return null
  }
}

export function isValidTimeZone(value: string): boolean {
  return normalizeTimeZone(value) !== null
}

/** 运行时报告的系统时区；拿不到就退回 UTC。 */
export function systemTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone ? zone : 'UTC'
  } catch {
    return 'UTC'
  }
}

/** 当前设置实际生效的时区：显式选的，否则跟随系统。 */
export function resolveTimeZone(settings: TimeDisplaySettings): string {
  return settings.timeZone ?? systemTimeZone()
}

/** 时区下拉的候选：优先用运行时给的完整 IANA 列表，拿不到就用常用的一组。 */
const FALLBACK_ZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Australia/Sydney',
]

/** 常用的一组时区（下拉在没输入筛选词时先展示这些，而不是把 400 多个全铺出来）。 */
export function commonTimeZones(): string[] {
  const sys = systemTimeZone()
  const list = [...FALLBACK_ZONES]
  if (!list.includes(sys)) list.unshift(sys)
  return list
}

export function supportedTimeZones(): string[] {
  let zones: string[] = []
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
    const listed = intl.supportedValuesOf?.('timeZone')
    if (Array.isArray(listed) && listed.length > 0) zones = [...listed]
  } catch {
    // 运行时没有 supportedValuesOf —— 用下面的常用列表。
  }
  if (zones.length === 0) zones = [...FALLBACK_ZONES]
  for (const extra of ['UTC', systemTimeZone()]) {
    if (!zones.includes(extra)) zones.push(extra)
  }
  return zones
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function localeTag(locale: string): string {
  return locale.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
}

type ZonedParts = {
  year: string
  month: string
  day: string
  hour: string
  minute: string
  second: string
  dayPeriod: string
}

/**
 * 把一个时刻按指定时区拆成数字（用 `formatToParts`，所以不受 locale 的日期顺序影响）。
 * 非法时间或时区返回 `null`；运行时不认这个时区时退回系统时区再试一次。
 */
function zonedParts(
  epochMs: number,
  timeZone: string,
  hour12: boolean,
  locale: string,
): ZonedParts | null {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return null
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat(localeTag(locale), {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: hour12 ? 'h12' : 'h23',
    }).formatToParts(date)
  } catch {
    const fallback = systemTimeZone()
    if (timeZone === fallback) return null
    return zonedParts(epochMs, fallback, hour12, locale)
  }
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  const hour = get('hour') === '24' ? '00' : get('hour')
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour,
    minute: get('minute'),
    second: get('second'),
    dayPeriod: get('dayPeriod'),
  }
}

/** 该时刻在指定时区的 UTC 偏移（分钟，东区为正）。 */
function offsetMinutesAt(epochMs: number, timeZone: string): number {
  const parts = zonedParts(epochMs, timeZone, false, 'en-US')
  if (!parts) return 0
  const utc = new Date(0)
  utc.setUTCFullYear(Number(parts.year), Number(parts.month) - 1, Number(parts.day))
  utc.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0)
  return Math.round((utc.getTime() - Math.floor(epochMs / 1000) * 1000) / 60000)
}

function formatOffset(minutes: number): string {
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/** 例：`UTC+08:00`。给设置页显示当前生效时区的偏移。 */
export function timeZoneOffsetLabel(timeZone: string, epochMs: number): string {
  return `UTC${formatOffset(offsetMinutesAt(epochMs, timeZone))}`
}

/** `YYYY-MM-DD HH:mm:ss`（12 小时制时带本地化的上午/下午或 AM/PM）。 */
export function formatDateTime(
  epochMs: number,
  settings: TimeDisplaySettings,
  locale: string,
): string {
  if (!Number.isFinite(epochMs)) return ''
  const parts = zonedParts(epochMs, resolveTimeZone(settings), settings.hour12, locale)
  if (!parts) return ''
  const clock = `${parts.hour}:${parts.minute}:${parts.second}`
  return `${parts.year}-${parts.month}-${parts.day} ${clock}${parts.dayPeriod ? ` ${parts.dayPeriod}` : ''}`
}

/** `HH:mm:ss`（可带 `.mmm`）；用于只要时刻的列与曲线横轴。 */
export function formatClock(
  epochMs: number,
  settings: TimeDisplaySettings,
  locale: string,
  options: { milliseconds?: boolean } = {},
): string {
  if (!Number.isFinite(epochMs)) return ''
  const parts = zonedParts(epochMs, resolveTimeZone(settings), settings.hour12, locale)
  if (!parts) return ''
  const millis = options.milliseconds
    ? `.${String(new Date(epochMs).getMilliseconds()).padStart(3, '0')}`
    : ''
  return `${parts.hour}:${parts.minute}:${parts.second}${millis}${parts.dayPeriod ? ` ${parts.dayPeriod}` : ''}`
}

/**
 * 导出用的无歧义时间戳：`YYYY-MM-DDTHH:mm:ss.mmm±HH:MM`（ISO 8601，带该时刻的
 * 真实偏移）。导出固定用 24 小时制 —— 12 小时制的 AM/PM 不是机器可读的。
 */
export function formatZonedIso(
  epochMs: number,
  settings: TimeDisplaySettings,
  options: { milliseconds?: boolean } = {},
): string {
  if (!Number.isFinite(epochMs)) return ''
  const zone = resolveTimeZone(settings)
  const parts = zonedParts(epochMs, zone, false, 'en-US')
  if (!parts) return ''
  const millis = options.milliseconds === false
    ? ''
    : `.${String(new Date(epochMs).getMilliseconds()).padStart(3, '0')}`
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${millis}${formatOffset(offsetMinutesAt(epochMs, zone))}`
}

/**
 * 日志 `ts_ns`（Unix 纪元纳秒）→ `YYYY-MM-DDTHH:mm:ss.mmm±HH:MM`。
 *
 * ⚠ 只写到毫秒：2026 年的纳秒纪元值 ~1.8e18 已超过 JS 双精度的整数上限（2^53），
 * 一个 number 里最后几位纳秒本来就是舍入过的 —— 再写六位小数是假精度。精确的
 * `ts_ns` 字段原样保留在导出的 JSONL 里，需要纳秒时读它。
 */
export function formatZonedIsoFromNs(tsNs: number, settings: TimeDisplaySettings): string {
  if (!Number.isFinite(tsNs) || tsNs <= 0) return ''
  const wholeMs = Math.floor(tsNs / 1e6)
  const zone = resolveTimeZone(settings)
  const parts = zonedParts(wholeMs, zone, false, 'en-US')
  if (!parts) return ''
  const millis = String(((wholeMs % 1000) + 1000) % 1000).padStart(3, '0')
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${millis}${formatOffset(offsetMinutesAt(wholeMs, zone))}`
}

/** 导出文件名里的时间戳：`YYYYMMDD-HHmmss`（按所选时区）。 */
export function formatFileStamp(epochMs: number, settings: TimeDisplaySettings): string {
  if (!Number.isFinite(epochMs)) return ''
  const parts = zonedParts(epochMs, resolveTimeZone(settings), false, 'en-US')
  if (!parts) return ''
  return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`
}

// ── 持久化与订阅 ────────────────────────────────────────────────────────────

function readState(): TimeDisplayState {
  const fallback: TimeDisplayState = { settings: { ...DEFAULT_TIME_DISPLAY }, invalidZone: null }
  if (typeof window === 'undefined') return fallback
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(TIME_DISPLAY_STORAGE_KEY)
  } catch {
    return fallback
  }
  if (!raw) return fallback
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return fallback
  }
  if (doc === null || typeof doc !== 'object') return fallback
  const record = doc as Record<string, unknown>
  const hour12 = record.hour12 === true
  const timeZone = record.timeZone
  if (timeZone === null || timeZone === undefined) {
    return { settings: { timeZone: null, hour12 }, invalidZone: null }
  }
  if (typeof timeZone !== 'string') {
    return { settings: { timeZone: null, hour12 }, invalidZone: null }
  }
  if (!timeZone.trim()) return { settings: { timeZone: null, hour12 }, invalidZone: null }
  const canonical = normalizeTimeZone(timeZone)
  if (canonical === null) {
    // 存进来的时区不认识了（手改过存储、或换了运行时）：按验收回退到系统时区，
    // 但把那个名字留着，设置页要说明为什么不是原来那个。
    return { settings: { timeZone: null, hour12 }, invalidZone: timeZone.trim() }
  }
  return { settings: { timeZone: canonical, hour12 }, invalidZone: null }
}

let state: TimeDisplayState = readState()
const listeners = new Set<() => void>()

function persist(settings: TimeDisplaySettings): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      TIME_DISPLAY_STORAGE_KEY,
      JSON.stringify({ version: 1, timeZone: settings.timeZone, hour12: settings.hour12 }),
    )
  } catch {
    // 忽略写入失败（隐私模式/配额不足），仅本次生效。
  }
}

export function subscribeTimeDisplay(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getTimeDisplayState(): TimeDisplayState {
  return state
}

/** 组件里读当前时间显示设置；设置一变立刻重渲染。 */
export function useTimeDisplay(): TimeDisplayState {
  return useSyncExternalStore(subscribeTimeDisplay, getTimeDisplayState, getTimeDisplayState)
}

/**
 * 改设置并落盘。传进来的时区不认识时回退到「跟随系统」（`timeZone: null`），
 * 并在返回值的 `invalidZone` 里带上原名，供界面提示。
 */
export function setTimeDisplay(patch: Partial<TimeDisplaySettings>): TimeDisplayState {
  const prev = state.settings
  const hour12 = patch.hour12 === undefined ? prev.hour12 : patch.hour12 === true
  let timeZone = prev.timeZone
  let invalidZone: string | null = null
  if (patch.timeZone !== undefined) {
    if (patch.timeZone === null) {
      timeZone = null
    } else {
      const raw = patch.timeZone.trim()
      const canonical = normalizeTimeZone(raw)
      if (canonical === null) {
        timeZone = null
        invalidZone = raw
      } else {
        timeZone = canonical
      }
    }
  }
  state = { settings: { timeZone, hour12 }, invalidZone }
  persist(state.settings)
  for (const listener of [...listeners]) listener()
  return state
}
