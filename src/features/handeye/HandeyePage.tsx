import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Camera, ChevronLeft, ChevronRight, Copy, Download, RefreshCw, ZoomIn } from 'lucide-react'
import { toast } from 'sonner'
import { SegmentedControl } from '@/components/SegmentedControl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { NumberField } from '@/components/ui/number-field'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type {
  HandeyeCamera,
  HandeyeIntrinsicsSource,
  HandeyeQuality,
  HandeyeState,
  HandeyeViewStatus,
} from '@/lib/handeye/client'
import { CaptureDialog } from './CaptureDialog'
import { HandeyeScene3D } from './HandeyeScene3D'
import { IntrinsicsCalibrationDialog } from './IntrinsicsCalibrationDialog'
import { useHandeye } from './useHandeye'

function fmt(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—'
}

function sig(value: number | undefined, digits = 8): string {
  return value != null && Number.isFinite(value)
    ? Number(value.toPrecision(digits)).toString()
    : '—'
}

const INTRINSICS_SOURCE_KEYS: Record<HandeyeIntrinsicsSource, string> = {
  dataset: 'handeye:intrinsicsSourceDataset',
  factory: 'handeye:intrinsicsSourceFactory',
  json: 'handeye:intrinsicsSourceJson',
  saved: 'handeye:intrinsicsSourceSaved',
  calibrated: 'handeye:intrinsicsSourceCalibrated',
}

const DISTORTION_KEYS = [
  'k1', 'k2', 'p1', 'p2', 'k3', 'k4', 'k5', 'k6', 's1', 's2', 's3', 's4', 'τx', 'τy',
]

function cameraKey(camera: HandeyeCamera): string {
  return JSON.stringify([camera.backend, camera.path])
}

function sizeKey(size: { width: number; height: number }): string {
  return `${size.width}x${size.height}`
}

function QualityBadge({ t, quality }: { t: TFunction; quality: HandeyeQuality }) {
  let label: string
  let variant: 'success' | 'outline' | 'destructive'
  switch (quality) {
    case 'excellent':
      label = t('handeye:quality_excellent')
      variant = 'success'
      break
    case 'good':
      label = t('handeye:quality_good')
      variant = 'success'
      break
    case 'usable':
      label = t('handeye:quality_usable')
      variant = 'outline'
      break
    default:
      label = t('handeye:quality_low')
      variant = 'destructive'
  }
  return <Badge variant={variant}>{label}</Badge>
}

function statusMeta(
  t: TFunction,
  status: HandeyeViewStatus,
): { label: string; variant: 'success' | 'outline' | 'destructive' } {
  switch (status) {
    case 'pass':
      return { label: t('handeye:statusPass'), variant: 'success' }
    case 'excluded':
      return { label: t('handeye:statusExcluded'), variant: 'outline' }
    case 'low_corners':
      return { label: t('handeye:statusLowCorners'), variant: 'destructive' }
    case 'high_error':
      return { label: t('handeye:statusHighError'), variant: 'destructive' }
    default:
      return { label: t('handeye:statusUndetected'), variant: 'outline' }
  }
}

function StatusBadge({ t, status }: { t: TFunction; status: HandeyeViewStatus }) {
  const { label, variant } = statusMeta(t, status)
  return <Badge variant={variant}>{label}</Badge>
}

const STATUS_ORDER: HandeyeViewStatus[] = [
  'pass',
  'high_error',
  'low_corners',
  'undetected',
  'excluded',
]

function StatusCounts({ t, counts }: { t: TFunction; counts: HandeyeState['counts'] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {STATUS_ORDER.filter((status) => (counts[status] ?? 0) > 0).map((status) => {
        const { label, variant } = statusMeta(t, status)
        return (
          <Badge key={status} variant={variant}>
            {label} {counts[status]}
          </Badge>
        )
      })}
    </div>
  )
}

function ViewPreviewDialog({
  t,
  views,
  position,
  onPositionChange,
  onClose,
}: {
  t: TFunction
  views: HandeyeState['views']
  position: number | null
  onPositionChange: (position: number) => void
  onClose: () => void
}) {
  const [overlay, setOverlay] = useState(true)
  const view = position == null ? null : views[position]
  const open = view != null
  useEffect(() => {
    if (!open || position == null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        onPositionChange((position - 1 + views.length) % views.length)
      } else if (event.key === 'ArrowRight') {
        onPositionChange((position + 1) % views.length)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, position, views.length, onPositionChange])

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      {view && position != null ? (
        <DialogContent className="flex max-h-[90vh] w-full flex-col gap-3 sm:max-w-[min(80rem,94vw)]">
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <DialogTitle className="font-mono">
                #{view.index} {view.image}
              </DialogTitle>
              <StatusBadge t={t} status={view.status} />
              <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={overlay}
                  onChange={(event) => setOverlay(event.target.checked)}
                />
                {t('handeye:showOverlay')}
              </label>
            </div>
          </DialogHeader>
          <img
            src={`/api/handeye/image?index=${view.index}${overlay ? '&overlay=1' : ''}`}
            alt={view.image}
            className="min-h-0 max-h-[75vh] w-full rounded-md bg-muted object-contain"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                {t('handeye:colCorners')}{' '}
                <span className="tabular-nums text-foreground">{view.nCorners ?? '—'}</span>
              </span>
              <span>
                {t('handeye:colReproj')}{' '}
                <span className="tabular-nums text-foreground">
                  {view.reprojPx == null ? '—' : view.reprojPx.toFixed(3)}
                </span>
              </span>
              {view.poseMm ? (
                <span className="font-mono">
                  T_base_flange [
                  {view.poseMm.slice(0, 3).map((v) => v.toFixed(1)).join(', ')}] mm
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  onPositionChange((position - 1 + views.length) % views.length)
                }
              >
                <ChevronLeft className="size-3.5" />
                {t('handeye:previewPrev')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => onPositionChange((position + 1) % views.length)}
              >
                {t('handeye:previewNext')}
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  )
}

function transformLabel(t: TFunction, name: string): string {
  switch (name) {
    case 'T_flange_cam':
      return t('handeye:transformTFlangeCam')
    case 'T_base_board':
      return t('handeye:transformTBaseBoard')
    case 'T_base_cam':
      return t('handeye:transformTBaseCam')
    case 'T_flange_board':
      return t('handeye:transformTFlangeBoard')
    default:
      return name
  }
}

const WORKSPACE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(22rem, 30rem) minmax(24rem, 1fr)',
  gridTemplateRows: 'minmax(0, 1fr)',
  gap: '0.75rem',
  minHeight: 0,
  flex: 1,
  overflowX: 'auto',
}

function ViewsPanel({
  t,
  state,
  vm,
}: {
  t: TFunction
  state: HandeyeState
  vm: ReturnType<typeof useHandeye>
}) {
  const [previewPosition, setPreviewPosition] = useState<number | null>(null)
  const [viewFilter, setViewFilter] = useState<'all' | 'valid' | 'warn' | 'excluded'>('all')
  const filteredViews = state.views.filter((view) => {
    if (viewFilter === 'valid') return view.status === 'pass'
    if (viewFilter === 'warn') {
      return view.status === 'high_error' || view.status === 'low_corners'
    }
    if (viewFilter === 'excluded') return view.status === 'excluded'
    return true
  })
  const excludedCount = state.views.filter((view) => view.status === 'excluded').length
  const noBoardDetected =
    state.detected &&
    state.views.length > 0 &&
    state.counts.undetected === state.views.length
  const diversityLabel = state.diversity
    ? t(`handeye:diversityLevel_${state.diversity.level}`)
    : ''
  return (
    <>
      <Card className="flex min-h-0 flex-col gap-0 rounded-[0.875rem] py-0">
        <div className="flex flex-none flex-col gap-2 border-b border-line-soft px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{t('handeye:viewsTitle')}</CardTitle>
            <Badge variant="outline">
              {t('handeye:viewsSummary', {
                included: state.included,
                total: state.views.length,
              })}
            </Badge>
            <div className="ml-auto flex items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={vm.busy || !state.dataset || !state.intrinsics}
                onClick={() => vm.redetect()}
              >
                {t('handeye:redetect')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={vm.busy || excludedCount === 0}
                onClick={() => vm.enableAll()}
              >
                {t('handeye:enableAll')}
              </Button>
            </div>
          </div>
          <StatusCounts t={t} counts={state.counts} />
          {noBoardDetected ? (
            <div className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              {t('handeye:noBoardDetectedHint')}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
            <span>{t('handeye:filterLabel')}</span>
            <select
              aria-label={t('handeye:filterLabel')}
              className="h-7 rounded-md border border-line bg-background px-1.5 text-xs"
              value={viewFilter}
              onChange={(event) =>
                setViewFilter(event.target.value as typeof viewFilter)
              }
            >
              <option value="all">{t('handeye:viewFilterAll')}</option>
              <option value="valid">{t('handeye:viewFilterValid')}</option>
              <option value="warn">{t('handeye:viewFilterWarn')}</option>
              <option value="excluded">{t('handeye:viewFilterExcluded')}</option>
            </select>
            <label className="flex items-center gap-1.5">
              <span>{t('handeye:minCorners')}</span>
              <NumberField
                className="h-7 w-16"
                value={state.thresholds.minCorners}
                min={4}
                max={state.board?.cornerCount ?? 24}
                step={1}
                disabled={vm.busy}
                onCommit={(v) => vm.setThresholds({ min_corners: v })}
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>{t('handeye:maxReproj')}</span>
              <NumberField
                className="h-7 w-20"
                value={state.thresholds.maxReprojPx}
                min={0.1}
                max={30}
                step={0.1}
                digits={2}
                disabled={vm.busy}
                onCommit={(v) => vm.setThresholds({ max_reproj_px: v })}
              />
            </label>
            {state.diversity ? (
              <span
                className={cn(
                  'ml-auto font-medium',
                  state.diversity.level === 'sufficient'
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : state.diversity.level === 'moderate'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-destructive',
                )}
              >
                {t('handeye:diversitySummary', {
                  level: diversityLabel,
                  max: state.diversity.maxDeg.toFixed(1),
                })}
              </span>
            ) : null}
          </div>
        </div>
        {state.dataset && !state.intrinsics ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {t('handeye:viewsNeedIntrinsics')}
          </div>
        ) : state.views.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {vm.busy ? t('common:loading') : t('handeye:viewsEmpty')}
          </div>
        ) : filteredViews.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {t('handeye:viewsEmpty')}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ul className="divide-y divide-line-soft">
              {filteredViews.map((view) => (
                <li
                  key={view.index}
                  className="flex items-center gap-2.5 px-4 py-2 transition-colors hover:bg-[var(--hover)]"
                >
                  <button
                    type="button"
                    className="group relative flex-none cursor-pointer overflow-hidden rounded-md focus-visible:ring-3 focus-visible:ring-ring/50"
                    aria-label={`${t('handeye:previewAction')} ${view.image}`}
                    title={t('handeye:previewAction')}
                    onClick={() => setPreviewPosition(view.index)}
                  >
                    <img
                      src={`/api/handeye/image?index=${view.index}`}
                      alt={view.image}
                      className="h-16 w-24 flex-none rounded-md border border-line-soft bg-muted object-cover"
                    />
                    <span className="pointer-events-none absolute inset-0 hidden items-center justify-center bg-black/35 text-white group-hover:flex">
                      <ZoomIn className="size-4" />
                    </span>
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="font-mono font-medium text-foreground">
                        #{view.index}
                      </span>
                      <span className="truncate font-mono text-muted-foreground">
                        {view.image}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span>
                        {t('handeye:colCorners')}{' '}
                        <span className="tabular-nums text-foreground">
                          {view.nCorners ?? '—'}
                        </span>
                      </span>
                      <span>·</span>
                      <span>
                        {t('handeye:colReproj')}{' '}
                        <span className="tabular-nums text-foreground">
                          {view.reprojPx == null ? '—' : view.reprojPx.toFixed(3)}
                        </span>
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-none items-center gap-2">
                    <StatusBadge t={t} status={view.status} />
                    {view.status === 'undetected' ? null : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={vm.busy}
                        onClick={() => vm.toggleView(view.index)}
                      >
                        {view.status === 'excluded'
                          ? t('handeye:includeAction')
                          : t('handeye:excludeAction')}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>
      <ViewPreviewDialog
        t={t}
        views={state.views}
        position={previewPosition}
        onPositionChange={setPreviewPosition}
        onClose={() => setPreviewPosition(null)}
      />
    </>
  )
}

const DIAGNOSTIC_QUALITY_KEYS: Record<HandeyeQuality, string> = {
  excellent: 'handeye:diagnosticsExcellent',
  good: 'handeye:diagnosticsGood',
  usable: 'handeye:diagnosticsUsable',
  low: 'handeye:diagnosticsLow',
}

function MetricTile({
  label,
  value,
  hint,
}: {
  label: string
  value: string
  hint?: string
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border border-line bg-muted/20 px-3 py-2">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
        {value}
      </span>
      {hint ? <span className="truncate text-[10px] text-muted-foreground">{hint}</span> : null}
    </div>
  )
}

function ResultCard({
  t,
  state,
  vm,
}: {
  t: TFunction
  state: HandeyeState
  vm: ReturnType<typeof useHandeye>
}) {
  const result = state.result
  if (!result) {
    return (
      <Card className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[0.875rem] px-6 py-10 text-center">
        <CardTitle>{t('handeye:resultTitle')}</CardTitle>
        <div className="text-sm text-muted-foreground">{t('handeye:resultEmpty')}</div>
        <div className="text-xs text-muted-foreground">
          {t('handeye:resultEmptyHint')}
        </div>
      </Card>
    )
  }
  const primary = result.transforms[0]
  const diagnostics: { tone: 'good' | 'warn' | 'neutral'; text: string }[] = [
    {
      tone: result.quality === 'excellent' || result.quality === 'good' ? 'good' : 'warn',
      text: t(DIAGNOSTIC_QUALITY_KEYS[result.quality]),
    },
  ]
  if (result.poses.length > 0) {
    const residuals = result.poses.map((pose) => pose.residualMm)
    const sorted = [...residuals].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0
    let worstIndex = 0
    for (let i = 1; i < residuals.length; i += 1) {
      if (residuals[i] > residuals[worstIndex]) worstIndex = i
    }
    if (residuals[worstIndex] > Math.max(median * 2, 2)) {
      diagnostics.push({
        tone: 'warn',
        text: t('handeye:diagnosticsOutlier', {
          image: result.poses[worstIndex].image,
          mm: residuals[worstIndex].toFixed(2),
        }),
      })
    }
  }
  const diversityLevelLabel = t(`handeye:diversityLevel_${result.poseDiversity.level}`)
  if (result.poseDiversity.max_relative_rotation_deg < 30) {
    diagnostics.push({
      tone: 'warn',
      text: t('handeye:diagnosticsDiversityLow', {
        max: result.poseDiversity.max_relative_rotation_deg.toFixed(1),
      }),
    })
  } else {
    diagnostics.push({
      tone: 'neutral',
      text: t('handeye:diagnosticsDiversityOk', {
        level: diversityLevelLabel,
        max: result.poseDiversity.max_relative_rotation_deg.toFixed(1),
        span: result.poseDiversity.translation_span_mm.toFixed(0),
      }),
    })
  }
  const maxResidual = Math.max(...result.poses.map((pose) => pose.residualMm), 0.0001)
  const copyPrimaryMatrix = () => {
    if (!primary) return
    const text = primary.matrix
      .map((row) => row.map((v) => (Number.isFinite(v) ? v.toFixed(9) : String(v))).join('\t'))
      .join('\n')
    void (async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
        await navigator.clipboard.writeText(text)
        toast.success(t('handeye:copied'), { id: 'handeye-copied' })
      } catch {
        toast.error(t('handeye:copyFailed'), { id: 'handeye-copied' })
      }
    })()
  }
  return (
    <Card className="flex-none rounded-[0.875rem]">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{t('handeye:resultTitle')}</CardTitle>
            <span className="text-xs text-muted-foreground">
              {t('handeye:methodLabel')}
            </span>
            <Badge variant="outline">{result.selectedMethod}</Badge>
            <QualityBadge t={t} quality={result.quality} />
            {result.selectedMethod !== result.bestMethod ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={vm.busy}
                onClick={() => vm.selectMethod(result.bestMethod)}
              >
                {t('handeye:adoptBest')}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={vm.busy}
              onClick={() => vm.exportResult('json')}
            >
              {t('handeye:exportJson')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={vm.busy}
              onClick={() => vm.exportResult('yaml')}
            >
              {t('handeye:exportYaml')}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <MetricTile
            label={t('handeye:metricMedianMm')}
            value={`${fmt(result.metrics.median_translation_mm)} mm`}
          />
          <MetricTile
            label={t('handeye:metricMedianDeg')}
            value={`${fmt(result.metrics.median_rotation_deg)}°`}
          />
          <MetricTile
            label={t('handeye:metricMaxMm')}
            value={`${fmt(result.metrics.max_translation_mm)} mm`}
          />
          <MetricTile
            label={t('handeye:metricIncluded')}
            value={`${state.included}`}
            hint={t('handeye:metricIncludedHint', {
              total: state.views.length,
              excluded: Math.max(0, state.views.length - state.included),
            })}
          />
        </div>
        {primary ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-muted/40 px-4 py-3">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="text-xs text-muted-foreground">
                {transformLabel(t, primary.name)}
              </div>
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 font-mono tabular-nums">
                <span className="text-base font-semibold text-foreground">
                  x {fmt(primary.summary.translation_mm[0], 1)} · y{' '}
                  {fmt(primary.summary.translation_mm[1], 1)} · z{' '}
                  {fmt(primary.summary.translation_mm[2], 1)} mm
                </span>
                <span className="text-xs text-muted-foreground">
                  r {fmt(primary.summary.rpy_deg[0], 2)}° · p{' '}
                  {fmt(primary.summary.rpy_deg[1], 2)}° · y{' '}
                  {fmt(primary.summary.rpy_deg[2], 2)}°
                </span>
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={copyPrimaryMatrix}>
              <Copy className="size-3.5" />
              {t('handeye:copyMatrix')}
            </Button>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('handeye:methodLabel')}</TableHead>
                <TableHead>{t('handeye:medianMm')}</TableHead>
                <TableHead>{t('handeye:medianDeg')}</TableHead>
                <TableHead>{t('handeye:maxMm')}</TableHead>
                <TableHead>{t('handeye:maxDeg')}</TableHead>
                <TableHead>{t('handeye:zSpread')}</TableHead>
                <TableHead>{t('handeye:qualityLabel')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {result.methods.map((row) => (
                <TableRow
                  key={row.method}
                  className={cn(
                    'cursor-pointer',
                    row.method === result.selectedMethod
                      ? 'bg-muted/60'
                      : 'hover:bg-[var(--hover)]',
                  )}
                  onClick={() => {
                    if (!vm.busy && row.method !== result.selectedMethod) {
                      vm.selectMethod(row.method)
                    }
                  }}
                >
                  <TableCell className="font-medium">
                    <button
                      type="button"
                      className="cursor-pointer text-left font-medium hover:underline disabled:cursor-default disabled:no-underline"
                      disabled={vm.busy}
                      aria-pressed={row.method === result.selectedMethod}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (!vm.busy && row.method !== result.selectedMethod) {
                          vm.selectMethod(row.method)
                        }
                      }}
                    >
                      {row.method}
                    </button>
                    {row.method === result.bestMethod ? (
                      <span className="ml-1.5 text-xs text-muted-foreground">
                        {t('handeye:bestMethod')}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="tabular-nums">{fmt(row.medianMm)} mm</TableCell>
                  <TableCell className="tabular-nums">{fmt(row.medianDeg)}°</TableCell>
                  <TableCell className="tabular-nums">{fmt(row.maxMm)} mm</TableCell>
                  <TableCell className="tabular-nums">{fmt(row.maxDeg)}°</TableCell>
                  <TableCell className="tabular-nums">{fmt(row.zSpreadMm)} mm</TableCell>
                  <TableCell>
                    <QualityBadge t={t} quality={row.quality} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <div className="text-xs text-muted-foreground">{t('handeye:methodHint')}</div>
        </div>

        <div className="flex flex-col gap-1 text-sm">
          <div className="font-medium">{t('handeye:diversityTitle')}</div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
            <span>
              {t('handeye:diversityMedian')}:{' '}
              {fmt(result.poseDiversity.median_relative_rotation_deg, 2)}°
            </span>
            <span>
              {t('handeye:diversityMax')}:{' '}
              {fmt(result.poseDiversity.max_relative_rotation_deg, 2)}°
            </span>
            <span>
              {t('handeye:diversitySpan')}:{' '}
              {fmt(result.poseDiversity.translation_span_mm, 1)} mm
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="text-sm font-medium">{t('handeye:diagnosticsTitle')}</div>
          {diagnostics.map((item, index) => (
            <div
              key={`diagnostic-${index}`}
              className={cn(
                'flex items-start gap-1.5 text-xs',
                item.tone === 'good'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : item.tone === 'warn'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-muted-foreground',
              )}
            >
              <span aria-hidden="true">●</span>
              <span>{item.text}</span>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">{t('handeye:transformsTitle')}</div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {result.transforms.map((transform) => (
              <div
                key={transform.name}
                className="rounded-lg border border-line p-3 text-sm"
              >
                <div className="mb-1.5 font-medium">
                  {transformLabel(t, transform.name)}
                </div>
                <pre className="overflow-x-auto font-mono text-xs leading-5">
                  {transform.matrix
                    .map((row) => row.map((v) => fmt(v, 5)).join('  '))
                    .join('\n')}
                </pre>
                <div className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                  <div>
                    {t('handeye:translation')}:{' '}
                    {transform.summary.translation_m.map((v) => fmt(v, 4)).join(', ')}
                  </div>
                  <div>
                    {t('handeye:rpy')}:{' '}
                    {transform.summary.rpy_deg.map((v) => fmt(v, 2)).join(', ')}
                  </div>
                  <div>
                    {t('handeye:rotationAngle')}:{' '}
                    {fmt(transform.summary.rotation_angle_deg, 2)}°
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">{t('handeye:residualsTitle')}</div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('handeye:colImage')}</TableHead>
                <TableHead>{t('handeye:colResidual')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {result.poses.map((pose, index) => (
                <TableRow key={`${pose.image}-${index}`}>
                  <TableCell className="font-mono text-xs">{pose.image}</TableCell>
                  <TableCell className="tabular-nums">
                    {fmt(pose.residualMm)} mm / {fmt(pose.residualDeg)}°
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-sm font-medium">{t('handeye:residualChartTitle')}</span>
              <span className="text-xs text-muted-foreground">
                {t('handeye:residualChartHint')}
              </span>
            </div>
            <div className="flex h-48 items-stretch gap-1.5 overflow-x-auto rounded-lg border border-line bg-muted/20 px-3 py-2">
              {result.poses.map((pose, index) => (
                <div
                  key={`${pose.image}-${index}`}
                  className="flex min-w-[2.6rem] flex-1 flex-col items-center gap-0.5"
                  title={`${pose.image}: ${pose.residualMm.toFixed(3)} mm / ${pose.residualDeg.toFixed(3)}°`}
                >
                  <span className="text-[10px] tabular-nums text-muted-foreground">
                    {pose.residualMm.toFixed(2)}
                  </span>
                  <div className="flex w-full flex-1 items-end">
                    <div
                      className="w-full rounded-t bg-primary/70"
                      style={{
                        height: `${Math.max(2, (pose.residualMm / maxResidual) * 100)}%`,
                      }}
                    />
                  </div>
                  <span className="w-full truncate text-center font-mono text-[10px] text-muted-foreground">
                    {pose.image}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className="text-sm font-medium">{t('handeye:scene3DTitle')}</div>
            <HandeyeScene3D t={t} state={state} />
          </div>
        </div>

        {state.lastExport ? (
          <div className="text-xs text-muted-foreground">
            {t('handeye:lastExport', { path: state.lastExport.path })}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function BoardCard({
  t,
  state,
  vm,
}: {
  t: TFunction
  state: HandeyeState
  vm: ReturnType<typeof useHandeye>
}) {
  const board = state.defaultBoard
  return (
    <Card className="rounded-[0.875rem]">
      <CardHeader className="pb-2">
        <CardTitle>{t('handeye:boardTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 sm:flex-row">
        <img
          src="/api/handeye/board/preview"
          alt={t('handeye:boardPreviewAlt')}
          className="h-auto w-28 flex-none self-start rounded-md border border-line-soft bg-white"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs">
          {board ? (
            <>
              <div className="font-medium text-foreground">
                {t('handeye:boardLayout', {
                  squares: `${board.squaresX}×${board.squaresY}`,
                })}
              </div>
              <div className="text-muted-foreground">
                {t('handeye:boardPatternSize', {
                  width: board.physicalWidthMm,
                  height: board.physicalHeightMm,
                })}
              </div>
              <div className="text-muted-foreground">
                {t('handeye:boardSquareLength', { size: board.squareLengthMm })} ·{' '}
                {t('handeye:boardMarkerLength', { size: board.markerLengthMm })}
              </div>
              <div className="text-muted-foreground">
                {t('handeye:boardPrintHint', {
                  width: board.physicalWidthMm,
                  height: board.physicalHeightMm,
                })}
              </div>
            </>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="mt-1 self-start"
            disabled={vm.busy}
            onClick={() => void vm.downloadBoard()}
          >
            <Download className="size-3.5" />
            {t('handeye:downloadBoardPdf')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

function IntrinsicsCard({
  t,
  state,
  vm,
  onCalibrate,
}: {
  t: TFunction
  state: HandeyeState
  vm: ReturnType<typeof useHandeye>
  onCalibrate: () => void
}) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [cameraKeySel, setCameraKeySel] = useState('')
  const [sizeKeySel, setSizeKeySel] = useState('')
  const cameras = vm.cameras?.cameras ?? []
  const errors = vm.cameras?.errors ?? []
  const activeCameraKey = cameras.some((camera) => cameraKey(camera) === cameraKeySel)
    ? cameraKeySel
    : cameras[0]
      ? cameraKey(cameras[0])
      : ''
  const selectedCamera = cameras.find((camera) => cameraKey(camera) === activeCameraKey) ?? null
  const sizes = selectedCamera?.sizes ?? []
  const datasetSizeKey = state.dataset ? sizeKey(state.dataset) : ''
  const preferredSizeKey = selectedCamera?.preferred ? sizeKey({
    width: selectedCamera.preferred[0],
    height: selectedCamera.preferred[1],
  }) : ''
  const fallbackSizeKey = sizes.some((size) => sizeKey(size) === datasetSizeKey)
    ? datasetSizeKey
    : sizes.some((size) => sizeKey(size) === preferredSizeKey)
      ? preferredSizeKey
      : sizes[0]
        ? sizeKey(sizes[0])
        : ''
  const activeSizeKey = sizes.some((size) => sizeKey(size) === sizeKeySel)
    ? sizeKeySel
    : fallbackSizeKey
  const selectedSize = sizes.find((size) => sizeKey(size) === activeSizeKey) ?? null
  const info = state.intrinsics
  const meta = info?.meta ?? {}
  const adaptation = meta.adaptation
  const mismatch = !info && Boolean(state.dataset?.warnings.some((w) => w.includes('分辨率')))
  let status = t('handeye:intrinsicsStatusNone')
  let statusVariant: 'success' | 'outline' | 'destructive' = 'outline'
  if (info) {
    statusVariant = 'success'
    if (info.source === 'factory') status = t('handeye:intrinsicsStatusFactory')
    else if (info.source === 'saved') status = t('handeye:intrinsicsStatusSaved')
    else if (info.source === 'calibrated') status = t('handeye:intrinsicsStatusCalibrated')
    else status = t('handeye:intrinsicsStatusLoaded')
  } else if (mismatch) {
    status = t('handeye:intrinsicsStatusMismatch')
    statusVariant = 'destructive'
  } else if (selectedCamera) {
    status = t('handeye:intrinsicsStatusNeedsCalibration')
  }
  const cameraName =
    meta.name || meta.path || meta.serial || meta.device || t('handeye:intrinsicsUnknownDevice')
  const hasIdentity = Boolean(meta.path || meta.serial || meta.device)
  const matrix = info?.matrix ?? []
  const fx = matrix[0]?.[0]
  const fy = matrix[1]?.[1]
  const cx = matrix[0]?.[2]
  const cy = matrix[1]?.[2]
  const canApplyCamera = Boolean(
    selectedCamera && selectedSize && selectedSize.source && selectedSize.K && selectedSize.dist,
  )
  return (
    <Card className="rounded-[0.875rem]">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle>{t('handeye:intrinsicsTitle')}</CardTitle>
            <Badge variant={statusVariant}>{status}</Badge>
          </div>
          {info ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setDetailsOpen((open) => !open)}
            >
              {detailsOpen
                ? t('handeye:intrinsicsDetailsHide')
                : t('handeye:intrinsicsDetailsShow')}
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {info ? (
            <>
              <span>{t('handeye:intrinsicsCamera', { name: cameraName })}</span>
              <span>
                {t('handeye:intrinsicsResolution', {
                  width: info.width,
                  height: info.height,
                })}
              </span>
              <span>
                {t('handeye:intrinsicsSource', {
                  source: t(INTRINSICS_SOURCE_KEYS[info.source]),
                })}
              </span>
              {info.rms != null ? (
                <span>{t('handeye:intrinsicsRms', { rms: info.rms.toFixed(3) })}</span>
              ) : null}
              {info.source === 'json' && !hasIdentity ? (
                <span>{t('handeye:intrinsicsNoIdentity')}</span>
              ) : null}
            </>
          ) : (
            <span className="whitespace-pre-line">
              {state.dataset
                ? t('handeye:intrinsicsDatasetNeeds', {
                    width: state.dataset.width,
                    height: state.dataset.height,
                  })
                : selectedSize?.warning ||
                  (selectedSize && !selectedSize.source
                    ? t('handeye:intrinsicsSelectedNoSource')
                    : t('handeye:intrinsicsNoneHint'))}
            </span>
          )}
        </div>
        {info && detailsOpen ? (
          <div className="flex flex-col gap-1 rounded-lg border border-line bg-muted/30 px-3 py-2 font-mono text-[11px] leading-5 text-muted-foreground">
            {adaptation ? (
              <>
                <div>
                  {t('handeye:intrinsicsAdaptation', {
                    model:
                      adaptation.original ||
                      t('handeye:intrinsicsAdaptationOriginalUnknown'),
                    count: info.distortion.length,
                  })}
                </div>
                {adaptation.status ? (
                  <div>
                    {t('handeye:intrinsicsAdaptationStatus', { status: adaptation.status })}
                  </div>
                ) : null}
                {adaptation.max_px != null ? (
                  <div>
                    {t('handeye:intrinsicsMaxPx', { px: adaptation.max_px.toFixed(4) })}
                  </div>
                ) : null}
                {adaptation.roundtrip_px != null ? (
                  <div>
                    {t('handeye:intrinsicsRoundtripPx', {
                      px: Number(adaptation.roundtrip_px.toPrecision(4)),
                    })}
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="whitespace-pre-wrap">
              {`fx = ${sig(fx)}    fy = ${sig(fy)} px\ncx = ${sig(cx)}    cy = ${sig(cy)} px`}
            </div>
            <div className="whitespace-pre-wrap">
              {info.distortion
                .map((value, index) => `${DISTORTION_KEYS[index] ?? `c${index}`} = ${sig(value)}`)
                .join('    ')}
            </div>
            {meta.file ? <div className="break-all">{meta.file}</div> : null}
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label={t('handeye:cameraLabel')}
              className="h-7 min-w-0 flex-1 rounded-md border border-line bg-background px-2 text-xs"
              value={activeCameraKey}
              disabled={cameras.length === 0 || vm.busy || vm.scanning}
              onChange={(event) => {
                setCameraKeySel(event.target.value)
                setSizeKeySel('')
              }}
            >
              {cameras.length === 0 ? (
                <option value="">
                  {vm.scanning ? t('common:loading') : t('handeye:cameraNone')}
                </option>
              ) : (
                cameras.map((camera) => (
                  <option key={cameraKey(camera)} value={cameraKey(camera)}>
                    {camera.name} · {camera.path}
                  </option>
                ))
              )}
            </select>
            <select
              aria-label={t('handeye:cameraSizeLabel')}
              className="h-7 rounded-md border border-line bg-background px-2 text-xs tabular-nums"
              value={activeSizeKey}
              disabled={sizes.length === 0 || vm.busy || vm.scanning}
              onChange={(event) => setSizeKeySel(event.target.value)}
            >
              {sizes.map((size) => (
                <option key={sizeKey(size)} value={sizeKey(size)}>
                  {size.width} × {size.height}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              disabled={vm.scanning}
              title={errors.length > 0 ? errors.join('\n') : undefined}
              onClick={() => void vm.refreshCameras()}
            >
              <RefreshCw className={cn('size-3.5', vm.scanning && 'animate-spin')} />
              {t('handeye:refreshCameras')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={vm.busy || vm.scanning}
              onClick={onCalibrate}
            >
              {info ? t('handeye:recalibrateIntrinsics') : t('handeye:calibrateIntrinsics')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={vm.busy || vm.scanning || !canApplyCamera}
              onClick={() => {
                if (!selectedCamera || !selectedSize) return
                vm.applyCameraIntrinsics({
                  backend: selectedCamera.backend,
                  path: selectedCamera.path,
                  width: selectedSize.width,
                  height: selectedSize.height,
                })
              }}
            >
              {t('handeye:applyCameraIntrinsics')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={vm.busy || vm.scanning}
              onClick={() => void vm.importIntrinsics()}
            >
              {info ? t('handeye:replaceIntrinsicsFile') : t('handeye:loadIntrinsicsFile')}
            </Button>
          </div>
          {selectedSize?.warning ? (
            <div className="text-xs text-destructive">{selectedSize.warning}</div>
          ) : null}
          {!selectedSize?.warning && selectedSize && !selectedSize.source ? (
            <div className="text-xs text-muted-foreground">
              {t('handeye:intrinsicsSelectedNoSource')}
            </div>
          ) : null}
          {errors.length > 0 && cameras.length === 0 ? (
            <div className="text-xs text-muted-foreground">
              {t('handeye:scanErrorHint')}
            </div>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}

export function HandeyePage() {
  const { t } = useTranslation(['common', 'handeye'])
  const vm = useHandeye()
  const state = vm.state
  const [calibrationOpen, setCalibrationOpen] = useState(false)
  const [captureOpen, setCaptureOpen] = useState(false)

  // 当前标定方式下还没有数据集时，默认载入对应的内置示例。
  const autoLoadedMode = useRef<string | null>(null)
  useEffect(() => {
    if (!state || state.dataset || vm.busy) return
    if (autoLoadedMode.current === state.mode) return
    autoLoadedMode.current = state.mode
    vm.loadDemo(state.mode)
  }, [state, vm])

  const demoEyeInHandSelected =
    state?.dataset?.source === 'demo' && state.mode === 'eye_in_hand'
  const demoEyeToHandSelected =
    state?.dataset?.source === 'demo' && state.mode === 'eye_to_hand'
  const importedSelected = state?.dataset?.source === 'path'

  const modeItems = [
    {
      key: 'eye_in_hand',
      label: t('handeye:modeEyeInHand'),
      active: state?.mode === 'eye_in_hand',
      disabled: vm.busy,
      onClick: () => vm.setMode('eye_in_hand'),
    },
    {
      key: 'eye_to_hand',
      label: t('handeye:modeEyeToHand'),
      active: state?.mode === 'eye_to_hand',
      disabled: vm.busy,
      onClick: () => vm.setMode('eye_to_hand'),
    },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 bg-muted/10 p-3.5">
      {state == null ? (
        <div className="text-sm text-muted-foreground">{t('common:loading')}</div>
      ) : (
        <>
          <Card className="flex flex-none flex-col gap-2.5 rounded-[0.875rem] px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-ink-strong">
                  {t('handeye:modeLabel')}
                </span>
                <SegmentedControl
                  items={modeItems}
                  ariaLabel={t('handeye:modeLabel')}
                  containerStyle={{
                    display: 'flex',
                    gap: '0.1875rem',
                    background: 'var(--line-soft)',
                    borderRadius: '0.5625rem',
                    padding: '0.1875rem',
                  }}
                  itemStyle={{
                    padding: '0.25rem 0.75rem',
                    borderRadius: '0.4375rem',
                    fontSize: '0.75rem',
                    color: 'var(--ink-subtle)',
                    fontWeight: 500,
                  }}
                  activeItemStyle={{
                    background: 'var(--seg-active)',
                    color: 'var(--ink)',
                    fontWeight: 650,
                    boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.1)',
                  }}
                />
                <span className="text-xs text-muted-foreground">
                  {t('handeye:modeHint')}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink-strong">
                {t('handeye:datasetLabel')}
              </span>
              <Button
                size="sm"
                variant={demoEyeInHandSelected ? 'default' : 'outline'}
                aria-pressed={demoEyeInHandSelected}
                disabled={vm.busy}
                onClick={() => vm.loadDemo('eye_in_hand')}
              >
                {t('handeye:loadDemoEyeInHand')}
              </Button>
              <Button
                size="sm"
                variant={demoEyeToHandSelected ? 'default' : 'outline'}
                aria-pressed={demoEyeToHandSelected}
                disabled={vm.busy}
                onClick={() => vm.loadDemo('eye_to_hand')}
              >
                {t('handeye:loadDemoEyeToHand')}
              </Button>
              <Button
                size="sm"
                variant={importedSelected ? 'default' : 'outline'}
                aria-pressed={importedSelected}
                disabled={vm.busy}
                onClick={() => void vm.importDataset()}
              >
                {t('handeye:importDataset')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={vm.busy}
                onClick={() => setCaptureOpen(true)}
              >
                <Camera className="size-3.5" />
                {t('handeye:liveCapture')}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line-soft pt-2 text-xs text-muted-foreground">
              {state.dataset ? (
                <>
                  <Badge variant="success">{state.dataset.name}</Badge>
                  <span>
                    {state.dataset.source === 'demo'
                      ? t('handeye:sourceDemo')
                      : t('handeye:sourcePath')}
                  </span>
                  <span>
                    {t('handeye:datasetInfo', {
                      samples: state.dataset.samples,
                      width: state.dataset.width,
                      height: state.dataset.height,
                    })}
                  </span>
                  <span>
                    {t('handeye:boardLabel')}:{' '}
                    {state.board
                      ? t('handeye:boardLayout', {
                          squares: `${state.board.squaresX}×${state.board.squaresY}`,
                        })
                      : t('handeye:boardAuto')}
                  </span>
                  {state.intrinsics ? (
                    <span>
                      {t('handeye:intrinsicsSource', {
                        source: t(INTRINSICS_SOURCE_KEYS[state.intrinsics.source]),
                      })}
                    </span>
                  ) : null}
                  {state.dataset.warnings.length > 0 ? (
                    <div className="w-full text-destructive">
                      {state.dataset.warnings.slice(0, 3).join(' · ')}
                    </div>
                  ) : null}
                </>
              ) : (
                <span>{vm.busy ? t('common:loading') : t('handeye:datasetNone')}</span>
              )}
            </div>
          </Card>

          <div className="grid flex-none gap-3 lg:grid-cols-2">
            <BoardCard t={t} state={state} vm={vm} />
            <IntrinsicsCard
              t={t}
              state={state}
              vm={vm}
              onCalibrate={() => setCalibrationOpen(true)}
            />
          </div>

          <div style={WORKSPACE}>
            <ViewsPanel t={t} state={state} vm={vm} />

            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
              <Card className="flex flex-none flex-row flex-wrap items-center justify-between gap-3 rounded-[0.875rem] px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle>{t('handeye:solveTitle')}</CardTitle>
                  <span className="text-xs text-muted-foreground">
                    {t('handeye:viewsSummary', {
                      included: state.included,
                      total: state.views.length,
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  {state.dataset && !state.intrinsics ? (
                    <span className="text-xs text-muted-foreground">
                      {t('handeye:needIntrinsics')}
                    </span>
                  ) : state.dataset && !state.canSolve ? (
                    <span className="text-xs text-muted-foreground">
                      {t('handeye:solveNeedMore')}
                    </span>
                  ) : null}
                  <Button
                    size="sm"
                    disabled={vm.busy || !state.canSolve}
                    onClick={() => vm.solve()}
                  >
                    {t('handeye:solveAction')}
                  </Button>
                </div>
              </Card>

              <ResultCard t={t} state={state} vm={vm} />
            </div>
          </div>

          {calibrationOpen ? (
            <IntrinsicsCalibrationDialog
              t={t}
              state={state}
              vm={vm}
              onClose={() => setCalibrationOpen(false)}
            />
          ) : null}
          {captureOpen ? (
            <CaptureDialog
              t={t}
              state={state}
              vm={vm}
              onClose={() => setCaptureOpen(false)}
            />
          ) : null}
        </>
      )}
    </div>
  )
}
