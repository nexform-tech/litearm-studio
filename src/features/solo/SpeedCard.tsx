import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'

/** 表格 R-MP-02 的额定关节速度；J1–J4 与 J5–J7 分两档。 */
const RATED_J1_J4_DEG_S = 180
const RATED_J5_J7_DEG_S = 225

const formatDeg = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1))

const SPEED_HOLD_DELAY_MS = 350
const SPEED_REPEAT_INTERVAL_MS = 70

/**
 * 速度步进按钮：单击调整 1%；按住超过 350 ms 后每 70 ms 连续调整，直到量程端点或松手。
 * 与 JointSpacePanel 的 JointStepButton 同一套 pointer 交互：pointerdown 立即走一步，
 * 原生 click（detail > 0）不再重复步进，只有键盘触发的 click（detail === 0）单独步进。
 */
function SpeedStepButton({
  sign,
  label,
  title,
  step,
}: {
  sign: 1 | -1
  label: string
  title: string
  step: () => boolean
}) {
  const stepRef = useRef(step)
  stepRef.current = step

  const holding = useRef(false)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeatTimer = useRef<ReturnType<typeof setInterval> | null>(null)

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
  }, [clearTimers])
  stopRef.current = stop

  const begin = (e: PointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // jsdom / 旧浏览器没有 pointer capture；松开仍由 pointerup/cancel 兜住。
    }
    if (holding.current) stop()
    if (!stepRef.current()) return
    holding.current = true
    window.addEventListener('blur', onWindowBlur.current)
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null
      if (!holding.current) return
      repeatTimer.current = setInterval(() => {
        if (!stepRef.current()) stopRef.current()
      }, SPEED_REPEAT_INTERVAL_MS)
    }, SPEED_HOLD_DELAY_MS)
  }

  // 键盘触发没有 pointer 事件：click 的 detail 为 0 时按单击处理。
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (e.detail === 0) stepRef.current()
  }

  // 卸载兜底：清掉定时器与 blur 监听。
  useEffect(
    () => () => {
      holding.current = false
      clearTimers()
      window.removeEventListener('blur', onWindowBlur.current)
    },
    [clearTimers],
  )

  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      onPointerDown={begin}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onContextMenu={(e) => e.preventDefault()}
      onClick={onClick}
      style={{ touchAction: 'none', userSelect: 'none' }}
      className="h-7 w-7 cursor-pointer text-[0.9375rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground"
    >
      {sign === 1 ? '+' : '−'}
    </button>
  )
}

/**
 * 速度卡片 —— 与关节 / 笛卡尔模式切换并排的独立卡片：滑条 + 步进器，以及按
 * J1–J4 / J5–J7 额定值换算的角速度与 °/s 反填（issue #272）。
 */
export function SpeedCard({ speed, setSpeed }: { speed: number; setSpeed: (v: number) => void }) {
  const { t } = useTranslation('solo')

  // 速度滑条只接受 (0,1]：0% 会被服务端拒绝，所以步进器把下限钳在 1。
  // 用 ref 记住最新速度：连续步进的多次 setSpeed 在同一轮渲染前也不会读到旧值。
  const speedRef = useRef(speed)
  speedRef.current = speed
  const nudge = (delta: number): boolean => {
    const current = speedRef.current
    const next = Math.min(100, Math.max(1, current + delta))
    if (next === current) return false
    speedRef.current = next
    setSpeed(next)
    return true
  }

  // 百分比是单条运动的倍率；这里把它换算成 J1–J4 / J5–J7 的额定角速度。
  // 输入框以 J1–J4 的 180°/s 为基准（最保守的一档），失焦/回车才提交，避免输入
  // “180” 的过程中每敲一个数字就下发一次速度。
  const j14 = (speed / 100) * RATED_J1_J4_DEG_S
  const j57 = (speed / 100) * RATED_J5_J7_DEG_S
  const [degDraft, setDegDraft] = useState<string | null>(null)
  const shownDeg = degDraft ?? formatDeg(j14)

  const commitDeg = () => {
    if (degDraft == null) return
    const draft = degDraft.trim()
    setDegDraft(null)
    // 空串/纯空白视为取消，恢复当前速度的换算值；`Number('') === 0` 会把
    // 清空输入框后失焦误当成输入 0，把速度钳到 1%（PR #279 review）。
    if (draft === '') return
    const raw = Number(draft)
    if (!Number.isFinite(raw)) return
    const pct = Math.min(100, Math.max(1, Math.round((raw / RATED_J1_J4_DEG_S) * 100)))
    setSpeed(pct)
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 rounded-[0.875rem] border border-line bg-card px-3 py-2">
      <div className="flex items-center gap-[0.5rem]">
        <div
          className="flex-none text-[0.8125rem] font-semibold text-ink-strong"
          title={t('controlBar.speedHint')}
        >
          {t('controlBar.speed')}
        </div>
        <Slider
          value={[speed]}
          min={1}
          max={100}
          onValueChange={([v]) => setSpeed(v)}
          className="min-w-0 flex-1"
        />
        <div className="flex flex-none items-center overflow-hidden rounded-[0.5625rem] border border-line-strong">
          <SpeedStepButton
            sign={-1}
            label={t('controlBar.speedDown')}
            title={t('controlBar.speedDown')}
            step={() => nudge(-1)}
          />
          <div className="w-[3rem] text-center font-mono text-[0.8125rem] font-bold text-foreground">
            {speed}%
          </div>
          <SpeedStepButton
            sign={1}
            label={t('controlBar.speedUp')}
            title={t('controlBar.speedUp')}
            step={() => nudge(1)}
          />
        </div>
      </div>

      {/* 把倍率换算成具体角速度，并允许按 J1–J4 的 °/s 反填。 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="text-[0.6875rem] leading-tight text-muted-foreground"
          title={t('controlBar.speedHint')}
        >
          {t('controlBar.speedRated', { j14: formatDeg(j14), j57: formatDeg(j57) })}
        </span>
        <div className="ml-auto flex flex-none items-center gap-1">
          <Input
            type="number"
            inputMode="decimal"
            min={1.8}
            max={180}
            step={1.8}
            value={shownDeg}
            aria-label={t('controlBar.speedUnit')}
            title={t('controlBar.speedUnitTitle')}
            onChange={(e) => setDegDraft(e.target.value)}
            onBlur={commitDeg}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                setDegDraft(null)
              }
            }}
            className="h-7 w-[4.5rem] font-mono text-[0.75rem]"
          />
          <span className="text-[0.6875rem] text-muted-foreground">°/s</span>
        </div>
      </div>
    </div>
  )
}
