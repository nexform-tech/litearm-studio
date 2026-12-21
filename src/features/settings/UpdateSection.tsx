import { type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { armClient } from '@/lib/arm'
import { useUpdateState } from '@/lib/useUpdate'
import { updateDisabledKey, updateErrorKey } from '@/lib/update'
import { UpdateActions } from '@/features/update/UpdateActions'
import { formatDateTime, useTimeDisplay } from '@/lib/timeDisplay'
import { cn } from '@/lib/utils'

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[0.6875rem] font-medium text-muted-foreground">{label}</span>
      <span className="font-mono text-xs text-foreground">{children}</span>
    </div>
  )
}

function Notice({ children, tone }: { children: ReactNode; tone?: 'danger' }) {
  return (
    <p
      className={
        tone === 'danger'
          ? 'flex items-start gap-2 rounded-lg border border-line bg-muted/40 px-3 py-2 text-[0.71875rem] leading-relaxed text-destructive'
          : 'rounded-lg border border-line bg-muted/40 px-3 py-2 text-[0.71875rem] leading-relaxed text-muted-foreground'
      }
    >
      {children}
    </p>
  )
}

type BadgeVariant = 'default' | 'success' | 'destructive' | 'outline'

/**
 * 设置页的「关于与更新」段。
 *
 * 动作区与顶栏弹窗共用 `UpdateActions`：下载、取消、安装前的两条安全确认必须
 * 在两处一致。这里额外保留版本、安装形态、上次检查时间这些"事后核对"信息。
 */
export function UpdateSection() {
  const { t, i18n } = useTranslation(['common', 'update'])
  const timeDisplay = useTimeDisplay().settings
  const { state, loading, checking, busy, checkNow, download, cancel, apply } = useUpdateState()

  const enabled = state?.enabled ?? false
  const distribution = state?.distribution === 'deb'
    ? t('update:distributionDeb')
    : state?.distribution === 'portable'
      ? t('update:distributionPortable')
      : t('update:distributionSource')
  const lastCheckedAt = state?.lastCheckedAt ? Date.parse(state.lastCheckedAt) : Number.NaN
  const lastChecked = Number.isFinite(lastCheckedAt)
    ? formatDateTime(lastCheckedAt, timeDisplay, i18n.language)
    : state?.lastCheckedAt
      ? state.lastCheckedAt
      : t('update:never')

  // `state === null` 有两种含义：首次读取还在路上（loading）与读取失败（daemon 不可达）。
  // ⚠ 只有后者才允许说"连不上本地程序"；前者显示中性读取态，避免每次切进页签闪一下
  //   不可用提示（issue #313）。
  let badgeVariant: BadgeVariant = 'outline'
  let badgeLabel = t('update:disabled')
  let badgeMuted = false
  if (state === null) {
    badgeMuted = loading
    badgeLabel = loading ? t('update:readingStatus') : t('update:unavailable')
  } else if (state.status === 'available' && state.latest) {
    badgeVariant = 'default'
    badgeLabel = t('update:availableVersion', { version: state.latest.version })
  } else if (state.status === 'downloading') {
    badgeVariant = 'default'
    badgeLabel = t('update:downloadingBadge', {
      percent: (state.download?.percent ?? 0).toFixed(0),
    })
  } else if (state.status === 'ready') {
    badgeVariant = 'default'
    badgeLabel = t('update:readyBadge')
  } else if (state.status === 'applying') {
    badgeVariant = 'default'
    badgeLabel = t('update:applyingBadge')
  } else if (state.status === 'up-to-date') {
    badgeVariant = 'success'
    badgeLabel = t('update:upToDate')
  } else if (state.status === 'checking') {
    badgeLabel = t('update:checking')
  } else if (state.status === 'error') {
    badgeVariant = 'destructive'
    badgeLabel = state.latest
      ? t('update:downloadFailed')
      : t('update:checkFailed')
  } else if (state.status === 'idle') {
    badgeLabel = t('update:idle')
  }

  return (
    <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-foreground">{t('update:title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('update:description')}</p>
        </div>
        <div className="flex flex-none items-center gap-2">
          <Badge
            data-testid="update-status"
            variant={badgeVariant}
            className={cn(
              'h-auto gap-1.5 rounded-full px-2.5 py-0.5 text-[0.71875rem] font-semibold',
              badgeMuted && 'text-muted-foreground',
            )}
          >
            {badgeLabel}
          </Badge>
          <Button
            data-testid="update-check"
            size="sm"
            variant="outline"
            disabled={!enabled || busy}
            onClick={() => void checkNow()}
          >
            <RefreshCw className={checking ? 'size-3.5 animate-spin' : 'size-3.5'} />
            {checking ? t('update:checking') : t('update:checkNow')}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Field label={t('update:currentVersion')}>{state?.current ?? '—'}</Field>
        <Field label={t('update:sdkVersion')}>{armClient.versions?.sdk || '—'}</Field>
        <Field label={t('update:distribution')}>{distribution}</Field>
        <Field label={t('update:lastChecked')}>{lastChecked}</Field>
      </div>

      {state === null ? (
        <Notice>{loading ? t('update:readingStatus') : t('update:unavailable')}</Notice>
      ) : !state.enabled ? (
        <Notice>{t(updateDisabledKey(state.reason))}</Notice>
      ) : (
        <>
          {state.required ? <Notice tone="danger">{t('update:required')}</Notice> : null}
          {state.status === 'error' && state.error && !state.latest ? (
            <Notice tone="danger">
              <span title={state.error.message}>{t(updateErrorKey(state.error.reason))}</span>
            </Notice>
          ) : null}
          {state.status === 'available' && state.latest?.notesUrl ? (
            <a
              href={state.latest.notesUrl}
              target="_blank"
              rel="noreferrer"
              className="flex w-fit items-center gap-1 text-xs font-semibold text-[var(--info)] hover:underline"
            >
              {t('update:releaseNotes')}
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </a>
          ) : null}
          <UpdateActions
            state={state}
            handlers={{
              onDownload: () => void download(),
              onCancel: () => void cancel(),
              onApply: (confirm) => void apply(confirm),
            }}
          />
          {state.status === 'up-to-date' ? (
            <Notice>{t('update:upToDateHint')}</Notice>
          ) : null}
          {state.status === 'idle' ? (
            <Notice>{t('update:idleHint')}</Notice>
          ) : null}
        </>
      )}
    </Card>
  )
}
