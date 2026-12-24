import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { armClient, useArmConnection } from '@/lib/arm'
import { VrConfigButton } from '@/features/vr/VrConfigDialog'
import { linkStateLabelKey, linkStateStyle, vrLink } from '@/features/vr/vrLink'
import type { VrLinkSnapshot } from '@/features/vr/vrTypes'
import { consoleActivityLabel, synthesizeOwnership } from '@/features/vr/vrOwnership'
import { TopBarClock } from './TopBarClock'

/**
 * VR 页的顶栏 —— 只放整页层面的状态，不重复下面卡片逐项说的东西：
 *
 *   * **VR 链路总体状态**（桥未连接 / 头显未连接 / 待机 / 跟随中 / 持位 / 兜底持位）：
 *     这是操作员在任何页面位置都要一眼看见的主状态；逐跳细节在左列「VR 链路」卡里。
 *   * **当前控制方**：机械臂是在 VR 头显手里还是被上位机占用（互斥判定的结果），
 *     沿用控制卡原来那句口径，但搬到页面级；冲突时标红。
 *   * **链路配置**（右上角那颗按钮，见 `VrConfigDialog`）与**时钟**（与控制页同一份）。
 *
 * ⚠ 这里**不显示**上位机串口链路的"已连接 / 未连接"与端口 · 固件：VR 遥操时串口归桥的
 *   跟随服务，那条链路的连接状态不是这一页的控制路径；把它摆在顶栏只会让人以为 VR
 *   没连上（同一个"已连接"还会和下面的链路状态打两遍）。
 */
function statusView(snapshot: VrLinkSnapshot, t: (key: string) => string) {
  if (snapshot.bridgeOnline && snapshot.linkState === 'fallback') {
    return { label: t('vr:link.stateFallback'), ...linkStateStyle('fallback', true) }
  }
  if (!snapshot.bridgeOnline) {
    return {
      label: t('vr:topbar.bridgeOffline'),
      dot: '#9aa6b6',
      bg: 'var(--line-soft)',
      bd: 'var(--line)',
      fg: 'var(--ink-subtle)',
    }
  }
  if (!snapshot.headsetOnline) {
    return {
      label: t('vr:topbar.headsetOffline'),
      dot: '#b0740f',
      bg: 'var(--warn-soft)',
      bd: 'var(--warn-line)',
      fg: 'var(--warn)',
    }
  }
  const key = linkStateLabelKey(snapshot)
  return { label: key ? t(key) : '', ...linkStateStyle(snapshot.linkState, true) }
}

export function VrTopBar() {
  const { t } = useTranslation(['common', 'nav', 'vr'])
  const snapshot = useSyncExternalStore(vrLink.subscribe, () => vrLink.snapshot)
  const { status, conn, motionBusy } = useArmConnection()
  const robotState = useSyncExternalStore(
    armClient.subscribeState,
    () => armClient.state?.state ?? null,
  )

  // 与控制页同口径的归属合成：桥（VR 侧）+ 上位机自己的观测。
  const ownership = synthesizeOwnership({
    bridgeOwner: snapshot.owner,
    bridgeFollowing: snapshot.following,
    bridgeArmState: snapshot.armState,
    console: {
      connected: status === 'connected',
      endpoint: conn?.port ?? '',
      motionBusy,
      robotState,
    },
  })
  const ownerLabel = t(`vr:control.owner_${ownership.owner}`)
  const ownerColor =
    ownership.owner === 'vr'
      ? 'var(--ok)'
      : ownership.owner === 'console'
        ? 'var(--warn)'
        : ownership.owner === 'conflict'
          ? 'var(--danger)'
          : 'var(--ink-subtle)'
  const state = statusView(snapshot, t)

  return (
    <div className="flex h-14 flex-none basis-14 items-center justify-between border-b bg-card px-[1.125rem]">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <div className="flex-none text-base font-bold text-foreground">{t('nav:vrTitle')}</div>

        <Badge
          data-testid="vr-topbar-status"
          variant="outline"
          className="h-auto flex-none gap-[0.4375rem] rounded-full px-[0.6875rem] py-1 whitespace-nowrap"
          style={{ background: state.bg, borderColor: state.bd }}
        >
          <span className="size-[0.4375rem] flex-none rounded-full" style={{ background: state.dot }} />
          <span className="text-[0.84375rem] font-semibold" style={{ color: state.fg }}>
            {state.label}
          </span>
        </Badge>

        <div
          data-testid="vr-topbar-owner"
          title={
            ownership.console.activity
              ? consoleActivityLabel(t, ownership.console.activity)
              : undefined
          }
          className="flex flex-none items-center gap-1.5 whitespace-nowrap text-[0.75rem] text-muted-foreground"
        >
          {t('vr:control.ownerLabel')}
          <span className="font-semibold" style={{ color: ownerColor }}>
            {ownerLabel}
          </span>
        </div>
      </div>

      <div className="flex flex-none items-center gap-[0.875rem]">
        <VrConfigButton />
        <span aria-hidden="true" className="h-[1.375rem] w-px flex-none bg-line" />
        <TopBarClock />
      </div>
    </div>
  )
}
