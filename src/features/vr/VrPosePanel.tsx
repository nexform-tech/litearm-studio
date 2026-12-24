import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Gauge } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { vrLink, type VrArmView } from './vrLink'

/** 姿态读数刷新节奏：跟着 16ms 姿态流走，但只按 10Hz 重渲染这一小块 */
const REFRESH_MS = 100
const RAD_TO_DEG = 180 / Math.PI

/** 订阅一条臂的关节角（rad）；没收到过姿态时为 null。 */
function useArmPose(arm: string): number[] | null {
  const [q, setQ] = useState<number[] | null>(() => vrLink.poseFor(arm))
  useEffect(() => {
    setQ(vrLink.poseFor(arm))
    let pending: number[] | null = null
    const off = vrLink.subscribePose(arm, (next) => {
      pending = next
    })
    const id = window.setInterval(() => {
      if (!pending) return
      setQ(pending)
      pending = null
    }, REFRESH_MS)
    return () => {
      window.clearInterval(id)
      off()
    }
  }, [arm])
  return q
}

function ArmPoseRow({ arm }: { arm: VrArmView }) {
  const { t } = useTranslation('vr')
  const q = useArmPose(arm.arm)
  const sideLabel =
    arm.side === 'left'
      ? t('manifest.side.left')
      : arm.side === 'right'
        ? t('manifest.side.right')
        : arm.arm

  return (
    <div
      data-testid="pose-arm"
      className="flex flex-col gap-1 border-t border-dashed border-line-soft pt-1.5 first:border-t-0 first:pt-0"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="size-1.5 flex-none rounded-full"
            style={{ background: q ? 'var(--ok)' : 'var(--ink-faint)' }}
          />
          <span className="flex-none text-[0.75rem] font-semibold text-foreground">{sideLabel}</span>
          <span className="flex-none font-mono text-[0.65625rem] text-ink-muted">{arm.arm}</span>
          {arm.device ? (
            <span className="truncate font-mono text-[0.625rem] text-ink-muted">· {arm.device}</span>
          ) : null}
        </div>
        {q ? null : (
          <span className="flex-none text-[0.65625rem] text-muted-foreground">
            {t('pose.noPose')}
          </span>
        )}
      </div>

      <div className="grid grid-cols-7 gap-x-1">
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className="flex flex-col items-start leading-tight">
            <span className="font-mono text-[0.59375rem] text-muted-foreground">J{i + 1}</span>
            <span className="font-mono text-[0.71875rem] font-semibold text-foreground tabular-nums">
              {q && typeof q[i] === 'number' ? `${(q[i] * RAD_TO_DEG).toFixed(1)}°` : '—'}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * 关节角读数：把 3D 里看到的姿态落成数字（每条臂 J1–J7，度）。
 *
 * 与控制页左列的状态卡同一取舍：紧凑的数值行（不铺大格子、不抢 3D 的高度），
 * 调试 / 对拍时扫一眼就能读出角度；数据与 3D 同源（`vrLink` 的逐臂姿态流）。
 */
export function VrPosePanel({ arms }: { arms: VrArmView[] }) {
  const { t } = useTranslation('vr')
  return (
    <Card className="flex-none gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.875rem] font-semibold text-foreground">
          <Gauge className="size-4 text-primary" />
          {t('pose.title')}
        </div>
        <div className="text-[0.6875rem] text-muted-foreground">{t('pose.unit')}</div>
      </div>
      {arms.length === 0 ? (
        <div className="text-[0.75rem] text-muted-foreground">{t('pose.empty')}</div>
      ) : (
        arms.map((arm) => <ArmPoseRow key={arm.arm} arm={arm} />)
      )}
    </Card>
  )
}
