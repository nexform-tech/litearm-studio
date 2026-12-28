import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Glasses, Info } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { VrLinkView } from './useVrLink'
import { VrEventsPanel } from './VrEventsPanel'
import { VrArmRows, VrLinkAlerts, VrLinkPanel } from './VrLinkPanel'

/**
 * 主页面上的链路概要：只留五跳通断与真正要立刻看见的告警。
 *
 * 完整诊断（指标格、进程列表、事件）收进「链路详情」弹窗 —— 与控制页把链路配置收进
 * 弹窗是同一个取舍：操作台留给遥操时要一直盯着的东西，排障细节点开再看。
 */
export function VrLinkSummary({ vm }: { vm: VrLinkView }) {
  const { t } = useTranslation('vr')
  const [open, setOpen] = useState(false)

  const items = [
    {
      key: 'headset',
      name: t('link.headsetName'),
      ok: vm.headsetOnline,
      detail: vm.headsetOnline ? `${vm.fps.toFixed(0)} Hz` : t('link.diagOff'),
    },
    {
      key: 'bridge',
      name: t('link.bridgeName'),
      ok: vm.bridgeOnline,
      detail: vm.bridgeOnline ? `${vm.forwardCostMs.toFixed(2)} ms` : t('link.diagOff'),
    },
    {
      key: 'relay',
      name: t('link.relayName'),
      ok: vm.teleopConnected,
      detail: vm.teleopConnected ? t('link.diagOn') : t('link.diagOff'),
    },
    {
      key: 'follow',
      name: t('link.followName'),
      ok: vm.armConnected,
      detail: vm.armConnected ? (vm.armState ?? t('link.diagOn')) : t('link.diagOff'),
    },
    {
      key: 'arm',
      name: t('link.armName'),
      ok: vm.bridgeOnline && vm.armSource === 'real' && vm.following,
      detail: !vm.bridgeOnline
        ? t('link.diagOff')
        : vm.armSource === 'real'
          ? t('link.armSubReal')
          : vm.armSource === 'sim'
            ? t('link.armSubSim')
            : t('link.armSubUnknown'),
    },
  ]

  return (
    <Card className="flex-none gap-3 rounded-[0.875rem] px-3.5 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <Glasses size="1rem" /> {t('link.title')}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="vr-link-detail-open"
          className="h-8 flex-none rounded-[0.5rem] px-2.5 text-[0.75rem]"
          onClick={() => setOpen(true)}
        >
          <Info className="size-4" /> {t('link.detailOpen')}
        </Button>
      </div>

      <div className="flex flex-col">
        {items.map((item) => (
          <div
            key={item.key}
            data-testid="link-hop"
            className="flex items-center justify-between gap-2 border-t border-dashed border-line-soft py-1.5 first:border-t-0 first:pt-0.5 last:pb-0.5"
          >
            <div className="flex min-w-0 items-center gap-2">
              <div
                className="size-[0.4375rem] flex-none rounded-full"
                style={{ background: item.ok ? '#137a44' : '#9aa6b6' }}
              />
              <span className="truncate text-[0.8125rem] font-medium text-foreground">
                {item.name}
              </span>
            </div>
            <span
              className="flex-none font-mono text-[0.75rem]"
              style={{ color: item.ok ? 'var(--ok)' : 'var(--ink-subtle)' }}
            >
              {item.detail}
            </span>
          </div>
        ))}
      </div>

      {vm.arms.length > 1 ? <VrArmRows arms={vm.arms} /> : null}

      <VrLinkAlerts vm={vm} />

      <Dialog open={open} onOpenChange={setOpen}>
        {open ? (
          <DialogContent
            data-testid="vr-link-detail"
            className="flex max-h-[85vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[46rem]"
          >
            <DialogHeader className="flex-none px-4 pt-4 pb-2">
              <DialogTitle>{t('link.detailTitle')}</DialogTitle>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-3 px-4 pb-4">
              <VrLinkPanel vm={vm} />
              <VrEventsPanel events={vm.events} />
            </DialogBody>
          </DialogContent>
        ) : null}
      </Dialog>
    </Card>
  )
}
