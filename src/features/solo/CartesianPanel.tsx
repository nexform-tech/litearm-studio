import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl, type SegItem } from '../../components/SegmentedControl'
import { DirectionPad, type PadCell } from '../../components/DirectionPad'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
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
import { cartUnsupportedHintKey } from './soloUtils'

/** 步长选择器：标题行右侧的「平移: 10 mm / 旋转: 5 °」。 */
function StepPicker({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: readonly string[]
  onChange: (v: string) => void
}) {
  return (
    <div className="flex items-center gap-1">
      <span className="text-[0.75rem] text-muted-foreground">{label}:</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger size="sm" className="h-7 font-mono text-[0.8125rem] font-semibold">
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
}: {
  label: string
  value: number
  step: number
  onChange: (v: number) => void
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
      <label htmlFor={id} className="truncate font-mono text-[0.6875rem] text-muted-foreground">
        {label}
      </label>
      <div className="flex h-8 min-w-0 items-center overflow-hidden rounded-lg border border-input bg-transparent transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
        <button
          type="button"
          aria-label={`${label} −`}
          title={`${label} −`}
          onClick={() => nudge(-1)}
          className="flex h-full w-6 flex-none cursor-pointer items-center justify-center text-[0.9375rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground"
        >
          −
        </button>
        <Input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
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
          className="h-full w-auto min-w-0 flex-1 rounded-none border-0 bg-transparent px-1 py-0 text-center font-mono text-[0.8125rem] focus-visible:ring-0 dark:bg-transparent"
        />
        <button
          type="button"
          aria-label={`${label} +`}
          title={`${label} +`}
          onClick={() => nudge(1)}
          className="flex h-full w-6 flex-none cursor-pointer items-center justify-center text-[0.9375rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground"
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
  /** 零重力模式：位置控制关闭，固件拒绝 movel，点动与直线运动都不可用。 */
  zeroGravity = false,
  /** 控制器或驱动故障：固件会拒绝运动，点动与直线运动都不可用。 */
  fault = false,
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
  onMovePath?: (poses: Pose6[]) => Promise<void>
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
  const [waypoints, setWaypoints] = useState<Pose6[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [recordingPoint, setRecordingPoint] = useState(false)
  const [movingPath, setMovingPath] = useState(false)

  // 面板不可用的原因：仿真模式（不下发指令）、未连接、未使能、固件缺少笛卡尔规划、
  // 零重力模式（固件拒绝 movel，零重力下臂还会继续下垂）、故障（固件拒绝运动）。
  // 未使能必须在这里挡住：固件对每条 movel 回 `ERR [3A,3]`，现场会变成一串
  // "未使能"报错（笛卡尔面板从前只看 connected，因而在使能前仍可点动）。
  // 头部控件仍然可点，便于在不可用时查看坐标系/步长设置。
  const inactive = simMode || cartUnsupported || !connected || !enabled || zeroGravity || fault
  const disabledStyle = inactive ? { opacity: 0.45, pointerEvents: 'none' as const } : undefined

  const handleSyncPose = async () => {
    if (!onSyncCurrentPose) return
    setSyncing(true)
    try {
      const res = await onSyncCurrentPose()
      if (res) {
        setTargetX(Number(res.pos[0].toFixed(4)))
        setTargetY(Number(res.pos[1].toFixed(4)))
        setTargetZ(Number(res.pos[2].toFixed(4)))
        setTargetRoll(Number(res.rpy[0].toFixed(4)))
        setTargetPitch(Number(res.rpy[1].toFixed(4)))
        setTargetYaw(Number(res.rpy[2].toFixed(4)))
        setPoseRevision((n) => n + 1)
      }
    } finally {
      setSyncing(false)
    }
  }

  const handleMovel = async () => {
    if (!onMovelTarget) return
    setMoving(true)
    try {
      await onMovelTarget([targetX, targetY, targetZ], [targetRoll, targetPitch, targetYaw])
    } finally {
      setMoving(false)
    }
  }

  const currentPose = (): Pose6 => [
    targetX, targetY, targetZ, targetRoll, targetPitch, targetYaw,
  ]

  const recordCurrentPoint = async () => {
    if (!onSyncCurrentPose || waypoints.length >= 32) return
    setRecordingPoint(true)
    try {
      const res = await onSyncCurrentPose()
      if (!res) return
      setWaypoints((prev) =>
        prev.length >= 32 ? prev : [...prev, [...res.pos, ...res.rpy] as Pose6],
      )
    } finally {
      setRecordingPoint(false)
    }
  }

  const loadWaypoint = (index: number) => {
    const p = waypoints[index]
    if (!p) return
    setSelected(index)
    setTargetX(p[0])
    setTargetY(p[1])
    setTargetZ(p[2])
    setTargetRoll(p[3])
    setTargetPitch(p[4])
    setTargetYaw(p[5])
  }

  const replaceSelected = () => {
    if (selected == null) return
    setWaypoints((prev) => prev.map((p, i) => (i === selected ? currentPose() : p)))
  }

  const removeWaypoint = (index: number) => {
    setWaypoints((prev) => prev.filter((_, i) => i !== index))
    setSelected((prev) => {
      if (prev == null) return prev
      if (prev === index) return null
      return prev > index ? prev - 1 : prev
    })
  }

  const moveWaypoint = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= waypoints.length) return
    setWaypoints((prev) => {
      const next = [...prev]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
    setSelected((prev) => (prev === index ? target : prev === target ? index : prev))
  }

  const runPath = async () => {
    if (!onMovePath || waypoints.length === 0) return
    setMovingPath(true)
    try {
      await onMovePath(waypoints)
    } finally {
      setMovingPath(false)
    }
  }

  const formatWaypoint = (p: Pose6) =>
    `X ${p[0].toFixed(3)}  Y ${p[1].toFixed(3)}  Z ${p[2].toFixed(3)}  ` +
    `RX ${p[3].toFixed(2)}  RY ${p[4].toFixed(2)}  RZ ${p[5].toFixed(2)}`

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
          <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
            <Compass className="size-4 text-primary" />
            {t('solo:cartesian.title')}
          </div>
          {simMode ? (
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn">
              {t('solo:cartesian.simHint')}
            </span>
          ) : cartUnsupported ? (
            <span className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn">
              {/* 说"固件没编"还是"没探测出来"，由 daemon 发来的成因决定 —— 两者都关掉
                  笛卡尔，但操作员的下一步一个是刷固件、一个是查链路。 */}
              {t(cartUnsupportedHintKey(cartProbeSilent))}
            </span>
          ) : zeroGravity ? (
            <span
              data-testid="cartesian-zero-gravity-notice"
              className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn"
            >
              {t('solo:cartesian.zeroGravityHint')}
            </span>
          ) : fault ? (
            <span
              data-testid="cartesian-fault-notice"
              className="rounded-full bg-warn-soft px-2 py-0.5 text-[0.6875rem] font-medium text-warn"
            >
              {t('solo:cartesian.faultHint')}
            </span>
          ) : null}

          <div className="flex-1" />

          <SegmentedControl
            items={frames}
            containerStyle={{ display: 'flex', gap: '0.1875rem', background: 'var(--line-soft)', borderRadius: '0.5625rem', padding: '0.1875rem' }}
            itemStyle={{ padding: '0.25rem 0.625rem', borderRadius: '0.4375rem', fontSize: '0.75rem', color: 'var(--ink-subtle)', fontWeight: 500 }}
            activeItemStyle={{ background: 'var(--seg-active)', color: 'var(--ink)', fontWeight: 600, boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.08)' }}
          />
          <div className="h-5 w-px bg-line" />
          <div className="flex items-center gap-x-2.5">
            <StepPicker label={t('solo:cartesian.transTitle')} value={transStep} options={transSteps} onChange={setTransStep} />
            <StepPicker label={t('solo:cartesian.rotTitle')} value={rotStep} options={rotSteps} onChange={setRotStep} />
          </div>
        </div>

        <div
          data-testid="cartesian-jog-pads"
          className="flex min-h-0 flex-1 items-stretch justify-center gap-12 px-2 py-1"
          style={disabledStyle}
        >
          <div className="min-w-0 max-w-[12rem] flex-1">
            <DirectionPad cells={transCells} onPress={onJogPress} onRelease={onJogRelease} />
          </div>
          <div className="min-w-0 max-w-[12rem] flex-1">
            <DirectionPad cells={rotCells} onPress={onJogPress} onRelease={onJogRelease} />
          </div>
        </div>
      </Card>

      {/* 右：目标位姿直线运动 —— 与点动盘并排时 18rem；容器窄到要折行时撑满整行。 */}
      <Card className="flex w-full flex-none flex-col gap-2.5 rounded-[0.875rem] px-3.5 py-3 @[38.75rem]:w-[18rem]">
        <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
          <MoveRight className="size-4 text-primary" />
          {t('solo:cartesian.targetSubMode')}
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleSyncPose}
          disabled={syncing || inactive}
          className="w-full gap-1.5"
        >
          <RefreshCw className={`size-3 ${syncing ? 'animate-spin' : ''}`} />
          {t('solo:cartesian.syncCurrentPose')}
        </Button>

        {/* 输入组在两段之间居中：上边是标题与同步、下边是 movel 动作 */}
        <div key={poseRevision} className="my-auto grid grid-cols-2 gap-x-2.5 gap-y-2.5" style={disabledStyle}>
          <PoseField label="X (m)" value={targetX} step={0.005} onChange={setTargetX} />
          <PoseField label="Y (m)" value={targetY} step={0.005} onChange={setTargetY} />
          <PoseField label="Z (m)" value={targetZ} step={0.005} onChange={setTargetZ} />
          <PoseField label="Roll (rad)" value={targetRoll} step={0.05} onChange={setTargetRoll} />
          <PoseField label="Pitch (rad)" value={targetPitch} step={0.05} onChange={setTargetPitch} />
          <PoseField label="Yaw (rad)" value={targetYaw} step={0.05} onChange={setTargetYaw} />
        </div>

        <Button
          type="button"
          onClick={handleMovel}
          disabled={moving || inactive}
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
        className="flex min-h-[10rem] w-full flex-1 flex-col gap-2 rounded-[0.875rem] px-3.5 py-3"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b pb-2">
          <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
            <ListOrdered className="size-4 text-primary" />
            {t('solo:cartesian.waypoints.title')}
          </div>
          <span className="font-mono text-[0.6875rem] text-muted-foreground">
            {t('solo:cartesian.waypoints.count', { count: waypoints.length })}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="waypoint-add"
              onClick={() => void recordCurrentPoint()}
              disabled={recordingPoint || inactive || waypoints.length >= 32 || !onSyncCurrentPose}
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
            >
              <Plus className="size-3.5" />
              {t('solo:cartesian.waypoints.record')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={replaceSelected}
              disabled={selected == null || inactive}
              title={t('solo:cartesian.waypoints.replaceHint')}
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
            >
              <Replace className="size-3.5" />
              {t('solo:cartesian.waypoints.replace')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="waypoint-run"
              onClick={() => void runPath()}
              disabled={movingPath || inactive || waypoints.length === 0 || !onMovePath}
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
            >
              <Play className="size-3.5" />
              {movingPath ? t('solo:cartesian.waypoints.runBusy') : t('solo:cartesian.waypoints.run')}
            </Button>
          </div>
        </div>

        {waypoints.length === 0 ? (
          <div className="flex flex-1 items-center justify-center rounded-[0.5625rem] border border-dashed px-3 py-4 text-center text-[0.75rem] text-muted-foreground">
            {t('solo:cartesian.waypoints.empty')}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col divide-y overflow-y-auto rounded-[0.5625rem] border border-line-soft">
            {waypoints.map((p, i) => (
              <div
                key={i}
                data-testid={`waypoint-${i}`}
                onClick={() => loadWaypoint(i)}
                className={cn(
                  'flex cursor-pointer items-center gap-1 px-1.5 py-1 transition-colors hover:bg-[var(--hover)]',
                  selected === i && 'bg-info-soft ring-1 ring-inset ring-[color:var(--info-line)]',
                )}
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    loadWaypoint(i)
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                  title={t('solo:cartesian.waypoints.load')}
                >
                  <span className="w-5 flex-none font-mono text-[0.6875rem] font-semibold text-ink-strong">
                    #{i + 1}
                  </span>
                  <span
                    className={cn(
                      'truncate font-mono text-[0.625rem]',
                      selected === i ? 'text-ink-strong' : 'text-muted-foreground',
                    )}
                  >
                    {formatWaypoint(p)}
                  </span>
                </button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.up')}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveWaypoint(i, -1)
                  }}
                  disabled={i === 0}
                  className="size-6 cursor-pointer text-muted-foreground disabled:cursor-not-allowed"
                >
                  <ArrowUp className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.down')}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveWaypoint(i, 1)
                  }}
                  disabled={i === waypoints.length - 1}
                  className="size-6 cursor-pointer text-muted-foreground disabled:cursor-not-allowed"
                >
                  <ArrowDown className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={t('solo:cartesian.waypoints.remove')}
                  onClick={(e) => {
                    e.stopPropagation()
                    removeWaypoint(i)
                  }}
                  className="size-6 cursor-pointer text-muted-foreground hover:text-danger"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setWaypoints([])
              setSelected(null)
            }}
            disabled={waypoints.length === 0}
            className="h-auto cursor-pointer px-1.5 py-0.5 text-[0.71875rem] text-muted-foreground disabled:cursor-not-allowed"
          >
            {t('solo:cartesian.waypoints.clear')}
          </Button>
        </div>
      </Card>
    </div>
  )
}
