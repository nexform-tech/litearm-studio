import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { HoldStepper } from '@/components/HoldStepper'

/** 表格 R-MP-02 的额定关节速度；J1–J4 与 J5–J7 分两档。 */
const RATED_J1_J4_DEG_S = 180
const RATED_J5_J7_DEG_S = 225

const formatDeg = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1))

/**
 * 速度卡片 —— 与关节 / 笛卡尔模式切换并排的独立卡片：滑条 + 步进器，以及按
 * J1–J4 / J5–J7 额定值换算的角速度与 °/s 反填（issue #272）。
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

  // 百分比是单条运动的倍率；这里把它换算成 J1–J4 / J5–J7 的额定角速度。
  // 输入框以 J1–J4 的 180°/s 为基准（最保守的一档），失焦/回车才提交，避免输入
  // “180” 的过程中每敲一个数字就下发一次速度。
  const j14 = (speed / 100) * RATED_J1_J4_DEG_S
  const j57 = (speed / 100) * RATED_J5_J7_DEG_S
  const [degDraft, setDegDraft] = useState<string | null>(null)
  const shownDeg = degDraft ?? formatDeg(j14)

  const commitDeg = () => {
    if (degDraft == null) return
    const draft = degDraft.trim()
    setDegDraft(null)
    // 空串/纯空白视为取消，恢复当前速度的换算值；`Number('') === 0` 会把
    // 清空输入框后失焦误当成输入 0，把速度钳到 1%（PR #279 review）。
    if (draft === '') return
    const raw = Number(draft)
    if (!Number.isFinite(raw)) return
    const pct = Math.min(100, Math.max(1, Math.round((raw / RATED_J1_J4_DEG_S) * 100)))
    setSpeed(pct)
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

      {/* 把倍率换算成具体角速度，并允许按 J1–J4 的 °/s 反填。 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="text-[0.6875rem] leading-tight text-muted-foreground"
          title={t('controlBar.speedHint')}
        >
          {t('controlBar.speedRated', { j14: formatDeg(j14), j57: formatDeg(j57) })}
        </span>
        <div className="ml-auto flex flex-none items-center gap-1">
          <Input
            type="number"
            inputMode="decimal"
            min={1.8}
            max={180}
            step={1.8}
            value={shownDeg}
            aria-label={t('controlBar.speedUnit')}
            title={t('controlBar.speedUnitTitle')}
            onChange={(e) => setDegDraft(e.target.value)}
            onBlur={commitDeg}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                setDegDraft(null)
              }
            }}
            className="h-7 w-[4.5rem] font-mono text-[0.75rem]"
          />
          <span className="text-[0.6875rem] text-muted-foreground">°/s</span>
        </div>
      </div>
    </div>
  )
}
