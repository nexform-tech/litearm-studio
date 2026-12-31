import type { RobotState } from '@/lib/arm/client'
import { DAEMON_STORE_TIMEOUT_MS, daemonStoreRequest } from '@/lib/daemonStore'

export type JointLimits = { min: number; max: number }

export type CartAxis = 'X' | 'Y' | 'Z' | 'RX' | 'RY' | 'RZ'

// 全局速度持久化：刷新页面后保留上次的百分比。
export const SOLO_SPEED_STORAGE_KEY = 'litearm.solo.speed'
export const DEFAULT_SPEED = 50

// 就绪/折叠姿态持久化：版本化键，跨重启保留操作员自定义的姿态（issue #291）。
export const READY_POSE_STORAGE_KEY = 'litearm.solo.readyPose.v1'
export const READY_POSE_STORAGE_VERSION = 1

export function readStoredSpeed(): number {
  try {
    const raw = localStorage.getItem(SOLO_SPEED_STORAGE_KEY)
    if (raw == null || raw === '') return DEFAULT_SPEED
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return DEFAULT_SPEED
    // 最小 1%：speed=0 会下发非法参数被拒绝
    return Math.min(100, Math.max(1, parsed))
  } catch {
    return DEFAULT_SPEED
  }
}

export const HOME_JOINTS = [0, 0.5, 0, -1, 0, 0.6, 0]
export const ZERO_JOINTS = [0, 0, 0, 0, 0, 0, 0]

/**
 * 同步回零的轨迹倍率。10% 倍率下最慢轴（固件 `speed_limit` 1.75 rad/s）只有约
 * 0.175 rad/s；J4 从下限 -3.07 rad 到 0 的 3.07 rad 行程约 17.5 s，已经超过
 * SDK `movej_sync` 默认的 15 s `move_timeout`。daemon 会按最大行程与固件
 * `speed_limit` 为 `movej`/`movej_sync` 计算并临时抬高等待预算（见
 * `session.joint_move_timeout_s`），所以这里不必为了凑 15 s 而调高倍率。
 * 不要直接沿用固件 `home` 的 0.10 rad/s —— 那是固定速度，和倍率不是一回事。
 */
export const HOME_SYNC_SPEED = 0.1

/** 关节滑条的初始百分比（按轴取用，臂比它短时取前 n 个）。 */
export const SEED_JOINT_PCT = [50, 42, 55, 83, 48, 61, 49]

/**
 * 把一组按轴索引的值裁剪/补齐到 `count` 个。
 *
 * 轴数由 daemon 的 `conn` 帧决定（见 `lib/arm/axes.ts`），而这里的常量表是按 7 轴
 * 写的内置默认值 —— 两者长度不必相等：缺的用 `fill` 补上，多的丢掉，好让滑条数量与
 * 下发的目标长度永远等于这台臂真实拥有的轴数（issue #37）。
 */
export function fitJoints(values: number[], count: number, fill = 0): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => values[i] ?? fill)
}

/** 同 {@link fitJoints}，但缺的位置用 {@link SEED_JOINT_PCT} 的初始百分比补齐。 */
export function fitJointPct(values: number[], count: number): number[] {
  const seed = fitJoints(SEED_JOINT_PCT, count, 50)
  return fitJoints(values, count, 0).map((v, i) => (i < values.length ? v : seed[i]))
}

/** 判定一根轴"已经到位"的实测/目标差（百分点）。 */
export const JOINT_SETTLED_TOL_PCT = 1

/**
 * 单根滑条松手时，其余轴该带进新命令的目标。
 *
 * `sent` 是最近一条**成功落地**的目标（在途时就是手臂正在朝它走的那组值）。
 * 已经到位的轴（实测与目标相差 ≤ {@link JOINT_SETTLED_TOL_PCT}）取实测值 ——
 * 否则一条没走到的旧目标会被下一次单轴拖动原样带上，变成"只动一根手腕却整臂
 * 大挪"（issue #281）；仍在动或广播还没跟上的轴必须保留 `sent`，不然新命令会把
 * 它们半路停下，再被下一段拉回去。
 *
 * 调用方在上一命**失败/超时/被接管**后应把 `sent` 置空（见 `useSoloState` 的
 * `runJointDispatch`）：那条目标没有落地，不能再当作"正在走"的基准，否则一个
 * 到不了的端点会被下一条命令继承、再卡满一次 15 s。
 *
 * `sent == null` 时全部取实测值。
 */
export function jointTargetFrom(
  measured: number[],
  sent: number[] | null,
  key: number,
  value: number,
): number[] {
  return measured.map((m, i) => {
    if (i === key) return value
    if (!sent || i >= sent.length) return m
    return Math.abs(sent[i] - m) <= JOINT_SETTLED_TOL_PCT ? m : sent[i]
  })
}

/**
 * 关节空间副标题里的轴区间：7 轴写 `J1–J7`，**只有一根轴时不写成 `J1–J1`**。
 * 该串与语言无关（中英文都是 J1–J7），所以不走 i18n。
 */
export function jointRangeLabel(count: number): string {
  return count > 1 ? `J1–J${count}` : 'J1'
}

export const TRANS_STEPS = ['1 mm', '5 mm', '10 mm', '25 mm', '50 mm']
export const ROT_STEPS = ['0.2 °', '1 °', '5 °', '10 °', '15 °', '30 °']

/** 关节长按点动的轨迹倍率上限：无论全局滑条多高，点动都不超过额定速度的 10%。 */
export const JOINT_JOG_SPEED = 0.1
/**
 * 长按点动的重复周期与每拍步进（百分比量程）。0.3% × 8.3 Hz ≈ 2.5%/s。
 *
 * 步进必须低于固件在点动倍率下的跟得上速度：点动倍率封顶 10%，Litearm1.12.3 的
 * `speed_limit` 1.75 rad/s 的 10% 只有 0.175 rad/s。按约 5.62 rad 量程的关节
 * （J3/J4）换算，0.5%/120 ms ≈ 4.17%/s ≈ 0.234 rad/s 已经超过它，长按期间目标
 * 越跑越前，松手后手臂还要追约 2 s（PR #292 实机观察）。0.3%/120 ms ≈ 2.5%/s
 * ≈ 0.1405 rad/s，低于 0.175 rad/s 并留有余量（1.14.x 固件的 speed_limit 更高）。
 */
export const JOINT_JOG_INTERVAL_MS = 120
export const JOINT_JOG_STEP_PCT = 0.3

// 笛卡尔点动路点数：首段单步为 1 个 step（单击精确单步），续段长按为连续点动。
export const FIRST_SEGMENT_POINTS = 1
export const NEXT_SEGMENT_POINTS = 16

//: 续段总行程/总角度封顶（`stop_jog` 关闭期间的安全阀）。
//: 16 点续段在默认 10mm/5° 步长下就是 160mm/80°，松手后全走完太远；封顶后
//: 默认步长取 5 点/4 点（50mm/20°），最大步长只剩 1 点。等固件的 movej 接管
//: 修好、`stop_jog` 恢复后，这两个上限可以重新评估。
export const NEXT_SEGMENT_MAX_TRANS_M = 0.05
export const NEXT_SEGMENT_MAX_ROT_RAD = (20 * Math.PI) / 180

/** 续段路点数：尽量让 `points × |step|` 不超过上限；单步本身超限时退化为 1 点。 */
export function nextSegmentPoints(step: number, isRot: boolean): number {
  const cap = isRot ? NEXT_SEGMENT_MAX_ROT_RAD : NEXT_SEGMENT_MAX_TRANS_M
  const perPoint = Math.abs(step)
  if (!(perPoint > 0)) return NEXT_SEGMENT_POINTS
  // +1e-9：0.05 / 0.01 在浮点下可能是 4.999999…，不能因此少给一点。
  return Math.max(1, Math.min(NEXT_SEGMENT_POINTS,
    Math.floor(cap / perPoint + 1e-9)))
}

/**
 * `movel` 应答是否表明这一段**没有停在目标位姿上**。
 *
 * daemon 的 `movel` 返回 SDK `move_l(wait=True)` 的 `CartPlan`：`ok` 只说明固件
 * 受理了，`settled` 才是停稳后回读 TCP 与目标比对（6mm / 0.03rad）的到位结论。
 * `settled === false`（或 `ok === false`）说明臂停在了别处或残差超差 —— 继续以固定
 * 目标叠加下一段只会让误差越拉越大，调用方该停住并提示（issue #299）。
 *
 * 应答不是对象、或没有这两个字段（旧版守护进程 / 测试替身）时返回 `false`：协议没给
 * 到位结论，不臆造失败。
 */
export function movelUnsettled(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const r = result as { ok?: unknown; settled?: unknown }
  if (r.ok === false) return true
  return r.settled === false
}

export const JOG_AXIS_MAP: Record<string, CartAxis> = {
  X: 'X', Y: 'Y', Z: 'Z', TX: 'X', TY: 'Y', TZ: 'Z',
  RX: 'RX', RY: 'RY', RZ: 'RZ', RTX: 'RX', RTY: 'RY', RTZ: 'RZ',
}

export function parseJog(label: string): { axis: CartAxis; sign: 1 | -1 } | null {
  const sign = label.endsWith('+') ? 1 : label.endsWith('−') ? -1 : null
  if (sign === null) return null
  const axis = JOG_AXIS_MAP[label.slice(0, -1)]
  return axis ? { axis, sign } : null
}

// 模式切换意图的最长乐观显示时长：daemon 的 zero_g_start 是 ack 式返回，
// 正常几十毫秒内广播就会跟上；超时仍未确认则放弃乐观显示，回到真实状态。
export const MODE_INTENT_TIMEOUT_MS = 3000

// daemon 的派生状态串里表示“已连接且电机使能、可运行”的状态。
export const ARM_OPERATIONAL_STATES = new Set(['ready', 'moving', 'zero_gravity'])

/** i18n 查表函数 —— 由调用方从 `useTranslation(...)` 传入。本模块不依赖 React，
 *  所以只收这个签名，而不是 `TFunction` 类型。 */
export type Translate = (key: string, options?: Record<string, unknown>) => string

/** 达妙驱动的状态码（与 dm-motor-tool 的表一致）：0/1 是正常的失能/使能，≥8 才是故障。
 *  值是它在 `solo:fault.motor.*` 下的词条名 —— 中文曾经写死在这里，于是英文界面上
 *  故障灯旁边冒出的还是「关节 3 驱动过流」。 */
const MOTOR_ERR_KEY: Record<number, string> = {
  8: 'overvoltage',
  9: 'undervoltage',
  0xa: 'overcurrent',
  0xb: 'mosOvertemp',
  0xc: 'coilOvertemp',
  0xd: 'commsLost',
  0xe: 'overload',
}

/** 把广播里的故障线索翻成人话——故障灯只给一个布尔值时，现场只能去翻日志。
 *  daemon 保证字段齐全，但缺失时一律按空处理。 */
/**
 * 笛卡尔不可用时该说的那句话 —— **成因不同，说的话不同**。
 *
 * `conn.cart === false` 有两种来路（守护进程的 `arm_info` 把两者都发过来）：
 *
 * - 固件**确报**不支持 → 只能改用关节空间，或者刷一份带笛卡尔规划的固件；
 * - 探测**没问出来**（那三帧在 USB 上丢了，SDK 为此专门记了 `_cart_probe_silent`）
 *   → 该看的是链路，不是固件。
 *
 * 两者的处理一样（笛卡尔都要关掉 —— SDK 那边同样 fail-closed 地拒），所以这里只决定
 * 文案。以前只有一个 `cart`，第二种被说成了第一种：操作员被推去刷固件，而线缆才是问题。
 */
export function cartUnsupportedHintKey(probeSilent: boolean): string {
  return probeSilent ? 'solo:cartesian.probeSilentHint' : 'solo:cartesian.unsupportedHint'
}

/** 固件按轴故障原因码 (`FAULT_R_*`) -> `solo:fault.reason.*` 词条名。 */
const FAULT_REASON_KEY: Record<number, string> = {
  1: 'feedbackStale',
  2: 'positionLimit',
  3: 'overspeed',
  4: 'motorSelfProtection',
  5: 'overTemperature',
  6: 'followingError',
  7: 'nonFinite',
}

/** 整臂掉线刚性持位原因码 (`DROP_R_*`) -> `solo:fault.dropHold.*` 词条名。
 *  与 `FAULT_R_*` 是两个枚举: 2 是电机自保护失能, 不是位置越限。 */
const DROP_HOLD_KEY: Record<number, string> = {
  1: 'feedbackStale',
  2: 'motorSelfProtection',
}

/** 固件按轴原因（1 基轴号 → 原因码）；缺失/非法项一律忽略。 */
export function faultReasonByJoint(st: RobotState | null): Map<number, number> {
  const out = new Map<number, number>()
  if (!st) return out
  const list = Array.isArray(st.faultReasons) ? st.faultReasons : []
  for (const r of list) {
    if (
      Number.isInteger(r?.joint) && r.joint >= 1 &&
      Number.isFinite(r?.reason) && r.reason > 0
    ) {
      out.set(r.joint, r.reason)
    }
  }
  return out
}

/** 固件锁存的轴（1 基）：joint_fault 位图 / faultAxes / `fault` 里 errCode=0 的轴。 */
export function latchedFaultAxes(st: RobotState | null): number[] {
  const axes = new Set<number>()
  if (!st) return []
  for (const axis of Array.isArray(st.faultAxes) ? st.faultAxes : []) {
    if (Number.isInteger(axis) && axis >= 0) axes.add(axis + 1)
  }
  const bitmap = Number.isFinite(st.jointFault) ? st.jointFault : 0
  for (let i = 0; i < 16; i++) {
    if (bitmap & (1 << i)) axes.add(i + 1)
  }
  for (const f of Array.isArray(st.fault) ? st.fault : []) {
    if (f && Number.isInteger(f.joint) && f.joint >= 1 && f.errCode === 0) axes.add(f.joint)
  }
  return [...axes].sort((a, b) => a - b)
}

export function describeFirmwareReason(reason: number, t: Translate): { title: string; action: string } {
  const key = FAULT_REASON_KEY[reason]
  if (!key) return { title: t('solo:fault.reason.unknown', { code: reason }), action: '' }
  return {
    title: t(`solo:fault.reason.${key}.title`),
    action: t(`solo:fault.reason.${key}.action`),
  }
}

export function describeDropHoldReason(reason: number, t: Translate): { title: string; action: string } {
  const key = DROP_HOLD_KEY[reason]
  if (!key) return { title: t('solo:fault.dropHold.unknown', { code: reason }), action: '' }
  return {
    title: t(`solo:fault.dropHold.${key}.title`),
    action: t(`solo:fault.dropHold.${key}.action`),
  }
}

export type ArmFaultPart = {
  kind: 'controller' | 'joint' | 'bitmap' | 'hold'
  text: string
  /** 处置建议（有则显示在顶栏报警详情里）。 */
  body?: string
}

/** 把广播里的故障线索拆成一条条可读原因（顶栏报警区逐条展示，`describeArmFault` 再拼成一句）。 */
export function describeArmFaultParts(st: RobotState | null, t: Translate): ArmFaultPart[] {
  if (!st) return []
  const parts: ArmFaultPart[] = []
  if (st.faulted) {
    parts.push({
      kind: 'controller',
      text: st.faultDetail
        ? t('solo:fault.controllerDetail', { detail: st.faultDetail })
        : t('solo:fault.controller'),
    })
  }
  const reasonByJoint = faultReasonByJoint(st)
  const latched = new Set(latchedFaultAxes(st))
  for (const joint of reasonByJoint.keys()) latched.add(joint)
  const shownReasonJoints = new Set<number>()
  for (const joint of [...latched].sort((a, b) => a - b)) {
    const reason = reasonByJoint.get(joint)
    if (reason) {
      const { title, action } = describeFirmwareReason(reason, t)
      parts.push({
        kind: 'joint',
        text: t('solo:fault.jointReason', { joint, reason: title }),
        body: action || undefined,
      })
      shownReasonJoints.add(joint)
    } else if (st.faultDetailAvailable === true) {
      // 固件声明可以查原因, 但 0x51 还没回来或查询失败 —— 不能说"无故障"。
      parts.push({ kind: 'joint', text: t('solo:fault.jointReasonUnavailable', { joint }) })
      shownReasonJoints.add(joint)
    }
  }
  // fault 是 daemon 由 joint_fault 位图 + 逐轴 err 合并后的去重结果；缺失时退回逐轴 err。
  const errs = Array.isArray(st.errs) ? st.errs : []
  const rawFaults = Array.isArray(st.fault) ? st.fault : []
  const faults = rawFaults.length
    ? rawFaults
    : errs.map((errCode, i) => ({ joint: i + 1, errCode })).filter((f) => f.errCode >= 8)
  for (const f of faults) {
    if (f.errCode >= 8 && !shownReasonJoints.has(f.joint)) {
      const key = MOTOR_ERR_KEY[f.errCode]
      const reason = key
        ? t(`solo:fault.motor.${key}`)
        : t('solo:fault.driverFaultUnknown', { code: f.errCode })
      parts.push({ kind: 'joint', text: t('solo:fault.jointDriver', { joint: f.joint, reason }) })
    }
  }
  if (!parts.length && st.jointFault) {
    parts.push({ kind: 'bitmap', text: t('solo:fault.jointBitmap', { hex: st.jointFault.toString(16) }) })
  }
  const dropHold = Number.isFinite(st.dropHoldReason) ? st.dropHoldReason : 0
  if (dropHold > 0) {
    const { title, action } = describeDropHoldReason(dropHold, t)
    parts.push({ kind: 'hold', text: title, body: action || undefined })
  }
  return parts
}

export function describeArmFault(st: RobotState | null, t: Translate): string | null {
  const parts = describeArmFaultParts(st, t)
  return parts.length ? parts.map((p) => p.text).join(t('solo:fault.listSeparator')) : null
}

/** 关节滑条的**回退**量程（rad）—— 连上后优先用 daemon `get_joint_params` 报的实际软限位
 *  （见 `useSoloState`），只有那条路拿不到时才用这张表。
 *
 *  数字 = 固件出厂默认的 7J 软限位，两份上游拷贝一致：
 *  `litearm-tool-for-stm32/presets/current_master_defaults.yaml`（由固件 `defaults.c` 的
 *  7J 表生成）与 `pylitearm/src/pylitearm/config/litearm.yaml`。各轴范围不同，J4 非对称。
 *
 *  ⚠ 这张表从前更宽（J4 上限 0.647 rad ≈ 37°，固件在 0.017547 rad ≈ 1° 就停）：滑条推到底
 *  等于要求一个固件会拒绝或钳住的角度，于是"命令目标"与"读数"从此对不上，而界面上看不出
 *  哪边错了（issue #133）。刷新时照上面两个文件抄，别凭手感收窄 —— `soloUtils.test.ts`
 *  逐轴钉着它们。 */
export const JOINT_LIMITS: JointLimits[] = [
  { min: -2.809547, max: 2.809547 },
  { min: -1.727547, max: 1.727547 },
  { min: -2.809547, max: 2.809547 },
  { min: -3.071547, max: 0.017547 },
  { min: -2.809547, max: 2.809547 },
  { min: -1.553547, max: 1.553547 },
  { min: -1.553547, max: 1.553547 },
]

/** 当前实测关节角是否越出软限位。用于回零：`movej_sync` 可能不接受越限起点，
 *  此时必须退回固件 `home`（它明确允许从越软限/贴端发起）。 */
export function isOutsideJointLimits(q: readonly number[], limits: JointLimits[] | null): boolean {
  return q.some((v, i) => {
    const lim = limits?.[i] ?? JOINT_LIMITS[i]
    return !!lim && (v < lim.min || v > lim.max)
  })
}

/** 就绪/折叠姿态的持久化记录。`custom: false` 表示使用出厂默认 {@link HOME_JOINTS}；
 *  `custom: true` 时 `joints` 是操作员保存的实测关节角（rad）。 */
export type StoredReadyPose = {
  custom: boolean
  joints: number[] | null
}

/** 解析后的就绪姿态：实际要下发的关节角 + 是否来自自定义。
 *  连按轴数裁剪/补齐的出厂默认都不合法时 `joints` 为 `null`（没有可执行目标），
 *  `failure` 说明是哪根轴、哪个范围出了问题。 */
export type ResolvedReadyPose =
  | { joints: number[]; custom: boolean }
  | { joints: null; custom: false; failure: ReadyPoseValidationFailure }

export type ReadyPoseValidationFailure =
  | { ok: false; reason: 'count'; expected: number; actual: number }
  | { ok: false; reason: 'nonFinite'; joint: number }
  | { ok: false; reason: 'outOfLimits'; joint: number; value: number; min: number; max: number }

export type ReadyPoseValidationResult =
  | { ok: true; joints: number[] }
  | ReadyPoseValidationFailure

/** 校验一组候选就绪姿态：轴数匹配、全为有限数、且落在软限位内（issue #291）。
 *  `limits` 为 daemon `get_joint_params` 读回的实测软限位；缺失时退回内置 {@link JOINT_LIMITS}。
 *  轴号从 1 开始，与界面上的 J1–J7 一致。 */
export function validateReadyPose(
  joints: unknown,
  jointCount: number,
  limits?: readonly JointLimits[] | null,
): ReadyPoseValidationResult {
  if (!Array.isArray(joints)) {
    return { ok: false, reason: 'count', expected: jointCount, actual: 0 }
  }
  if (joints.length !== jointCount) {
    return { ok: false, reason: 'count', expected: jointCount, actual: joints.length }
  }
  for (let i = 0; i < jointCount; i++) {
    const value: unknown = joints[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: 'nonFinite', joint: i + 1 }
    }
    const lim = limits?.[i] ?? JOINT_LIMITS[i]
    if (lim && (value < lim.min || value > lim.max)) {
      return { ok: false, reason: 'outOfLimits', joint: i + 1, value, min: lim.min, max: lim.max }
    }
  }
  return { ok: true, joints: joints.slice() as number[] }
}

/** 把校验失败翻成给操作员看的那句话（i18n 查表由调用方传入）。 */
export function describeReadyPoseError(t: Translate, failure: ReadyPoseValidationFailure): string {
  switch (failure.reason) {
    case 'count':
      return t('solo:controlBar.readyPoseInvalidCount', {
        expected: failure.expected,
        actual: failure.actual,
      })
    case 'nonFinite':
      return t('solo:controlBar.readyPoseInvalidNonFinite', { joint: failure.joint })
    case 'outOfLimits':
      return t('solo:controlBar.readyPoseInvalidLimits', {
        joint: failure.joint,
        value: failure.value.toFixed(3),
        min: failure.min.toFixed(3),
        max: failure.max.toFixed(3),
      })
  }
}

/** 就绪姿态不可执行时给操作员看的那句话：越限时说明轴号与当前软限位范围（issue #362、#363）。 */
export function describeReadyPoseTargetError(
  t: Translate,
  failure: ReadyPoseValidationFailure,
): string {
  if (failure.reason !== 'outOfLimits') return describeReadyPoseError(t, failure)
  const { joint, value, min, max } = failure
  const boundary = value > max ? max : min
  // 舍入后无法区分目标与边界时，三者一起保留精度，避免窄区间显示成上下限倒置。
  const exact = Number(value.toFixed(3)) === Number(boundary.toFixed(3))
  const format = (v: number) => exact ? String(v) : v.toFixed(3)
  return t('solo:controlBar.readyPoseTargetInvalidLimits', {
    joint, value: format(value), min: format(min), max: format(max),
  })
}

/** 序列化成存储/daemon 共用的记录形状。 */
function readyPoseRecord(pose: StoredReadyPose) {
  return pose.custom
    ? { version: READY_POSE_STORAGE_VERSION, custom: true, joints: pose.joints ?? [] }
    : { version: READY_POSE_STORAGE_VERSION, custom: false }
}

/** 校验并规整任意来源（localStorage / daemon 应答）的就绪姿态记录；不合法返回 `null`。 */
export function normalizeStoredReadyPose(value: unknown): StoredReadyPose | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.version !== READY_POSE_STORAGE_VERSION) return null
  if (record.custom === false) return { custom: false, joints: null }
  if (record.custom !== true) return null
  if (!Array.isArray(record.joints) || record.joints.length === 0) return null
  const joints: number[] = []
  for (const value of record.joints) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    joints.push(value)
  }
  return { custom: true, joints }
}

/** 读回本地保存的就绪姿态记录。没存过、版本不符、JSON 损坏、字段不合法一律回退默认。
 *  ⚠ 默认参数不能写成 `= globalThis.localStorage`：某些隐私模式下连读这个属性都会抛，
 *  求值发生在函数体之外，try/catch 接不住，渲染会直接崩。属性访问放在 try 里面。 */
export function readStoredReadyPose(
  storage?: Pick<Storage, 'getItem'>,
): StoredReadyPose {
  const fallback: StoredReadyPose = { custom: false, joints: null }
  try {
    const store = storage ?? globalThis.localStorage
    if (!store) return fallback
    const raw = store.getItem(READY_POSE_STORAGE_KEY)
    if (!raw) return fallback
    return normalizeStoredReadyPose(JSON.parse(raw)) ?? fallback
  } catch {
    return fallback
  }
}

/** 写入就绪姿态记录（自定义或恢复默认），返回是否成功。不发送任何运动指令。
 *  同 {@link readStoredReadyPose}：`localStorage` 属性访问必须在 try 内。 */
export function writeStoredReadyPose(
  pose: StoredReadyPose,
  storage?: Pick<Storage, 'setItem'>,
): boolean {
  try {
    const store = storage ?? globalThis.localStorage
    if (!store) return false
    store.setItem(READY_POSE_STORAGE_KEY, JSON.stringify(readyPoseRecord(pose)))
    return true
  } catch {
    return false
  }
}

export const READY_POSE_STORE_URL = '/api/ready-pose'
export const READY_POSE_STORE_TIMEOUT_MS = DAEMON_STORE_TIMEOUT_MS

/** daemon 读取结果：不可用（离线/纯浏览器）与"确实没有记录"必须分开，后者才触发迁移。 */
export type DaemonReadyPose =
  | { status: 'unavailable' }
  | { status: 'empty' }
  | { status: 'stored'; pose: StoredReadyPose }

/** 从本地 daemon 读取就绪姿态记录；不可用、非 2xx、坏应答或超时返回 unavailable。 */
export function loadReadyPoseFromDaemon(): Promise<DaemonReadyPose> {
  return daemonStoreRequest<DaemonReadyPose>(
    READY_POSE_STORE_URL,
    { method: 'GET' },
    { status: 'unavailable' },
    (body) => {
      if (!body || typeof body !== 'object') return { status: 'unavailable' }
      const r = body as Record<string, unknown>
      if (r.ok !== true) return { status: 'unavailable' }
      if (r.pose === null) return { status: 'empty' }
      const pose = normalizeStoredReadyPose(r.pose)
      return pose ? { status: 'stored', pose } : { status: 'unavailable' }
    },
    READY_POSE_STORE_TIMEOUT_MS,
  )
}

/** 把就绪姿态记录写入本地 daemon；仅当 HTTP 成功且应答 `ok === true` 时返回 true。 */
export function saveReadyPoseToDaemon(pose: StoredReadyPose): Promise<boolean> {
  return daemonStoreRequest(
    READY_POSE_STORE_URL,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pose: readyPoseRecord(pose) }),
    },
    false,
    (body) =>
      !!body && typeof body === 'object' && (body as Record<string, unknown>).ok === true,
    READY_POSE_STORE_TIMEOUT_MS,
  )
}

/** 按当前臂的轴数与软限位解析出生效的就绪姿态：自定义姿态不合法（轴数变了、越限）时
 *  回退到按轴数裁剪/补齐的出厂默认 {@link HOME_JOINTS}；出厂默认也要过同一套校验，
 *  越出当前软限位时不返回可执行目标（`joints: null`），不悄悄夹成另一个姿态（issue #362）。 */
export function resolveReadyPose(
  stored: StoredReadyPose,
  jointCount: number,
  limits?: readonly JointLimits[] | null,
): ResolvedReadyPose {
  if (stored.custom && stored.joints) {
    const checked = validateReadyPose(stored.joints, jointCount, limits)
    if (checked.ok) return { joints: checked.joints, custom: true }
  }
  const fallback = fitJoints(HOME_JOINTS, jointCount)
  const checked = validateReadyPose(fallback, jointCount, limits)
  if (checked.ok) return { joints: checked.joints, custom: false }
  return { joints: null, custom: false, failure: checked }
}

/** 把关节限位归一化成 {min,max}[]；兼容 daemon get_joint_params 的
 *  `[{q_min,q_max}, …]`、旧形状的 `{min,max}` / `[min,max]`，以及 `{limits:[…]}` 包装。 */
export function normalizeLimits(raw: unknown): JointLimits[] | null {
  const arr = Array.isArray(raw) ? raw : (raw as { limits?: unknown } | null)?.limits
  if (!Array.isArray(arr) || arr.length === 0) return null
  const out: JointLimits[] = []
  for (const item of arr) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>
      const min = typeof o.min === 'number' ? o.min : typeof o.q_min === 'number' ? o.q_min : undefined
      const max = typeof o.max === 'number' ? o.max : typeof o.q_max === 'number' ? o.q_max : undefined
      if (min !== undefined && max !== undefined && max > min) {
        out.push({ min, max })
        continue
      }
    }
    if (
      Array.isArray(item) &&
      item.length >= 2 &&
      typeof item[0] === 'number' &&
      typeof item[1] === 'number' &&
      item[1] > item[0]
    ) {
      out.push({ min: item[0], max: item[1] })
      continue
    }
    return null
  }
  return out
}

export function jointRange(joint: number) {
  return JOINT_LIMITS[joint] ?? { min: -Math.PI, max: Math.PI }
}

export function pctToRadNum(pct: number, joint: number) {
  const { min, max } = jointRange(joint)
  return min + ((max - min) * pct) / 100
}

export function pctToRad(pct: number, joint: number) {
  return pctToRadNum(pct, joint).toFixed(3)
}

/** Inverse of pctToRad — real joint radians back to a 0–100 slider position. */
export function radToPct(rad: number, joint: number) {
  const { min, max } = jointRange(joint)
  return Math.min(100, Math.max(0, ((rad - min) / (max - min)) * 100))
}
