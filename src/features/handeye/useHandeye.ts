import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import i18n from '@/i18n'
import { formatArmError } from '@/lib/arm/errors'
import { exportFile } from '@/lib/export'
import { handeyeClient } from '@/lib/handeye/client'
import type { HandeyeCameraScan, HandeyeMode } from '@/lib/handeye/client'
import { pickDirectoryThroughDaemon, pickFileThroughDaemon } from '@/lib/pickFile'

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
  const [cameras, setCameras] = useState<HandeyeCameraScan | null>(null)
  const [scanning, setScanning] = useState(false)

  const refreshCameras = useCallback(async (): Promise<void> => {
    setScanning(true)
    try {
      setCameras(await handeyeClient.scanCameras())
    } catch (err) {
      setCameras({ cameras: [], errors: [describeError(err)] })
    } finally {
      setScanning(false)
    }
  }, [])

  useEffect(() => {
    if (handeyeClient.socket.open) void handeyeClient.refresh().catch(() => {})
  }, [])

  useEffect(() => {
    if (!handeyeClient.socket.open || cameras !== null || scanning) return
    void refreshCameras()
  }, [state, cameras, scanning, refreshCameras])

  const run = useCallback(async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true)
    try {
      await fn()
      return true
    } catch (err) {
      toast.error(describeError(err), { id: 'handeye-action-error' })
      return false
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

  const redetect = useCallback(() => {
    void run(() => handeyeClient.redetect())
  }, [run])

  const enableAll = useCallback(() => {
    void run(() => handeyeClient.exclude([]))
  }, [run])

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

  const applyCameraIntrinsics = useCallback(
    (params: { backend: string; path: string; width: number; height: number }) => {
      void run(() => handeyeClient.useCameraIntrinsics(params))
    },
    [run],
  )

  const importIntrinsics = useCallback(async () => {
    const outcome = await pickFileThroughDaemon(undefined, 'data')
    if (outcome.kind === 'picked') {
      await run(() => handeyeClient.importIntrinsics(outcome.path))
    } else if (outcome.kind === 'failed') {
      toast.error(outcome.detail, { id: 'handeye-import-failed' })
    } else if (outcome.kind === 'unavailable') {
      toast.warning(i18n.t('handeye:noWindowFile'), { id: 'handeye-no-window' })
    }
  }, [run])

  const startCalibrationCamera = useCallback(
    async (params: { backend: string; path: string; width: number; height: number; fps: number }) => {
      await run(() => handeyeClient.cameraStart(params))
    },
    [run],
  )

  const stopCalibrationCamera = useCallback(async () => {
    await run(() => handeyeClient.cameraStop())
  }, [run])

  const captureCalibrationView = useCallback(() => {
    void run(() => handeyeClient.captureCalibrationView())
  }, [run])

  const undoCalibrationView = useCallback(() => {
    void run(() => handeyeClient.undoCalibrationView())
  }, [run])

  const clearCalibrationViews = useCallback(() => {
    void run(() => handeyeClient.clearCalibrationViews())
  }, [run])

  const solveIntrinsics = useCallback(
    (fixK3: boolean) => {
      void run(() => handeyeClient.solveIntrinsics(fixK3))
    },
    [run],
  )

  const applyIntrinsicsCalibration = useCallback(async (): Promise<{
    path: string
    applied: boolean
    warning: string | null
  } | null> => {
    setBusy(true)
    try {
      const outcome = await handeyeClient.applyIntrinsicsCalibration()
      if (outcome.applied) {
        toast.success(i18n.t('handeye:intrinsicsApplied', { path: outcome.path }), {
          id: 'handeye-calibration',
        })
      } else {
        toast.warning(
          i18n.t('handeye:intrinsicsSavedNotApplied', {
            path: outcome.path,
            warning: outcome.warning ?? '',
          }),
          { id: 'handeye-calibration' },
        )
      }
      return outcome
    } catch (err) {
      toast.error(describeError(err), { id: 'handeye-calibration-error' })
      return null
    } finally {
      setBusy(false)
    }
  }, [])

  const startCaptureCamera = useCallback(
    async (params: { backend: string; path: string; width: number; height: number; fps: number }) => {
      await run(() => handeyeClient.captureStart(params))
    },
    [run],
  )

  const capturePose = useCallback((pose: number[]) => {
    void handeyeClient.capturePose(pose).catch(() => {})
  }, [])

  const captureTake = useCallback(
    (pose: number[]) => {
      void run(() => handeyeClient.captureTake(pose))
    },
    [run],
  )

  const captureUndo = useCallback(() => {
    void run(() => handeyeClient.captureUndo())
  }, [run])

  const captureFinish = useCallback(async (): Promise<boolean> => {
    return run(() => handeyeClient.captureFinish())
  }, [run])

  const downloadBoard = useCallback(async () => {
    try {
      const response = await fetch('/api/handeye/board/pdf')
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const outcome = await exportFile(await response.blob(), 'ChArUco_A4_7x5.pdf')
      if (outcome.kind === 'saved' || outcome.kind === 'browser') {
        toast.success(i18n.t('handeye:boardPdfSaved'), { id: 'handeye-board-pdf' })
      } else if (outcome.kind === 'failed') {
        toast.error(outcome.detail, { id: 'handeye-board-pdf' })
      }
    } catch (err) {
      toast.error(String((err as Error)?.message ?? err), { id: 'handeye-board-pdf' })
    }
  }, [])

  return {
    state,
    busy,
    cameras,
    scanning,
    refreshCameras,
    applyCameraIntrinsics,
    importIntrinsics,
    startCalibrationCamera,
    stopCalibrationCamera,
    captureCalibrationView,
    undoCalibrationView,
    clearCalibrationViews,
    solveIntrinsics,
    applyIntrinsicsCalibration,
    startCaptureCamera,
    capturePose,
    captureTake,
    captureUndo,
    captureFinish,
    downloadBoard,
    setMode,
    loadDemo,
    importDataset,
    setThresholds,
    toggleView,
    redetect,
    enableAll,
    solve,
    selectMethod,
    exportResult,
  }
}
