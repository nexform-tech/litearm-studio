/**
 * Drag-teach trajectory storage and simplification.
 *
 * The recorder samples joint angles at 20 Hz while the arm is in zero gravity, then
 * reduces the sample to at most 50 points before it enters the library. The library
 * holds at most 10 trajectories in localStorage, which is enough for the product
 * limit and keeps the feature dependency-free.
 */

export const TRAJECTORY_STORAGE_KEY = 'litearm_trajectories_v1'
export const MAX_TRAJECTORIES = 10
export const MAX_TRAJECTORY_POINTS = 50
export const RECORD_INTERVAL_MS = 50

export type Trajectory = {
  id: string
  name: string
  /** Joint angles in radians, one array per point. */
  points: number[][]
  createdAt: number
  durationMs: number
}

/** Evenly pick `max` points, always keeping the first and last. */
export function downsampleTrajectory(points: number[][], max = MAX_TRAJECTORY_POINTS): number[][] {
  if (points.length <= max) return points.map((p) => [...p])
  if (max <= 1) return [[...points[0]]]
  const out: number[][] = []
  for (let i = 0; i < max; i++) {
    const index = Math.round((i * (points.length - 1)) / (max - 1))
    out.push([...points[index]])
  }
  return out
}

function isTrajectory(value: unknown): value is Trajectory {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  if (
    typeof t.id !== 'string' ||
    typeof t.name !== 'string' ||
    typeof t.createdAt !== 'number' ||
    typeof t.durationMs !== 'number' ||
    !Array.isArray(t.points) ||
    t.points.length === 0 ||
    t.points.length > MAX_TRAJECTORY_POINTS
  ) {
    return false
  }
  const first = t.points[0]
  if (!Array.isArray(first) || first.length === 0) return false
  return t.points.every(
    (p) =>
      Array.isArray(p) &&
      p.length === first.length &&
      p.every((v) => typeof v === 'number' && Number.isFinite(v)),
  )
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

export function buildReplaySchedule(points: number[][], durationMs: number): number[] {
  if (points.length <= 1) return [0]
  if (!Number.isFinite(durationMs) || durationMs <= 0) return points.map(() => 0)
  const last = points.length - 1
  return points.map((_, i) => (i === 0 ? 0 : Math.round((i * durationMs) / last)))
}
