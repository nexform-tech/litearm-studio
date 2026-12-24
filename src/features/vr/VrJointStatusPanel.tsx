import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Activity } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { DEFAULT_JOINT_COUNT, jointIndexes } from '@/lib/arm'
import { vrLink } from './vrLink'
import type { ArmLoadView, LoadRow } from './useArmLoads'

/** 姿态读数刷新节奏：跟着 16ms 姿态流走，但只按 10Hz 重渲染这一小块 */
const REFRESH_MS = 100
const RAD_TO_DEG = 180 / Math.PI

/** 槽位段头文案写成字面量，静态扫键器才认得（见 i18n 守卫用例）。 */
const SIDE_LABEL = { left: 'load.side.left', right: 'load.side.right' } as const

/** 订阅一条臂的关节角（rad）；没收到过姿态或无臂身份时为 null。 */
function useArmPose(arm: string): number[] | null {
  const [q, setQ] = useState<number[] | null>(() => (arm ? vrLink.poseFor(arm) : null))
  useEffect(() => {
    if (!arm) {
      setQ(null)
      return
    }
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

/**
 * 关节状态：把关节角与电机负载合成一张紧凑小表 —— 两个槽固定摆着（左臂在上、右臂在下），
 * 每轴一行：电机 / 关节角 / 当前力矩 / 本次峰值，末尾一行是夹爪。
 *
 * 角度来自真机姿态流（`vr_arm` 的 `q`，经 `vrLink` 的逐臂姿态通道）；力矩来自 `vr_arm` /
 * `vr_grip` 的 `joints.tau` 与夹爪 `tau`（见 `useArmLoads`）。额定力矩 `tau_max` 是设备
 * 静态参数，用来算当前百分比；读不到就不编百分比。没读数写"—"，不拿 0 冒充。
 */
export function VrJointStatusPanel({
  arms,
  rated,
}: {
  /** 两个槽（左臂在前、右臂在后），可能各是一条臂，也可能空着（见 `useArmLoads`） */
  arms: ArmLoadView[]
  /** 逐轴额定力矩；null = 没读到（界面不编百分比） */
  rated: (number | null)[] | null
}) {
  const { t } = useTranslation('vr')

  // 没有读数的那几个槽按"有读数那一臂的轴数"摆空位（同一台机器两臂同构），
  // 一条臂都没读到就按内置轴数 —— 摆的是位置，不编数
  const placeholderRows =
    arms.find((arm) => arm.joints.length > 0)?.joints.length ?? DEFAULT_JOINT_COUNT

  return (
    <Card className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto rounded-[0.875rem] px-3.5 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
          <Activity size="1rem" /> {t('jointStatus.title')}
        </div>
        <div className="text-[0.75rem] text-muted-foreground">{t('load.source')}</div>
      </div>

      {arms.map((arm) => (
        // 槽位（left / right）是这一段的身份：空槽没有臂身份可当键
        <ArmSection
          key={arm.side || arm.arm}
          arm={arm}
          rated={rated}
          placeholderRows={placeholderRows}
        />
      ))}
    </Card>
  )
}

function ArmSection({
  arm,
  rated,
  placeholderRows,
}: {
  arm: ArmLoadView
  rated: (number | null)[] | null
  /** 这段没有读数时摆几行空位 */
  placeholderRows: number
}) {
  const { t } = useTranslation('vr')
  const q = useArmPose(arm.arm)
  const rowCount = arm.joints.length || placeholderRows
  // 断开与"没收到过"要分开说：前者的责任在跟随服务那一侧，后者是这一帧还没来。
  // 空槽（这个位置上还没有臂）不叠状态：那一段本来就没有可说的读数
  const state =
    arm.status === 'offline'
      ? t('load.offline')
      : arm.status === 'missing' && arm.arm
        ? t('load.noData')
        : null
  const angleOf = (index: number): string => {
    if (!q || typeof q[index] !== 'number') return '—'
    const text = (q[index] * RAD_TO_DEG).toFixed(1)
    // 避免浮点负零显示成 "-0.0"
    return text === '-0.0' ? '0.0' : text
  }

  return (
    <div
      data-testid="load-arm"
      data-arm={arm.arm}
      data-side={arm.side}
      data-status={arm.status}
      className="flex min-h-[11rem] flex-1 flex-col gap-1.5 rounded-[0.625rem] border border-line-soft px-2.5 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        {/* 槽位名（左臂 / 右臂）是这一段的标题，臂身份与设备名跟在后面 —— 认到臂时三样
            都在，还没认到时只剩槽位名（位置照样摆着，空的只是名字与读数） */}
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="flex-none text-[0.875rem] font-semibold text-foreground">
            {arm.side ? t(SIDE_LABEL[arm.side]) : arm.arm}
          </span>
          {arm.side && arm.arm ? (
            <span className="flex-none font-mono text-[0.75rem] text-ink-muted">{arm.arm}</span>
          ) : null}
          {arm.device ? (
            <span className="truncate font-mono text-[0.75rem] text-ink-muted">{arm.device}</span>
          ) : null}
        </div>
        {state ? (
          <div className="flex-none text-[0.75rem]" style={{ color: 'var(--ink-subtle)' }}>
            {state}
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-2 px-1 text-[0.6875rem] leading-none whitespace-nowrap text-muted-foreground">
        <div className="w-11 flex-none">{t('load.colMotor')}</div>
        <div className="w-[5rem] flex-none text-right">{t('jointStatus.angle')}</div>
        <div className="min-w-0 flex-1 text-right">{t('load.colNow')}</div>
        <div className="w-[6.25rem] flex-none text-right">{t('load.colPeak')}</div>
      </div>

      {/* 行容器单独挂个 testid：用例要断言"骨架里一个数字都没有"，得把段头的设备名排除在外 */}
      <div data-testid="load-rows" className="flex flex-1 flex-col justify-between gap-0.5">
        {jointIndexes(rowCount).map((i) => (
          <MotorRow
            key={i}
            name={`J${i + 1}`}
            angle={angleOf(i)}
            row={arm.joints[i] ?? null}
            rated={rated?.[i] ?? null}
          />
        ))}
        <MotorRow name={t('load.gripper')} angle="—" row={arm.gripper} rated={null} />
      </div>
    </div>
  )
}

/** 一行读数：没有读数的那几格写"—"，与"负载为 0"分得开。 */
function MotorRow({
  name,
  angle,
  row,
  rated,
}: {
  name: string
  angle: string
  row: LoadRow | null
  rated: number | null
}) {
  const { t } = useTranslation('vr')

  if (!row || row.tau === null) {
    return (
      <div className="flex items-center gap-2 rounded-[0.25rem] px-1 py-1 odd:bg-muted/30">
        <div className="w-11 flex-none truncate font-mono text-[0.8125rem] font-semibold text-foreground">
          {name}
        </div>
        <div className="w-[5rem] flex-none text-right font-mono text-[0.8125rem] text-ink-faint">
          {angle}
        </div>
        <div className="min-w-0 flex-1 text-right font-mono text-[0.8125rem] text-ink-faint">—</div>
        <div className="w-[6.25rem] flex-none text-right font-mono text-[0.8125rem] text-ink-faint">—</div>
      </div>
    )
  }

  const abs = Math.abs(row.tau)
  // 峰值只涨不落；万一这一拍没带上峰值，用当前值兜底也好过空一列
  const peak = row.peak ?? abs
  const ratedValue = rated !== null && rated > 0 ? rated : null
  const ratio = ratedValue === null ? null : abs / ratedValue

  return (
    <div className="flex items-center gap-2 rounded-[0.25rem] px-1 py-1 odd:bg-muted/30">
      <div className="w-11 flex-none truncate font-mono text-[0.8125rem] font-semibold text-foreground">
        {name}
      </div>

      <div className="w-[5rem] flex-none text-right font-mono text-[0.8125rem] whitespace-nowrap text-foreground">
        {angle}
      </div>
      <div className="min-w-0 flex-1 text-right font-mono text-[0.8125rem] whitespace-nowrap text-foreground">
        {row.tau.toFixed(2)}
        {ratio === null ? '' : ` (${Math.round(ratio * 100)}%)`}
      </div>
      <div
        title={tempHint(row, t)}
        className="w-[6.25rem] flex-none text-right font-mono text-[0.8125rem] whitespace-nowrap text-ink-muted"
      >
        {peak.toFixed(2)}
      </div>
    </div>
  )
}

/**
 * 温度的悬停文本（没有温度时为 undefined）。
 *
 * 每轴再多一行会把这张卡撑爆（双臂就是 16 行），而温度是"看一眼趋势"的量：挂在"本次峰值"
 * 那一格上，鼠标停上去就有。
 */
function tempHint(row: LoadRow, t: (key: string) => string): string | undefined {
  const parts: string[] = []
  if (row.tMos != null) parts.push(`${t('load.tempMos')} ${row.tMos.toFixed(1)} ℃`)
  if (row.tCoil != null) parts.push(`${t('load.tempCoil')} ${row.tCoil.toFixed(1)} ℃`)
  return parts.length === 0 ? undefined : parts.join(' · ')
}
