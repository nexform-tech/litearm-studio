/**
 * Drag-teach trajectory storage.
 *
 * 录制时每个状态帧都按实际经过时间打时间戳（秒，首点 0、严格递增），并连同关节角 `q`
 * 与角速度 `dq` 一起保存；不再按索引抽稀成固定点数（那会丢掉时序与速度信息，回放节奏
 * 失真）。回放由 daemon 按这些时间戳插值、以 `joint_follow` 流式下发。
 * 轨迹库最多 10 条，由本地 daemon 持久化到 `trajectories.json`（与页面端口/origin 无关），
 * 浏览器 localStorage 只作后备与缓存；v2 模型与旧 v1（只有 `points`）不兼容，旧键丢弃。
 *
 * 力控抓取复现（issue #289）：v2 轨迹增加可选的 `events`（`grasp` / `release` 挂在
 * 0 基采样下标 `sampleIndex` 上，`grasp` 带 0–40 N 的 `forceN`）。没有 `events` 的
 * 旧 v2 数据原样合法、无需迁移、也不会丢；键名保持不变。
 */

import { DAEMON_STORE_TIMEOUT_MS, daemonStoreRequest } from '@/lib/daemonStore'

export const TRAJECTORY_STORAGE_KEY = 'litearm_trajectories_v2'
export const MAX_TRAJECTORIES = 10
export const MAX_TRAJECTORY_SAMPLES = 60_000
export const MAX_TRAJECTORY_EVENTS = 1000
/** 夹取事件的目标力范围（N）—— 与夹爪面板 `FORCE_MAX_N` 及 daemon 上限一致。 */
export const GRASP_FORCE_MIN_N = 0
export const GRASP_FORCE_MAX_N = 40
export const GRASP_FORCE_DEFAULT_N = 20
/**
 * 回放倍率只能放慢（≤1×）：加速会压缩时间轴并把 `dq` 前馈按倍率放大，固件
 * joint-follow 的速度表跟不上时会产生超调/切弯，走出录制时没有经过的点位
 * （PR #292 review）。daemon 侧的 `TRAJECTORY_MAX_SPEED` 同步限制为 1.0。
 */
export const REPLAY_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1] as const
export const DEFAULT_REPLAY_SPEED = 1
/** daemon 轨迹接口的兜底超时（毫秒）：纯浏览器/dev 环境下没有该接口，不能让界面一直等。 */
export const TRAJECTORY_STORE_TIMEOUT_MS = DAEMON_STORE_TIMEOUT_MS

export type TrajectorySample = {
  /** 相对录制起点的秒数：首点 0，之后严格递增。 */
  t: number
  q: number[]
  dq: number[]
}

export type TrajectoryEventAction = 'grasp' | 'release'

/** 挂在轨迹采样点上的夹爪事件；`sampleIndex` 是 0 基下标。 */
export type TrajectoryEvent = {
  sampleIndex: number
  action: TrajectoryEventAction
  /** 仅 `grasp` 使用：目标夹持力（0–40 N）。`release` 不带该字段。 */
  forceN?: number
}

export type Trajectory = {
  id: string
  name: string
  samples: TrajectorySample[]
  createdAt: number
  /** 可选：旧轨迹没有该字段，加载/回放行为不变。 */
  events?: TrajectoryEvent[]
}

/** 轨迹携带的夹爪事件（没有时返回空数组）。 */
export function trajectoryEvents(trajectory: Trajectory | null | undefined): TrajectoryEvent[] {
  return Array.isArray(trajectory?.events) ? trajectory.events : []
}

/** 把夹爪事件按采样下标稳定排序（同一点上的多条事件保持原有先后）。 */
export function sortTrajectoryEvents(events: TrajectoryEvent[]): TrajectoryEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.sampleIndex - b.event.sampleIndex || a.index - b.index)
    .map(({ event }) => event)
}

/** 轨迹的总时长（毫秒）：按首尾采样时间戳之差计算（不是按样本数均分）。 */
export function trajectoryDurationMs(
  input: TrajectorySample[] | Trajectory | null | undefined,
): number {
  const samples = Array.isArray(input) ? input : input?.samples
  if (!samples || samples.length < 2) return 0
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (!Number.isFinite(first?.t) || !Number.isFinite(last?.t)) return 0
  return Math.max(0, Math.round((last.t - first.t) * 1000))
}

/** 按回放倍率估算实际耗时（毫秒）。 */
export function estimatedReplayDurationMs(recordedMs: number, speed: number): number {
  if (!Number.isFinite(recordedMs) || recordedMs <= 0) return 0
  if (!Number.isFinite(speed) || speed <= 0) return recordedMs
  return recordedMs / speed
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isTrajectory(value: unknown): value is Trajectory {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  if (
    typeof t.id !== 'string' ||
    typeof t.name !== 'string' ||
    !isFiniteNumber(t.createdAt) ||
    !Array.isArray(t.samples) ||
    t.samples.length < 2 ||
    t.samples.length > MAX_TRAJECTORY_SAMPLES
  ) {
    return false
  }
  let prevT: number | null = null
  let jointCount = 0
  for (const raw of t.samples) {
    if (!raw || typeof raw !== 'object') return false
    const s = raw as Record<string, unknown>
    if (!isFiniteNumber(s.t) || s.t < 0 || (prevT !== null && s.t <= prevT)) return false
    if (!Array.isArray(s.q) || !Array.isArray(s.dq)) return false
    if (s.q.length === 0 || s.q.length !== s.dq.length) return false
    if (!s.q.every(isFiniteNumber) || !s.dq.every(isFiniteNumber)) return false
    if (jointCount === 0) jointCount = s.q.length
    else if (s.q.length !== jointCount) return false
    prevT = s.t
  }
  if (t.events !== undefined) {
    if (!Array.isArray(t.events) || t.events.length > MAX_TRAJECTORY_EVENTS) return false
    for (const rawEvent of t.events) {
      if (!rawEvent || typeof rawEvent !== 'object') return false
      const e = rawEvent as Record<string, unknown>
      if (
        typeof e.sampleIndex !== 'number' ||
        !Number.isInteger(e.sampleIndex) ||
        e.sampleIndex < 0 ||
        e.sampleIndex >= t.samples.length
      ) {
        return false
      }
      if (e.action !== 'grasp' && e.action !== 'release') return false
      if (e.action === 'grasp') {
        if (
          !isFiniteNumber(e.forceN) ||
          e.forceN < GRASP_FORCE_MIN_N ||
          e.forceN > GRASP_FORCE_MAX_N
        ) {
          return false
        }
      } else if (e.forceN !== undefined && e.forceN !== null) {
        return false
      }
    }
  }
  return true
}

/** 校验并过滤任意来源（localStorage / daemon 应答）的轨迹列表，最多 10 条。 */
export function normalizeTrajectoryList(value: unknown): Trajectory[] {
  if (!Array.isArray(value)) return []
  return value.filter(isTrajectory).slice(0, MAX_TRAJECTORIES)
}

export function loadTrajectories(storage: Storage | undefined = globalThis.localStorage): Trajectory[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(TRAJECTORY_STORAGE_KEY)
    if (!raw) return []
    return normalizeTrajectoryList(JSON.parse(raw))
  } catch {
    return []
  }
}

export function saveTrajectories(
  trajectories: Trajectory[],
  storage: Storage | undefined = globalThis.localStorage,
): boolean {
  if (!storage) return false
  try {
    storage.setItem(
      TRAJECTORY_STORAGE_KEY,
      JSON.stringify(trajectories.slice(0, MAX_TRAJECTORIES)),
    )
    return true
  } catch {
    // Quota or a private-mode storage that throws: the UI keeps the in-memory list.
    return false
  }
}

const TRAJECTORY_STORE_URL = '/api/trajectories'

/**
 * 从本地 daemon 读取轨迹库（`GET /api/trajectories`）。
 *
 * 返回校验过滤后的列表（最多 10 条）；纯浏览器 dev 环境、daemon 不可用、非 2xx、
 * 应答形状不对或超时时返回 `null`，调用方据此保留 localStorage 里的缓存。
 */
export function loadTrajectoriesFromDaemon(): Promise<Trajectory[] | null> {
  return daemonStoreRequest(TRAJECTORY_STORE_URL, { method: 'GET' }, null, (body) => {
    if (!body || typeof body !== 'object') return null
    const r = body as Record<string, unknown>
    if (r.ok !== true || !Array.isArray(r.trajectories)) return null
    return normalizeTrajectoryList(r.trajectories)
  })
}

/**
 * 把轨迹库写入本地 daemon（`PUT /api/trajectories`）。
 * 仅当 HTTP 成功且应答 `ok === true` 时返回 true；任何错误都返回 false，由调用方回退到 localStorage。
 */
export function saveTrajectoriesToDaemon(trajectories: Trajectory[]): Promise<boolean> {
  return daemonStoreRequest(
    TRAJECTORY_STORE_URL,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trajectories }),
    },
    false,
    (body) =>
      !!body && typeof body === 'object' && (body as Record<string, unknown>).ok === true,
  )
}

export function canAddTrajectory(list: Trajectory[]): boolean {
  return list.length < MAX_TRAJECTORIES
}

export function addTrajectory(list: Trajectory[], trajectory: Trajectory): Trajectory[] {
  return [trajectory, ...list]
}

export function removeTrajectory(list: Trajectory[], id: string): Trajectory[] {
  return list.filter((t) => t.id !== id)
}

export function renameTrajectory(list: Trajectory[], id: string, name: string): Trajectory[] {
  const trimmed = name.trim()
  if (!trimmed) return list
  return list.map((t) => (t.id === id ? { ...t, name: trimmed } : t))
}

export function newTrajectoryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return minutes > 0 ? `${minutes}:${String(seconds).padStart(2, '0')}` : `${seconds}s`
}

export function formatTimestamp(ms: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
