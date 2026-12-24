import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { OwnershipDevice } from '@/lib/arm'

/**
 * 上位机链路的**只读**连接信息：状态徽标 + 所有权徽标 + 端口 · 固件。
 *
 * 控制页和 VR 页共用这一份。控制页在它旁边还放串口选择与连接/断开按钮；VR 页只用
 * 这份只读信息 —— VR 遥操时串口归跟随服务，上位机再去连会冲突。
 */
export function ArmConnectionStatus({
  status,
  conn,
  lastError,
  armConflict,
}: {
  status: string
  conn: { port?: string | null; firmware?: string | null } | null
  lastError: string | null
  armConflict: OwnershipDevice | null
}) {
  const { t } = useTranslation('common')
  const connected = status === 'connected'
  const ownerLabel = armConflict
    ? armConflict.abnormal
      ? t('ownership.abnormalTitle')
      : t('ownership.heldBy', {
          holder: t(`ownership.holders.${armConflict.owner ?? ''}`, {
            defaultValue: armConflict.ownerLabel || armConflict.owner || '',
          }),
        })
    : ''
  const port = conn?.port || '—'
  const firmware = conn?.firmware || '—'

  const badgeVariant = connected ? 'success' : status === 'error' ? 'destructive' : 'outline'
  const dotClass = connected ? 'bg-success' : status === 'error' ? 'bg-destructive' : 'bg-muted-foreground'

  const statusLabel =
    status === 'connected'
      ? t('connected')
      : status === 'connecting'
        ? t('connecting')
        : status === 'reconnecting'
          ? t('reconnecting')
          : status === 'upgrading'
            ? // 升级期间设备在 ROM bootloader 里 —— 那不是"掉线", 是我们自己交出去的。
              t('upgrading')
            : status === 'error'
              ? t('connectFailed')
              : t('disconnected')

  return (
    <>
      {/* 连接状态徽标（只读，不可点击） */}
      <Badge
        id="topbar-connection-status"
        variant={badgeVariant}
        className="h-auto flex-none gap-[0.4375rem] rounded-full px-[0.6875rem] py-1 whitespace-nowrap"
      >
        <div className={cn('size-[0.4375rem] rounded-full', dotClass)} />
        <span className="text-[0.84375rem] font-semibold">{statusLabel}</span>
      </Badge>

      {/* 设备所有权 (issue #334): 机械臂被其它持有者占用 / 异常释放时明确显示出来,
          只有操作员显式点「接管」才交棒（接管按钮在控制页）。 */}
      {armConflict ? (
        <Badge
          id="topbar-arm-owner"
          data-testid="topbar-arm-owner"
          variant="outline"
          className="h-auto flex-none gap-[0.4375rem] rounded-full px-[0.6875rem] py-1 text-xs font-semibold whitespace-nowrap"
        >
          {ownerLabel}
        </Badge>
      ) : null}

      {/* 只读显示「端口名 · 固件版本」 */}
      <div
        id="topbar-port-firmware"
        className="flex-none font-mono text-xs text-muted-foreground"
        title={lastError || undefined}
      >
        {port} · {firmware}
      </div>
    </>
  )
}
