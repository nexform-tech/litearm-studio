import { useLocation } from 'react-router-dom'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useArmConflict, useArmConnection, useArmPorts, useArmState } from '@/lib/arm'
import { TopBarClock } from './TopBarClock'
import { TopBarStatus } from './TopBarStatus'

/**
 * 「自动发现」这一项的值。
 *
 * ⚠ 不能用空串: Radix 的 `SelectItem` 拒绝 `value=""`（那是它的"没有值"哨兵）。
 * 也刻意不是任何真实设备名 —— 下拉里的值会**原样**当串口路径发给 daemon。
 */
const AUTO_PORT = '__auto__'

export function TopBar() {
  const { pathname } = useLocation()
  const { t } = useTranslation(['common', 'nav'])

  const titleMap: Record<string, string> = {
    '/control': t('nav:controlTitle'),
    '/log': t('nav:logTitle'),
    '/settings': t('nav:settingsTitle'),
  }
  const title = titleMap[pathname] ?? t('nav:controlTitle')

  const { status, conn, motionBusy, lastError, connectError, connectConflict, clearConnectError, connect, disconnect } =
    useArmConnection()
  const armState = useArmState()
  const armConflict = useArmConflict()
  const ports = useArmPorts()
  const [selected, setSelected] = useState<string>(AUTO_PORT)

  const connected = status === 'connected'
  const connecting = status === 'connecting'
  const connectSelected = (takeover = false) =>
    takeover
      ? connect(selected === AUTO_PORT ? undefined : selected, { takeover: true })
      : connect(selected === AUTO_PORT ? undefined : selected)
  const ownerLabel = armConflict
    ? armConflict.abnormal
      ? t('common:ownership.abnormalTitle')
      : t('common:ownership.heldBy', {
          holder: t(`common:ownership.holders.${armConflict.owner ?? ''}`, {
            defaultValue: armConflict.ownerLabel || armConflict.owner || '',
          }),
        })
    : ''
  const port = conn?.port || '—'
  const firmware = conn?.firmware || '—'

  // 下拉里的候选 + 操作员选过的那个。后者必须留着自己那一项: 它可能已经不在枚举结果
  // 里 (设备拔了), 而 Radix 在值不在列表里时会退回占位符 —— 那看着像"什么都没选",
  // 于是"再点一次连接"就变成了一件说不清会发生什么的事。
  const portOptions = Array.from(
    new Set(
      [...ports.ports, selected === AUTO_PORT ? null : selected].filter(
        (p): p is string => !!p,
      ),
    ),
  ).sort()

  const badgeVariant = connected ? 'success' : status === 'error' ? 'destructive' : 'outline'
  const dotClass = connected ? 'bg-success' : status === 'error' ? 'bg-destructive' : 'bg-muted-foreground'

  const statusLabel =
    status === 'connected'
      ? t('common:connected')
      : status === 'connecting'
        ? t('common:connecting')
        : status === 'reconnecting'
          ? t('common:reconnecting')
          : status === 'upgrading'
            // 升级期间设备在 ROM bootloader 里 —— 那不是"掉线", 是我们自己交出去的。
            // 并进 `disconnected` 会让操作员去点「连接」, 而那正是最不该做的事。
            ? t('common:upgrading')
            : status === 'error'
              ? t('common:connectFailed')
            : t('common:disconnected')

  return (
    <div className="flex h-14 flex-none basis-14 items-center justify-between border-b bg-card px-[1.125rem]">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <div className="flex-none text-base font-bold text-foreground">{title}</div>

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
            并拦住会抢串口的动作 —— 只有操作员显式点「接管」才交棒。 */}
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

        {/* 选「这次连哪台」，旁边只读显示「现在连着哪台 · 固件」——两者不是一回事:
            自动发现连上的时候下拉仍停在「自动发现」。
            ⚠ 连着的时候锁住下拉: 换口要先断开, daemon 也会拒绝在途改口。 */}
        <Select
          value={selected}
          onValueChange={setSelected}
          disabled={connected || connecting}
          onOpenChange={(open) => {
            // 打开下拉的那一刻重新枚举 —— 插拔设备之后不必刷新整页。
            if (open) ports.reload()
          }}
        >
          <SelectTrigger
            id="topbar-port"
            data-testid="topbar-port"
            aria-label={t('common:serialPort')}
            title={ports.error ?? t('common:portPickerHint')}
            className="h-7 w-[12.5rem] flex-none text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_PORT} data-testid="topbar-port-auto">
              {t('common:portAuto')}
            </SelectItem>
            {portOptions.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* 只读显示「端口名 · 固件版本」 */}
        <div
          id="topbar-port-firmware"
          className="flex-none font-mono text-xs text-muted-foreground"
          title={lastError || undefined}
        >
          {port} · {firmware}
        </div>

        <div className="flex flex-none items-center gap-1.5">
          <Button
            id="topbar-connect-btn"
            size="sm"
            // ⚠ 不能写成 `onClick={connect}`: React 会把点击事件当第一个参数传进去, 而
            //   `connect(port?)` 会拿事件对象去 `trim()`。
            onClick={() => connectSelected()}
            disabled={connected || connecting || armConflict !== null}
          >
            {t('nav:connect')}
          </Button>
          {armConflict ? (
            <Button
              id="topbar-takeover-btn"
              variant="outline"
              size="sm"
              onClick={() => connectSelected(true)}
              disabled={connected || connecting}
            >
              {t('common:ownership.takeover')}
            </Button>
          ) : null}
          <Button
            id="topbar-disconnect-btn"
            variant="outline"
            size="sm"
            onClick={disconnect}
            disabled={status === 'disconnected'}
          >
            {t('common:disconnect')}
          </Button>
        </div>

        {/* 右侧：状态 chip（合并使能/运行状态）+ 统一报警 chip（点开是覆盖层详情）+ 时钟。
            报警常驻但不占文档流；固件状态来自广播帧，无一处是写死的常数。 */}
        <div className="ml-auto flex flex-none items-center gap-3">
          <TopBarStatus
            status={status}
            armState={armState}
            motionBusy={motionBusy}
            lastError={lastError}
            connectError={connectError}
            connectConflict={connectConflict}
            onReconnect={() => connectSelected()}
            onDisconnect={disconnect}
            onDismissConnectError={clearConnectError}
            onTakeover={() => connectSelected(true)}
          />

          {/* 当前时刻（按「设置 → 显示」的时区与 12/24 小时制）—— 常驻在顶栏右侧，
              控制页上也能和日志 / 导出里的时间对上基准。 */}
          <div className="flex flex-none items-center gap-[0.875rem]">
            <span aria-hidden="true" className="h-[1.375rem] w-px flex-none bg-line" />
            <TopBarClock />
          </div>
        </div>
      </div>
    </div>
  )
}
