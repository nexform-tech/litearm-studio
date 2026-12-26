import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import i18n from '@/i18n'
import {
  armClient,
  firmwareSupportsZeroing,
  useArmConnection,
  useArmState,
  zeroingErrorReason,
  ZEROING_FW_MIN,
  type ZeroingErrorState,
  type ZeroingState,
} from '@/lib/arm'

export type ZeroingPrecondition =
  | { kind: 'notConnected' }
  | { kind: 'sim' }
  | { kind: 'jointCount' }
  | { kind: 'firmwareOld'; current: string; required: string }

/** Translate a CommandError (res.err, with a stable reason) for the toast. */
export function zeroingErrorText(err: unknown): string {
  const reason = zeroingErrorReason(err)
  if (reason) {
    const key = `zeroing:errors.${reason}`
    if (i18n.exists(key)) return i18n.t(key)
  }
  const info = (err as { err?: { msg?: unknown; msgEn?: unknown } } | null)?.err
  if (i18n.language.startsWith('en') && typeof info?.msgEn === 'string' && info.msgEn) {
    return info.msgEn
  }
  if (typeof info?.msg === 'string' && info.msg) return info.msg
  if (err instanceof Error && err.message) return err.message
  return i18n.t('zeroing:errors.failed')
}

/** Translate the error snapshot carried by `zero_state`. */
export function zeroingStateErrorText(error: ZeroingErrorState | null): string {
  if (!error) return ''
  const key = `zeroing:errors.${error.reason}`
  if (i18n.exists(key)) return i18n.t(key)
  if (i18n.language.startsWith('en') && error.messageEn) return error.messageEn
  return error.message || i18n.t('zeroing:errors.failed')
}

const JOG_HEARTBEAT_MS = 180

export function useZeroing() {
  const zeroing: ZeroingState = useSyncExternalStore(
    armClient.subscribeZeroing,
    () => armClient.zeroing,
  )
  const { status, conn } = useArmConnection()
  const armState = useArmState()
  const [pending, setPending] = useState<string | null>(null)
  const pendingRef = useRef(0)

  const connected = status === 'connected'
  const sim = connected && conn?.port === 'fake'
  let precondition: ZeroingPrecondition | null = null
  if (!connected) {
    precondition = { kind: 'notConnected' }
  } else if (sim) {
    precondition = { kind: 'sim' }
  } else if (conn && conn.n !== 7) {
    precondition = { kind: 'jointCount' }
  } else if (!firmwareSupportsZeroing(conn?.firmware)) {
    precondition = {
      kind: 'firmwareOld',
      current: conn?.firmware || '—',
      required: ZEROING_FW_MIN,
    }
  }

  // 运行中的作业独占入口；标零完成后的「保持」状态不是锁 —— 原工具在保持会话里
  // 可以直接接着手动标零、再次自动标零或回零。
  const waitingManual =
    zeroing.active && zeroing.mode === 'manual' && zeroing.manualAxis != null
  const holdingResult =
    zeroing.holding && (zeroing.ok !== null || zeroing.error !== null)
  const locked = (zeroing.active && !waitingManual && !holdingResult) || waitingManual
  const canStart = connected && precondition === null && !locked && pending === null

  const guard = useCallback(
    async (
      label: string,
      fn: () => Promise<unknown>,
      errorKey: string,
      { force = false } = {},
    ) => {
      if (pendingRef.current > 0 && !force) return null
      pendingRef.current += 1
      setPending(label)
      try {
        return await fn()
      } catch (err) {
        toast.error(i18n.t(`zeroing:toast.${errorKey}`, {
          message: zeroingErrorText(err),
        }), { id: `zeroing-${errorKey}` })
        return null
      } finally {
        pendingRef.current = Math.max(0, pendingRef.current - 1)
        if (pendingRef.current === 0) setPending(null)
      }
    },
    [],
  )

  const startAuto = useCallback(
    (axes?: number[], vSeek?: number) =>
      guard('auto', () => armClient.zeroAuto(axes, vSeek), 'startFailed'),
    [guard],
  )
  const startManual = useCallback(
    (axis: number, vSeek?: number) =>
      guard('manual', () => armClient.zeroManualStart(axis, vSeek), 'startFailed'),
    [guard],
  )
  const writeZero = useCallback(
    () => guard('write', () => armClient.zeroManualWrite(), 'writeFailed'),
    [guard],
  )
  const cancelManual = useCallback(
    () => guard('cancel', () => armClient.zeroManualCancel(), 'stopFailed'),
    [guard],
  )
  // Stop stays reachable while another zeroing request is still in flight (e.g.
  // the session is opening): the daemon runs `zero_stop` on its safety executor.
  const stop = useCallback(
    () => guard('stop', () => armClient.zeroStop(), 'stopFailed', { force: true }),
    [guard],
  )
  const home = useCallback(
    (vSeek?: number) => guard('home', () => armClient.zeroHome(vSeek), 'homeFailed'),
    [guard],
  )

  // Hold-to-jog: send the direction immediately and repeat as a heartbeat while
  // held (the library stops after JOG_DEADMAN without one); always send 0 on
  // release/unmount.
  const jogTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const jogDir = useRef(0)
  const jogNotified = useRef(false)
  const clearJogTimer = () => {
    if (jogTimer.current !== null) {
      clearInterval(jogTimer.current)
      jogTimer.current = null
    }
  }
  const sendJog = useCallback((direction: number, notify: boolean) => {
    void armClient.zeroJog(direction).then(
      () => {
        if (direction !== 0) jogNotified.current = false
      },
      (err) => {
        if (notify && direction !== 0 && !jogNotified.current) {
          jogNotified.current = true
          toast.error(i18n.t('zeroing:toast.jogFailed', {
            message: zeroingErrorText(err),
          }), { id: 'zeroing-jogFailed' })
        }
      },
    )
  }, [])
  const jogPress = useCallback((direction: number) => {
    clearJogTimer()
    jogDir.current = direction
    jogNotified.current = false
    sendJog(direction, true)
    jogTimer.current = setInterval(() => {
      if (jogDir.current !== 0) sendJog(jogDir.current, true)
    }, JOG_HEARTBEAT_MS)
  }, [sendJog])
  const jogRelease = useCallback(() => {
    clearJogTimer()
    if (jogDir.current !== 0) {
      jogDir.current = 0
      sendJog(0, false)
    }
  }, [sendJog])
  useEffect(() => () => {
    clearJogTimer()
    if (jogDir.current !== 0) {
      jogDir.current = 0
      void armClient.zeroJog(0).catch(() => {})
    }
  }, [])

  const manualAngle =
    zeroing.manualAxis !== null && armState?.q
      ? armState.q[zeroing.manualAxis - 1] ?? null
      : null

  return {
    zeroing,
    armState,
    conn,
    precondition,
    locked,
    pending,
    canStart,
    manualAngle,
    startAuto,
    startManual,
    writeZero,
    cancelManual,
    stop,
    home,
    jogPress,
    jogRelease,
  }
}
