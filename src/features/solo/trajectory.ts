/**
 * Drag-teach trajectory storage.
 *
 * 录制时每个状态帧都按实际经过时间打时间戳（秒，首点 0、严格递增），并连同关节角 `q`
 * 与角速度 `dq` 一起保存；不再按索引抽稀成固定点数（那会丢掉时序与速度信息，回放节奏
 * 失真）。回放由 daemon 按这些时间戳插值、以 `joint_follow` 流式下发。
 * 轨迹库最多 10 条，由本地 daemon 持久化到 `trajectories.json`（与页面端口/origin 无关），
 * 浏览器 localStorage 只作后备与缓存；v2 模型与旧 v1（只有 `points`）不兼容，旧键丢弃。
 */

export const TRAJECTORY_STORAGE_KEY = 'litearm_trajectories_v2'
export const MAX_TRAJECTORIES = 10
export const MAX_TRAJECTORY_SAMPLES = 60_000
export const REPLAY_SPEED_OPTIONS = [0.5, 1, 1.5, 2] as const
export const DEFAULT_REPLAY_SPEED = 1
/** daemon 轨迹接口的兜底超时（毫秒）：纯浏览器/dev 环境下没有该接口，不能让界面一直等。 */
export const TRAJECTORY_STORE_TIMEOUT_MS = 3_000

export type TrajectorySample = {
  /** 相对录制起点的秒数：首点 0，之后严格递增。 */
  t: number
  q: number[]
  dq: number[]
}

export type Trajectory = {
  id: string
  name: string
  samples: TrajectorySample[]
  createdAt: number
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

function responseOk(res: Response): boolean {
  if (typeof res.ok === 'boolean') return res.ok
  return typeof res.status === 'number' && res.status >= 200 && res.status < 300
}

/** 向 `/api/trajectories` 发请求；不可用、非 2xx、坏应答或超时都返回 `fallback`。 */
async function daemonRequest<T>(
  init: RequestInit,
  fallback: T,
  parse: (body: unknown) => T,
): Promise<T> {
  const doFetch = typeof fetch === 'function' ? fetch : null
  if (!doFetch) return fallback
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(fallback)
    }, TRAJECTORY_STORE_TIMEOUT_MS)
  })
  const request = (async (): Promise<T> => {
    try {
      const res = await doFetch(TRAJECTORY_STORE_URL, {
        ...init,
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!responseOk(res)) return fallback
      return parse(await res.json())
    } catch {
      return fallback
    }
  })()
  try {
    return await Promise.race([request, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 从本地 daemon 读取轨迹库（`GET /api/trajectories`）。
 *
 * 返回校验过滤后的列表（最多 10 条）；纯浏览器 dev 环境、daemon 不可用、非 2xx、
 * 应答形状不对或超时时返回 `null`，调用方据此保留 localStorage 里的缓存。
 */
export function loadTrajectoriesFromDaemon(): Promise<Trajectory[] | null> {
  return daemonRequest({ method: 'GET' }, null, (body) => {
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
  return daemonRequest(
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
