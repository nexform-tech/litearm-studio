import type { CommandError } from './socket'
import { DaemonSocket, REQUEST_TIMEOUT_MS } from './socket'
import { formatArmError } from './errors'
import type { DaemonErrorInfo } from './errors'
import i18n from '@/i18n'
import {
  fileToBase64,
  normalizeFirmwareProgress,
  normalizeFirmwareResult,
  normalizeFirmwareStatus,
} from './firmware'
import type {
  FirmwareImageSummary,
  FirmwareProgress,
  FirmwareResult,
  FirmwareStatus,
} from './firmware'
import type {
  TuningApplyResult,
  TuningCatalog,
  TuningFileSource,
  TuningHyyApplyResult,
  TuningHyyPreview,
  TuningMotionRow,
  TuningPresetPreview,
  TuningSnapshot,
} from './tuning'
import { EMPTY_ZEROING_STATE, normalizeZeroingState } from './zeroing'
import type { ZeroingState } from './zeroing'

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error' | 'upgrading'

/** daemon `conn` 帧的连接信息（计划 3.1）。 */
export type ConnInfo = {
  status: string
  port: string | null
  firmware: string
  n: number
  cart: boolean
  /**
   * `cart` 为假时的成因之一：**探测没问出来**。
   *
   * 连接时 SDK 会探测固件的笛卡尔规划能力；那三帧若全无应答（本硬件的 USB CDC 上行有已知
   * 丢帧），SDK 会 fail-closed 地当"不支持"，同时把这一情形单独记下来 —— 因为**下一步动作
   * 不同**：一个是查链路，一个是刷固件。守护进程把它随 `conn` 帧一起发（见 `arm_info`）。
   *
   * ⚠ 两种成因都要把笛卡尔关掉（SDK 那边同样会拒），**只有说法不同**。
   */
  cartProbeSilent: boolean
  error: string | null
}

/**
 * daemon `hello` 帧的版本信息。
 *
 * ⚠ 它只在**握手时**来一条，所以必须自己存下来 —— 激活时要把它随诊断信息一起发给服务端，
 * 而那时早就过了握手那一刻。
 */
export type HelloInfo = {
  daemon: string
  sdk: string
}

/** daemon `ownership` 帧里的一台设备（issue #334）。 */
export type OwnershipDevice = {
  id: string
  kind: 'arm' | 'gripper' | string
  label: string
  address?: string
  owner: string | null
  ownerLabel?: string
  mode: string | null
  since: number | null
  abnormal: { reason: string; message: string; at: number } | null
}

/** daemon `ownership` 帧 —— 设备身份、当前持有者与异常释放标记。 */
export type OwnershipSnapshot = {
  devices: OwnershipDevice[]
  revision: number
}

/** 手动模式此刻能不能占有机械臂（自动连接只在这种情况下发 `connect`）。 */
export function manualMayOwnArm(snapshot: OwnershipSnapshot | null): boolean {
  if (!snapshot) return true
  return snapshot.devices.every(
    (d) =>
      d.kind !== 'arm' ||
      ((d.owner === null || d.owner === 'manual') && d.abnormal === null),
  )
}

/** 当前挡着手动控制的机械臂设备（被其它持有者占用或异常释放）；没有则 `null`。 */
export function conflictingArmDevice(
  snapshot: OwnershipSnapshot | null,
): OwnershipDevice | null {
  if (!snapshot) return null
  return (
    snapshot.devices.find(
      (d) =>
        d.kind === 'arm' &&
        ((d.owner !== null && d.owner !== 'manual') || d.abnormal !== null),
    ) ?? null
  )
}

export type ConnectConflict = { device: DaemonErrorInfo['device']; holder: DaemonErrorInfo['holder'] }

/** 等 ownership 握手帧的上限（毫秒）—— 旧版 daemon 不发这帧时退回旧行为。 */
export const OWNERSHIP_HANDSHAKE_WAIT_MS = 500

/** daemon `state` 帧归一化后的机械臂状态（计划 3.3）。 */
export type RobotState = {
  q: number[]
  dq: number[]
  tau: number[]
  errs: number[]
  temps: { mosTemp: number; coilTemp: number }[]
  fault: { joint: number; errCode: number }[]
  mode: number
  modeName: string
  flags: number
  flagNames: string[]
  jointFault: number
  faultAxes: number[]
  enabled: boolean
  cartBusy: boolean
  faulted: boolean
  faultDetail: string
  /** 固件 1.12.3+ 状态帧 flags bit11：可以按需查询 0x51 故障详情。 */
  faultDetailAvailable: boolean
  /** 0x51（或 1.12.2 状态帧）给出的按轴原因码，`joint` 为 1 基轴号。 */
  faultReasons: { joint: number; reason: number }[]
  /** 整臂掉线刚性持位的首次原因码（`DROP_R_*`，0 = 无）。 */
  dropHoldReason: number
  /** 0x51 应答里的锁存拍与 cause 位；未取到详情时为 0。 */
  faultTick: number
  faultCause: number
  seq: number
  state: string
}

/** 轨迹回放的一条采样：`t` 为相对录制起点的秒数（首点 0、严格递增），`q`/`dq` 同轴数。 */
export type TrajectoryReplaySample = { t: number; q: number[]; dq: number[] }

/** 流式回放的三个阶段：接近起点 / 按记录节奏流式送 `joint_follow` / 结束保持。 */
export type TrajectoryReplayPhase = 'approach' | 'stream' | 'hold'

/** `trajectory_progress` 广播帧归一化后的进度（`current` 从 1 开始）。 */
export type TrajectoryReplayProgress = {
  phase: TrajectoryReplayPhase
  current: number
  total: number
  elapsedMs: number
  durationMs: number
}

/** `trajectory_replay` 命令的终局应答。 */
export type TrajectoryReplayResult = {
  frames: number
  lateTicks: number
  elapsedMs: number
  interrupted: boolean
  total: number
}

/** `trajectory_record_progress` 广播帧归一化后的录制进度。 */
export type TrajectoryRecordProgress = {
  count: number
  elapsedMs: number
}

/** `trajectory_record` 命令的终局应答：停止后返回本轮全部采样。 */
export type TrajectoryRecordResult = {
  samples: TrajectoryReplaySample[]
  count: number
  durationMs: number
}

/** SDK 原生 6 元组 `[x, y, z, rx, ry, rz]`（计划 3.4）。 */
export type Pose6 = [number, number, number, number, number, number]

/**
 * daemon `movel` 应答（SDK `move_l(wait=True)` 的 `CartPlan` 经 `statemap.jsonable`
 * 序列化）。`ok` 只说明固件受理并规划出来了；`settled` 才是停稳后回读 TCP 与目标
 * 比对（6mm / 0.03rad）的到位结论 —— `settled=false` 可能停在半路或残差超差。
 * 旧版守护进程/测试替身可能回 `null`：那是"没有到位信息"，不是成功也不是失败。
 */
export type MovelResult = {
  ok?: boolean
  err?: number
  n_wp?: number
  plan_us?: number
  started_busy?: boolean
  settled?: boolean
  q_final?: number[]
  settle_err_rad?: number
}

/** 逆解结果：固件模型的 **7 轴**关节角，与所连机械臂的关节数无关
 *  （daemon 原样回传 SDK `Arm.ik()` 的输出）。 */
export type JointVector7 = [number, number, number, number, number, number, number]

/** 读到了授权记录时的形状（daemon `license` 命令，见 `docs/ACTIVATION.md`）。 */
export type LicenseRecord = {
  supported: true
  /** 固件原生的 state 码：0=未激活 / 1=已激活 / 2=已激活且产线模式。 */
  state: number
  /** `state` 的可读名；认不出的码带原值回（`unknown_state_7`）。 */
  stateName: string
  activated: boolean
  /** `flags` bit0 = 产线码。⚠ 它**不表示**激活与否，别拿它替代 `activated`。 */
  factoryMode: boolean
  /** 记录版本（固件当前 1）。 */
  ver: number
  /** 24 位小写 hex —— **厂商签发凭据时要的就是这一串**。 */
  uid: string
  custId: number
  /** 签发日 `YYYYMMDD`；未激活时恒 0。 */
  issued: number
  flags: number
}

/**
 * 授权记录的三态读取结果。
 *
 * `supported` 刻意**不是一个布尔** —— 三种情况对用户说的话完全不同：
 *  · `true`  —— 读到了记录（未激活也是正常返回，`activated === false`）；
 *  · `false` —— 固件明确回 `ERR{0x2F,0x00}`：这台固件没有授权命令（固件 1.8.0 起才有）；
 *  · `null`  —— 本次没读到。⚠ 今天旧固件走的就是这一条：SDK 的探测帧读不到那条 ERR，
 *              于是等满 1s 抛超时（见 daemon `session._license_dict` 的说明）。
 */
export type LicenseSnapshot = LicenseRecord | { supported: false } | { supported: null }

/**
 * 注册信息 —— 会随设备 UID 一起发给激活服务。
 *
 * ⚠ **字段集合以激活网站的表单为准**（`litearm-activation/src/lib/validation.ts`）：
 * `name` / `organization` 与网站表单的 `contactName` / `company` 是同一个输入框，
 * 其余六个键名与网站逐字相同。改这里必须同时改守护进程 `activation._CONTACT_RULES`
 * 与同意书（`ActivationConsent.tsx`）。
 */
export type ActivationContact = {
  name: string
  phone: string
  organization: string
  wechatId: string
  email: string
  region: string
  industry: string
  purpose: string
}

/**
 * 提交给激活服务的请求体。
 *
 * ⚠ 界面**不再**逐字渲染这个对象（"将要发送的内容"预览已去掉），字段的披露改由
 * 《激活注册信息同意书》逐项列出来承担（`ActivationConsent.tsx` 的 `CONSENT_ITEMS`）：
 * 字段增减必须同时改那份文案，不许在这里偷偷加东西。内网地址/主机名**刻意不采集** ——
 * IP 由服务端在收到请求时自己记，比客户端自报可信。
 */
export type ActivationRequest = {
  uid: string
  contact: ActivationContact
  /**
   * 只有**一份**同意（激活注册信息同意书），它覆盖请求里的每一项 —— 所以这里没有逐项开关。
   * `granted: false` 的请求会被本地程序当场拒（`consent_required`）：同意是硬门禁，判在
   * 守护进程那一层，界面上的按钮禁用只是方便。
   */
  consent: { granted: boolean }
  /** 版本号这类环境信息，与联系人字段在同一份同意书里逐项列出。 */
  diagnostics: { studio: string; sdk: string; firmware: string }
  /** 预留：订单号/激活码那一层。今天界面上没有这个输入框。 */
  code?: string
}

/** `get_joint_params` 单轴参数（键名与 SDK 一致，snake_case）。 */
export type JointParams = {
  idx: number
  kp: number
  kd: number
  tau_max: number
  q_min: number
  q_max: number
}

type Listener = () => void

/** 固件关节速度上限的最小值（1.12.3：J1/J2/J5–J7=2.0，J3/J4=1.75 rad/s）。 */
const JOINT_SPEED_LIMIT_RAD_S = 1.75
const JOINT_MOVE_TIMEOUT_MARGIN_MS = 5_000
/** daemon 给传输层的余量（与 server 的 `COMMAND_TIMEOUT_HEADROOM_S` 对齐）。 */
const COMMAND_TIMEOUT_HEADROOM_MS = 15_000
/** 客户端 socket 兜底再比 daemon 的应答晚 15s（与默认 60s → 75s 同口径）。 */
const REQUEST_TIMEOUT_HEADROOM_MS = 15_000

/**
 * `movej`/`movej_sync` 的请求兜底超时（毫秒）：按最大关节行程与倍率估算，与
 * daemon 的 `joint_move_timeout_s` 同口径。低于默认值时仍用 `REQUEST_TIMEOUT_MS`。
 */
export function jointMoveTimeoutMs(
  q: unknown,
  currentQ: unknown,
  speed: unknown,
): number {
  if (!Array.isArray(q) || q.length === 0) return REQUEST_TIMEOUT_MS
  const target = q.map(Number)
  if (target.some((v) => !Number.isFinite(v))) return REQUEST_TIMEOUT_MS
  const v = speed == null ? 1 : Number(speed)
  if (!Number.isFinite(v) || v <= 0) return REQUEST_TIMEOUT_MS
  const current =
    Array.isArray(currentQ) && currentQ.length === target.length
      ? currentQ.map(Number)
      : null
  const travel =
    current && current.every((x) => Number.isFinite(x))
      ? Math.max(...target.map((t, i) => Math.abs(t - current[i])))
      : Math.max(...target.map((t) => Math.abs(t))) + Math.PI
  const needed =
    (travel / (v * JOINT_SPEED_LIMIT_RAD_S)) * 1000 +
    JOINT_MOVE_TIMEOUT_MARGIN_MS +
    COMMAND_TIMEOUT_HEADROOM_MS +
    REQUEST_TIMEOUT_HEADROOM_MS
  return Math.max(REQUEST_TIMEOUT_MS, Math.ceil(needed))
}

/** 关节点动 RPC 在按住期间阻塞；比服务端 600s 上限晚 15s。 */
const JOINT_JOG_TIMEOUT_MS = 615_000

/** 轨迹回放 socket 兜底比 daemon 服务端预算（duration/speed + 60s）再晚 15s。 */
const TRAJECTORY_REPLAY_TIMEOUT_HEADROOM_MS = 75_000

/**
 * `trajectory_replay` 的 socket 兜底超时（毫秒）：按整条轨迹的记录时长与回放倍率估算。
 * 空列表或时间戳非法时退回默认值（daemon 会当场拒绝，不需要为一条坏请求等更久）。
 */
export function trajectoryReplayTimeoutMs(samples: unknown, speed: unknown = 1): number {
  if (!Array.isArray(samples) || samples.length === 0) return REQUEST_TIMEOUT_MS
  const first = samples[0] as { t?: unknown } | null | undefined
  const last = samples[samples.length - 1] as { t?: unknown } | null | undefined
  const t0 = typeof first?.t === 'number' ? first.t : Number.NaN
  const t1 = typeof last?.t === 'number' ? last.t : Number.NaN
  const s = speed == null ? 1 : Number(speed)
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(s) || s <= 0) {
    return REQUEST_TIMEOUT_MS
  }
  const durationMs = (t1 - t0) * 1000
  if (!Number.isFinite(durationMs) || durationMs <= 0) return REQUEST_TIMEOUT_MS
  return Math.max(
    REQUEST_TIMEOUT_MS,
    Math.round(durationMs / s) + TRAJECTORY_REPLAY_TIMEOUT_HEADROOM_MS,
  )
}

/** 归一化 `trajectory_progress` 帧；认不出的相位退成 `stream`，字段全部防守式取数。 */
export function normalizeTrajectoryReplayProgress(raw: unknown): TrajectoryReplayProgress {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const phase: TrajectoryReplayPhase =
    r.phase === 'approach' || r.phase === 'stream' || r.phase === 'hold' ? r.phase : 'stream'
  return {
    phase,
    current: finiteNum(r.current),
    total: finiteNum(r.total),
    elapsedMs: finiteNum(r.elapsedMs),
    durationMs: finiteNum(r.durationMs),
  }
}

/** 归一化 `trajectory_replay` 的终局应答。 */
export function normalizeTrajectoryReplayResult(raw: unknown): TrajectoryReplayResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    frames: finiteNum(r.frames),
    lateTicks: finiteNum(r.lateTicks),
    elapsedMs: finiteNum(r.elapsedMs),
    interrupted: r.interrupted === true,
    total: finiteNum(r.total),
  }
}

/** 归一化 `trajectory_record_progress` 帧。 */
export function normalizeTrajectoryRecordProgress(raw: unknown): TrajectoryRecordProgress {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    count: finiteNum(r.count),
    elapsedMs: finiteNum(r.elapsedMs),
  }
}

/** 归一化 `trajectory_record` 的终局应答；非法采样点被丢弃。 */
export function normalizeTrajectoryRecordResult(raw: unknown): TrajectoryRecordResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const samples: TrajectoryReplaySample[] = []
  if (Array.isArray(r.samples)) {
    for (const item of r.samples) {
      if (!item || typeof item !== 'object') continue
      const s = item as Record<string, unknown>
      if (typeof s.t !== 'number' || !Number.isFinite(s.t)) continue
      if (!Array.isArray(s.q) || !Array.isArray(s.dq)) continue
      if (s.q.length === 0 || s.q.length !== s.dq.length) continue
      if (!s.q.every((v) => typeof v === 'number' && Number.isFinite(v))) continue
      if (!s.dq.every((v) => typeof v === 'number' && Number.isFinite(v))) continue
      samples.push({
        t: s.t,
        q: [...(s.q as number[])],
        dq: [...(s.dq as number[])],
      })
    }
  }
  return {
    samples,
    count: samples.length,
    durationMs: finiteNum(r.durationMs),
  }
}

/**
 * `trajectory_record` 的 socket 兜底超时（毫秒）：daemon 侧上限 60000 点 @100Hz =
 * 600s，加 60s 余量（与 server 的 `TRAJECTORY_RECORD_TIMEOUT_S` 对齐）。
 */
export const TRAJECTORY_RECORD_TIMEOUT_MS = 660_000

function arraysEqual(a: number[] | undefined, b: number[] | undefined) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function num(v: unknown): number {
  return typeof v === 'number' && !Number.isNaN(v) ? v : 0
}

function finiteNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function numArray(v: unknown): number[] {
  return Array.isArray(v) ? v.map(num) : []
}

/**
 * 这条运动命令已被更新的一条接管 —— **不是失败**。
 *
 * 前端把最新目标发出去后，旧命令的 promise 仍会晚些落地（daemon 侧旧 `movej`
 * 要等满 `move_timeout` 才知道自己的目标没到）。调用方不该为它弹红框。
 */
export class MotionSupersededError extends Error {
  readonly superseded = true
  constructor() {
    super('superseded by a newer motion')
    this.name = 'MotionSupersededError'
  }
}

export function isMotionSuperseded(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { superseded?: unknown; kind?: unknown; err?: unknown }
  if (e.superseded === true) return true
  if (e.kind === 'MotionSupersededError') return true
  // daemon 的接管队列用 `MotionSupersededError` 结算**被替换的排队命令** ——
  // 它同样不是操作员要看的失败 (issue #281)。嵌套的 `err.kind` 是 WS 错误
  // 信封的形状；`e.kind` 是笛卡尔/直接错误对象的形状。
  return (
    !!e.err &&
    typeof e.err === 'object' &&
    (e.err as { kind?: unknown }).kind === 'MotionSupersededError'
  )
}

/**
 * 归一化 daemon 的 `state` 帧：保证消费方拿到的数组与数值字段均有效存在，
 * 缺失字段退化为空数组/零，杜绝渲染崩溃。daemon 正常情况下字段齐全。
 */
export function normalizeRobotState(raw: RobotState | null | undefined): RobotState | null {
  if (!raw) return null
  return {
    q: numArray(raw.q),
    dq: numArray(raw.dq),
    tau: numArray(raw.tau),
    errs: numArray(raw.errs),
    temps: Array.isArray(raw.temps)
      ? raw.temps.map((t) => ({ mosTemp: num(t?.mosTemp), coilTemp: num(t?.coilTemp) }))
      : [],
    fault: Array.isArray(raw.fault)
      ? raw.fault.map((f) => ({ joint: num(f?.joint), errCode: num(f?.errCode) }))
      : [],
    mode: num(raw.mode),
    modeName: typeof raw.modeName === 'string' ? raw.modeName : '',
    flags: num(raw.flags),
    flagNames: Array.isArray(raw.flagNames) ? raw.flagNames.map(String) : [],
    jointFault: num(raw.jointFault),
    faultAxes: numArray(raw.faultAxes),
    enabled: raw.enabled === true,
    cartBusy: raw.cartBusy === true,
    faulted: raw.faulted === true,
    faultDetail: typeof raw.faultDetail === 'string' ? raw.faultDetail : '',
    faultDetailAvailable: raw.faultDetailAvailable === true,
    faultReasons: Array.isArray(raw.faultReasons)
      ? raw.faultReasons
          .filter((r) => r && Number.isFinite(r.joint) && Number.isFinite(r.reason))
          .map((r) => ({ joint: num(r.joint), reason: num(r.reason) }))
      : [],
    dropHoldReason: num(raw.dropHoldReason),
    faultTick: num(raw.faultTick),
    faultCause: num(raw.faultCause),
    seq: num(raw.seq),
    state: typeof raw.state === 'string' ? raw.state : 'disabled',
  }
}

/**
 * 两份归一化状态的内容是否相同（**忽略每帧递增的 `seq`**）。
 *
 * daemon 以 50Hz 推状态，机械臂静止时只有 `seq` 在变。`_state` 若每帧换新引用，
 * `useSyncExternalStore` 的快照比较就永远认为"变了"，整页在静止时也以 20Hz 重渲染；
 * dev 下重渲染慢、并发渲染被下一帧打断，还会把 React 的嵌套更新计数推过上限，
 * 刷屏 "Maximum update depth exceeded" 并拖慢 3D 模型加载。内容没变就保留旧引用，
 * React 跳过重渲染；遥测订阅仍然按 20Hz 收到通知，只是读到同一份快照。
 */
function robotStatesEqual(a: RobotState, b: RobotState): boolean {
  if (
    a.mode !== b.mode ||
    a.modeName !== b.modeName ||
    a.flags !== b.flags ||
    a.jointFault !== b.jointFault ||
    a.enabled !== b.enabled ||
    a.cartBusy !== b.cartBusy ||
    a.faulted !== b.faulted ||
    a.faultDetail !== b.faultDetail ||
    a.faultDetailAvailable !== b.faultDetailAvailable ||
    a.dropHoldReason !== b.dropHoldReason ||
    a.faultTick !== b.faultTick ||
    a.faultCause !== b.faultCause ||
    a.state !== b.state
  ) {
    return false
  }
  if (
    !arraysEqual(a.q, b.q) ||
    !arraysEqual(a.dq, b.dq) ||
    !arraysEqual(a.tau, b.tau) ||
    !arraysEqual(a.errs, b.errs) ||
    !arraysEqual(a.faultAxes, b.faultAxes)
  ) {
    return false
  }
  if (a.flagNames.length !== b.flagNames.length) return false
  for (let i = 0; i < a.flagNames.length; i++) if (a.flagNames[i] !== b.flagNames[i]) return false
  if (a.temps.length !== b.temps.length) return false
  for (let i = 0; i < a.temps.length; i++) {
    if (a.temps[i].mosTemp !== b.temps[i].mosTemp || a.temps[i].coilTemp !== b.temps[i].coilTemp) return false
  }
  if (a.fault.length !== b.fault.length) return false
  for (let i = 0; i < a.fault.length; i++) {
    if (a.fault[i].joint !== b.fault[i].joint || a.fault[i].errCode !== b.fault[i].errCode) return false
  }
  if (a.faultReasons.length !== b.faultReasons.length) return false
  for (let i = 0; i < a.faultReasons.length; i++) {
    if (
      a.faultReasons[i].joint !== b.faultReasons[i].joint ||
      a.faultReasons[i].reason !== b.faultReasons[i].reason
    ) {
      return false
    }
  }
  return true
}

/** 命令被 daemon 拒绝时抛出的 Error，`err` 携带结构化错误信息。 */
export type ArmCommandError = CommandError

/**
 * 归一化 daemon 的 `license` 应答：认不出的形状一律折成"没读到"（`supported: null`）。
 *
 * ⚠ 判据是 `supported` 这个**显式**字段，不是"有没有 uid" —— 未激活的记录也回 UID，
 * 拿字段有无当判据会把"未激活"读成"读不到"。
 */
export function normalizeLicense(raw: unknown): LicenseSnapshot {
  if (!raw || typeof raw !== 'object') return { supported: null }
  const r = raw as Record<string, unknown>
  if (r.supported === false) return { supported: false }
  if (r.supported !== true) return { supported: null }
  return {
    supported: true,
    state: num(r.state),
    stateName: typeof r.stateName === 'string' ? r.stateName : '',
    activated: r.activated === true,
    factoryMode: r.factoryMode === true,
    ver: num(r.ver),
    uid: typeof r.uid === 'string' ? r.uid : '',
    custId: num(r.custId),
    issued: num(r.issued),
    flags: num(r.flags),
  }
}

/**
 * 拥有全应用唯一的 daemon WebSocket 连接：
 * 下行接收 hello/conn/state/res，上行发送 connect/disconnect/cmd。
 * status 与 state 两个独立的订阅通道，只关心连接状态的 UI（TopBar）不会
 * 因为每个状态帧重渲染。
 */
export class ArmClient {
  private _status: ConnectionStatus = 'disconnected'
  private _conn: ConnInfo | null = null
  private _state: RobotState | null = null
  private _motionPending = false
  /** 运动命令的代号。只有**最新**那条落地时才允许把 `motionBusy` 放回 false。 */
  private _motionSeq = 0
  private _activeMotionSeq = 0

  private _lastStateNotify = 0
  private _lastRawState: unknown = null
  private _cachedNormalizedState: RobotState | null = null

  /** 遥测状态（关节角/温度/力矩等）的最大通知频率：**本客户端**把通知压在
   *  每 50ms 一次（20Hz；daemon 那边以 50Hz 推送，见 `session.STATE_PUSH_INTERVAL_S`，
   *  别把两者混为一谈）。安全相关字段（状态串/故障）变化立即通知，不受此限。
   *  ⚠ 不要回到 100ms：数字/滑条与 3D 的快订阅并排看时，"数字慢半拍"会被当成
   *    反馈速度问题；20Hz 是整页重渲染成本与可读性的折中。 */
  private static readonly STATE_NOTIFY_INTERVAL_MS = 50

  private statusListeners = new Set<Listener>()
  private stateListeners = new Set<Listener>()
  private stateFastListeners = new Set<Listener>()
  private motionListeners = new Set<Listener>()
  // 固件升级的进度/终局走**广播帧**（不是 RPC 应答）—— 烧录可能几十秒，超过
  // daemon 的命令超时，而且进 DFU 之后没有会话可问。所以这里与 `state` 同形：
  // 一组订阅者，帧到了就通知。
  private firmwareProgressListeners = new Set<(p: FirmwareProgress) => void>()
  private firmwareResultListeners = new Set<(r: FirmwareResult) => void>()
  // 轨迹回放的逐样本进度同样走广播帧：长 RPC 期间 daemon 按 100Hz 流式回放，进度帧
  // 与 `trajectory_replay` 的终局应答分开到达。
  private trajectoryProgressListeners = new Set<(p: TrajectoryReplayProgress) => void>()
  // 轨迹录制进度同样走广播帧 (`trajectory_record_progress`)。
  private trajectoryRecordProgressListeners = new Set<(p: TrajectoryRecordProgress) => void>()
  // 关节标零 (issue #273): daemon 在握手、命令应答与每次状态变化时发 `zero_state`。
  private _zeroing: ZeroingState = EMPTY_ZEROING_STATE
  private zeroingListeners = new Set<Listener>()

  /** `hello` 帧只来一条，存下来供激活时填写诊断信息（见 `versions`）。 */
  private _hello: HelloInfo | null = null

  /** 操作员在端口下拉里选的口；`null` = 交给 daemon 自己解析。 */
  private _pendingPort: string | null = null

  /**
   * 操作员**还要不要**一个机械臂会话 —— 链路重开时据此决定补不补那条 `connect`。
   *
   * ⚠ 它与"链路开不开"是两件事，别再让它们共用一个开关（见 `disconnect()` 的说明）：
   * `connect()` / 顶栏「连接」置 `true`，「断开连接」置 `false`。默认 `true` 与
   * "页面一打开就连"（`main.tsx`）同一条口径。
   */
  private _wantSession = true

  /** 最近一次成功握手的设备所有权快照（`ownership` 帧）；`null` = 还没有。 */
  private _ownership: OwnershipSnapshot | null = null
  private ownershipListeners = new Set<Listener>()

  /**
   * 自动连接 (`connectAuto`) 是否还在等所有权快照 —— 页面加载时只允许在
   * 手动模式持有设备或设备空闲时连接；别的持有者占着就不抢串口。
   */
  private _autoConnect = false
  private _autoConnectTimer: ReturnType<typeof setTimeout> | null = null
  /** 显式 `connect({ takeOver })` 在下一次 socket 打开时要带上的接管标记。 */
  private _pendingTakeover = false

  /**
   * 最近一次被 daemon 拒绝的 `connect` 的原因 —— **不是**连接失败：会话可能仍然
   * `connected`，只是"你这次改口没生效"。
   *
   * ⚠ 单独一个字段、**不**走 `socket.lastError`：拒绝改口时 daemon 没有动链路，也不会
   * 再发 `conn` 帧。把它塞进传输层的 `lastError` 并落 `error` 态，顶栏就会一边显示
   * 「连接失败」一边还连着、还能驱动机器 —— 那正是本功能要消灭的"界面说了设备没发生的
   * 事"。它只是给操作员的一句提示，由顶栏在既有的错误槽里显示。
   */
  private _connectError: string | null = null
  /** 被拒的 `connect` 若是所有权冲突，保留设备/持有者信息供界面给出「接管」。 */
  private _connectConflict: ConnectConflict | null = null
  /** 当前 `_connectError` 是否来自所有权冲突（冲突解除时一起清掉）。 */
  private _connectErrorIsConflict = false

  /** 共用的 daemon socket。默认自建一条，`armClient` 用默认值；夹爪注入同一条。 */
  readonly socket: DaemonSocket

  constructor(socket: DaemonSocket = new DaemonSocket()) {
    this.socket = socket
    // 一次连接上就请求连接机械臂（夹爪不自动连：它由页面显式连）。
    // ⚠ 走 `_connectFrame()` 而不是写死 `{t:'connect'}`：socket 还没打开时操作员先选了
    //   口再点连接，这次选择会存在 `_pendingPort` 里，等到这一帧才发出去 —— 否则那次
    //   选择会被静默丢掉，daemon 连的是自动发现到的另一台。
    this.socket.onOpen(() => {
      // ⚠ 只在**还想要会话**时补发：操作员按过「断开连接」之后，链路因为别的原因重开
      //   （daemon 重启、网线抖一下）不该把臂自己连回来 —— 那是"我说了断、它自己接上了"。
      if (!this._wantSession) return
      if (this._autoConnect) {
        // 自动连接先等 `ownership` 快照：设备被 VR / 遥操 / 升级占着就不发 connect。
        this._resolveAutoConnect()
        return
      }
      const takeover = this._pendingTakeover
      this._pendingTakeover = false
      this._sendConnectFrame(takeover)
    })
    this.socket.onFrame('conn', (msg) => this._applyConn(msg))
    this.socket.onFrame('hello', (msg) => this._applyHello(msg))
    this.socket.onFrame('ownership', (msg) => this._applyOwnership(msg))
    this.socket.onFrame('state', (msg) => this._applyState(msg.state as RobotState | null | undefined))
    this.socket.onFrame('firmware_progress', (msg) => {
      const p = normalizeFirmwareProgress(msg)
      for (const l of [...this.firmwareProgressListeners]) l(p)
    })
    this.socket.onFrame('firmware_result', (msg) => {
      const r = normalizeFirmwareResult(msg)
      for (const l of [...this.firmwareResultListeners]) l(r)
    })
    this.socket.onFrame('trajectory_progress', (msg) => {
      const p = normalizeTrajectoryReplayProgress(msg)
      for (const l of [...this.trajectoryProgressListeners]) l(p)
    })
    this.socket.onFrame('trajectory_record_progress', (msg) => {
      const p = normalizeTrajectoryRecordProgress(msg)
      for (const l of [...this.trajectoryRecordProgressListeners]) l(p)
    })
    this.socket.onFrame('zero_state', (msg) => this._applyZeroing(normalizeZeroingState(msg)))
    this.socket.onLifecycle((s) => {
      if (s === 'connecting' || s === 'reconnecting' || s === 'error' || s === 'disconnected') {
        // 传输层一动，臂这边的状态就作废：daemon 会在下一次握手时重发 `conn`/`state`，
        // 在那之前最后一帧姿态属于一条没人在说话的链路。重构前这里也清（`_openSocket`
        // 开头 + `onclose`）—— 一个看起来"实时"的旧姿态/故障位比空白更危险，而
        // `GripperClient` 出于同样的理由也在清。
        this._clearState()
        // 标零快照同样随传输层作废; 重连握手会补发 daemon 当前的 `zero_state`。
        this._applyZeroing(EMPTY_ZEROING_STATE, true)
        // 链路没了, 没有"更新的运动"在接管: 旧命令的失败不该被吞成 superseded。
        this._activeMotionSeq = 0
        this._setMotionBusy(false)
        this._setStatus(s)
        this._clearAutoConnectTimer()
        // 链路没了 ⇒ 所有权快照也作废; 重连握手会收到新的。
        if (this._ownership !== null) {
          this._ownership = null
          this._emitOwnership()
        }
      }
    })
  }

  get status() {
    return this._status
  }
  get conn() {
    return this._conn
  }
  get state() {
    return this._state
  }
  get lastError() {
    return this.socket.lastError
  }

  /**
   * 最近一次被拒绝的 `connect` 的原因（没有则为 `null`）。
   *
   * ⚠ 与 `lastError` **分开**：后者是链路/传输出了事（状态随之落 `error`），前者只是
   * 这次改口被拒，链路照旧。顶栏在 `status === 'error'` 之外也要显示它。
   */
  get connectError() {
    return this._connectError
  }

  /** 所有权冲突时的设备/持有者信息；不是冲突则为 `null`。 */
  get connectConflict() {
    return this._connectConflict
  }

  /** 最近一次 `ownership` 快照；`null` = 还没收到。 */
  get ownership() {
    return this._ownership
  }

  subscribeOwnership = (cb: Listener) => {
    this.ownershipListeners.add(cb)
    return () => {
      this.ownershipListeners.delete(cb)
    }
  }

  /** 操作员关掉「换口被拒」提示：只清这条提示，链路与会话状态不动。 */
  clearConnectError() {
    this._clearConnectError()
  }

  /**
   * daemon 的版本信息（`hello` 帧）。
   *
   * ⚠ 只存不推：它一个进程生命周期里只有一条，没有订阅价值 —— 需要它的地方（激活时的
   * 诊断信息）在用到的那一刻现读。
   */
  get versions(): HelloInfo | null {
    return this._hello
  }

  /** True while a motion command (home/movej/movel) is in flight. */
  get motionBusy() {
    return this._motionPending
  }

  /** Current/last joint-zeroing snapshot (`zero_state`). */
  get zeroing() {
    return this._zeroing
  }

  subscribeZeroing = (cb: Listener) => {
    this.zeroingListeners.add(cb)
    return () => {
      this.zeroingListeners.delete(cb)
    }
  }

  subscribeStatus = (cb: Listener) => {
    this.statusListeners.add(cb)
    return () => {
      this.statusListeners.delete(cb)
    }
  }

  subscribeState = (cb: Listener) => {
    this.stateListeners.add(cb)
    return () => {
      this.stateListeners.delete(cb)
    }
  }

  /** 每个状态帧触发的订阅，只给命令式消费方用（如 3D 预览），不进 React 渲染循环。 */
  subscribeStateFast = (cb: Listener) => {
    this.stateFastListeners.add(cb)
    return () => {
      this.stateFastListeners.delete(cb)
    }
  }

  subscribeMotion = (cb: Listener) => {
    this.motionListeners.add(cb)
    return () => {
      this.motionListeners.delete(cb)
    }
  }

  /** 连接本地 daemon（无参：URL 由当前页面推导）。
   *
   *  `port` = **界面上选的那个串口**，随 `connect` 帧发给 daemon，只对这一次连接生效
   *  （daemon 侧把它当作"明确指定"：连不上会响亮报错，不会偷偷换成自动发现到的另一个
   *  设备 —— 见 daemon 的 `Session._connect_candidates`）。不传 = 交给 daemon 自己决定
   *  （记住的口 → 自动发现）。
   */
  connect(port?: string, opts?: { takeover?: boolean }) {
    this._wantSession = true
    this._autoConnect = false
    this._clearAutoConnectTimer()
    this._pendingPort = port?.trim() || null
    this._pendingTakeover = opts?.takeover === true
    // 传输层已经通着，说明失败的是 daemon 那边的 connect（没找到 CDC 设备、串口被占）：
    // 原地重发一次就是重试。拆掉重开不会多试任何东西，还会顺手弄断共用这条 socket 的
    // 夹爪会话。
    if (this.socket.open) {
      const takeover = this._pendingTakeover
      this._pendingTakeover = false
      this._sendConnectFrame(takeover)
      return
    }
    this.socket.connect()
  }

  /**
   * 页面加载时的自动连接 —— 只当手动模式持有设备, 或设备空闲时才发 `connect`。
   *
   * 设备被 VR / 同构遥操 / 固件升级占着 (或上次异常释放) 时**不抢串口**: 等 `ownership`
   * 握手帧给出结论; 旧版 daemon 不发这帧时等 `OWNERSHIP_HANDSHAKE_WAIT_MS` 后退回旧行为。
   */
  connectAuto() {
    this._wantSession = true
    this._autoConnect = true
    this._pendingPort = null
    this._pendingTakeover = false
    if (this.socket.open) {
      this._resolveAutoConnect()
      return
    }
    // 链路已开但自动连接还没落定 (比如上一次跳过) ⇒ 直接再判断一次。
    this.socket.connect()
  }

  private _resolveAutoConnect() {
    if (!this._autoConnect || !this.socket.open) return
    if (this._ownership === null) {
      if (this._autoConnectTimer === null) {
        this._autoConnectTimer = setTimeout(() => {
          this._autoConnectTimer = null
          if (this._autoConnect) this._finishAutoConnect(true)
        }, OWNERSHIP_HANDSHAKE_WAIT_MS)
      }
      return
    }
    this._finishAutoConnect(manualMayOwnArm(this._ownership))
  }

  private _finishAutoConnect(allowed: boolean) {
    this._autoConnect = false
    this._clearAutoConnectTimer()
    if (allowed) {
      this._sendConnectFrame(false)
    } else if (this._status === 'connecting') {
      // 传输层连着, 但手动模式此刻不能占用机械臂 ⇒ 不算在连设备。
      this._setStatus('disconnected')
    }
  }

  private _clearAutoConnectTimer() {
    if (this._autoConnectTimer !== null) {
      clearTimeout(this._autoConnectTimer)
      this._autoConnectTimer = null
    }
  }

  /**
   * 候选串口（`list_ports`）—— 顶栏端口下拉的数据源。
   *
   * ⚠ 这条命令**不要求已连接**（选端口本来就发生在连接之前），daemon 侧是
   * session-free 的。旧版 daemon 没有这条命令，会回 `UnknownCommandError`；调用方
   * （`useArmPorts`）据此退回"只能自动发现"，而不是把界面卡住。
   */
  async listPorts(): Promise<string[]> {
    const value = await this._sendCmd('list_ports')
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : []
  }

  /** 打开 socket 时自动发的 connect 帧 —— 带上操作员选过的口（如果有）。 */
  private _connectFrame(takeover = false): Record<string, unknown> {
    const frame: Record<string, unknown> = { t: 'connect' }
    if (this._pendingPort) frame.port = this._pendingPort
    if (takeover) frame.takeover = true
    return frame
  }

  /**
   * 发一条 `connect` 帧并**接住它的应答**（`sendRequest` 补 `id` 并注册在途请求）。
   *
   * ⚠ 帧必须带 `id`：daemon 拒绝这次连接时（例如已在另一个口上，换口要先断开）只回一条
   * `ok:false` 的 `res`，**不会**再发 `conn` 帧。不认领这条应答，那次拒绝在界面上就完全
   * 不可见 —— 顶栏还停在旧状态，操作员以为点了没反应。
   *
   * ⚠ 拒绝**不**改 `status`、也不动 socket 的 `lastError`：daemon 没有动链路。原因存进
   * `_connectError`，由顶栏在 `connected` 徽标旁边单独显示。
   *
   * ⚠ socket 已经关掉时的拒绝不走这里：那条是传输层的事（`disconnect()` 会拒掉在途
   * 请求），由 `onLifecycle` 把它报成「已断开」。
   */
  private _sendConnectFrame(takeover = false) {
    void this.socket.sendRequest(this._connectFrame(takeover)).then(
      // daemon 受理了这次 connect ⇒ 上一次的拒绝提示不再成立。
      () => this._clearConnectError(),
      (err: unknown) => {
        if (!this.socket.open) return
        const info = (err as Partial<CommandError> | undefined)?.err
        const conflict = info?.kind === 'OwnershipConflict'
        this._connectConflict = conflict
          ? { device: info?.device, holder: info?.holder }
          : null
        this._connectErrorIsConflict = conflict
        this._setConnectError(formatArmError(err) || String(err))
      },
    )
  }

  /** 记下"这次 connect 被拒"的原因 —— 它不是 `_status`，但订阅者要跟着重渲染。 */
  private _setConnectError(message: string) {
    this._connectError = message
    this._notifyStatus()
  }

  private _clearConnectError() {
    if (this._connectError === null && this._connectConflict === null) return
    this._connectError = null
    this._connectConflict = null
    this._connectErrorIsConflict = false
    this._notifyStatus()
  }

  /**
   * 断开：**先让 daemon 确认**它断开了机械臂，再本地收尾。**只结束会话，不关链路。**
   *
   * ⚠ 旧实现是 fire-and-forget —— 发一条**不带 id** 的 `disconnect` 帧、紧接着关掉 socket。
   *   投递无人确认，而 daemon **不会**因 WS 关闭就断开机械臂（刷新页面不能掉臂，见
   *   `server.py`）。`send` 之后立刻 `close`，浏览器会丢弃还在排队的那条帧，于是界面显示
   *   「已断开」而 daemon 仍连在原口上 —— 之后换口连接必被拒，操作员除了重启 daemon 无路
   *   可走（#82）。改成带 `id` 的请求，等到同 id 的 `res` 才收尾。
   *
   * ⚠ 没有确认时（拒绝 / 超时 / 链路中途断开）**绝不谎报已断开**：原样抛出、`status` 不动，
   *   由调用方提示，操作员可以重试。
   *
   * ⚠ **链路不许跟着会话一起关**。那条 WebSocket 是这个程序与本地守护进程之间唯一的一条
   *   命令通道，会话只是它的用途之一；关掉它，"没有会话"的每个状态都跟着变成"问不出话"。
   *   固件页要问的"板子在不在 ROM bootloader 里"恰恰**只在没有会话时才有意义**
   *   （板子停在 bootloader 里就没有应用态可连，见 issue #152）：会话一断就关链路，正是
   *   那句误诊"未连接控制器 —— 连上之后才能升级"在断线之后永远不变的原因。
   *   所以链路由 `_wantSession` 另管：会话结束了，链路照开，重开时也不再自动把臂连回来。
   *
   * 数据流：daemon 处理 `disconnect` 时先广播一条 `conn`(disconnected) 再回 `res` ——
   * 徽标由那条 `conn` 帧对齐，`res` 只是"确认收到"。
   */
  async disconnect(): Promise<void> {
    if (this.socket.open) {
      await this.socket.sendRequest({ t: 'disconnect' })
    } else {
      // 链路本来就断着：没有会话可结束，也没有 ack 可等。收掉本地重试（操作员按的是
      // 「断开」，界面不该继续自动重连），真值等下一次链路重开的 `conn` 握手帧再对齐。
      this.socket.disconnect()
    }
    this._wantSession = false
    this._autoConnect = false
    this._clearAutoConnectTimer()
    this._clearState()
    this._activeMotionSeq = 0
    this._setMotionBusy(false)
    this._conn = null
    this._clearConnectError()
    this._setStatus('disconnected')
  }

  /**
   * 停止当前运动（急停）：降能量方向，永远可达。
   *
   * ⚠ **不许在这里吞掉拒绝**：`.catch(() => {})` 会让「按住 STOP 但 daemon 拒绝
   * （未连接 / 运动互斥 / 链路故障）」变成完全静默 —— 操作员以为停了，其实没停。
   * 调用方（`useArmConnection`）负责把拒绝变成可见提示。
   */
  requestStop(): Promise<unknown> {
    return this._sendCmd('estop')
  }

  // ─────────────────────────── 命令方法 ───────────────────────────

  async enable(): Promise<unknown> {
    return this._sendCmd('enable')
  }

  async disable(): Promise<unknown> {
    return this._sendCmd('disable')
  }

  async estop(): Promise<unknown> {
    return this._sendCmd('estop')
  }

  async clearFaults(): Promise<unknown> {
    return this._sendCmd('clear_faults')
  }

  async reset(): Promise<unknown> {
    return this._sendCmd('reset')
  }

  /** 固件低速度回零——运动中禁止再次发起。 */
  home(): Promise<unknown> {
    return this._guardMotion(() => this._sendCmd('home'))
  }

  /**
   * 关节运动。默认仍受运动互斥；`supersede: true` 表示**这条目标要接管在途运动**
   * （滑块松手/就绪姿态/轨迹回放），daemon 会把它发到独立的接管通道，固件从当前
   * 状态收口。
   *
   * `supersede` 是**最新目标胜出**的契约，不是点流队列：daemon 只保留一条在途 +
   * 一条最新排队目标，更新目标到达时排队中的旧目标会立刻以 `MotionSupersededError`
   * 落地，不会执行。需要逐点按序执行的调用方（如轨迹回放）必须 await 每个点，
   * 不能不等前一条就连续提交。
   */
  movej(q: number[], speed?: number, opts?: { supersede?: boolean }): Promise<unknown> {
    const params = speed == null ? { q } : { q, speed }
    const timeoutMs = jointMoveTimeoutMs(q, this._state?.q, speed ?? 1)
    return this._guardMotion(
      () => this._sendCmd(
        'movej',
        opts?.supersede ? { ...params, supersede: true } : params,
        timeoutMs,
      ),
      opts?.supersede === true,
    )
  }

  /**
   * 同步关节运动：所有关节由同一条路径标量驱动，同一拍到达。
   *
   * 与 {@link movej} 的区别只在轨迹形状：`movej` 每轴一条独立 S 曲线，先到先停；
   * `movej_sync` 用最慢轴定速，保证全关节同时到位。回零点与就绪姿态需要这个保证。
   * 默认仍受运动互斥；`supersede: true` 与 `movej` 一样走接管通道。
   */
  movejSync(q: number[], speed?: number, opts?: { supersede?: boolean }): Promise<unknown> {
    const params = speed == null ? { q } : { q, speed }
    const timeoutMs = jointMoveTimeoutMs(q, this._state?.q, speed ?? 1)
    return this._guardMotion(
      () => this._sendCmd(
        'movej_sync',
        opts?.supersede ? { ...params, supersede: true } : params,
        timeoutMs,
      ),
      opts?.supersede === true,
    )
  }

  /** 笛卡尔直线运动（6 元组位姿），运动中禁止再次发起。 */
  movel(pose: Pose6, speed?: number): Promise<MovelResult | null> {
    return this._guardMotion(
      () =>
        this._sendCmd('movel', speed == null ? { pose } : { pose, speed }) as Promise<MovelResult | null>,
    )
  }

  /** 笛卡尔多路点运动：1..32 个 6 元组位姿，由固件依次规划。 */
  movePath(poses: Pose6[], speed?: number): Promise<unknown> {
    const params = speed == null ? { poses } : { poses, speed }
    return this._guardMotion(() => this._sendCmd('move_path', params))
  }

  /**
   * 受控停止点动：让 daemon 发一条 `movej` 到最近一帧状态的关节角。
   *
   * ⚠ **不能走 `_guardMotion`**：调用它的时候，续段 `movel` 正在途，`_motionPending`
   * 本来就是 true —— 走守卫只会被本地拒绝，松手后机械臂继续走完 16×步长。daemon
   * 侧把 `stop_jog` 当作受控接管（不占运动互斥），固件收到新的 `movej` 会先作废
   * 在途笛卡尔规划，再从当前状态收口。
   */
  stopJog(speed?: number): Promise<unknown> {
    return this._sendCmd('stop_jog', speed == null ? {} : { speed })
  }

  /**
   * 关节连续点动：daemon 侧 100Hz `joint_follow` 流，按住期间 RPC 一直挂起，
   * 松开（或到达软限位）才返回。`supersede` 允许它接管按下时仍在途的 1% 单击 movej。
   */
  jointJogStart(joint: number, sign: 1 | -1, speed: number): Promise<unknown> {
    return this._guardMotion(
      () => this._sendCmd('joint_jog_start', { joint, sign, speed }, JOINT_JOG_TIMEOUT_MS),
      true,
    )
  }

  /** 停止关节连续点动。与 {@link stopJog} 同理不走 `_guardMotion`（启动 RPC 仍在途）。 */
  async jointJogStop(): Promise<{ stopped: boolean }> {
    const raw = await this._sendCmd('joint_jog_stop', {}, 30_000)
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return { stopped: r.stopped === true }
  }

  /**
   * 流式轨迹回放：把整条带时间戳/速度的采样一次交给 daemon，由 daemon 按记录节奏插值
   * 并以 `joint_follow` 100Hz 下发（固件算重力/限位前馈）。长 RPC，socket 兜底超时按
   * 回放时长/倍率计算；`_guardMotion` 让普通运动在本地就看到互斥。
   */
  trajectoryReplay(
    samples: TrajectoryReplaySample[],
    speed = 1,
  ): Promise<TrajectoryReplayResult> {
    const timeoutMs = trajectoryReplayTimeoutMs(samples, speed)
    return this._guardMotion(async () => {
      const raw = await this._sendCmd('trajectory_replay', { samples, speed }, timeoutMs)
      return normalizeTrajectoryReplayResult(raw)
    })
  }

  /**
   * 停止流式回放。与 {@link stopJog} 同理**不走 `_guardMotion`**：调用时回放 RPC 正在途，
   * `_motionPending` 本来就是 true，走守卫只会在本地被拒、机械臂继续走完整条轨迹。
   * daemon 收到后停流并等待保持指令确认（最长 15s），socket 兜底 30s。
   */
  async trajectoryStop(): Promise<{ stopped: boolean }> {
    const raw = await this._sendCmd('trajectory_stop', {}, 30_000)
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return { stopped: r.stopped === true }
  }

  /** 订阅轨迹回放进度帧。返回退订函数。 */
  onTrajectoryProgress(cb: (p: TrajectoryReplayProgress) => void): () => void {
    this.trajectoryProgressListeners.add(cb)
    return () => {
      this.trajectoryProgressListeners.delete(cb)
    }
  }

  /**
   * 录制示教轨迹：daemon 在零重力下按 100Hz 采样 SDK 状态帧，阻塞到
   * {@link trajectoryRecordStop}（或 60000 点上限）后返回本轮全部采样。
   * 不走 `_guardMotion`：daemon 侧独占准入，零重力下本地 `_motionPending`
   * 也不该拦住录制。
   */
  async trajectoryRecord(): Promise<TrajectoryRecordResult> {
    const raw = await this._sendCmd('trajectory_record', {}, TRAJECTORY_RECORD_TIMEOUT_MS)
    return normalizeTrajectoryRecordResult(raw)
  }

  /**
   * 停止轨迹录制。与 {@link trajectoryStop} 同理**不走 `_guardMotion`**：
   * 调用时录制 RPC 正在途，走守卫只会在本地被拒。
   */
  async trajectoryRecordStop(): Promise<{ stopped: boolean }> {
    const raw = await this._sendCmd('trajectory_record_stop', {}, 30_000)
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return { stopped: r.stopped === true }
  }

  /** 订阅轨迹录制进度帧。返回退订函数。 */
  onTrajectoryRecordProgress(cb: (p: TrajectoryRecordProgress) => void): () => void {
    this.trajectoryRecordProgressListeners.add(cb)
    return () => {
      this.trajectoryRecordProgressListeners.delete(cb)
    }
  }

  // ─────────────────────────── 关节标零 (issue #273) ───────────────────────────
  async zeroingState(): Promise<ZeroingState> {
    const raw = await this._sendCmd('zero_state')
    this._applyZeroing(normalizeZeroingState(raw))
    return this._zeroing
  }

  /** Start auto zeroing; resolves once the library session is open (progress continues via broadcasts). */
  zeroAuto(axes?: number[], vSeek?: number): Promise<ZeroingState> {
    return this._zeroingCmd('zero_auto', {
      ...(axes ? { axes } : {}),
      ...(vSeek != null ? { v_seek: vSeek } : {}),
    })
  }

  zeroManualStart(axis: number, vSeek?: number): Promise<ZeroingState> {
    return this._zeroingCmd('zero_manual_start', {
      axis,
      ...(vSeek != null ? { v_seek: vSeek } : {}),
    })
  }

  /** Jog heartbeat; send while held and 0 on release. */
  zeroJog(direction: number): Promise<ZeroingState> {
    return this._zeroingCmd('zero_jog', { direction }, 10_000)
  }

  zeroManualWrite(): Promise<ZeroingState> {
    return this._zeroingCmd('zero_manual_write', {}, 30_000)
  }

  zeroManualCancel(): Promise<ZeroingState> {
    return this._zeroingCmd('zero_manual_cancel', {}, 30_000)
  }

  /** Move all joints to 0 rad at `vSeek` and keep holding. */
  zeroHome(vSeek?: number): Promise<ZeroingState> {
    return this._zeroingCmd('zero_home', vSeek != null ? { v_seek: vSeek } : {})
  }

  zeroStop(): Promise<ZeroingState> {
    return this._zeroingCmd('zero_stop', {}, 30_000)
  }

  private async _zeroingCmd(
    m: string, p: Record<string, unknown> = {}, timeoutMs?: number,
  ): Promise<ZeroingState> {
    const raw = await this._sendCmd(m, p, timeoutMs)
    const next = normalizeZeroingState(raw)
    this._applyZeroing(next)
    return next
  }

  private _applyZeroing(next: ZeroingState, force = false) {
    if (!force && next.rev <= this._zeroing.rev) {
      // Same/older revision: still accept if the current snapshot is empty and
      // this is a real frame with a richer payload (e.g. tests deliver rev 0).
      if (!(this._zeroing.rev === 0 && next.rev === 0 && next !== EMPTY_ZEROING_STATE)) return
    }
    if (this._zeroing === next) return
    this._zeroing = next
    for (const l of [...this.zeroingListeners]) l()
  }

  async setSpeed(percent: number): Promise<unknown> {
    return this._sendCmd('set_speed', { percent: Math.round(percent) })
  }

  getTcpPose(): Promise<Pose6> {
    return this._sendCmd('get_tcp') as Promise<Pose6>
  }

  /** 固件后台逆解：`pose` + 种子 → 7 轴关节角（不是位姿，见 `JointVector7`）。 */
  ik(pose: Pose6): Promise<JointVector7> {
    return this._sendCmd('ik', { pose }) as Promise<JointVector7>
  }

  async zeroGStart(): Promise<unknown> {
    return this._sendCmd('zero_g_start')
  }

  async zeroGStop(): Promise<unknown> {
    return this._sendCmd('zero_g_stop')
  }

  getJointParams(): Promise<JointParams[]> {
    return this._sendCmd('get_joint_params') as Promise<JointParams[]>
  }

  // ─────────────────────────── 授权 / 激活（只读） ───────────────────────────

  /**
   * 读设备授权记录（是否已激活 + 设备 UID）。
   *
   * ⚠ **未激活不是错误**：`activated === false` 是正常返回值 —— 未激活的臂除 ENABLE 外
   * 一切照常。只有真读不到时才由 `supported` 表达（见 `LicenseSnapshot`）。
   */
  async license(): Promise<LicenseSnapshot> {
    return normalizeLicense(await this._sendCmd('license'))
  }

  /**
   * 把注册信息提交给激活服务, 拿回本机凭据并写进设备 —— **全应用唯一出网的一条设备命令**。
   *
   * 请求体由界面逐字展示给用户看（见 `ActivationForm` 的"将要发送的内容"），所以这里
   * **不加任何字段**：界面上没显示的东西，不许偷偷发出去。
   *
   * ⚠ 设备必须**失能**：固件要求写授权记录时电机不在无监督下保持使能（会回 `0x3F/0x04`）。
   * 本地程序**不代劳** `disable()` —— 什么时候可以下电是操作员的决定。
   *
   * 返回的是**写入后回读**的授权记录（成功的 ACK 只说明固件答应了）。
   */
  async activate(request: ActivationRequest): Promise<LicenseSnapshot> {
    return normalizeLicense(await this._sendCmd('activate', { ...request }))
  }

  // ─────────────────────────── 固件升级（USB DFU） ───────────────────────────
  //
  // 三步：**校验镜像 → 确认 → 开始**。校验单独一步是刻意的 —— 操作员要在动手之前
  // 看见"这是哪个版本、多大、会不会碰到许可证扇区"，而校验失败必须发生在**任何
  // 硬件动作之前**（见 daemon `session._inspect_image`）。
  //
  // ⚠ 开始之后**不要**等这个 Promise 出结果：它只回一个 job 号，真正的进度与终局
  // 走 `onFirmwareProgress` / `onFirmwareResult`。

  /** 离线校验一份镜像（浏览器选的文件**整体上传**给守护进程；前端不解析 HEX）。 */
  async firmwareInspect(file: File): Promise<FirmwareImageSummary> {
    const data = await fileToBase64(file)
    return (await this._sendCmd('firmware_inspect', {
      name: file.name,
      data,
    })) as FirmwareImageSummary
  }

  /**
   * 开始升级 —— `token` 来自 {@link firmwareInspect}。
   *
   * `confirm` 是硬门禁（守护进程判，不是界面禁用按钮）：升级会先失能，机械臂失去
   * 支撑会下垂。
   */
  async firmwareUpgrade(token: string): Promise<{ job: string; phase: string }> {
    return (await this._sendCmd('firmware_upgrade', {
      token,
      confirm: true,
    })) as { job: string; phase: string }
  }

  /** 当前升级快照 —— 页面重开/重连之后靠它把进度条接回去。 */
  async firmwareStatus(): Promise<FirmwareStatus> {
    return normalizeFirmwareStatus(await this._sendCmd('firmware_status'))
  }

  /** 请求取消。**只在可取消的相位生效**：进了擦写就无效（擦一半比烧完更糟）。 */
  async firmwareCancel(): Promise<{ cancelled: boolean }> {
    return (await this._sendCmd('firmware_cancel')) as { cancelled: boolean }
  }

  /** 订阅进度帧。返回退订函数。 */
  onFirmwareProgress(cb: (p: FirmwareProgress) => void): () => void {
    this.firmwareProgressListeners.add(cb)
    return () => {
      this.firmwareProgressListeners.delete(cb)
    }
  }

  /** 订阅终局帧。返回退订函数。 */
  onFirmwareResult(cb: (r: FirmwareResult) => void): () => void {
    this.firmwareResultListeners.add(cb)
    return () => {
      this.firmwareResultListeners.delete(cb)
    }
  }

  // ───────────────── 参数 / 标定 / 自检（设置页用，计划 §5「直接接线」） ─────────────────
  // ⚠ 前馈 item 编号不是猜的（见 daemon `session.py` 与 SDK `arm.py`）：
  //   4 = 载荷质量, 5 = 质心(sub 0..2), 6 = 重力向量(sub 0..2),
  //   7 = 重力系数(7 值), 8 = 惯量系数(7 值)。

  /** 载荷质量 + 质心。⚠ 固件会**静默钳幅**（质量夹到 0、质心夹到 ±1），
   *  要拿到真正生效的值必须读回 —— 见 `readPayload()`。 */
  async setPayload(mass: number, com: [number, number, number]): Promise<unknown> {
    return this._sendCmd('set_payload', { mass, com })
  }

  /** 读回生效的载荷质量与质心（固件钳幅后的真值）。 */
  async readPayload(): Promise<{ mass: number; com: [number, number, number] }> {
    const [mass, x, y, z] = await Promise.all([
      this._ffScalar(4, 0),
      this._ffScalar(5, 0),
      this._ffScalar(5, 1),
      this._ffScalar(5, 2),
    ])
    return { mass, com: [x, y, z] }
  }

  async setGravityScale(values: number[]): Promise<unknown> {
    return this._sendCmd('set_gravity_scale', { values })
  }

  async readGravityScale(): Promise<number[]> {
    return this._ffVec(7)
  }

  async setInertiaScale(values: number[]): Promise<unknown> {
    return this._sendCmd('set_inertia_scale', { values })
  }

  async readInertiaScale(): Promise<number[]> {
    return this._ffVec(8)
  }

  async setGravityVector(g: [number, number, number]): Promise<unknown> {
    return this._sendCmd('set_gravity_vector', { g })
  }

  async readGravityVector(): Promise<[number, number, number]> {
    const [x, y, z] = await Promise.all([
      this._ffScalar(6, 0),
      this._ffScalar(6, 1),
      this._ffScalar(6, 2),
    ])
    return [x, y, z]
  }

  /**
   * 固件动力学模型在某个姿态下的重力项 `G(q)`（0x39，纯读、无门控）。
   *
   * 省略 `q` 时用守护进程**最近一帧状态**的关节角 —— 「安装方向」下发后的自检靠它
   * 证明"重力向量真的进了模型"，而不是只证明"字节写进去了"（读回一致只说明后者）。
   */
  async getGravity(q?: number[]): Promise<number[]> {
    const v = await this._sendCmd('get_gravity', q == null ? {} : { q })
    return Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? x : Number(x) || 0)) : []
  }

  /** 逐轴 MIT 刚度/阻尼/力矩钳幅（RAM，需 `saveParams()` 才持久化）。 */
  async setJointParam(idx: number, kp: number, kd: number, tau_max: number): Promise<unknown> {
    return this._sendCmd('set_joint_param', { idx, kp, kd, tau_max })
  }

  /** 逐轴软限位（RAM，需 `saveParams()` 才持久化）。 */
  async setJointLimits(idx: number, qMin: number, qMax: number): Promise<unknown> {
    return this._sendCmd('set_joint_limits', { idx, q_min: qMin, q_max: qMax })
  }

  /** 持久化到 flash。⚠ 固件要求**失能态**；daemon 不代劳 `disable()`，拒绝会原样回传。 */
  async saveParams(): Promise<unknown> {
    return this._sendCmd('save_params')
  }

  /** 恢复出厂参数。⚠ 同上，固件要求失能态。 */
  async resetFactoryParams(): Promise<unknown> {
    return this._sendCmd('reset_factory_params')
  }

  // ───────────────── 参数调参（Tuning 页） ─────────────────
  /** 参数目录（双语；会话无关，未连接也能取）。 */
  async tuningCatalog(): Promise<TuningCatalog> {
    return (await this._sendCmd('tuning_catalog')) as TuningCatalog
  }

  /** 读回板子支持的整套参数 + 运动限制 + 模型导入能力探测。 */
  async tuningSnapshot(): Promise<TuningSnapshot> {
    return (await this._sendCmd('tuning_snapshot')) as TuningSnapshot
  }

  async setFfVec(item: number, values: number[]): Promise<unknown> {
    return this._sendCmd('set_ff_vec', { item, values })
  }

  async setFfScalar(item: number, sub: number, value: number): Promise<unknown> {
    return this._sendCmd('set_ff_scalar', { item, sub, value })
  }

  async setFfMask(mask: number): Promise<unknown> {
    return this._sendCmd('set_ff_mask', { mask })
  }

  async getFfMask(): Promise<number> {
    const v = await this._sendCmd('get_ff_mask')
    return typeof v === 'number' ? v : Number(v) || 0
  }

  async setJointMotion(
    idx: number,
    speedLimit: number,
    velMax: number,
    accMax: number,
    jerk: number,
  ): Promise<unknown> {
    return this._sendCmd('set_joint_motion', {
      idx,
      speed_limit: speedLimit,
      vel_max: velMax,
      acc_max: accMax,
      jerk,
    })
  }

  async getJointMotion(idx: number): Promise<TuningMotionRow> {
    return (await this._sendCmd('get_joint_motion', { idx })) as TuningMotionRow
  }

  async tuningPresetPreview(source: string | TuningFileSource): Promise<TuningPresetPreview> {
    return (await this._sendCmd('tuning_preset_preview', fileSourceParams(source))) as TuningPresetPreview
  }

  async tuningApplySnapshot(
    snapshot: TuningPresetPreview['snapshot'],
    flashSave: boolean,
  ): Promise<TuningApplyResult> {
    return (await this._sendCmd('tuning_apply_snapshot', {
      snapshot,
      flashSave,
    })) as TuningApplyResult
  }

  async tuningExport(): Promise<{ yaml: string; filename: string }> {
    return (await this._sendCmd('tuning_export')) as { yaml: string; filename: string }
  }

  async tuningHyyPreview(source: string | TuningFileSource): Promise<TuningHyyPreview> {
    return (await this._sendCmd('tuning_hyy_preview', fileSourceParams(source))) as TuningHyyPreview
  }

  async tuningHyyApply(
    source: string | TuningFileSource,
    flashSave: boolean,
    confirmAsymmetry = false,
  ): Promise<TuningHyyApplyResult> {
    return (await this._sendCmd('tuning_hyy_apply', {
      ...fileSourceParams(source),
      flashSave,
      confirmAsymmetry,
    })) as TuningHyyApplyResult
  }

  /** 固件运动学自检 + 链路诊断计数（CRC 错、FIFO 丢帧）。 */
  kinBench(): Promise<unknown> {
    return this._sendCmd('kin_bench')
  }

  private async _ffScalar(item: number, sub: number): Promise<number> {
    const v = await this._sendCmd('get_ff_scalar', { item, sub })
    return typeof v === 'number' ? v : Number(v) || 0
  }

  private async _ffVec(item: number): Promise<number[]> {
    const v = await this._sendCmd('get_ff_vec', { item })
    return Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? x : Number(x) || 0)) : []
  }

  // ─────────────────────────── 内部实现 ───────────────────────────

  private _applyHello(msg: Record<string, unknown>) {
    this._hello = {
      daemon: typeof msg.daemon === 'string' ? msg.daemon : '',
      sdk: typeof msg.sdk === 'string' ? msg.sdk : '',
    }
  }

  private _applyOwnership(msg: Record<string, unknown>) {
    const raw = Array.isArray(msg.devices) ? msg.devices : []
    const devices: OwnershipDevice[] = raw
      .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
      .map((d) => ({
        id: typeof d.id === 'string' ? d.id : '',
        kind: typeof d.kind === 'string' ? d.kind : '',
        label: typeof d.label === 'string' ? d.label : '',
        address: typeof d.address === 'string' ? d.address : undefined,
        owner: typeof d.owner === 'string' ? d.owner : null,
        ownerLabel: typeof d.ownerLabel === 'string' ? d.ownerLabel : undefined,
        mode: typeof d.mode === 'string' ? d.mode : null,
        since: typeof d.since === 'number' ? d.since : null,
        abnormal:
          d.abnormal && typeof d.abnormal === 'object'
            ? {
                reason: String((d.abnormal as Record<string, unknown>).reason ?? ''),
                message: String((d.abnormal as Record<string, unknown>).message ?? ''),
                at: num((d.abnormal as Record<string, unknown>).at),
              }
            : null,
      }))
    this._ownership = { devices, revision: num(msg.revision) }
    // 占用方释放后, 旧的「设备被占用 / 接管」告警不再成立。
    if (
      this._connectConflict !== null &&
      conflictingArmDevice(this._ownership) === null
    ) {
      this._connectConflict = null
      if (this._connectErrorIsConflict) {
        this._connectError = null
        this._connectErrorIsConflict = false
      }
      this._notifyStatus()
    }
    this._emitOwnership()
    if (this._autoConnect) this._resolveAutoConnect()
  }

  private _emitOwnership() {
    for (const l of [...this.ownershipListeners]) l()
  }

  private _applyConn(msg: Record<string, unknown>) {
    const conn: ConnInfo = {
      status: typeof msg.status === 'string' ? msg.status : 'disconnected',
      port: typeof msg.port === 'string' ? msg.port : null,
      firmware: typeof msg.firmware === 'string' ? msg.firmware : '',
      n: num(msg.n),
      cart: msg.cart === true,
      // 缺省为假：旧版守护进程不发这个字段，那时按"确报不支持"说，与它原本的行为一致。
      cartProbeSilent: msg.cartProbeSilent === true,
      error: typeof msg.error === 'string' ? msg.error : null,
    }
    this._conn = conn
    if (conn.status === 'connected') {
      this.socket.setLastError(null)
      this._clearConnectError()
    } else if (conn.error) {
      this.socket.setLastError(conn.error)
    }
    const mapped: ConnectionStatus =
      conn.status === 'connected'
        ? 'connected'
        : conn.status === 'connecting'
          ? 'connecting'
          : conn.status === 'upgrading'
            // ⚠ 升级期间设备在 ROM bootloader 里，daemon 报的就是这个状态。单独一档
            //   而不是并进 `disconnected`：那会让顶栏说"已断开"，操作员以为掉线了，
            //   而真相是**我们自己**把设备交出去烧录。
            ? 'upgrading'
            : conn.status === 'error'
              ? 'error'
              : 'disconnected'
    this._setStatus(mapped)
  }

  private _applyState(raw: RobotState | null | undefined) {
    if (raw !== this._lastRawState) {
      this._lastRawState = raw
      this._cachedNormalizedState = normalizeRobotState(raw)
    }
    const next = this._cachedNormalizedState
    if (next === this._state) return
    const prev = this._state
    const changed = !prev || !next || !robotStatesEqual(prev, next)
    if (changed) this._state = next
    // 命令式消费方（3D 预览）每帧跟随。
    for (const l of this.stateFastListeners) l()
    // 状态串/故障变化立即通知，普通遥测最多每 50ms 通知一次（20Hz）。
    const now = performance.now()
    const significant =
      changed &&
      (!prev ||
        !next ||
        prev.state !== next.state ||
        prev.faulted !== next.faulted ||
        !arraysEqual(prev.errs, next.errs))
    if (significant || now - this._lastStateNotify >= ArmClient.STATE_NOTIFY_INTERVAL_MS) {
      this._lastStateNotify = now
      this._notifyState()
    }
  }

  private _sendCmd(m: string, p?: Record<string, unknown>,
                   timeoutMs?: number): Promise<unknown> {
    return this.socket.sendCmd(m, p, timeoutMs)
  }

  private _clearState() {
    this._state = null
    this._lastRawState = null
    this._cachedNormalizedState = null
    this._notifyState()
  }

  /** 通知状态订阅者 —— `_status` 没变时也要能叫醒 React（`connectError` 走这条）。 */
  private _notifyStatus() {
    for (const l of this.statusListeners) l()
  }

  private _setStatus(s: ConnectionStatus) {
    if (this._status === s) return
    this._status = s
    this._notifyStatus()
  }

  private _notifyState() {
    for (const l of this.stateListeners) l()
  }

  /**
   * 运动互斥：上一运动命令未返回时拒绝新的运动指令（daemon 侧也有同样的判定，
   * 这里提前拦截，避免 UI 在上一条在途时再下发）。
   */
  private async _guardMotion<T>(fn: () => Promise<T>, supersede = false): Promise<T> {
    if (this._motionPending && !supersede) {
      throw new Error(i18n.t('common:transport.busy'))
    }
    const seq = ++this._motionSeq
    this._activeMotionSeq = seq
    this._setMotionBusy(true)
    try {
      const value = await fn()
      // 旧命令晚到的成功不能清掉新命令的错误/状态。
      if (this._activeMotionSeq !== seq && this._activeMotionSeq !== 0) {
        throw new MotionSupersededError()
      }
      return value
    } catch (err) {
      // 接管后旧命令的失败 (典型: 15s 后 `未到位`) 不是操作员要看的错误；
      // daemon 明确回的 `MotionSupersededError`（排队时被替换）同样如此。
      if (this._activeMotionSeq !== seq && this._activeMotionSeq !== 0) {
        throw new MotionSupersededError()
      }
      if (isMotionSuperseded(err)) throw new MotionSupersededError()
      throw err
    } finally {
      // 只有最新那条运动落地才释放互斥；旧命令的 finally 不许抢。
      if (this._activeMotionSeq === seq) this._setMotionBusy(false)
    }
  }

  private _setMotionBusy(v: boolean) {
    if (this._motionPending === v) return
    this._motionPending = v
    for (const l of this.motionListeners) l()
  }
}

/** Normalize a tuning file source for the daemon RPC payload. */
function fileSourceParams(source: string | TuningFileSource): Record<string, unknown> {
  return typeof source === 'string' ? { path: source } : { ...source }
}

/** 全应用唯一连接。 */
export const armClient = new ArmClient()
