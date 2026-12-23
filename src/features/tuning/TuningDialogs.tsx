import { useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react'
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
import type { TuningHyyApplyResult } from '@/lib/arm'
import { firmwareCodeText, unmappedReasonText } from './format'

export type DiffRowView = {
  label: string
  oldText: string
  newText: string
  safety?: boolean
}

export type DiffSectionView = {
  title: string
  rows: DiffRowView[]
  emptyText?: string
}

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  cancelLabel,
  destructive,
  defaultCancel,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  children: ReactNode
  confirmLabel: string
  cancelLabel: string
  destructive?: boolean
  defaultCancel?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onCancel() : undefined)}>
      <DialogContent
        className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        onOpenAutoFocus={(e) => {
          if (defaultCancel) {
            e.preventDefault()
            cancelRef.current?.focus()
          }
        }}
      >
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-2 px-4 py-4 text-sm text-muted-foreground">
          {children}
        </DialogBody>
        <DialogFooter className="mx-0 mb-0">
          <Button ref={cancelRef} variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            size="sm"
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function DiffDialog({
  open,
  title,
  info,
  sections,
  notes,
  unmapped,
  saveFlash,
  enabledWarning,
  confirmLabel,
  cancelLabel,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  info?: string
  sections: DiffSectionView[]
  notes?: string[]
  unmapped?: Array<{ path: string; reason: string }>
  saveFlash?: {
    checked: boolean
    onChange: (checked: boolean) => void
    disabled?: boolean
  }
  enabledWarning?: boolean
  confirmLabel: string
  cancelLabel: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation(['common', 'tuning'])
  const totalRows = sections.reduce((n, s) => n + s.rows.length, 0)
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onCancel() : undefined)}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>{title}</DialogTitle>
          {info ? <DialogDescription className="font-mono text-xs">{info}</DialogDescription> : null}
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4 px-4 py-4">
          {enabledWarning ? (
            <p className="rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
              {t('tuning:diff.enabledWarning')}
            </p>
          ) : null}

          {totalRows === 0 ? (
            <p className="text-sm text-muted-foreground">{t('tuning:diff.noChanges')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              {sections.map((section) => (
                <div key={section.title} className="flex flex-col gap-1.5">
                  <h3 className="text-xs font-semibold text-foreground">{section.title}</h3>
                  {section.rows.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{section.emptyText ?? '—'}</p>
                  ) : (
                    <div className="overflow-x-auto rounded-lg border">
                      <table className="w-full text-xs">
                        <thead className="bg-muted/50 text-muted-foreground">
                          <tr>
                            <th className="px-2 py-1.5 text-left font-medium">{t('tuning:table.param')}</th>
                            <th className="px-2 py-1.5 text-right font-medium">{t('tuning:diff.old')}</th>
                            <th className="px-2 py-1.5 text-right font-medium">{t('tuning:diff.new')}</th>
                            <th className="px-2 py-1.5 text-left font-medium">{t('tuning:diff.note')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {section.rows.map((row) => (
                            <tr key={row.label} className="border-t">
                              <td className="px-2 py-1 font-mono">{row.label}</td>
                              <td className="px-2 py-1 text-right font-mono tabular-nums">{row.oldText}</td>
                              <td
                                className={
                                  row.safety
                                    ? 'px-2 py-1 text-right font-mono tabular-nums text-destructive'
                                    : 'px-2 py-1 text-right font-mono tabular-nums'
                                }
                              >
                                {row.newText}
                              </td>
                              <td className="px-2 py-1 text-muted-foreground">
                                {row.oldText === '—' ? t('tuning:diff.added') : t('tuning:diff.modified')}
                                {row.safety ? ` · ⚠ ${t('tuning:diff.safety')}` : ''}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {notes && notes.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          ) : null}

          {unmapped && unmapped.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-xs font-semibold text-foreground">
                {t('tuning:diff.unmappedTitle', { count: unmapped.length })}
              </h3>
              <div className="max-h-36 overflow-y-auto rounded-lg border bg-muted/20 p-2 text-xs">
                <ul className="space-y-0.5">
                  {unmapped.map((u) => (
                    <li key={u.path} className="flex flex-wrap gap-x-2 font-mono">
                      <span className="text-foreground">{u.path}</span>
                      <span className="font-sans text-muted-foreground">
                        → {unmappedReasonText(t, u.reason)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="mx-0 mb-0 flex-wrap gap-3">
          {saveFlash ? (
            <label className="mr-auto flex items-center gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={saveFlash.checked}
                disabled={saveFlash.disabled}
                onChange={(e) => saveFlash.onChange(e.target.checked)}
                className="size-4 accent-primary"
              />
              {t('tuning:diff.saveFlash')}
            </label>
          ) : null}
          <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            size="sm"
            disabled={busy || (totalRows === 0 && !unmapped?.length)}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function StatusLine({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-xs">
      {ok ? (
        <CheckCircle2 className="mt-0.5 size-3.5 flex-none text-emerald-600 dark:text-emerald-400" />
      ) : (
        <XCircle className="mt-0.5 size-3.5 flex-none text-destructive" />
      )}
      <span>{children}</span>
    </div>
  )
}

export function HyyResultDialog({
  open,
  result,
  onClose,
}: {
  open: boolean
  result: TuningHyyApplyResult | null
  onClose: () => void
}) {
  const { t } = useTranslation(['common', 'tuning'])
  if (!result) return null
  const frictionFail = result.friction.fail
  const frictionOk = frictionFail.length === 0
  const model = result.model
  const frames = model?.frames ?? []
  const framesOk = frames.filter((f) => f.ok).length
  const commit = model?.commit
  const commitOk = commit?.ok === true && !model?.aborted
  const readbackOk = result.readbackDiffs.length === 0 && commitOk
  const flashOk = result.save?.ok === true
  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle className="flex items-center gap-2">
            {commitOk && readbackOk ? (
              <CheckCircle2 className="size-4 text-emerald-600" />
            ) : (
              <AlertTriangle className="size-4 text-destructive" />
            )}
            {t('tuning:hyy.resultTitle')}
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 px-4 py-4">
          <div>
            <h3 className="mb-1 text-xs font-semibold">{t('tuning:hyy.friction')}</h3>
            <StatusLine ok={frictionOk}>
              {t('tuning:hyy.frictionSummary', {
                ok: result.friction.ok.length,
                fail: frictionFail.length,
              })}
              {frictionFail.length > 0 ? (
                <ul className="mt-1 space-y-0.5 font-mono text-xs">
                  {frictionFail.map((f) => (
                    <li key={`${f.key}-${f.joint}`}>
                      J{f.joint + 1}.{f.key}: {firmwareCodeText(t, f.code)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </StatusLine>
          </div>
          <div>
            <h3 className="mb-1 text-xs font-semibold">{t('tuning:hyy.model')}</h3>
            {model ? (
              <div className="flex flex-col gap-1">
                <StatusLine ok={framesOk === frames.length && frames.length > 0}>
                  {t('tuning:hyy.frames', { ok: framesOk, total: frames.length })}
                </StatusLine>
                {model.aborted ? (
                  <StatusLine ok={false}>
                    {t('tuning:hyy.aborted', { stage: model.aborted.stage })}
                  </StatusLine>
                ) : (
                  <StatusLine ok={commitOk}>
                    {commitOk
                      ? `${t('tuning:hyy.commit')}: ${t('tuning:hyy.commitOk')}`
                      : t('tuning:hyy.commitFailed', {
                          message: firmwareCodeText(t, commit?.code),
                        })}
                  </StatusLine>
                )}
              </div>
            ) : (
              <StatusLine ok={false}>{t('tuning:hyy.aborted', { stage: 'friction' })}</StatusLine>
            )}
          </div>
          <div>
            <h3 className="mb-1 text-xs font-semibold">{t('tuning:hyy.readback')}</h3>
            {readbackOk ? (
              <StatusLine ok>{t('tuning:hyy.readbackOk')}</StatusLine>
            ) : (
              <StatusLine ok={false}>
                {t('tuning:hyy.readbackFailed', {
                  items: result.readbackDiffs
                    .map((d) => d.label)
                    .slice(0, 8)
                    .join(', '),
                })}
              </StatusLine>
            )}
          </div>
          <div>
            <h3 className="mb-1 text-xs font-semibold">{t('tuning:hyy.flash')}</h3>
            {!result.saveRequested ? (
              <p className="text-xs text-muted-foreground">{t('tuning:hyy.flashNotRequested')}</p>
            ) : result.save ? (
              <StatusLine ok={flashOk}>
                {flashOk
                  ? t('tuning:hyy.flashSaved')
                  : t('tuning:hyy.flashFailed', {
                      message: firmwareCodeText(t, result.save.code),
                    })}
              </StatusLine>
            ) : (
              <StatusLine ok={false}>{t('tuning:hyy.flashSkipped')}</StatusLine>
            )}
          </div>
        </DialogBody>
        <DialogFooter className="mx-0 mb-0">
          <Button size="sm" onClick={onClose}>
            {t('tuning:actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 参数详情弹窗的内容 —— 与参数目录里的 role/hint/detail/范围/写口一致。 */
export type ParamInfo = {
  title: string
  code?: string
  role?: string
  hint?: string
  detail?: string
  range?: string
  write?: string
}

/** 点参数名前的 ⓘ 打开的详情弹窗。 */
export function ParamInfoDialog({
  info,
  onClose,
}: {
  info: ParamInfo | null
  onClose: () => void
}) {
  const { t } = useTranslation(['common', 'tuning'])
  const fields: Array<[string, string | undefined]> = [
    [t('tuning:info.role'), info?.role],
    [t('tuning:info.hint'), info?.hint],
    [t('tuning:info.detail'), info?.detail],
    [t('tuning:info.range'), info?.range],
    [t('tuning:info.write'), info?.write],
  ]
  return (
    <Dialog open={info !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle className="flex flex-wrap items-baseline gap-2">
            <span>{info?.title}</span>
            {info?.code ? (
              <span className="font-mono text-xs font-normal text-muted-foreground">{info.code}</span>
            ) : null}
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 px-4 py-4">
          {fields.filter(([, value]) => value).map(([label, value]) => (
            <div key={label} className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-muted-foreground">{label}</span>
              <span className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{value}</span>
            </div>
          ))}
        </DialogBody>
        <DialogFooter className="mx-0 mb-0">
          <Button size="sm" onClick={onClose}>
            {t('tuning:actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
