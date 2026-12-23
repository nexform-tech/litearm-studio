import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  Download,
  FileDown,
  FileUp,
  RefreshCw,
  RotateCcw,
  Undo2,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { pickFileThroughDaemon } from '@/lib/pickFile'
import type {
  TuningCatalog,
  TuningDiff,
  TuningGlobalParam,
  TuningHyyApplyResult,
  TuningHyyPreview,
  TuningJointParam,
  TuningPresetPreview,
} from '@/lib/arm'
import { TuningGuideView } from './TuningGuideView'
import { ConfirmDialog, DiffDialog, HyyResultDialog, type DiffRowView, type DiffSectionView } from './TuningDialogs'
import { firmwareCodeText, motionRangeText, validationErrorText, writePortText } from './format'
import { useTuningState, type CellView } from './useTuningState'
import {
  effectiveJointHi,
  formatLeafValue,
  isSafetyLeaf,
  localized,
} from './validation'

function num(v: number): string {
  return String(Number(v.toPrecision(6)))
}

function jointRowRange(t: (k: string, o?: Record<string, unknown>) => string, catalog: TuningCatalog, p: TuningJointParam): string {
  if (p.hiByJoint && p.hiByJoint.length > 0) {
    return t('tuning:table.rangeByJoint', {
      lo: num(p.lo),
      values: p.hiByJoint.map(num).join('/'),
      unit: p.unit,
    })
  }
  if (p.key === 'tau_max') {
    return t('tuning:table.rangeByJoint', {
      lo: num(p.lo),
      values: catalog.tauHardMax.map(num).join('/'),
      unit: p.unit,
    })
  }
  return t('tuning:table.range', { lo: num(p.lo), hi: num(p.hi), unit: p.unit })
}

function motionRowRange(t: (k: string, o?: Record<string, unknown>) => string, mp: TuningCatalog['motion'][number]): string {
  if (mp.hiByJoint && mp.hiByJoint.length > 0) {
    return t('tuning:table.rangeByJoint', {
      lo: num(mp.lo),
      values: mp.hiByJoint.map(num).join('/'),
      unit: mp.unit,
    })
  }
  return t('tuning:table.range', { lo: num(mp.lo), hi: num(mp.hi), unit: mp.unit })
}

function globalRange(t: (k: string, o?: Record<string, unknown>) => string, gp: TuningGlobalParam): string {
  if (gp.model) return t('tuning:validation.model')
  if (gp.choices) return t('tuning:validation.choices', { choices: gp.choices.map(num).join(' / ') })
  return t('tuning:table.range', { lo: num(gp.lo), hi: num(gp.hi), unit: gp.unit })
}

function CellInput({
  cell,
  disabled,
  onChange,
  tooltip,
  ariaLabel,
  className,
}: {
  cell: CellView
  disabled: boolean
  onChange: (raw: string) => void
  tooltip?: string
  ariaLabel?: string
  className?: string
}) {
  const { t } = useTranslation(['tuning'])
  const invalid = cell.status === 'invalid' || cell.status === 'failed'
  const changed = cell.status === 'changed'
  const errorText =
    cell.status === 'invalid' && cell.error
      ? validationErrorText(t, cell.error)
      : cell.status === 'failed'
        ? t('tuning:validation.writeFailed', { message: firmwareCodeText(t, cell.failureCode) })
        : null
  return (
    <div className={cn('flex min-w-0 flex-col', className)}>
      <input
        type="text"
        inputMode="decimal"
        value={cell.raw}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        title={tooltip}
        className={cn(
          'h-6 w-full min-w-[4.25rem] rounded border bg-transparent px-1.5 text-right font-mono text-[11px] tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60',
          changed && 'border-amber-400 bg-amber-50 dark:bg-amber-950/30',
          invalid && 'border-red-400 bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-300',
          !changed && !invalid && 'border-input',
        )}
      />
      {errorText ? (
        <span className="mt-0.5 text-[10px] leading-tight text-destructive">{errorText}</span>
      ) : null}
    </div>
  )
}

function GlobalField({
  gp,
  cells,
  disabled,
  onEdit,
}: {
  gp: TuningGlobalParam
  cells: Record<string, CellView>
  disabled: boolean
  onEdit: (label: string, raw: string) => void
}) {
  const { t, i18n } = useTranslation(['common', 'tuning'])
  const lang = i18n.language
  const label = localized(gp.label, lang)
  const range = globalRange(t, gp)
  const tooltip = t('tuning:table.tooltip', {
    role: localized(gp.role, lang),
    hint: localized(gp.hint, lang),
    detail: localized(gp.detail, lang),
    range,
    write: `0x28 item ${gp.item}`,
  })
  const isSelect = gp.model || (gp.choices != null && gp.choices.length > 0)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[0.75rem] font-medium text-foreground" title={tooltip}>
          {label}
        </span>
        <span className="font-mono text-[10px] text-muted-foreground" title={range}>
          {range}
        </span>
      </div>
      {isSelect ? (
        (() => {
          const cell = cells[`global.${gp.key}`]
          if (!cell) return null
          const options = gp.model ? [0, 1, 2] : (gp.choices ?? [])
          const changed = cell.status === 'changed'
          const failed = cell.status === 'failed'
          return (
            <div className="flex flex-col">
              <Select
                value={cell.raw}
                disabled={disabled}
                onValueChange={(v) => onEdit(`global.${gp.key}`, v)}
              >
                <SelectTrigger
                  aria-label={label}
                  title={tooltip}
                  className={cn(
                    'h-7 w-full text-xs',
                    changed && 'border-amber-400 bg-amber-50 dark:bg-amber-950/30',
                    failed && 'border-red-400 bg-red-50 dark:bg-red-950/30',
                  )}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((v) => (
                    <SelectItem key={v} value={String(v)}>
                      {gp.model
                        ? t(`tuning:global.frictionModel.${v}`)
                        : `${num(v)} ${gp.unit}`.trim()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {failed ? (
                <span className="mt-0.5 text-[10px] text-destructive">
                  {t('tuning:validation.writeFailed', {
                    message: firmwareCodeText(t, cell.failureCode),
                  })}
                </span>
              ) : null}
            </div>
          )
        })()
      ) : gp.isArray ? (
        <div className="flex gap-1.5">
          {gp.subs.map((sub) => {
            const leaf = `global.${gp.key}[${sub}]`
            const cell = cells[leaf]
            if (!cell) return null
            const axis = ['x', 'y', 'z'][sub] ?? String(sub)
            return (
              <div key={sub} className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[10px] text-muted-foreground">{axis}</span>
                <CellInput
                  cell={cell}
                  disabled={disabled}
                  onChange={(raw) => onEdit(leaf, raw)}
                  tooltip={tooltip}
                  ariaLabel={`${label} ${axis}`}
                  className="min-w-0"
                />
              </div>
            )
          })}
        </div>
      ) : (
        (() => {
          const leaf = `global.${gp.key}`
          const cell = cells[leaf]
          if (!cell) return null
          return (
            <CellInput
              cell={cell}
              disabled={disabled}
              onChange={(raw) => onEdit(leaf, raw)}
              tooltip={tooltip}
              ariaLabel={label}
            />
          )
        })()
      )}
    </div>
  )
}

function diffRows(
  catalog: TuningCatalog,
  diffs: TuningDiff[],
  include: (label: string) => boolean,
): DiffRowView[] {
  return diffs
    .filter((d) => include(d.label))
    .map((d) => ({
      label: d.label,
      oldText: formatLeafValue(catalog, d.label, d.old),
      newText: formatLeafValue(catalog, d.label, d.new),
      safety: isSafetyLeaf(catalog, d.label),
    }))
}

type ConfirmKind = 'saveFlash' | 'factory' | 'revertModel' | null

export function TuningPage() {
  const { t, i18n } = useTranslation(['common', 'tuning'])
  const lang = i18n.language
  const vm = useTuningState()
  const [tab, setTab] = useState<'parameters' | 'guide'>('parameters')
  const [showApplyDiff, setShowApplyDiff] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmKind>(null)
  const [presetPreview, setPresetPreview] = useState<TuningPresetPreview | null>(null)
  const [presetFlashSave, setPresetFlashSave] = useState(true)
  const [hyyPreview, setHyyPreview] = useState<TuningHyyPreview | null>(null)
  const [hyyStage, setHyyStage] = useState<'asymmetry' | 'diff' | null>(null)
  const [hyyFlashSave, setHyyFlashSave] = useState(true)
  const [hyyResult, setHyyResult] = useState<TuningHyyApplyResult | null>(null)

  const catalog = vm.catalog
  const armDisabled = vm.stateKnown && !vm.enabled
  const busy = vm.saving || vm.loading
  const canEdit = vm.canEdit && !busy

  const pickPath = async (kind: 'data' | 'yaml'): Promise<string | null> => {
    const outcome = await pickFileThroughDaemon(undefined, kind)
    if (outcome.kind === 'picked') return outcome.path
    if (outcome.kind === 'unavailable') vm.showAlert('error', t('tuning:toast.pickUnavailable'))
    return null
  }

  const onImportPreset = async () => {
    if (!vm.snapshot || busy) return
    const path = await pickPath('data')
    if (!path) return
    const preview = await vm.previewPreset(path)
    if (!preview) return
    setPresetPreview(preview)
    setPresetFlashSave(armDisabled)
  }

  const onImportHyy = async () => {
    if (!vm.snapshot || busy) return
    if (!vm.snapshot.modelSupported) {
      vm.showAlert('error', t('tuning:confirm.modelUnsupportedBody'))
      return
    }
    if (vm.enabled) {
      vm.showAlert('error', t('tuning:gate.mustDisable'))
      return
    }
    const path = await pickPath('yaml')
    if (!path) return
    const preview = await vm.previewHyy(path)
    if (!preview) return
    setHyyPreview(preview)
    setHyyFlashSave(armDisabled)
    if (preview.suspicious.length > 0) {
      setHyyStage('asymmetry')
    } else {
      setHyyStage('diff')
    }
  }

  const cancelAsymmetry = () => {
    console.info('[tuning] friction asymmetry warning: operator chose cancel')
    setHyyStage(null)
    setHyyPreview(null)
    vm.showAlert('info', t('tuning:toast.importCancelled'))
  }

  const continueAsymmetry = () => {
    console.info('[tuning] friction asymmetry warning: operator chose continue')
    setHyyStage('diff')
  }

  const onConfirmHyy = async () => {
    if (!hyyPreview) return
    const preview = hyyPreview
    setHyyStage(null)
    setHyyPreview(null)
    const res = await vm.applyHyy(preview, armDisabled && hyyFlashSave, preview.suspicious.length > 0)
    if (res) setHyyResult(res)
  }

  const onConfirmPreset = async () => {
    if (!presetPreview) return
    const preview = presetPreview
    setPresetPreview(null)
    await vm.applyPreset(preview, armDisabled && presetFlashSave)
  }

  const applySections: DiffSectionView[] = [
    { title: t('tuning:diff.sectionJoints'), rows: vm.diff.joints },
    { title: t('tuning:diff.sectionGlobals'), rows: vm.diff.globals },
    { title: t('tuning:diff.sectionMask'), rows: vm.diff.mask },
    { title: t('tuning:diff.sectionMotion'), rows: vm.diff.motion },
  ].filter((s) => s.rows.length > 0)

  const presetSections: DiffSectionView[] = presetPreview && catalog
    ? [
        {
          title: t('tuning:diff.sectionJoints'),
          rows: diffRows(catalog, presetPreview.diffs, (l) => l.startsWith('J')),
        },
        {
          title: t('tuning:diff.sectionGlobals'),
          rows: diffRows(catalog, presetPreview.diffs, (l) => l.startsWith('global.')),
        },
      ]
    : []

  const hyySections: DiffSectionView[] = hyyPreview && catalog
    ? [
        {
          title: t('tuning:diff.sectionFriction'),
          rows: diffRows(catalog, hyyPreview.frictionDiffs, (l) => l.startsWith('J')),
        },
        { title: t('tuning:diff.sectionGlobalUnchanged'), rows: [], emptyText: '—' },
        {
          title: t('tuning:diff.sectionModel', { count: hyyPreview.modelDiffs.length }),
          rows: diffRows(catalog, hyyPreview.modelDiffs, () => true),
        },
      ]
    : []

  const hyyNotes = hyyPreview && hyyPreview.suspicious.length > 0
    ? [
        t('tuning:diff.asymmetryConfirmed', {
          items: hyyPreview.suspicious
            .map((x) => `J${x.joint} ${x.infinite ? '∞' : (x.ratio ?? 0).toFixed(2)}×`)
            .join(' · '),
        }),
      ]
    : undefined

  const statusLine = (() => {
    if (!vm.connected) return t('tuning:status.disconnected')
    if (vm.readError) return vm.readError
    if (vm.loading && !vm.snapshot) return t('tuning:status.loading')
    if (!vm.snapshot) return t('tuning:status.notRead')
    return t('tuning:status.readCount', {
      joints: vm.readableJoints,
      mask: vm.baselineMask,
      maskHex: vm.baselineMask.toString(16).toUpperCase(),
    })
  })()

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-muted/10 p-6">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">
              {t('tuning:header.title')}
            </h1>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('tuning:header.subtitle')}</p>
          </div>
          <div className="flex items-center gap-2">
            {vm.connected ? (
              <Badge variant="success" className="gap-1.5 py-1 text-xs">
                <span className="size-2 rounded-full bg-success" />
                {t('common:connected')}
              </Badge>
            ) : (
              <Badge variant="outline" className="gap-1.5 py-1 text-xs text-muted-foreground">
                {t('common:disconnected')}
              </Badge>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!vm.connected || busy}
              onClick={() => void vm.refresh()}
            >
              <RefreshCw className={vm.loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
              {t('tuning:actions.refresh')}
            </Button>
          </div>
        </div>

        <Tabs value={tab} onValueChange={(v) => setTab(v as 'parameters' | 'guide')} className="w-full space-y-4">
          <TabsList className="grid h-auto w-fit grid-cols-2 gap-1 rounded-xl bg-muted/60 p-1">
            <TabsTrigger value="parameters" className="h-8 rounded-lg px-4 text-xs font-semibold">
              {t('tuning:tabs.parameters')}
            </TabsTrigger>
            <TabsTrigger value="guide" className="h-8 rounded-lg px-4 text-xs font-semibold">
              {t('tuning:tabs.guide')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="parameters" className="flex flex-col gap-4 focus-visible:outline-none">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!vm.connected || !vm.snapshot || busy}
                onClick={() => void onImportPreset()}
              >
                <FileUp className="size-3.5" />
                {t('tuning:actions.importPreset')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!vm.connected || busy}
                onClick={() => void vm.exportPreset()}
              >
                <FileDown className="size-3.5" />
                {t('tuning:actions.export')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!vm.connected || !vm.snapshot || busy || !vm.snapshot.modelSupported}
                title={vm.snapshot && !vm.snapshot.modelSupported ? t('tuning:model.unsupported') : undefined}
                onClick={() => void onImportHyy()}
              >
                <FileUp className="size-3.5" />
                {t('tuning:actions.importHyy')}
              </Button>
              <div className="flex-1" />
              <Button
                size="sm"
                variant="outline"
                disabled={!vm.connected || busy || !armDisabled}
                title={!armDisabled ? t('tuning:status.flashNeedsDisabled') : undefined}
                onClick={() => setConfirm('saveFlash')}
              >
                <Download className="size-3.5" />
                {t('tuning:actions.saveFlash')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!vm.connected || busy || !armDisabled}
                title={!armDisabled ? t('tuning:status.flashNeedsDisabled') : undefined}
                onClick={() => setConfirm('factory')}
              >
                <RotateCcw className="size-3.5" />
                {t('tuning:actions.restoreFactory')}
              </Button>
            </div>

            <div className="flex flex-col gap-1">
              <p className="text-xs text-muted-foreground">{statusLine}</p>
              {vm.connected && vm.enabled ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  {t('tuning:status.enabledWarning')}
                </p>
              ) : null}
              {vm.connected && !vm.stateKnown && vm.snapshot ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  {t('tuning:status.stateUnknown')}
                </p>
              ) : null}
            </div>

            {vm.catalogError ? (
              <Card className="rounded-[0.875rem] p-5 text-sm text-destructive">
                {t('tuning:guide.loadFailed', { message: vm.catalogError })}
              </Card>
            ) : !catalog ? (
              <Card className="rounded-[0.875rem] p-5 text-sm text-muted-foreground">
                {t('tuning:guide.loading')}
              </Card>
            ) : !vm.snapshot ? (
              <Card className="rounded-[0.875rem] p-5 text-sm text-muted-foreground">
                {vm.readError ? (
                  <span className="text-destructive">{vm.readError}</span>
                ) : vm.connected && !vm.loading ? (
                  <div className="flex flex-col items-start gap-3">
                    <span>{t('tuning:status.notRead')}</span>
                    <Button size="sm" variant="outline" onClick={() => void vm.refresh()}>
                      <RefreshCw className="size-3.5" />
                      {t('tuning:actions.refresh')}
                    </Button>
                  </div>
                ) : (
                  t('tuning:status.loading')
                )}
              </Card>
            ) : (
              <>
                {/* ---------------- Joint parameters ---------------- */}
                <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="text-sm font-bold text-foreground">
                      {t('tuning:diff.sectionJoints')}
                    </h2>
                    <span className="text-[11px] text-muted-foreground">
                      {t('tuning:status.legend')}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[900px] text-xs">
                      <thead className="text-[0.75rem] text-muted-foreground">
                        <tr>
                          <th className="w-64 py-1 pr-2 text-left font-medium">
                            {t('tuning:table.param')}
                          </th>
                          {Array.from({ length: catalog.numJoints }, (_, j) => (
                            <th key={j} className="py-1 px-0.5 text-center font-medium whitespace-nowrap">
                              {t('tuning:table.jointName', { n: j + 1 })}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {vm.visibleJointParams.map((p) => {
                          const rowRange = jointRowRange(t, catalog, p)
                          const rowTooltip = t('tuning:table.tooltip', {
                            role: localized(p.role, lang),
                            hint: localized(p.hint, lang),
                            detail: localized(p.detail, lang),
                            range: rowRange,
                            write: writePortText(t, p),
                          })
                          return (
                            <tr key={p.key} className="border-t align-top">
                              <td className="py-1 pr-2">
                                <div className="flex items-center gap-1" title={rowTooltip}>
                                  <span className="text-[0.75rem] font-medium text-foreground">
                                    {localized(p.label, lang)}
                                  </span>
                                  {p.safety ? (
                                    <AlertTriangle className="size-3 flex-none text-amber-600" />
                                  ) : null}
                                </div>
                                <div className="text-[10px] text-muted-foreground">
                                  {rowRange}
                                </div>
                              </td>
                              {Array.from({ length: catalog.numJoints }, (_, j) => {
                                if (j >= vm.readableJoints) {
                                  return (
                                    <td
                                      key={j}
                                      className="py-1 px-0.5 text-center text-muted-foreground"
                                      title={t('tuning:table.readOnlyJoint')}
                                    >
                                      —
                                    </td>
                                  )
                                }
                                const label = `J${j + 1}.${p.key}`
                                const cell = vm.jointCells[label]
                                if (!cell) return <td key={j} />
                                const cellTooltip = t('tuning:table.tooltip', {
                                  role: localized(p.role, lang),
                                  hint: localized(p.hint, lang),
                                  detail: localized(p.detail, lang),
                                  range: t('tuning:table.range', {
                                    lo: num(p.lo),
                                    hi: num(effectiveJointHi(catalog, p, j)),
                                    unit: p.unit,
                                  }),
                                  write: writePortText(t, p),
                                })
                                return (
                                  <td key={j} className="py-1 px-0.5 align-top">
                                    <CellInput
                                      cell={cell}
                                      disabled={!canEdit}
                                      onChange={(raw) => vm.setEdit(label, raw)}
                                      tooltip={cellTooltip}
                                      ariaLabel={label}
                                    />
                                  </td>
                                )
                              })}
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{t('tuning:table.jointHint')}</p>
                </Card>

                {/* ---------------- Global parameters ---------------- */}
                <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                  <div>
                    <h2 className="text-sm font-bold text-foreground">
                      {t('tuning:global.title')}
                    </h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t('tuning:global.desc')}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {vm.visibleGlobals.map((gp) => (
                      <GlobalField
                        key={gp.key}
                        gp={gp}
                        cells={vm.globalCells}
                        disabled={!canEdit}
                        onEdit={vm.setEdit}
                      />
                    ))}
                  </div>
                </Card>

                {/* ---------------- ff_mask ---------------- */}
                <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="text-sm font-bold text-foreground">{t('tuning:ff.title')}</h2>
                    <span
                      className={cn(
                        'font-mono text-xs tabular-nums',
                        vm.maskChanged ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-muted-foreground',
                      )}
                    >
                      {t('tuning:ff.current', {
                        mask: vm.maskValue,
                        hex: vm.maskValue.toString(16).toUpperCase(),
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {catalog.ffBits.map((bit) => {
                      const on = (vm.maskValue & (1 << bit.bit)) !== 0
                      const short = t(`tuning:ff.short.${bit.name}`)
                      return (
                        <label
                          key={bit.bit}
                          title={localized(bit.detail, lang)}
                          className={cn(
                            'flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors',
                            on ? 'border-primary/50 bg-muted/60' : 'border-input',
                            !canEdit && 'cursor-not-allowed opacity-60',
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!canEdit}
                            onChange={() => vm.toggleFfBit(bit.bit)}
                            className="size-3.5 accent-primary"
                          />
                          <span className="font-mono font-semibold">{short}</span>
                          <span>{localized(bit.label, lang)}</span>
                        </label>
                      )
                    })}
                  </div>
                  {vm.maskFailure ? (
                    <p className="text-xs text-destructive">
                      {t('tuning:ff.writeFailed', {
                        message: firmwareCodeText(t, vm.maskFailure.code),
                      })}
                    </p>
                  ) : null}
                </Card>

                {/* ---------------- Motion limits ---------------- */}
                <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                  <div>
                    <h2 className="text-sm font-bold text-foreground">
                      {t('tuning:motion.title')}
                    </h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t('tuning:motion.ramOnly')}
                    </p>
                  </div>
                  {!vm.snapshot.motion.supported ? (
                    <p className="text-xs text-muted-foreground">{t('tuning:motion.unsupported')}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[900px] text-xs">
                        <thead className="text-[0.75rem] text-muted-foreground">
                          <tr>
                            <th className="w-64 py-1 pr-2 text-left font-medium">
                              {t('tuning:table.param')}
                            </th>
                            {Array.from({ length: catalog.numJoints }, (_, j) => (
                              <th key={j} className="py-1 px-0.5 text-center font-medium whitespace-nowrap">
                                {t('tuning:table.jointName', { n: j + 1 })}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {catalog.motion.map((mp) => (
                            <tr key={mp.key} className="border-t align-top">
                              <td className="py-1 pr-2">
                                <div
                                  className="text-[0.75rem] font-medium text-foreground"
                                  title={localized(mp.hint, lang)}
                                >
                                  {localized(mp.label, lang)}
                                </div>
                                <div className="text-[10px] text-muted-foreground">
                                  {motionRowRange(t, mp)}
                                </div>
                              </td>
                              {Array.from({ length: catalog.numJoints }, (_, j) => {
                                if (j >= vm.readableJoints) {
                                  return (
                                    <td
                                      key={j}
                                      className="py-1 px-0.5 text-center text-muted-foreground"
                                      title={t('tuning:table.readOnlyJoint')}
                                    >
                                      —
                                    </td>
                                  )
                                }
                                const label = `motion.J${j + 1}.${mp.key}`
                                const cell = vm.motionCells[label]
                                if (!cell) return <td key={j} />
                                return (
                                  <td key={j} className="py-1 px-0.5 align-top">
                                    <CellInput
                                      cell={cell}
                                      disabled={!canEdit}
                                      onChange={(raw) => vm.setEdit(label, raw)}
                                      tooltip={`${localized(mp.hint, lang)} · ${motionRangeText(t, mp, j)}`}
                                      ariaLabel={label}
                                    />
                                  </td>
                                )
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>

                {/* ---------------- Dynamics model ---------------- */}
                <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                  <h2 className="text-sm font-bold text-foreground">{t('tuning:model.title')}</h2>
                  {!vm.snapshot.modelSupported ? (
                    <p className="text-xs text-muted-foreground">{t('tuning:model.unsupported')}</p>
                  ) : !vm.snapshot.model ? (
                    <p className="text-xs text-muted-foreground">{t('tuning:model.unreadable')}</p>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Badge variant={vm.snapshot.model.status.override ? 'default' : 'outline'}>
                        {vm.snapshot.model.status.override
                          ? t('tuning:model.imported')
                          : t('tuning:model.factory')}
                      </Badge>
                      {vm.snapshot.model.status.staged_mask ? (
                        <span className="font-mono text-muted-foreground">
                          {t('tuning:model.staged', {
                            mask: vm.snapshot.model.status.staged_mask.toString(16).toUpperCase().padStart(3, '0'),
                          })}
                        </span>
                      ) : null}
                      {vm.snapshot.model.status.dirty ? (
                        <span className="text-amber-700 dark:text-amber-400">
                          {t('tuning:model.unsaved')}
                        </span>
                      ) : null}
                    </div>
                  )}
                  {vm.snapshot.modelSupported ? (
                    <div>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!vm.connected || busy || !armDisabled || !vm.snapshot.model}
                        title={!armDisabled ? t('tuning:gate.mustDisable') : undefined}
                        onClick={() => setConfirm('revertModel')}
                      >
                        <Undo2 className="size-3.5" />
                        {t('tuning:model.revert')}
                      </Button>
                    </div>
                  ) : null}
                </Card>

                {vm.changedCount > 0 || vm.hasValidationErrors ? (
                  <div className="sticky bottom-0 z-10">
                    <Card className="flex flex-row flex-wrap items-center gap-2 rounded-[0.875rem] bg-card px-4 py-2.5 shadow-md">
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {vm.hasValidationErrors
                          ? t('tuning:toast.fixErrors')
                          : t('tuning:status.unsaved', { count: vm.changedCount })}
                      </span>
                      <div className="flex-1" />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={vm.clearEdits}
                      >
                        {t('tuning:actions.discard')}
                      </Button>
                      <Button
                        size="sm"
                        disabled={vm.changedCount === 0 || vm.hasValidationErrors || !canEdit}
                        onClick={() => setShowApplyDiff(true)}
                      >
                        {t('tuning:actions.apply')}
                      </Button>
                    </Card>
                  </div>
                ) : null}
              </>
            )}
          </TabsContent>

          <TabsContent value="guide" className="focus-visible:outline-none">
            {vm.catalogError ? (
              <Card className="rounded-[0.875rem] p-5 text-sm text-destructive">
                {t('tuning:guide.loadFailed', { message: vm.catalogError })}
              </Card>
            ) : catalog ? (
              <TuningGuideView catalog={catalog} />
            ) : (
              <Card className="rounded-[0.875rem] p-5 text-sm text-muted-foreground">
                {t('tuning:guide.loading')}
              </Card>
            )}
          </TabsContent>
        </Tabs>
      </div>

      <DiffDialog
        open={showApplyDiff}
        title={t('tuning:diff.applyTitle')}
        sections={applySections}
        enabledWarning={vm.enabled}
        confirmLabel={t('tuning:actions.applyConfirm')}
        cancelLabel={t('tuning:actions.cancel')}
        busy={vm.saving}
        onCancel={() => setShowApplyDiff(false)}
        onConfirm={() => {
          setShowApplyDiff(false)
          void vm.applyChanges()
        }}
      />

      <DiffDialog
        open={presetPreview !== null}
        title={t('tuning:diff.presetTitle')}
        info={presetPreview?.name}
        sections={presetSections}
        enabledWarning={vm.enabled}
        saveFlash={{
          checked: presetFlashSave && armDisabled,
          onChange: setPresetFlashSave,
          disabled: !armDisabled,
        }}
        confirmLabel={t('tuning:actions.applyConfirm')}
        cancelLabel={t('tuning:actions.cancel')}
        busy={vm.saving}
        onCancel={() => setPresetPreview(null)}
        onConfirm={() => void onConfirmPreset()}
      />

      <ConfirmDialog
        open={hyyStage === 'asymmetry'}
        title={t('tuning:confirm.asymmetryTitle')}
        confirmLabel={t('tuning:confirm.asymmetryContinue')}
        cancelLabel={t('tuning:confirm.asymmetryCancel')}
        destructive
        defaultCancel
        onCancel={cancelAsymmetry}
        onConfirm={continueAsymmetry}
      >
        <p className="font-semibold text-destructive">
          {t('tuning:confirm.asymmetryHead', { count: hyyPreview?.suspicious.length ?? 0 })}
        </p>
        <p className="text-xs">{t('tuning:confirm.asymmetryCriterion')}</p>
        <ul className="space-y-1 rounded-lg border bg-muted/30 p-2 font-mono text-[11px] text-foreground">
          {(hyyPreview?.suspicious ?? []).map((x) => (
            <li key={x.joint}>
              {t('tuning:confirm.asymmetryJoint', {
                joint: x.joint,
                a: x.a.toFixed(3),
                b: x.b.toFixed(3),
                ratio: x.infinite ? '∞' : (x.ratio ?? 0).toFixed(2),
                delta: x.delta.toFixed(3),
              })}
            </li>
          ))}
        </ul>
        <p className="text-xs leading-relaxed">{t('tuning:confirm.asymmetryBody')}</p>
      </ConfirmDialog>

      <DiffDialog
        open={hyyStage === 'diff' && hyyPreview !== null}
        title={t('tuning:diff.hyyTitle')}
        info={
          hyyPreview
            ? t('tuning:diff.hyyInfo', {
                name: hyyPreview.name,
                sha: hyyPreview.sha256_16,
                version: hyyPreview.version,
                unmapped: hyyPreview.unmapped.length,
              })
            : undefined
        }
        sections={hyySections}
        notes={hyyNotes}
        unmapped={hyyPreview?.unmapped}
        enabledWarning={vm.enabled}
        saveFlash={{
          checked: hyyFlashSave && armDisabled,
          onChange: setHyyFlashSave,
          disabled: !armDisabled,
        }}
        confirmLabel={t('tuning:actions.applyConfirm')}
        cancelLabel={t('tuning:actions.cancel')}
        busy={vm.saving}
        onCancel={() => {
          setHyyStage(null)
          setHyyPreview(null)
        }}
        onConfirm={() => void onConfirmHyy()}
      />

      <ConfirmDialog
        open={confirm === 'saveFlash'}
        title={t('tuning:confirm.saveFlashTitle')}
        confirmLabel={t('tuning:actions.saveFlash')}
        cancelLabel={t('tuning:actions.cancel')}
        busy={vm.saving}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null)
          void vm.saveFlash()
        }}
      >
        <p>{t('tuning:confirm.saveFlashBody')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirm === 'factory'}
        title={t('tuning:confirm.factoryTitle')}
        confirmLabel={t('tuning:actions.restoreFactory')}
        cancelLabel={t('tuning:actions.cancel')}
        destructive
        defaultCancel
        busy={vm.saving}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null)
          void vm.resetFactory()
        }}
      >
        <p>{t('tuning:confirm.factoryBody')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirm === 'revertModel'}
        title={t('tuning:model.revertTitle')}
        confirmLabel={t('tuning:model.revert')}
        cancelLabel={t('tuning:actions.cancel')}
        destructive
        defaultCancel
        busy={vm.saving}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          setConfirm(null)
          void vm.revertModel()
        }}
      >
        <ul className="list-disc space-y-1 pl-5 text-xs">
          <li>{t('tuning:model.revertWarning')}</li>
          <li>{t('tuning:model.revertWarningFlash')}</li>
          <li>{t('tuning:model.revertWarningSave')}</li>
          <li>{t('tuning:model.revertWarningDisabled')}</li>
        </ul>
      </ConfirmDialog>

      <HyyResultDialog
        open={hyyResult !== null}
        result={hyyResult}
        onClose={() => setHyyResult(null)}
      />
    </div>
  )
}
