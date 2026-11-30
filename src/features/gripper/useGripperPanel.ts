import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useGripperAlerts, useGripperCalibration, useGripperConnection, useGripperState } from '@/lib/arm/useGripper'
import { gripperClient } from '@/lib/arm/gripperClient'
import type { GripperState } from '@/lib/arm/gripperClient'
import { formatArmError } from '@/lib/arm/errors'

/** 速度/夹持力滑条的量程与默认值 —— 与 daemon 的 `gripper/constants.py` 一一对应
 *  (`SPEED_MIN_MM_S` / `SPEED_MAX_MM_S` / `SPEED_DEFAULT_MM_S` / `FORCE_MAX_N` /
 *  `FORCE_DEFAULT_N`)。差一个数就是"同一个动作在 UI 与其它客户端上力度不同"(issue #132)。 */
export const SPEED_MIN_MM_S = 5
export const SPEED_MAX_MM_S = 150
export const SPEED_DEFAULT_MM_S = 50
/** ⚠ 40 N 是机械上限，但推荐工作力是 20 N（§6.4）。 */
export const FORCE_MAX_N = 40
export const FORCE_DEFAULT_N = 20

/** daemon 会报的闸门取值 (`gripper/core/worker.py` 的 `GateState`) —— 每一个都有
 *  `gripper:gate.<值>` 与 `gripper:gate.<值>_why` 两条文案。用它判断有没有**翻译过的**
 *  解释可用（见 `disabledReason`）。 */
const GATE_VALUES: readonly string[] = ['READY', 'TEMPLATE', 'FACTORY', 'BLOCKED']

const SPEED_STORAGE_KEY = 'litearm.gripper.speedMmS'
const FORCE_STORAGE_KEY = 'litearm.gripper.forceN'

/**
 * 读回上次用的速度/夹持力。
 *
 * ⚠ **`localStorage` 的访问必须包在 try 里。** 存储不可用时浏览器**会抛**
 * （Safari 的隐私模式、策略禁用了存储、源不合法、以及 WebKit 在临时上下文里的某些
 * 版本），而这个函数是经 `useState(() => readStored(...))` 调的 —— 惰性初始化里抛出的
 * 异常会冒到错误边界，**整页控制台一起没了**。仓库里其它几处存储读取
 * (`lib/theme.ts`、`lib/arm/metricSelection.ts`、`telemetry/retentionSettings.ts`、
 * `solo/soloUtils.ts`) 都做了防护，这里当初漏了。
 */
function readStored(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw == null || raw === '' ? NaN : Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, parsed))
  } catch {
    return fallback
  }
}

/** 存一个偏好。存不下就不存 —— 见 {@link readStored} 上面那段说明。 */
function storeStored(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value))
  } catch {
    // 存储不可用时 `setItem` 会抛, 而这两次调用在 `useEffect` 里 —— effect 的异常
    // 一样会冒到错误边界。一个存不下的偏好不值得赔上整个控制台。
  }
}

export type GripperPanelVm = ReturnType<typeof useGripperPanel>

/**
 * 控制页夹爪组件的视图模型：一处决定"什么可以按、为什么不可以按"，组件只负责画。
 *
 * 读回纪律（§6.3）：写下去之后显示的是**设备报告的**值 —— 速度/夹持力用
 * `set_motion` 的答复（daemon 已经算过钳幅），位置用状态帧，滑条在拖动期间不回灌。
 *
 * 配置（通道/ID/装配方向/标定文件/行程）不在这里，在 `useGripperSettings`。
 */
export function useGripperPanel() {
  const { t } = useTranslation(['common', 'gripper'])
  const { conn, status, present, available, busy, connect, disconnect } = useGripperConnection()
  const state = useGripperState()
  const calib = useGripperCalibration()
  useGripperAlerts()

  const [speedMmS, setSpeedMmS] = useState(() =>
    readStored(SPEED_STORAGE_KEY, SPEED_DEFAULT_MM_S, SPEED_MIN_MM_S, SPEED_MAX_MM_S),
  )
  const [forceN, setForceN] = useState(() =>
    readStored(FORCE_STORAGE_KEY, FORCE_DEFAULT_N, 0, FORCE_MAX_N),
  )
  const [aperture, setAperture] = useState(0)
  // 拖动是**指针**状态，不是值状态：Radix 在键盘步进时先发 onValueCommit 再发
  // onValueChange，从值变化去推断拖动会把它永远打开，滑块从此不再跟设备对表。
  const [dragging, setDragging] = useState(false)

  const connected = status === 'connected'
  const enabled = state?.enabled === true
  const estopped = state?.state === 'stopped'
  /** 零重力（零力矩、仍使能、可反驱）。daemon 把 `RELEASE` 与 `ZERO_G` 都报成
   * `state:"released"` —— 两者物理相同，都是 `gripper.set_zero_gravity` 的两端。 */
  const released = state?.state === 'released'
  const gate = state?.gate ?? conn?.gate ?? null
  const travelMm = conn?.travelMm && conn.travelMm > 0 ? conn.travelMm : 85
  const mountMismatch =
    conn?.declaredMount != null && conn.mount != null && conn.declaredMount !== conn.mount

  // ── 拖动期间不回声：手指还在滑条上时，设备的位置不该把滑块拽回去（§6.3）。
  //
  // `dragging` 必须在依赖里：只在 `positionMm` **变化**时回灌会漏掉松手那一刻 ——
  // 操作员拖到 42、设备一直报 41.2，松手后 positionMm 没变，effect 不重跑，滑块就停在
  // 42，而设备根本还没走到那儿。带上 dragging，松手会再对一次表，下一帧到达时也一样。
  useEffect(() => {
    if (dragging) return
    if (state?.positionMm == null) return
    setAperture(Math.min(Math.max(state.positionMm, 0), travelMm))
  }, [state?.positionMm, travelMm, dragging])

  useEffect(() => {
    storeStored(SPEED_STORAGE_KEY, speedMmS)
  }, [speedMmS])
  useEffect(() => {
    storeStored(FORCE_STORAGE_KEY, forceN)
  }, [forceN])

  // 零重力是**一个开关**：`gripper.set_zero_gravity` 的 `on` 进入（零力矩、仍使能、
  // 可反驱），`off` 退出并保持当前姿态；而**任何一次运动**（张开/闭合/夹取/移动到）
  // 也会把它带回位置控制。所以每次跨越这条边界都用一条提示说清楚 —— 按下按钮必须
  // 立刻看见反应，而不是盯着一个什么都没变的读数。
  //
  // 断开时 `state` 变 `null`（`released` 跟着变 false），但那不是「退出零重力」，
  // 所以只在仍连着的时候报退出。提示共用一条 id，连续几条不会把屏幕刷满。
  const hadReleased = useRef(false)
  useEffect(() => {
    if (released === hadReleased.current) return
    const wasReleased = hadReleased.current
    hadReleased.current = released
    if (!connected) return
    if (released) {
      toast.success(t('gripper:zeroGravity.entered'), { id: 'gripper-zero-gravity' })
    } else if (wasReleased) {
      toast.info(t('gripper:zeroGravity.exited'), { id: 'gripper-zero-gravity' })
    }
  }, [released, connected, t])

  const fail = useCallback(
    (op: string) => (err: unknown) => {
      const message = formatArmError(err) || String(err)
      toast.error(t('gripper:page.opFailed', { op, message }), { id: 'gripper-action-error' })
    },
    [t],
  )

  /** 闸门是否允许某一类命令；模板只放行方向类动作（§5.3）。 */
  const gateAllows = useCallback(
    (geometry: boolean) => gate === 'READY' || (gate === 'TEMPLATE' && !geometry),
    [gate],
  )

  const canControl = connected && enabled && !estopped && gateAllows(true)
  const canDirection = connected && enabled && !estopped && gateAllows(false)

  /** 为什么按钮是灰的 —— 组件必须**说出原因**，而不是只灰掉（§6.3）。
   *
   * 没有夹爪会话时，daemon 的 `hello.gripper` 是唯一的判据：这个构建（Windows）
   * 或这个进程（`--no-gripper`）根本没有夹爪。这**不是**连接故障，所以要说清
   * "仅 Linux 版提供"，不能像以前那样只留一个"离线"徽标 —— 操作员会把版本限制
   * 当成接线问题（控制页右列那个误解）。
   */
  const disabledReason = useMemo(() => {
    if (available === false) return t('gripper:connection.unsupportedShort')
    if (!present) return ''
    if (!connected) return t('common:disconnected')
    if (estopped) return t('common:errors.gripperEstopped')
    // 夹爪有自己的使能位，与被控制的 `notEnabled`（机械臂）不是一回事：一个连上
    // 但没使能的夹爪是正常的静止状态，把这个面板的按钮灰掉的原因说成"机械臂未使能"
    // 会把操作员支到错误的控件上。
    if (!enabled) return t('common:errors.gripperNotEnabled')
    if (gate && gate !== 'READY') {
      // 模板也要说：它只挡毫米目标，但操作员必须知道为什么「夹取」是灰的（§6.3）。
      //
      // ⚠ 解释用**翻译过的** `_why`，不用 daemon 的 `gateReason`：那串字是 daemon 用中文
      //   写死的，英文界面下会夹在英文里混排（issue #128）。认不出的 gate 值才退回原文，
      //   免得把一句解释丢成空白。
      const why = GATE_VALUES.includes(gate)
        ? t(`gripper:gate.${gate}_why`)
        : (state?.gateReason || conn?.gateReason || '')
      return why ? `${t(`gripper:gate.${gate}`)}：${why}` : t(`gripper:gate.${gate}`)
    }
    return ''
  }, [available, present, connected, estopped, enabled, gate, state?.gateReason, conn?.gateReason, t])

  const run = useCallback(
    (op: string, fn: () => Promise<unknown>) => {
      void fn()
        .then(() => toast.dismiss('gripper-action-error'))
        .catch(fail(op))
    },
    [fail],
  )

  // ── 写下去（读回由 daemon 推的状态帧负责） ──
  const open = useCallback(() => run(t('gripper:actions.open'), () => gripperClient.open()), [run, t])
  const close = useCallback(() => run(t('gripper:actions.close'), () => gripperClient.close()), [run, t])
  const grasp = useCallback(
    () => run(t('gripper:actions.grasp'), () => gripperClient.grasp({ forceN })),
    [run, t, forceN],
  )
  const setZeroGravity = useCallback(
    (next: boolean) => run(t('gripper:actions.release'), () => gripperClient.setZeroGravity(next)),
    [run, t],
  )
  const stop = useCallback(() => run(t('gripper:actions.stop'), () => gripperClient.stop()), [run, t])
  const resetStop = useCallback(
    () => run(t('gripper:actions.resetStop'), () => gripperClient.resetStop()),
    [run, t],
  )
  const clearFault = useCallback(
    () => run(t('gripper:actions.clearFault'), () => gripperClient.clearFault()),
    [run, t],
  )

  const commitAperture = useCallback(
    (targetMm: number) => {
      if (!canControl) return
      run(t('gripper:aperture.title'), () => gripperClient.moveTo(targetMm, speedMmS))
    },
    [canControl, run, t, speedMmS],
  )

  const commitSpeed = useCallback(
    (value: number) => {
      setSpeedMmS(value)
      if (!connected) return
      void gripperClient
        .setMotion({ speedMmS: value })
        .then((effective) => {
          // 读回：设备真正生效的是它回的这两个数，不是我们发出去的那个。
          setSpeedMmS(effective.speedMmS)
        })
        .catch(fail(t('gripper:params.moveSpeed')))
    },
    [connected, fail, t],
  )

  const commitForce = useCallback(
    (value: number) => {
      setForceN(value)
      if (!connected) return
      void gripperClient
        .setMotion({ forceN: value })
        .then((effective) => setForceN(effective.forceN))
        .catch(fail(t('gripper:params.targetForce')))
    },
    [connected, fail, t],
  )

  const enable = useCallback(
    () => run(t('gripper:actions.enable'), () => gripperClient.enable()),
    [run, t],
  )
  const disable = useCallback(
    () => run(t('gripper:actions.disable'), () => gripperClient.disable()),
    [run, t],
  )

  const stateLabel = useMemo(() => {
    const key = state?.state
    if (!key) return t('gripper:readout.unknown')
    const known = ['ready', 'moving', 'grasping', 'holding', 'released', 'fault', 'disabled', 'stopped']
    return known.includes(key) ? t(`gripper:state.${key}`) : key
  }, [state?.state, t])

  return {
    // 连接
    present,
    available,
    status,
    connected,
    conn,
    busy,
    connect,
    disconnect,
    // 状态
    state: state as GripperState | null,
    stateLabel,
    gate,
    gateAllows,
    canControl,
    canDirection,
    disabledReason,
    enabled,
    estopped,
    released,
    travelMm,
    mountMismatch,
    calib,
    // 参数
    speedMmS,
    forceN,
    setSpeedMmS,
    setForceN,
    commitSpeed,
    commitForce,
    aperture,
    setAperture,
    commitAperture,
    setDragging,
    // 动作
    open,
    close,
    grasp,
    setZeroGravity,
    stop,
    resetStop,
    clearFault,
    enable,
    disable,
    fail,
  }
}
