import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, ChevronLeft, ChevronRight, Scissors, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { JointLimits } from './soloUtils'
import {
  cloneTrajectorySamples,
  deleteTrajectorySample,
  editTrajectorySample,
  formatDuration,
  formatTimestamp,
  jointLimitFor,
  parseJointInput,
  TRAJECTORY_EDITOR_PAGE_SIZE,
  trajectoryDurationMs,
  trimTrajectorySamples,
  validateTrajectorySamples,
  type Trajectory,
  type TrajectorySample,
  type TrajectoryValidationError,
} from './trajectory'

/** 保存结果：成功，或带回具体失败原因（校验错误/提示文案）由弹窗显示。 */
export type TrajectoryEditorSaveResult =
  | { ok: true }
  | { ok: false; validation?: TrajectoryValidationError; message?: string }

export type TrajectoryEditorDialogProps = {
  trajectory: Trajectory
  /** daemon `get_joint_params` 读回的软限位；为空时回退内置 `JOINT_LIMITS`。 */
  limits?: readonly JointLimits[] | null
  /** 回放进行中时锁定编辑操作（打开入口本身也会被禁用，这里再兜底一层）。 */
  locked: boolean
  onCancel: () => void
  /** 校验通过后由父级持久化；成功时父级会关闭弹窗，失败时返回具体原因。 */
  onSave: (samples: TrajectorySample[]) => Promise<TrajectoryEditorSaveResult>
}

function describeValidationError(error: TrajectoryValidationError, t: TFunction): string {
  switch (error.code) {
    case 'tooFew':
      return t('trajectory.editorErrorTooFew', { min: error.min })
    case 'tooMany':
      return t('trajectory.editorErrorTooMany', { max: error.max })
    case 'jointCount':
      return t('trajectory.editorErrorJointCount', {
        index: error.index + 1,
        joints: error.joints,
      })
    case 'invalidTime':
      return t('trajectory.editorErrorInvalidTime', { index: error.index + 1 })
    case 'timeOrder':
      return t('trajectory.editorErrorTimeOrder', { index: error.index + 1 })
    case 'invalidNumber':
      return t('trajectory.editorErrorInvalidNumber', {
        index: error.index + 1,
        joint: error.joint + 1,
      })
    case 'invalidVelocity':
      return t('trajectory.editorErrorInvalidVelocity', { index: error.index + 1 })
    case 'outOfLimit':
      return t('trajectory.editorErrorOutOfLimit', {
        index: error.index + 1,
        joint: error.joint + 1,
        min: error.min,
        max: error.max,
      })
  }
}

function formatRad(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '—'
}

function formatSeconds(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '—'
}

function parseNonNegativeInt(raw: string): number | null {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/**
 * 示教轨迹逐点编辑器：分页查看采样点（序号、时间、J1..Jn 弧度），编辑选中点的
 * 关节角、删除单点、裁剪首尾。所有操作只改本地草稿，点「保存修改」才交给父级
 * 落盘；打开与编辑本身不下发任何运动命令。
 */
export function TrajectoryEditorDialog({
  trajectory,
  limits = null,
  locked,
  onCancel,
  onSave,
}: TrajectoryEditorDialogProps) {
  const { t } = useTranslation('solo')
  const jointCount = trajectory.samples[0]?.q.length ?? 0
  const [samples, setSamples] = useState<TrajectorySample[]>(() =>
    cloneTrajectorySamples(trajectory.samples),
  )
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<number | null>(null)
  const [jointDraft, setJointDraft] = useState<string[]>([])
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [jumpDraft, setJumpDraft] = useState('')
  const [pageDraft, setPageDraft] = useState('')
  const [trimHead, setTrimHead] = useState('0')
  const [trimTail, setTrimTail] = useState('0')
  const [saving, setSaving] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const pageCount = Math.max(1, Math.ceil(samples.length / TRAJECTORY_EDITOR_PAGE_SIZE))
  const currentPage = Math.min(page, pageCount - 1)
  const startIndex = currentPage * TRAJECTORY_EDITOR_PAGE_SIZE
  const pageRows = samples.slice(startIndex, startIndex + TRAJECTORY_EDITOR_PAGE_SIZE)
  const selectedSample = selected !== null ? samples[selected] ?? null : null
  const draftError = useMemo(
    () => validateTrajectorySamples(samples, { jointCount, limits }),
    [samples, jointCount, limits],
  )
  const errorText = error ?? (draftError ? describeValidationError(draftError, t) : null)
  const busy = locked || saving
  // 已应用到草稿的修改，或输入框里尚未「应用」的改动，关闭前都要确认。
  const hasPendingJointEdit =
    selectedSample !== null &&
    jointDraft.some((value, j) => value !== String(selectedSample.q[j] ?? ''))
  const hasUnsaved = dirty || hasPendingJointEdit

  const requestClose = () => {
    if (saving) return
    if (hasUnsaved) {
      setConfirmDiscard(true)
      return
    }
    onCancel()
  }

  const selectSample = (index: number) => {
    if (busy || !samples[index]) return
    setSelected(index)
    setJointDraft(samples[index].q.map((value) => String(value)))
    setError(null)
  }

  const goToPage = (nextPage: number) => {
    if (busy) return
    setPage(Math.max(0, Math.min(pageCount - 1, nextPage)))
  }

  const jumpToPage = () => {
    if (busy) return
    const raw = pageDraft.trim()
    const number = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(number) || number < 1 || number > pageCount) {
      setError(t('trajectory.editorPageJumpInvalid', { pages: pageCount }))
      return
    }
    setPage(number - 1)
    setError(null)
    setPageDraft('')
  }

  const jumpToSample = () => {
    if (busy) return
    const raw = jumpDraft.trim()
    const number = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isSafeInteger(number) || number < 1 || number > samples.length) {
      setError(t('trajectory.editorJumpInvalid', { total: samples.length }))
      return
    }
    const index = number - 1
    setPage(Math.floor(index / TRAJECTORY_EDITOR_PAGE_SIZE))
    setSelected(index)
    setJointDraft(samples[index].q.map((value) => String(value)))
    setError(null)
    setJumpDraft('')
  }

  const applyEdit = () => {
    if (busy || selected === null || !selectedSample) return
    const parsed: number[] = []
    for (let j = 0; j < jointCount; j++) {
      const value = parseJointInput(jointDraft[j] ?? '')
      if (value === null) {
        setError(
          t('trajectory.editorErrorInvalidNumber', {
            index: selected + 1,
            joint: j + 1,
          }),
        )
        return
      }
      const limit = jointLimitFor(j, limits)
      if (value < limit.min || value > limit.max) {
        setError(
          t('trajectory.editorErrorOutOfLimit', {
            index: selected + 1,
            joint: j + 1,
            min: limit.min,
            max: limit.max,
          }),
        )
        return
      }
      parsed.push(value)
    }
    const unchanged = parsed.every((value, j) => value === selectedSample.q[j])
    if (unchanged) {
      setJointDraft(selectedSample.q.map((value) => String(value)))
      setError(null)
      return
    }
    setSamples(editTrajectorySample(samples, selected, parsed))
    setDirty(true)
    setError(null)
    setJointDraft(parsed.map((value) => String(value)))
  }

  const deleteSelected = () => {
    if (busy || selected === null || samples.length <= 1) return
    const next = deleteTrajectorySample(samples, selected)
    const nextIndex = Math.min(selected, next.length - 1)
    setSamples(next)
    setDirty(true)
    setError(null)
    setSelected(nextIndex)
    setJointDraft(next[nextIndex].q.map((value) => String(value)))
    setPage(Math.min(page, Math.max(0, Math.ceil(next.length / TRAJECTORY_EDITOR_PAGE_SIZE) - 1)))
  }

  const applyTrim = () => {
    if (busy) return
    const head = parseNonNegativeInt(trimHead)
    const tail = parseNonNegativeInt(trimTail)
    if (head === null || tail === null) {
      setError(t('trajectory.editorTrimInvalid'))
      return
    }
    if (head === 0 && tail === 0) {
      setError(null)
      return
    }
    const next = trimTrajectorySamples(samples, head, tail)
    if (!next) {
      setError(t('trajectory.editorTrimInvalid'))
      return
    }
    setSamples(next)
    setDirty(true)
    setError(null)
    setSelected(null)
    setJointDraft([])
    setPage(0)
    setTrimHead('0')
    setTrimTail('0')
  }

  const handleSave = async () => {
    if (busy) return
    const validation = validateTrajectorySamples(samples, { jointCount, limits })
    if (validation) {
      setError(describeValidationError(validation, t))
      return
    }
    setSaving(true)
    setError(null)
    setConfirmDiscard(false)
    try {
      const result = await onSave(cloneTrajectorySamples(samples))
      if (!aliveRef.current) return
      if (!result.ok) {
        setSaving(false)
        setError(
          result.validation
            ? describeValidationError(result.validation, t)
            : result.message ?? t('trajectory.saveFailed'),
        )
      }
    } catch {
      if (!aliveRef.current) return
      setSaving(false)
      setError(t('trajectory.saveFailed'))
    }
  }

  const rangeFrom = samples.length === 0 ? 0 : startIndex + 1
  const rangeTo = startIndex + pageRows.length

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose()
      }}
    >
      <DialogContent
        data-testid="trajectory-editor-dialog"
        aria-describedby={undefined}
        className="flex max-h-[90vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>{t('trajectory.editTitle')}</DialogTitle>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4 px-4 py-4">
          <div
            data-testid="trajectory-editor-summary"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem] text-ink-soft tabular-nums"
          >
            <span>
              {t('trajectory.meta', {
                points: samples.length,
                time: formatDuration(trajectoryDurationMs(samples)),
                date: formatTimestamp(trajectory.createdAt),
              })}
            </span>
            {dirty ? (
              <span
                data-testid="trajectory-editor-dirty"
                className="rounded-full border border-warn-line bg-warn-soft px-1.5 py-0.5 font-sans text-[0.75rem] font-medium text-warn"
              >
                {t('trajectory.editorDirty')}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              data-testid="trajectory-editor-prev"
              aria-label={t('trajectory.editorPrevPage')}
              title={t('trajectory.editorPrevPage')}
              onClick={() => goToPage(currentPage - 1)}
              disabled={busy || currentPage <= 0}
              className="cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <span
              data-testid="trajectory-editor-page"
              className="text-[0.8125rem] text-ink-soft tabular-nums"
            >
              {t('trajectory.editorPageRange', {
                from: rangeFrom,
                to: rangeTo,
                total: samples.length,
                page: currentPage + 1,
                pages: pageCount,
              })}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              data-testid="trajectory-editor-next"
              aria-label={t('trajectory.editorNextPage')}
              title={t('trajectory.editorNextPage')}
              onClick={() => goToPage(currentPage + 1)}
              disabled={busy || currentPage >= pageCount - 1}
              className="cursor-pointer disabled:cursor-not-allowed"
            >
              <ChevronRight className="size-3.5" />
            </Button>
            <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="flex items-center gap-1">
              <label
                htmlFor="trajectory-editor-page-input"
                className="text-[0.75rem] text-muted-foreground"
              >
                {t('trajectory.editorPageJumpLabel')}
              </label>
              <Input
                id="trajectory-editor-page-input"
                data-testid="trajectory-editor-page-jump"
                value={pageDraft}
                inputMode="numeric"
                disabled={busy}
                aria-label={t('trajectory.editorPageJumpLabel')}
                onChange={(e) => setPageDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') jumpToPage()
                }}
                className="h-7 w-12 font-mono text-[0.8125rem]"
              />
              <span className="font-mono text-[0.75rem] text-muted-foreground">
                / {pageCount}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="trajectory-editor-page-jump-go"
                onClick={jumpToPage}
                disabled={busy}
                className="h-7 cursor-pointer px-2 text-[0.8125rem] disabled:cursor-not-allowed"
              >
                {t('trajectory.editorJumpGo')}
              </Button>
            </div>
            <div className="flex items-center gap-1">
              <label
                htmlFor="trajectory-editor-jump-input"
                className="text-[0.75rem] text-muted-foreground"
              >
                {t('trajectory.editorJumpLabel')}
              </label>
              <Input
                id="trajectory-editor-jump-input"
                data-testid="trajectory-editor-jump"
                value={jumpDraft}
                inputMode="numeric"
                disabled={busy}
                onChange={(e) => setJumpDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') jumpToSample()
                }}
                className="h-7 w-16 font-mono text-[0.8125rem]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="trajectory-editor-jump-go"
                onClick={jumpToSample}
                disabled={busy}
                className="h-7 cursor-pointer px-2 text-[0.8125rem] disabled:cursor-not-allowed"
              >
                {t('trajectory.editorJumpGo')}
              </Button>
            </div>
            </div>
          </div>

          <div className="overflow-x-auto rounded-[0.5625rem] border border-line-soft">
            <table
              data-testid="trajectory-editor-table"
              aria-label={t('trajectory.editorTableLabel', { name: trajectory.name })}
              className="w-full border-collapse font-mono text-[0.75rem]"
            >
              <thead>
                <tr className="border-b border-line-soft bg-muted/30 text-left font-sans text-[0.8125rem] text-muted-foreground">
                  <th scope="col" className="px-2 py-1 font-medium">
                    #
                  </th>
                  <th scope="col" className="px-2 py-1 font-medium">
                    {t('trajectory.editorTimeColumn')}
                  </th>
                  {Array.from({ length: jointCount }, (_, j) => (
                    <th key={j} scope="col" className="px-2 py-1 text-right font-medium">
                      J{j + 1}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((sample, offset) => {
                  const index = startIndex + offset
                  const isSelected = selected === index
                  return (
                    <tr
                      key={`${index}-${sample.t}`}
                      data-testid={`trajectory-editor-row-${index + 1}`}
                      tabIndex={busy ? undefined : 0}
                      aria-selected={isSelected}
                      onClick={() => selectSample(index)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          selectSample(index)
                        }
                      }}
                      className={cn(
                        'border-b border-line-soft last:border-b-0 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary focus-visible:outline-none',
                        busy ? 'cursor-default' : 'cursor-pointer hover:bg-[var(--hover)]',
                        isSelected && 'bg-info-soft',
                      )}
                    >
                      <td className="px-2 py-0.5 font-semibold text-ink-strong">
                        {index + 1}
                      </td>
                      <td className="px-2 py-0.5 text-muted-foreground">
                        {formatSeconds(sample.t)}
                      </td>
                      {sample.q.map((value, j) => (
                        <td key={j} className="px-2 py-0.5 text-right text-ink-strong">
                          {formatRad(value)}
                        </td>
                      ))}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {selectedSample ? (
            <div
              data-testid="trajectory-editor-edit-form"
              className="flex flex-col gap-2 rounded-[0.5625rem] border border-line-soft bg-muted/20 p-2.5"
            >
              <div
                data-testid="trajectory-editor-selected"
                className="text-[0.8125rem] font-medium text-ink-strong tabular-nums"
              >
                {t('trajectory.editorSelected', {
                  index: (selected ?? 0) + 1,
                  time: formatSeconds(selectedSample.t),
                })}
              </div>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {Array.from({ length: jointCount }, (_, j) => {
                  const limit = jointLimitFor(j, limits)
                  return (
                    <label
                      key={j}
                      className="flex flex-col gap-0.5 text-[0.75rem] text-muted-foreground"
                      title={`${limit.min}..${limit.max} rad`}
                    >
                      <span>{t('trajectory.editorJointLabel', { joint: j + 1 })}</span>
                      <Input
                        data-testid={`trajectory-editor-q-${j + 1}`}
                        value={jointDraft[j] ?? ''}
                        disabled={busy}
                        onChange={(e) =>
                          setJointDraft((draft) => {
                            const next = [...draft]
                            next[j] = e.target.value
                            return next
                          })
                        }
                        className="h-7 font-mono text-[0.8125rem]"
                      />
                    </label>
                  )
                })}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  data-testid="trajectory-editor-apply"
                  onClick={applyEdit}
                  disabled={busy}
                  className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.8125rem] disabled:cursor-not-allowed"
                >
                  <Check className="size-3.5" />
                  {t('trajectory.editorApply')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="trajectory-editor-delete-sample"
                  onClick={deleteSelected}
                  disabled={busy || samples.length <= 1}
                  className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.8125rem] text-danger disabled:cursor-not-allowed"
                >
                  <Trash2 className="size-3.5" />
                  {t('trajectory.editorDeleteSample')}
                </Button>
              </div>
            </div>
          ) : null}

          <div
            data-testid="trajectory-editor-trim"
            className="flex flex-wrap items-end gap-2 rounded-[0.5625rem] border border-line-soft p-2.5"
          >
            <div className="w-full text-[0.8125rem] font-medium text-foreground">
              {t('trajectory.editorTrimTitle')}
            </div>
            <label className="flex flex-col gap-0.5 text-[0.75rem] text-muted-foreground">
              <span>{t('trajectory.editorTrimHead')}</span>
              <Input
                data-testid="trajectory-editor-trim-head"
                value={trimHead}
                inputMode="numeric"
                disabled={busy}
                onChange={(e) => setTrimHead(e.target.value)}
                className="h-7 w-20 font-mono text-[0.8125rem]"
              />
            </label>
            <label className="flex flex-col gap-0.5 text-[0.75rem] text-muted-foreground">
              <span>{t('trajectory.editorTrimTail')}</span>
              <Input
                data-testid="trajectory-editor-trim-tail"
                value={trimTail}
                inputMode="numeric"
                disabled={busy}
                onChange={(e) => setTrimTail(e.target.value)}
                className="h-7 w-20 font-mono text-[0.8125rem]"
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="trajectory-editor-trim-apply"
              onClick={applyTrim}
              disabled={busy}
              className="h-7 cursor-pointer gap-1 px-2 py-1 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              <Scissors className="size-3.5" />
              {t('trajectory.editorTrimApply')}
            </Button>
          </div>

          {errorText ? (
            <div
              role="alert"
              data-testid="trajectory-editor-error"
              className="rounded-[0.5rem] border border-danger-line bg-danger-soft px-2 py-1.5 text-[0.78125rem] leading-snug text-danger"
            >
              {errorText}
            </div>
          ) : null}

          {confirmDiscard ? (
            <div
              role="alertdialog"
              aria-labelledby="trajectory-editor-discard-title"
              aria-describedby="trajectory-editor-discard-body"
              data-testid="trajectory-editor-discard-dialog"
              className="flex flex-col gap-2 rounded-[0.5625rem] border border-warn-line bg-warn-soft p-2.5"
            >
              <div
                id="trajectory-editor-discard-title"
                className="text-[0.8125rem] font-medium text-warn"
              >
                {t('trajectory.editorDiscardTitle')}
              </div>
              <div
                id="trajectory-editor-discard-body"
                className="text-[0.75rem] leading-snug text-warn"
              >
                {t('trajectory.editorDiscardBody')}
              </div>
              <div className="flex flex-wrap justify-end gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="trajectory-editor-discard-cancel"
                  onClick={() => setConfirmDiscard(false)}
                >
                  {t('trajectory.editorKeepEditing')}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  data-testid="trajectory-editor-discard-confirm"
                  onClick={onCancel}
                >
                  {t('trajectory.editorDiscardConfirm')}
                </Button>
              </div>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="mx-0 mb-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="trajectory-editor-cancel"
            onClick={requestClose}
            disabled={saving}
          >
            {t('trajectory.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="trajectory-editor-save"
            onClick={() => void handleSave()}
            disabled={busy}
          >
            {t('trajectory.editorSave')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
