import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { CircleAlert, Feather, TriangleAlert, X } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { describeArmFaultParts } from '@/features/solo/soloUtils'
import { cn } from '@/lib/utils'
import type { ConnectConflict, ConnectionStatus, RobotState } from '@/lib/arm'
import { setOpError, useOpError, useReplayActive, type OpError } from '@/lib/arm/consoleStatus'

/**
 * 顶栏右侧的状态区与统一报警区。
 *
 * 顶栏高度固定，所以常驻错误（设备故障、链路问题、最近一次操作失败）放在这里的一个
 * chip 里，点开是覆盖层详情 —— 不再往控制栏按钮下面塞提示条，出现/消失都不推挤内容。
 *
 * 一个报警区收三类来源，按 链路 → 设备 → 操作 排序：
 * - 链路：断开、重连中（警告色）、连接失败、改口被拒；
 * - 设备：控制器 / 关节驱动故障（来自广播状态，不手动关）；
 * - 操作：最近一次失败指令（可关，或下一次成功时清掉）。
 */

export type AlertSource = 'link' | 'device' | 'op'
export type AlertActionKind = 'reconnect' | 'disconnect' | 'activate' | 'takeover'

export type AlertItem = {
  id: string
  source: AlertSource
  title: string
  body?: string
  /** 可手动关闭的才给：`connect` 清改口被拒，`op` 清操作失败。 */
  dismiss?: 'connect' | 'op'
  action?: { label: string; kind: AlertActionKind }
}

export type AlertModel = {
  tone: 'danger' | 'warn'
  items: AlertItem[]
  hint?: string
  footnote?: string
}

function buildTopBarAlert(input: {
  status: ConnectionStatus
  armState: RobotState | null
  lastError: string | null
  connectError: string | null
  connectConflict: ConnectConflict | null
  opError: OpError | null
  t: TFunction
}): AlertModel | null {
  const { status, armState, lastError, connectError, connectConflict, opError, t } = input
  const items: AlertItem[] = []
  let danger = false
  let hint: string | undefined
  let footnote: string | undefined

  if (connectConflict) {
    // 设备所有权冲突 (issue #334): 说明谁占着 / 为什么异常, 只给显式的「接管」。
    const holder = connectConflict.holder
    const abnormal = holder?.abnormal
    let title = t('common:ownership.conflictTitle')
    let body = connectError || ''
    if (holder?.owner) {
      const owner = holder.owner
      const label = t(`common:ownership.holders.${owner}`, {
        defaultValue: holder.label || owner,
      })
      const hint = owner === 'external'
        ? t('common:ownership.heldElsewhere')
        : t('common:ownership.needsTakeover')
      body = `${t('common:ownership.heldBy', { holder: label })} — ${hint}`
    } else if (abnormal) {
      title = t('common:ownership.abnormalTitle')
      const reason = t(`common:ownership.abnormalReasons.${abnormal.reason ?? ''}`, {
        defaultValue: abnormal.message || abnormal.reason || '',
      })
      body = t('common:ownership.heldByAbnormal', { reason })
    }
    danger = true
    items.push({
      id: 'link-owned',
      source: 'link',
      title,
      body,
      dismiss: 'connect',
      action: holder?.owner === 'external'
        ? undefined
        : { label: t('common:ownership.takeover'), kind: 'takeover' },
    })
  } else if (status === 'disconnected') {
    danger = true
    items.push({
      id: 'link-down',
      source: 'link',
      title: t('common:alert.link.down'),
      body: t('common:alert.link.downBody'),
      action: { label: t('common:alert.actions.reconnect'), kind: 'reconnect' },
    })
  } else if (status === 'reconnecting') {
    items.push({
      id: 'link-reconnecting',
      source: 'link',
      title: t('common:alert.link.reconnecting'),
      body: t('common:alert.link.reconnectingBody'),
    })
    footnote = t('common:alert.link.reconnectingFootnote')
  } else if (status === 'error') {
    danger = true
    items.push({
      id: 'link-failed',
      source: 'link',
      title: t('common:connectFailed'),
      body: lastError || t('common:alert.link.connectFailedBody'),
      action: { label: t('common:alert.actions.retryConnect'), kind: 'reconnect' },
    })
  } else if (connectError) {
    danger = true
    items.push({
      id: 'link-port',
      source: 'link',
      title: t('common:alert.link.portRejected'),
      body: connectError,
      dismiss: 'connect',
      action: { label: t('common:alert.actions.disconnect'), kind: 'disconnect' },
    })
  }

  if (status === 'connected' && armState) {
    const parts = describeArmFaultParts(armState, t)
    for (const [i, part] of parts.entries()) {
      danger = true
      items.push({ id: `device-${i}`, source: 'device', title: part.text, body: part.body })
    }
    if (parts.length && armState.state === 'fault') hint = t('solo:fault.stateHint')
  }

  if (opError) {
    danger = true
    items.push({
      id: 'op',
      source: 'op',
      title: t('common:alert.opFailed', { op: t(opError.opKey, opError.opVars) }),
      body: opError.msg,
      dismiss: 'op',
      action:
        opError.action === 'activate'
          ? { label: t('common:alert.actions.activate'), kind: 'activate' }
          : undefined,
    })
    footnote = t('common:alert.operationFootnote')
  }

  if (!items.length) return null
  return { tone: danger ? 'danger' : 'warn', items, hint, footnote }
}

const KNOWN_STATES = new Set(['disabled', 'ready', 'moving', 'zero_gravity', 'stopped', 'fault'])

type StateChipModel = {
  tone: 'off' | 'ok' | 'info'
  text: string
  pulse?: boolean
  feather?: boolean
}

/** 把固件状态、运动在途、回放锁定合并成一颗状态 chip，取代原来的三组键值读数。 */
function describeStateChip(input: {
  status: ConnectionStatus
  armState: RobotState | null
  motionBusy: boolean
  replayActive: boolean
  t: TFunction
}): StateChipModel {
  const { status, armState, motionBusy, replayActive, t } = input
  if (status === 'connecting') return { tone: 'off', text: t('common:connecting') }
  if (status === 'upgrading') return { tone: 'off', text: t('common:upgrading') }
  if (status !== 'connected') return { tone: 'off', text: t('common:alert.state.offline') }
  if (!armState) return { tone: 'off', text: '—' }

  const state = armState.state.trim()
  const enabled = armState.enabled
  if (state === 'zero_gravity') {
    return enabled
      ? { tone: 'info', feather: true, text: t('common:alert.state.zeroGravity') }
      : { tone: 'info', feather: true, text: t('common:alert.state.zeroGravityOnly') }
  }
  if (!enabled) {
    // 固件加了新状态时原样显示，不猜翻译。
    if (state && state !== 'disabled' && !KNOWN_STATES.has(state)) return { tone: 'off', text: state }
    return { tone: 'off', text: t('common:alert.state.disabled') }
  }
  if (replayActive) return { tone: 'ok', pulse: true, text: t('common:alert.state.enabledReplay') }
  if (state === 'moving' || motionBusy) {
    return { tone: 'ok', pulse: true, text: t('common:alert.state.enabledMoving') }
  }
  if (state === 'fault') return { tone: 'ok', text: t('common:alert.state.enabledOnly') }
  if (state === 'stopped') return { tone: 'ok', text: t('common:alert.state.stopped') }
  if (state === 'ready' || state === 'disabled' || !state) {
    return { tone: 'ok', text: t('common:alert.state.enabledIdle') }
  }
  return { tone: 'ok', text: state }
}

type TopBarStatusProps = {
  status: ConnectionStatus
  armState: RobotState | null
  motionBusy: boolean
  lastError: string | null
  connectError: string | null
  connectConflict?: ConnectConflict | null
  onReconnect: () => void
  onDisconnect: () => void
  onDismissConnectError: () => void
  onTakeover?: () => void
}

export function TopBarStatus({
  status,
  armState,
  motionBusy,
  lastError,
  connectError,
  connectConflict = null,
  onReconnect,
  onDisconnect,
  onDismissConnectError,
  onTakeover,
}: TopBarStatusProps) {
  const { t } = useTranslation(['common', 'solo'])
  const navigate = useNavigate()
  const opError = useOpError()
  const replayActive = useReplayActive()
  const [alertOpen, setAlertOpen] = useState(false)

  const alert = buildTopBarAlert({
    status, armState, lastError, connectError, connectConflict, opError, t,
  })
  const hasAlert = alert !== null
  useEffect(() => {
    if (!hasAlert) setAlertOpen(false)
  }, [hasAlert])
  const chip = describeStateChip({ status, armState, motionBusy, replayActive, t })

  const dismiss = (id: 'connect' | 'op') => {
    setAlertOpen(false)
    if (id === 'op') setOpError(null)
    else onDismissConnectError()
  }

  const runAction = (kind: AlertActionKind) => {
    setAlertOpen(false)
    if (kind === 'reconnect') onReconnect()
    else if (kind === 'disconnect') onDisconnect()
    else if (kind === 'activate') navigate('/settings?tab=activation')
    else if (kind === 'takeover') onTakeover?.()
  }

  return (
    <div className="relative flex flex-none items-center gap-2">
      <span
        data-testid="topbar-state"
        data-tone={chip.tone}
        className={cn(
          'inline-flex h-7 flex-none items-center gap-1.5 rounded-full border px-[0.6875rem] text-[0.84375rem] font-semibold whitespace-nowrap',
          chip.tone === 'ok' && 'border-ok-line bg-ok-soft text-ok',
          chip.tone === 'info' && 'border-info-line bg-info-soft text-info',
          chip.tone === 'off' && 'border-line bg-line-soft text-ink-soft',
        )}
      >
        {chip.feather ? (
          <Feather className="size-3.5 flex-none" />
        ) : chip.pulse ? (
          <span
            data-testid="topbar-moving"
            className="inline-block size-1.5 animate-pulse rounded-full bg-[var(--info)]"
          />
        ) : (
          <span className="size-[0.4375rem] rounded-full bg-current" />
        )}
        <span>{chip.text}</span>
      </span>

      {alert ? (
        <Popover open={alertOpen} onOpenChange={setAlertOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              id="topbar-alert"
              data-testid="topbar-alert"
              data-tone={alert.tone}
              aria-label={t('common:alert.title')}
              title={
                alert.items[0].body
                  ? `${alert.items[0].title}：${alert.items[0].body}`
                  : alert.items[0].title
              }
              className={cn(
                'inline-flex h-7 max-w-[18rem] min-w-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[0.84375rem] font-semibold',
                alert.tone === 'warn'
                  ? 'border-warn-line bg-warn-soft text-warn'
                  : 'border-danger-line bg-danger-soft text-danger',
              )}
            >
              <TriangleAlert className="size-3.5 flex-none" />
              {alert.items.length > 1 ? (
                <span
                  className={cn(
                    'inline-grid h-[1.125rem] min-w-[1.125rem] flex-none place-items-center rounded-full px-1 text-[0.75rem] font-bold',
                    alert.tone === 'warn'
                      ? 'bg-warn text-[var(--warn-soft)]'
                      : 'bg-danger text-[var(--danger-soft)]',
                  )}
                >
                  {alert.items.length}
                </span>
              ) : null}
              <span className="min-w-0 truncate">{alert.items[0].title}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            data-testid="alert-popover"
            aria-label={t('common:alert.title')}
            className="max-h-[min(70vh,460px)] w-[min(27rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-line bg-card p-3.5 text-ink shadow-lg"
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-bold text-ink">{t('common:alert.title')}</span>
                <span className="text-[0.78125rem] font-semibold text-ink-subtle">
                  {t('common:alert.count', { count: alert.items.length })}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setAlertOpen(false)}
                aria-label={t('common:close')}
                className="inline-grid size-6 cursor-pointer place-items-center rounded-md text-ink-subtle hover:bg-muted/60 hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            </div>

            {alert.items.map((item) => (
              <div
                key={item.id}
                data-testid="alert-item"
                className="flex gap-2.5 border-t border-line-soft py-2.5"
              >
                <span className="mt-px flex-none text-danger">
                  {item.source === 'device' ? (
                    <TriangleAlert className="size-4" />
                  ) : (
                    <CircleAlert className="size-4" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[0.875rem] font-semibold text-ink">{item.title}</span>
                    <span className="rounded-full border border-line px-1.5 py-px text-[0.71875rem] font-semibold text-ink-subtle">
                      {t(`common:alert.source.${item.source}`)}
                    </span>
                    {item.dismiss ? (
                      <button
                        type="button"
                        data-testid={`alert-dismiss-${item.dismiss}`}
                        onClick={() => dismiss(item.dismiss!)}
                        aria-label={t('common:alert.dismiss')}
                        className="ml-auto inline-grid size-6 cursor-pointer place-items-center rounded-md text-ink-subtle hover:bg-muted/60 hover:text-ink"
                      >
                        <X className="size-3.5" />
                      </button>
                    ) : null}
                  </div>
                  {item.body ? (
                    <p className="mt-1 text-xs leading-relaxed text-ink-muted">{item.body}</p>
                  ) : null}
                  {item.action ? (
                    <button
                      type="button"
                      data-testid={`alert-action-${item.action.kind}`}
                      onClick={() => runAction(item.action!.kind)}
                      className="mt-1.5 inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-xs font-semibold text-link hover:underline"
                    >
                      {item.action.label} →
                    </button>
                  ) : null}
                </div>
              </div>
            ))}

            {alert.hint ? (
              <div className="mt-1 rounded-lg bg-line-soft px-2.5 py-2 text-xs leading-relaxed text-ink-muted">
                <strong className="mb-0.5 block font-semibold text-ink-strong">
                  {t('common:alert.hint')}
                </strong>
                {alert.hint}
              </div>
            ) : null}
            {alert.footnote ? (
              <div className="mt-2 text-[0.78125rem] text-ink-subtle">{alert.footnote}</div>
            ) : null}

            <div className="mt-2.5 flex items-center justify-between border-t border-line-soft pt-2.5 text-xs text-ink-subtle">
              <span>{t('common:alert.justNow')}</span>
              <button
                type="button"
                onClick={() => {
                  setAlertOpen(false)
                  navigate('/log')
                }}
                className="inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-xs font-semibold text-link hover:underline"
              >
                {t('common:alert.viewLogs')} →
              </button>
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  )
}
