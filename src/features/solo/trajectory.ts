/**
 * Drag-teach trajectory storage.
 *
 * 录制时每个状态帧都按实际经过时间打时间戳（秒，首点 0、严格递增），并连同关节角 `q`
 * 与角速度 `dq` 一起保存；不再按索引抽稀成固定点数（那会丢掉时序与速度信息，回放节奏
 * 失真）。回放由 daemon 按这些时间戳插值、以 `joint_follow` 流式下发。
 * 轨迹库最多 10 条，放在 localStorage 里；v2 模型与旧 v1（只有 `points`）不兼容，旧键丢弃。
 */

export const TRAJECTORY_STORAGE_KEY = 'litearm_trajectories_v2'
export const MAX_TRAJECTORIES = 10
export const MAX_TRAJECTORY_SAMPLES = 60_000
export const REPLAY_SPEED_OPTIONS = [0.5, 1, 1.5, 2] as const
export const DEFAULT_REPLAY_SPEED = 1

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

function isSample(raw: unknown, jointCount: number, prevT: number | null): raw is TrajectorySample {
  if (!raw || typeof raw !== 'object') return false
  const s = raw as Record<string, unknown>
  if (typeof s.t !== 'number' || !Number.isFinite(s.t) || s.t < 0) return false
  if (prevT !== null && s.t <= prevT) return false
  if (!Array.isArray(s.q) || s.q.length === 0 || s.q.length !== jointCount) return false
  if (!Array.isArray(s.dq) || s.dq.length !== jointCount) return false
  return (
    s.q.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    s.dq.every((v) => typeof v === 'number' && Number.isFinite(v))
  )
}

function isTrajectory(value: unknown): value is Trajectory {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  if (
    typeof t.id !== 'string' ||
    typeof t.name !== 'string' ||
    typeof t.createdAt !== 'number' ||
    !Number.isFinite(t.createdAt) ||
    !Array.isArray(t.samples) ||
    t.samples.length < 2 ||
    t.samples.length > MAX_TRAJECTORY_SAMPLES
  ) {
    return false
  }
  const first = t.samples[0] as Record<string, unknown> | null | undefined
  if (!first || !Array.isArray(first.q) || first.q.length === 0) return false
  const jointCount = first.q.length
  let prevT: number | null = null
  for (const raw of t.samples) {
    if (!isSample(raw, jointCount, prevT)) return false
    prevT = (raw as TrajectorySample).t
  }
  return true
}

export function loadTrajectories(storage: Storage | undefined = globalThis.localStorage): Trajectory[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(TRAJECTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isTrajectory).slice(0, MAX_TRAJECTORIES)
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
