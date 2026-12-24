import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Grab, RotateCcw, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { vrBridge } from './vrDaemonClient'
import type { VrLinkView } from './useVrLink'

const GRIPPER_PROCESS = 'gripper_server'

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * VR 页右列的夹爪卡片（控制页夹爪面板的同位）。
 *
 * 夹爪服务（`gripper_server`）归桥托管：开始遥操时桥自动拉起并确认使能；它崩了 /
 * 被停了以后，操作员在这里点一下就能重试，不必去终端。夹爪开合本身仍由头显扳机
 * 经 `effector` → `gripper_server` 驱动，这一页不重复放开合按钮。
 */
export function VrGripperPanel({ vm }: { vm: VrLinkView }) {
  const { t } = useTranslation('vr')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const kind = vm.effectorKind
  const remote = vm.effectorRemote || '127.0.0.1:9003'
  const proc = vm.processes.find((p) => p.name === GRIPPER_PROCESS) ?? null
  const managed = vm.effectorGripperManaged || proc !== null
  const procStatus = proc?.status ?? ''
  const procBad = procStatus !== '' && procStatus !== 'running' && procStatus !== 'starting'
  const connected = vm.gripperServiceConnected
  const enabled = vm.gripperServiceEnabled

  const procFailed = procStatus === 'crashed' || procStatus === 'error'
  const bad = procFailed || connected === false
  const ok = kind === 'gripper' && connected === true && !procBad
  const badgeVariant = ok ? 'success' : bad ? 'destructive' : 'outline'
  const statusText = !vm.bridgeOnline
    ? t('link.diagOff')
    : !kind || kind === 'none'
      ? t('gripper.notConfiguredBadge')
      : kind !== 'gripper'
        ? kind
        : procStatus !== ''
          ? t(`processes.status.${procStatus}`, { defaultValue: procStatus })
          : connected === true
            ? t('gripper.connectedBadge')
            : connected === false
              ? t('gripper.downBadge')
              : t('gripper.waitingBadge')

  const canStart = vm.bridgeOnline && kind === 'gripper' && managed
  const needsRecheck =
    canStart && !procBad && (connected === false || enabled === false)
  const canStartAction = canStart && (procBad || proc === null || needsRecheck)
  const actionLabel = needsRecheck
    ? t('gripper.recheck')
    : procBad && (procStatus === 'crashed' || procStatus === 'error')
      ? t('gripper.retry')
      : t('gripper.start')

  const startGripper = () => {
    if (busy) return
    setBusy(true)
    setError(null)
    vrBridge.startProcesses([GRIPPER_PROCESS]).then(
      () => setBusy(false),
      (err: unknown) => {
        setBusy(false)
        setError(messageOf(err))
      },
    )
  }

  return (
    <Card
      data-testid="vr-gripper-panel"
      className="flex flex-none flex-col gap-2.5 rounded-[0.875rem] px-3.5 py-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
          <Grab className="size-4 flex-none text-primary" />
          {t('gripper.title')}
        </div>
        <Badge variant={badgeVariant} className="h-auto rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold">
          {statusText}
        </Badge>
      </div>

      {!vm.bridgeOnline ? (
        <div className="text-[0.75rem] leading-relaxed text-muted-foreground">
          {t('gripper.waitingBridge')}
        </div>
      ) : !kind || kind === 'none' ? (
        <div className="text-[0.75rem] leading-relaxed text-muted-foreground">
          {t('link.gripperNotConfigured')}
        </div>
      ) : kind !== 'gripper' ? (
        <div className="text-[0.75rem] leading-relaxed text-muted-foreground">
          {t('link.gripperOtherEffector', { kind })}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 text-[0.75rem]">
            <span className="text-ink-muted">{t('gripper.serviceLabel')}</span>
            {managed ? (
              <span className="flex items-center gap-1.5 font-mono text-[0.6875rem] text-ink-muted">
                <span
                  className="size-1.5 flex-none rounded-full"
                  style={{
                    background: procBad
                      ? 'var(--danger)'
                      : procStatus === 'running' || procStatus === 'starting'
                        ? 'var(--ok)'
                        : 'var(--ink-faint)',
                  }}
                />
                {GRIPPER_PROCESS}
                <span className="font-sans">
                  {t(`processes.status.${procStatus || 'stopped'}`, { defaultValue: procStatus })}
                </span>
              </span>
            ) : (
              <span className="font-mono text-[0.6875rem] text-ink-muted">{remote}</span>
            )}
          </div>

          {managed && procBad && (proc?.lastError || proc?.exitCode != null) ? (
            <div className="break-words font-mono text-[0.65625rem] text-danger">
              {proc?.lastError || `exit ${proc?.exitCode}`}
            </div>
          ) : null}

          {managed && procStatus === 'running' && connected === false ? (
            <div className="flex items-start gap-1.5 rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2 text-[0.71875rem] leading-relaxed text-warn">
              <TriangleAlert className="mt-0.5 size-3.5 flex-none" />
              <span>
                {t('link.gripperServiceDown', {
                  remote,
                  reason: vm.gripperServiceError || t('link.gripperNoReason'),
                })}
              </span>
            </div>
          ) : null}

          {ok ? (
            <div className="text-[0.75rem] leading-relaxed text-ok">
              {t('link.gripperServiceConnected', {
                device: vm.gripperServiceDevice || '—',
              })}
              {enabled === false ? ` · ${t('gripper.notEnabled')}` : ''}
              {enabled === true ? ` · ${t('gripper.enabled')}` : ''}
            </div>
          ) : null}

          {(procStatus === 'running' || !managed) && connected === null ? (
            <div className="text-[0.75rem] leading-relaxed text-muted-foreground">
              {t('link.gripperServiceWaiting')}
            </div>
          ) : null}

          {managed && vm.effectorManaged && vm.upstreamRunning && vm.effectorStatus !== ''
            && vm.effectorStatus !== 'running' ? (
            <div className="rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2 text-[0.71875rem] leading-relaxed text-warn">
              {t('link.gripperEffectorDown', { status: vm.effectorStatus })}
            </div>
          ) : null}

          {!managed ? (
            <div className="text-[0.65625rem] leading-relaxed text-muted-foreground">
              {t('gripper.notManaged')}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-1.5 rounded-[0.625rem] border border-danger-line bg-danger-soft px-2.5 py-2 text-[0.71875rem] leading-relaxed break-words text-danger"
            >
              <TriangleAlert className="mt-0.5 size-3.5 flex-none" />
              <span>{error}</span>
            </div>
          ) : null}

          {canStartAction ? (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={startGripper}
              className="h-9 w-full rounded-[0.625rem] text-[0.8125rem] font-semibold"
            >
              <RotateCcw className="size-3.5" />
              {busy ? t('gripper.starting') : actionLabel}
            </Button>
          ) : null}

          <div className="text-[0.65625rem] leading-relaxed text-muted-foreground">
            {t('link.gripperControlledByHeadset')}
          </div>
        </>
      )}
    </Card>
  )
}
