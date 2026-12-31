import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { SegmentedControl, type SegItem } from '../../components/SegmentedControl'
import { DirectionPad, type PadCell } from '../../components/DirectionPad'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  ArrowDown,
  ArrowUp,
  Compass,
  ListOrdered,
  MoveRight,
  Play,
  Plus,
  RefreshCw,
  Replace,
  Trash2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Pose6 } from '@/lib/arm'
import type { MotionLockKind } from '@/lib/arm/consoleStatus'
import { cartUnsupportedHintKey } from './soloUtils'
import {
  isFinitePose,
  loadWaypoints,
  loadWaypointsFromDaemon,
  MAX_WAYPOINTS,
  saveWaypoints,
  saveWaypointsToDaemon,
} from './waypoints'

/** Result of `onMovePath`: null means blocked/failed (the hook already reported it). */
export type MovePathResult = { ok: boolean; settled: boolean }

type NoticeTone = 'warn' | 'danger' | 'ok'

/** One stable toast id for this panel: newer notices replace older ones instead of stacking. */
const WAYPOINT_NOTICE_ID = 'solo-waypoint-notice'

function notifyWaypoint(tone: NoticeTone, text: string) {
  if (tone === 'ok') toast.success(text, { id: WAYPOINT_NOTICE_ID })
  else if (tone === 'warn') toast.warning(text, { id: WAYPOINT_NOTICE_ID })
  else toast.error(text, { id: WAYPOINT_NOTICE_ID })
}

const round4 = (v: number) => Number(v.toFixed(4))

/** 步长选择器：标题行右侧的「平移: 10 mm / 旋转: 5 °」。 */
function StepPicker({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string
  value: string
  options: readonly string[]
  onChange: (v: string) => void
  disabled?: boolean
}) {
  return (
    <div className="flex items-center gap-1">
      <span className="text-[0.8125rem] text-muted-foreground">{label}:</span>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger size="sm" className="h-7 font-mono text-[0.875rem] font-semibold">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((s) => (
            <SelectItem key={s} value={s}>
              {s}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

/** 只接受普通十进制（含科学计数法）；`-`、空串、`-0.` 之类输入到一半的草稿不算数字。 */
const POSE_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** 解析输入框草稿：合法时返回数值，中间态/非法输入返回 null（保留上一个有效值）。 */
function parsePoseDraft(raw: string): number | null {
  const trimmed = raw.trim()
  if (!POSE_NUMBER_RE.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

/**
 * 目标位姿的一个数字输入：标签在上，下面是 − / + 步进与输入框同组。
 *
 * 用本地字符串草稿 + `type="text"`：`type="number"` 在输入 `-` 时会把值报成空串，
 * 受控写回 `0` 会把负号和小数位顶掉（issue #285）；原生 spinner 又小又不受控。
 * 输入到合法数字时立刻同步给上层，中间态只留在草稿里；失焦/回车恢复规范显示。
 */
function PoseField({
  label,
  value,
  step,
  onChange,
  disabled = false,
}: {
  label: string
  value: number
  step: number
  onChange: (v: number) => void
  disabled?: boolean
}) {
  const id = useId()
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(value)

  const handleChange = (raw: string) => {
    setDraft(raw)
    const parsed = parsePoseDraft(raw)
    if (parsed !== null) onChange(parsed)
  }

  const commit = () => {
    if (draft == null) return
    const parsed = parsePoseDraft(draft)
    setDraft(null)
    if (parsed !== null) onChange(parsed)
  }

  const nudge = (dir: -1 | 1) => {
    const base = parsePoseDraft(draft ?? '') ?? value
    // 步长是 0.005/0.05 这类小数，固定到 6 位避免 0.1 + 0.2 式的浮点尾数。
    const next = Number((base + dir * step).toFixed(6))
    setDraft(null)
    onChange(next)
  }

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="truncate font-mono text-[0.75rem] text-muted-foreground">
        {label}
      </label>
      <div className="flex h-8 min-w-0 items-center overflow-hidden rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
        <button
          type="button"
          aria-label={`${label} −`}
          title={`${label} −`}
          disabled={disabled}
          onClick={() => nudge(-1)}
          className="flex h-full w-6 flex-none cursor-pointer items-center justify-center text-[1.03125rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground disabled:cursor-not-allowed"
        >
          −
        </button>
        <Input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          value={shown}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            } else if (e.key === 'Escape') {
              setDraft(null)
            }
          }}
          className="h-full w-auto min-w-0 flex-1 rounded-none border-0 bg-transparent px-1 py-0 text-center font-mono text-[0.875rem] focus-visible:ring-0 dark:bg-transparent"
        />
        <button
          type="button"
          aria-label={`${label} +`}
          title={`${label} +`}
          disabled={disabled}
          onClick={() => nudge(1)}
          className="flex h-full w-6 flex-none cursor-pointer items-center justify-center text-[1.03125rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground disabled:cursor-not-allowed"
        >
          +
        </button>
      </div>
    </div>
  )
}

/**
 * 笛卡尔空间 —— **左右两张卡片**，同屏并存，没有子模式页签要切：
 *
 * - 左：末端点位微调。图稿的形态，标题行右侧是两个步长选择器，正文是两个十字点动盘
 *   （见 `DirectionPad` 的 `PadCell`），中间那格写明这个盘是干什么的。参考坐标系由
 *   标题行的切换器表达，所以不再单独显示 BASE_LINK / TOOL0 徽标。
 * - 右：目标位姿 movel。绝对位姿输入 + 同步当前位姿 + 直线运动，竖着排一栏。
 *
 * ⚠ 窗口太窄时（单列放不下两个盘）右卡会换到左卡下方：宁可让表单掉下去，也不把
 * 点动盘压到按不准。
 */
export function CartesianPanel({
  simMode = false,
  /** 实机已连接；未连接时点动/movel/同步都没有可下发的对象。 */
  connected = true,
  /** 实机已使能；未使能时固件会以 `ERR [3A,3]` 拒绝每一条 movel。 */
  enabled = true,
  /** 笛卡尔不可用（`conn.cart === false`）：两张卡都不可用。 */
  cartUnsupported = false,
  /** 不可用的成因是"探测没答上来"而非"固件确报不支持" —— 只影响那句提示怎么说。 */
  cartProbeSilent = false,
  /** 零重力模式：位置控制关闭，固件拒绝 movel，点动、直线运动与路点都不可用。 */
  zeroGravity = false,
  /** 控制器或驱动故障：固件会拒绝运动，点动、直线运动与路点都不可用。 */
  fault = false,
  /** 示教轨迹回放/录制进行中：点动盘、直线运动与路点执行都锁定。 */
  motionLocked = false,
  motionLockKind = 'replay',
  /** 全局速度百分比；执行路点确认框里展示，实际倍率由 hook 下发给固件。 */
  speed = 50,
  frames,
  transCells,
  rotCells,
  onJogPress,
  onJogRelease,
  transSteps,
  rotSteps,
  transStep,
  rotStep,
  setTransStep,
  setRotStep,
  onMovelTarget,
  onSyncCurrentPose,
  onMovePath,
}: {
  simMode?: boolean
  connected?: boolean
  enabled?: boolean
  cartUnsupported?: boolean
  cartProbeSilent?: boolean
  zeroGravity?: boolean
  fault?: boolean
  motionLocked?: boolean
  motionLockKind?: MotionLockKind
  speed?: number
  frames: SegItem[]
  transCells: PadCell[]
  rotCells: PadCell[]
  onJogPress: (label: string) => void
  onJogRelease?: () => void
  transSteps: readonly string[]
  rotSteps: readonly string[]
  transStep: string
  rotStep: string
  setTransStep: (v: string) => void
  setRotStep: (v: string) => void
  onMovelTarget?: (pos: [number, number, number], rpy: [number, number, number]) => Promise<void>
  onSyncCurrentPose?: () => Promise<{ pos: [number, number, number]; rpy: [number, number, number] } | null>
  /** 依次执行已记录的多点路点（固件 `move_path`）。 */
  onMovePath?: (poses: Pose6[]) => Promise<MovePathResult | null>
}) {
  const { t } = useTranslation(['common', 'solo'])
  const [targetX, setTargetX] = useState<number>(0.32)
  const [targetY, setTargetY] = useState<number>(0)
  const [targetZ, setTargetZ] = useState<number>(0.45)
  const [targetRoll, setTargetRoll] = useState<number>(0)
  const [targetPitch, setTargetPitch] = useState<number>(1.57)
  const [targetYaw, setTargetYaw] = useState<number>(0)
  const [syncing, setSyncing] = useState(false)
  const [moving, setMoving] = useState(false)
  // 同步当前位姿会整体替换六个目标值；递增后重挂输入组，丢掉正在编辑的草稿。
  const [poseRevision, setPoseRevision] = useState(0)
  const [waypoints, setWaypoints] = useState<Pose6[]>(() => loadWaypoints())
  const [selected, setSelected] = useState<number | null>(null)
  const [recordingPoint, setRecordingPoint] = useState(false)
  const [movingPath, setMovingPath] = useState(false)
  const [runConfirmOpen, setRunConfirmOpen] = useState(false)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<number | null>(null)

  // 路点列表的修改代数：记录当前点是异步读 TCP 的，等待期间若列表被清空/删除/重排/
  // 替换，迟到的读数不能复活旧列表或插进已被修改的列表。
  const waypointsGenRef = useRef(0)
  const bumpWaypointsGen = () => {
    waypointsGenRef.current += 1
  }
  /** 路点列表的修改代数：迟到的 daemon 首次读取不得覆盖之后发生的修改。 */
  const waypointsVersionRef = useRef(0)
  const mountedRef = useRef(true)
  /** 串行化 daemon 写入，避免较旧的 PUT 晚于较新的 PUT 落盘。 */
  const persistChainRef = useRef<Promise<unknown>>(Promise.resolve())

  const setWaypointsPersisted = (next: Pose6[]) => {
    waypointsVersionRef.current += 1
    setWaypoints(next)
    saveWaypoints(next)
    persistChainRef.current = persistChainRef.current
      .then(() => saveWaypointsToDaemon(next))
      .catch(() => false)
  }

  // 首次挂载：先用 localStorage 同步渲染，再向本地 daemon 读权威路点列表。
  // daemon 为空而本地有有效路点时迁移上传；读不到就继续用本地缓存。
  useEffect(() => {
    mountedRef.current = true
    const gen = waypointsVersionRef.current
    const local = loadWaypoints()
    void (async () => {
      const daemon = await loadWaypointsFromDaemon()
      if (!mountedRef.current || waypointsVersionRef.current !== gen) return
      if (daemon === null) return
      if (daemon.length === 0 && local.length > 0) {
        const uploaded = await saveWaypointsToDaemon(local)
        if (!mountedRef.current || waypointsVersionRef.current !== gen) return
        if (uploaded) saveWaypoints(local)
        return
      }
      waypointsVersionRef.current += 1
      setWaypoints(daemon)
      saveWaypoints(daemon)
    })()
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 面板不可用的原因：仿真模式（不下发指令）、未连接、未使能、固件缺少笛卡尔规划、
  // 零重力模式（固件拒绝 movel，零重力下臂还会继续下垂）、故障（固件拒绝运动）。
  // 未使能必须在这里挡住：固件对每条 movel 回 `ERR [3A,3]`，现场会变成一串
  // "未使能"报错（笛卡尔面板从前只看 connected，因而在使能前仍可点动）。
  // 头部控件仍然可点，便于在不可用时查看坐标系/步长设置。
  const inactive = simMode || cartUnsupported || !connected || !enabled || zeroGravity || fault
  const armReady = !inactive && !fault
  // 路点执行/轨迹回放期间锁定所有编辑与运动控件，避免与在途运动冲突。
  const motionLockedTitle = t(
    motionLockKind === 'recording'
      ? 'solo:trajectory.motionLockedRecording'
      : 'solo:trajectory.motionLocked',
  )
  const lockedStyle =
    inactive || movingPath || motionLocked
      ? { opacity: 0.45, pointerEvents: 'none' as const }
      : undefined
  const runningText = t('solo:cartesian.waypoints.running', { total: waypoints.length })

  const waypointGateTitle = (extra?: string) => {
    if (zeroGravity) return t('solo:cartesian.waypoints.needExitZeroGravity')
    if (motionLocked) return motionLockedTitle
    if (!armReady) return t('solo:cartesian.waypoints.needEnabled')
    if (movingPath) return runningText
    return extra
  }

  const frameItems: SegItem[] = movingPath
    ? frames.map((f) => ({
        ...f,
        disabled: true,
        disabledTitle: f.disabled ? f.disabledTitle : runningText,
      }))
    : frames

  const currentPose = (): Pose6 => [
    targetX, targetY, targetZ, targetRoll, targetPitch, targetYaw,
  ]

  const handleSyncPose = async () => {
    if (!onSyncCurrentPose || movingPath || motionLocked) return
    setSyncing(true)
    try {
      const res = await onSyncCurrentPose()
      if (res) {
        const pose = [...res.pos, ...res.rpy] as Pose6
        if (!isFinitePose(pose)) {
          notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
          return
        }
        setTargetX(round4(res.pos[0]))
        setTargetY(round4(res.pos[1]))
        setTargetZ(round4(res.pos[2]))
        setTargetRoll(round4(res.rpy[0]))
        setTargetPitch(round4(res.rpy[1]))
        setTargetYaw(round4(res.rpy[2]))
        setPoseRevision((n) => n + 1)
      }
    } finally {
      setSyncing(false)
    }
  }

  const handleMovel = async () => {
    if (!onMovelTarget || movingPath || motionLocked) return
    const pose = currentPose()
    if (!isFinitePose(pose)) {
      notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
      return
    }
    setMoving(true)
    try {
      await onMovelTarget([pose[0], pose[1], pose[2]], [pose[3], pose[4], pose[5]])
    } finally {
      setMoving(false)
    }
  }

  const recordCurrentPoint = async () => {
    if (
      !onSyncCurrentPose ||
      waypoints.length >= MAX_WAYPOINTS ||
      movingPath ||
      motionLocked ||
      recordingPoint
    )
      return
    const gen = waypointsGenRef.current
    setRecordingPoint(true)
    try {
      const res = await onSyncCurrentPose()
      if (!res) return
      const pose = [...res.pos, ...res.rpy] as Pose6
      if (!isFinitePose(pose)) {
        notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
        return
      }
      // 列表在读取期间被改动：丢弃这次迟到的读数。
      if (waypointsGenRef.current !== gen) return
      if (waypoints.length < MAX_WAYPOINTS) {
        setWaypointsPersisted([...waypoints, pose])
      }
    } finally {
      setRecordingPoint(false)
    }
  }

  const loadWaypoint = (index: number) => {
    if (movingPath) return
    const p = waypoints[index]
    if (!p) return
    setSelected(index)
    setTargetX(round4(p[0]))
    setTargetY(round4(p[1]))
    setTargetZ(round4(p[2]))
    setTargetRoll(round4(p[3]))
    setTargetPitch(round4(p[4]))
    setTargetYaw(round4(p[5]))
  }

  const replaceSelected = () => {
    if (movingPath || motionLocked) return
    if (selected == null || selected < 0 || selected >= waypoints.length) return
    const pose = currentPose()
    if (!isFinitePose(pose)) {
      notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
      return
    }
    bumpWaypointsGen()
    setWaypointsPersisted(waypoints.map((p, i) => (i === selected ? pose : p)))
  }

  const removeWaypoint = (index: number) => {
    if (movingPath) return
    if (index < 0 || index >= waypoints.length) return
    bumpWaypointsGen()
    setWaypointsPersisted(waypoints.filter((_, i) => i !== index))
    setSelected((prev) => {
      if (prev == null) return prev
      if (prev === index) return null
      return prev > index ? prev - 1 : prev
    })
  }

  const moveWaypoint = (index: number, delta: -1 | 1) => {
    if (movingPath) return
    const target = index + delta
    if (target < 0 || target >= waypoints.length) return
    bumpWaypointsGen()
    const next = [...waypoints]
    ;[next[index], next[target]] = [next[target], next[index]]
    setWaypointsPersisted(next)
    setSelected((prev) => (prev === index ? target : prev === target ? index : prev))
  }

  const clearWaypoints = () => {
    if (movingPath) return
    bumpWaypointsGen()
    setWaypointsPersisted([])
    setSelected(null)
  }

  const requestRun = () => {
    if (!onMovePath || movingPath || recordingPoint || waypoints.length === 0) return
    if (zeroGravity) {
      notifyWaypoint('warn', t('solo:cartesian.waypoints.needExitZeroGravity'))
      return
    }
    if (motionLocked) {
      notifyWaypoint('warn', motionLockedTitle)
      return
    }
    if (!armReady) {
      notifyWaypoint('warn', t('solo:cartesian.waypoints.needEnabled'))
      return
    }
    if (waypoints.some((p) => !isFinitePose(p))) {
      notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
      return
    }
    setRunConfirmOpen(true)
  }

  const runPath = async () => {
    if (!onMovePath || movingPath || motionLocked || waypoints.length === 0) return
    if (waypoints.some((p) => !isFinitePose(p))) {
      notifyWaypoint('danger', t('solo:cartesian.waypoints.invalidPose'))
      return
    }
    // 快照：交给固件的顺序/数值不随后续任何状态更新变化。
    const snapshot = waypoints.map((p) => [...p] as Pose6)
    setMovingPath(true)
    try {
      const result = await onMovePath(snapshot)
      // null 表示 hook 已经报告过原因；settled=false 也由 hook 自己提示，
      // 这里只负责成功与 hook 未覆盖的失败分支，避免同一句提示弹两次。
      if (!result) return
      if (!result.ok) {
        notifyWaypoint('danger', t('solo:cartesian.waypoints.pathFailed'))
      } else if (result.settled) {
        notifyWaypoint('ok', t('solo:cartesian.waypoints.pathDone'))
      }
    } catch {
      notifyWaypoint('danger', t('solo:cartesian.waypoints.pathFailed'))
    } finally {
      setMovingPath(false)
    }
  }

  const confirmRun = () => {
    setRunConfirmOpen(false)
    if (zeroGravity) {
      notifyWaypoint('warn', t('solo:cartesian.waypoints.needExitZeroGravity'))
      return
    }
    if (motionLocked) {
      notifyWaypoint('warn', motionLockedTitle)
      return
    }
    if (!armReady) {
      notifyWaypoint('warn', t('solo:cartesian.waypoints.needEnabled'))
      return
    }
    if (movingPath || recordingPoint) return
    void runPath()
  }

  const requestClear = () => {
    if (movingPath || recordingPoint || waypoints.length === 0) return
    setClearConfirmOpen(true)
  }

  const confirmClear = () => {
    setClearConfirmOpen(false)
    clearWaypoints()
  }

  const requestDelete = (index: number) => {
    if (movingPath) return
    if (index < 0 || index >= waypoints.length) return
    setDeleteTarget(index)
  }

  const confirmDelete = () => {
    const index = deleteTarget
    setDeleteTarget(null)
    if (index == null) return
    removeWaypoint(index)
  }

  const formatWaypoint = (p: Pose6) =>
    `X ${p[0].toFixed(3)}  Y ${p[1].toFixed(3)}  Z ${p[2].toFixed(3)}  ` +
    `Roll ${p[3].toFixed(2)}  Pitch ${p[4].toFixed(2)}  Yaw ${p[5].toFixed(2)}`

  const formatWaypointFull = (p: Pose6) =>
    `X ${p[0].toFixed(4)}  Y ${p[1].toFixed(4)}  Z ${p[2].toFixed(4)}  ` +
    `Roll ${p[3].toFixed(4)}  Pitch ${p[4].toFixed(4)}  Yaw ${p[5].toFixed(4)}`

  const recordDisabled =
    movingPath ||
    recordingPoint ||
    zeroGravity ||
    motionLocked ||
    !armReady ||
    waypoints.length >= MAX_WAYPOINTS ||
    !onSyncCurrentPose
  const replaceDisabled =
    movingPath ||
    zeroGravity ||
    motionLocked ||
    !armReady ||
    selected == null ||
    selected >= waypoints.length
  const runDisabled =
    movingPath ||
    recordingPoint ||
    zeroGravity ||
    motionLocked ||
    !armReady ||
    waypoints.length === 0 ||
    !onMovePath
  const clearDisabled = movingPath || recordingPoint || waypoints.length === 0

  const recordTitle = waypointGateTitle(
    waypoints.length >= MAX_WAYPOINTS ? t('solo:cartesian.waypoints.atLimit') : undefined,
  )
  const replaceTitle = waypointGateTitle(t('solo:cartesian.waypoints.replaceHint'))
  const runTitle = waypointGateTitle(
    waypoints.length === 0 ? t('solo:cartesian.waypoints.empty') : undefined,
  )
  const clearTitle = movingPath ? runningText : undefined

  return (
    /* 左右两张卡：右卡在同一行时固定 18rem，左卡吃掉其余宽度。卡片给一个明确的
       高度下限（比"贴合内容"高一截，盘面才不至于挤成一条），剩下的竖向空间留给
       关节列表。盘面宽度按 12rem 封顶：按钮随之变小，省下的横向空间给右边的
       movel 卡（18rem）。窄列放不下时 movel 整卡折到盘面下方，而不是把点动盘压扁；
       折下去以后它独占一行，这时撑满整行宽度，而不是在右边留一段空白。
       断点=左卡 basis 20rem + 间距 0.75rem + 右卡 18rem：容器够宽时两张并排，
       不够宽时这个 100% 宽度本身就会把右卡挤到下一行（两档之间没有悬空区间）。
       注：根字号是流式的 clamp(13px, 1.522vh, 36px)，所以 18rem 在 900px 高的
       窗口下约 246px，不是 288px。 */
    <div className="@container flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-none flex-wrap items-stretch gap-3">
      {/* 左：方向点动 */}
      <Card className="flex-[1_1_20rem] gap-3 rounded-[0.875rem] px-4 py-3.5 min-h-[23rem]">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 border-b pb-2.5">
          <div className="flex items-center gap-1.5 text-[1rem] font-semibold text-foreground">
            <Compass className="size-4 text-primary" />
            {t('solo:cartesian.title')}
          </div>
          {simMode ? (
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.75rem] font-medium text-warn">
              {t('solo:cartesian.simHint')}
            </span>
          ) : cartUnsupported ? (
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.75rem] font-medium text-warn">
              {/* 说"固件没编"还是"没探测出来"，由 daemon 发来的成因决定 —— 两者都关掉
                  笛卡尔，但操作员的下一步一个是刷固件、一个是查链路。 */}
              {t(cartUnsupportedHintKey(cartProbeSilent))}
            </span>
          ) : zeroGravity ? (
            <span
              data-testid="cartesian-zero-gravity-notice"
              className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.75rem] font-medium text-warn"
            >
              {t('solo:cartesian.zeroGravityHint')}
            </span>
          ) : fault ? (
            <span
              data-testid="cartesian-fault-notice"
              className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.75rem] font-medium text-warn"
            >
              {t('solo:cartesian.faultHint')}
            </span>
          ) : null}
          {motionLocked ? (
            <span
              data-testid="cartesian-motion-locked"
              className="rounded-full border border-info-line bg-info-soft px-2 py-0.5 text-[0.75rem] font-medium text-[var(--info)]"
            >
              {motionLockedTitle}
            </span>
          ) : null}

          <div className="flex-1" />

          <SegmentedControl
            items={frameItems}
            containerStyle={{ display: 'flex', gap: '0.1875rem', background: 'var(--line-soft)', borderRadius: '0.5625rem', padding: '0.1875rem' }}
            itemStyle={{ padding: '0.25rem 0.625rem', borderRadius: '0.4375rem', fontSize: '0.75rem', color: 'var(--ink-subtle)', fontWeight: 500 }}
            activeItemStyle={{ background: 'var(--seg-active)', color: 'var(--ink)', fontWeight: 600, boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.08)' }}
          />
          <div className="h-5 w-px bg-line" />
          <div className="flex items-center gap-x-2.5">
            <StepPicker label={t('solo:cartesian.transTitle')} value={transStep} options={transSteps} onChange={setTransStep} disabled={movingPath} />
            <StepPicker label={t('solo:cartesian.rotTitle')} value={rotStep} options={rotSteps} onChange={setRotStep} disabled={movingPath} />
          </div>
        </div>

        <div
          data-testid="cartesian-jog-pads"
          aria-disabled={inactive || movingPath || motionLocked ? true : undefined}
          className="flex min-h-0 flex-1 items-stretch justify-center gap-12 px-2 py-1"
          style={lockedStyle}
        >
          <div className="min-w-0 max-w-[12rem] flex-1">
            <DirectionPad
              cells={transCells}
              onPress={(label) => {
                if (inactive || movingPath || motionLocked) return
                onJogPress(label)
              }}
              onRelease={onJogRelease}
            />
          </div>
          <div className="min-w-0 max-w-[12rem] flex-1">
            <DirectionPad
              cells={rotCells}
              onPress={(label) => {
                if (inactive || movingPath || motionLocked) return
                onJogPress(label)
              }}
              onRelease={onJogRelease}
            />
          </div>
        </div>
      </Card>

      {/* 右：目标位姿直线运动 —— 与点动盘并排时 18rem；容器窄到要折行时撑满整行。 */}
      <Card className="flex w-full flex-none flex-col gap-2.5 rounded-[0.875rem] px-3.5 py-3 @[38.75rem]:w-[18rem]">
        <div className="flex items-center gap-1.5 text-[1rem] font-semibold text-foreground">
          <MoveRight className="size-4 text-primary" />
          {t('solo:cartesian.targetSubMode')}
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleSyncPose}
          disabled={syncing || inactive || movingPath || motionLocked}
          title={motionLocked ? motionLockedTitle : movingPath ? runningText : undefined}
          className="w-full gap-1.5"
        >
          <RefreshCw className={`size-3 ${syncing ? 'animate-spin' : ''}`} />
          {t('solo:cartesian.syncCurrentPose')}
        </Button>

        {/* 输入组在两段之间居中：上边是标题与同步、下边是 movel 动作 */}
        <div key={poseRevision} className="my-auto grid grid-cols-2 gap-x-2.5 gap-y-2.5" style={lockedStyle}>
          <PoseField label="X (m)" value={targetX} step={0.005} onChange={setTargetX} disabled={inactive || movingPath || motionLocked} />
          <PoseField label="Y (m)" value={targetY} step={0.005} onChange={setTargetY} disabled={inactive || movingPath || motionLocked} />
          <PoseField label="Z (m)" value={targetZ} step={0.005} onChange={setTargetZ} disabled={inactive || movingPath || motionLocked} />
          <PoseField label="Roll (rad)" value={targetRoll} step={0.05} onChange={setTargetRoll} disabled={inactive || movingPath || motionLocked} />
          <PoseField label="Pitch (rad)" value={targetPitch} step={0.05} onChange={setTargetPitch} disabled={inactive || movingPath || motionLocked} />
          <PoseField label="Yaw (rad)" value={targetYaw} step={0.05} onChange={setTargetYaw} disabled={inactive || movingPath || motionLocked} />
        </div>

        <Button
          type="button"
          onClick={handleMovel}
          disabled={moving || inactive || movingPath || motionLocked}
          title={motionLocked ? motionLockedTitle : movingPath ? runningText : undefined}
          className="mt-auto h-auto w-full gap-1.5 py-1.5 text-sm leading-tight whitespace-normal"
        >
          <MoveRight className="size-3.5 shrink-0" />
          {moving ? t('solo:cartesian.movelMoving') : t('solo:cartesian.movelBtn')}
        </Button>
      </Card>
      </div>

      {/* 多点路点：记录当前 TCP、排序、删除，然后交给固件 move_path 依次执行。
          只在笛卡尔模式显示，接在两张控制卡下面，吃掉控制区的剩余高度。 */}
      <Card
        data-testid="waypoint-panel"
        className="relative flex min-h-[10rem] w-full flex-1 flex-col gap-2 rounded-[0.875rem] px-3.5 py-3"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b pb-2">
          <div className="flex items-center gap-1.5 text-[1rem] font-semibold text-foreground">
            <ListOrdered className="size-4 text-primary" />
            {t('solo:cartesian.waypoints.title')}
          </div>
          <span
            data-testid="waypoint-count"
            className="rounded-full border border-line-soft bg-muted/60 px-2 py-0.5 font-mono text-[0.75rem] font-semibold tabular-nums text-ink-soft"
          >
            {t('solo:cartesian.waypoints.count', { count: waypoints.length })}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="waypoint-add"
              onClick={() => void recordCurrentPoint()}
              disabled={recordDisabled}
              title={recordTitle}
              className="h-7 cursor-pointer gap-1 rounded-lg px-2.5 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              <Plus className="size-3.5" />
              {t('solo:cartesian.waypoints.record')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="waypoint-replace"
              onClick={replaceSelected}
              disabled={replaceDisabled}
              title={replaceTitle}
              className="h-7 cursor-pointer gap-1 rounded-lg px-2.5 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              <Replace className="size-3.5" />
              {selected === null
                ? t('solo:cartesian.waypoints.replace')
                : t('solo:cartesian.waypoints.replaceTarget', { index: selected + 1 })}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="waypoint-run"
              onClick={requestRun}
              disabled={runDisabled}
              title={runTitle}
              className="h-7 cursor-pointer gap-1 rounded-lg px-2.5 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              <Play className="size-3.5" />
              {movingPath ? runningText : t('solo:cartesian.waypoints.run')}
            </Button>
          </div>
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col">
        {waypoints.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-[0.625rem] border border-dashed border-line bg-muted/10 px-3 py-4 text-center">
            <span className="flex size-10 flex-none items-center justify-center rounded-full bg-muted/60 text-muted-foreground">
              <ListOrdered className="size-5" />
            </span>
            <div className="max-w-[26rem] text-[0.875rem] leading-relaxed text-ink-soft">
              {t('solo:cartesian.waypoints.empty')}
            </div>
          </div>
        ) : (
          <div
            className={cn(
              'flex min-h-0 flex-1 flex-col overflow-y-auto rounded-[0.625rem] border border-line-soft bg-card',
              movingPath && 'pb-24',
            )}
            style={movingPath ? { paddingBottom: '6rem' } : undefined}
          >
            {waypoints.map((p, i) => (
              <div
                key={i}
                data-testid={`waypoint-${i}`}
                onClick={() => loadWaypoint(i)}
                title={formatWaypointFull(p)}
                aria-current={selected === i ? 'true' : undefined}
                className={cn(
                  'relative flex items-center gap-2 border-b border-line-soft px-3 py-1.5 transition-colors last:border-b-0',
                  movingPath ? 'cursor-not-allowed' : 'cursor-pointer',
                  selected === i ? 'bg-info-soft' : 'hover:bg-[var(--hover)]',
                )}
              >
                {selected === i ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-1.5 left-0 w-[0.1875rem] rounded-full bg-[var(--info)]"
                  />
                ) : null}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    loadWaypoint(i)
                  }}
                  disabled={movingPath}
                  aria-label={`${t('solo:cartesian.waypoints.load')} #${i + 1}`}
                  aria-current={selected === i ? 'true' : undefined}
                  title={formatWaypointFull(p)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left disabled:cursor-not-allowed"
                >
                  <span
                    className={cn(
                      'flex size-6 flex-none items-center justify-center rounded-md font-mono text-[0.75rem] font-semibold tabular-nums',
                      selected === i
                        ? 'border border-info-line bg-card text-[var(--info)]'
                        : 'bg-muted/70 text-ink-soft',
                    )}
                  >
                    {i + 1}
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate font-mono text-[0.75rem] leading-snug tabular-nums',
                      selected === i ? 'text-ink-strong' : 'text-ink-soft',
                    )}
                  >
                    {formatWaypoint(p)}
                  </span>
                  {selected === i ? (
                    <span
                      data-testid={`waypoint-loaded-${i}`}
                      className="flex-none rounded-full border border-info-line bg-card px-1.5 py-0.5 text-[0.75rem] font-semibold text-[var(--info)]"
                    >
                      {t('solo:cartesian.waypoints.loaded')}
                    </span>
                  ) : null}
                </button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.up')}
                  title={movingPath ? runningText : t('solo:cartesian.waypoints.up')}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveWaypoint(i, -1)
                  }}
                  disabled={movingPath || i === 0}
                  className="size-6 cursor-pointer text-muted-foreground disabled:cursor-not-allowed"
                >
                  <ArrowUp className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.down')}
                  title={movingPath ? runningText : t('solo:cartesian.waypoints.down')}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveWaypoint(i, 1)
                  }}
                  disabled={movingPath || i === waypoints.length - 1}
                  className="size-6 cursor-pointer text-muted-foreground disabled:cursor-not-allowed"
                >
                  <ArrowDown className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.remove')}
                  title={movingPath ? runningText : t('solo:cartesian.waypoints.remove')}
                  onClick={(e) => {
                    e.stopPropagation()
                    requestDelete(i)
                  }}
                  disabled={movingPath}
                  className="size-6 cursor-pointer text-muted-foreground hover:text-danger disabled:cursor-not-allowed"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        {movingPath ? (
          <div
            data-testid="waypoint-progress"
            role="progressbar"
            aria-label={runningText}
            aria-valuetext={runningText}
            className="absolute inset-x-2 bottom-2 z-10 flex max-h-[calc(100%_-_1rem)] flex-col gap-1.5 overflow-y-auto rounded-[0.625rem] border border-info-line bg-card px-2.5 py-2 text-[0.78125rem] text-[var(--info)] shadow-lg"
          >
            <div className="flex items-center gap-2">
              <span className="relative flex size-2 flex-none">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--info)] opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-[var(--info)]" />
              </span>
              <span className="font-medium">{runningText}</span>
            </div>
            {/* 固件的 move_path 是单条阻塞指令，没有逐点进度：只显示不确定进度条。 */}
            <style>{'@keyframes waypoint-indeterminate { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }'}</style>
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--info),transparent_82%)]">
              <div
                className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-[var(--info)]"
                style={{ animation: 'waypoint-indeterminate 1.2s ease-in-out infinite' }}
              />
            </div>
          </div>
        ) : null}
        </div>

        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="waypoint-clear"
            onClick={requestClear}
            disabled={clearDisabled}
            title={clearTitle}
            className="h-auto cursor-pointer rounded-md px-2 py-1 text-[0.8125rem] text-muted-foreground hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t('solo:cartesian.waypoints.clear')}
          </Button>
        </div>
      </Card>

      <Dialog
        open={runConfirmOpen}
        onOpenChange={(open) => {
          if (!open) setRunConfirmOpen(false)
        }}
      >
        <DialogContent data-testid="waypoint-run-dialog">
          <DialogHeader>
            <DialogTitle>{t('solo:cartesian.waypoints.runConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('solo:cartesian.waypoints.runConfirmBody', {
                count: waypoints.length,
                speed,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="waypoint-run-cancel"
              onClick={() => setRunConfirmOpen(false)}
            >
              {t('common:cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="waypoint-run-confirm"
              onClick={confirmRun}
              className="gap-1.5"
            >
              <Play className="size-3.5" />
              {t('solo:cartesian.waypoints.runConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={clearConfirmOpen}
        onOpenChange={(open) => {
          if (!open) setClearConfirmOpen(false)
        }}
      >
        <DialogContent data-testid="waypoint-clear-dialog">
          <DialogHeader>
            <DialogTitle>{t('solo:cartesian.waypoints.clearConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('solo:cartesian.waypoints.clearConfirmBody', { count: waypoints.length })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="waypoint-clear-cancel"
              onClick={() => setClearConfirmOpen(false)}
            >
              {t('common:cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="waypoint-clear-confirm"
              onClick={confirmClear}
            >
              {t('solo:cartesian.waypoints.clearConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <DialogContent data-testid="waypoint-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('solo:cartesian.waypoints.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('solo:cartesian.waypoints.deleteConfirmBody', {
                index: deleteTarget != null ? deleteTarget + 1 : 0,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="waypoint-delete-cancel"
              onClick={() => setDeleteTarget(null)}
            >
              {t('common:cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="waypoint-delete-confirm"
              onClick={confirmDelete}
            >
              {t('solo:cartesian.waypoints.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
