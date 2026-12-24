import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { useOwnership } from '@/lib/arm'
import { teleopClient } from '@/features/teleop/teleopClient'
import { TopBarClock } from './TopBarClock'

const STATE_IDLE = '#9aa6b6'
const STATE_WARN = '#b0740f'
const STATE_OK = '#137a44'

const STYLE_DISCONNECTED = {
  dot: STATE_IDLE,
  bg: 'var(--line-soft)',
  bd: 'var(--line)',
  fg: 'var(--ink-subtle)',
}
const STYLE_IDLE = {
  dot: STATE_WARN,
  bg: 'var(--warn-soft)',
  bd: 'var(--warn-line)',
  fg: 'var(--warn)',
}
const STYLE_ACTIVE = {
  dot: STATE_OK,
  bg: 'var(--ok-soft)',
  bd: 'var(--ok-line)',
  fg: 'var(--ok)',
}

type TeleopStatusKey = 'none' | 'idle' | 'arm' | 'grip' | 'both'

function readStatusKey(): TeleopStatusKey {
  const status = teleopClient.status
  if (!status) return 'none'
  const armActive = status.arm.active === true
  const gripActive = status.gripper.active === true
  if (armActive && gripActive) return 'both'
  if (armActive) return 'arm'
  if (gripActive) return 'grip'
  return 'idle'
}

function statusView(key: TeleopStatusKey, t: (key: string) => string) {
  if (key === 'none') {
    return { label: t('teleop:status.disconnected'), ...STYLE_DISCONNECTED }
  }
  if (key === 'both') {
    return { label: t('teleop:status.bothActive'), ...STYLE_ACTIVE }
  }
  if (key === 'arm') return { label: t('teleop:status.armActive'), ...STYLE_ACTIVE }
  if (key === 'grip') return { label: t('teleop:status.gripActive'), ...STYLE_ACTIVE }
  return { label: t('teleop:status.idle'), ...STYLE_IDLE }
}

/** 同构遥操页顶栏：标题、整页遥操状态、当前控制方与时钟（急停在右列顶部）。 */
export function TeleopTopBar() {
  const { t } = useTranslation(['common', 'nav', 'teleop'])
  const key = useSyncExternalStore(teleopClient.subscribe, readStatusKey, () => 'none' as const)
  const ownership = useOwnership()
  const view = statusView(key, t)
  const active = key === 'arm' || key === 'grip' || key === 'both'
  const foreignOwner =
    ownership?.devices.find((device) => device.owner !== null && device.owner !== 'teleop') ?? null
  const teleopOwns = ownership?.devices.some((device) => device.owner === 'teleop') ?? false
  const owner = foreignOwner
    ? {
        label: t(`common:ownership.holders.${foreignOwner.owner ?? ''}`, {
          defaultValue: foreignOwner.ownerLabel || foreignOwner.owner || '',
        }),
        color: 'var(--warn)',
      }
    : active || teleopOwns
      ? { label: t('teleop:owner.teleop'), color: 'var(--ok)' }
      : { label: t('teleop:owner.idle'), color: 'var(--ink-subtle)' }

  return (
    <div className="flex h-14 flex-none basis-14 items-center justify-between border-b bg-card px-[1.125rem]">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <div className="flex-none text-base font-bold text-foreground">{t('nav:teleopTitle')}</div>

        <Badge
          data-testid="teleop-topbar-status"
          variant="outline"
          className="h-auto flex-none gap-[0.4375rem] rounded-full px-[0.6875rem] py-1 whitespace-nowrap"
          style={{ background: view.bg, borderColor: view.bd }}
        >
          <span className="size-[0.4375rem] flex-none rounded-full" style={{ background: view.dot }} />
          <span className="text-[0.84375rem] font-semibold" style={{ color: view.fg }}>
            {view.label}
          </span>
        </Badge>

        <div
          data-testid="teleop-topbar-owner"
          className="flex flex-none items-center gap-1.5 whitespace-nowrap text-[0.75rem] text-muted-foreground"
        >
          {t('teleop:owner.label')}
          <span className="font-semibold" style={{ color: owner.color }}>
            {owner.label}
          </span>
        </div>
      </div>

      <div className="flex flex-none items-center gap-[0.875rem]">
        <span aria-hidden="true" className="h-[1.375rem] w-px flex-none bg-line" />
        <TopBarClock />
      </div>
    </div>
  )
}
