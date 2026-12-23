import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Download,
  FileDown,
  FileUp,
  Info,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { pickTuningFile } from '@/lib/pickFile'
import type {
  TuningCatalog,
  TuningDiff,
  TuningFileSource,
  TuningGlobalParam,
  TuningHyyApplyResult,
  TuningHyyPreview,
  TuningJointParam,
  TuningPresetPreview,
} from '@/lib/arm'
import {
  ConfirmDialog,
  DiffDialog,
  HyyResultDialog,
  ParamInfoDialog,
  type DiffRowView,
  type DiffSectionView,
  type ParamInfo,
} from './TuningDialogs'
import { firmwareCodeText, validationErrorText, writePortText } from './format'
import { useTuningState, type CellView } from './useTuningState'
import {
  formatLeafValue,
  isSafetyLeaf,
  localized,
} from './validation'

function num(v: number): string {
  return String(Number(v.toPrecision(6)))
}

/** 逐关节上限压成易读分段，如 "J1–J2 6.283 · J3–J4 5.864 · J5–J7 20.944"。 */
function jointCapGroups(values: number[]): string {
  const groups: string[] = []
  for (let i = 0; i < values.length; ) {
    let j = i
    while (j + 1 < values.length && values[j + 1] === values[i]) j++
    const span = i === j ? `J${i + 1}` : `J${i + 1}–J${j + 1}`
    groups.push(`${span} ${num(values[i])}`)
    i = j + 1
  }
  return groups.join(' · ')
}

function jointRowRange(t: (k: string, o?: Record<string, unknown>) => string, catalog: TuningCatalog, p: TuningJointParam): string {
  if (p.hiByJoint && p.hiByJoint.length > 0) {
    return t('tuning:table.rangeByJoint', {
      lo: num(p.lo),
      values: jointCapGroups(p.hiByJoint),
      unit: p.unit,
    })
  }
  if (p.key === 'tau_max') {
    return t('tuning:table.rangeByJoint', {
      lo: num(p.lo),
      values: jointCapGroups(catalog.tauHardMax),
      unit: p.unit,
    })
  }
  return t('tuning:table.range', { lo: num(p.lo), hi: num(p.hi), unit: p.unit })
}

function motionRowRange(t: (k: string, o?: Record<string, unknown>) => string, mp: TuningCatalog['motion'][number]): string {
  if (mp.hiByJoint && mp.hiByJoint.length > 0) {
    return t('tuning:table.rangeByJoint', {
      lo: num(mp.lo),
      values: jointCapGroups(mp.hiByJoint),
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

/** 参数名前的 ⓘ 按钮 —— 点击弹出详情 (原先是悬浮提示)；安全类字段显示为黄色。 */
function ParamInfoButton({
  label,
  highlight,
  onClick,
}: {
  label: string
  highlight?: boolean
  onClick: () => void
}) {
  const { t } = useTranslation(['tuning'])
  const text = t('tuning:info.open', { name: label })
  return (
    <button
      type="button"
      aria-label={text}
      title={text}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onClick()
      }}
      className={cn(
        'inline-flex size-5 flex-none items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        highlight
          ? 'text-amber-600 hover:bg-amber-50 hover:text-amber-700 dark:text-amber-400 dark:hover:bg-amber-950/30'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <Info className="size-3.5" />
    </button>
  )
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
        onFocus={(e) => {
          const input = e.currentTarget
          requestAnimationFrame(() => {
            if (document.activeElement === input) input.select()
          })
        }}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        title={tooltip}
        className={cn(
          'h-7 w-full min-w-[4.5rem] rounded border bg-transparent px-1.5 text-left font-mono text-sm tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60',
          changed && 'border-amber-400 bg-amber-50 dark:bg-amber-950/30',
          invalid && 'border-red-400 bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-300',
          !changed && !invalid && 'border-input',
        )}
      />
      {errorText ? (
        <span className="mt-0.5 text-xs leading-tight text-destructive">{errorText}</span>
      ) : null}
    </div>
  )
}

function GlobalField({
  gp,
  cells,
  disabled,
  onEdit,
  onInfo,
}: {
  gp: TuningGlobalParam
  cells: Record<string, CellView>
  disabled: boolean
  onEdit: (label: string, raw: string) => void
  onInfo: (info: ParamInfo) => void
}) {
  const { t, i18n } = useTranslation(['common', 'tuning'])
  const lang = i18n.language
  const label = localized(gp.label, lang)
  const range = globalRange(t, gp)
  const info: ParamInfo = {
    title: label,
    code: gp.key,
    role: localized(gp.role, lang),
    hint: localized(gp.hint, lang),
    detail: localized(gp.detail, lang),
    range,
    write: `0x28 item ${gp.item}`,
  }
  const isSelect = gp.model || (gp.choices != null && gp.choices.length > 0)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1">
          <ParamInfoButton label={label} highlight={gp.safety} onClick={() => onInfo(info)} />
          <span className="text-sm font-medium text-foreground">{label}</span>
          <span className="font-mono text-xs text-muted-foreground">{gp.key}</span>
        </span>
        <span className="font-mono text-xs text-muted-foreground">{range}</span>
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
                  className={cn(
                    'h-8 w-full text-sm',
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
                <span className="mt-0.5 text-xs text-destructive">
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
                <span className="text-xs text-muted-foreground">{axis}</span>
                <CellInput
                  cell={cell}
                  disabled={disabled}
                  onChange={(raw) => onEdit(leaf, raw)}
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

type ConfirmKind = 'saveFlash' | 'factory' | null

export function TuningPage() {
  const { t, i18n } = useTranslation(['common', 'tuning'])
  const lang = i18n.language
  const vm = useTuningState()
  const [showApplyDiff, setShowApplyDiff] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmKind>(null)
  const [presetPreview, setPresetPreview] = useState<TuningPresetPreview | null>(null)
  const [presetFlashSave, setPresetFlashSave] = useState(true)
  const [hyyPreview, setHyyPreview] = useState<TuningHyyPreview | null>(null)
  const [hyySource, setHyySource] = useState<TuningFileSource | null>(null)
  const [hyyStage, setHyyStage] = useState<'asymmetry' | 'diff' | null>(null)
  const [hyyFlashSave, setHyyFlashSave] = useState(true)
  const [hyyResult, setHyyResult] = useState<TuningHyyApplyResult | null>(null)
  const [paramInfo, setParamInfo] = useState<ParamInfo | null>(null)

  const catalog = vm.catalog
  const armDisabled = vm.stateKnown && !vm.enabled
  const busy = vm.saving || vm.loading
  const canEdit = vm.canEdit && !busy

  const pickSource = async (kind: 'data' | 'yaml'): Promise<TuningFileSource | null> => {
    const outcome = await pickTuningFile(kind)
    if (outcome.kind === 'path') return { path: outcome.path }
    if (outcome.kind === 'content') return { name: outcome.name, content: outcome.content }
    if (outcome.kind === 'unavailable') vm.showAlert('error', t('tuning:toast.pickUnavailable'))
    else if (outcome.kind === 'failed') {
      vm.showAlert('error', t('tuning:toast.pickFailed', { message: outcome.detail }))
    }
    return null
  }

  const onImportPreset = async () => {
    if (!vm.snapshot || busy) return
    const source = await pickSource('data')
    if (!source) return
    const preview = await vm.previewPreset(source)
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
    const source = await pickSource('yaml')
    if (!source) return
    const preview = await vm.previewHyy(source)
    if (!preview) return
    setHyyPreview(preview)
    setHyySource(source)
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
    setHyySource(null)
    vm.showAlert('info', t('tuning:toast.importCancelled'))
  }

  const continueAsymmetry = () => {
    console.info('[tuning] friction asymmetry warning: operator chose continue')
    setHyyStage('diff')
  }

  const onConfirmHyy = async () => {
    if (!hyyPreview || !hyySource) return
    const preview = hyyPreview
    const source = hyySource
    setHyyStage(null)
    setHyyPreview(null)
    setHyySource(null)
    const res = await vm.applyHyy(source, armDisabled && hyyFlashSave, preview.suspicious.length > 0)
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
    if (!vm.snapshot) return t('tuning:status.loading')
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

        <div className="flex flex-col gap-4">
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
              variant="destructive"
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
              {t('tuning:status.catalogFailed', { message: vm.catalogError })}
            </Card>
          ) : !catalog ? (
            <Card className="rounded-[0.875rem] p-5 text-sm text-muted-foreground">
              {t('tuning:status.catalogLoading')}
            </Card>
          ) : !vm.snapshot ? (
            <Card className="rounded-[0.875rem] p-5 text-sm text-muted-foreground">
              {vm.readError ? (
                <div className="flex flex-col items-start gap-3">
                  <span className="text-destructive">{vm.readError}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!vm.connected || busy}
                    onClick={() => void vm.refresh()}
                  >
                    <RefreshCw className="size-3.5" />
                    {t('tuning:actions.refresh')}
                  </Button>
                </div>
              ) : vm.connected ? (
                t('tuning:status.loading')
              ) : (
                t('tuning:status.disconnected')
              )}
            </Card>
          ) : (
            <>
              {/* ---------------- Joint parameters ---------------- */}
              <Card className="flex flex-col gap-3 rounded-[0.875rem] p-5">
                <h2 className="text-sm font-bold text-foreground">
                  {t('tuning:diff.sectionJoints')}
                </h2>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] text-sm">
                    <thead className="text-xs text-muted-foreground">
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
                        const labelText = localized(p.label, lang)
                        const info: ParamInfo = {
                          title: labelText,
                          code: p.key,
                          role: localized(p.role, lang),
                          hint: localized(p.hint, lang),
                          detail: localized(p.detail, lang),
                          range: rowRange,
                          write: writePortText(t, p),
                        }
                        return (
                          <tr key={p.key} className="border-t align-top">
                            <td className="py-1 pr-2">
                              <div className="flex items-center gap-1">
                                <ParamInfoButton label={labelText} highlight={p.safety} onClick={() => setParamInfo(info)} />
                                <span className="text-sm font-medium text-foreground">
                                  {labelText}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
                                <span className="font-mono">{p.key}</span>
                                <span>
                                  {p.hiByJoint || p.key === 'tau_max' ? p.unit : rowRange}
                                </span>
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
                              return (
                                <td key={j} className="py-1 px-0.5 align-top">
                                  <CellInput
                                    cell={cell}
                                    disabled={!canEdit}
                                    onChange={(raw) => vm.setEdit(label, raw)}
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
                <p className="text-xs text-muted-foreground">{t('tuning:table.jointHint')}</p>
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
                      onInfo={setParamInfo}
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
                    const bitLabel = localized(bit.label, lang)
                    const info: ParamInfo = {
                      title: bitLabel,
                      code: bit.name,
                      detail: localized(bit.detail, lang),
                    }
                    return (
                      <div
                        key={bit.bit}
                        className={cn(
                          'flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm transition-colors',
                          on ? 'border-primary/50 bg-muted/60' : 'border-input',
                          !canEdit && 'opacity-60',
                        )}
                      >
                        <ParamInfoButton label={bitLabel} onClick={() => setParamInfo(info)} />
                        <label
                          className={cn(
                            'flex items-center gap-2',
                            canEdit ? 'cursor-pointer' : 'cursor-not-allowed',
                          )}
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={!canEdit}
                            onChange={() => vm.toggleFfBit(bit.bit)}
                            className="size-4 accent-primary"
                          />
                          <span className="font-medium text-foreground">{bitLabel}</span>
                          <span className="font-mono text-xs text-muted-foreground">{short}</span>
                        </label>
                      </div>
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
                    <table className="w-full min-w-[900px] text-sm">
                      <thead className="text-xs text-muted-foreground">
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
                        {catalog.motion.map((mp) => {
                          const labelText = localized(mp.label, lang)
                          const range = motionRowRange(t, mp)
                          const info: ParamInfo = {
                            title: labelText,
                            code: mp.key,
                            hint: localized(mp.hint, lang),
                            range,
                            write: '0x0D / 0x0E',
                          }
                          return (
                          <tr key={mp.key} className="border-t align-top">
                            <td className="py-1 pr-2">
                              <div className="flex items-center gap-1">
                                <ParamInfoButton label={labelText} onClick={() => setParamInfo(info)} />
                                <span className="text-sm font-medium text-foreground">{labelText}</span>
                              </div>
                              <div className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
                                <span className="font-mono">{mp.key}</span>
                                <span>{mp.hiByJoint ? mp.unit : range}</span>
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
                )}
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
        </div>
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
        <ul className="space-y-1 rounded-lg border bg-muted/30 p-2 font-mono text-xs text-foreground">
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
          setHyySource(null)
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

      <ParamInfoDialog info={paramInfo} onClose={() => setParamInfo(null)} />

      <HyyResultDialog
        open={hyyResult !== null}
        result={hyyResult}
        onClose={() => setHyyResult(null)}
      />
    </div>
  )
}
