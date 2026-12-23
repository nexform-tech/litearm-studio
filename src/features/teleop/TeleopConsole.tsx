import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Activity, CircleDot, Grip, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { StatCard } from '@/components/StatCard'
import { useArmPorts, useGripperChannels, useOwnership } from '@/lib/arm'
import type { OwnershipDevice } from '@/lib/arm'
import { formatArmError } from '@/lib/arm'
import { ROW_OVERFLOW, SCROLL_COLUMN } from '@/lib/responsive'
import { cn } from '@/lib/utils'
import { teleopClient } from './teleopClient'
import type {
  TeleopArmPort,
  TeleopArmSnapshot,
  TeleopGripSnapshot,
  TeleopLogEntry,
} from './teleopClient'
import { loadTeleopConfig, saveTeleopConfig, type TeleopConfig } from './teleopConfig'
import { useTeleopStatus } from './useTeleop'

const GRID: CSSProperties = {
  flex: 1,
  display: 'grid',
  gridTemplateColumns: 'minmax(22rem, 1.15fr) minmax(21rem, 1fr) minmax(18rem, 0.8fr)',
  gap: '0.875rem',
  padding: '0.875rem',
  minHeight: '0rem',
  ...ROW_OVERFLOW,
}
const CELL: CSSProperties = { ...SCROLL_COLUMN, gap: '0.75rem' }
const SELECT =
  'h-8 w-full rounded-lg border border-line bg-card px-2 text-xs text-foreground outline-none disabled:opacity-50'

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
}: {
  value: string
  onChange: (v: string) => void
  options: Array<{ value: string; label: string }>
  disabled?: boolean
  testId?: string
  noneLabel: string
}) {
  const all = [...options]
  if (value && !all.some((o) => o.value === value)) all.unshift({ value, label: value })
  return (
    <select
      data-testid={testId}
      className={SELECT}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{noneLabel}</option>
      {all.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  )
}

function ChannelInput({
  value,
  onChange,
  options,
  disabled,
  testId,
}: {
  value: string
  onChange: (v: string) => void
  options: string[]
  disabled?: boolean
  testId: string
}) {
  const listId = `${testId}-options`
  return (
    <>
      <Input
        data-testid={testId}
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

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-[0.6875rem] text-muted-foreground">
      <span>{label}</span>
      {children}
    </label>
  )
}

function ConflictBanner({
  device,
  text,
  buttonLabel,
  onTakeover,
  disabled,
  testId,
}: {
  device: OwnershipDevice
  text: string
  buttonLabel: string
  onTakeover: () => void
  disabled?: boolean
  testId: string
}) {
  return (
    <div
      data-testid={testId}
      className="flex items-start gap-2 rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2"
    >
      <TriangleAlert size="0.9375rem" className="mt-[0.0625rem] flex-none text-warn" />
      <div className="min-w-0 flex-1">
        <div className="text-[0.78125rem] font-semibold text-warn">{text}</div>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={disabled}
            onClick={onTakeover}
            className="rounded-[0.4375rem]"
          >
            {buttonLabel}
          </Button>
          <span className="text-[0.6875rem] text-warn/85">
            {device.label}
          </span>
        </div>
      </div>
    </div>
  )
}

function JointTable({ snapshot }: { snapshot: TeleopArmSnapshot }) {
  const { t } = useTranslation('teleop')
  const n = snapshot.q?.length ?? 0
  return (
    <div className="overflow-hidden rounded-lg border border-line-soft">
      <table className="w-full text-[0.6875rem]">
        <thead className="bg-muted/40 text-muted-foreground">
          <tr>
            <th className="px-1.5 py-1 text-left font-medium">{t('joints.joint')}</th>
            <th className="px-1.5 py-1 text-right font-medium">q</th>
            <th className="px-1.5 py-1 text-right font-medium">dq</th>
            <th className="px-1.5 py-1 text-right font-medium">τ</th>
            <th className="px-1.5 py-1 text-right font-medium">MOS / coil</th>
            <th className="px-1.5 py-1 text-right font-medium">err</th>
          </tr>
        </thead>
        <tbody className="font-mono">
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

function ArmPanel({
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
    <Card data-testid={`teleop-arm-${role}`} className="gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.875rem] font-semibold text-foreground">
          <CircleDot size="0.875rem" />
          {title}
        </div>
        <Badge variant={connected ? 'success' : active ? 'outline' : 'outline'} className="text-[0.6875rem]">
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
    </Card>
  )
}

function LinkCard({ cfg }: { cfg: TeleopConfig }) {
  const { t } = useTranslation('teleop')
  const status = useTeleopStatus()
  const master = status?.arm.master ?? null
  const slave = status?.arm.slave ?? null
  const port = status?.ports.arm
  const active = status?.arm.active === true
  const masterHz = master?.link_hz ?? 0
  const slaveHz = slave?.link_hz ?? 0
  const age = slave?.frame_age == null ? '—' : `${(slave.frame_age * 1000).toFixed(0)}`
  return (
    <Card className="gap-2.5 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-[0.90625rem] font-semibold text-foreground">
          <Activity size="0.9375rem" /> {t('link.title')}
        </div>
        <Badge variant={active ? 'success' : 'outline'} className="text-[0.6875rem]">
          {active ? t('link.running') : t('link.stopped')}
        </Badge>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-lg border border-line-soft bg-muted/20 px-2.5 py-1.5">
          <div className="text-[0.71875rem] font-semibold text-foreground">{t('link.master')}</div>
          <div className="font-mono text-[0.6875rem] text-muted-foreground">
            {master ? `tcp/0.0.0.0:${port ?? '—'}` : '—'}
          </div>
          <div className="text-[0.65625rem] text-muted-foreground">{t('link.masterDesc')}</div>
        </div>
        <div className="rounded-lg border border-line-soft bg-muted/20 px-2.5 py-1.5">
          <div className="text-[0.71875rem] font-semibold text-foreground">{t('link.slave')}</div>
          <div className="font-mono text-[0.6875rem] text-muted-foreground">
            {slave ? `${cfg.peer}:${port ?? '—'}` : '—'}
          </div>
          <div className="text-[0.65625rem] text-muted-foreground">{t('link.slaveDesc')}</div>
        </div>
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
      <div className="font-mono text-[0.6875rem] text-muted-foreground">
        {t('link.topic', { armId: cfg.armId || 'armA' })} · {t('link.watchdog', {
          trips: (slave?.watchdog_trips ?? 0) + (master?.watchdog_trips ?? 0),
        })}
      </div>
    </Card>
  )
}

function GripperMonitorPanel() {
  const { t } = useTranslation('teleop')
  const status = useTeleopStatus()
  const sides: Array<{ role: 'master' | 'slave'; title: string; snap: TeleopGripSnapshot | null }> = [
    { role: 'master', title: t('gripper.leader'), snap: status?.gripper.master ?? null },
    { role: 'slave', title: t('gripper.follower'), snap: status?.gripper.slave ?? null },
  ]
  const active = status?.gripper.active === true
  return (
    <Card className="gap-2.5 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-[0.90625rem] font-semibold text-foreground">
          <Grip size="0.9375rem" /> {t('gripper.monitorTitle')}
        </div>
        <Badge variant={active ? 'success' : 'outline'} className="text-[0.6875rem]">
          {active ? t('gripper.running') : t('gripper.stopped')}
        </Badge>
      </div>
      {sides.map(({ role, title, snap }) => (
        <div key={role} data-testid={`teleop-grip-${role}`} className="rounded-lg border border-line-soft bg-muted/20 px-2.5 py-1.5">
          <div className="flex items-center justify-between text-[0.75rem] font-semibold text-foreground">
            <span>{title}</span>
            <span className="text-[0.65625rem] font-normal text-muted-foreground">
              {snap?.connected
                ? snap.teleop_active
                  ? t('gripper.followingState')
                  : t('gripper.connectedIdle')
                : t('gripper.disconnected')}
            </span>
          </div>
          {snap?.error ? (
            <div className="text-[0.6875rem] text-danger">{snap.error}</div>
          ) : snap?.fault ? (
            <div className="text-[0.6875rem] text-danger">{snap.fault}</div>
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
    </Card>
  )
}

function EventsPanel() {
  const { t } = useTranslation('teleop')
  const status = useTeleopStatus()
  const logs: TeleopLogEntry[] = useMemo(
    () => [...(status?.logs ?? [])].reverse(),
    [status?.logs],
  )
  return (
    <Card className="min-h-[18rem] flex-1 gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between">
        <div className="text-[0.90625rem] font-semibold text-foreground">{t('events.title')}</div>
        <span className="font-mono text-[0.65625rem] text-muted-foreground">{logs.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-line-soft bg-muted/20 p-2 font-mono text-[0.65625rem] leading-relaxed">
        {logs.length === 0 ? (
          <div className="text-muted-foreground">{t('events.empty')}</div>
        ) : (
          logs.map((entry, i) => (
            <div key={`${entry.ts}-${i}`} className="break-words">
              <span className="text-muted-foreground">
                {new Date(entry.ts * 1000).toLocaleTimeString('en-GB', { hour12: false })}
              </span>{' '}
              <span className="text-ink-soft">[{entry.worker}]</span>{' '}
              <span
                className={cn(
                  entry.level === 'ERROR'
                    ? 'text-danger'
                    : entry.level === 'WARN'
                      ? 'text-warn'
                      : 'text-foreground',
                )}
              >
                {entry.text}
              </span>
            </div>
          ))
        )}
      </div>
    </Card>
  )
}

export function TeleopConsole() {
  const { t } = useTranslation(['common', 'teleop'])
  const status = useTeleopStatus()
  const ownership = useOwnership()
  const armPorts = useArmPorts()
  const { channels } = useGripperChannels()
  const [cfg, setCfg] = useState<TeleopConfig>(() => loadTeleopConfig())
  const [confirm, setConfirm] = useState(false)
  const [armBusy, setArmBusy] = useState(false)
  const [gripBusy, setGripBusy] = useState(false)
  const [armError, setArmError] = useState<string | null>(null)
  const [gripError, setGripError] = useState<string | null>(null)
  const [armList, setArmList] = useState<TeleopArmPort[]>([])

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

  const armPortOptions = (armList.length > 0
    ? armList.map((a) => ({ value: a.device, label: a.label }))
    : armPorts.ports.map((p) => ({ value: p, label: p })))
  const armActive = status?.arm.active === true
  const gripActive = status?.gripper.active === true
  const armConflict = deviceConflict(ownership?.devices, 'arm')
  const gripperConflict = deviceConflict(ownership?.devices, 'gripper')
  const fake = status?.fake === true

  useEffect(() => {
    if (!armActive) setConfirm(false)
  }, [armActive])

  const update = <K extends keyof TeleopConfig>(key: K, value: TeleopConfig[K]) => {
    setCfg((prev) => {
      const next = { ...prev, [key]: value }
      saveTeleopConfig(next)
      return next
    })
  }

  const startArm = async (takeover = false) => {
    setArmBusy(true)
    setArmError(null)
    try {
      await teleopClient.startArm({
        leaderPort: cfg.leaderPort,
        followerPort: cfg.followerPort,
        peer: cfg.peer,
        armId: cfg.armId,
        confirm,
        ...(takeover ? { takeover: true } : {}),
      })
    } catch (err) {
      setArmError(errorText(err))
    } finally {
      setArmBusy(false)
    }
  }

  const stopArm = async () => {
    setArmBusy(true)
    setArmError(null)
    try {
      await teleopClient.stopArm()
    } catch (err) {
      setArmError(errorText(err))
    } finally {
      setArmBusy(false)
    }
  }

  const startGripper = async (takeover = false) => {
    setGripBusy(true)
    setGripError(null)
    try {
      await teleopClient.startGripper({
        leaderChannel: cfg.leaderChannel,
        followerChannel: cfg.followerChannel,
        peer: cfg.gripperPeer,
        gripId: cfg.gripId,
        align: cfg.align,
        torqueLimitNm: cfg.torqueLimitNm,
        ...(takeover ? { takeover: true } : {}),
      })
    } catch (err) {
      setGripError(errorText(err))
    } finally {
      setGripBusy(false)
    }
  }

  const stopGripper = async () => {
    setGripBusy(true)
    setGripError(null)
    try {
      await teleopClient.stopGripper()
    } catch (err) {
      setGripError(errorText(err))
    } finally {
      setGripBusy(false)
    }
  }

  return (
    <div style={GRID}>
      {/* 左列：链路与两侧机械臂 / 夹爪状态 */}
      <div style={{ ...CELL, gridColumn: '1', gridRow: '1' }}>
        <LinkCard cfg={cfg} />
        <ArmPanel
          title={t('teleop:arm.leaderTitle')}
          role="master"
          snapshot={status?.arm.master ?? null}
          active={armActive}
        />
        <ArmPanel
          title={t('teleop:arm.followerTitle')}
          role="slave"
          snapshot={status?.arm.slave ?? null}
          active={armActive}
        />
        <GripperMonitorPanel />
      </div>

      {/* 中列：机械臂与夹爪遥操配置 / 启停 */}
      <div style={{ ...CELL, gridColumn: '2', gridRow: '1' }}>
        <Card className="gap-2.5 rounded-[0.875rem] px-3.5 py-3">
          <div className="flex items-center justify-between">
            <div className="text-[0.90625rem] font-semibold text-foreground">
              {t('teleop:arm.title')}
            </div>
            <span className="font-mono text-[0.6875rem] text-muted-foreground">
              {t('teleop:arm.portLabel', { port: status?.ports.arm ?? '—' })}
            </span>
          </div>
          {armConflict ? (
            <ConflictBanner
              device={armConflict}
              text={conflictLabel(armConflict, t)}
              buttonLabel={t('teleop:arm.takeoverStart')}
              onTakeover={() => void startArm(true)}
              disabled={armBusy || !confirm}
              testId="teleop-arm-ownership"
            />
          ) : null}
          <div className="flex gap-2">
            <Field label={t('teleop:arm.leaderPort')}>
              <PortSelect
                testId="teleop-leader-port"
                value={cfg.leaderPort}
                onChange={(v) => update('leaderPort', v)}
                options={armPortOptions}
                disabled={armActive}
                noneLabel={t('teleop:arm.portNone')}
              />
            </Field>
            <Field label={t('teleop:arm.followerPort')}>
              <PortSelect
                testId="teleop-follower-port"
                value={cfg.followerPort}
                onChange={(v) => update('followerPort', v)}
                options={armPortOptions}
                disabled={armActive}
                noneLabel={t('teleop:arm.portNone')}
              />
            </Field>
          </div>
          <div className="flex gap-2">
            <Field label={t('teleop:arm.peer')}>
              <Input
                data-testid="teleop-arm-peer"
                value={cfg.peer}
                onChange={(e) => update('peer', e.target.value)}
                disabled={armActive}
                className="h-8 text-xs"
              />
            </Field>
            <Field label={t('teleop:arm.armId')}>
              <Input
                data-testid="teleop-arm-id"
                value={cfg.armId}
                onChange={(e) => update('armId', e.target.value)}
                disabled={armActive}
                className="h-8 text-xs"
              />
            </Field>
          </div>
          <div className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t('teleop:arm.hint')}
            {fake ? ` ${t('teleop:arm.fakeHint')}` : ''}
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-[0.75rem] text-foreground">
            <input
              type="checkbox"
              data-testid="teleop-confirm"
              checked={confirm}
              disabled={armActive}
              onChange={(e) => setConfirm(e.target.checked)}
            />
            {t('teleop:arm.confirm')}
          </label>
          {armError || status?.arm.error ? (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger-line bg-danger-soft px-2.5 py-2 text-[0.71875rem] text-danger">
              <TriangleAlert size="0.875rem" className="mt-[0.0625rem] flex-none" />
              <span className="break-words">{armError || status?.arm.error}</span>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            {armActive ? (
              <Button
                type="button"
                data-testid="teleop-stop-arm"
                variant="outline"
                disabled={armBusy}
                onClick={() => void stopArm()}
              >
                {t('teleop:arm.stop')}
              </Button>
            ) : (
              <Button
                type="button"
                data-testid="teleop-start-arm"
                disabled={armBusy || !confirm || armConflict !== null}
                onClick={() => void startArm()}
              >
                {armBusy ? t('teleop:arm.starting') : t('teleop:arm.start')}
              </Button>
            )}
          </div>
        </Card>

        <Card className="gap-2.5 rounded-[0.875rem] px-3.5 py-3">
          <div className="flex items-center justify-between">
            <div className="text-[0.90625rem] font-semibold text-foreground">
              {t('teleop:gripper.title')}
            </div>
            <span className="font-mono text-[0.6875rem] text-muted-foreground">
              {t('teleop:gripper.portLabel', { port: status?.ports.gripper ?? '—' })}
            </span>
          </div>
          {gripperConflict ? (
            <ConflictBanner
              device={gripperConflict}
              text={conflictLabel(gripperConflict, t)}
              buttonLabel={t('teleop:gripper.takeoverStart')}
              onTakeover={() => void startGripper(true)}
              disabled={gripBusy}
              testId="teleop-grip-ownership"
            />
          ) : null}
          <div className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t('teleop:gripper.hint')}
            {fake ? ` ${t('teleop:gripper.fakeHint')}` : ''}
          </div>
          <div className="flex gap-2">
            <Field label={t('teleop:gripper.leaderChannel')}>
              <ChannelInput
                testId="teleop-leader-channel"
                value={cfg.leaderChannel}
                onChange={(v) => update('leaderChannel', v)}
                options={channels}
                disabled={gripActive}
              />
            </Field>
            <Field label={t('teleop:gripper.followerChannel')}>
              <ChannelInput
                testId="teleop-follower-channel"
                value={cfg.followerChannel}
                onChange={(v) => update('followerChannel', v)}
                options={channels}
                disabled={gripActive}
              />
            </Field>
          </div>
          <div className="flex gap-2">
            <Field label={t('teleop:gripper.peer')}>
              <Input
                data-testid="teleop-grip-peer"
                value={cfg.gripperPeer}
                onChange={(e) => update('gripperPeer', e.target.value)}
                disabled={gripActive}
                className="h-8 text-xs"
              />
            </Field>
            <Field label={t('teleop:gripper.gripId')}>
              <Input
                data-testid="teleop-grip-id"
                value={cfg.gripId}
                onChange={(e) => update('gripId', e.target.value)}
                disabled={gripActive}
                className="h-8 text-xs"
              />
            </Field>
          </div>
          <div className="flex items-end gap-3">
            <Field label={t('teleop:gripper.torqueLimit')}>
              <Input
                type="number"
                min={0}
                step={0.1}
                data-testid="teleop-toggle-torque"
                value={cfg.torqueLimitNm}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  update('torqueLimitNm', Number.isFinite(v) && v >= 0 ? v : 0)
                }}
                disabled={gripActive}
                className="h-8 w-24 text-xs"
              />
            </Field>
            <label className="flex cursor-pointer items-center gap-2 pb-1.5 text-[0.75rem] text-foreground">
              <input
                type="checkbox"
                data-testid="teleop-align"
                checked={cfg.align}
                disabled={gripActive}
                onChange={(e) => update('align', e.target.checked)}
              />
              {t('teleop:gripper.align')}
            </label>
          </div>
          <div className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t('teleop:gripper.torqueHint')}
          </div>
          {gripError || status?.gripper.error ? (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger-line bg-danger-soft px-2.5 py-2 text-[0.71875rem] text-danger">
              <TriangleAlert size="0.875rem" className="mt-[0.0625rem] flex-none" />
              <span className="break-words">{gripError || status?.gripper.error}</span>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            {gripActive ? (
              <Button
                type="button"
                data-testid="teleop-stop-grip"
                variant="outline"
                disabled={gripBusy}
                onClick={() => void stopGripper()}
              >
                {t('teleop:gripper.stop')}
              </Button>
            ) : (
              <Button
                type="button"
                data-testid="teleop-start-grip"
                disabled={gripBusy || gripperConflict !== null}
                onClick={() => void startGripper()}
              >
                {gripBusy ? t('teleop:gripper.starting') : t('teleop:gripper.start')}
              </Button>
            )}
          </div>
        </Card>
      </div>

      {/* 右列：节点事件 */}
      <div style={{ ...CELL, gridColumn: '3', gridRow: '1' }}>
        <EventsPanel />
      </div>
    </div>
  )
}
