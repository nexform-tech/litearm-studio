import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Sparkles, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpdateState } from '@/lib/useUpdate'
import { UpdateDialog } from '@/features/update/UpdateDialog'

/**
 * 顶栏下方的一条更新提示。
 *
 * 为什么是 banner 而不是启动时弹模态框：这个窗口同时是机械臂的控制面。一个一打开
 * 就盖住页面的对话框，会在操作员正要动臂的时候抢走焦点；banner 不挡任何控件，
 * 点"稍后"就消失，版本号变化后会重新出现（见 `useUpdateState`）。
 *
 * 下载/安装进度也在同一条 banner 上显示：操作员点了"下载并安装"之后，弹窗可以关,
 * 但这条提示会一直告诉他"现在到哪一步了"。
 */
export function UpdateBanner() {
  const { t } = useTranslation('update')
  const { state, visible, dismiss, download, cancel, apply } = useUpdateState()
  const [dialogOpen, setDialogOpen] = useState(false)

  const status = state?.status
  const latest = state?.latest
  const bannerVisible = latest !== null && (
    visible || status === 'downloading' || status === 'ready'
    || status === 'applying' || status === 'error')
  if (!bannerVisible || !latest) return null

  const notesUrl = latest.notesUrl
  const text = status === 'downloading'
    ? t('bannerDownloading', {
      version: latest.version,
      percent: (state.download?.percent ?? 0).toFixed(0),
    })
    : status === 'ready'
      ? t('bannerReady', { version: latest.version })
      : status === 'applying'
        ? t('bannerInstalling', { version: latest.version })
        : status === 'error'
          ? t('bannerError', { version: latest.version })
          : state.required
            ? t('bannerRequired', { version: latest.version, current: state.current })
            : t('available', { version: latest.version, current: state.current })

  return (
    <>
      <div
        data-testid="update-banner"
        className="flex flex-none items-center gap-3 border-b border-line bg-[var(--info)]/10 px-[1.125rem] py-1.5 text-xs"
      >
        <Sparkles className="size-4 flex-none text-[var(--info)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-foreground">{text}</span>
        {notesUrl && status === 'available' ? (
          <a
            href={notesUrl}
            target="_blank"
            rel="noreferrer"
            className="flex flex-none items-center gap-0.5 font-semibold text-[var(--info)] hover:underline"
          >
            {t('releaseNotes')}
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </a>
        ) : null}
        <Button
          data-testid="update-open"
          size="sm"
          variant={status === 'available' ? 'default' : 'outline'}
          className="h-7 flex-none"
          onClick={() => setDialogOpen(true)}
        >
          {status === 'ready' ? t('installNow') : t('viewUpdate')}
        </Button>
        {status === 'available' ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 flex-none"
            onClick={dismiss}
            title={t('later')}
          >
            <X className="size-3.5" aria-hidden="true" />
            {t('later')}
          </Button>
        ) : null}
      </div>

      <UpdateDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        state={state}
        handlers={{
          onDownload: () => void download(),
          onCancel: () => void cancel(),
          onApply: (confirm) => void apply(confirm),
        }}
      />
    </>
  )
}
