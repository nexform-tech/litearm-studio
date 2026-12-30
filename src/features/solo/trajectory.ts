/**
 * Drag-teach trajectory storage.
 *
 * 录制时每个状态帧都按实际经过时间打时间戳（秒，首点 0、严格递增），并连同关节角 `q`
 * 与角速度 `dq` 一起保存；不再按索引抽稀成固定点数（那会丢掉时序与速度信息，回放节奏
 * 失真）。回放由 daemon 按这些时间戳插值、以 `joint_follow` 流式下发。
 * 轨迹库由本地 daemon 持久化到数据目录（与页面端口/origin 无关）：列表只取元数据，
 * 采样点按条读取/保存；条数固定上限由 daemon 校验（500 条）。浏览器 localStorage
 * 只作后备与缓存；v2 模型与旧 v1（只有 `points`）不兼容，旧键丢弃。
 */

import { JOINT_LIMITS, type JointLimits } from './soloUtils'

export const TRAJECTORY_STORAGE_KEY = 'litearm_trajectories_v2'
/** 轨迹库条数固定上限，与 daemon `trajectory_store.MAX_TRAJECTORIES` 同口径。 */
export const MAX_TRAJECTORIES = 500
export const MIN_TRAJECTORY_SAMPLES = 2
export const MAX_TRAJECTORY_SAMPLES = 60_000
/** 编辑器每页展示的采样点数：100Hz 录制动辄上万点，只渲染当前页并配合跳转定位。 */
export const TRAJECTORY_EDITOR_PAGE_SIZE = 10
/**
 * 回放倍率只能放慢（≤1×）：加速会压缩时间轴并把 `dq` 前馈按倍率放大，固件
 * joint-follow 的速度表跟不上时会产生超调/切弯，走出录制时没有经过的点位
 * （PR #292 review）。daemon 侧的 `TRAJECTORY_MAX_SPEED` 同步限制为 1.0。
 */
export const REPLAY_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1] as const
export const DEFAULT_REPLAY_SPEED = 1
/** daemon 轨迹接口的兜底超时（毫秒）：纯浏览器/dev 环境下没有该接口，不能让界面一直等。 */
export const TRAJECTORY_STORE_TIMEOUT_MS = 10_000
/** 导入文件可能包含整库，给更长的等待时间。 */
export const TRAJECTORY_IMPORT_TIMEOUT_MS = 60_000
export const TRAJECTORY_EXPORT_FORMAT = 'litearm-studio.trajectories'

export type TrajectorySample = {
  /** 相对录制起点的秒数：首点 0，之后严格递增；裁剪首部后首点可大于 0。 */
  t: number
  q: number[]
  /** 关节角速度（rad/s）：回放时作为 `joint_follow` 的速度前馈（按倍率缩放）。 */
  dq: number[]
}

export type Trajectory = {
  id: string
  name: string
  samples: TrajectorySample[]
  createdAt: number
}

/** 轨迹库列表项：只含元数据，采样点按需从 daemon 读取。 */
export type TrajectoryMeta = {
  id: string
  name: string
  createdAt: number
  sampleCount: number
  durationMs: number
}

/** 本地 daemon 请求的结局；`unavailable` 表示没有 daemon（纯浏览器/dev），可回退 localStorage。 */
export type DaemonOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'unavailable' }
  | { kind: 'error'; error: string; detail: string }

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

export function trajectoryToMeta(trajectory: Trajectory): TrajectoryMeta {
  return {
    id: trajectory.id,
    name: trajectory.name,
    createdAt: trajectory.createdAt,
    sampleCount: trajectory.samples.length,
    durationMs: trajectoryDurationMs(trajectory.samples),
  }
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

function isTrajectoryMeta(value: unknown): value is TrajectoryMeta {
  if (!value || typeof value !== 'object') return false
  const m = value as Record<string, unknown>
  return (
    typeof m.id === 'string' &&
    m.id.trim().length > 0 &&
    typeof m.name === 'string' &&
    isFiniteNumber(m.createdAt) &&
    typeof m.sampleCount === 'number' &&
    Number.isInteger(m.sampleCount) &&
    m.sampleCount >= MIN_TRAJECTORY_SAMPLES &&
    m.sampleCount <= MAX_TRAJECTORY_SAMPLES &&
    isFiniteNumber(m.durationMs) &&
    m.durationMs >= 0
  )
}

export function normalizeTrajectoryMetaList(value: unknown): TrajectoryMeta[] {
  if (!Array.isArray(value)) return []
  return value.filter(isTrajectoryMeta).map((m) => ({
    id: m.id,
    name: m.name,
    createdAt: m.createdAt,
    sampleCount: m.sampleCount,
    durationMs: m.durationMs,
  }))
}

function isTrajectory(value: unknown): value is Trajectory {
  if (!value || typeof value !== 'object') return false
  const t = value as Record<string, unknown>
  if (
    typeof t.id !== 'string' ||
    typeof t.name !== 'string' ||
    !isFiniteNumber(t.createdAt) ||
    !Array.isArray(t.samples) ||
    t.samples.length < MIN_TRAJECTORY_SAMPLES ||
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

/** 校验并过滤任意来源（localStorage / daemon 应答）的轨迹列表，按上限截断。 */
export function normalizeTrajectoryList(
  value: unknown,
  max: number = MAX_TRAJECTORIES,
): Trajectory[] {
  if (!Array.isArray(value)) return []
  return value.filter(isTrajectory).slice(0, Math.max(0, max))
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
    storage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify(trajectories))
    return true
  } catch {
    // Quota or a private-mode storage that throws: the UI keeps the in-memory list.
    return false
  }
}

const TRAJECTORY_LIBRARY_URL = '/api/trajectories'

function trajectoryUrl(id: string): string {
  return `${TRAJECTORY_LIBRARY_URL}/${encodeURIComponent(id)}`
}

async function daemonJsonRequest<T>(
  url: string,
  init: RequestInit,
  parse: (body: Record<string, unknown>) => T | null,
  timeoutMs: number | null = TRAJECTORY_STORE_TIMEOUT_MS,
): Promise<DaemonOutcome<T>> {
  const doFetch = typeof fetch === 'function' ? fetch : null
  if (!doFetch) return { kind: 'unavailable' }
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout =
    timeoutMs === null
      ? null
      : new Promise<DaemonOutcome<T>>((resolve) => {
          timer = setTimeout(() => {
            controller.abort()
            resolve({ kind: 'unavailable' })
          }, timeoutMs)
        })
  const request = (async (): Promise<DaemonOutcome<T>> => {
    try {
      const res = await doFetch(url, {
        ...init,
        cache: 'no-store',
        signal: controller.signal,
      })
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (!body || typeof body !== 'object') return { kind: 'unavailable' }
      if (body.ok === true) {
        const value = parse(body)
        return value === null ? { kind: 'unavailable' } : { kind: 'ok', value }
      }
      if (body.ok === false) {
        const error = typeof body.error === 'string' ? body.error : 'failed'
        const detail =
          typeof body.detail === 'string' && body.detail
            ? body.detail
            : typeof body.error === 'string'
              ? body.error
              : ''
        return { kind: 'error', error, detail }
      }
      return { kind: 'unavailable' }
    } catch {
      return { kind: 'unavailable' }
    }
  })()
  try {
    return timeout === null ? await request : await Promise.race([request, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 从本地 daemon 读取轨迹库元数据与当前条数上限（`GET /api/trajectories`）。 */
export function loadTrajectoryLibraryFromDaemon(): Promise<
  DaemonOutcome<{ trajectories: TrajectoryMeta[]; maxTrajectories: number }>
> {
  return daemonJsonRequest(TRAJECTORY_LIBRARY_URL, { method: 'GET' }, (body) => {
    if (!Array.isArray(body.trajectories)) return null
    if (
      typeof body.maxTrajectories !== 'number' ||
      !Number.isInteger(body.maxTrajectories) ||
      body.maxTrajectories < 1
    ) {
      return null
    }
    return {
      trajectories: normalizeTrajectoryMetaList(body.trajectories),
      maxTrajectories: body.maxTrajectories,
    }
  })
}

/** 按 id 读取单条完整轨迹（含采样点）。 */
export function fetchTrajectoryFromDaemon(id: string): Promise<DaemonOutcome<Trajectory>> {
  return daemonJsonRequest(trajectoryUrl(id), { method: 'GET' }, (body) => {
    return isTrajectory(body.trajectory) ? body.trajectory : null
  })
}

/** 新增或替换一条轨迹（`PUT /api/trajectories/{id}`）。 */
export function saveTrajectoryToDaemon(
  trajectory: Trajectory,
): Promise<DaemonOutcome<TrajectoryMeta>> {
  return daemonJsonRequest(
    trajectoryUrl(trajectory.id),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trajectory }),
    },
    (body) => (isTrajectoryMeta(body.trajectory) ? body.trajectory : null),
  )
}

export function renameTrajectoryInDaemon(
  id: string,
  name: string,
): Promise<DaemonOutcome<TrajectoryMeta>> {
  return daemonJsonRequest(
    trajectoryUrl(id),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    },
    (body) => (isTrajectoryMeta(body.trajectory) ? body.trajectory : null),
  )
}

export function deleteTrajectoryFromDaemon(id: string): Promise<DaemonOutcome<boolean>> {
  return daemonJsonRequest(trajectoryUrl(id), { method: 'DELETE' }, (body) => {
    return typeof body.deleted === 'boolean' ? body.deleted : null
  })
}

export type TrajectoryExportResult =
  | { saved: true; path: string; exported: number }
  | { saved: false; reason: 'no-window' | 'cancelled' }

/** 让 daemon 逐条读盘并直接写文件（原生保存对话框）；大库导出不经过页面内存。 */
export function exportTrajectoriesOnDaemon(
  ids: string[],
): Promise<DaemonOutcome<TrajectoryExportResult>> {
  return daemonJsonRequest(
    `${TRAJECTORY_LIBRARY_URL}/export`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    },
    (body) => {
      if (body.saved === true && typeof body.path === 'string') {
        return {
          saved: true,
          path: body.path,
          exported: typeof body.exported === 'number' ? body.exported : ids.length,
        }
      }
      if (
        body.saved === false &&
        (body.reason === 'no-window' || body.reason === 'cancelled')
      ) {
        return { saved: false, reason: body.reason }
      }
      return null
    },
    null,
  )
}

export function importTrajectoriesToDaemon(
  source: { path: string } | { content: string },
): Promise<DaemonOutcome<TrajectoryMeta[]>> {
  return daemonJsonRequest(
    `${TRAJECTORY_LIBRARY_URL}/import`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(source),
    },
    (body) => {
      if (!Array.isArray(body.imported)) return null
      const metas = normalizeTrajectoryMetaList(body.imported)
      return metas.length === body.imported.length ? metas : null
    },
    TRAJECTORY_IMPORT_TIMEOUT_MS,
  )
}

export function canAddTrajectory(
  list: readonly unknown[],
  max: number = MAX_TRAJECTORIES,
): boolean {
  return list.length < max
}

export function addTrajectory<T>(list: T[], trajectory: T): T[] {
  return [trajectory, ...list]
}

export function removeTrajectory<T extends { id: string }>(list: T[], id: string): T[] {
  return list.filter((t) => t.id !== id)
}

export function renameTrajectory<T extends { id: string; name: string }>(
  list: T[],
  id: string,
  name: string,
): T[] {
  const trimmed = name.trim()
  if (!trimmed) return list
  return list.map((t) => (t.id === id ? { ...t, name: trimmed } : t))
}

/**
 * 采样点编辑器的校验错误（`index` / `joint` 均为 0 基下标，界面展示时 +1）。
 */
export type TrajectoryValidationError =
  | { code: 'tooFew'; min: number }
  | { code: 'tooMany'; max: number }
  | { code: 'jointCount'; index: number; joints: number }
  | { code: 'invalidTime'; index: number }
  | { code: 'timeOrder'; index: number }
  | { code: 'invalidNumber'; index: number; joint: number }
  | { code: 'invalidVelocity'; index: number }
  | { code: 'outOfLimit'; index: number; joint: number; min: number; max: number }

export type ValidateTrajectoryOptions = {
  /** 期望的关节数；不传时取首点 `q` 的长度。 */
  jointCount?: number
  /**
   * daemon `get_joint_params` 读回的软限位表；缺省或某轴缺项时按 `JOINT_LIMITS`
   * 对应轴兜底，表长之外再按 ±π 兜底（与关节滑条的 `limitsOf` 一致）。
   */
  limits?: readonly JointLimits[] | null
}

/** 取某轴的软限位：优先 daemon 限位，其次内置 `JOINT_LIMITS`，最后 ±π。 */
export function jointLimitFor(
  joint: number,
  limits?: readonly JointLimits[] | null,
): JointLimits {
  return limits?.[joint] ?? JOINT_LIMITS[joint] ?? { min: -Math.PI, max: Math.PI }
}

function cloneSample(s: TrajectorySample): TrajectorySample {
  return { t: s.t, q: [...s.q], dq: [...s.dq] }
}

/** 深拷贝采样点数组，避免编辑器草稿改到轨迹库里的原始对象。 */
export function cloneTrajectorySamples(samples: readonly TrajectorySample[]): TrajectorySample[] {
  return samples.map(cloneSample)
}

/**
 * 解析单个关节输入框：只接受十进制有限数值（拒绝空串、NaN、Infinity、十六进制等）。
 * 返回 `null` 表示无效输入。
 */
export function parseJointInput(raw: string): number | null {
  const text = raw.trim()
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

/**
 * 校验编辑后的采样点（也是保存前的最后一道检查）。
 *
 * 不变量：至少 2 点、至多 60000 点；时间有限且非负、严格递增；所有采样点关节数
 * 与 `jointCount` 一致且 `q`/`dq` 等长；数值全部有限；`q` 落在该关节的控制器软
 * 限位内（`options.limits`，缺省回退 `JOINT_LIMITS`）。`dq` 是回放时送给
 * `joint_follow` 的速度前馈，这里只要求有限，不限制范围。
 */
export function validateTrajectorySamples(
  samples: readonly TrajectorySample[],
  options: ValidateTrajectoryOptions = {},
): TrajectoryValidationError | null {
  if (!Array.isArray(samples) || samples.length < MIN_TRAJECTORY_SAMPLES) {
    return { code: 'tooFew', min: MIN_TRAJECTORY_SAMPLES }
  }
  if (samples.length > MAX_TRAJECTORY_SAMPLES) {
    return { code: 'tooMany', max: MAX_TRAJECTORY_SAMPLES }
  }
  const first = samples[0]
  const expectedJoints =
    options.jointCount ?? (Array.isArray(first?.q) ? first.q.length : 0)
  if (!Number.isInteger(expectedJoints) || expectedJoints <= 0) {
    return { code: 'jointCount', index: 0, joints: 1 }
  }
  const limits = options.limits ?? null
  let prevT: number | null = null
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]
    if (!sample || typeof sample !== 'object') {
      return { code: 'jointCount', index: i, joints: expectedJoints }
    }
    if (!isFiniteNumber(sample.t) || sample.t < 0) {
      return { code: 'invalidTime', index: i }
    }
    if (prevT !== null && sample.t <= prevT) {
      return { code: 'timeOrder', index: i }
    }
    prevT = sample.t
    if (
      !Array.isArray(sample.q) ||
      !Array.isArray(sample.dq) ||
      sample.q.length !== expectedJoints ||
      sample.dq.length !== expectedJoints
    ) {
      return { code: 'jointCount', index: i, joints: expectedJoints }
    }
    for (let j = 0; j < expectedJoints; j++) {
      const value = sample.q[j]
      if (!isFiniteNumber(value)) {
        return { code: 'invalidNumber', index: i, joint: j }
      }
      const limit = jointLimitFor(j, limits)
      if (value < limit.min || value > limit.max) {
        return { code: 'outOfLimit', index: i, joint: j, min: limit.min, max: limit.max }
      }
    }
    if (!sample.dq.every(isFiniteNumber)) {
      return { code: 'invalidVelocity', index: i }
    }
  }
  return null
}

/**
 * 修改单个采样点的关节角 `q`（时间戳 `t` 不变），并重算该点的 `dq`。
 *
 * `dq` 是录制时 SDK 状态帧的关节角速度，回放时 `litearm_tool_trajectory.play`
 * 把它乘以回放倍率作为 `joint_follow` 的速度前馈下发。只改 `q` 而保留旧的 `dq`
 * 会让前馈方向/大小与新目标不一致，因此仅对改动点按相邻采样点做有限差分重算
 * （首点前向、末点后向、中间中心差分）；其余采样点以及删除/裁剪后留下的点都保留
 * 原始时间戳与录制时的 `dq`，不触碰未编辑的部分。相邻时间差不合法时保留原 `dq`，
 * 交给 `validateTrajectorySamples` 报错。
 */
export function editTrajectorySample(
  samples: readonly TrajectorySample[],
  index: number,
  q: readonly number[],
): TrajectorySample[] {
  if (!Number.isInteger(index) || index < 0 || index >= samples.length) {
    return cloneTrajectorySamples(samples)
  }
  const target = samples[index]
  const nextQ = [...q]
  let nextDq = [...target.dq]
  if (samples.length >= 2) {
    const a = index === 0 ? 0 : index - 1
    const b = index === samples.length - 1 ? samples.length - 1 : index + 1
    const dt = samples[b].t - samples[a].t
    const qa = a === index ? nextQ : samples[a].q
    const qb = b === index ? nextQ : samples[b].q
    if (
      Number.isFinite(dt) &&
      dt > 0 &&
      qa.length === qb.length &&
      qa.length === nextQ.length
    ) {
      nextDq = qa.map((value, j) => (qb[j] - value) / dt)
    }
  }
  return samples.map((sample, i) =>
    i === index ? { t: target.t, q: nextQ, dq: nextDq } : cloneSample(sample),
  )
}

/** 删除单个采样点；其余采样点的时间戳与 `dq` 原样保留。 */
export function deleteTrajectorySample(
  samples: readonly TrajectorySample[],
  index: number,
): TrajectorySample[] {
  if (!Number.isInteger(index) || index < 0 || index >= samples.length) {
    return cloneTrajectorySamples(samples)
  }
  return samples.filter((_, i) => i !== index).map(cloneSample)
}

/**
 * 从首尾各裁掉指定数量的采样点；返回剩余采样点（时间戳原样保留），
 * 计数非法或会裁掉全部采样点时返回 `null`。
 */
export function trimTrajectorySamples(
  samples: readonly TrajectorySample[],
  headCount: number,
  tailCount: number,
): TrajectorySample[] | null {
  if (
    !Number.isInteger(headCount) ||
    !Number.isInteger(tailCount) ||
    headCount < 0 ||
    tailCount < 0 ||
    headCount + tailCount >= samples.length
  ) {
    return null
  }
  return samples.slice(headCount, samples.length - tailCount).map(cloneSample)
}

/**
 * 用编辑后的采样点替换库中对应轨迹，保持 `id` / `name` / `createdAt` 不变；
 * 找不到该 id 时原样返回列表。
 */
export function updateTrajectorySamples<T extends { id: string; samples: TrajectorySample[] }>(
  list: T[],
  id: string,
  samples: TrajectorySample[],
): T[] {
  let changed = false
  const next = list.map((trajectory) => {
    if (trajectory.id !== id) return trajectory
    changed = true
    return { ...trajectory, samples: cloneTrajectorySamples(samples) }
  })
  return changed ? next : list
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

/** 导出文件名的基础部分：去掉路径分隔符/控制字符等文件系统不接受的字符。 */
export function trajectoryExportBaseName(name: string): string {
  const cleaned = Array.from(name.trim())
    .map((ch) =>
      '\\/:*?"<>|'.includes(ch) || ch.charCodeAt(0) < 0x20 ? '_' : ch,
    )
    .join('')
    .slice(0, 80)
    .trim()
  return cleaned || 'trajectory'
}

export function buildTrajectoryExportJson(
  trajectories: readonly Trajectory[],
  exportedAt: Date = new Date(),
): string {
  return JSON.stringify({
    format: TRAJECTORY_EXPORT_FORMAT,
    version: 1,
    exportedAt: exportedAt.toISOString(),
    trajectories: trajectories.map((trajectory) => ({
      id: trajectory.id,
      name: trajectory.name,
      createdAt: trajectory.createdAt,
      samples: trajectory.samples.map((s) => ({ t: s.t, q: [...s.q], dq: [...s.dq] })),
    })),
  })
}

/**
 * 解析导入的轨迹 JSON（导出包装对象或旧版 trajectories.json 数组）。
 * 形状不对时返回 `null`。
 */
export function parseTrajectoryImport(text: string): Trajectory[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).trajectories)
      ? ((parsed as Record<string, unknown>).trajectories as unknown[])
      : null
  if (!items || items.length === 0) return null
  const result: Trajectory[] = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') return null
    const r = raw as Record<string, unknown>
    const id = typeof r.id === 'string' && r.id.trim() ? r.id : newTrajectoryId()
    const name = typeof r.name === 'string' ? r.name : ''
    const createdAt = isFiniteNumber(r.createdAt) ? r.createdAt : Date.now()
    const candidate = { id, name, createdAt, samples: r.samples } as unknown as Trajectory
    if (!isTrajectory(candidate)) return null
    result.push({
      id,
      name,
      createdAt,
      samples: cloneTrajectorySamples(candidate.samples),
    })
  }
  return result
}
