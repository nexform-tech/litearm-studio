import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import {
  Activity,
  CircleDot,
  Grip,
  RefreshCw,
  ScrollText,
  TriangleAlert,
} from 'lucide-react'
import { PreviewPanel, type PreviewPoseSource } from '@/components/PreviewPanel'
import { SegmentedControl, type SegItem } from '@/components/SegmentedControl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { StatCard } from '@/components/StatCard'
import { useArmPorts, useGripperChannels, useOwnership } from '@/lib/arm'
import type { OwnershipDevice } from '@/lib/arm'
import { formatArmError } from '@/lib/arm'
import { ROW_OVERFLOW, SCROLL_COLUMN } from '@/lib/responsive'
import { formatClock, useTimeDisplay } from '@/lib/timeDisplay'
import { cn } from '@/lib/utils'
import { teleopClient } from './teleopClient'
import type {
  TeleopArmPort,
  TeleopArmSnapshot,
  TeleopGripSnapshot,
} from './teleopClient'
import {
  hasSavedTeleopConfig,
  loadTeleopConfig,
  saveTeleopConfig,
  type TeleopConfig,
} from './teleopConfig'
import { useTeleopLogs } from './useTeleopLogs'
import { useTeleopStatus } from './useTeleop'
import { TeleopStopButton } from './TeleopStopButton'

/**
 * 三列，按职责分工（与 VR 页同一套骨架）：
 *
 *   左列 = 状态（只读）：主从链路、设备状态（机械臂 + 夹爪 + 健康告警）、最近日志
 *   中列 = 3D 机械臂预览（单臂模型，主/从切换）
 *   右列 = 操作：通栏急停（与控制页 STOP 同位）、机械臂遥操、夹爪遥操
 */
const GRID: CSSProperties = {
  flex: 1,
  display: 'grid',
  gridTemplateColumns: 'minmax(19rem, 0.95fr) minmax(24rem, 1.38fr) minmax(20.5rem, 1fr)',
  gridTemplateRows: 'minmax(0, 1fr)',
  gap: '0.875rem',
  padding: '0.875rem',
  minHeight: '0rem',
  ...ROW_OVERFLOW,
}
const CELL: CSSProperties = { ...SCROLL_COLUMN, gap: '0.75rem' }

/** Radix Select 拒绝 `value=""`（那是它的空值哨兵），空配置用显式哨兵表示。 */
const NONE_VALUE = '__none__'

function errorText(err: unknown): string {
  const formatted = formatArmError(err)
  if (formatted) return formatted
  return err instanceof Error ? err.message : String(err)
}

function deviceConflict(
  devices: OwnershipDevice[] | undefined,
  kind: 'arm' | 'gripper',
): OwnershipDevice | null {
  if (!devices) return null
  return (
    devices.find(
      (d) =>
        d.kind === kind &&
        ((d.owner !== null && d.owner !== 'teleop') || d.abnormal !== null),
    ) ?? null
  )
}

function conflictLabel(
  device: OwnershipDevice,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (device.abnormal) return t('common:ownership.abnormalTitle')
  return t('common:ownership.heldBy', {
    holder: t(`common:ownership.holders.${device.owner ?? ''}`, {
      defaultValue: device.ownerLabel || device.owner || '',
    }),
  })
}

function PortSelect({
  value,
  onChange,
  options,
  disabled,
  testId,
  noneLabel,
  ariaLabel,
}: {
  value: string
  onChange: (v: string) => void
  options: Array<{ value: string; label: string }>
  disabled?: boolean
  testId?: string
  noneLabel: string
  ariaLabel: string
}) {
  // 当前值可能不在枚举结果里（设备刚拔掉）：仍留一项，避免 Radix 退回占位符。
  const all = [...options]
  if (value && !all.some((o) => o.value === value)) all.unshift({ value, label: value })
  return (
    <Select
      value={value || NONE_VALUE}
      onValueChange={(next) => onChange(next === NONE_VALUE ? '' : next)}
      disabled={disabled}
    >
      <SelectTrigger
        data-testid={testId}
        aria-label={ariaLabel}
        className="h-8 w-full min-w-0 text-xs"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE_VALUE}>{noneLabel}</SelectItem>
        {all.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function ChannelInput({
  value,
  onChange,
  options,
  disabled,
  testId,
  ariaLabel,
}: {
  value: string
  onChange: (v: string) => void
  options: string[]
  disabled?: boolean
  testId: string
  ariaLabel: string
}) {
  const listId = `${testId}-options`
  return (
    <>
      <Input
        data-testid={testId}
        aria-label={ariaLabel}
        list={listId}
        placeholder="can0"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 text-xs"
      />
      <datalist id={listId}>
        {options.map((opt) => (
          <option key={opt} value={opt} />
        ))}
      </datalist>
    </>
  )
}

function Field({
  label,
  children,
  className,
}: {
  label: string
  children: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex min-w-0 flex-1 flex-col gap-1 text-[0.6875rem] text-muted-foreground', className)}>
      <span>{label}</span>
      {children}
    </div>
  )
}

function ConflictBanner({
  title,
  text,
  deviceLabel,
  buttonLabel,
  onTakeover,
  disabled,
  testId,
  buttonTestId,
}: {
  title: string
  text: string
  deviceLabel: string
  buttonLabel: string
  onTakeover: () => void
  disabled?: boolean
  testId: string
  buttonTestId: string
}) {
  const { t } = useTranslation(['common', 'teleop'])
  return (
    <div
      data-testid={testId}
      className="flex items-start gap-2 rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2"
    >
      <TriangleAlert size="0.9375rem" className="mt-[0.0625rem] flex-none text-warn" />
      <div className="min-w-0 flex-1">
        <div className="text-[0.78125rem] font-semibold text-warn">{title}</div>
        <div className="text-[0.6875rem] leading-relaxed text-warn/85">
          {text}
          {deviceLabel ? ` · ${deviceLabel}` : ''}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            data-testid={buttonTestId}
            disabled={disabled}
            onClick={onTakeover}
            className="rounded-[0.4375rem]"
          >
            {buttonLabel}
          </Button>
          <span className="text-[0.6875rem] text-warn/85">
            {t('common:ownership.needsTakeover')}
          </span>
        </div>
      </div>
    </div>
  )
}

function ErrorAlert({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-[0.625rem] border border-danger-line bg-danger-soft px-2.5 py-2 text-[0.71875rem] leading-relaxed text-danger"
    >
      <TriangleAlert className="mt-[0.0625rem] size-3.5 flex-none" />
      <span className="min-w-0 break-words">{message}</span>
    </div>
  )
}

function JointTable({ snapshot }: { snapshot: TeleopArmSnapshot }) {
  const { t } = useTranslation('teleop')
  const n = snapshot.q?.length ?? 0
  return (
    <div className="overflow-x-auto rounded-[0.5rem] border border-line-soft">
      <table className="w-full font-mono text-[0.6875rem]">
        <thead className="bg-muted/40 text-muted-foreground">
          <tr>
            <th className="px-1.5 py-1 text-left font-medium">{t('joints.joint')}</th>
            <th className="px-1.5 py-1 text-right font-medium">{t('joints.q')}</th>
            <th className="px-1.5 py-1 text-right font-medium">{t('joints.dq')}</th>
            <th className="px-1.5 py-1 text-right font-medium">{t('joints.tau')}</th>
            <th className="px-1.5 py-1 text-right font-medium">{t('joints.temps')}</th>
            <th className="px-1.5 py-1 text-right font-medium">{t('joints.err')}</th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: n }, (_, i) => {
            const err = snapshot.err?.[i] ?? 0
            const bad = err !== 1
            return (
              <tr key={i} className="border-t border-line-soft">
                <td className="px-1.5 py-0.5 text-muted-foreground">J{i + 1}</td>
                <td className="px-1.5 py-0.5 text-right">{snapshot.q[i]?.toFixed(3) ?? '—'}</td>
                <td className="px-1.5 py-0.5 text-right">{snapshot.dq?.[i]?.toFixed(3) ?? '—'}</td>
                <td className="px-1.5 py-0.5 text-right">{snapshot.tau?.[i]?.toFixed(2) ?? '—'}</td>
                <td className="px-1.5 py-0.5 text-right">
                  {snapshot.t_mos?.[i]?.toFixed(0) ?? '—'} / {snapshot.t_coil?.[i]?.toFixed(0) ?? '—'}
                </td>
                <td className={cn('px-1.5 py-0.5 text-right font-semibold', bad ? 'text-danger' : 'text-ok')}>
                  {err}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ArmSection({
  title,
  role,
  snapshot,
  active,
}: {
  title: string
  role: 'master' | 'slave'
  snapshot: TeleopArmSnapshot | null
  active: boolean
}) {
  const { t } = useTranslation('teleop')
  const connected = snapshot?.connected === true
  const stateText = snapshot?.error
    ? snapshot.error
    : snapshot?.teleop_active
      ? role === 'master'
        ? t('arm.masterRunning', {
            hz: (snapshot.state_hz || 0).toFixed(0),
            frames: snapshot.frames_sent,
          })
        : t('arm.slaveRunning', {
            frames: snapshot.frames_received,
            age: snapshot.frame_age == null ? '—' : `${(snapshot.frame_age * 1000).toFixed(0)} ms`,
            trips: snapshot.watchdog_trips,
          })
      : connected
        ? t('arm.connectedIdle')
        : active
          ? t('arm.connecting')
          : t('arm.idle')

  return (
    <div
      data-testid={`teleop-arm-${role}`}
      className="flex flex-col gap-1.5 rounded-[0.625rem] border border-line-soft px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CircleDot size="0.875rem" className="flex-none text-muted-foreground" />
          <span className="text-[0.875rem] font-semibold text-foreground">{title}</span>
        </div>
        <Badge
          variant={connected ? 'success' : 'outline'}
          className="h-auto flex-none rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold"
        >
          {connected ? t('arm.connected') : active ? t('arm.connecting') : t('arm.disconnected')}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem] text-muted-foreground">
        <span className="font-mono">{snapshot?.firmware || '—'}</span>
        {snapshot?.mode_name ? <span className="font-mono">{snapshot.mode_name}</span> : null}
        {snapshot?.enabled ? <span>{t('arm.enabled')}</span> : null}
        {snapshot?.faulted || snapshot?.joint_fault ? (
          <span className="font-semibold text-danger">
            {t('arm.faulted')} {snapshot?.flag_names?.join(' ') || ''}
          </span>
        ) : null}
      </div>
      <div className={cn('text-[0.71875rem]', snapshot?.error ? 'text-danger' : 'text-muted-foreground')}>
        {stateText}
      </div>
      {snapshot && (snapshot.q?.length ?? 0) > 0 ? <JointTable snapshot={snapshot} /> : null}
    </div>
  )
}

type StatusAlert = { tone: 'danger' | 'warn'; text: string }

const DeviceStatusCard = memo(function DeviceStatusCard() {
  const { t } = useTranslation('teleop')
  const status = useTeleopStatus()
  const armActive = status?.arm.active === true
  const gripActive = status?.gripper.active === true
  const active = armActive || gripActive
  const master = status?.arm.master ?? null
  const slave = status?.arm.slave ?? null
  const gripMaster = status?.gripper.master ?? null
  const gripSlave = status?.gripper.slave ?? null
  const armHasData = master !== null || slave !== null
  const gripHasData = gripMaster !== null || gripSlave !== null
  const showSections = active || armHasData || gripHasData

  const alerts: StatusAlert[] = []
  const armSides: Array<{ snap: TeleopArmSnapshot | null; side: string }> = [
    { snap: master, side: t('arm.leaderTitle') },
    { snap: slave, side: t('arm.followerTitle') },
  ]
  for (const { snap, side } of armSides) {
    if (!snap) continue
    if (snap.error) {
      alerts.push({ tone: 'danger', text: t('device.alertArmError', { side, message: snap.error }) })
    }
    if (snap.faulted || snap.joint_fault) {
      const flags = snap.flag_names?.join(' ') ?? ''
      alerts.push({
        tone: 'danger',
        text: t('device.alertArmFault', { side, flags: flags ? ` (${flags})` : '' }),
      })
    }
  }
  const gripSides: Array<{
    role: 'master' | 'slave'
    snap: TeleopGripSnapshot | null
    side: string
  }> = [
    { role: 'master', snap: gripMaster, side: t('gripper.leader') },
    { role: 'slave', snap: gripSlave, side: t('gripper.follower') },
  ]
  for (const { snap, side } of gripSides) {
    if (!snap) continue
    if (snap.error) {
      alerts.push({ tone: 'danger', text: t('device.alertGripError', { side, message: snap.error }) })
    }
    if (snap.fault) {
      alerts.push({ tone: 'danger', text: t('device.alertGripFault', { side, message: snap.fault }) })
    }
  }
  if (armActive && master && slave && !master.matching) {
    alerts.push({ tone: 'warn', text: t('device.alertUnmatched') })
  }
  if (slave && slave.frame_age != null && slave.frame_age > 0.25) {
    alerts.push({ tone: 'warn', text: t('device.alertFrameAge', { ms: Math.round(slave.frame_age * 1000) }) })
  }
  const watchdogTrips = (master?.watchdog_trips ?? 0) + (slave?.watchdog_trips ?? 0)
  if (watchdogTrips > 0) {
    alerts.push({ tone: 'warn', text: t('device.alertWatchdog', { n: watchdogTrips }) })
  }
  const rejects = (master?.rejects ?? 0) + (slave?.rejects ?? 0)
  if (rejects > 0) {
    alerts.push({ tone: 'warn', text: t('device.alertRejects', { n: rejects }) })
  }
  if (gripMaster?.stale || gripSlave?.stale) {
    alerts.push({ tone: 'warn', text: t('device.alertGripStale') })
  }
  if (gripMaster?.over_torque || gripSlave?.over_torque) {
    alerts.push({ tone: 'warn', text: t('device.alertGripOverTorque') })
  }
  const mismatches = new Set(
    gripSides.map(({ snap }) => snap?.mismatch).filter((m): m is string => !!m),
  )
  for (const mismatch of mismatches) {
    alerts.push({ tone: 'warn', text: mismatch })
  }
  const gripFailures =
    (gripMaster?.rejected ?? 0) + (gripMaster?.send_failed ?? 0) +
    (gripSlave?.rejected ?? 0) + (gripSlave?.send_failed ?? 0)
  if (gripFailures > 0) {
    alerts.push({ tone: 'warn', text: t('device.alertGripFailures', { n: gripFailures }) })
  }
  const hasDanger = alerts.some((alert) => alert.tone === 'danger')

  return (
    <Card
      data-testid="teleop-device-status"
      className="flex max-h-[24rem] min-h-0 flex-none flex-col gap-2.5 rounded-[0.875rem] px-3.5 py-3.5"
    >
      <div className="flex flex-none items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <CircleDot size="1rem" /> {t('device.title')}
        </div>
        {alerts.length > 0 ? (
          <Badge
            data-testid="teleop-device-alerts"
            variant="outline"
            className={cn(
              'h-auto flex-none rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold',
              hasDanger
                ? 'border-danger-line bg-danger-soft text-danger'
                : 'border-warn-line bg-warn-soft text-warn',
            )}
          >
            {t('device.alerts', { count: alerts.length })}
          </Badge>
        ) : active ? (
          <Badge
            data-testid="teleop-device-alerts"
            variant="success"
            className="h-auto flex-none rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold"
          >
            {t('device.normal')}
          </Badge>
        ) : null}
      </div>

      {alerts.length > 0 ? (
        <div className="flex flex-none flex-col gap-1">
          {alerts.map((alert, index) => (
            <div
              key={`${alert.tone}-${index}`}
              className={cn(
                'flex items-start gap-1.5 rounded-[0.5rem] px-2 py-1 text-[0.71875rem] leading-snug',
                alert.tone === 'danger' ? 'bg-danger-soft text-danger' : 'bg-warn-soft text-warn',
              )}
            >
              <TriangleAlert className="mt-0.5 size-3.5 flex-none" />
              <span className="min-w-0 break-words">{alert.text}</span>
            </div>
          ))}
        </div>
      ) : null}

      {!showSections ? (
        <div className="flex-none text-[0.75rem] text-muted-foreground">{t('device.notActive')}</div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
          {armHasData || armActive ? (
            <div className="flex flex-col gap-1.5">
              <ArmSection
                role="master"
                title={t('arm.leaderTitle')}
                snapshot={master}
                active={armActive}
              />
              <ArmSection
                role="slave"
                title={t('arm.followerTitle')}
                snapshot={slave}
                active={armActive}
              />
            </div>
          ) : (
            <div className="text-[0.75rem] text-muted-foreground">{t('device.armDisconnected')}</div>
          )}

          {gripHasData || gripActive ? (
            <div
              className={cn(
                'flex flex-col gap-1.5',
                (armHasData || armActive) && 'border-t border-line-soft pt-2',
              )}
            >
              {gripSides.map(({ role, snap, side }) => (
                <div
                  key={role}
                  data-testid={`teleop-grip-${role}`}
                  className="rounded-[0.625rem] border border-line-soft px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2 text-[0.8125rem] font-semibold text-foreground">
                    <span>{side}</span>
                    <span className="text-[0.6875rem] font-normal text-muted-foreground">
                      {snap?.connected
                        ? snap.teleop_active
                          ? t('gripper.followingState')
                          : t('gripper.connectedIdle')
                        : t('gripper.disconnected')}
                    </span>
                  </div>
                  {snap?.error ? (
                    <div className="mt-0.5 break-words text-[0.6875rem] text-danger">{snap.error}</div>
                  ) : snap?.fault ? (
                    <div className="mt-0.5 break-words text-[0.6875rem] text-danger">{snap.fault}</div>
                  ) : null}
                  {snap && snap.connected ? (
                    <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[0.65625rem] text-muted-foreground">
                      <span>{t('gripper.openness')}: {snap.openness.toFixed(2)}</span>
                      <span>{t('gripper.position')}: {snap.position_mm.toFixed(1)} mm</span>
                      <span>{t('gripper.force')}: {snap.force_n.toFixed(1)} N</span>
                      <span>{t('gripper.torque')}: {snap.torque_nm.toFixed(2)} Nm</span>
                      <span>{t('gripper.loop')}: {snap.loop_hz.toFixed(0)} Hz</span>
                      <span>{t('gripper.frames')}: {role === 'master' ? snap.frames_sent : snap.frames_received}</span>
                      {snap.over_torque ? <span className="text-danger">{t('gripper.overTorque')}</span> : null}
                      {snap.stale ? <span className="text-warn">{t('gripper.stale')}</span> : null}
                      {snap.mismatch ? <span className="col-span-2 text-warn">{snap.mismatch}</span> : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div
              className={cn(
                'text-[0.75rem] text-muted-foreground',
                (armHasData || armActive) && 'border-t border-line-soft pt-2',
              )}
            >
              {t('device.gripDisconnected')}
            </div>
          )}
        </div>
      )}
    </Card>
  )
})

const LinkCard = memo(function LinkCard({ cfg }: { cfg: TeleopConfig }) {
  const { t } = useTranslation('teleop')
  const status = useTeleopStatus()
  const master = status?.arm.master ?? null
  const slave = status?.arm.slave ?? null
  const port = status?.ports.arm
  const masterHz = master?.link_hz ?? 0
  const slaveHz = slave?.link_hz ?? 0
  const age = slave?.frame_age == null ? '—' : `${(slave.frame_age * 1000).toFixed(0)}`
  return (
    <Card className="flex-none gap-2.5 rounded-[0.875rem] px-3.5 py-3.5">
      <div className="flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
        <Activity size="1rem" /> {t('link.title')}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[0.625rem] border border-line-soft bg-muted/20 px-2.5 py-1.5 font-mono text-[0.6875rem]">
        <span className="flex items-center gap-1.5">
          <span className="font-sans text-muted-foreground">{t('link.master')}</span>
          <span className="text-foreground">{master ? `tcp/0.0.0.0:${port ?? '—'}` : '—'}</span>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="font-sans text-muted-foreground">{t('link.slave')}</span>
          <span className="text-foreground">{slave ? `${cfg.peer}:${port ?? '—'}` : '—'}</span>
        </span>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <StatCard k={t('link.publishHz')} v={masterHz ? masterHz.toFixed(1) : '—'} u="Hz" valueFontSize={14} />
        <StatCard k={t('link.receiveHz')} v={slaveHz ? slaveHz.toFixed(1) : '—'} u="Hz" valueFontSize={14} />
        <StatCard k={t('link.sent')} v={master ? master.frames_sent : '—'} valueFontSize={14} />
        <StatCard k={t('link.received')} v={slave ? slave.frames_received : '—'} valueFontSize={14} />
        <StatCard
          k={t('link.matching')}
          v={master ? (master.matching ? t('link.matched') : t('link.unmatched')) : '—'}
          valueFontSize={12}
        />
        <StatCard k={t('link.frameAge')} v={age} u={age === '—' ? '' : 'ms'} valueFontSize={14} />
      </div>
      <div className="truncate font-mono text-[0.6875rem] text-muted-foreground">
        {t('link.topic', { armId: cfg.armId || 'armA' })} ·{' '}
        {t('link.watchdog', {
          trips: (slave?.watchdog_trips ?? 0) + (master?.watchdog_trips ?? 0),
        })}
      </div>
    </Card>
  )
})

/**
 * 最近日志叶子卡：memo 隔离父级 teleop 状态帧触发的重渲染；时间只在日志/时区/语言变化时
 * 预计算，避免每帧对 50 行重复调用 formatClock。
 */
const RecentLogsCard = memo(function RecentLogsCard() {
  const { t, i18n } = useTranslation('teleop')
  const logs = useTeleopLogs(50)
  const { settings: timeDisplay } = useTimeDisplay()
  const rows = useMemo(() => {
    return logs.map((entry) => {
      const worker = typeof entry.fields.worker === 'string' ? entry.fields.worker : ''
      const tone =
        entry.severity === 'ERROR' || entry.severity === 'FATAL'
          ? 'text-danger'
          : entry.severity === 'WARN'
            ? 'text-warn'
            : 'text-foreground'
      return {
        key: entry.id ?? `${entry.seq}-${entry.tsNs}-${entry.event}`,
        time: formatClock(entry.tsNs / 1e6, timeDisplay, i18n.language),
        worker,
        body: entry.body,
        tone,
      }
    })
  }, [logs, timeDisplay, i18n.language])
  return (
    <Card
      data-testid="teleop-logs-card"
      className="flex min-h-[8rem] flex-1 flex-col gap-2 rounded-[0.875rem] px-3.5 py-3.5"
    >
      <div className="flex flex-none items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <ScrollText size="1rem" /> {t('logs.title')}
        </div>
        <Link
          to="/log?kind=teleop"
          data-testid="teleop-open-logs"
          title={t('logs.openHint')}
          className="flex h-8 flex-none items-center rounded-[0.5rem] px-2.5 text-[0.75rem] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {t('logs.open')}
        </Link>
      </div>
      {rows.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-start rounded-[0.625rem] border border-line-soft bg-muted/20 px-2.5 py-2 text-[0.75rem] text-muted-foreground">
          {t('logs.empty')}
        </div>
      ) : (
        <ol
          data-testid="teleop-logs-list"
          className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto rounded-[0.625rem] border border-line-soft bg-muted/20 p-1.5"
        >
          {rows.map((row) => (
            <li
              key={row.key}
              data-testid="teleop-log-row"
              className="flex items-start gap-2 rounded-[0.4375rem] px-1.5 py-1 odd:bg-muted/40"
            >
              <span className="flex-none font-mono text-[0.65625rem] leading-relaxed text-muted-foreground tabular-nums">
                {row.time}
              </span>
              {row.worker ? (
                <span className="flex-none font-mono text-[0.65625rem] leading-relaxed text-ink-muted">
                  [{row.worker}]
                </span>
              ) : null}
              <span className={cn('min-w-0 flex-1 font-mono text-[0.65625rem] leading-relaxed break-words', row.tone)}>
                {row.body}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  )
})

type ArmPreviewSide = 'master' | 'slave'

const ZERO_JOINTS = [0, 0, 0, 0, 0, 0, 0]

/** 预览卡的臂切换沿用控制页/VR 页同一套紧凑分段样式。 */
const PREVIEW_SEG_CONTAINER: CSSProperties = {
  display: 'flex',
  gap: '0.125rem',
  background: 'var(--line-soft)',
  borderRadius: '0.5rem',
  padding: '0.125rem',
}
const PREVIEW_SEG_ITEM: CSSProperties = {
  padding: '0.1875rem 0.5rem',
  borderRadius: '0.375rem',
  fontSize: '0.71875rem',
  lineHeight: 1.25,
  color: 'var(--ink-subtle)',
  fontWeight: 500,
  whiteSpace: 'nowrap',
}
const PREVIEW_SEG_ACTIVE: CSSProperties = {
  background: 'var(--seg-active)',
  color: 'var(--ink)',
  fontWeight: 650,
  boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.1)',
}

/**
 * 预览姿态来源：按当前选中的主/从臂订阅 teleop 状态，直接推给视口，不经过 React 渲染。
 * 切换臂时 key 变了会重新订阅；选中的一侧没有快照就推零位，避免残留另一条臂的姿态。
 */
function useTeleopPreviewPoses(side: ArmPreviewSide): PreviewPoseSource {
  return useMemo<PreviewPoseSource>(
    () => ({
      key: side,
      subscribe(apply) {
        const push = () => {
          const q = teleopClient.status?.arm[side]?.q
          if (q && q.length > 0) apply(q)
          else apply(ZERO_JOINTS)
        }
        push()
        return teleopClient.subscribe(push)
      },
    }),
    [side],
  )
}

const TeleopPreviewCard = memo(function TeleopPreviewCard() {
  const { t } = useTranslation('teleop')
  const [side, setSide] = useState<ArmPreviewSide>('slave')
  const poses = useTeleopPreviewPoses(side)
  // 只订阅角标/运动态真正用到的两个布尔值：姿态走命令式通道，状态帧不触发 React 重渲染。
  const stateKey = useSyncExternalStore(
    teleopClient.subscribe,
    () => {
      const snap = teleopClient.status?.arm[side]
      const hasPose = snap?.connected === true && (snap.q?.length ?? 0) > 0
      const moving = snap?.teleop_active === true
      return `${hasPose ? 1 : 0}${moving ? 1 : 0}`
    },
    () => '00',
  )
  const hasPose = stateKey[0] === '1'
  const moving = stateKey[1] === '1'
  const sideLabel = side === 'master' ? t('arm.leaderTitle') : t('arm.followerTitle')
  const tabs: SegItem[] = [
    {
      key: 'master',
      label: t('arm.leaderTitle'),
      active: side === 'master',
      onClick: () => setSide('master'),
    },
    {
      key: 'slave',
      label: t('arm.followerTitle'),
      active: side === 'slave',
      onClick: () => setSide('slave'),
    },
  ]
  return (
    <PreviewPanel
      title={t('preview.title')}
      headerExtra={
        <SegmentedControl
          items={tabs}
          ariaLabel={t('preview.pickerLabel')}
          containerStyle={PREVIEW_SEG_CONTAINER}
          itemStyle={PREVIEW_SEG_ITEM}
          activeItemStyle={PREVIEW_SEG_ACTIVE}
        />
      }
      poses={poses}
      badge={
        <span data-testid="teleop-preview-badge">
          {hasPose ? t('preview.source', { side: sideLabel }) : t('preview.disconnected')}
        </span>
      }
      moving={moving}
    />
  )
})

type UpdateConfig = <K extends keyof TeleopConfig>(key: K, value: TeleopConfig[K]) => void

type ControlAction = 'start' | 'stop' | 'takeover' | null

const ArmControlCard = memo(function ArmControlCard({
  cfg,
  update,
  options,
  active,
  claimed,
  fake,
  busy,
  error,
  deviceError,
  conflict,
  conflictText,
  refreshing,
  onRefresh,
  onStart,
  onStop,
  onTakeover,
}: {
  cfg: TeleopConfig
  update: UpdateConfig
  options: Array<{ value: string; label: string }>
  active: boolean
  claimed: boolean
  fake: boolean
  busy: ControlAction
  error: string | null
  deviceError: string | null | undefined
  conflict: OwnershipDevice | null
  conflictText: string
  refreshing: boolean
  onRefresh: () => void
  onStart: () => void
  onStop: () => void
  onTakeover: () => void
}) {
  const { t } = useTranslation(['common', 'teleop'])
  const message = error || deviceError || ''
  return (
    <Card data-testid="teleop-arm-control" className="flex-none gap-2.5 rounded-[0.875rem] px-3.5 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <Activity size="1rem" className="flex-none" /> {t('teleop:arm.title')}
        </div>
        <div className="flex flex-none items-center gap-1.5">
          <Badge
            variant={active ? 'success' : 'outline'}
            data-testid="teleop-arm-state"
            className={cn(
              'h-auto rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold',
              claimed && !active && 'border-warn-line bg-warn-soft text-warn',
            )}
          >
            {active
              ? t('teleop:arm.running')
              : claimed
                ? t('teleop:arm.claimed')
                : t('teleop:arm.stopped')}
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="teleop-refresh-devices"
            disabled={refreshing}
            onClick={onRefresh}
            title={t('teleop:arm.refreshHint')}
            aria-label={t('teleop:arm.refreshHint')}
            className="rounded-[0.375rem] text-muted-foreground"
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
          </Button>
        </div>
      </div>
      {conflict ? (
        <ConflictBanner
          testId="teleop-arm-ownership"
          buttonTestId="teleop-arm-takeover"
          title={t('teleop:arm.takeoverTitle')}
          text={conflictText}
          deviceLabel={conflict.label}
          buttonLabel={
            busy === 'takeover' ? t('teleop:actions.takingOver') : t('teleop:actions.takeover')
          }
          onTakeover={onTakeover}
          disabled={busy !== null}
        />
      ) : null}
      <div className="flex gap-2">
        <Field label={t('teleop:arm.leaderPort')}>
          <PortSelect
            testId="teleop-leader-port"
            ariaLabel={t('teleop:arm.leaderPort')}
            value={cfg.leaderPort}
            onChange={(v) => update('leaderPort', v)}
            options={options}
            disabled={active}
            noneLabel={t('teleop:arm.portNone')}
          />
        </Field>
        <Field label={t('teleop:arm.followerPort')}>
          <PortSelect
            testId="teleop-follower-port"
            ariaLabel={t('teleop:arm.followerPort')}
            value={cfg.followerPort}
            onChange={(v) => update('followerPort', v)}
            options={options}
            disabled={active}
            noneLabel={t('teleop:arm.portNone')}
          />
        </Field>
      </div>
      <div className="flex gap-2">
        <Field label={t('teleop:arm.peer')}>
          <Input
            data-testid="teleop-arm-peer"
            aria-label={t('teleop:arm.peer')}
            value={cfg.peer}
            onChange={(e) => update('peer', e.target.value)}
            disabled={active}
            className="h-8 text-xs"
          />
        </Field>
        <Field label={t('teleop:arm.armId')}>
          <Input
            data-testid="teleop-arm-id"
            aria-label={t('teleop:arm.armId')}
            value={cfg.armId}
            onChange={(e) => update('armId', e.target.value)}
            disabled={active}
            className="h-8 text-xs"
          />
        </Field>
      </div>
      <div className={cn('text-[0.65625rem] leading-snug', fake ? 'text-warn' : 'text-muted-foreground')}>
        {fake ? t('teleop:arm.fakeHint') : t('teleop:arm.hint')}
      </div>
      {message ? <ErrorAlert message={message} /> : null}
      <div className="flex gap-2">
        <Button
          type="button"
          data-testid="teleop-start-arm"
          disabled={busy !== null || conflict !== null || active}
          onClick={onStart}
          className="h-11 min-w-0 flex-1 rounded-[0.625rem] text-[0.84375rem] font-semibold"
        >
          {busy === 'start' ? t('teleop:actions.starting') : t('teleop:actions.start')}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="teleop-stop-arm"
          disabled={busy !== null || (!active && !claimed)}
          onClick={onStop}
          className="h-11 min-w-0 flex-1 rounded-[0.625rem] text-[0.84375rem] font-semibold"
        >
          {busy === 'stop' ? t('teleop:actions.stopping') : t('teleop:actions.stop')}
        </Button>
      </div>
    </Card>
  )
})

const GripperControlCard = memo(function GripperControlCard({
  cfg,
  update,
  channels,
  active,
  claimed,
  fake,
  busy,
  error,
  deviceError,
  conflict,
  conflictText,
  onStart,
  onStop,
  onTakeover,
}: {
  cfg: TeleopConfig
  update: UpdateConfig
  channels: string[]
  active: boolean
  claimed: boolean
  fake: boolean
  busy: ControlAction
  error: string | null
  deviceError: string | null | undefined
  conflict: OwnershipDevice | null
  conflictText: string
  onStart: () => void
  onStop: () => void
  onTakeover: () => void
}) {
  const { t } = useTranslation(['common', 'teleop'])
  const message = error || deviceError || ''
  return (
    <Card data-testid="teleop-grip-control" className="flex-none gap-2.5 rounded-[0.875rem] px-3.5 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <Grip size="1rem" className="flex-none" /> {t('teleop:gripper.title')}
        </div>
        <Badge
          variant={active ? 'success' : 'outline'}
          data-testid="teleop-grip-state"
          className={cn(
            'h-auto flex-none rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold',
            claimed && !active && 'border-warn-line bg-warn-soft text-warn',
          )}
        >
          {active
            ? t('teleop:gripper.running')
            : claimed
              ? t('teleop:gripper.claimed')
              : t('teleop:gripper.stopped')}
        </Badge>
      </div>
      {conflict ? (
        <ConflictBanner
          testId="teleop-grip-ownership"
          buttonTestId="teleop-grip-takeover"
          title={t('teleop:gripper.takeoverTitle')}
          text={conflictText}
          deviceLabel={conflict.label}
          buttonLabel={
            busy === 'takeover' ? t('teleop:actions.takingOver') : t('teleop:actions.takeover')
          }
          onTakeover={onTakeover}
          disabled={busy !== null}
        />
      ) : null}
      <div className="flex gap-2">
        <Field label={t('teleop:gripper.leaderChannel')}>
          <ChannelInput
            testId="teleop-leader-channel"
            ariaLabel={t('teleop:gripper.leaderChannel')}
            value={cfg.leaderChannel}
            onChange={(v) => update('leaderChannel', v)}
            options={channels}
            disabled={active}
          />
        </Field>
        <Field label={t('teleop:gripper.followerChannel')}>
          <ChannelInput
            testId="teleop-follower-channel"
            ariaLabel={t('teleop:gripper.followerChannel')}
            value={cfg.followerChannel}
            onChange={(v) => update('followerChannel', v)}
            options={channels}
            disabled={active}
          />
        </Field>
      </div>
      <div className="flex gap-2">
        <Field label={t('teleop:gripper.peer')}>
          <Input
            data-testid="teleop-grip-peer"
            aria-label={t('teleop:gripper.peer')}
            value={cfg.gripperPeer}
            onChange={(e) => update('gripperPeer', e.target.value)}
            disabled={active}
            className="h-8 text-xs"
          />
        </Field>
        <Field label={t('teleop:gripper.gripId')}>
          <Input
            data-testid="teleop-grip-id"
            aria-label={t('teleop:gripper.gripId')}
            value={cfg.gripId}
            onChange={(e) => update('gripId', e.target.value)}
            disabled={active}
            className="h-8 text-xs"
          />
        </Field>
      </div>
      <div className="flex items-end gap-3">
        <Field label={t('teleop:gripper.torqueLimit')} className="max-w-[10.5rem]">
          <Input
            type="number"
            min={0}
            step={0.1}
            data-testid="teleop-toggle-torque"
            aria-label={t('teleop:gripper.torqueLimit')}
            value={cfg.torqueLimitNm}
            onChange={(e) => {
              const v = Number(e.target.value)
              update('torqueLimitNm', Number.isFinite(v) && v >= 0 ? v : 0)
            }}
            disabled={active}
            className="h-8 w-full text-xs"
          />
        </Field>
        <label
          className={cn(
            'flex h-8 items-center gap-2 text-[0.75rem] text-foreground',
            active ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
          )}
        >
          <input
            type="checkbox"
            data-testid="teleop-align"
            checked={cfg.align}
            disabled={active}
            onChange={(e) => update('align', e.target.checked)}
            className="size-3.5 flex-none accent-primary"
          />
          {t('teleop:gripper.align')}
        </label>
      </div>
      <div className="text-[0.65625rem] leading-snug text-muted-foreground">
        {t('teleop:gripper.torqueHint')}
      </div>
      <div className={cn('text-[0.65625rem] leading-snug', fake ? 'text-warn' : 'text-muted-foreground')}>
        {fake ? t('teleop:gripper.fakeHint') : t('teleop:gripper.hint')}
      </div>
      {message ? <ErrorAlert message={message} /> : null}
      <div className="flex gap-2">
        <Button
          type="button"
          data-testid="teleop-start-grip"
          disabled={busy !== null || conflict !== null || active}
          onClick={onStart}
          className="h-11 min-w-0 flex-1 rounded-[0.625rem] text-[0.84375rem] font-semibold"
        >
          {busy === 'start' ? t('teleop:actions.starting') : t('teleop:actions.start')}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-testid="teleop-stop-grip"
          disabled={busy !== null || (!active && !claimed)}
          onClick={onStop}
          className="h-11 min-w-0 flex-1 rounded-[0.625rem] text-[0.84375rem] font-semibold"
        >
          {busy === 'stop' ? t('teleop:actions.stopping') : t('teleop:actions.stop')}
        </Button>
      </div>
    </Card>
  )
})

export function TeleopConsole() {
  const { t } = useTranslation(['common', 'teleop'])
  const status = useTeleopStatus()
  const ownership = useOwnership()
  const { ports: armPortList, reload: reloadArmPorts } = useArmPorts()
  const { channels } = useGripperChannels()
  const [cfg, setCfg] = useState<TeleopConfig>(() => loadTeleopConfig())
  const [armAction, setArmAction] = useState<ControlAction>(null)
  const [gripAction, setGripAction] = useState<ControlAction>(null)
  const [armError, setArmError] = useState<string | null>(null)
  const [gripError, setGripError] = useState<string | null>(null)
  const [armList, setArmList] = useState<TeleopArmPort[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [autoFillPending, setAutoFillPending] = useState(() => !hasSavedTeleopConfig())

  useEffect(() => {
    let alive = true
    teleopClient
      .listArms()
      .then((arms) => {
        if (alive) setArmList(arms)
      })
      .catch(() => {
        /* 枚举失败时退回 list_ports 的路径列表 */
      })
    return () => {
      alive = false
    }
  }, [])

  // 首次打开且恰好检测到两台臂、又还没配置过主/从端口时，自动预填一主一从。
  useEffect(() => {
    if (!autoFillPending || armList.length !== 2) return
    setAutoFillPending(false)
    if (cfg.leaderPort || cfg.followerPort) return
    const next = { ...cfg, leaderPort: armList[0].device, followerPort: armList[1].device }
    saveTeleopConfig(next)
    setCfg(next)
  }, [autoFillPending, armList, cfg])

  const armPortOptions = useMemo(
    () =>
      armList.length > 0
        ? armList.map((a) => ({ value: a.device, label: a.label || a.device }))
        : armPortList.map((p) => ({ value: p, label: p })),
    [armList, armPortList],
  )
  const armActive = status?.arm.active === true
  const gripActive = status?.gripper.active === true
  const armConflict = deviceConflict(ownership?.devices, 'arm')
  const gripperConflict = deviceConflict(ownership?.devices, 'gripper')
  const fake = status?.fake === true
  // 已接管但还没启动：租约在遥操手里，没有 worker 在跑。
  const ownedByTeleop = (kind: 'arm' | 'gripper') =>
    (ownership?.devices ?? []).some((d) => d.kind === kind && d.owner === 'teleop')
  const armClaimed = !armActive && armConflict === null && ownedByTeleop('arm')
  const gripClaimed = !gripActive && gripperConflict === null && ownedByTeleop('gripper')

  const refreshDevices = useCallback(() => {
    setRefreshing(true)
    reloadArmPorts()
    teleopClient
      .listArms()
      .then((arms) => setArmList(arms))
      .catch(() => {
        /* 保持上一次枚举结果 */
      })
      .finally(() => setRefreshing(false))
  }, [reloadArmPorts])

  const update = useCallback(function update<K extends keyof TeleopConfig>(
    key: K,
    value: TeleopConfig[K],
  ) {
    setCfg((prev) => {
      const next = { ...prev, [key]: value }
      saveTeleopConfig(next)
      return next
    })
  }, [])

  const startArm = useCallback(async () => {
    setArmAction('start')
    setArmError(null)
    try {
      await teleopClient.startArm({
        leaderPort: cfg.leaderPort,
        followerPort: cfg.followerPort,
        peer: cfg.peer,
        armId: cfg.armId,
        confirm: true,
      })
    } catch (err) {
      setArmError(errorText(err))
    } finally {
      setArmAction(null)
    }
  }, [cfg])

  // 接管只做所有权交棒（释放原持有者、拿到租约），不启动 worker；启动由「启动」显式触发。
  const takeoverArm = useCallback(async () => {
    setArmAction('takeover')
    setArmError(null)
    try {
      await teleopClient.takeoverArm({
        leaderPort: cfg.leaderPort,
        followerPort: cfg.followerPort,
      })
    } catch (err) {
      setArmError(errorText(err))
    } finally {
      setArmAction(null)
    }
  }, [cfg])

  const stopArm = useCallback(async () => {
    setArmAction('stop')
    setArmError(null)
    try {
      await teleopClient.stopArm()
    } catch (err) {
      setArmError(errorText(err))
    } finally {
      setArmAction(null)
    }
  }, [])

  const startGripper = useCallback(async () => {
    setGripAction('start')
    setGripError(null)
    try {
      await teleopClient.startGripper({
        leaderChannel: cfg.leaderChannel,
        followerChannel: cfg.followerChannel,
        peer: cfg.gripperPeer,
        gripId: cfg.gripId,
        align: cfg.align,
        torqueLimitNm: cfg.torqueLimitNm,
      })
    } catch (err) {
      setGripError(errorText(err))
    } finally {
      setGripAction(null)
    }
  }, [cfg])

  const takeoverGripper = useCallback(async () => {
    setGripAction('takeover')
    setGripError(null)
    try {
      await teleopClient.takeoverGripper({
        leaderChannel: cfg.leaderChannel,
        followerChannel: cfg.followerChannel,
      })
    } catch (err) {
      setGripError(errorText(err))
    } finally {
      setGripAction(null)
    }
  }, [cfg])

  const stopGripper = useCallback(async () => {
    setGripAction('stop')
    setGripError(null)
    try {
      await teleopClient.stopGripper()
    } catch (err) {
      setGripError(errorText(err))
    } finally {
      setGripAction(null)
    }
  }, [])

  const onStartArm = useCallback(() => void startArm(), [startArm])
  const onStopArm = useCallback(() => void stopArm(), [stopArm])
  const onTakeoverArm = useCallback(() => void takeoverArm(), [takeoverArm])
  const onStartGripper = useCallback(() => void startGripper(), [startGripper])
  const onStopGripper = useCallback(() => void stopGripper(), [stopGripper])
  const onTakeoverGripper = useCallback(() => void takeoverGripper(), [takeoverGripper])

  return (
    <div style={GRID}>
      {/* 左列：状态（只读） */}
      <div style={{ ...CELL, gridColumn: '1', gridRow: '1' }}>
        <LinkCard cfg={cfg} />
        <DeviceStatusCard />
        <RecentLogsCard />
      </div>

      {/* 中列：3D 预览只此一张，占满整列 */}
      <div style={{ ...CELL, gridColumn: '2', gridRow: '1' }} aria-label={t('teleop:preview.title')}>
        <TeleopPreviewCard />
      </div>

      {/* 右列：操作 —— 急停常驻顶部，下面依次是机械臂遥操、夹爪遥操（连接参数并入卡片） */}
      <div style={{ ...CELL, gridColumn: '3', gridRow: '1' }}>
        <TeleopStopButton />
        <ArmControlCard
          cfg={cfg}
          update={update}
          options={armPortOptions}
          active={armActive}
          claimed={armClaimed}
          fake={fake}
          busy={armAction}
          error={armError}
          deviceError={status?.arm.error}
          conflict={armConflict}
          conflictText={armConflict ? conflictLabel(armConflict, t) : ''}
          refreshing={refreshing}
          onRefresh={refreshDevices}
          onStart={onStartArm}
          onStop={onStopArm}
          onTakeover={onTakeoverArm}
        />
        <GripperControlCard
          cfg={cfg}
          update={update}
          channels={channels}
          active={gripActive}
          claimed={gripClaimed}
          fake={fake}
          busy={gripAction}
          error={gripError}
          deviceError={status?.gripper.error}
          conflict={gripperConflict}
          conflictText={gripperConflict ? conflictLabel(gripperConflict, t) : ''}
          onStart={onStartGripper}
          onStop={onStopGripper}
          onTakeover={onTakeoverGripper}
        />
      </div>
    </div>
  )
}
