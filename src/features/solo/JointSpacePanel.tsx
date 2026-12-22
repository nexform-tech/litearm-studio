import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, X, Send, SlidersHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { HoldStepper } from '@/components/HoldStepper'
import { JOINT_JOG_INTERVAL_MS, JOINT_JOG_SPEED } from './soloUtils'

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
  motionLocked = false,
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
  /** 示教轨迹回放进行中：锁定滑条、步进器与统一下发。 */
  motionLocked?: boolean
}) {
  const { t } = useTranslation('solo')
  const inactive = disabled || motionLocked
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
    if (inactive) return
    onDispatch(key, pct)
    setStaged((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const sendAll = () => {
    if (inactive) return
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
    /* 允许多余高度仍归下面的示教轨迹，但窗口不够高时可以收缩到 10rem，让七行
       关节在自己的列表里滚动，而不是把轨迹列表挤到只剩一两条。 */
    <Card className="flex-[0_1_auto] min-h-[10rem] gap-2 rounded-[0.875rem] px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-[0.5625rem]">
          <div className="flex items-center gap-1.5 text-[1rem] font-semibold text-foreground">
            <SlidersHorizontal className="size-4 text-primary" />
            {t('jointSpace.title')}
          </div>
          <span
            data-testid="joint-jog-cap"
            title={t('jointSpace.jogCapTitle', { pct: Math.round(JOINT_JOG_SPEED * 100) })}
            className="rounded-full border border-line-soft bg-muted px-1.5 py-0.5 font-mono text-[0.75rem] text-muted-foreground"
          >
            {t('jointSpace.jogCap', { pct: Math.round(JOINT_JOG_SPEED * 100) })}
          </span>
          {motionLocked ? (
            <span
              data-testid="joint-motion-locked"
              className="rounded-full border border-info-line bg-info-soft px-1.5 py-0.5 text-[0.75rem] font-medium text-[var(--info)]"
            >
              {t('trajectory.motionLocked')}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-[0.5625rem]">
          {/* “松手即下发”开启时没有统一下发的意义，但按钮仍然留在原位（只置灰不隐藏）：
              隐藏会让标题行随勾选状态抖动，操作员也会找不到刚才点过的那个按钮。 */}
          <Button
            type="button"
            size="sm"
            onClick={sendAll}
            disabled={releaseOnly || motionLocked}
            title={motionLocked ? t('trajectory.motionLocked') : t('jointSpace.sendTitle')}
            className="h-auto gap-1 rounded-[0.4375rem] px-2.5 py-1 text-[0.84375rem]"
          >
            <Send size="0.75rem" />
            {t('jointSpace.send')}
          </Button>
          <button
            type="button"
            onClick={toggleReleaseOnly}
            title={t('jointSpace.releaseOnlyTitle')}
            className="flex items-center gap-[0.4375rem] text-[0.84375rem] text-ink-soft transition-opacity hover:opacity-80"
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
      <div className="flex min-h-0 flex-[1_1_auto] flex-col gap-0.5 overflow-y-auto">
        {joints.map((j) => (
          <JointRow
            key={j.key}
            joint={j}
            releaseOnly={releaseOnly}
            disabled={inactive}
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
  const { t } = useTranslation('solo')
  // “松手即下发”开启时拖动/步进直接下发；关闭时数值先暂存，等待右上角“发送”统一下发
  const shown = staged ?? joint.pct
  const label = `J${joint.key + 1}`
  // 连续步进的多个定时器回调可能在同一次渲染前触发：像原实现一样在 ref 里
  // 先推进目标值，保证每一拍都基于上一拍的结果累加。
  const shownRef = useRef(shown)
  shownRef.current = shown

  /** 单击走原来的 1% 步进；到达量程端点返回 false，让长按循环停下。 */
  const step = (sign: 1 | -1): boolean => {
    const current = shownRef.current
    const next = Math.min(100, Math.max(0, current + sign))
    if (next === current) return false
    shownRef.current = next
    if (releaseOnly) onCommit(next)
    else onStage(next)
    return true
  }

  return (
    <div className="flex items-center gap-[0.5625rem] border-b border-line-soft py-[0.125rem]">
      <div title={joint.dotTitle} className="flex w-[4.125rem] flex-none items-center gap-[0.4375rem]">
        <div className="size-[0.4375rem] flex-none rounded-full" style={{ background: joint.dot, boxShadow: joint.dotRing }} />
        <div className="text-[0.875rem] font-semibold text-ink-strong">{joint.name}</div>
      </div>
      <Slider
        value={[shown]}
        disabled={disabled}
        onValueChange={([v]) => onStage(v)}
        onValueCommit={([v]) => (releaseOnly ? onCommit(v) : onStage(v))}
        className="min-w-0 flex-1"
      />
      {/* 与速度卡片同款步进器：− [百分比] +；单击 1%，按住连续。
          松手即下发时按住超过延迟后改为连续点动（0.3%/120 ms，速度封顶 10%）；
          暂存模式按同样节拍快速调整暂存值，点「发送」前不产生任何运动。 */}
      <HoldStepper
        value={`${Math.round(shown)}%`}
        minusLabel={t('jointSpace.jogMinus', { joint: label })}
        plusLabel={t('jointSpace.jogPlus', { joint: label })}
        minusTitle={t('jointSpace.jogMinus', { joint: joint.name })}
        plusTitle={t('jointSpace.jogPlus', { joint: joint.name })}
        disabled={disabled}
        onStep={step}
        holdDelayMs={HOLD_DELAY_MS}
        repeatIntervalMs={JOINT_JOG_INTERVAL_MS}
        repeatOnHold={!releaseOnly}
        onHoldStart={
          releaseOnly && onJogStart ? (sign) => onJogStart(joint.key, sign) : undefined
        }
        onHoldEnd={releaseOnly ? onJogEnd : undefined}
      />
      <div className="w-[4.5rem] flex-none rounded-[0.4375rem] border bg-muted/40 px-2 py-0.5 text-right font-mono text-[0.875rem] text-foreground">
        {radOfPct(shown, joint.key)}
      </div>
    </div>
  )
}
