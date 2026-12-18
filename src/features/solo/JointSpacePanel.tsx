import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, X, Send, SlidersHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { JOINT_JOG_INTERVAL_MS } from './soloUtils'

/** 按住超过这个时间才从“1% 单击”切到连续，避免正常单击误触发。 */
const HOLD_DELAY_MS = 300

type Joint = { key: number; name: string; val: string; pct: number; dot: string; dotRing: string; dotTitle: string }

export function JointSpacePanel({
  joints,
  releaseOnly,
  toggleReleaseOnly,
  disabled,
  onDispatch,
  onDispatchAll,
  radOfPct,
  onJogStart,
  onJogEnd,
}: {
  joints: Joint[]
  releaseOnly: boolean
  toggleReleaseOnly: () => void
  disabled: boolean
  onDispatch: (key: number, pct: number) => void
  onDispatchAll: (targetPct: number[]) => void
  radOfPct: (pct: number, joint: number) => string
  /** 按住行内 ± 超过延迟后：开始连续点动。缺省时按住不会产生运动。 */
  onJogStart?: (key: number, sign: 1 | -1) => void
  /** 松开/取消：停止连续点动。 */
  onJogEnd?: () => void
}) {
  const { t } = useTranslation('solo')
  // “松手即下发”关闭时，各关节滑条调整后的暂存值（以关节 key 为索引）
  const [staged, setStaged] = useState<Record<number, number>>({})

  // 切回“松手即下发”时丢弃尚未发送的暂存值，避免界面显示与实际姿态不一致
  useEffect(() => {
    if (releaseOnly) setStaged({})
  }, [releaseOnly])

  const stage = (key: number, pct: number) =>
    setStaged((prev) => {
      const next = { ...prev, [key]: pct }
      const current = joints.find((j) => j.key === key)?.pct
      if (current !== undefined && next[key] === current) delete next[key]
      return next
    })

  // 立即下发某个关节并清掉它的暂存值（松手即下发模式直接走这里）
  const commit = (key: number, pct: number) => {
    onDispatch(key, pct)
    setStaged((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const sendAll = () => {
    // 以当前姿态为基准，覆盖所有暂存值，合成完整目标后只发一次 movej
    const base = joints.map((j) => j.pct)
    const entries = Object.entries(staged)
    const target = base.map((v, i) => (entries.length ? (staged[i] ?? v) : v))
    onDispatchAll(target)
    setStaged({})
  }

  // 切模式/离开页面时，按钮可能收不到 pointerup；在这里兜底停止连续点动。
  const onJogEndRef = useRef(onJogEnd)
  onJogEndRef.current = onJogEnd
  useEffect(() => () => onJogEndRef.current?.(), [])

  return (
    /* 内容高度：不吃掉中列剩余高度，下面的面板（关节模式示教轨迹 / 笛卡尔模式
       路点列表）吃掉剩余空间；关节行保持紧凑，不再被拉出大段空隙。 */
    <Card className="flex-none gap-2.5 rounded-[0.875rem] px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-[0.5625rem]">
          <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
            <SlidersHorizontal className="size-4 text-primary" />
            {t('jointSpace.title')}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-[0.5625rem]">
          {/* “松手即下发”开启时没有统一下发的意义，但按钮仍然留在原位（只置灰不隐藏）：
              隐藏会让标题行随勾选状态抖动，操作员也会找不到刚才点过的那个按钮。 */}
          <Button
            type="button"
            size="sm"
            onClick={sendAll}
            disabled={releaseOnly}
            title={t('jointSpace.sendTitle')}
            className="h-auto gap-1 rounded-[0.4375rem] px-2.5 py-1 text-[0.78125rem]"
          >
            <Send size="0.75rem" />
            {t('jointSpace.send')}
          </Button>
          <button
            type="button"
            onClick={toggleReleaseOnly}
            title={t('jointSpace.releaseOnlyTitle')}
            className="flex items-center gap-[0.4375rem] text-[0.78125rem] text-ink-soft transition-opacity hover:opacity-80"
          >
            <span
              className={cn(
                'inline-flex size-[0.9375rem] items-center justify-center rounded text-chip-fg transition-colors',
                releaseOnly ? 'bg-ink-muted' : 'bg-line-strong',
              )}
            >
              {releaseOnly ? <Check size="0.625rem" /> : <X size="0.625rem" />}
            </span>
            {t('jointSpace.releaseOnly')}
          </button>
        </div>
      </div>
      {/* 行内 ± 同时承担“单击 1%”和“按住连续”：说明放在这里，不再单独占一块点动区。 */}
      {onJogStart ? (
        <div className="text-[0.6875rem] text-muted-foreground">
          {t(releaseOnly ? 'jointSpace.jogHint' : 'jointSpace.jogHintStaged')}
        </div>
      ) : null}
      <div className="flex flex-col gap-0.5">
        {joints.map((j) => (
          <JointRow
            key={j.key}
            joint={j}
            releaseOnly={releaseOnly}
            disabled={disabled}
            staged={staged[j.key] ?? null}
            onStage={(pct) => stage(j.key, pct)}
            onCommit={(pct) => commit(j.key, pct)}
            radOfPct={radOfPct}
            onJogStart={onJogStart}
            onJogEnd={onJogEnd}
          />
        ))}
      </div>
    </Card>
  )
}

function JointRow({
  joint,
  releaseOnly,
  disabled,
  staged,
  onStage,
  onCommit,
  radOfPct,
  onJogStart,
  onJogEnd,
}: {
  joint: Joint
  releaseOnly: boolean
  disabled: boolean
  staged: number | null
  onStage: (pct: number) => void
  onCommit: (pct: number) => void
  radOfPct: (pct: number, joint: number) => string
  onJogStart?: (key: number, sign: 1 | -1) => void
  onJogEnd?: () => void
}) {
  // “松手即下发”开启时拖动/步进直接下发；关闭时数值先暂存，等待右上角“发送”统一下发
  const shown = staged ?? joint.pct

  return (
    <div className="flex items-center gap-[0.5625rem] border-b border-line-soft py-[0.3125rem]">
      <div title={joint.dotTitle} className="flex w-[4.125rem] flex-none items-center gap-[0.4375rem]">
        <div className="size-[0.4375rem] flex-none rounded-full" style={{ background: joint.dot, boxShadow: joint.dotRing }} />
        <div className="text-[0.8125rem] font-semibold text-ink-strong">{joint.name}</div>
      </div>
      <JointStepButton
        joint={joint}
        sign={-1}
        disabled={disabled}
        releaseOnly={releaseOnly}
        shown={shown}
        onStage={onStage}
        onCommit={onCommit}
        onJogStart={onJogStart}
        onJogEnd={onJogEnd}
      />
      <Slider
        value={[shown]}
        disabled={disabled}
        onValueChange={([v]) => onStage(v)}
        onValueCommit={([v]) => (releaseOnly ? onCommit(v) : onStage(v))}
        className="flex-1"
      />
      <JointStepButton
        joint={joint}
        sign={1}
        disabled={disabled}
        releaseOnly={releaseOnly}
        shown={shown}
        onStage={onStage}
        onCommit={onCommit}
        onJogStart={onJogStart}
        onJogEnd={onJogEnd}
      />
      {/* 百分比读数：滑条量程是软限位，弧度只说明"现在在哪"，百分比说明"还差多少" */}
      <div className="w-[2.5rem] flex-none text-right font-mono text-[0.75rem] text-muted-foreground">
        {Math.round(shown)}%
      </div>
      <div className="w-[4.5rem] rounded-[0.4375rem] border bg-muted/40 px-2 py-1 text-right font-mono text-[0.8125rem] text-foreground">
        {radOfPct(shown, joint.key)}
      </div>
    </div>
  )
}

/**
 * 行内关节方向按钮：单击走原来的 1% 步进；按住超过 300 ms 后连续。
 *
 * - 松手即下发：进入连续点动（0.5%/120 ms，速度封顶 10%），松开停止；
 * - 暂存模式：按同样节拍快速调整暂存值，点「发送」前不产生任何运动。
 *
 * 两种模式共用一颗按钮，差异由面板上可见的「松手即下发」决定，而不是隐藏手势：
 * 单击始终等于原来的 1%，按住只是把同一方向的调整连续化。
 */
function JointStepButton({
  joint,
  sign,
  disabled,
  releaseOnly,
  shown,
  onStage,
  onCommit,
  onJogStart,
  onJogEnd,
}: {
  joint: Joint
  sign: 1 | -1
  disabled: boolean
  releaseOnly: boolean
  shown: number
  onStage: (pct: number) => void
  onCommit: (pct: number) => void
  onJogStart?: (key: number, sign: 1 | -1) => void
  onJogEnd?: () => void
}) {
  const { t } = useTranslation('solo')
  const label = `J${joint.key + 1}`
  const shownRef = useRef(shown)
  shownRef.current = shown

  const holding = useRef(false)
  const jogging = useRef(false)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeatTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  // 回调可能因父级重渲染而变化：定时器与 blur 监听必须读到最新的一版。
  const onJogStartRef = useRef(onJogStart)
  onJogStartRef.current = onJogStart
  const onJogEndRef = useRef(onJogEnd)
  onJogEndRef.current = onJogEnd

  const clearTimers = useCallback(() => {
    if (holdTimer.current !== null) {
      clearTimeout(holdTimer.current)
      holdTimer.current = null
    }
    if (repeatTimer.current !== null) {
      clearInterval(repeatTimer.current)
      repeatTimer.current = null
    }
  }, [])

  const stopRef = useRef<() => void>(() => {})
  const onWindowBlur = useRef(() => stopRef.current())

  const stop = useCallback(() => {
    if (!holding.current) return
    holding.current = false
    clearTimers()
    window.removeEventListener('blur', onWindowBlur.current)
    if (jogging.current) {
      jogging.current = false
      onJogEndRef.current?.()
    }
  }, [clearTimers])
  stopRef.current = stop

  /** 走一步 1%；到达量程端点时返回 false（连续循环据此停下）。 */
  const step = useCallback((): boolean => {
    const current = shownRef.current
    const next = Math.min(100, Math.max(0, current + sign))
    if (next === current) return false
    shownRef.current = next
    if (releaseOnly) onCommit(next)
    else onStage(next)
    return true
  }, [sign, releaseOnly, onCommit, onStage])

  const startHold = () => {
    holdTimer.current = null
    if (!holding.current) return
    if (releaseOnly) {
      if (!onJogStartRef.current) return
      jogging.current = true
      onJogStartRef.current(joint.key, sign)
      return
    }
    // 暂存模式：按住只把目标值快速往同方向推，不碰机械臂。
    repeatTimer.current = setInterval(() => {
      if (!step()) stop()
    }, JOINT_JOG_INTERVAL_MS)
  }

  const begin = (e: PointerEvent<HTMLButtonElement>) => {
    if (disabled) return
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // jsdom / 旧浏览器没有 pointer capture；松开仍由 pointerup/cancel 兜住。
    }
    holding.current = true
    window.addEventListener('blur', onWindowBlur.current)
    step()
    holdTimer.current = setTimeout(startHold, HOLD_DELAY_MS)
  }

  // 键盘触发没有 pointer 事件：click 的 detail 为 0 时按单击处理。
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (e.detail === 0) step()
  }

  // 禁用或切换「松手即下发」时，按住状态立即作废。
  useEffect(() => {
    stopRef.current()
  }, [disabled, releaseOnly])

  // 卸载兜底：清掉定时器、block 监听，并释放可能仍在进行的点动。
  useEffect(
    () => () => {
      holding.current = false
      clearTimers()
      window.removeEventListener('blur', onWindowBlur.current)
      if (jogging.current) {
        jogging.current = false
        onJogEndRef.current?.()
      }
    },
    [clearTimers],
  )

  return (
    <Button
      type="button"
      variant="outline"
      disabled={disabled}
      size="icon"
      aria-label={t(sign === 1 ? 'jointSpace.jogPlus' : 'jointSpace.jogMinus', { joint: label })}
      title={t(sign === 1 ? 'jointSpace.jogPlus' : 'jointSpace.jogMinus', { joint: joint.name })}
      onPointerDown={begin}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onContextMenu={(e) => e.preventDefault()}
      onClick={onClick}
      style={{ touchAction: 'none' }}
      className="size-[1.375rem] rounded-md text-[0.8125rem] text-muted-foreground disabled:opacity-100"
    >
      {sign === 1 ? '+' : '−'}
    </Button>
  )
}
