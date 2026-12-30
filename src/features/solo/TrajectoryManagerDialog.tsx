import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Download, RefreshCw, Search, Trash2, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatDuration, formatTimestamp, type TrajectoryMeta } from './trajectory'

export type TrajectoryManagerDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  library: TrajectoryMeta[]
  maxTrajectories: number
  /** 录制/回放进行中时禁止管理操作。 */
  busy?: boolean
  importing?: boolean
  exporting?: boolean
  exportProgress?: { current: number; total: number } | null
  onDelete: (ids: string[]) => Promise<boolean>
  onExport: (ids: string[]) => Promise<boolean>
  onExportAll: () => Promise<boolean>
  onImport: () => Promise<void>
}

/** 独立的轨迹管理对话框：搜索、多选、批量导出/删除与导入。数据与持久化由 TrajectoryPanel 负责。 */
export function TrajectoryManagerDialog({
  open,
  onOpenChange,
  library,
  maxTrajectories,
  busy = false,
  importing = false,
  exporting = false,
  exportProgress = null,
  onDelete,
  onExport,
  onExportAll,
  onImport,
}: TrajectoryManagerDialogProps) {
  const { t } = useTranslation('solo')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null)
  const [working, setWorking] = useState(false)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelected(new Set())
    setConfirmDelete(null)
    setWorking(false)
  }, [open])

  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev
      const existing = new Set(library.map((meta) => meta.id))
      const next = new Set([...prev].filter((id) => existing.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [library])

  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(
    () =>
      normalizedQuery
        ? library.filter((meta) => meta.name.toLowerCase().includes(normalizedQuery))
        : library,
    [library, normalizedQuery],
  )
  const selectedIds = useMemo(
    () => [...selected].filter((id) => library.some((meta) => meta.id === id)),
    [selected, library],
  )
  const selectedCount = selectedIds.length
  const allVisibleSelected =
    filtered.length > 0 && filtered.every((meta) => selected.has(meta.id))
  const disabled = busy || working
  const actionsDisabled = disabled || importing || exporting
  const exportStatus = exporting
    ? exportProgress && exportProgress.total > 0
      ? exportProgress.current > 0 && exportProgress.current < exportProgress.total
        ? t('trajectory.managerExportingProgress', {
            current: exportProgress.current,
            total: exportProgress.total,
          })
        : t('trajectory.managerExportingCount', { count: exportProgress.total })
      : t('trajectory.managerExporting')
    : null

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (filtered.every((meta) => prev.has(meta.id))) {
        for (const meta of filtered) next.delete(meta.id)
      } else {
        for (const meta of filtered) next.add(meta.id)
      }
      return next
    })
  }

  const handleExport = async (ids: string[]) => {
    if (ids.length === 0 || actionsDisabled) return
    setWorking(true)
    try {
      await onExport(ids)
    } finally {
      setWorking(false)
    }
  }

  const handleDeleteConfirm = async () => {
    const ids = confirmDelete
    if (!ids || ids.length === 0 || disabled) return
    setWorking(true)
    try {
      const ok = await onDelete(ids)
      if (ok) {
        setSelected((prev) => {
          const next = new Set(prev)
          for (const id of ids) next.delete(id)
          return next
        })
      }
      setConfirmDelete(null)
    } finally {
      setWorking(false)
    }
  }

  const handleExportAll = async () => {
    if (actionsDisabled || library.length === 0) return
    setWorking(true)
    try {
      await onExportAll()
    } finally {
      setWorking(false)
    }
  }

  const handleImport = async () => {
    if (actionsDisabled) return
    await onImport()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="trajectory-manager-dialog"
        className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>{t('trajectory.managerTitle')}</DialogTitle>
          <DialogDescription>{t('trajectory.managerDesc')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[10rem] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                data-testid="trajectory-manager-search"
                aria-label={t('trajectory.managerSearch')}
                placeholder={t('trajectory.managerSearch')}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 pl-8 text-[0.8125rem]"
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="trajectory-manager-import"
              disabled={actionsDisabled}
              aria-busy={importing ? true : undefined}
              onClick={() => void handleImport()}
              className="h-auto cursor-pointer gap-1 px-2.5 py-1.5 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              {importing ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <Upload className="size-3.5" />
              )}
              {importing ? t('trajectory.managerImportingLabel') : t('trajectory.import')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="trajectory-manager-export"
              aria-label={t('trajectory.managerExport')}
              disabled={actionsDisabled || library.length === 0}
              aria-busy={exporting ? true : undefined}
              onClick={() => {
                if (selectedCount > 0) void handleExport(selectedIds)
                else void handleExportAll()
              }}
              className="h-auto cursor-pointer gap-1 px-2.5 py-1.5 text-[0.8125rem] disabled:cursor-not-allowed"
            >
              {exporting ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <Download className="size-3.5" />
              )}
              {exporting
                ? t('trajectory.managerExportingLabel')
                : selectedCount > 0
                  ? t('trajectory.managerExportJsonSelected', { count: selectedCount })
                  : t('trajectory.managerExportJsonAll')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="trajectory-manager-delete"
              disabled={actionsDisabled || selectedCount === 0}
              onClick={() => setConfirmDelete(selectedIds)}
              className="h-auto cursor-pointer gap-1 px-2.5 py-1.5 text-[0.8125rem] text-danger hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed"
            >
              <Trash2 className="size-3.5" />
              {t('trajectory.managerDeleteSelected')}
            </Button>
          </div>

          {exportStatus || importing ? (
            <div
              data-testid="trajectory-manager-busy"
              role="status"
              className="flex items-center gap-2 rounded-[0.625rem] border border-info-line bg-info-soft/60 px-3 py-2 text-[0.8125rem] font-medium text-[var(--info)]"
            >
              <RefreshCw className="size-3.5 flex-none animate-spin" />
              <span className="min-w-0 flex-1">
                {importing ? t('trajectory.managerImporting') : exportStatus}
              </span>
            </div>
          ) : null}

          {confirmDelete && confirmDelete.length > 0 ? (
            <div
              data-testid="trajectory-manager-delete-confirm"
              role="alertdialog"
              className="flex flex-wrap items-center gap-2 rounded-[0.625rem] border border-danger-line bg-danger-soft px-3 py-2 text-[0.8125rem] text-danger"
            >
              <span className="min-w-0 flex-1">
                {t('trajectory.managerDeleteConfirm', { count: confirmDelete.length })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="trajectory-manager-delete-cancel"
                disabled={working}
                onClick={() => setConfirmDelete(null)}
                className="h-auto cursor-pointer px-2.5 py-1.5 text-[0.8125rem]"
              >
                {t('trajectory.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                data-testid="trajectory-manager-delete-confirm-action"
                disabled={working}
                onClick={() => void handleDeleteConfirm()}
                className="h-auto cursor-pointer px-2.5 py-1.5 text-[0.8125rem]"
              >
                {t('trajectory.managerDeleteConfirmAction')}
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-ink-soft tabular-nums">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                data-testid="trajectory-manager-select-all"
                checked={allVisibleSelected}
                onChange={toggleAllVisible}
                disabled={filtered.length === 0 || disabled}
                className="size-3.5 accent-[var(--primary)]"
              />
              <span>{t('trajectory.managerSelectAll')}</span>
            </label>
            <span data-testid="trajectory-manager-summary">
              {t('trajectory.managerSummary', {
                selected: selectedCount,
                count: library.length,
                max: maxTrajectories,
              })}
            </span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto rounded-[0.625rem] border border-line-soft bg-card">
            {filtered.length === 0 ? (
              <div
                data-testid="trajectory-manager-empty"
                className="px-3 py-6 text-center text-[0.8125rem] text-muted-foreground"
              >
                {library.length === 0
                  ? t('trajectory.empty')
                  : t('trajectory.managerNoMatch')}
              </div>
            ) : (
              filtered.map((meta) => (
                <div
                  key={meta.id}
                  data-testid={`trajectory-manager-row-${meta.id}`}
                  className="flex items-center gap-3 border-b border-line-soft px-3 py-2 transition-colors last:border-b-0 hover:bg-[var(--hover)]"
                >
                  <input
                    type="checkbox"
                    data-testid={`trajectory-manager-check-${meta.id}`}
                    checked={selected.has(meta.id)}
                    onChange={() => toggleOne(meta.id)}
                    disabled={disabled}
                    aria-label={meta.name}
                    className="size-3.5 flex-none accent-[var(--primary)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate text-[0.875rem] font-semibold leading-snug text-ink"
                      title={meta.name}
                    >
                      {meta.name}
                    </div>
                    <div className="mt-0.5 truncate text-[0.78125rem] leading-snug text-ink-soft tabular-nums">
                      {t('trajectory.meta', {
                        points: meta.sampleCount,
                        time: formatDuration(meta.durationMs),
                        date: formatTimestamp(meta.createdAt),
                      })}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`trajectory-manager-export-${meta.id}`}
                    aria-label={t('trajectory.exportJson')}
                    title={t('trajectory.exportJson')}
                    disabled={actionsDisabled}
                    onClick={() => void handleExport([meta.id])}
                    className="h-auto flex-none cursor-pointer gap-1 px-2.5 py-1.5 text-[0.8125rem] disabled:cursor-not-allowed"
                  >
                    <Download className="size-3.5" />
                    {t('trajectory.export')}
                  </Button>
                </div>
              ))
            )}
          </div>
        </DialogBody>

        <DialogFooter className="mx-0 mb-0 border-t px-4 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="trajectory-manager-close"
            onClick={() => onOpenChange(false)}
          >
            {t('common:close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
