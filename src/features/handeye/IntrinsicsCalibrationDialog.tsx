import { useEffect, useState } from 'react'
import type { TFunction } from 'i18next'
import { RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { handeyeClient } from '@/lib/handeye/client'
import type {
  HandeyeCamera,
  HandeyeCameraStatus,
  HandeyeQuality,
  HandeyeState,
} from '@/lib/handeye/client'
import { useHandeye } from './useHandeye'

const MIN_CORNERS = 8
const MIN_VIEWS = 5
const RECOMMENDED_VIEWS = 12
const FPS_OPTIONS = [30, 15, 6]

function cameraKey(camera: HandeyeCamera): string {
  return JSON.stringify([camera.backend, camera.path])
}

function sizeKey(size: { width: number; height: number }): string {
  return `${size.width}x${size.height}`
}

function fmt(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—'
}

function fmtCoef(value: number): string {
  return Number.isFinite(value) ? Number(value.toPrecision(5)).toString() : '—'
}

function qualityVariant(quality: HandeyeQuality): 'success' | 'outline' | 'destructive' {
  if (quality === 'excellent' || quality === 'good') return 'success'
  if (quality === 'usable') return 'outline'
  return 'destructive'
}

export function IntrinsicsCalibrationDialog({
  t,
  state,
  vm,
  onClose,
}: {
  t: TFunction
  state: HandeyeState
  vm: ReturnType<typeof useHandeye>
  onClose: () => void
}) {
  const [status, setStatus] = useState<HandeyeCameraStatus | null>(null)
  const [cameraSel, setCameraSel] = useState('')
  const [sizeSel, setSizeSel] = useState('')
  const [fps, setFps] = useState(30)
  const [fixK3, setFixK3] = useState(true)
  const [frameTick, setFrameTick] = useState(0)
  const [viewTick, setViewTick] = useState(0)
  const [ready, setReady] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)

  useEffect(() => {
    let cancelled = false
    handeyeClient
      .resetIntrinsicsCalibration()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setReady(true)
      })
    return () => {
      cancelled = true
      void handeyeClient.resetIntrinsicsCalibration().catch(() => {})
    }
  }, [])

  const scan = vm.cameras
  const refreshCameras = vm.refreshCameras
  useEffect(() => {
    if (scan === null) void refreshCameras()
  }, [scan, refreshCameras])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const next = await handeyeClient.cameraStatus()
        if (!cancelled) setStatus(next)
      } catch {
        // keep the last status; the next tick retries
      } finally {
        if (!cancelled) timer = setTimeout(tick, 200)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  const connected = status?.connected === true
  useEffect(() => {
    if (!connected) return
    const timer = setInterval(() => setFrameTick((n) => n + 1), 120)
    return () => clearInterval(timer)
  }, [connected])

  const calibration = state.intrinsicsCalibration
  const views = calibration.views
  const result = calibration.result
  const locked = views.length > 0
  useEffect(() => {
    setViewTick((n) => n + 1)
  }, [views.length, calibration.board])

  const cameras = vm.cameras?.cameras ?? []
  const scanErrors = vm.cameras?.errors ?? []
  const activeCameraKey = cameras.some((camera) => cameraKey(camera) === cameraSel)
    ? cameraSel
    : cameras[0]
      ? cameraKey(cameras[0])
      : ''
  const selectedCamera = cameras.find((camera) => cameraKey(camera) === activeCameraKey) ?? null
  const sizes = selectedCamera?.sizes ?? []
  const preferredSizeKey = selectedCamera?.preferred
    ? sizeKey({ width: selectedCamera.preferred[0], height: selectedCamera.preferred[1] })
    : ''
  const activeSizeKey = sizes.some((size) => sizeKey(size) === sizeSel)
    ? sizeSel
    : sizes.some((size) => sizeKey(size) === preferredSizeKey)
      ? preferredSizeKey
      : sizes[0]
        ? sizeKey(sizes[0])
        : ''
  const selectedSize = sizes.find((size) => sizeKey(size) === activeSizeKey) ?? null
  const editing = ready && !connected && !locked && !vm.busy && !vm.scanning
  const detection = status?.detection ?? null
  const detected = detection?.detected === true && detection.nCorners >= MIN_CORNERS
  const errorText = status?.error ?? ''
  const warningText = status?.camera?.warning ?? ''

  let detectLabel = t('handeye:calibrationDetectWait')
  let detectVariant: 'success' | 'outline' | 'destructive' = 'outline'
  if (connected) {
    if (!detection?.detected) {
      detectLabel = t('handeye:calibrationBoardMissing')
      detectVariant = 'destructive'
    } else if (detection.nCorners < MIN_CORNERS) {
      detectLabel = t('handeye:calibrationBoardTooFew')
      detectVariant = 'destructive'
    } else {
      detectLabel = t('handeye:calibrationBoardUsable')
      detectVariant = 'success'
    }
  }

  let hint = t('handeye:calibrationHintConnect')
  if (connected) {
    if (!detection?.detected) hint = t('handeye:calibrationHintDetect')
    else if (detection.nCorners < MIN_CORNERS) {
      hint = t('handeye:calibrationHintFewCorners', { count: MIN_CORNERS })
    } else if (views.length < MIN_VIEWS) {
      hint = t('handeye:calibrationHintNeedViews')
    } else {
      hint = t('handeye:calibrationHintReady')
    }
  }

  const resultStale = Boolean(result && result.fixK3 !== fixK3)
  const qualityLabel = result ? t(`handeye:quality_${result.quality}`) : ''
  const distortionText = result ? result.distortion.map(fmtCoef).join(' ') : ''
  const worstError =
    result && result.perViewErrors.length > 0 ? Math.max(...result.perViewErrors) : 0

  const refreshStatus = async () => {
    try {
      setStatus(await handeyeClient.cameraStatus())
    } catch {
      // status polling retries
    }
  }

  const handleConnect = async () => {
    if (!selectedCamera || !selectedSize) return
    await vm.startCalibrationCamera({
      backend: selectedCamera.backend,
      path: selectedCamera.path,
      width: selectedSize.width,
      height: selectedSize.height,
      fps,
    })
    await refreshStatus()
  }

  const handleDisconnect = async () => {
    await vm.stopCalibrationCamera()
    await refreshStatus()
  }

  const handleApply = async () => {
    const outcome = await vm.applyIntrinsicsCalibration()
    if (outcome) onClose()
  }

  const requestClose = () => {
    if (vm.busy) return
    if (views.length > 0) {
      setConfirmClose(true)
      return
    }
    onClose()
  }

  if (confirmClose) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) setConfirmClose(false)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('handeye:calibrationExitTitle')}</DialogTitle>
            <DialogDescription>
              {t('handeye:calibrationExitConfirm', { count: views.length })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mx-0 mb-0">
            <Button variant="outline" size="sm" onClick={() => setConfirmClose(false)}>
              {t('handeye:calibrationCancel')}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setConfirmClose(false)
                onClose()
              }}
            >
              {t('handeye:calibrationExit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) requestClose()
      }}
    >
      <DialogContent className="flex max-h-[92vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(78rem,96vw)]">
        <DialogHeader className="flex-none border-b px-4 py-3 pr-10">
          <DialogTitle>{t('handeye:calibrationTitle')}</DialogTitle>
          <DialogDescription>{t('handeye:calibrationDescription')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3 lg:flex-row">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="flex min-h-0 flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={detectVariant}>{detectLabel}</Badge>
                <Badge variant="outline">
                  {detection?.detected
                    ? t('handeye:calibrationCorners', {
                        layout: detection.layoutName,
                        corners: detection.nCorners,
                        total: detection.cornerCount,
                      })
                    : t('handeye:calibrationCornersShort')}
                </Badge>
                <span className="ml-auto flex items-center gap-1.5">
                  <Badge variant="outline">
                    {Math.round(status?.camera?.measuredFps ?? 0)} fps
                  </Badge>
                  {status?.camera ? (
                    <Badge variant="outline">
                      {status.camera.width}×{status.camera.height}
                    </Badge>
                  ) : null}
                </span>
              </div>
              <div className="relative flex min-h-[16rem] flex-1 items-center justify-center overflow-hidden rounded-lg border border-line-soft bg-black/90">
                {connected ? (
                  <img
                    src={`/api/handeye/camera/frame?overlay=1&t=${frameTick}`}
                    alt={t('handeye:calibrationTitle')}
                    className="max-h-[46vh] w-full object-contain"
                  />
                ) : (
                  <span className="p-6 text-center text-sm text-muted-foreground">
                    {t('handeye:calibrationPreviewPlaceholder')}
                  </span>
                )}
              </div>
              {warningText ? <div className="text-xs text-amber-600">{warningText}</div> : null}
              {errorText ? <div className="text-xs text-destructive">{errorText}</div> : null}
            </div>

            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">
                    {t('handeye:calibrationViewsTitle')}
                  </span>
                  <Badge variant="outline">
                    {t('handeye:calibrationViewsCount', { count: views.length })}
                  </Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={views.length === 0 || vm.busy}
                    onClick={() => vm.undoCalibrationView()}
                  >
                    {t('handeye:calibrationUndo')}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={views.length === 0 || vm.busy}
                    onClick={() => setConfirmClear(true)}
                  >
                    {t('handeye:calibrationClear')}
                  </Button>
                </div>
              </div>
              <Progress
                value={(Math.min(views.length, RECOMMENDED_VIEWS) / RECOMMENDED_VIEWS) * 100}
              />
              {confirmClear ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-muted/50 px-3 py-2 text-xs">
                  <span>{t('handeye:calibrationClearConfirm', { count: views.length })}</span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setConfirmClear(false)}
                    >
                      {t('handeye:calibrationCancel')}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={vm.busy}
                      onClick={() => {
                        setConfirmClear(false)
                        vm.clearCalibrationViews()
                      }}
                    >
                      {t('handeye:calibrationClear')}
                    </Button>
                  </div>
                </div>
              ) : null}
              {views.length === 0 ? (
                <div className="flex h-20 items-center justify-center rounded-lg border border-dashed border-line text-xs text-muted-foreground">
                  {t('handeye:calibrationViewsEmpty')}
                </div>
              ) : (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {views.map((view) => (
                    <div
                      key={`${view.index}-${viewTick}`}
                      className="w-24 flex-none rounded-lg border border-line bg-muted/30 p-1 text-center"
                    >
                      <img
                        src={`/api/handeye/intrinsics/view?index=${view.index}&t=${viewTick}`}
                        alt={`#${view.index}`}
                        className="h-14 w-full rounded object-cover"
                      />
                      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
                        {t('handeye:calibrationViewCaption', {
                          index: view.index,
                          corners: view.nCorners,
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex w-full flex-none flex-col gap-3 lg:w-[22rem]">
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{t('handeye:calibrationDevice')}</span>
                {locked ? (
                  <span className="text-[11px] text-muted-foreground">
                    {t('handeye:calibrationLocked')}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t('handeye:calibrationDevice')}
                  className="h-8 min-w-0 flex-1 rounded-md border border-line bg-background px-2 text-xs"
                  value={activeCameraKey}
                  disabled={!editing}
                  onChange={(event) => {
                    setCameraSel(event.target.value)
                    setSizeSel('')
                  }}
                >
                  {cameras.length === 0 ? (
                    <option value="">{vm.scanning ? t('common:loading') : t('handeye:cameraNone')}</option>
                  ) : (
                    cameras.map((camera) => (
                      <option key={cameraKey(camera)} value={cameraKey(camera)}>
                        {camera.name} · {camera.path}
                      </option>
                    ))
                  )}
                </select>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2"
                  disabled={!editing}
                  title={scanErrors.length > 0 ? scanErrors.join('\n') : undefined}
                  onClick={() => void vm.refreshCameras()}
                >
                  <RefreshCw className={cn('size-3.5', vm.scanning && 'animate-spin')} />
                  {t('handeye:refreshCameras')}
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t('handeye:calibrationResolution')}
                  className="h-8 min-w-0 flex-1 rounded-md border border-line bg-background px-2 text-xs tabular-nums"
                  value={activeSizeKey}
                  disabled={!editing || sizes.length === 0}
                  onChange={(event) => setSizeSel(event.target.value)}
                >
                  {sizes.map((size) => (
                    <option key={sizeKey(size)} value={sizeKey(size)}>
                      {size.width} × {size.height}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t('handeye:calibrationFps')}
                  className="h-8 rounded-md border border-line bg-background px-2 text-xs tabular-nums"
                  value={fps}
                  disabled={!editing}
                  onChange={(event) => setFps(Number(event.target.value))}
                >
                  {FPS_OPTIONS.map((value) => (
                    <option key={value} value={value}>
                      {t('handeye:calibrationFpsValue', { fps: value })}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                size="sm"
                variant={connected ? 'outline' : 'default'}
                disabled={
                  !ready ||
                  vm.busy ||
                  locked ||
                  (!connected && (!selectedCamera || !selectedSize))
                }
                onClick={() => void (connected ? handleDisconnect() : handleConnect())}
              >
                {connected
                  ? t('handeye:calibrationDisconnect')
                  : vm.busy
                    ? t('handeye:calibrationConnecting')
                    : t('handeye:calibrationConnect')}
              </Button>
              {scanErrors.length > 0 && cameras.length === 0 ? (
                <div className="text-xs text-muted-foreground">
                  {t('handeye:scanErrorHint')}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {t('handeye:intrinsicsResultTitle')}
                </span>
                <Badge variant={result ? qualityVariant(result.quality) : 'outline'}>
                  {result
                    ? t('handeye:calibrationResultQuality', {
                        quality: qualityLabel,
                        rms: fmt(result.rmsPx, 3),
                      })
                    : t('handeye:calibrationNotSolved')}
                </Badge>
              </div>
              {result ? (
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <div>
                    {t('handeye:calibrationResultSummary', {
                      rms: fmt(result.rmsPx, 3),
                      worst: fmt(worstError, 3),
                    })}
                  </div>
                  <div className="whitespace-pre-wrap font-mono">
                    {`fx ${fmt(result.matrix[0]?.[0] ?? NaN)} · fy ${fmt(result.matrix[1]?.[1] ?? NaN)}\ncx ${fmt(result.matrix[0]?.[2] ?? NaN)} · cy ${fmt(result.matrix[1]?.[2] ?? NaN)}`}
                  </div>
                  <div className="break-all font-mono text-[11px]">
                    {t('handeye:calibrationDistortion', { values: distortionText })}
                  </div>
                  {result.distortionWarning ? (
                    <div className="text-amber-600">
                      {t('handeye:calibrationDistortionWarning')}
                    </div>
                  ) : null}
                  {resultStale ? (
                    <div className="text-amber-600">
                      {t('handeye:calibrationModelChanged')}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  {t('handeye:calibrationResultPending', { count: views.length })}
                </div>
              )}
              <label
                className="flex items-center gap-2 text-xs text-foreground"
                title={t('handeye:calibrationFixK3Hint')}
              >
                <input
                  type="checkbox"
                  checked={fixK3}
                  disabled={vm.busy || views.length === 0}
                  onChange={(event) => setFixK3(event.target.checked)}
                />
                {t('handeye:calibrationFixK3')}
              </label>
              <div className="text-[11px] text-muted-foreground">
                {t('handeye:calibrationNote')}
              </div>
            </div>
          </div>
        </DialogBody>
        <DialogFooter className="mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <div className="min-w-0 flex-1 text-xs text-muted-foreground">{hint}</div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={vm.busy || views.length < MIN_VIEWS}
              onClick={() => vm.solveIntrinsics(fixK3)}
            >
              {t('handeye:calibrationSolve')}
            </Button>
            <Button
              size="sm"
              disabled={vm.busy || !connected || !detected}
              onClick={() => vm.captureCalibrationView()}
            >
              {t('handeye:calibrationCapture')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={vm.busy || !result || resultStale}
              onClick={() => void handleApply()}
            >
              {t('handeye:calibrationApply')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
