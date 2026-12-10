import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Download, RefreshCw, ShieldAlert, Terminal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { formatBytes, updateErrorKey, type UpdateState } from '@/lib/update'

function Notice({ children, tone }: { children: ReactNode; tone?: 'danger' | 'warning' }) {
  const icon = tone === 'danger'
    ? <ShieldAlert className="mt-0.5 size-3.5 flex-none" />
    : tone === 'warning'
      ? <AlertTriangle className="mt-0.5 size-3.5 flex-none" />
      : null
  return (
    <p
      className={
        tone === 'danger'
          ? 'flex items-start gap-2 rounded-lg border border-line bg-muted/40 px-3 py-2 text-[0.71875rem] leading-relaxed text-destructive'
          : tone === 'warning'
            ? 'flex items-start gap-2 rounded-lg border border-line bg-muted/40 px-3 py-2 text-[0.71875rem] leading-relaxed text-foreground'
            : 'rounded-lg border border-line bg-muted/40 px-3 py-2 text-[0.71875rem] leading-relaxed text-muted-foreground'
      }
    >
      {icon}
      <span>{children}</span>
    </p>
  )
}

export type UpdateActionHandlers = {
  onDownload: () => void
  onCancel: () => void
  onApply: (confirm: boolean) => void
}

/**
 * 更新动作区 —— 顶栏弹窗与设置页共用。
 *
 * 安装前的两条警告（臂仍使能 / 夹爪夹着东西）必须在**两个入口**都出现：
 * banner 是最容易被点开的地方，而设置页是操作员事后核对状态的地方。把动作区
 * 做成一个组件，是为了不让其中一处漏掉确认框。
 */
export function UpdateActions({
  state,
  handlers,
  compact = false,
}: {
  state: UpdateState | null
  handlers: UpdateActionHandlers
  compact?: boolean
}) {
  const { t } = useTranslation('update')
  const [confirmed, setConfirmed] = useState(false)

  const status = state?.status
  const safety = state?.safety
  const needsConfirmation = Boolean(
    safety?.armEnabled || safety?.gripperHolding || safety?.gripperMoving,
  )

  // 换了一个版本、或重新进入"可安装"状态时，确认框要重新勾。
  useEffect(() => {
    setConfirmed(false)
  }, [state?.latest?.version, status])

  if (!state || !state.enabled) return null

  // 安装失败的提示在 `ready` 与 `available` 两种状态下都要出现: daemon 在
  // 下载物已不可用 (not-ready / bad-download / bad-package) 时会退回 `available`
  // 并保留 `applyError`, 只画"下载"按钮会让操作员看不到失败原因。
  const applyErrorNotice = state.applyError ? (
    <Notice tone="danger">
      <span title={state.applyError.detail ?? state.applyError.message}>
        {t(updateErrorKey(state.applyError.reason))}
      </span>
      {state.applyError.command ? (
        <span className="mt-1 flex items-start gap-1 font-mono text-[0.6875rem]">
          <Terminal className="mt-0.5 size-3 flex-none" aria-hidden="true" />
          <code className="break-all">{state.applyError.command}</code>
        </span>
      ) : null}
    </Notice>
  ) : null

  if (status === 'available' && state.latest) {
    if (state.targetWritable === false) {
      return (
        <div className="flex flex-col gap-2">
          <Notice tone="danger">{t('notWritable')}</Notice>
          <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t('notWritableHint')}
          </p>
        </div>
      )
    }
    return (
      <div className="flex flex-col gap-2">
        {state.required ? <Notice tone="danger">{t('requiredHint')}</Notice> : null}
        {applyErrorNotice}
        <div className="flex flex-wrap items-center gap-2">
          <Button data-testid="update-download" size="sm" onClick={handlers.onDownload}>
            <Download className="size-3.5" aria-hidden="true" />
            {t('downloadAndInstall')}
          </Button>
          <span className="text-[0.6875rem] text-muted-foreground">
            {t('availableSize', { size: formatBytes(state.latest.size) })}
          </span>
        </div>
      </div>
    )
  }

  if (status === 'downloading') {
    const progress = Math.max(0, Math.min(100, state.download?.percent ?? 0))
    return (
      <div className="flex flex-col gap-2">
        <Progress data-testid="update-progress" value={progress} />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[0.6875rem] text-muted-foreground">
            {t('downloading', {
              percent: progress.toFixed(0),
              received: formatBytes(state.download?.received ?? 0),
              total: formatBytes(state.download?.total ?? 0),
            })}
          </span>
          <Button
            data-testid="update-cancel"
            size="sm"
            variant="outline"
            onClick={handlers.onCancel}
          >
            <X className="size-3.5" aria-hidden="true" />
            {t('cancelDownload')}
          </Button>
        </div>
      </div>
    )
  }

  if (status === 'ready') {
    return (
      <div className="flex flex-col gap-2">
        {state.required ? <Notice tone="danger">{t('requiredHint')}</Notice> : null}
        {applyErrorNotice}

        {safety?.armEnabled ? (
          <Notice tone="warning">{t('armEnabledWarning')}</Notice>
        ) : null}
        {safety?.gripperHolding ? (
          <Notice tone="warning">{t('gripperHoldingWarning')}</Notice>
        ) : null}
        {safety?.gripperMoving ? (
          <Notice tone="warning">{t('gripperMovingWarning')}</Notice>
        ) : null}

        {needsConfirmation ? (
          <label className="flex items-start gap-2 text-[0.71875rem] leading-relaxed text-foreground">
            <input
              data-testid="update-confirm"
              type="checkbox"
              className="mt-0.5 size-3.5"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>{t('confirmWarnings')}</span>
          </label>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {/* ⚠ 只在这份**当前**渲染里看到警告、且操作员勾选之后才发送
              `confirm: true`。`ready` 状态不轮询，状态可能是旧的；拿旧快照替
              操作员同意会让"臂已使能/夹爪夹持"的确认被静默跳过。若 daemon 看到
              的情况不同，它会用 `needs-confirmation` 拒绝，应答里带新的 safety，
              警告和勾选框随即出现。 */}
          <Button
            data-testid="update-install"
            size="sm"
            disabled={needsConfirmation && !confirmed}
            onClick={() => handlers.onApply(needsConfirmation && confirmed)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {t('installNow')}
          </Button>
          <span className="text-[0.6875rem] text-muted-foreground">
            {compact ? null : t('restartNotice')}
          </span>
        </div>
      </div>
    )
  }

  if (status === 'applying') {
    return (
      <div className="flex flex-col gap-2">
        <p className="flex items-center gap-2 text-[0.71875rem] text-foreground">
          <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
          {t('installing')}
        </p>
        <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
          {t('installingHint')}
        </p>
      </div>
    )
  }

  if (status === 'error' && state.error && state.latest) {
    // 检查失败时 `latest` 被清空，页面显示"检查失败"；下载失败时清单还在,
    // 这里给的是"再下载一次"。
    return (
      <div className="flex flex-col gap-2">
        <Notice tone="danger">{t(updateErrorKey(state.error.reason))}</Notice>
        <div>
          <Button
            data-testid="update-download"
            size="sm"
            variant="outline"
            onClick={handlers.onDownload}
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('retryDownload')}
          </Button>
        </div>
      </div>
    )
  }

  return null
}
