import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Sparkles, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpdateState } from '@/lib/useUpdate'

/**
 * 顶栏下方的一条更新提示。
 *
 * 为什么是 banner 而不是启动时弹模态框：这个窗口同时是机械臂的控制面。一个一打开
 * 就盖住页面的对话框，会在操作员正要动臂的时候抢走焦点；banner 不挡任何控件，
 * 点"稍后"就消失，版本号变化后会重新出现（见 `useUpdateState`）。
 */
export function UpdateBanner() {
  const { t } = useTranslation('update')
  const { state, visible, dismiss } = useUpdateState()

  if (!visible || !state?.latest) return null
  const notesUrl = state.latest.notesUrl

  return (
    <div
      data-testid="update-banner"
      className="flex flex-none items-center gap-3 border-b border-line bg-[var(--info)]/10 px-[1.125rem] py-1.5 text-xs"
    >
      <Sparkles className="size-4 flex-none text-[var(--info)]" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-foreground">
        {t('available', { version: state.latest.version, current: state.current })}
      </span>
      {notesUrl ? (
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
        variant="ghost"
        size="sm"
        className="h-7 flex-none"
        onClick={dismiss}
        title={t('later')}
      >
        <X className="size-3.5" aria-hidden="true" />
        {t('later')}
      </Button>
    </div>
  )
}
