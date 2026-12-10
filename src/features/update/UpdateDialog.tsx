import { useTranslation } from 'react-i18next'
import { ArrowUpRight } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatBytes, type UpdateState } from '@/lib/update'
import { UpdateActions, type UpdateActionHandlers } from './UpdateActions'

/**
 * 顶栏 banner 打开的更新弹窗。
 *
 * 为什么不是启动时弹模态: 这个窗口同时是机械臂的控制面，一打开就盖住页面的对话框
 * 会抢走焦点。只有操作员点了 banner 才出现，且动作与警告都在这里一次说清。
 *
 * ⚠ 更新说明用普通外链 (`target="_blank"`)，不在应用窗口里打开 —— 窗口是控制面,
 *   不是浏览器。
 */
export function UpdateDialog({
  open,
  onOpenChange,
  state,
  handlers,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  state: UpdateState | null
  handlers: UpdateActionHandlers
}) {
  const { t } = useTranslation('update')
  const latest = state?.latest

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="update-dialog">
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>
            {latest
              ? t('dialogVersion', { current: state?.current ?? '—', version: latest.version })
              : t('title')}
          </DialogDescription>
        </DialogHeader>

        {latest ? (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>{t('availableSize', { size: formatBytes(latest.size) })}</span>
            {latest.notesUrl ? (
              <a
                href={latest.notesUrl}
                target="_blank"
                rel="noreferrer"
                className="flex w-fit items-center gap-1 font-semibold text-[var(--info)] hover:underline"
              >
                {t('releaseNotes')}
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        ) : null}

        <UpdateActions state={state} handlers={handlers} />
      </DialogContent>
    </Dialog>
  )
}
