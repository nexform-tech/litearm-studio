import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
  HandeyeQuality,
  HandeyeState,
  HandeyeViewStatus,
} from '@/lib/handeye/client'
import { useHandeye } from './useHandeye'

function fmt(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—'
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

function StatusBadge({ t, status }: { t: TFunction; status: HandeyeViewStatus }) {
  let label: string
  let variant: 'success' | 'outline' | 'destructive'
  switch (status) {
    case 'pass':
      label = t('handeye:statusPass')
      variant = 'success'
      break
    case 'excluded':
      label = t('handeye:statusExcluded')
      variant = 'outline'
      break
    case 'low_corners':
      label = t('handeye:statusLowCorners')
      variant = 'destructive'
      break
    case 'high_error':
      label = t('handeye:statusHighError')
      variant = 'destructive'
      break
    default:
      label = t('handeye:statusUndetected')
      variant = 'outline'
  }
  return <Badge variant={variant}>{label}</Badge>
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
  if (!result) return null
  const { metrics } = result
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{t('handeye:resultTitle')}</CardTitle>
          <span className="text-xs text-muted-foreground">{t('handeye:methodLabel')}</span>
          <Badge variant="outline">{result.selectedMethod}</Badge>
          <QualityBadge t={t} quality={result.quality} />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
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
                  row.method === result.selectedMethod && 'bg-muted/60',
                )}
                onClick={() => {
                  if (!vm.busy && row.method !== result.selectedMethod) vm.selectMethod(row.method)
                }}
              >
                <TableCell className="font-medium">
                  {row.method}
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

        <div className="flex flex-col gap-1 text-sm">
          <div className="font-medium">{t('handeye:metricsTitle')}</div>
          <div className="text-muted-foreground">
            {t('handeye:metricsMedian', {
              mm: fmt(metrics.median_translation_mm),
              deg: fmt(metrics.median_rotation_deg),
            })}
          </div>
          <div className="text-muted-foreground">
            {t('handeye:metricsMax', {
              mm: fmt(metrics.max_translation_mm),
              deg: fmt(metrics.max_rotation_deg),
            })}
          </div>
          <div className="text-muted-foreground">
            {t('handeye:metricsSpread', {
              mm: fmt(metrics.constant_frame_spread_mm),
              deg: fmt(metrics.constant_frame_spread_deg),
            })}
          </div>
        </div>

        <div className="flex flex-col gap-1 text-sm">
          <div className="font-medium">{t('handeye:diversityTitle')}</div>
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
            <span>
              {t('handeye:diversityMedian')}:{' '}
              {fmt(result.poseDiversity.median_relative_rotation_deg, 2)}°
            </span>
            <span>
              {t('handeye:diversityMax')}: {fmt(result.poseDiversity.max_relative_rotation_deg, 2)}°
            </span>
            <span>
              {t('handeye:diversitySpan')}: {fmt(result.poseDiversity.translation_span_mm, 1)} mm
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">{t('handeye:transformsTitle')}</div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {result.transforms.map((transform) => (
              <div key={transform.name} className="rounded-lg border border-line p-3 text-sm">
                <div className="mb-1.5 font-medium">{transformLabel(t, transform.name)}</div>
                <pre className="overflow-x-auto font-mono text-xs leading-5">
                  {transform.matrix.map((row) => row.map((v) => fmt(v, 5)).join('  ')).join('\n')}
                </pre>
                <div className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                  <div>
                    {t('handeye:translation')}:{' '}
                    {transform.summary.translation_m.map((v) => fmt(v, 4)).join(', ')}
                  </div>
                  <div>
                    {t('handeye:rpy')}: {transform.summary.rpy_deg.map((v) => fmt(v, 2)).join(', ')}
                  </div>
                  <div>
                    {t('handeye:rotationAngle')}: {fmt(transform.summary.rotation_angle_deg, 2)}°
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
          {state.lastExport ? (
            <span className="text-xs text-muted-foreground">
              {t('handeye:lastExport', { path: state.lastExport.path })}
            </span>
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

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t('handeye:title')}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {state == null ? (
            <div className="text-sm text-muted-foreground">{t('common:loading')}</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground">
                  {t('handeye:modeLabel')}
                </span>
                <div className="flex gap-1.5">
                  <Button
                    size="sm"
                    variant={state.mode === 'eye_in_hand' ? 'default' : 'outline'}
                    disabled={vm.busy}
                    onClick={() => vm.setMode('eye_in_hand')}
                  >
                    {t('handeye:modeEyeInHand')}
                  </Button>
                  <Button
                    size="sm"
                    variant={state.mode === 'eye_to_hand' ? 'default' : 'outline'}
                    disabled={vm.busy}
                    onClick={() => vm.setMode('eye_to_hand')}
                  >
                    {t('handeye:modeEyeToHand')}
                  </Button>
                </div>
                <span className="text-xs text-muted-foreground">{t('handeye:modeHint')}</span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground">
                  {t('handeye:datasetLabel')}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={vm.busy}
                  onClick={() => vm.loadDemo('eye_in_hand')}
                >
                  {t('handeye:loadDemoEyeInHand')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={vm.busy}
                  onClick={() => vm.loadDemo('eye_to_hand')}
                >
                  {t('handeye:loadDemoEyeToHand')}
                </Button>
                <Button size="sm" disabled={vm.busy} onClick={() => void vm.importDataset()}>
                  {t('handeye:importDataset')}
                </Button>
              </div>

              {state.dataset ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <Badge variant="success">{state.dataset.name}</Badge>
                  <span className="text-muted-foreground">
                    {state.dataset.source === 'demo'
                      ? t('handeye:sourceDemo')
                      : t('handeye:sourcePath')}
                  </span>
                  <span className="text-muted-foreground">
                    {t('handeye:datasetInfo', {
                      samples: state.dataset.samples,
                      width: state.dataset.width,
                      height: state.dataset.height,
                    })}
                  </span>
                  {state.board ? (
                    <span className="text-muted-foreground">
                      {t('handeye:boardLabel')}:{' '}
                      {t('handeye:boardLayout', {
                        squares: `${state.board.squaresX}×${state.board.squaresY}`,
                      })}
                    </span>
                  ) : null}
                  <span className="text-muted-foreground">{t('handeye:intrinsicsNote')}</span>
                </div>
              ) : (
                <div className="text-sm text-muted-foreground">{t('handeye:datasetNone')}</div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {state ? (
        <>
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{t('handeye:viewsTitle')}</CardTitle>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="text-xs text-muted-foreground">{t('handeye:filterLabel')}</span>
                  <label className="flex items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      {t('handeye:minCorners')}
                    </span>
                    <NumberField
                      className="h-7 w-16"
                      value={state.thresholds.minCorners}
                      min={1}
                      max={64}
                      step={1}
                      disabled={vm.busy}
                      onCommit={(v) => vm.setThresholds({ min_corners: v })}
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      {t('handeye:maxReproj')}
                    </span>
                    <NumberField
                      className="h-7 w-20"
                      value={state.thresholds.maxReprojPx}
                      min={0.1}
                      max={100}
                      step={0.1}
                      digits={2}
                      disabled={vm.busy}
                      onCommit={(v) => vm.setThresholds({ max_reproj_px: v })}
                    />
                  </label>
                  <span className="text-xs text-muted-foreground">
                    {t('handeye:viewsSummary', {
                      included: state.included,
                      total: state.views.length,
                    })}
                  </span>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {state.views.length === 0 ? (
                <div className="text-sm text-muted-foreground">{t('handeye:viewsEmpty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('handeye:colIndex')}</TableHead>
                      <TableHead>{t('handeye:colCorners')}</TableHead>
                      <TableHead>{t('handeye:colReproj')}</TableHead>
                      <TableHead>{t('handeye:colStatus')}</TableHead>
                      <TableHead className="text-right">{t('handeye:colAction')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {state.views.map((view) => (
                      <TableRow key={view.index}>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <img
                              src={`/api/handeye/image?index=${view.index}`}
                              alt={view.image}
                              className="h-10 w-14 rounded object-cover"
                            />
                            <span className="font-mono text-xs">{view.index}</span>
                          </div>
                        </TableCell>
                        <TableCell className="tabular-nums">{view.nCorners ?? '—'}</TableCell>
                        <TableCell className="tabular-nums">
                          {view.reprojPx == null ? '—' : view.reprojPx.toFixed(3)}
                        </TableCell>
                        <TableCell>
                          <StatusBadge t={t} status={view.status} />
                        </TableCell>
                        <TableCell className="text-right">
                          {view.status === 'undetected' ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : (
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
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>{t('handeye:solveTitle')}</CardTitle>
                <div className="flex items-center gap-2">
                  {state.dataset && !state.canSolve ? (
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
              </div>
            </CardHeader>
            {!state.result ? (
              <CardContent>
                <div className="text-sm text-muted-foreground">{t('handeye:resultEmpty')}</div>
              </CardContent>
            ) : null}
          </Card>

          <ResultCard t={t} state={state} vm={vm} />
        </>
      ) : null}
    </div>
  )
}
