import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Slider } from '@/components/ui/slider'
import { HoldStepper } from '@/components/HoldStepper'

/**
 * 速度卡片 —— 与关节 / 笛卡尔模式切换并排的独立卡片：滑条 + 步进器。
 */
export function SpeedCard({ speed, setSpeed }: { speed: number; setSpeed: (v: number) => void }) {
  const { t } = useTranslation('solo')

  // 速度滑条只接受 (0,1]：0% 会被服务端拒绝，所以步进器把下限钳在 1。
  // 用 ref 记住最新速度：连续步进的多次 setSpeed 在同一轮渲染前也不会读到旧值。
  const speedRef = useRef(speed)
  speedRef.current = speed
  const nudge = (delta: number): boolean => {
    const current = speedRef.current
    const next = Math.min(100, Math.max(1, current + delta))
    if (next === current) return false
    speedRef.current = next
    setSpeed(next)
    return true
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 rounded-[0.875rem] border border-line bg-card px-3 py-2">
      <div className="flex items-center gap-[0.5rem]">
        <div
          className="flex-none text-[0.8125rem] font-semibold text-ink-strong"
          title={t('controlBar.speedHint')}
        >
          {t('controlBar.speed')}
        </div>
        <Slider
          value={[speed]}
          min={1}
          max={100}
          onValueChange={([v]) => setSpeed(v)}
          className="min-w-0 flex-1"
        />
        <HoldStepper
          value={`${speed}%`}
          minusLabel={t('controlBar.speedDown')}
          plusLabel={t('controlBar.speedUp')}
          minusTitle={t('controlBar.speedDown')}
          plusTitle={t('controlBar.speedUp')}
          onStep={(sign) => nudge(sign)}
          holdDelayMs={350}
          repeatIntervalMs={70}
        />
      </div>
    </div>
  )
}
