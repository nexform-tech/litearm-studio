import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Glasses, Info } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Pill } from '@/components/Pill'
import type { VrLinkView } from './useVrLink'
import { VrEventsPanel } from './VrEventsPanel'
import { VrLinkAlerts, VrLinkPanel } from './VrLinkPanel'
import { linkStateLabelKey, linkStateStyle } from './vrLink'

/**
 * 主页面上的链路概要：只留五跳通断与真正要立刻看见的告警。
 *
 * 完整诊断（指标格、进程列表、事件）收进「链路详情」弹窗 —— 与控制页把链路配置收进
 * 弹窗是同一个取舍：操作台留给遥操时要一直盯着的东西，排障细节点开再看。
 */
export function VrLinkSummary({ vm }: { vm: VrLinkView }) {
  const { t } = useTranslation('vr')
  const [open, setOpen] = useState(false)
  const style = linkStateStyle(vm.linkState, vm.headsetOnline)
  const stateKey = linkStateLabelKey(vm)
  const stateLabel = stateKey ? t(stateKey) : null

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
    <Card className="flex-none gap-2.5 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.875rem] font-semibold text-foreground">
          <Glasses size="0.875rem" /> {t('link.title')}
        </div>
        <div className="flex items-center gap-2">
          {stateLabel ? (
            <Pill dot={style.dot} bg={style.bg} bd={style.bd} fg={style.fg} padding="0.125rem 0.5rem" fontSize={11}>
              {stateLabel}
            </Pill>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="vr-link-detail-open"
            className="h-7 flex-none rounded-[0.5rem] px-2 text-[0.6875rem]"
            onClick={() => setOpen(true)}
          >
            <Info className="size-3.5" /> {t('link.detailOpen')}
          </Button>
        </div>
      </div>

      <div className="flex items-stretch gap-1">
        {items.map((item, i) => (
          <Fragment key={item.key}>
            {i > 0 ? (
              <div className="flex flex-none items-center text-ink-faint">
                <ChevronRight size="0.7rem" />
              </div>
            ) : null}
            <div
              data-testid="link-hop"
              className="flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-[0.4375rem] border border-line-soft bg-muted/40 px-1 py-1"
            >
              <div className="flex min-w-0 max-w-full items-center gap-1">
                <div
                  className="size-[0.375rem] flex-none rounded-full"
                  style={{ background: item.ok ? '#137a44' : '#9aa6b6' }}
                />
                <div className="truncate text-[0.625rem] font-semibold text-foreground">
                  {item.name}
                </div>
              </div>
              <div
                className="w-full truncate text-center font-mono text-[0.59375rem]"
                style={{ color: item.ok ? 'var(--ok)' : 'var(--ink-subtle)' }}
              >
                {item.detail}
              </div>
            </div>
          </Fragment>
        ))}
      </div>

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
