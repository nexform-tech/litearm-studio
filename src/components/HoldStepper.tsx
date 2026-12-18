import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'
import { cn } from '@/lib/utils'

export type HoldStepperProps = {
  /** Text shown between the − and + buttons (e.g. "50%"). */
  value: ReactNode
  minusLabel: string
  plusLabel: string
  minusTitle?: string
  plusTitle?: string
  disabled?: boolean
  /** Step once. Return false when a limit is reached so a held repeat stops. */
  onStep: (sign: 1 | -1) => boolean | void
  holdDelayMs?: number
  repeatIntervalMs?: number
  /**
   * When provided, holding past the delay calls this once instead of repeating `onStep`;
   * releasing calls `onHoldEnd`. Used by the joint buttons in send-on-release mode
   * (continuous backend jog rather than repeated local steps).
   */
  onHoldStart?: (sign: 1 | -1) => void
  onHoldEnd?: () => void
  /** Set false to suppress repeating `onStep` while held when no `onHoldStart` is given. */
  repeatOnHold?: boolean
  className?: string
  valueClassName?: string
  buttonClassName?: string
}

/**
 * Bordered `−  value  +` stepper with press-and-hold repeat, shared by the speed card and
 * the joint rows so both controls look and behave the same.
 *
 * Pointer interaction: pointerdown steps once immediately; after `holdDelayMs` it either
 * calls `onHoldStart` or repeats `onStep` every `repeatIntervalMs` until the step returns
 * false or the pointer is released. A native click after a pointer interaction (detail > 0)
 * is ignored so it never double-steps; keyboard activation (detail === 0) steps once.
 */
export function HoldStepper({
  value,
  minusLabel,
  plusLabel,
  minusTitle,
  plusTitle,
  disabled = false,
  onStep,
  holdDelayMs = 350,
  repeatIntervalMs = 70,
  onHoldStart,
  onHoldEnd,
  repeatOnHold = true,
  className,
  valueClassName,
  buttonClassName,
}: HoldStepperProps) {
  const onStepRef = useRef(onStep)
  onStepRef.current = onStep
  const onHoldStartRef = useRef(onHoldStart)
  onHoldStartRef.current = onHoldStart
  const onHoldEndRef = useRef(onHoldEnd)
  onHoldEndRef.current = onHoldEnd
  const repeatOnHoldRef = useRef(repeatOnHold)
  repeatOnHoldRef.current = repeatOnHold
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled

  const holding = useRef(false)
  const holdActive = useRef(false)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const repeatTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  // 触摸产生的模拟鼠标事件要忽略，避免一次触摸走两步。
  const lastTouchRef = useRef(0)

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

  const stop = useCallback(() => {
    if (!holding.current) return
    holding.current = false
    clearTimers()
    // 松开事件挂在 window 上：指针移出按钮、鼠标在窗外松开、失焦都能可靠结束。
    window.removeEventListener('mouseup', stopRef.current)
    window.removeEventListener('touchend', stopRef.current)
    window.removeEventListener('touchcancel', stopRef.current)
    window.removeEventListener('blur', stopRef.current)
    if (holdActive.current) {
      holdActive.current = false
      onHoldEndRef.current?.()
    }
  }, [clearTimers])
  stopRef.current = stop

  const step = useCallback((sign: 1 | -1): boolean => onStepRef.current(sign) !== false, [])

  /**
   * 用 mouse / touch 事件而不是 Pointer Events 启动长按：打包后的桌面壳与部分
   * 浏览器内核下 pointerdown 后的捕获/取消行为不稳定，会让长按在第一步之后
   * 被提前结束；mouse/touch 事件在所有目标环境里都可靠。
   */
  const beginHold = (sign: 1 | -1) => {
    if (disabledRef.current) return
    if (holding.current) stop()
    const changed = step(sign)
    // Custom hold (continuous jog) still starts at the clamp; a repeat hold does not.
    if (!changed && !onHoldStartRef.current) return
    holding.current = true
    window.addEventListener('mouseup', stop)
    window.addEventListener('touchend', stop)
    window.addEventListener('touchcancel', stop)
    window.addEventListener('blur', stop)
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null
      if (!holding.current) return
      if (onHoldStartRef.current) {
        holdActive.current = true
        onHoldStartRef.current(sign)
        return
      }
      if (!repeatOnHoldRef.current) return
      repeatTimer.current = setInterval(() => {
        if (!step(sign)) stopRef.current()
      }, repeatIntervalMs)
    }, holdDelayMs)
  }

  const onMouseDown = (sign: 1 | -1) => (e: MouseEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    if (Date.now() - lastTouchRef.current < 700) return
    e.preventDefault()
    beginHold(sign)
  }

  const onTouchStart = (sign: 1 | -1) => (_e: TouchEvent<HTMLButtonElement>) => {
    if (disabledRef.current) return
    lastTouchRef.current = Date.now()
    // React 在根节点上把 touchstart 挂成 passive，不能 preventDefault；
    // 滚动/选中由按钮上的 touchAction: none 与 userSelect: none 挡住。
    beginHold(sign)
  }

  // 键盘触发没有 pointer 事件：click 的 detail 为 0 时按单击处理。
  const onClick = (sign: 1 | -1) => (e: MouseEvent<HTMLButtonElement>) => {
    if (disabledRef.current) return
    if (e.detail === 0) step(sign)
  }

  // 禁用时立即作废按住状态。
  useEffect(() => {
    if (disabled) stop()
  }, [disabled, stop])

  // 卸载兜底：清掉定时器、window 监听，并结束可能仍在进行的按住动作。
  useEffect(() => () => stopRef.current(), [])

  const buttonClass = cn(
    'h-7 w-7 cursor-pointer text-[0.9375rem] leading-none text-muted-foreground transition-colors hover:bg-[var(--hover)] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
    buttonClassName,
  )

  return (
    <div
      className={cn(
        'flex flex-none items-center overflow-hidden rounded-[0.5625rem] border border-line-strong',
        className,
      )}
    >
      <button
        type="button"
        disabled={disabled}
        aria-label={minusLabel}
        title={minusTitle}
        onMouseDown={onMouseDown(-1)}
        onTouchStart={onTouchStart(-1)}
        onContextMenu={(e) => e.preventDefault()}
        onClick={onClick(-1)}
        style={{ touchAction: 'none', userSelect: 'none' }}
        className={buttonClass}
      >
        −
      </button>
      <div
        className={cn(
          'w-[3rem] text-center font-mono text-[0.8125rem] font-bold text-foreground',
          valueClassName,
        )}
      >
        {value}
      </div>
      <button
        type="button"
        disabled={disabled}
        aria-label={plusLabel}
        title={plusTitle}
        onMouseDown={onMouseDown(1)}
        onTouchStart={onTouchStart(1)}
        onContextMenu={(e) => e.preventDefault()}
        onClick={onClick(1)}
        style={{ touchAction: 'none', userSelect: 'none' }}
        className={buttonClass}
      >
        +
      </button>
    </div>
  )
}
