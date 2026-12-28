import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Crosshair, Play, RotateCcw, Square, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { NumberField } from '@/components/ui/number-field'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  ZEROING_AXES_DEFAULT,
  zeroingResultIsOk,
  type RobotState,
  type ZeroingAxisResult,
  type ZeroingState,
} from '@/lib/arm'
import { useZeroing, zeroingStateErrorText, type ZeroingPrecondition } from './useZeroing'

const ALL_AXES = [1, 2, 3, 4, 5, 6, 7] as const
/** 与 litearm-auto-zero 的 `--v-seek` 一致（自动推进、手动点动与回零共用）。 */
const SEEK_SPEED_MIN = 0.02
const SEEK_SPEED_MAX = 3.0
const SEEK_SPEED_DEFAULT = 0.3
export const SEEK_SPEED_KEY = 'litearm.zeroing.speed'

function readSeekSpeed() {
  try {
    const raw = localStorage.getItem(SEEK_SPEED_KEY)
    if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return SEEK_SPEED_DEFAULT
    const speed = Number(raw)
    if (speed >= SEEK_SPEED_MIN && speed <= SEEK_SPEED_MAX) return speed
  } catch {
    // Storage may be unavailable.
  }
  return SEEK_SPEED_DEFAULT
}

function formatRad(q: number | null | undefined): string {
  if (q == null || !Number.isFinite(q)) return '—'
  return `${q >= 0 ? '+' : ''}${q.toFixed(4)}`
}

function formatDeg(q: number | null | undefined): string {
  if (q == null || !Number.isFinite(q)) return '—'
  const d = (q * 180) / Math.PI
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}`
}

function angleText(t: TFunction, q: number | null | undefined): string {
  return t('zeroing:manual.angleValue', { rad: formatRad(q), deg: formatDeg(q) })
}

function phaseText(t: TFunction, z: ZeroingState): string {
  const axis = z.axis ?? '—'
  switch (z.phase) {
    case 'seeking':
      if (z.side === 1) return t('zeroing:running.seekingPositive', { axis })
      if (z.side === -1) return t('zeroing:running.seekingNegative', { axis })
      return t('zeroing:running.seeking', { axis })
    case 'returning':
      return t('zeroing:running.returning', { axis })
    case 'writing':
      return t('zeroing:running.writing', { axis })
    case 'verifying':
      return t('zeroing:running.verifying', { axis })
    case 'homing':
      return t('zeroing:running.homing')
    case 'starting':
    default:
      return t('zeroing:running.starting')
  }
}

function resultStatusKey(result: ZeroingAxisResult): string {
  return result.status === 'written' ||
    result.status === 'seek_only' ||
    result.status === 'verify_failed' ||
    result.status === 'failed'
    ? result.status
    : 'failed'
}

function resultReason(t: TFunction, result: ZeroingAxisResult): string {
  if (zeroingResultIsOk(result)) return ''
  if (result.code === 'write_unconfirmed' || result.code === 'write_no_reply') {
    return t('zeroing:result.writeFailedNoReply')
  }
  if (result.status === 'verify_failed' || result.code === 'verify_failed') {
    return t('zeroing:result.verifyFailed')
  }
  if (result.code === 'not_enabled') return t('zeroing:result.notEnabled')
  return t('zeroing:result.genericFailed')
}

function PreconditionBanner({ precondition }: { precondition: ZeroingPrecondition }) {
  const { t } = useTranslation('zeroing')
  let text = ''
  let old: { current: string; required: string } | null = null
  switch (precondition.kind) {
    case 'notConnected':
      text = t('preconditions.notConnected')
      break
    case 'sim':
      text = t('preconditions.sim')
      break
    case 'jointCount':
      text = t('preconditions.jointCount')
      break
    case 'firmwareOld':
      old = { current: precondition.current, required: precondition.required }
      text = t('preconditions.firmwareOld', old)
      break
  }
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3 rounded-[0.875rem] border-warn-line bg-warn-soft px-4 py-3 text-sm text-warn">
      <div className="flex min-w-0 items-center gap-2">
        <TriangleAlert className="size-4 flex-none" />
        <span>{text}</span>
      </div>
      {old ? (
        <Button asChild size="sm" variant="outline">
          <Link to="/settings?tab=firmware">{t('preconditions.openSettings')}</Link>
        </Button>
      ) : null}
    </Card>
  )
}

function SafetyNotice() {
  const { t } = useTranslation('zeroing')
  return (
    <div className="rounded-lg border border-warn-line bg-warn-soft px-3 py-2 text-[0.78125rem] leading-relaxed text-warn">
      <div className="flex items-start gap-2">
        <TriangleAlert className="mt-0.5 size-3.5 flex-none" />
        <ul className="flex flex-col gap-1">
          <li>{t('safety.fix')}</li>
          <li>{t('safety.release')}</li>
          <li>{t('safety.irreversible')}</li>
        </ul>
      </div>
    </div>
  )
}

function JointStatusTable({
  axes,
  zeroing,
  armState,
  t,
}: {
  axes: number[]
  zeroing: ZeroingState
  armState: RobotState | null
  t: TFunction
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th className="py-1 pr-2 text-left font-medium">{t('zeroing:table.axis')}</th>
            <th className="py-1 pr-2 text-left font-medium">{t('zeroing:table.status')}</th>
            <th className="py-1 text-right font-medium">{t('zeroing:running.angle')}</th>
          </tr>
        </thead>
        <tbody>
          {axes.map((axis) => {
            const result = zeroing.results.find((r) => r.axis === axis)
            const active = zeroing.axis === axis && zeroing.active
            let label: string
            let tone = 'text-muted-foreground'
            if (result) {
              label = t(`zeroing:result.status.${resultStatusKey(result)}`)
              tone = zeroingResultIsOk(result) ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'
            } else if (active) {
              label = t('zeroing:result.status.running')
              tone = 'text-[var(--info)]'
            } else {
              label = t('zeroing:result.status.pending')
            }
            const q = armState?.q?.[axis - 1]
            return (
              <tr key={axis} className="border-t">
                <td className="py-1.5 pr-2 font-mono">J{axis}</td>
                <td className={cn('py-1.5 pr-2', tone)}>{label}</td>
                <td className="py-1.5 text-right font-mono tabular-nums">
                  {q == null ? '—' : `${formatRad(q)} rad`}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function ZeroingSection() {
  const { t } = useTranslation(['common', 'zeroing'])
  const vm = useZeroing()
  const z = vm.zeroing
  const [speed, setSpeed] = useState(readSeekSpeed)
  const speedDigits = Math.max(2, String(speed).split('.')[1]?.length ?? 0)
  const [autoAxes, setAutoAxes] = useState<number[]>([...ALL_AXES])
  const [manualAxisChoice, setManualAxisChoice] = useState<number>(1)
  const [autoConfirmOpen, setAutoConfirmOpen] = useState(false)
  const [manualConfirmOpen, setManualConfirmOpen] = useState(false)
  const [homeConfirmOpen, setHomeConfirmOpen] = useState(false)
  const [writeConfirmOpen, setWriteConfirmOpen] = useState(false)
  const [dismissedRev, setDismissedRev] = useState<number | null>(null)

  const commitSpeed = (value: number) => {
    setSpeed(value)
    try {
      localStorage.setItem(SEEK_SPEED_KEY, String(value))
    } catch {
      // Keep the selected speed usable without storage.
    }
  }

  // 全部关节走默认 J7 → J1；部分选择也按同一顺序执行。
  const scopeAxes = useMemo(() => {
    if (autoAxes.length === ALL_AXES.length) return undefined
    return [...autoAxes].sort((a, b) => b - a)
  }, [autoAxes])
  const toggleAutoAxis = (axis: number) => {
    setAutoAxes((prev) =>
      prev.includes(axis) ? prev.filter((a) => a !== axis) : [...prev, axis],
    )
  }

  const isManualWait =
    z.active && z.mode === 'manual' && z.phase !== 'holding'
  const showResult =
    dismissedRev !== z.rev &&
    ((z.holding && (z.ok !== null || z.error !== null)) ||
      (!z.active && (z.ok !== null || z.error !== null)))
  const showRunning = z.active && !isManualWait && !showResult
  const showReadyCards = !showRunning && !isManualWait
  const blocked = vm.precondition !== null
  const busyAction = vm.pending !== null

  const requestedAxes = z.axes && z.axes.length > 0 ? z.axes : [...ZEROING_AXES_DEFAULT]
  const okCount = z.results.filter(zeroingResultIsOk).length
  const failCount = z.results.length - okCount
  const resultError = z.error ? zeroingStateErrorText(z.error) : ''

  const openAutoConfirm = () => {
    if (!vm.canStart || autoAxes.length === 0) return
    setAutoConfirmOpen(true)
  }
  const confirmAuto = () => {
    setAutoConfirmOpen(false)
    setDismissedRev(null)
    void vm.startAuto(scopeAxes, speed)
  }
  const openManualConfirm = () => {
    if (!vm.canStart) return
    setManualConfirmOpen(true)
  }
  const confirmManual = () => {
    setManualConfirmOpen(false)
    setDismissedRev(null)
    void vm.startManual(manualAxisChoice, speed)
  }
  const openHomeConfirm = () => {
    if (!vm.canStart) return
    setHomeConfirmOpen(true)
  }
  const confirmHome = () => {
    setHomeConfirmOpen(false)
    setDismissedRev(null)
    void vm.home(speed)
  }
  const confirmWrite = () => {
    setWriteConfirmOpen(false)
    void vm.writeZero()
  }

  const statusBadge = (() => {
    if (z.active && !showResult) {
      return {
        variant: 'default' as const,
        label: z.mode === 'home'
          ? t('zeroing:header.statusHoming')
          : t('zeroing:header.statusRunning'),
      }
    }
    if (z.holding) {
      return { variant: 'default' as const, label: t('zeroing:header.statusHolding') }
    }
    if (vm.precondition) {
      return {
        variant: 'outline' as const,
        label: vm.precondition.kind === 'notConnected'
          ? t('common:disconnected')
          : t('zeroing:header.statusUnavailable'),
      }
    }
    return { variant: 'success' as const, label: t('common:ready') }
  })()

  return (
    <>
      <div className="flex flex-col gap-4">
        <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-foreground">
                {t('zeroing:header.title')}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('zeroing:header.subtitle')}</p>
            </div>
            <Badge
              data-testid="zeroing-status-badge"
              variant={statusBadge.variant}
              className="h-auto flex-none gap-1.5 rounded-full px-2.5 py-0.5 text-[0.78125rem] font-semibold"
            >
              <Crosshair className="size-3" />
              {statusBadge.label}
            </Badge>
          </div>
          {showReadyCards ? <SafetyNotice /> : null}
          <div className="flex flex-wrap items-end gap-3 border-t border-line-soft pt-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {t('zeroing:header.speedLabel')}
              </span>
              <NumberField
                value={speed}
                min={SEEK_SPEED_MIN}
                max={SEEK_SPEED_MAX}
                step={0.02}
                digits={speedDigits}
                onCommit={commitSpeed}
                className="w-[8rem] font-mono text-xs"
              />
            </label>
            <Button
              size="sm"
              variant="outline"
              disabled={!vm.canStart || blocked}
              onClick={openHomeConfirm}
            >
              <RotateCcw className="size-3.5" />
              {t('zeroing:home.button')}
            </Button>
            <span className="text-xs text-muted-foreground">{t('zeroing:home.hint')}</span>
          </div>
        </Card>

        {vm.precondition ? <PreconditionBanner precondition={vm.precondition} /> : null}

        {showResult ? (
          <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5" data-testid="zeroing-result">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2">
                <Crosshair
                  className={cn(
                    'mt-0.5 size-4 flex-none',
                    z.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive',
                  )}
                />
                <div>
                  <h2 className="text-sm font-bold text-foreground">
                    {z.ok
                      ? t('zeroing:result.titleSuccess')
                      : okCount > 0
                        ? t('zeroing:result.titlePartial')
                        : t('zeroing:result.titleFailed')}
                  </h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {z.ok
                      ? t('zeroing:result.summarySuccess', { count: okCount })
                      : z.results.length > 0
                        ? t('zeroing:result.summaryPartial', { ok: okCount, fail: failCount })
                        : ''}
                  </p>
                </div>
              </div>
              {z.ok ? (
                <p className="text-xs text-muted-foreground">{t('zeroing:result.hintPowerCycle')}</p>
              ) : null}
            </div>

            {resultError ? (
              <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {resultError}
              </p>
            ) : null}

            {z.results.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-xs text-muted-foreground">
                    <tr>
                      <th className="py-1 pr-2 text-left font-medium">{t('zeroing:table.axis')}</th>
                      <th className="py-1 pr-2 text-left font-medium">{t('zeroing:table.status')}</th>
                      <th className="py-1 text-left font-medium">{t('zeroing:table.detail')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {z.results.map((result) => (
                      <tr key={result.axis} className="border-t">
                        <td className="py-1.5 pr-2 font-mono">J{result.axis}</td>
                        <td
                          className={cn(
                            'py-1.5 pr-2',
                            zeroingResultIsOk(result)
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-destructive',
                          )}
                        >
                          {t(`zeroing:result.status.${resultStatusKey(result)}`)}
                        </td>
                        <td className="py-1.5 text-muted-foreground">
                          {zeroingResultIsOk(result)
                            ? result.qAfter == null
                              ? '—'
                              : `${formatRad(result.qAfter)} rad`
                            : resultReason(t, result)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {!z.ok && resultError === '' ? (
              <p className="text-xs text-muted-foreground">{t('zeroing:result.retryHint')}</p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                {z.holding
                  ? t('zeroing:result.stillHolding')
                  : vm.armState?.enabled
                    ? t('zeroing:result.armEnabled')
                    : t('zeroing:result.armDisabled')}
              </p>
              <div className="flex items-center gap-2">
                <Button asChild size="sm" variant="outline">
                  <Link to="/log">{t('zeroing:result.viewLogs')}</Link>
                </Button>
                {z.holding ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busyAction}
                    onClick={() => void vm.stop()}
                  >
                    {t('zeroing:result.disable')}
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => setDismissedRev(z.rev)}>
                    {t('zeroing:result.again')}
                  </Button>
                )}
              </div>
            </div>
          </Card>
        ) : showRunning ? (
          <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5" data-testid="zeroing-running">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-foreground">
                  {z.mode === 'home' ? t('zeroing:running.titleHome') : t('zeroing:running.titleAuto')}
                  {z.mode !== 'home' && z.axis != null ? ` · ${t('zeroing:running.axesProgress', {
                    axis: z.axis,
                    index: z.index ?? '—',
                    total: z.total ?? '—',
                  })}` : ''}
                </h2>
                <p className="mt-1 text-sm text-[var(--info)]" aria-live="polite">
                  {phaseText(t, z)}
                </p>
              </div>
              <Button
                size="sm"
                variant="destructive"
                disabled={vm.pending === 'stop'}
                onClick={() => void vm.stop()}
              >
                <Square className="size-3.5" />
                {t('zeroing:running.stop')}
              </Button>
            </div>
            {z.mode === 'home' ? null : (
              <JointStatusTable
                axes={requestedAxes}
                zeroing={z}
                armState={vm.armState}
                t={t}
              />
            )}
            <p className="text-xs text-muted-foreground">{t('zeroing:running.stopNote')}</p>
          </Card>
        ) : isManualWait ? (
          <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5" data-testid="zeroing-manual">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-foreground">
                  {t('zeroing:running.titleManual')} · J{z.manualAxis ?? z.axis ?? '—'}
                </h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  {z.phase === 'manual'
                    ? t('zeroing:manual.released', { axis: z.manualAxis ?? z.axis ?? '—' })
                    : t('zeroing:running.starting')}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busyAction}
                onClick={() => void vm.cancelManual()}
              >
                {t('zeroing:manual.cancel')}
              </Button>
            </div>

            <div className="rounded-lg border bg-muted/30 px-4 py-3">
              <div className="text-xs text-muted-foreground">{t('zeroing:manual.currentAngle')}</div>
              <div className="mt-0.5 font-mono text-xl tabular-nums text-foreground">
                {angleText(t, vm.manualAngle)}
              </div>
            </div>

            {z.phase === 'writing' ? (
              <p className="text-sm text-[var(--info)]" aria-live="polite">
                {t('zeroing:running.writing', { axis: z.manualAxis ?? z.axis ?? '—' })}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyAction || z.phase !== 'manual'}
                onPointerDown={(e) => {
                  e.preventDefault()
                  vm.jogPress(-1)
                }}
                onPointerUp={vm.jogRelease}
                onPointerLeave={vm.jogRelease}
                onPointerCancel={vm.jogRelease}
              >
                {t('zeroing:manual.jogMinus')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyAction || z.phase !== 'manual'}
                onPointerDown={(e) => {
                  e.preventDefault()
                  vm.jogPress(1)
                }}
                onPointerUp={vm.jogRelease}
                onPointerLeave={vm.jogRelease}
                onPointerCancel={vm.jogRelease}
              >
                {t('zeroing:manual.jogPlus')}
              </Button>
              <div className="flex-1" />
              <Button
                size="sm"
                disabled={busyAction || z.phase !== 'manual'}
                onClick={() => setWriteConfirmOpen(true)}
              >
                {t('zeroing:manual.write')}
              </Button>
            </div>
          </Card>
        ) : null}

        {showReadyCards ? (
          <>
            <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5">
              <div>
                <h2 className="text-sm font-bold text-foreground">
                  {t('zeroing:auto.title')}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('zeroing:auto.description')}
                </p>
              </div>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">
                    {t('zeroing:auto.scopeLabel')}
                  </span>
                  <div
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label={t('zeroing:auto.scopeLabel')}
                  >
                    {ALL_AXES.map((axis) => (
                      <Button
                        key={axis}
                        type="button"
                        size="sm"
                        variant={autoAxes.includes(axis) ? 'default' : 'outline'}
                        aria-pressed={autoAxes.includes(axis)}
                        onClick={() => toggleAutoAxis(axis)}
                      >
                        J{axis}
                      </Button>
                    ))}
                    {autoAxes.length < ALL_AXES.length ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setAutoAxes([...ALL_AXES])}
                      >
                        {t('zeroing:auto.allAxes')}
                      </Button>
                    ) : null}
                  </div>
                  {autoAxes.length === 0 ? (
                    <p className="text-xs text-destructive">{t('zeroing:auto.selectAxesHint')}</p>
                  ) : null}
                </div>
                <Button
                  size="sm"
                  disabled={!vm.canStart || blocked || autoAxes.length === 0}
                  onClick={openAutoConfirm}
                >
                  <Play className="size-3.5" />
                  {t('zeroing:auto.start')}
                </Button>
              </div>
            </Card>
            <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5">
              <div>
                <h2 className="text-sm font-bold text-foreground">
                  {t('zeroing:manual.title')}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('zeroing:manual.description')}
                </p>
              </div>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">
                    {t('zeroing:manual.axisLabel')}
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('zeroing:manual.axisLabel')}>
                    {[1, 2, 3, 4, 5, 6, 7].map((axis) => (
                      <Button
                        key={axis}
                        type="button"
                        size="sm"
                        variant={manualAxisChoice === axis ? 'default' : 'outline'}
                        aria-pressed={manualAxisChoice === axis}
                        onClick={() => setManualAxisChoice(axis)}
                      >
                        J{axis}
                      </Button>
                    ))}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!vm.canStart || blocked}
                  onClick={openManualConfirm}
                >
                  {t('zeroing:manual.start')}
                </Button>
              </div>
            </Card>
          </>
        ) : null}
      </div>

      <Dialog open={autoConfirmOpen} onOpenChange={setAutoConfirmOpen}>
        <DialogContent className="sm:max-w-lg" data-testid="zeroing-auto-confirm">
          <DialogHeader>
            <DialogTitle>{t('zeroing:auto.confirmTitle')}</DialogTitle>
            <DialogDescription>
              {autoAxes.length === ALL_AXES.length
                ? t('zeroing:auto.confirmAll')
                : autoAxes.length === 1
                  ? t('zeroing:auto.confirmSingle', { axis: autoAxes[0] })
                  : t('zeroing:auto.confirmSelected', {
                      axes: (scopeAxes ?? []).map((axis) => `J${axis}`).join(' → '),
                    })}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-1.5 text-sm text-muted-foreground">
            <p>· {t('zeroing:auto.confirmPointIrreversible')}</p>
            <p>· {t('zeroing:auto.confirmPointRelease')}</p>
            <p className="font-medium text-foreground">{t('zeroing:auto.confirmRemoveGripper')}</p>
            <p className="mt-1 font-medium text-foreground">{t('zeroing:auto.confirmCheck')}</p>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setAutoConfirmOpen(false)}>
              {t('common:cancel')}
            </Button>
            <Button size="sm" variant="destructive" onClick={confirmAuto}>
              {t('zeroing:auto.start')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={manualConfirmOpen} onOpenChange={setManualConfirmOpen}>
        <DialogContent className="sm:max-w-lg" data-testid="zeroing-manual-start-confirm">
          <DialogHeader>
            <DialogTitle>
              {t('zeroing:manual.startConfirmTitle', { axis: manualAxisChoice })}
            </DialogTitle>
            <DialogDescription>
              {t('zeroing:manual.startConfirmBody', { axis: manualAxisChoice })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setManualConfirmOpen(false)}>
              {t('common:cancel')}
            </Button>
            <Button size="sm" variant="destructive" onClick={confirmManual}>
              {t('zeroing:manual.start')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={homeConfirmOpen} onOpenChange={setHomeConfirmOpen}>
        <DialogContent className="sm:max-w-lg" data-testid="zeroing-home-confirm">
          <DialogHeader>
            <DialogTitle>{t('zeroing:home.confirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('zeroing:home.confirmBody', { speed: speed.toFixed(speedDigits) })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setHomeConfirmOpen(false)}>
              {t('common:cancel')}
            </Button>
            <Button size="sm" variant="destructive" onClick={confirmHome}>
              {t('zeroing:home.button')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={writeConfirmOpen} onOpenChange={setWriteConfirmOpen}>
        <DialogContent className="sm:max-w-lg" data-testid="zeroing-write-confirm">
          <DialogHeader>
            <DialogTitle>
              {t('zeroing:manual.writeConfirmTitle', { axis: z.manualAxis ?? '—' })}
            </DialogTitle>
            <DialogDescription>
              {t('zeroing:manual.writeConfirmBody', {
                angle: angleText(t, vm.manualAngle),
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setWriteConfirmOpen(false)}>
              {t('common:cancel')}
            </Button>
            <Button size="sm" variant="destructive" onClick={confirmWrite}>
              {t('zeroing:manual.write')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
