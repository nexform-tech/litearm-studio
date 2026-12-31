import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { PadCell } from '../../components/DirectionPad'
import type { SegItem } from '../../components/SegmentedControl'
import { armClient, formatArmError, isMotionSuperseded, useArmConnection, useArmState, useArmMetrics, type Pose6, type SeriesSample } from '@/lib/arm'
import { setOpError, useMotionLock, useOpError } from '@/lib/arm/consoleStatus'
import { isActivationRequiredError } from '@/lib/arm/errors'
import { DEFAULT_JOINT_COUNT, resolveJointCount } from '@/lib/arm/axes'
import { jogPose, rpyToMat3, mat3ToRpy, type Mat3 } from '@/lib/arm/geometry'
import {
  ARM_OPERATIONAL_STATES,
  FIRST_SEGMENT_POINTS,
  HOME_SYNC_SPEED,
  JOINT_JOG_INTERVAL_MS,
  JOINT_JOG_SPEED,
  JOINT_JOG_STEP_PCT,
  MODE_INTENT_TIMEOUT_MS,
  ROT_STEPS,
  SEED_JOINT_PCT,
  SOLO_SPEED_STORAGE_KEY,
  TRANS_STEPS,
  ZERO_JOINTS,
  cartUnsupportedHintKey,
  describeArmFault,
  describeReadyPoseError,
  describeReadyPoseTargetError,
  fallbackJointLimit,
  faultReasonByJoint,
  firmwareReasonTitle,
  fitJointPct,
  fitJoints,
  isOutsideJointLimits,
  latchedFaultAxes,
  jointTargetFrom,
  loadReadyPoseFromDaemon,
  movelUnsettled,
  nextSegmentPoints,
  normalizeLimits,
  parseJog,
  readStoredReadyPose,
  readStoredSpeed,
  resolveReadyPose,
  saveReadyPoseToDaemon,
  validateReadyPose,
  writeStoredReadyPose,
} from './soloUtils'
import type { FirmwareFaultReason, JointLimits, StoredReadyPose } from './soloUtils'
import { collectArmFaults } from './faults'

// 兼容旧公开入口：纯函数/常量已迁移到 ./soloUtils，这里保持 re-export，
// 避免外部（含测试）在拆分后改动 import 路径。
export { HOME_JOINTS, ZERO_JOINTS, normalizeLimits, readStoredSpeed } from './soloUtils'

type Frame = 'base' | 'tool'
type ArmMode = '位置' | '零重力'

/** 「将当前姿态设为就绪/折叠姿态」被禁用的原因。 */
export type ReadyPoseSaveBlockedReason =
  | 'sim'
  | 'notConnected'
  | 'faulted'
  | 'notEnabled'
  | 'zeroGravity'
  | 'moving'
  | null

/** 一条关节目标下发任务（滑条松手 / 就绪姿态 / 回零）。 */
type JointDispatchJob = {
  seq: number
  /** 创建时的目标：滑条显示它，显式按钮也直接用它。 */
  next: number[]
  /**
   * 真正发送前重新解析目标（滑条松手用）。排队中的目标可能在**上一秒的实测**
   * 上算出，而上一秒那条命令可能已经超时停在半路 —— 不重算就会把那条命令
   * 没走到的目标原样带给下一条（PR #283 的真机追加测试）。
   */
  resolve?: () => number[]
  send: (next: number[]) => Promise<unknown>
  errorKey: string
  vars?: Record<string, unknown>
}

export type { SeriesSample }

/** 3D 预览的数据源：仿真跟随虚拟关节姿态，实机跟随广播的实际关节角。 */
export type PreviewFeed = { mode: 'sim'; q: number[] } | { mode: 'real'; q: number[] | null }

export type SoloState = {
  /** 仿真模式下的本地使能开关；实机模式由广播状态派生，不使用该值。 */
  enabled: boolean
  real: boolean
  mode: ArmMode
  /** 已下发但广播尚未确认的模式切换意图；null 表示以广播状态为准。 */
  modeIntent: ArmMode | null
  speed: number
  frame: Frame
  expanded: boolean
  jointPct: number[]
  releaseOnly: boolean
  transStep: string
  rotStep: string
  fault: boolean
}

/** 位姿轮询周期：100ms = 10Hz。比原来的 400ms 快 4 倍，但仍低于状态广播的 50Hz。 */
const POSE_POLL_MS = 100
/** 超过这么久没有新的位姿读数，就把已有数字标成「已过期」（不直接清空）。 */
const POSE_STALE_MS = 1500

/**
 * 松手时是否发 `stop_jog`。**暂时关闭**：固件 1.12.3 在 `movel` 在途时收到
 * `stop_jog` 的 `movej` 接管，会锁存安全故障（FAULT/EMERGENCY）并失能——现场
 * 两次掉臂都是这条路径（2026-12-10 16:08 / 18:16，7J 1.12.3）。
 *
 * ⚠ 关闭后松手会让**在途续段走完**：续段按 `NEXT_SEGMENT_MAX_TRANS_M`（50mm）/
 * `NEXT_SEGMENT_MAX_ROT_RAD`（20°）封顶——默认 10mm/5° 时约 50mm/20°，最大步长
 * 只剩 1 点。恢复前仍要等固件把 movej 接管修好；不要把这个开关当成永久方案。
 */
const STOP_JOG_ON_RELEASE = false

const INITIAL_STATE: SoloState = {
  enabled: true,
  real: true,
  mode: '位置',
  modeIntent: null,
  speed: 50,
  frame: 'base',
  expanded: false,
  jointPct: [...SEED_JOINT_PCT],
  releaseOnly: true,
  transStep: '10 mm',
  rotStep: '5 °',
  fault: false,
}

function getInitialSoloState(): SoloState {
  return { ...INITIAL_STATE, speed: readStoredSpeed() }
}

function pillProps<T extends string>(current: T, id: T) {
  return {
    active: current === id,
    bg: current === id ? 'var(--seg-active)' : 'transparent',
    fg: current === id ? 'var(--ink)' : 'var(--ink-subtle)',
  }
}

/** `useSoloState` 的展示侧开关。 */
export type UseSoloStateOptions = {
  /** 实时曲线面板是否展开；收起时停止曲线采样，不再占用采样与重渲染资源。 */
  metricsVisible?: boolean
}

export function useSoloState(options: UseSoloStateOptions = {}) {
  const metricsVisible = options.metricsVisible ?? true
  const { t } = useTranslation(['common', 'solo'])
  const [s, setS] = useState(getInitialSoloState)
  const update = (patch: Partial<SoloState>) => setS((prev) => ({ ...prev, ...patch }))

  // ── 全局速度持久化：滑块变化即写入 localStorage，刷新后恢复 ──
  useEffect(() => {
    try {
      localStorage.setItem(SOLO_SPEED_STORAGE_KEY, String(s.speed))
    } catch {
      // 忽略 localStorage 写入错误
    }
  }, [s.speed])

  // ── 就绪/折叠姿态持久化（issue #291）：daemon 是权威副本（与端口/origin 无关），
  //    localStorage 作缓存与离线兜底；保存/恢复写穿到 daemon，只写存储、不发运动指令 ──
  const [storedReadyPose, setStoredReadyPose] = useState<StoredReadyPose>(() =>
    readStoredReadyPose(),
  )
  const readyPoseVersionRef = useRef(0)
  const readyPoseMountedRef = useRef(true)
  const readyPosePersistRef = useRef<Promise<unknown>>(Promise.resolve())

  const persistReadyPoseToDaemon = (pose: StoredReadyPose) => {
    readyPosePersistRef.current = readyPosePersistRef.current
      .then(() => saveReadyPoseToDaemon(pose))
      .catch(() => false)
  }

  // 首次挂载：先用 localStorage 同步渲染，再向本地 daemon 读权威记录。
  // daemon 有记录时以它为准并回写缓存；daemon 为空而本地有自定义姿态时迁移上传；
  // 读不到（纯浏览器/离线）就继续用本地缓存。迟到的读取不得覆盖期间发生的保存/恢复。
  useEffect(() => {
    readyPoseMountedRef.current = true
    const gen = readyPoseVersionRef.current
    const local = readStoredReadyPose()
    void (async () => {
      const result = await loadReadyPoseFromDaemon()
      if (!readyPoseMountedRef.current || readyPoseVersionRef.current !== gen) return
      if (result.status === 'unavailable') return
      if (result.status === 'empty') {
        if (local.custom) persistReadyPoseToDaemon(local)
        return
      }
      readyPoseVersionRef.current += 1
      setStoredReadyPose(result.pose)
      writeStoredReadyPose(result.pose)
    })()
    return () => {
      readyPoseMountedRef.current = false
    }
  }, [])

  const { status: armStatus, conn, motionBusy } = useArmConnection()
  const armState = useArmState()
  const connected = armStatus === 'connected'

  // 这台臂有几个轴 —— 唯一来源是 daemon `conn` 帧里的 `n`（issue #37）。以前滑条、
  // 读数与 movej 目标都按写死的 7 轴来，`{1J}` 台架上会多发 6 个假关节角。
  // 仿真模式固定内置虚拟臂的轴数：那时姿态本来就是前端造的。
  const jointCount = s.real ? resolveJointCount(conn, armState) : DEFAULT_JOINT_COUNT

  // `s.jointPct` 可能还是按内置 7 轴种的初始值（或上一次连的另一种臂），按当前轴数
  // 裁剪/补齐后再交给界面与指令，保证"看到几根滑条"就等于"发出去几个关节角"。
  const jointPct = useMemo(() => fitJointPct(s.jointPct, jointCount), [s.jointPct, jointCount])

  // 已下发、尚未落地的关节目标。非空时**滑条显示这个目标**，而不是广播里的测量角：
  // 手臂还没起步时广播仍报着下发前的位置，直接跟随就会让刚松手的滑块立刻弹回去
  // （操作员原话：“拽完跳回去了”），看上去像指令丢了，于是反复拖；后几条接管命令
  // 又会排在在途命令后面，变成“过一会才动”。目标保留到这条 movej 落地（到位 /
  // 失败 / 超时）为止；被新目标接管时由新的那条负责。`jointPct` 仍是测量值，
  // 状态卡与 3D 预览照常显示真实姿态。
  const [pendingJoints, setPendingJoints] = useState<{ pct: number[]; seq: number } | null>(null)
  const jointDispatchSeq = useRef(0)
  //: 最近一条**成功落地**的关节目标（在途时就是正在走的目标）。失败 / 超时 /
  //: 被接管时清空，下一条目标改以实测为基准 —— 否则一条到不了的端点目标会
  //: 被原样带进后续命令。滑条松手时用它区分"还在动的轴"和"已经到位的轴"
  //: （见 `jointTargetFrom`）。
  const jointSent = useRef<typeof pendingJoints>(null)
  //: 最新一帧广播的实测百分比。滑条松手的目标在**真正发送时**才解析，要用的是
  //: 发送那一刻的实测值，而不是松手那一刻的闭包快照。
  const jointMeasured = useRef(jointPct)
  //: 滑条松手的**最新**目标。同一条命令在途时只保留一条待发目标，避免连发
  //: 十几条接管 movej 把 daemon 的队列塞满（issue #281）。
  const jointQueued = useRef<JointDispatchJob | null>(null)
  const jointPumpRunning = useRef(false)
  //: 作废代号。reset/disable 之后旧命令可能还挂在链路上，新的目标不能等它 ——
  //: 清目标时把泵的代数推进一格，旧泵收尾时看到代数变了就不再碰状态。
  const jointQueueEpoch = useRef(0)
  /** 仿真模式关节长按点动的本地定时器；同一时刻只允许一个方向在跑。 */
  const jointJogTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  /** 就绪姿态下发请求代号：连续点击时只让最新一次刷新完成后下发（issue #363）。 */
  const readyPoseRequestRef = useRef(0)
  /** 实机连续点动的会话号与在途标记（松开时据此决定是否发 joint_jog_stop）。 */
  const jointJogRef = useRef({ seq: 0, running: false, joint: 0 })
  /** 在途的 enterZeroGravity 请求；并发调用复用同一个 promise，避免重复发 zero_g_start。 */
  const zeroGEnterInFlightRef = useRef<Promise<boolean> | null>(null)
  /** 在途的 exitZeroGravity 请求；并发调用复用同一个 promise，避免重复发 zero_g_stop。 */
  const zeroGExitInFlightRef = useRef<Promise<boolean> | null>(null)
  const displayPct = useMemo(
    () => (pendingJoints ? fitJointPct(pendingJoints.pct, jointCount) : jointPct),
    [pendingJoints, jointCount, jointPct],
  )
  useEffect(() => {
    jointMeasured.current = jointPct
  }, [jointPct])

  // 固件是否编译了笛卡尔规划（`conn.cart`，daemon 连接时探测固件得出）。只在
  // **已连接且固件明确报告 cart=false** 时判定为不支持：仿真模式不下发指令，
  // 未连接时也发不出指令，这两种情况都不该冒出"固件没有笛卡尔规划"的说法。
  const cartUnsupported = s.real && connected && conn?.cart === false

  // 不可用的**成因**：是固件确报不支持，还是探测那三帧没答上来（`arm_info` 把 SDK 的
  // `_cart_probe_silent` 一起发过来了）。两者都要关掉笛卡尔（SDK 同样 fail-closed），
  // 但说法不同 —— 见 `cartUnsupportedHintKey`。
  const cartProbeSilent = cartUnsupported && conn?.cartProbeSilent === true
  const cartHintKey = cartUnsupported
    ? cartUnsupportedHintKey(cartProbeSilent)
    : null

  // 滑条 0–100 的弧度映射：优先用 daemon get_joint_params 的实际软限位，
  // 未连接/拿不到时回退 ±π（见 `soloUtils.fallbackJointLimit`）。
  const [jointLimits, setJointLimits] = useState<JointLimits[] | null>(null)

  // 当前生效的就绪/折叠姿态：保存的自定义姿态按当前轴数与软限位重新校验，
  // 轴数不匹配或越限时回退出厂默认 HOME_JOINTS（按轴数裁剪/补齐）。
  const readyPose = useMemo(
    () => resolveReadyPose(storedReadyPose, jointCount, jointLimits),
    [storedReadyPose, jointCount, jointLimits],
  )

  // 自定义姿态有效时，仍需单独检查恢复默认后能否执行。
  const readyPoseDefaultError = useMemo(() => {
    const resolved = resolveReadyPose({ custom: false, joints: null }, jointCount, jointLimits)
    return resolved.joints === null ? describeReadyPoseTargetError(t, resolved.failure) : null
  }, [jointCount, jointLimits, t])

  // 下发就绪姿态前会异步重读软限位（issue #363）；读回期间连接身份、轴数或
  // 实机/仿真模式变了，旧的解析结果就不能再下发。
  const armContextRef = useRef({ connected, conn, jointCount, real: s.real })
  useEffect(() => {
    armContextRef.current = { connected, conn, jointCount, real: s.real }
  }, [connected, conn, jointCount, s.real])

  useEffect(() => {
    if (!connected) {
      setJointLimits(null)
      return
    }
    let cancelled = false
    armClient
      .getJointParams()
      .then((raw) => {
        if (cancelled) return
        const normalized = normalizeLimits(raw)
        if (normalized) setJointLimits(normalized)
      })
      .catch((err) => {
        // ⚠ 不许静默回退：滑条会退回**内置**量程，但界面仍宣称是这台臂的范围。
        // 静默的话，按滑条的百分比换算出的目标角可能落在固件软限位之外。至少说一声。
        if (cancelled) return
        console.warn('get_joint_params failed; falling back to ±π joint limits', err)
        toast.warning(t('common:errors.jointLimitsFallback'), { id: 'joint-limits-fallback' })
      })
    return () => {
      cancelled = true
    }
  }, [connected, t])

  // 固件调速器（`set_speed` 0x21）是**全局且持续**的速度上限：它一直夹着之后每一条
  // 运动，直到复位或断电，而且协议没有回读 —— 界面上看不见它。本页的速度滑条只是
  // 单条轨迹的倍率（`movej(q, speed)`）。旧版本的就绪姿态/回零会把滑条值写进调速器，
  // 于是回零之后滑条再往上推也不生效，重启上位机也修不好（issue #236）。
  // 连接后把它归一到 100%：滑条重新成为唯一的速度来源，顺带救回已经被旧版本写坏的设备。
  useEffect(() => {
    if (!connected || !s.real) return
    armClient.setSpeed(100).catch((err) => {
      // 归一化失败不弹红框：它不阻止任何操作，真正要紧的是接下来那条运动能否下达。
      console.warn('failed to normalize the firmware speed governor', err)
    })
  }, [connected, s.real])

  const limitsOf = useCallback(
    (i: number) => jointLimits?.[i] ?? fallbackJointLimit(),
    [jointLimits],
  )
  const toRad = useCallback((pct: number, i: number) => {
    const { min, max } = limitsOf(i)
    return min + ((max - min) * pct) / 100
  }, [limitsOf])
  const toPct = useCallback((rad: number, i: number) => {
    const { min, max } = limitsOf(i)
    return Math.min(100, Math.max(0, ((rad - min) / (max - min)) * 100))
  }, [limitsOf])

  // 最近一次失败的机械臂指令。此前这些错误只进 console，界面上只剩一个说不清缘由的故障灯。
  // 存的是**词条名**（`solo:ops.*` / `solo:controlBar.*`），不是翻好的那一句：这条记录会
  // 一直挂在顶栏报警区里，存句子就等于把出错那一刻的语言冻在里面。
  // 放模块级 store（而不是 useState）：顶栏不一定和控制页同时挂载，切页后报警要还在。
  const lastError = useOpError()
  const motionLock = useMotionLock()
  const refuseMotionLocked = useCallback((): boolean => {
    if (motionLock === null) return false
    toast.warning(
      t(motionLock === 'recording'
        ? 'solo:trajectory.motionLockedRecording'
        : 'solo:trajectory.motionLocked'),
      { id: 'solo-motion-locked' },
    )
    return true
  }, [motionLock, t])
  const reportError = useCallback((opKey: string, err: unknown, vars?: Record<string, unknown>) => {
    // 被更新目标接管的旧运动不是失败：它晚到的超时/拒绝不该弹红框。
    if (isMotionSuperseded(err)) return
    console.error(`${opKey} failed`, err)
    const msg = formatArmError(err)
    setOpError({
      opKey,
      opVars: vars,
      msg,
      action: isActivationRequiredError(err) ? 'activate' : undefined,
    })
    toast.error(t('common:errors.opFailed', { op: t(opKey, vars), message: msg }), {
      id: `solo-error-${opKey}`,
    })
  }, [t])

  /**
   * 真正发一条关节目标。`jointSent` 只在这里写：它是"最近成功上链路的目标"，
   * 与排队中的 `jointQueued` 不是一回事（见 `dispatchJoint` 的基准选择）。
   *
   * 目标在这里才解析（`job.resolve`）：排队的滑条目标可能是在上一条命令还在途
   * 时算出的，等它真正发送时，上一条可能已经超时停在半路。用发送时的实测重建
   * 其余轴，就不会把那条命令没走到的端点原样再发一遍。
   */
  const runJointDispatch = useCallback(
    (job: JointDispatchJob) => {
      const next = job.resolve ? job.resolve() : job.next
      const sent = { pct: next, seq: job.seq }
      jointSent.current = sent
      // 排队期间滑条显示的是创建时的目标；发送时若基准变了，把显示也改成
      // 真正发出去的那组，免得界面说一套、链路走另一套。
      if (jointDispatchSeq.current === job.seq) {
        setPendingJoints(sent)
      }
      return job.send(next)
        .then(() => {
          setOpError(null)
          // RPC 落地可能早于下一帧 20 Hz 广播。先把实测数组钉到目标上，再撤保持，
          // 否则这一帧会显示广播里还没跟上的旧角度，滑块闪一下再回去。
          setS((p) => ({ ...p, jointPct: next }))
        })
        .catch((err) => {
          // 这条目标没有落地（超时 / 拒绝 / 被接管）。它不能再作为下一条的
          // "在途目标"：软限位端点这类到不了的目标会因此被原样继承，让只动
          // 另一根轴的下一条命令再卡满一次 15 s（PR #283 追加测试）。
          if (jointSent.current === sent) jointSent.current = null
          reportError(job.errorKey, err, job.vars)
        })
        .finally(() => {
          // 就绪操作可能撤掉排队项并恢复显示这条在途目标，只清理自身。
          setPendingJoints((prev) => prev?.seq === job.seq ? null : prev)
          // 没有排队目标时，成功落地的目标不再作为下一次的基准：广播很快会跟上，
          // 之后应以实测为准（别的客户端也可能刚动过臂）。有排队目标时保留它，
          // 让排队目标发送时还能续上仍在途的轴。失败/超时的情形已在 `catch`
          // 里清掉，这里只处理成功。
          if (!jointQueued.current && jointSent.current === sent) {
            jointSent.current = null
          }
        })
    },
    [reportError],
  )

  /** 串行泵：一条在途时只保留最新一条待发目标（滑条松手用，见 issue #281）。 */
  const pumpJointQueue = useCallback(() => {
    if (jointPumpRunning.current) return
    jointPumpRunning.current = true
    const epoch = jointQueueEpoch.current
    void (async () => {
      try {
        while (jointQueued.current && jointQueueEpoch.current === epoch) {
          const job = jointQueued.current
          jointQueued.current = null
          // 排队期间若又下发了更新的显式目标（就绪姿态/批量发送/回零），
          // 这条滑条目标已经作废，不能排在显式命令后面再把它覆盖掉。
          if (job.seq < jointDispatchSeq.current) continue
          await runJointDispatch(job)
        }
      } finally {
        // 清目标已经开了一条新泵：旧泵收尾不许把它标志位抹掉。
        if (jointQueueEpoch.current === epoch) jointPumpRunning.current = false
      }
    })()
  }, [runJointDispatch])

  /**
   * 关节目标统一下发：先把目标挂到滑条上，再发命令；命令落地（到位 / 失败 /
   * 超时）后才让滑条回到广播的测量值。被新目标接管的旧命令晚些也会落地，
   * 但它的序号已经不是最新的，不许清掉新目标。
   *
   * `coalesce` 只给滑条松手用：连续拖动时旧目标还没发出去就被新目标替换，
   * 既省 RPC，也让 daemon 的接管队列不会堆起来。显式按钮（就绪姿态/回零）
   * 仍立即下发。
   *
   * 显式下发是**最新的关节目标**：排队中的滑条目标必须当场作废，否则在途的
   * 滑条命令一落地，泵就会把那条旧目标发出去，覆盖刚点的 Ready Pose/批量发送。
   *
   * `resolve` 同样只给滑条松手用：真正发送时再按当时的实测/在途目标重建一次。
   */
  const dispatchJointTarget = useCallback(
    (next: number[], send: (next: number[]) => Promise<unknown>, errorKey: string,
     vars?: Record<string, unknown>, coalesce = false,
     resolve?: () => number[]) => {
      if (refuseMotionLocked()) return
      const seq = ++jointDispatchSeq.current
      setPendingJoints({ pct: next, seq })
      const job: JointDispatchJob = { seq, next, resolve, send, errorKey, vars }
      if (!coalesce) {
        // 不推进 `jointQueueEpoch`：在途的滑条命令仍由原来那个泵等它落地，
        // 旧泵收尾时还要把 `jointPumpRunning` 复位；只把排队的那条丢掉。
        jointQueued.current = null
        void runJointDispatch(job)
        return
      }
      jointQueued.current = job
      pumpJointQueue()
    },
    [pumpJointQueue, runJointDispatch, refuseMotionLocked],
  )

  /** 作废滑条上的在途目标与排队中的目标，并让旧命令晚到的结算失效。 */
  const clearJointTarget = useCallback(() => {
    jointDispatchSeq.current += 1
    jointQueueEpoch.current += 1
    jointQueued.current = null
    jointPumpRunning.current = false
    jointSent.current = null
    setPendingJoints(null)
  }, [])

  /**
   * 真机操作前的统一门禁：未连接 / 仿真模式给出明确提示，而不是静默 return。
   * `true` = 可以继续下发。
   */
  const ensureRealConnected = useCallback((): boolean => {
    if (s.real && connected) return true
    if (!s.real) {
      toast.warning(t('solo:cartesian.simHint'), { id: 'solo-sim-only' })
    } else {
      toast.warning(t('common:errors.notConnected'), { id: 'solo-not-connected' })
    }
    return false
  }, [s.real, connected, t])

  // 笛卡尔位姿（X/Y/Z/RX/RY/RZ）是**独立的 RPC**，不在状态广播里。
  // `null` = 还没有成功读过（不是 0）；`cartPoseError` 只影响提示，不清掉最后一帧 ——
  // 运动期间宁可显示上一帧并标「已过期」，也不要突然把数字清空。
  const [cartPose, setCartPose] = useState<Pose6 | null>(null)
  const [cartPoseError, setCartPoseError] = useState<string | null>(null)
  const [cartPoseAt, setCartPoseAt] = useState<number | null>(null)

  const armStateRef = useRef(armState)
  armStateRef.current = armState

  // 广播里的真实模式（zero_gravity ⇔ 零重力）；仿真/未连接时为 null。
  const broadcastMode: ArmMode | null =
    s.real && armState ? (armState.state === 'zero_gravity' ? '零重力' : '位置') : null

  // 模式意图对账：广播追上意图即清除意图，回到"以广播为准"。依赖的是派生出的
  // 模式字符串而非 armState 本身，否则 20Hz 广播会不停重置下面的超时定时器。
  useEffect(() => {
    if (!s.modeIntent) return
    if (!s.real || broadcastMode === s.modeIntent) {
      setS((p) => (p.modeIntent ? { ...p, modeIntent: null } : p))
      return
    }
    const id = setTimeout(() => setS((p) => ({ ...p, modeIntent: null })), MODE_INTENT_TIMEOUT_MS)
    return () => clearTimeout(id)
  }, [s.modeIntent, s.real, broadcastMode])

  const metricsState = useArmMetrics({ real: s.real, enabled: metricsVisible })

  // 笛卡尔点动状态：按住时逐段生成目标位姿并用 movel 直线趋近，松开即停止续段。
  const jogHoldingRef = useRef(false)
  const jogGenRef = useRef(0)
  const jogContinuousRef = useRef(false)
  //: 当前这一次按住期间的**固定目标位姿**（位置 + 旋转矩阵）。
  //: 按下时从实测 TCP 锚定，续段只在它上面叠加步长 —— 每段回读实测 TCP 当基准会把
  //: 单段到位残差 / 重力下垂（0.6–1.5mm）逐段累积成持续下坠（issue #299）。
  //: 松手 / 重新按下 / 点「同步当前位姿」时作废或重新锚定。
  const jogTargetRef = useRef<[number[], Mat3] | null>(null)

  const runJog = useCallback(
    async (gen: number, axis: 'X' | 'Y' | 'Z', isRot: boolean, step: number, frame: Frame, speed: number) => {
      let first = true
      try {
        while (gen === jogGenRef.current) {
          // 按住期间状态变成零重力 / 故障 / 失能：固件会拒绝 movel，零重力下臂还会
          // 在重力下继续下垂。立即停住续段，不要一条条撞上拒绝再报错。
          const st = armStateRef.current
          if (st && (
            st.state === 'zero_gravity' ||
            st.state === 'fault' ||
            st.faulted ||
            !st.enabled ||
            (Array.isArray(st.errs) && st.errs.some((e) => e >= 8))
          )) {
            jogHoldingRef.current = false
            break
          }

          // 固定目标只在按下后的首段锚定一次；续段不再回读实测 TCP（issue #299）。
          if (!jogTargetRef.current) {
            const pose6 = await armClient.getTcpPose()
            // 异步等待期间如果被新操作覆盖，直接退出
            if (gen !== jogGenRef.current) break
            if (!Array.isArray(pose6) || pose6.length < 6 || pose6.some((v) => !Number.isFinite(v))) {
              throw new Error('empty tcp pose')
            }
            // 等待期间可能刚点过「同步当前位姿」重新锚定；已经有目标就不再覆盖。
            if (!jogTargetRef.current) {
              jogTargetRef.current = [
                [pose6[0], pose6[1], pose6[2]],
                rpyToMat3(pose6[3], pose6[4], pose6[5]),
              ]
            }
          }
          // 续段必须处于按住状态才继续
          if (!first && !jogHoldingRef.current) break

          if (!first) {
            jogContinuousRef.current = true
          }

          // 续段按总行程/总角度封顶：stop_jog 关闭期间，松手后最多走完这一段，
          // 不能再用固定的 16×步长（默认 160mm/80°，最大 800mm/480°）。
          const points = first ? FIRST_SEGMENT_POINTS : nextSegmentPoints(step, isRot)
          first = false

          // 本地生成笛卡尔路点；daemon 只有 movel（单条直线），逐段下发末点目标。
          // 从上一次**目标**继续叠加：旋转只改 R（位置保持锚定值），平移只改位置
          // （R 保持锚定值），所以续段天然保持另一组分量不变。
          const base = jogTargetRef.current
          if (!base) break
          let p: [number[], number[][]] = [base[0], base[1]]
          for (let i = 0; i < points; i++) {
            p = jogPose(p, axis, isRot ? 'rotate' : 'translate', step, frame)
          }

          if (gen !== jogGenRef.current) break
          const rpy = mat3ToRpy(p[1] as Mat3)
          const target: Pose6 = [p[0][0], p[0][1], p[0][2], rpy[0], rpy[1], rpy[2]]
          // 先记下新目标再发：在途期间点「同步当前位姿」可以把下一段重新锚定到实测。
          jogTargetRef.current = p
          const outcome = await armClient.movel(target, speed / 100)
          if (gen !== jogGenRef.current) break
          // 这一段没有停在目标上（回读 TCP 超出容差 / 被别的运动作废）：停住续段并
          // 提示，不把偏差默默带进下一段（issue #299）。
          if (movelUnsettled(outcome)) {
            jogHoldingRef.current = false
            jogTargetRef.current = null
            toast.warning(t('solo:cartesian.jogUnsettled'), { id: 'solo-cart-jog-unsettled' })
            break
          }
          // 点动也是运动指令：这一段走完就说明规划链路是通的，上一次失败（例如固件多发了
          // 一条 0x4E，已按脱同步报过错）的红框必须跟着消失 —— 否则操作员会一直以为它还没好。
          // 只认**当前这一代**：新一次点动已经接管时，上一代迟到的成功不能抹掉新一代的失败。
          if (gen === jogGenRef.current) setOpError(null)
          if (!jogHoldingRef.current || gen !== jogGenRef.current) break
        }
      } catch (err) {
        if (jogHoldingRef.current && gen === jogGenRef.current) {
          // ⚠ 之前只 `console.error` —— 点动被拒（运动互斥/未使能/链路故障）时面板
          // 毫无反应，操作员只能反复按。走统一报错（toast id 相同 ⇒ 不会刷屏）。
          reportError('solo:ops.cartesianJog', err)
          jogHoldingRef.current = false
          jogTargetRef.current = null
        }
      } finally {
        if (gen === jogGenRef.current) {
          jogContinuousRef.current = false
        }
      }
    },
    [reportError, t],
  )

  // 进入仿真：沿用实机模式的当前关节姿态作为纯前端临时模拟的起点，
  // 避免从初始姿态跳变；仿真期间广播不再更新 jointPct。
  useEffect(() => {
    if (s.real) return
    setS((p) => ({ ...p, fault: false }))
  }, [s.real])

  // 切回实机：丢弃仿真期间的全部虚拟状态（有广播时由下方同步 effect 在同一
  // 提交内覆盖为实际关节角；未连接则回到初始姿态）。
  useEffect(() => {
    if (!s.real) return
    setS((p) => ({ ...p, jointPct: [...INITIAL_STATE.jointPct], fault: false }))
  }, [s.real])

  // 实机模式：jointPct 跟随广播的实际关节角（JointSpacePanel 拖动时会用本地
  // staged 值遮蔽广播，不会打断在途手势）。仿真模式为纯前端虚拟姿态，不受广播污染。
  useEffect(() => {
    if (!armState || !s.real) return
    const rawQ = armState.q
    if (!Array.isArray(rawQ) || rawQ.length === 0) return
    const next = rawQ.slice(0, jointCount).map((rad, i) => toPct(rad, i))
    setS((p) => {
      // 值未变化时保持原状态引用，避免广播/渲染抖动触发无限更新。
      if (p.jointPct.length === next.length && p.jointPct.every((v, i) => v === next[i])) return p
      return { ...p, jointPct: next }
    })
  }, [armState, s.real, toPct, jointCount])

  // Cartesian pose is fetched on an RPC, not part of the state broadcast.
  // 关节与笛卡尔现在**同时可见**（不再用页签二选一），所以只要连着就轮询；
  // 固件没有笛卡尔规划时不轮询——那条读口必然失败。
  //
  // ⚠ 这里是**自调度**而不是 `setInterval`: 上一条 `get_tcp` 没回来就不发下一条。
  // 否则一次丢应答 (SDK 默认 0.6s 超时) 叠上 400ms 的定时器会把请求越排越多,
  // 而它们排在 daemon 的有序上行队列里, 会把后续运动命令一起拖慢。
  // 100ms = 10Hz: 位姿是操作员盯着看的数字, 2.5Hz 太慢; daemon 侧已经给
  // `get_tcp` 单独一条只读通道, 关节运动不会把位姿轮询排在后面。`movel` 是例外
  // (它收尾要读 TCP, 两条同名读不能并发), 那条通道会等它停稳 —— 此时下面的
  // `cartPoseStale` 会把旧读数标成「已过期」, 不再假装是实时值。
  useEffect(() => {
    if (!s.real || !connected || cartUnsupported) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (cancelled) return
      let failed = false
      try {
        const pose = await armClient.getTcpPose()
        if (cancelled) return
        // daemon 在短帧/读不到时会回 `null`; 那不是 0,0,0 —— 按失败处理。
        if (!Array.isArray(pose) || pose.length < 6 || pose.some((v) => !Number.isFinite(v))) {
          throw new Error('empty tcp pose')
        }
        setCartPose(pose)
        setCartPoseError(null)
        setCartPoseAt(Date.now())
      } catch (err) {
        failed = true
        if (!cancelled) setCartPoseError(formatArmError(err) || String(err))
      } finally {
        // 失败时 SDK 自己已经等了 0.6s; 再等 500ms 再试, 不要把失败也打成 10Hz。
        if (!cancelled) timer = setTimeout(() => void tick(), failed ? 500 : POSE_POLL_MS)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [connected, cartUnsupported, s.real])

  // 离开实机/断开/笛卡尔不可用时，位姿必须作废：上一会话的数字不能挂在新会话上。
  useEffect(() => {
    if (s.real && connected && !cartUnsupported) return
    setCartPose(null)
    setCartPoseError(null)
    setCartPoseAt(null)
  }, [connected, cartUnsupported, s.real])

  const cartPoseStale =
    cartPose != null &&
    (cartPoseError != null ||
      (cartPoseAt != null && Date.now() - cartPoseAt > POSE_STALE_MS))
  // 没有位姿时 PosePanel 显示的那一句：能力缺失 (cartHintKey) 之外，还要区分
  // 「正在读」「读失败」「未连接」「仿真」—— 不能一律说成固件不支持。
  const cartPoseHintKey = cartUnsupported
    ? cartHintKey
    : !s.real
      ? 'solo:cartesian.poseSim'
      : !connected
        ? 'solo:cartesian.poseDisconnected'
        : cartPoseError
          ? 'solo:cartesian.poseReadFailed'
          : 'solo:cartesian.poseReading'
  const cartPoseNotice =
    cartPose != null && cartPoseStale ? 'solo:cartesian.poseStale' : null

  const armErrs = s.real && armState ? (armState.errs ?? []) : []
  const realEnabled = s.real && connected && armState != null && armState.enabled && ARM_OPERATIONAL_STATES.has(armState.state)
  const realJointFault = s.real && armState != null && (armErrs.some((e) => e >= 8) || armState.faulted)
  const realStateFault = s.real && armState?.state === 'fault'
  // 实机模式展示真实状态；仿真模式保留本地开关（纯前端临时模拟）。
  const enableOn = s.real ? realEnabled : s.enabled
  // 驱动是否带电只看固件 enabled 位，不看状态机 state（issue #231）：daemon 的
  // statemap 把 faulted 排在 enabled 前面，故障但电机仍使能时 state 报 'fault'，
  // realEnabled 为假；此时使能开关必须仍显示「失能」并真发 disable，否则操作员
  // 无法从开关切断力矩。运动门禁仍用 enableOn，故障时照旧禁止运动。
  const driveEnergized = s.real ? connected && armState != null && armState.enabled : s.enabled

  // 断开 / 切仿真 / 失能 / 故障 / 急停时，未落地的目标立即作废：滑条回到广播的
  // 测量值，不把一条已经不可能到达的目标留在界面上。`pendingJoints` 也要在依赖里：
  // 批量模式下 Send 可能在已经失能/故障时仍把目标装进来，那时 `realEnabled` 没有
  // 变化，只靠它是清不掉的。`realJointFault` 覆盖 `faulted` 以及逐轴 errs>=8。
  useEffect(() => {
    if (!realEnabled || realJointFault) {
      setPendingJoints(null)
      // 链路上的目标也一起作废：失能/故障后它不可能再落地，留着会被下一次
      // 单轴拖动当成其余轴的基准（`jointSent`），或被泵在无效状态下发出去。
      clearJointTarget()
    }
  }, [realEnabled, realJointFault, pendingJoints, clearJointTarget])

  /** 停止关节长按点动：清仿真定时器，并通知 daemon 结束实机 follow 流。 */
  const stopJointJog = useCallback(() => {
    if (jointJogTimerRef.current !== null) {
      clearInterval(jointJogTimerRef.current)
      jointJogTimerRef.current = null
    }
    const jog = jointJogRef.current
    jog.seq += 1
    if (!jog.running) return
    jog.running = false
    void Promise.resolve(armClient.jointJogStop()).catch((err) => {
      reportError('solo:ops.jointJog', err, { n: jog.joint + 1 })
    })
  }, [reportError])

  /**
   * 关节长按点动。实机由 daemon 以 100Hz `joint_follow` 推目标并保持跟随；
   * 速度取全局滑条与 10% 的较小值，所以无论滑条拉多高，点动都不会超过额定速度的 10%。
   * 仿真模式只推进前端虚拟姿态，不下发任何指令。
   */
  const startJointJog = useCallback((key: number, sign: 1 | -1) => {
    stopJointJog()
    if (refuseMotionLocked()) return

    if (!s.real) {
      let current = [...jointPct]
      const tick = () => {
        const next = current.map((v, i) =>
          i === key ? Math.min(100, Math.max(0, v + sign * JOINT_JOG_STEP_PCT)) : v,
        )
        if (next[key] === current[key]) {
          stopJointJog()
          return
        }
        current = next
        setS((p) => ({ ...p, jointPct: next }))
      }
      tick()
      jointJogTimerRef.current = setInterval(tick, JOINT_JOG_INTERVAL_MS)
      return
    }

    if (!connected) {
      toast.warning(t('common:errors.notConnected'), { id: 'solo-not-connected' })
      return
    }
    if (!enableOn) {
      toast.warning(t('common:errors.notEnabled'), { id: 'solo-not-enabled' })
      return
    }

    const speed = Math.min(JOINT_JOG_SPEED, s.speed / 100)
    const jog = jointJogRef.current
    const seq = ++jog.seq
    jog.running = true
    jog.joint = key
    void Promise.resolve(armClient.jointJogStart(key, sign, speed))
      .catch((err) => {
        if (jog.seq === seq) reportError('solo:ops.jointJog', err, { n: key + 1 })
      })
      .finally(() => {
        if (jog.seq === seq) jog.running = false
      })
  }, [s.real, s.speed, connected, enableOn, jointPct, reportError, t, stopJointJog, refuseMotionLocked])

  // 失能/断线/故障/录制或回放锁定时不许继续按住；组件卸载也要清掉定时器。
  useEffect(() => {
    if (!enableOn || motionLock !== null) stopJointJog()
  }, [enableOn, motionLock, stopJointJog])
  useEffect(() => () => stopJointJog(), [stopJointJog])

  // 实机模式以广播的真实状态为准（zero_gravity ⇔ 零重力），避免 UI 与实际不符；
  // 切换指令在途时先按意图显示（modeIntent），仿真/未连接时退回本地选择。
  const realMode: ArmMode = s.modeIntent ?? broadcastMode ?? s.mode

  // 笛卡尔运动（点动 / movel）在零重力或故障下会被固件拒绝（零重力下臂还会继续
  // 下垂）；关节运动（就绪姿态 / 回零点）在零重力下同样会被 SDK 拒绝（issue #346）。
  // 零重力门禁把广播与意图都算上：进入时立刻生效，退出时等广播确认真正回到
  // 位置控制才放行。故障门禁包含控制器 fault 与逐轴 errs>=8。
  const cartesianZeroGravityBlocked =
    s.real && (realMode === '零重力' || broadcastMode === '零重力')
  const realFaulted = realJointFault || realStateFault

  // 广播进入零重力时取消在途刷新，即使之后又切回位置模式也不能补发。
  useLayoutEffect(() => {
    if (cartesianZeroGravityBlocked) readyPoseRequestRef.current += 1
  }, [cartesianZeroGravityBlocked])

  /** 笛卡尔运动前的统一门禁：未连接 / 不支持 / 零重力 / 故障 / 未使能都给明确提示。 */
  const ensureCartesianMotionAllowed = useCallback((): boolean => {
    if (!ensureRealConnected()) return false
    if (refuseMotionLocked()) return false
    if (cartHintKey) {
      toast.warning(t(cartHintKey), { id: 'solo-cart-unsupported' })
      return false
    }
    if (cartesianZeroGravityBlocked) {
      toast.warning(t('solo:cartesian.zeroGravityHint'), { id: 'solo-cart-zero-gravity' })
      return false
    }
    if (realFaulted) {
      toast.warning(t('solo:cartesian.faultHint'), { id: 'solo-cart-fault' })
      return false
    }
    if (!enableOn) {
      toast.warning(t('common:errors.notEnabled'), { id: 'solo-not-enabled' })
      return false
    }
    return true
  }, [ensureRealConnected, refuseMotionLocked, cartHintKey, cartesianZeroGravityBlocked, realFaulted, enableOn, t])

  /** 关节运动（就绪姿态 / 回零点）前的统一门禁：零重力下固件会拒绝 `movej_sync`。 */
  const ensureJointMotionAllowed = useCallback((): boolean => {
    if (!ensureRealConnected()) return false
    if (refuseMotionLocked()) return false
    if (cartesianZeroGravityBlocked) {
      toast.warning(t('solo:controlBar.zeroGravityJointHint'), { id: 'solo-joint-zero-gravity' })
      return false
    }
    if (!enableOn) {
      toast.warning(t('common:errors.notEnabled'), { id: 'solo-not-enabled' })
      return false
    }
    return true
  }, [ensureRealConnected, refuseMotionLocked, cartesianZeroGravityBlocked, enableOn, t])

  // 零重力是一颗可反复开关的按钮：按一下进入（固件 zero_g_start），再按一下退出
  // （zero_g_stop，固件没有 hold 指令）。目标模式由**当前显示的模式**取反，
  // 而不是由点击那一刻写死的目标决定 —— 否则连点两下会发出两条同样的命令。
  //
  // `applyZeroGravityMode` 是开关按钮与录制自动进入共用的实现：先乐观显示目标模式
  // （modeIntent），失败时清掉意图、恢复原模式，并经 `reportError` 报出真实错误。
  const applyZeroGravityMode = (target: ArmMode): Promise<boolean> => {
    const previousMode = realMode
    if (!connected || !s.real) {
      update({ mode: target, modeIntent: null })
      return Promise.resolve(true)
    }
    if (target === '零重力') readyPoseRequestRef.current += 1
    update({ mode: target, modeIntent: target })
    const action = target === '零重力' ? armClient.zeroGStart() : armClient.zeroGStop()
    return action.then(
      () => {
        setOpError(null)
        return true
      },
      (err) => {
        reportError(
          target === '零重力' ? 'solo:ops.enterZeroGravity' : 'solo:ops.exitZeroGravity',
          err,
        )
        setS((p) => ({ ...p, mode: previousMode, modeIntent: null }))
        return false
      },
    )
  }

  const toggleZeroGravity = () => {
    const target: ArmMode = realMode === '零重力' ? '位置' : '零重力'
    void applyZeroGravityMode(target)
  }

  /**
   * 进入零重力并等待完成（轨迹录制前调用）。幂等：已经在零重力（广播、本地模式或
   * 在途意图）时立即返回 true；仿真或未连接时不发硬件命令并返回 false。失败时清掉
   * 乐观意图、恢复原模式并经 `reportError` 弹出错误提示，返回 false。
   */
  const enterZeroGravity = (): Promise<boolean> => {
    if (s.real && !connected) return Promise.resolve(false)
    if (realMode === '零重力') return Promise.resolve(true)
    if (!s.real) return Promise.resolve(false)
    if (zeroGEnterInFlightRef.current) return zeroGEnterInFlightRef.current
    const pending = applyZeroGravityMode('零重力')
    let tracked: Promise<boolean>
    tracked = pending.finally(() => {
      if (zeroGEnterInFlightRef.current === tracked) zeroGEnterInFlightRef.current = null
    })
    zeroGEnterInFlightRef.current = tracked
    return tracked
  }

  /**
   * 退出零重力并等待完成（轨迹回放前调用）。幂等：已经在位置模式（广播、本地模式或
   * 在途意图）时立即返回 true；仿真或未连接时不发硬件命令并返回 false。失败时清掉
   * 乐观意图、恢复原模式并经 `reportError` 弹出错误提示，返回 false。
   */
  const exitZeroGravity = (): Promise<boolean> => {
    if (!s.real || !connected) return Promise.resolve(false)
    if (realMode === '位置') return Promise.resolve(true)
    if (zeroGExitInFlightRef.current) return zeroGExitInFlightRef.current
    const pending = applyZeroGravityMode('位置')
    let tracked: Promise<boolean>
    tracked = pending.finally(() => {
      if (zeroGExitInFlightRef.current === tracked) zeroGExitInFlightRef.current = null
    })
    zeroGExitInFlightRef.current = tracked
    return tracked
  }

  // 仿真模式始终展示虚拟姿态；实机模式已连接时展示同步的实际关节角。
  // 实机未连接（或还没收到状态帧）时没有位姿可显示：`jointPct` 里是滑条的上一次
  // 目标值，不是测量值。保留关节与笛卡尔两列的布局，用横杠占位 —— 既不让操作员
  // 在「没有位姿数据」旁边读到像实时的数字，也不改变卡片高度。
  // 位姿卡给到 4 位小数：关节角 0.0001 rad ≈ 0.006°、TCP 0.1 mm，比伺服分辨率细一档，
  // 示教时该看出的差都看得出，又不会让末位一直在抖。
  // ⚠ daemon 的广播收到 6 位（`statemap._r6`），但那是为了 50Hz 帧的可读性与体积，
  // 不是测量精度；照着 6 位显示只会把噪声当成读数。
  const poseAvailable = !s.real || (connected && armState != null)
  const jointVals = jointPct.map((pct, i) => toRad(pct, i).toFixed(4))
  const poseJoint = poseAvailable
    ? jointVals.map((v, i) => ({ k: 'J' + (i + 1), v, u: 'rad' }))
    : jointPct.map((_, i) => ({ k: 'J' + (i + 1), v: '—', u: '' }))

  // 关节与笛卡尔同时展示（不再用页签二选一）。顺序取 daemon `get_tcp` 的原生顺序：
  // 先位置后姿态。两列网格下因此排成 (X,Y) (Z,RX) (RY,RZ) 三行。
  // 没有成功读数时不回退任何本地/初始值：`INITIAL_STATE.cart` 是一串写死的数字，
  // 把它当实时位姿显示会让操作员读到假数。断开/未收到状态时用横杠占住两列；
  // 连接后读不到的情况仍由 `cartPoseHintKey` 说明原因。
  const poseCart = !poseAvailable
    ? ['X', 'Y', 'Z', 'RX', 'RY', 'RZ'].map((k) => ({ k, v: '—', u: '' }))
    : cartUnsupported || !cartPose
      ? null
      : [
          { k: 'X', v: cartPose[0].toFixed(4), u: 'm' },
          { k: 'Y', v: cartPose[1].toFixed(4), u: 'm' },
          { k: 'Z', v: cartPose[2].toFixed(4), u: 'm' },
          { k: 'RX', v: cartPose[3].toFixed(4), u: 'rad' },
          { k: 'RY', v: cartPose[4].toFixed(4), u: 'rad' },
          { k: 'RZ', v: cartPose[5].toFixed(4), u: 'rad' },
        ]

  // 滑条用 `displayPct`（在途目标优先），状态卡 `poseJoint` 仍用 `jointPct`（测量值）。
  const faultReasonByAxis = s.real ? faultReasonByJoint(armState) : new Map<number, FirmwareFaultReason>()
  const latchedAxes = new Set(s.real ? latchedFaultAxes(armState) : [])
  const joints = displayPct.map((pct, i) => {
    // 实机：按驱动状态码逐关节显示（0=未使能、1=正常/运动中、≥8=故障）；
    // 固件锁存的轴（joint_fault 位图 / 0x51 原因）即使 err==0 也必须是故障态。
    // 未拿到广播（未连接）一律视为未使能。仿真纯前端：仅由本地开关控制。
    const reason = faultReasonByAxis.get(i + 1)
    const faulted = latchedAxes.has(i + 1) || (armErrs[i] ?? 0) >= 8
    const st = s.real
      ? !armState
        ? 'off'
        : faulted
          ? 'warn'
          : (armErrs[i] ?? 0) === 1
            ? connected && armState.state === 'moving'
              ? 'move'
              : 'ok'
            : 'off'
      : !s.enabled
        ? 'off'
        : 'ok'
    // 关节名与状态提示都走 i18n —— 这里曾经把 `关节 ${i + 1}` 写死，英文界面下
    // 「关节空间」卡片仍显示中文，而同一张卡上的位姿栏（`solo:pose.jointLabel`）
    // 早已本地化，两边对不上。
    const label = t('solo:pose.jointLabel', { n: i + 1 })
    const warnTitle = reason
      ? `${label} · ${firmwareReasonTitle(reason, t)}`
      : `${label} · ${t('solo:jointSpace.dotFault')}`
    const DOT = {
      ok: { c: 'var(--ok)', t: `${label} · ${t('solo:jointSpace.dotOk')}` },
      move: { c: '#3b82f6', t: `${label} · ${t('solo:jointSpace.dotMoving')}` },
      warn: { c: '#f5a524', t: warnTitle },
      off: { c: 'var(--line-strong)', t: `${label} · ${t('solo:jointSpace.dotOff')}` },
    }[st]
    return {
      key: i,
      name: label,
      val: toRad(pct, i).toFixed(3),
      pct,
      dot: DOT.c,
      dotTitle: DOT.t,
    }
  })

  const frames = ([
    { id: 'base', name: t('solo:cartesian.baseFrame') },
    { id: 'tool', name: t('solo:cartesian.toolFrame') },
  ] as const).map((f) => ({ key: f.id, label: f.name, ...pillProps(s.frame, f.id), onClick: () => update({ frame: f.id }) }))

  // 点动盘的格子顺序 = 盘面位置（十字形，见 `DirectionPad` 的 `PadCell`）：
  // 顶部一对 → 上 → 左/标签/右 → 下。平移盘把 Z 拆成顶部那一对，X 走竖向、
  // Y 走横向；旋转盘同理（RZ 一对、RY 竖向、RX 横向）。
  const transCells: PadCell[] =
    s.frame === 'base'
      ? [
          ['Z+', t('solo:cartesian.pad.up')],
          ['Z−', t('solo:cartesian.pad.down')],
          ['X+', t('solo:cartesian.pad.fwd')],
          ['Y+', t('solo:cartesian.pad.left')],
          [t('solo:cartesian.transTitle'), t('solo:cartesian.transUnit'), true],
          ['Y−', t('solo:cartesian.pad.right')],
          ['X−', t('solo:cartesian.pad.back')],
        ]
      : [
          ['TZ+', t('solo:cartesian.pad.feed')],
          ['TZ−', t('solo:cartesian.pad.retract')],
          ['TX+', t('solo:cartesian.pad.toolFwd')],
          ['TY+', t('solo:cartesian.pad.toolLeft')],
          [t('solo:cartesian.transTitle'), t('solo:cartesian.transUnit'), true],
          ['TY−', t('solo:cartesian.pad.toolRight')],
          ['TX−', t('solo:cartesian.pad.toolBack')],
        ]

  const rotCells: PadCell[] =
    s.frame === 'base'
      ? [
          ['RZ+', t('solo:cartesian.pad.rotBaseZ')],
          ['RZ−', t('solo:cartesian.pad.rotBaseZ')],
          ['RY−', t('solo:cartesian.pad.rotBaseY')],
          ['RX+', t('solo:cartesian.pad.rotBaseX')],
          [t('solo:cartesian.rotTitle'), t('solo:cartesian.rotUnit'), true],
          ['RX−', t('solo:cartesian.pad.rotBaseX')],
          ['RY+', t('solo:cartesian.pad.rotBaseY')],
        ]
      : [
          ['RTZ+', t('solo:cartesian.pad.rotToolZ')],
          ['RTZ−', t('solo:cartesian.pad.rotToolZ')],
          ['RTY−', t('solo:cartesian.pad.rotToolY')],
          ['RTX+', t('solo:cartesian.pad.rotToolX')],
          [t('solo:cartesian.rotTitle'), t('solo:cartesian.rotUnit'), true],
          ['RTX−', t('solo:cartesian.pad.rotToolX')],
          ['RTY+', t('solo:cartesian.pad.rotToolY')],
        ]

  const viewTabs: SegItem[] = [
    { key: 'sim', label: t('common:sim'), active: !s.real, onClick: () => update({ real: false }) },
    { key: 'real', label: t('common:real'), active: s.real, onClick: () => update({ real: true }) },
  ]

  // 3D 预览数据源：实机跟随广播的实际关节角；仿真跟随纯前端虚拟姿态（jointPct），
  // 由 PreviewPanel 在本地做平滑插值动画，未连接时也能预览。
  const preview: PreviewFeed = s.real
    ? { mode: 'real', q: armState?.q ?? null }
    : { mode: 'sim', q: jointPct.map((pct, i) => toRad(pct, i)) }

  // 运动指示的数据源：广播报 moving，或本客户端有运动指令在途。后者覆盖两件事：
  // 指令刚发出、20 Hz 广播还没翻到 moving 的那一下；以及零重力模式下固件可能
  // 仍报 zero_gravity 的一次受控运动。仿真视图也显示 —— 真机确实在动，切到
  // 仿真预览不会让它停下。零重力**手拖**（没有命令在途）仍然不标。
  const moving = connected && (armState?.state === 'moving' || motionBusy)
  // 「有运动在执行」：比 `moving` 多算在途关节目标（`pendingJoints` 在 RPC 返回前就
  // 挂上）与未连接时的 motionBusy。零重力开关与录制入口据此禁用 —— 运动中进入零重力
  // 会丢掉在途关节目标（issue #346）。
  const motionActive = moving || pendingJoints !== null || motionBusy

  const currentModeName = realMode === '位置' ? t('solo:modes.position') : t('solo:modes.drag')

  // 「将当前姿态设为就绪/折叠姿态」的禁用原因：仿真、未连接、故障、未使能、零重力、运动中。
  const readyPoseSaveBlockedReason: ReadyPoseSaveBlockedReason = !s.real
    ? 'sim'
    : !connected
      ? 'notConnected'
      : realFaulted
        ? 'faulted'
        : !enableOn
          ? 'notEnabled'
          : cartesianZeroGravityBlocked
            ? 'zeroGravity'
            : moving
              ? 'moving'
              : null

  /** 把当前实测关节角保存为就绪/折叠姿态（写本地缓存并写穿到 daemon，不发任何运动指令）。
   *  成功返回 null；被拒时返回给操作员看的原因（同时弹 warning）。
   *  `motionLocked` 由调用方传入（示教轨迹回放进行中）：确认框打开期间若回放开始，
   *  hook 自己也要拦住保存，不能只靠按钮置灰。 */
  const saveReadyPose = (motionLocked = false): string | null => {
    let message: string | null = null
    if (motionLocked) {
      message = t('solo:trajectory.motionLocked')
    } else if (readyPoseSaveBlockedReason) {
      switch (readyPoseSaveBlockedReason) {
        case 'sim':
          message = t('solo:controlBar.readyPoseSaveDisabledSim')
          break
        case 'notConnected':
          message = t('solo:controlBar.readyPoseSaveDisabledNotConnected')
          break
        case 'faulted':
          message = t('solo:controlBar.readyPoseSaveDisabledFaulted')
          break
        case 'notEnabled':
          message = t('solo:controlBar.readyPoseSaveDisabledNotEnabled')
          break
        case 'zeroGravity':
          message = t('solo:controlBar.readyPoseSaveDisabledZeroGravity')
          break
        case 'moving':
          message = t('solo:controlBar.readyPoseSaveDisabledMoving')
          break
      }
    } else {
      const measured = armState?.q
      if (!Array.isArray(measured) || measured.length === 0) {
        message = t('solo:controlBar.readyPoseNoPose')
      } else {
        // 校验完整实测数组：不能先 slice(0, jointCount) 把多出来的轴悄悄截掉。
        const checked = validateReadyPose(measured, jointCount, jointLimits)
        if (!checked.ok) {
          message = describeReadyPoseError(t, checked)
        } else {
          const next: StoredReadyPose = { custom: true, joints: checked.joints }
          if (!writeStoredReadyPose(next)) {
            message = t('solo:controlBar.readyPoseStorageFailed')
          } else {
            readyPoseVersionRef.current += 1
            setStoredReadyPose(next)
            persistReadyPoseToDaemon(next)
            toast.success(t('solo:controlBar.readyPoseSaved'), { id: 'solo-ready-pose-saved' })
            return null
          }
        }
      }
    }
    toast.warning(message, { id: 'solo-ready-pose-save-rejected' })
    return message
  }

  /** 恢复出厂就绪姿态（HOME_JOINTS）；写本地缓存并写穿到 daemon，不发送运动指令。
   *  成功返回 null；本地存储写入失败时返回原因（同时弹 warning），不改内存状态。 */
  const restoreDefaultReadyPose = (): string | null => {
    const next: StoredReadyPose = { custom: false, joints: null }
    if (!writeStoredReadyPose(next)) {
      const message = t('solo:controlBar.readyPoseRestoreFailed')
      toast.warning(message, { id: 'solo-ready-pose-restore-failed' })
      return message
    }
    readyPoseVersionRef.current += 1
    setStoredReadyPose(next)
    persistReadyPoseToDaemon(next)
    toast.success(t('solo:controlBar.readyPoseRestored'), { id: 'solo-ready-pose-restored' })
    return null
  }

  return {
    // top-of-card view mode
    viewBadge: `${currentModeName} · ${s.real ? t('common:real') : t('common:sim')}`,
    viewTabs,
    preview,
    /** 实机广播正在运动（状态卡与 3D 角标共用）。 */
    moving,
    /** 机械臂当前活动故障（逐关节驱动码 / 断轴 / 控制器标志）；仿真模式为空。 */
    armFaults: collectArmFaults(s.real ? armState : null, t),
    /** 有任何运动在执行（广播 moving、在途关节目标或 daemon 运动在飞）。 */
    motionActive,

    poseJoint,
    poseCart,
    /** 实机且已连接：笛卡尔面板/按钮是否可操作。 */
    realConnected: connected && s.real,
    /** 笛卡尔不可用（固件确报不支持，或探测没问出来）：面板与笛卡尔读数据此收手。 */
    cartUnsupported,
    /** 探测没问出来（`conn.cartProbeSilent`）—— 与上一条配对，决定说哪一句话。 */
    cartProbeSilent,
    /** 零重力模式（含在途意图/广播确认）下笛卡尔面板与运动须禁用。 */
    cartesianZeroGravityBlocked,
    /** 笛卡尔不可用时该显示的文案键；可用时为 `null`。 */
    cartHintKey,
    /** 没有位姿读数时 PosePanel 该显示的那一句（读取中/失败/未连接/仿真/不支持）。 */
    cartPoseHintKey,
    /** 有旧读数但已过期时的提示键；否则 `null`。 */
    cartPoseNotice,

    ...metricsState,

    speed: s.speed,
    setSpeed: (v: number) => {
      // 倍率变了，在途的就绪姿态限位刷新不能按旧倍率下发。
      if (v !== s.speed) readyPoseRequestRef.current += 1
      update({ speed: v })
    },
    /** 运动门禁用的「已使能」：实机要求状态机处于可运行态，故障时仍为假。 */
    enabled: enableOn,
    /** 使能开关用的「驱动带电」：实机只看固件 enabled 位，故障但带电时仍为真。 */
    driveEnergized,
    toggleEnable: () => {
      // 仿真模式：纯前端开关，只影响虚拟姿态面板。
      if (!s.real) {
        update({ enabled: !s.enabled })
        return
      }
      // 实机模式：驱动带电 → 失能（含故障但电机仍使能的情况，issue #231）；
      // 未带电 → 清锁存故障并重新使能驱动。
      if (driveEnergized) {
        update({ fault: false })
        // 失能后手臂会掉下来，滑条上那条目标已经不可能到达；立即撤掉，不等广播。
        clearJointTarget()
        if (!connected) return
        armClient
          .disable()
          .then(() => setOpError(null))
          .catch((err) => reportError('solo:controlBar.disable', err))
        return
      }
      update({ fault: false })
      if (!connected) return
      armClient
        .clearFaults()
        .then(() => armClient.enable())
        .then(() => setOpError(null))
        .catch((err) => reportError('solo:controlBar.enable', err))
    },
    fault: s.real ? realJointFault || realStateFault : s.fault,
    // 故障灯旁边说人话。广播里的线索和最近一条指令的报错都要给——前者说“现在是什么
    // 状态”，后者往往才是真正的原因。
    faultReason: s.real
      ? [
          describeArmFault(armState, t),
          lastError &&
            t('common:errors.opFailed', {
              op: t(lastError.opKey, lastError.opVars),
              message: lastError.msg,
            }),
          armState?.state === 'fault' ? t('solo:fault.stateHint') : null,
        ]
          .filter(Boolean)
          .join(t('solo:fault.listSeparator')) || null
      : null,
    /** 清除故障：只清驱动器 RAM 里的锁存故障位（`clear_faults` 0x13）。
     *  过流、过温这类轴级报警恢复后用它点亮不起来的报警灯；它**不保证**放行系统级
     *  的 fault 状态机（见 `solo:fault.stateHint`）。 */
    clearFault: () => {
      if (!ensureRealConnected()) return
      update({ fault: false })
      setOpError(null)
      armClient.clearFaults().catch((err) => reportError('solo:controlBar.clearFault', err))
    },
    /** 复位：复位控制器（`reset` 0x14）。SDK 的措辞是 "clear faults + re-anchor"
     *  ——比 `clear_faults` 多一步把规划器重新锚定到当前位姿，且**不是**整机重启。 */
    resetArm: () => {
      if (!ensureRealConnected()) return
      update({ fault: false })
      setOpError(null)
      // reset 会把轨迹参考重新锚定到当前位姿；在途的滑条目标已经失效，不能留到
      // 下一次拖动时再被当成其余轴的基准（那会把整条臂带回重置前的目标）。
      clearJointTarget()
      armClient.reset().catch((err) => reportError('solo:controlBar.reset', err))
    },
    /** 当前就绪/折叠姿态是否为操作员自定义（否则为出厂默认）。 */
    readyPoseCustom: readyPose.custom,
    /** 本地是否存着一条自定义记录（即使它与当前臂的轴数/限位不匹配而被忽略）。 */
    readyPoseStoredCustom: storedReadyPose.custom,
    readyPoseDefaultError,
    /** 「保存当前姿态」被禁用的原因；null 表示可以保存。 */
    readyPoseSaveBlockedReason,
    saveReadyPose,
    restoreDefaultReadyPose,
    homeJoints: async () => {
      // 未连接 / 仿真 / 零重力 / 未使能时不要把滑条先拨到目标再静默不动 —— 那会让
      // 操作员以为姿态已经变了。先给提示，再决定要不要下发。
      if (!ensureJointMotionAllowed()) return
      // 别的客户端可能改过软限位，挂载时读回的那份已经过期（issue #363）：下发前
      // 重新读回当前软限位，再用新限位重新解析/校验就绪姿态。读不到或期间连接/
      // 轴数/实机模式、姿态、倍率、零重力/使能/故障状态变了就拦下这次下发。
      const request = ++readyPoseRequestRef.current
      const context = armContextRef.current
      const poseVersion = readyPoseVersionRef.current
      const seqAtCall = jointDispatchSeq.current
      // 立即撤销旧排队项，保留在途目标，刷新期间的新拖动仍由原泵处理。
      if (jointQueued.current) {
        jointQueued.current = null
        setPendingJoints(jointSent.current)
      }
      const isStale = () => {
        const latest = armContextRef.current
        return (
          !readyPoseMountedRef.current ||
          request !== readyPoseRequestRef.current ||
          readyPoseVersionRef.current !== poseVersion ||
          jointDispatchSeq.current !== seqAtCall ||
          latest.connected !== context.connected ||
          latest.conn !== context.conn ||
          latest.jointCount !== context.jointCount ||
          latest.real !== context.real
        )
      }
      let raw: unknown
      try {
        raw = await armClient.getJointParams()
      } catch (err) {
        if (isStale()) return
        console.warn('get_joint_params failed; blocking ready-pose move', err)
        toast.warning(t('solo:controlBar.readyPoseLimitRefreshFailed'), {
          id: 'solo-ready-pose-limits-refresh-failed',
        })
        return
      }
      if (isStale()) return
      const fresh = normalizeLimits(raw)
      if (!fresh || fresh.length < context.jointCount) {
        toast.warning(t('solo:controlBar.readyPoseLimitRefreshFailed'), {
          id: 'solo-ready-pose-limits-refresh-failed',
        })
        return
      }
      setJointLimits(fresh)
      // 就绪/折叠姿态：按最新软限位重新解析（自定义越限时回退出厂默认）。
      // 连出厂默认都越出当前软限位时没有可执行目标：拦下下发并把越限轴与范围
      // 告诉操作员，不能悄悄裁剪成另一个姿态（issue #362）。
      const resolved = resolveReadyPose(storedReadyPose, context.jointCount, fresh)
      if (resolved.joints === null) {
        toast.warning(describeReadyPoseTargetError(t, resolved.failure), {
          id: 'solo-ready-pose-target-invalid',
        })
        return
      }
      const checked = validateReadyPose(resolved.joints, context.jointCount, fresh)
      if (!checked.ok) {
        toast.warning(describeReadyPoseTargetError(t, checked), {
          id: 'solo-ready-pose-target-invalid',
        })
        return
      }
      const target = checked.joints
      // 就绪姿态本身也要在滑条上保持到落地：它和滑条松手一样是 supersede 接管，
      // 不能只写一下 jointPct 就被下一帧广播盖回实测（review finding）。
      // ⚠ 这里**只**发这条运动的倍率，不写固件调速器：后者是全局且持续的上限，
      // 回零/就绪姿态顺手写它会让之后的滑条被一个看不见的上限夹住（issue #236）。
      dispatchJointTarget(
        target.map((rad, i) => {
          const lim = fresh[i] ?? fallbackJointLimit()
          return Math.min(100, Math.max(0, ((rad - lim.min) / (lim.max - lim.min)) * 100))
        }),
        () => armClient.movejSync(target, s.speed / 100, { supersede: true }),
        'solo:controlBar.readyPose',
      )
    },
    zeroJoints: () => {
      if (!ensureJointMotionAllowed()) return
      // 直立零位 Zero [0, 0, 0, 0, 0, 0, 0]。用同步 PTP 保证全关节同一拍到达；
      // 速度写死 10%，不跟全局滑条走（回零是低速安全动作，issue #236 的调速器另算）。
      const target = fitJoints(ZERO_JOINTS, jointCount)
      // 回零**不带** supersede：运动在途时必须被拒。此时不能先把滑条目标清掉 ——
      // 那会把操作员刚拖的目标从界面上抹掉，而手臂还在往那走。
      if (pendingJoints || motionBusy) {
        const seqAtCall = jointDispatchSeq.current
        armClient
          .movejSync(target, HOME_SYNC_SPEED)
          .then(() => {
            setOpError(null)
            // 界面以为还在途，但这条 `movej_sync` 恰好被接受了：臂已经回零，
            // 排队中的滑条目标和在途目标都已失效，不能等它们回来再覆盖回零。
            // 被拒（绝大多数情况）时上面那个目标保留不动。
            // 但若 home 在途期间操作员又拖了滑条（supersede movej 可绕过运动
            // 互斥并被接受），那条更新的目标是当前最新意图，不能一并清掉
            // （PR #283 review）。
            if (jointDispatchSeq.current === seqAtCall) clearJointTarget()
          })
          .catch((err) => reportError('solo:controlBar.home', err))
        return
      }
      // `movej_sync` 从越软限/贴端姿态起步时可能被固件拒；`home` 明确允许这种起点。
      // 先判实测角，越限就退回固件的低速回零（非同步），并在界面上说明原因 ——
      // 不能让操作员在“异常越界脱困”这条路上只看到一条拒绝。
      const measured = armState?.q?.slice(0, jointCount) ?? []
      if (measured.length > 0 && isOutsideJointLimits(measured, jointLimits)) {
        toast.info(t('solo:controlBar.homeOutOfLimits'), { id: 'solo-home-out-of-limits' })
        dispatchJointTarget(
          target.map((rad, i) => toPct(rad, i)),
          () => armClient.home(),
          'solo:controlBar.home',
        )
        return
      }
      dispatchJointTarget(
        target.map((rad, i) => toPct(rad, i)),
        () => armClient.movejSync(target, HOME_SYNC_SPEED),
        'solo:controlBar.home',
      )
    },
    // 使能按钮不再单独染色：六颗按钮的图标一律继承按钮文字色，由 ControlBar 统一画。
    // 当前状态由按钮的绿底与文字（使能/失能）表示。
    /** 零重力开关是否处于激活：实机跟随广播，指令在途时先跟随意图。 */
    zeroGravity: realMode === '零重力',
    toggleZeroGravity,
    enterZeroGravity,
    exitZeroGravity,

    joints,
    /** daemon `get_joint_params` 读回的实际软限位；未连接/读取失败时为 null（面板回退内置表）。 */
    jointLimits,
    releaseOnly: s.releaseOnly,
    toggleReleaseOnly: () => update({ releaseOnly: !s.releaseOnly }),
    startJointJog,
    stopJointJog,
    radOfPct: (pct: number, i: number) => toRad(pct, i).toFixed(3),
    dispatchJoint: (key: number, pct: number) => {
      if (refuseMotionLocked()) return
      const clamped = Math.min(100, Math.max(0, pct))
      // 只认界面当前这根滑条：目标长度 = 这台臂的轴数，不再多发内置 7 轴的残余。
      // 其余轴取实测还是取在途目标由 `jointTargetFrom` 决定：已经到位的不把旧目标
      // 带进新命令，还在动的继续朝它在途目标走（issue #281）。
      const next = jointTargetFrom(jointPct, jointSent.current?.pct ?? null, key, clamped)
      if (connected && s.real) {
        dispatchJointTarget(
          next,
          // 目标在真正发送时才定稿（见 `runJointDispatch`）：这里只负责把
          // 百分比换成弧度，不能提前把 `next` 冻进闭包。
          (targetPct) => armClient.movej(
            targetPct.map((v, i) => toRad(v, i)), s.speed / 100, { supersede: true }),
          // 运动成功即清掉旧错误：被"正在运动"拦下后，下一次成功运动要让提示消失。
          'solo:ops.jointMotion',
          { n: key + 1 },
          // 连续松手只保留最新目标；没发出去的中间目标没有执行价值。
          true,
          // 排队期间实测可能已经变了（上一条超时/停下）：发送前用最新的
          // 实测与在途目标重建其余轴，别把上一条没走到的目标带进来。
          () => jointTargetFrom(jointMeasured.current, jointSent.current?.pct ?? null, key, clamped),
        )
      } else {
        // 仿真/未连接：只更新虚拟姿态（纯前端），不向真机下发任何指令。
        setS((p) => ({ ...p, jointPct: next }))
      }
    },

    // 一次下发完整关节姿态（合成单个 movej），用于“发送”暂存改动。
    dispatchJoints: (targetPct: number[]) => {
      if (refuseMotionLocked()) return
      const clamped = fitJoints(
        targetPct.map((v) => Math.min(100, Math.max(0, Number(v) || 0))),
        jointCount,
      )
      if (connected && s.real) {
        const target = clamped.map((v, i) => toRad(v, i))
        dispatchJointTarget(
          clamped,
          () => armClient.movej(target, s.speed / 100, { supersede: true }),
          'solo:ops.jointMotionAll',
        )
      } else {
        setS((p) => ({ ...p, jointPct: clamped }))
      }
    },

    movelTarget: async (targetPos: [number, number, number], targetRpy: [number, number, number]) => {
      // 笛卡尔不可用 / 零重力 / 故障 / 未使能都在这里给出明确提示，不静默也不让固件刷报错。
      if (!ensureCartesianMotionAllowed()) return
      const target = [...targetPos, ...targetRpy]
      if (target.length !== 6 || target.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        toast.warning(t('solo:cartesian.waypoints.invalidPose'), { id: 'solo-movel-invalid-pose' })
        return
      }
      try {
        await armClient.movel(target as Pose6, s.speed / 100)
        setOpError(null)
      } catch (err) {
        reportError('solo:ops.cartesianMovel', err)
      }
    },
    movePath: async (poses: Pose6[]): Promise<{ ok: boolean; settled: boolean } | null> => {
      if (!ensureRealConnected()) return null
      if (refuseMotionLocked()) return null
      if (cartHintKey) {
        toast.warning(t(cartHintKey), { id: 'solo-cart-unsupported' })
        return null
      }
      if (!enableOn) {
        toast.warning(t('common:errors.notEnabled'), { id: 'solo-not-enabled' })
        return null
      }
      // 零重力模式下固件的笛卡尔门禁会拒绝整条路径；先说清下一步（先退出零重力）。
      if (realMode === '零重力') {
        toast.warning(t('solo:cartesian.waypoints.needExitZeroGravity'), { id: 'solo-path-zero-g' })
        return null
      }
      if (poses.length === 0) {
        toast.warning(t('solo:cartesian.waypoints.emptyWarning'), { id: 'solo-path-empty' })
        return null
      }
      if (poses.length > 32) {
        toast.warning(t('solo:cartesian.waypoints.limitWarning'), { id: 'solo-path-limit' })
        return null
      }
      const validPoses = poses.every(
        (pose) =>
          Array.isArray(pose) &&
          pose.length === 6 &&
          pose.every((v) => typeof v === 'number' && Number.isFinite(v)),
      )
      if (!validPoses) {
        toast.warning(t('solo:cartesian.waypoints.invalidPose'), { id: 'solo-path-invalid-pose' })
        return null
      }
      try {
        const plan = await armClient.movePath(poses, s.speed / 100)
        const unsettled =
          plan != null &&
          typeof plan === 'object' &&
          (plan as { settled?: unknown }).settled === false
        if (unsettled) {
          const msg = t('solo:cartesian.waypoints.notSettled')
          toast.warning(msg, { id: 'solo-path-not-settled' })
          setOpError({ opKey: 'solo:ops.cartesianPath', msg })
          return { ok: true, settled: false }
        }
        setOpError(null)
        return { ok: true, settled: true }
      } catch (err) {
        reportError('solo:ops.cartesianPath', err)
        return null
      }
    },
    syncCurrentTcpPose: async () => {
      if (!ensureRealConnected()) return null
      if (cartHintKey) {
        toast.warning(t(cartHintKey), { id: 'solo-cart-unsupported' })
        return null
      }
      try {
        const pose = await armClient.getTcpPose()
        // daemon 在读不到时会回 `null`（短帧）—— 那不是 (0,0,0)，按失败处理。
        if (!Array.isArray(pose) || pose.length < 6 || pose.some((v) => !Number.isFinite(v))) {
          throw new Error('empty tcp pose')
        }
        // 手动同步也是一次成功读数：顺手把轮询缓存刷新，避免两处显示不一致。
        setCartPose(pose)
        setCartPoseError(null)
        setCartPoseAt(Date.now())
        // 同步也把当前点动的固定目标重新锚定到实测位姿：下一段从实测继续（issue #299）。
        jogTargetRef.current = [
          [pose[0], pose[1], pose[2]],
          rpyToMat3(pose[3], pose[4], pose[5]),
        ]
        // 同一类错误的成功必须把它清掉：否则「读取位姿失败」会一直挂在故障灯旁边，
        // 哪怕紧接着这次读取已经成功。只清这条读操作自己的错误 —— 读通了不代表运动
        // 链路恢复，一次成功的读取不能抹掉「运动失败」那个更重的结论。
        setOpError((prev) => (prev?.opKey === 'solo:ops.readTcpPose' ? null : prev))
        return {
          pos: [pose[0], pose[1], pose[2]] as [number, number, number],
          rpy: [pose[3], pose[4], pose[5]] as [number, number, number],
        }
      } catch (err) {
        reportError('solo:ops.readTcpPose', err)
        return null
      }
    },

    frames,
    transCells,
    rotCells,
    transSteps: TRANS_STEPS,
    rotSteps: ROT_STEPS,
    transStep: s.transStep,
    rotStep: s.rotStep,
    setTransStep: (v: string) => update({ transStep: v }),
    setRotStep: (v: string) => update({ rotStep: v }),
    onJogPress: (label: string) => {
      // 仿真模式纯前端：笛卡尔点动需要 IK/位姿 RPC，不与真机交互；未连接同理。
      // 面板通常已置灰，这里兜住其它调用方并给出提示，而不是静默。
      // 未使能 / 零重力 / 故障 / 固件无笛卡尔规划同样在门禁里给出明确提示。
      if (!ensureCartesianMotionAllowed()) return
      const jog = parseJog(label)
      if (!jog) return
      const isRot = jog.axis === 'RX' || jog.axis === 'RY' || jog.axis === 'RZ'
      const stepNum = parseFloat((isRot ? s.rotStep : s.transStep).split(' ')[0])
      const step = jog.sign * (isRot ? (stepNum * Math.PI) / 180 : stepNum / 1000)
      const baseAxis = jog.axis.startsWith('R') ? (jog.axis.slice(1) as 'X' | 'Y' | 'Z') : (jog.axis as 'X' | 'Y' | 'Z')
      const gen = ++jogGenRef.current
      jogHoldingRef.current = true
      jogContinuousRef.current = false
      // 新一次按下必须从实测 TCP 重新锚定固定目标，不能沿用上一次按住的基准。
      jogTargetRef.current = null
      void runJog(gen, baseAxis, isRot, step, s.frame, s.speed)
    },
    onJogRelease: () => {
      // 松手：作废续段链路，不再拉下一段。只按一下（首段 1 个步长）本来就让它走完。
      // ⚠ `stop_jog` 暂时关闭（见 `STOP_JOG_ON_RELEASE`）：在途续段会走完，但它已按
      // 50mm/20° 封顶（`nextSegmentPoints`），这是为了避免固件在 movej 接管时锁故障掉臂。
      jogHoldingRef.current = false
      // 松手后下一次按下要重新从实测 TCP 锚定（issue #299）。
      jogTargetRef.current = null
      if (jogContinuousRef.current) {
        jogGenRef.current++ // 作废在途连续链路
        jogContinuousRef.current = false
        if (STOP_JOG_ON_RELEASE && connected && s.real) {
          // `stop_jog` 走 daemon 的受控接管通道，不排队等这条 movel 结束；
          // 固件收到新的 movej 会作废在途笛卡尔规划，从当前状态收口。
          void armClient
            .stopJog(s.speed / 100)
            .catch((err) => reportError('solo:ops.stopJog', err))
        }
      }
    },
  }
}
