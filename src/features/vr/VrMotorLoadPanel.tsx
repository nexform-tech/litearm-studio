import { useTranslation } from 'react-i18next'
import { Activity } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { DEFAULT_JOINT_COUNT, jointIndexes } from '@/lib/arm'
import type { ArmLoadView, LoadRow } from './useArmLoads'

/**
 * 槽位的段头文案。键在这里**写成字面量**（而不是拼 `load.side.${side}`）：静态扫键器
 * 只认字面量，拼出来的键漏翻时页面会直接把键名印给操作员（见 i18n 的守卫用例）。
 */
const SIDE_LABEL = { left: 'load.side.left', right: 'load.side.right' } as const

/**
 * 电机负载表：**两个槽固定摆着 —— 左臂在上、右臂在下**，每个槽是一张紧凑小表：
 * 臂身份与设备名 → 电机 / 当前 / 本次峰值，末尾一行是夹爪。纯数值，不画进度条。
 *
 * 数据来自**真机状态**（`vr_arm` / `vr_grip`，上游汇总服务发的），不是上位机那条
 * 本机串口链路 —— VR 遥操时串口在跟随服务手里，那一路是死的，见 `useArmLoads`。
 * 唯一还走 daemon 的是额定力矩 `tau_max`：那是设备侧静态参数，用来算当前百分比。
 *
 * 为什么槽位固定、没读数也照摆：结构在不在是"这一页在监控哪两条臂"的说明，缺的只是
 * 格子里的读数。空槽与"负载为 0"必须看得出区别：没读数写"—"，一格数都不编。
 */
export function VrMotorLoadPanel({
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
    <Card className="flex-none gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.875rem] font-semibold text-foreground">
          <Activity size="0.875rem" /> {t('load.title')}
        </div>
        <div className="text-[0.6875rem] text-muted-foreground">{t('load.source')}</div>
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
  const rowCount = arm.joints.length || placeholderRows
  // 断开与"没收到过"要分开说：前者的责任在跟随服务那一侧，后者是这一帧还没来。
  // 空槽（这个位置上还没有臂）不叠状态：那一段本来就没有可说的读数
  const state =
    arm.status === 'offline'
      ? t('load.offline')
      : arm.status === 'missing' && arm.arm
        ? t('load.noData')
        : null

  return (
    <div
      data-testid="load-arm"
      data-arm={arm.arm}
      data-side={arm.side}
      data-status={arm.status}
      className="flex flex-col gap-0.5 rounded-[0.625rem] border border-line-soft px-2 py-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        {/* 槽位名（左臂 / 右臂）是这一段的标题，臂身份与设备名跟在后面 —— 认到臂时三样
            都在，还没认到时只剩槽位名（位置照样摆着，空的只是名字与读数） */}
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="flex-none text-[0.75rem] font-semibold text-foreground">
            {arm.side ? t(SIDE_LABEL[arm.side]) : arm.arm}
          </span>
          {arm.side && arm.arm ? (
            <span className="flex-none font-mono text-[0.625rem] text-ink-muted">{arm.arm}</span>
          ) : null}
          {arm.device ? (
            <span className="truncate font-mono text-[0.625rem] text-ink-muted">{arm.device}</span>
          ) : null}
        </div>
        {state ? (
          <div className="flex-none text-[0.625rem]" style={{ color: 'var(--ink-subtle)' }}>
            {state}
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-2 px-1 text-[0.625rem] leading-none text-muted-foreground">
        <div className="w-11 flex-none">{t('load.colMotor')}</div>
        <div className="min-w-0 flex-1 text-right">{t('load.colNow')}</div>
        <div className="w-[5.5rem] flex-none text-right">{t('load.colPeak')}</div>
      </div>

      {/* 行容器单独挂个 testid：用例要断言"骨架里一个数字都没有"，得把段头的设备名排除在外 */}
      <div data-testid="load-rows" className="flex flex-col">
        {jointIndexes(rowCount).map((i) => (
          <MotorRow key={i} name={`J${i + 1}`} row={arm.joints[i] ?? null} rated={rated?.[i] ?? null} />
        ))}
        <MotorRow name={t('load.gripper')} row={arm.gripper} rated={null} />
      </div>
    </div>
  )
}

/** 一行读数：没有读数的那一行写"—"，与"负载为 0"分得开。 */
function MotorRow({
  name,
  row,
  rated,
}: {
  name: string
  row: LoadRow | null
  rated: number | null
}) {
  const { t } = useTranslation('vr')

  if (!row || row.tau === null) {
    return (
      <div className="flex items-center gap-2 rounded-[0.25rem] px-1 py-[0.09375rem] odd:bg-muted/30">
        <div className="w-11 flex-none truncate font-mono text-[0.625rem] font-semibold text-foreground">
          {name}
        </div>
        <div className="min-w-0 flex-1 text-right font-mono text-[0.625rem] text-ink-faint">—</div>
        <div className="w-[5.5rem] flex-none text-right font-mono text-[0.625rem] text-ink-faint">—</div>
      </div>
    )
  }

  const abs = Math.abs(row.tau)
  // 峰值只涨不落；万一这一拍没带上峰值，用当前值兜底也好过空一列
  const peak = row.peak ?? abs
  const ratedValue = rated !== null && rated > 0 ? rated : null
  const ratio = ratedValue === null ? null : abs / ratedValue

  return (
    <div className="flex items-center gap-2 rounded-[0.25rem] px-1 py-[0.09375rem] odd:bg-muted/30">
      <div className="w-11 flex-none truncate font-mono text-[0.625rem] font-semibold text-foreground">
        {name}
      </div>

      <div className="min-w-0 flex-1 text-right font-mono text-[0.625rem] whitespace-nowrap text-foreground">
        {row.tau.toFixed(2)} N·m
        {ratio === null ? '' : ` (${Math.round(ratio * 100)}%)`}
      </div>
      <div
        title={tempHint(row, t)}
        className="w-[5.5rem] flex-none text-right font-mono text-[0.625rem] whitespace-nowrap text-ink-muted"
      >
        {peak.toFixed(2)} N·m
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
