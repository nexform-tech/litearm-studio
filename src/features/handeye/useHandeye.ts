import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import i18n from '@/i18n'
import { formatArmError } from '@/lib/arm/errors'
import { handeyeClient } from '@/lib/handeye/client'
import type { HandeyeMode } from '@/lib/handeye/client'
import { pickDirectoryThroughDaemon } from '@/lib/pickFile'

function errorInfo(err: unknown): { reason?: string; msg?: string } {
  const info = (err as { err?: { reason?: unknown; msg?: unknown } } | null)?.err
  return {
    reason: typeof info?.reason === 'string' ? info.reason : undefined,
    msg: typeof info?.msg === 'string' ? info.msg : undefined,
  }
}

/** `HandeyeError.reason` 有对应文案就用它 (中英文都走 i18n), 否则退回通用错误格式化。 */
function describeError(err: unknown): string {
  const { reason, msg } = errorInfo(err)
  if (reason && i18n.exists(`handeye:errors.${reason}`)) {
    return i18n.t(`handeye:errors.${reason}`, { message: msg ?? '' })
  }
  return formatArmError(err) || msg || String(err)
}

/** 标定页的视图模型: daemon 快照 + 动作。状态以 `handeye_state` 帧为准。 */
export function useHandeye() {
  const state = useSyncExternalStore(handeyeClient.subscribe, () => handeyeClient.state)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (handeyeClient.socket.open) void handeyeClient.refresh().catch(() => {})
  }, [])

  const run = useCallback(async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      toast.error(describeError(err), { id: 'handeye-action-error' })
    } finally {
      setBusy(false)
    }
  }, [])

  const setMode = useCallback(
    (mode: HandeyeMode) => {
      void run(() => handeyeClient.setMode(mode))
    },
    [run],
  )

  const loadDemo = useCallback(
    (mode: HandeyeMode) => {
      void run(() => handeyeClient.loadDemo(mode))
    },
    [run],
  )

  const importDataset = useCallback(async () => {
    const outcome = await pickDirectoryThroughDaemon()
    if (outcome.kind === 'picked') {
      await run(() => handeyeClient.loadDataset(outcome.path))
    } else if (outcome.kind === 'failed') {
      toast.error(outcome.detail, { id: 'handeye-pick-failed' })
    } else if (outcome.kind === 'unavailable') {
      toast.warning(i18n.t('handeye:noWindow'), { id: 'handeye-no-window' })
    }
  }, [run])

  const setThresholds = useCallback(
    (params: { min_corners?: number; max_reproj_px?: number }) => {
      void run(() => handeyeClient.setThresholds(params))
    },
    [run],
  )

  const toggleView = useCallback(
    (index: number) => {
      const current = handeyeClient.state
      if (!current) return
      const excluded = new Set(
        current.views.filter((v) => v.status === 'excluded').map((v) => v.index),
      )
      if (excluded.has(index)) excluded.delete(index)
      else excluded.add(index)
      void run(() => handeyeClient.exclude([...excluded].sort((a, b) => a - b)))
    },
    [run],
  )

  const solve = useCallback(() => {
    void run(() => handeyeClient.solve())
  }, [run])

  const selectMethod = useCallback(
    (method: string) => {
      void run(() => handeyeClient.selectMethod(method))
    },
    [run],
  )

  const exportResult = useCallback((format: 'json' | 'yaml') => {
    void (async () => {
      setBusy(true)
      try {
        const outcome = await handeyeClient.exportResult(format)
        toast.success(i18n.t('handeye:exportedTo', { path: outcome.path }), { id: 'handeye-export' })
      } catch (err) {
        toast.error(describeError(err), { id: 'handeye-action-error' })
      } finally {
        setBusy(false)
      }
    })()
  }, [])

  return {
    state,
    busy,
    setMode,
    loadDemo,
    importDataset,
    setThresholds,
    toggleView,
    solve,
    selectMethod,
    exportResult,
  }
}
