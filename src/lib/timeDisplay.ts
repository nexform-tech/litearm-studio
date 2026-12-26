/**
 * 界面时间显示设置（issue #290，R-U-22「时间时区」）。
 *
 * 只改**显示与导出**的格式：所有存储值仍然是 UTC / epoch（遥测 IndexedDB 的秒、
 * 日志的 `ts_ns`、更新状态的 `lastCheckedAt`），这里只负责把它们按操作员选的时区与
 * 12/24 小时制写成人读的字符串。控制器没有时间命令，这里也不碰控制器。
 *
 * 设置的权威副本由本地 daemon 保存在配置目录里（`GET/PUT /api/display-settings`，
 * 与 HTTP 端口无关）：daemon 在 8765 被占用时会退到 8766 / 8767，`localStorage`
 * 按页面源隔离会读不到之前的设置，落到 daemon 侧后换端口、重启都还在。`localStorage`
 * 保留为首屏同步读取的缓存与离线兜底，旧值在 daemon 还没有设置时迁移过去。
 * 模块级订阅让设置页的改动立刻反映到日志页、更新区、曲线图 —— 不需要重启或刷新。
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

let cachedSystemZone: string | null = null

/** 运行时报告的系统时区；拿不到就退回 UTC。 */
export function systemTimeZone(): string {
  if (cachedSystemZone !== null) return cachedSystemZone
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    cachedSystemZone = typeof zone === 'string' && zone ? zone : 'UTC'
  } catch {
    cachedSystemZone = 'UTC'
  }
  return cachedSystemZone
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
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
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
 * `Intl.DateTimeFormat` 的构造很贵，而 `formatClock` 每条日志行都会调一次 ——
 * 按 (locale, timeZone, hour12) 缓存，避免频繁重渲染时把主线程烧掉。
 */
const formatterCache = new Map<string, Intl.DateTimeFormat>()
const FORMATTER_CACHE_LIMIT = 64

function formatterFor(locale: string, timeZone: string, hour12: boolean): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timeZone}\u0000${hour12 ? 'h12' : 'h23'}`
  const cached = formatterCache.get(key)
  if (cached !== undefined) return cached
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: hour12 ? 'h12' : 'h23',
  })
  if (formatterCache.size >= FORMATTER_CACHE_LIMIT) {
    const oldest = formatterCache.keys().next().value
    if (oldest !== undefined) formatterCache.delete(oldest)
  }
  formatterCache.set(key, formatter)
  return formatter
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
    parts = formatterFor(localeTag(locale), timeZone, hour12).formatToParts(date)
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

const TIME_DISPLAY_ENDPOINT = '/api/display-settings'
const TIME_DISPLAY_TIMEOUT_MS = 1500

/** 解析一份存储文档（localStorage 里的或 daemon 回的）；形状不对返回 `null`。 */
function parseDocument(doc: unknown): TimeDisplayState | null {
  if (doc === null || typeof doc !== 'object') return null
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

function readLocalState(): { state: TimeDisplayState; present: boolean } {
  const fallback: TimeDisplayState = { settings: { ...DEFAULT_TIME_DISPLAY }, invalidZone: null }
  if (typeof window === 'undefined') return { state: fallback, present: false }
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(TIME_DISPLAY_STORAGE_KEY)
  } catch {
    return { state: fallback, present: false }
  }
  if (!raw) return { state: fallback, present: false }
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return { state: fallback, present: false }
  }
  const parsed = parseDocument(doc)
  return parsed === null ? { state: fallback, present: false } : { state: parsed, present: true }
}

const initialLocal = readLocalState()
let state: TimeDisplayState = initialLocal.state
const listeners = new Set<() => void>()

function persistLocal(settings: TimeDisplaySettings): void {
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

function responseOk(res: Response): boolean {
  if (typeof res.ok === 'boolean') return res.ok
  return typeof res.status === 'number' && res.status >= 200 && res.status < 300
}

/**
 * 从 daemon 读时间显示设置（`GET /api/display-settings`）。
 * `{ settings: null }` = daemon 还没有保存过；`null` = 请求失败（纯浏览器 dev、
 * daemon 不可用、应答形状不对或超时），调用方据此保留 localStorage 的缓存。
 */
async function loadTimeDisplayFromDaemon(): Promise<{ settings: unknown | null } | null> {
  const doFetch = typeof fetch === 'function' ? fetch : null
  if (!doFetch) return null
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, TIME_DISPLAY_TIMEOUT_MS)
  })
  const request = (async (): Promise<{ settings: unknown | null } | null> => {
    try {
      const res = await doFetch(TIME_DISPLAY_ENDPOINT, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!responseOk(res)) return null
      const body: unknown = await res.json()
      if (!body || typeof body !== 'object') return null
      const record = body as Record<string, unknown>
      if (record.ok !== true) return null
      return { settings: record.settings === undefined ? null : record.settings }
    } catch {
      return null
    }
  })()
  try {
    return await Promise.race([request, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 把设置写入 daemon（`PUT /api/display-settings`）；失败返回 false，由本地缓存兜底。 */
async function saveTimeDisplayToDaemon(settings: TimeDisplaySettings): Promise<boolean> {
  const doFetch = typeof fetch === 'function' ? fetch : null
  if (!doFetch) return false
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(false)
    }, TIME_DISPLAY_TIMEOUT_MS)
  })
  const request = (async (): Promise<boolean> => {
    try {
      const res = await doFetch(TIME_DISPLAY_ENDPOINT, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeZone: settings.timeZone, hour12: settings.hour12 }),
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!responseOk(res)) return false
      const body: unknown = await res.json()
      return !!body && typeof body === 'object' && (body as Record<string, unknown>).ok === true
    } catch {
      return false
    }
  })()
  try {
    return await Promise.race([request, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 串行写 daemon，避免快速连续切换时旧请求覆盖新设置。第一条立即发出。 */
let daemonWrites: Promise<unknown> | null = null
function queueDaemonSave(settings: TimeDisplaySettings): void {
  const snapshot: TimeDisplaySettings = { timeZone: settings.timeZone, hour12: settings.hour12 }
  const write = () => saveTimeDisplayToDaemon(snapshot)
  if (daemonWrites === null) {
    const started = write()
    daemonWrites = started
    void started.finally(() => {
      if (daemonWrites === started) daemonWrites = null
    })
    return
  }
  const chained = daemonWrites.then(write, write).finally(() => {
    if (daemonWrites === chained) daemonWrites = null
  })
  daemonWrites = chained
}

/** 每次用户改动递增；晚到的 hydrate 结果不能盖掉用户已经做的选择。 */
let localRevision = 0
function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * 用 daemon 里的权威副本刷新内存与 localStorage。daemon 还没有保存过设置时，
 * 把当前源下 localStorage 里的旧选择迁移过去。
 */
export async function hydrateTimeDisplayFromDaemon(): Promise<boolean> {
  const startedRevision = localRevision
  const result = await loadTimeDisplayFromDaemon()
  if (result === null || localRevision !== startedRevision) return false
  if (result.settings !== null) {
    const parsed = parseDocument(result.settings)
    if (parsed === null) return false
    state = parsed
    persistLocal(state.settings)
    notify()
    return true
  }
  if (initialLocal.present && initialLocal.state.invalidZone === null) {
    queueDaemonSave(state.settings)
  }
  return false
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
  localRevision += 1
  persistLocal(state.settings)
  queueDaemonSave(state.settings)
  notify()
  return state
}

// 模块加载时就用 daemon 的权威副本刷新（异步；localStorage 的值只用于首屏）。
void hydrateTimeDisplayFromDaemon()
