import { useEffect, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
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
import {
  armClient,
  formatArmError,
  useArmConnection,
  useArmPorts,
  useArmState,
} from '@/lib/arm'
import { handeyeClient } from '@/lib/handeye/client'
import type {
  HandeyeCamera,
  HandeyeCameraStatus,
  HandeyeState,
} from '@/lib/handeye/client'
import { useHandeye } from './useHandeye'

const MIN_CAPTURES = 3
const RECOMMENDED_CAPTURES = 10
const FPS_OPTIONS = [30, 15, 6]

function cameraKey(camera: HandeyeCamera): string {
  return JSON.stringify([camera.backend, camera.path])
}

function sizeKey(size: { width: number; height: number }): string {
  return `${size.width}x${size.height}`
}

function poseText(pose: number[] | null): { pos: string; rpy: string } | null {
  if (!pose || pose.length < 6 || pose.some((v) => !Number.isFinite(v))) return null
  const [x, y, z, rx, ry, rz] = pose
  const deg = 180 / Math.PI
  return {
    pos: `x ${x.toFixed(4)}  y ${y.toFixed(4)}  z ${z.toFixed(4)} m`,
    rpy: `r ${(rx * deg).toFixed(2)}  p ${(ry * deg).toFixed(2)}  y ${(rz * deg).toFixed(2)} °`,
  }
}

type ConfirmKind = 'zeroG' | 'finish' | 'close'

export function CaptureDialog({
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
  const [overlay, setOverlay] = useState(true)
  const [frameTick, setFrameTick] = useState(0)
  const [captureTick, setCaptureTick] = useState(0)
  const [ready, setReady] = useState(false)
  const [robotPort, setRobotPort] = useState('')
  const [pose, setPose] = useState<number[] | null>(null)
  const [poseError, setPoseError] = useState('')
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null)

  const {
    status: armStatus,
    conn: armConn,
    connect: connectArm,
    disconnect: disconnectArm,
  } = useArmConnection()
  const armState = useArmState()
  const { ports, reload: reloadPorts } = useArmPorts()
  const armConnected = armStatus === 'connected'
  const zeroGActive = armState?.state === 'zero_gravity'
  const zeroGRef = useRef(false)
  useEffect(() => {
    zeroGRef.current = zeroGActive
  }, [zeroGActive])

  const capturePose = vm.capturePose
  const scan = vm.cameras
  const refreshCameras = vm.refreshCameras

  useEffect(() => {
    let cancelled = false
    handeyeClient
      .captureReset()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setReady(true)
      })
    return () => {
      cancelled = true
      void handeyeClient.captureReset().catch(() => {})
      if (zeroGRef.current) void armClient.zeroGStop().catch(() => {})
    }
  }, [])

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
        // retry on the next tick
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

  useEffect(() => {
    if (!armConnected) {
      setPose(null)
      setPoseError('')
      return
    }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      try {
        const next = await armClient.getTcpPose()
        if (cancelled) return
        if (Array.isArray(next) && next.length >= 6 && next.every(Number.isFinite)) {
          setPose(next)
          setPoseError('')
          capturePose(next)
        } else {
          setPose(null)
          setPoseError(t('handeye:capturePoseWait'))
        }
      } catch (err) {
        if (!cancelled) {
          setPose(null)
          setPoseError(formatArmError(err) || String(err))
        }
      } finally {
        if (!cancelled) timer = setTimeout(tick, 260)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [armConnected, capturePose, t])

  const capture = state.capture
  const captures = capture?.captures ?? []
  const captureActive = capture?.active === true
  const locked = captures.length > 0
  useEffect(() => {
    setCaptureTick((n) => n + 1)
  }, [captures.length])

  const cameras = scan?.cameras ?? []
  const scanErrors = scan?.errors ?? []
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
  const minCorners = state.thresholds.minCorners
  const maxReproj = state.thresholds.maxReprojPx
  const warningText = status?.camera?.warning || capture?.warning || ''
  const errorText = status?.error ?? ''
  const boardDetected = detection?.detected === true
  const cornersEnough = boardDetected && detection.nCorners >= minCorners
  const reprojOk =
    detection?.reprojPx != null && detection.reprojPx <= maxReproj
  const boardUsable = cornersEnough && reprojOk
  const canCapture =
    ready &&
    captureActive &&
    connected &&
    !warningText &&
    boardUsable &&
    pose !== null &&
    armConnected &&
    !vm.busy

  let detectLabel = t('handeye:calibrationDetectWait')
  let detectVariant: 'success' | 'outline' | 'destructive' = 'outline'
  if (connected) {
    if (!boardDetected) {
      detectLabel = t('handeye:calibrationBoardMissing')
      detectVariant = 'destructive'
    } else if (!cornersEnough) {
      detectLabel = t('handeye:calibrationBoardTooFew')
      detectVariant = 'destructive'
    } else if (!reprojOk) {
      detectLabel = t('handeye:captureBoardHighError')
      detectVariant = 'destructive'
    } else {
      detectLabel = t('handeye:calibrationBoardUsable')
      detectVariant = 'success'
    }
  }

  let hint = t('handeye:captureHintConnectCamera')
  if (connected) {
    if (warningText) hint = warningText
    else if (!armConnected) hint = t('handeye:captureHintConnectRobot')
    else if (!boardDetected) hint = t('handeye:calibrationHintDetect')
    else if (!cornersEnough) {
      hint = t('handeye:captureHintFewCorners', { count: minCorners })
    } else if (detection?.reprojPx != null && detection.reprojPx > maxReproj) {
      hint = t('handeye:captureHintReproj', { px: detection.reprojPx.toFixed(2) })
    } else {
      hint = t('handeye:captureHintReady')
    }
  }

  const poseInfo = poseText(pose)
  const modeLabel =
    state.mode === 'eye_in_hand' ? t('handeye:modeEyeInHand') : t('handeye:modeEyeToHand')
  const diversityLevel = capture?.diversity
    ? t(`handeye:diversityLevel_${capture.diversity.level}`)
    : ''

  const refreshStatus = async () => {
    try {
      setStatus(await handeyeClient.cameraStatus())
    } catch {
      // status polling retries
    }
  }

  const handleConnectCamera = async () => {
    if (!selectedCamera || !selectedSize) return
    await vm.startCaptureCamera({
      backend: selectedCamera.backend,
      path: selectedCamera.path,
      width: selectedSize.width,
      height: selectedSize.height,
      fps,
    })
    await refreshStatus()
  }

  const handleDisconnectCamera = async () => {
    try {
      await handeyeClient.captureReset()
    } catch (err) {
      toast.error(formatArmError(err) || String(err))
    }
    await refreshStatus()
  }

  const handleConnectRobot = async () => {
    try {
      await connectArm(robotPort || undefined)
    } catch (err) {
      toast.error(formatArmError(err) || String(err), { id: 'capture-robot-connect' })
    }
  }

  const handleDisconnectRobot = async () => {
    if (zeroGActive) {
      try {
        await armClient.zeroGStop()
      } catch (err) {
        toast.error(formatArmError(err) || String(err), { id: 'capture-zero-g' })
      }
    }
    await disconnectArm()
  }

  const handleZeroGStop = async () => {
    try {
      await armClient.zeroGStop()
    } catch (err) {
      toast.error(formatArmError(err) || String(err), { id: 'capture-zero-g' })
    }
  }

  const handleZeroGStart = async () => {
    setConfirm(null)
    try {
      await armClient.zeroGStart()
    } catch (err) {
      toast.error(formatArmError(err) || String(err), { id: 'capture-zero-g' })
    }
  }

  const handleCapture = async () => {
    if (!armConnected) return
    let fresh: number[] | null = null
    try {
      const next = await armClient.getTcpPose()
      if (Array.isArray(next) && next.length >= 6 && next.every(Number.isFinite)) {
        fresh = next
      }
    } catch (err) {
      toast.error(formatArmError(err) || String(err), { id: 'capture-pose' })
      return
    }
    if (!fresh) {
      toast.error(t('handeye:errors.invalid_pose'), { id: 'capture-pose' })
      return
    }
    setPose(fresh)
    vm.captureTake(fresh)
  }

  const handleFinish = async () => {
    setConfirm(null)
    const ok = await vm.captureFinish()
    if (ok) onClose()
  }

  const requestClose = () => {
    if (vm.busy) return
    if (captures.length > 0) {
      setConfirm('close')
      return
    }
    onClose()
  }

  if (confirm !== null) {
    const title =
      confirm === 'zeroG'
        ? t('handeye:captureZeroGConfirmTitle')
        : confirm === 'finish'
          ? t('handeye:captureShortTitle')
          : t('handeye:captureExitTitle')
    const body =
      confirm === 'zeroG'
        ? t('handeye:captureZeroGConfirmBody')
        : confirm === 'finish'
          ? t('handeye:captureShortConfirm', { count: captures.length })
          : t('handeye:captureExitConfirm', {
              count: captures.length,
              folder: capture?.folder ?? '',
            })
    const confirmLabel =
      confirm === 'zeroG'
        ? t('handeye:captureZeroGStart')
        : confirm === 'finish'
          ? t('handeye:captureFinish')
          : t('handeye:captureExit')
    const onConfirm =
      confirm === 'zeroG'
        ? () => void handleZeroGStart()
        : confirm === 'finish'
          ? () => void handleFinish()
          : () => onClose()
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) setConfirm(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="whitespace-pre-line">{body}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="mx-0 mb-0">
            <Button variant="outline" size="sm" onClick={() => setConfirm(null)}>
              {confirm === 'zeroG'
                ? t('handeye:calibrationCancel')
                : t('handeye:captureRetry')}
            </Button>
            <Button
              size="sm"
              variant={confirm === 'close' ? 'destructive' : 'default'}
              disabled={vm.busy}
              onClick={onConfirm}
            >
              {confirmLabel}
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
      <DialogContent className="flex max-h-[92vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(82rem,96vw)]">
        <DialogHeader className="flex-none border-b px-4 py-3 pr-10">
          <DialogTitle>{t('handeye:captureTitle', { mode: modeLabel })}</DialogTitle>
          <DialogDescription>{t('handeye:captureDescription')}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3 lg:flex-row">
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="flex min-h-0 flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium">{t('handeye:captureLiveTitle')}</span>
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
                <Badge variant="outline">
                  {detection?.reprojPx != null
                    ? `${detection.reprojPx.toFixed(2)} px`
                    : '— px'}
                </Badge>
                <span className="ml-auto flex items-center gap-1.5">
                  <label className="flex items-center gap-1 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={overlay}
                      onChange={(event) => setOverlay(event.target.checked)}
                    />
                    {t('handeye:captureOverlay')}
                  </label>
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
                    src={`/api/handeye/camera/frame?overlay=${overlay ? 1 : 0}&t=${frameTick}`}
                    alt={t('handeye:captureLiveTitle')}
                    className="max-h-[46vh] w-full object-contain"
                  />
                ) : (
                  <span className="p-6 text-center text-sm text-muted-foreground">
                    {t('handeye:calibrationPreviewPlaceholder')}
                  </span>
                )}
              </div>
              {warningText ? (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                  {warningText}
                </div>
              ) : null}
              {errorText ? <div className="text-xs text-destructive">{errorText}</div> : null}
            </div>

            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{t('handeye:captureViewsTitle')}</span>
                  <Badge variant={locked ? 'success' : 'outline'}>
                    {t('handeye:captureCount', { count: captures.length })}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {capture?.diversity ? (
                    <span>
                      {t('handeye:captureDiversitySummary', {
                        level: diversityLevel,
                        max: capture.diversity.maxDeg.toFixed(0),
                      })}
                    </span>
                  ) : null}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={captures.length === 0 || vm.busy}
                    onClick={() => vm.captureUndo()}
                  >
                    {t('handeye:calibrationUndo')}
                  </Button>
                </div>
              </div>
              <Progress
                value={(Math.min(captures.length, RECOMMENDED_CAPTURES) / RECOMMENDED_CAPTURES) * 100}
              />
              {captures.length === 0 ? (
                <div className="flex h-20 items-center justify-center rounded-lg border border-dashed border-line text-xs text-muted-foreground">
                  {t('handeye:calibrationViewsEmpty')}
                </div>
              ) : (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {captures.map((record) => (
                    <div
                      key={`${record.index}-${captureTick}`}
                      className="w-24 flex-none rounded-lg border border-line bg-muted/30 p-1 text-center"
                    >
                      <img
                        src={`/api/handeye/capture/image?index=${record.index}&t=${captureTick}`}
                        alt={`#${record.index}`}
                        className="h-14 w-full rounded object-cover"
                      />
                      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
                        #{record.index} · {record.reprojPx.toFixed(2)}px
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex w-full flex-none flex-col gap-3 lg:w-[23rem]">
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{t('handeye:captureDeviceSection')}</span>
                {locked ? (
                  <span className="text-[11px] text-muted-foreground">
                    {t('handeye:calibrationLocked')}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t('handeye:captureDeviceSection')}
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
                onClick={() =>
                  void (connected ? handleDisconnectCamera() : handleConnectCamera())
                }
              >
                {connected
                  ? t('handeye:calibrationDisconnect')
                  : vm.busy
                    ? t('handeye:calibrationConnecting')
                    : t('handeye:calibrationConnect')}
              </Button>
              {status?.camera && connected ? (
                <div className="text-[11px] text-muted-foreground">
                  {status.camera.name} · {status.camera.serial} · {status.camera.width}×
                  {status.camera.height} @ {status.camera.fps}fps
                </div>
              ) : null}
              {scanErrors.length > 0 && cameras.length === 0 ? (
                <div className="text-xs text-muted-foreground">
                  {t('handeye:scanErrorHint')}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-2 rounded-xl border border-line bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{t('handeye:captureRobotSection')}</span>
                <Badge variant={armConnected ? 'success' : armStatus === 'connecting' ? 'outline' : 'destructive'}>
                  {armConnected
                    ? t('handeye:captureRobotConnected')
                    : armStatus === 'connecting'
                      ? t('handeye:captureRobotConnecting')
                      : t('handeye:captureRobotDisconnected')}
                </Badge>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t('handeye:capturePortLabel')}
                  className="h-8 min-w-0 flex-1 rounded-md border border-line bg-background px-2 text-xs"
                  value={robotPort}
                  disabled={armConnected || armStatus === 'connecting'}
                  onChange={(event) => setRobotPort(event.target.value)}
                >
                  <option value="">{t('handeye:capturePortAuto')}</option>
                  {ports.map((port) => (
                    <option key={port} value={port}>
                      {port}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2"
                  disabled={armConnected || armStatus === 'connecting'}
                  onClick={reloadPorts}
                >
                  <RefreshCw className="size-3.5" />
                  {t('handeye:refreshCameras')}
                </Button>
              </div>
              <Button
                size="sm"
                variant={armConnected ? 'outline' : 'default'}
                disabled={armStatus === 'connecting' || vm.busy}
                onClick={() =>
                  void (armConnected ? handleDisconnectRobot() : handleConnectRobot())
                }
              >
                {armConnected
                  ? t('handeye:captureDisconnectRobot')
                  : armStatus === 'connecting'
                    ? t('handeye:captureRobotConnecting')
                    : t('handeye:captureConnectRobot')}
              </Button>
              <div className="rounded-lg border border-line bg-muted/30 px-3 py-2 font-mono text-[11px] text-muted-foreground">
                <div className="text-[10px]">{t('handeye:capturePoseTitle')}</div>
                {poseInfo ? (
                  <>
                    <div>{poseInfo.pos}</div>
                    <div>{poseInfo.rpy}</div>
                  </>
                ) : (
                  <div>{poseError || t('handeye:capturePoseWait')}</div>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {armConnected
                  ? t('handeye:captureRobotHint', { port: armConn?.port || 'auto' })
                  : t('handeye:captureRobotHintIdle')}
              </div>
              <div className="whitespace-pre-line rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-semibold text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                {t('handeye:captureZeroGNote')}
              </div>
              <Button
                size="sm"
                variant={zeroGActive ? 'destructive' : 'default'}
                disabled={!armConnected || vm.busy}
                onClick={() => {
                  if (zeroGActive) void handleZeroGStop()
                  else setConfirm('zeroG')
                }}
              >
                {zeroGActive ? t('handeye:captureZeroGStop') : t('handeye:captureZeroGStart')}
              </Button>
              {zeroGActive ? (
                <div className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
                  {t('handeye:captureZeroGWarning')}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-card p-3 text-xs text-muted-foreground">
              <div className="text-foreground">
                {state.mode === 'eye_in_hand'
                  ? t('handeye:captureInstructionEyeInHand')
                  : t('handeye:captureInstructionEyeToHand')}
              </div>
              <div>
                {capture?.board
                  ? t('handeye:boardLayout', {
                      squares: `${capture.board.squaresX}×${capture.board.squaresY}`,
                    })
                  : t('handeye:captureBoardAuto')}
              </div>
              <div>
                {t('handeye:captureThresholds', {
                  corners: minCorners,
                  reproj: maxReproj.toFixed(2),
                })}
              </div>
              {capture?.folder ? (
                <div className="break-all font-mono text-[10px]">{capture.folder}</div>
              ) : null}
            </div>
          </div>
        </DialogBody>
        <DialogFooter className="mx-0 mb-0 flex-none flex-row flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <div className="min-w-0 flex-1 text-xs text-muted-foreground">{hint}</div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={vm.busy || captures.length < MIN_CAPTURES}
              onClick={() =>
                captures.length < RECOMMENDED_CAPTURES ? setConfirm('finish') : void handleFinish()
              }
            >
              {t('handeye:captureActionFinish')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={captures.length === 0 || vm.busy}
              onClick={() => vm.captureUndo()}
            >
              {t('handeye:calibrationUndo')}
            </Button>
            <Button size="sm" disabled={!canCapture} onClick={() => void handleCapture()}>
              {t('handeye:calibrationCapture')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
