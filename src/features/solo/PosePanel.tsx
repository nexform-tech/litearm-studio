import { useTranslation } from 'react-i18next'
import { Gauge } from 'lucide-react'
import { Card } from '@/components/ui/card'

export type PoseRow = { k: string; v: string; u: string }

/**
 * 状态 —— 关节与笛卡尔是**同一张卡片的左右两栏**。
 *
 * 老版本是两张各自带标题的卡片上下叠着，同一列里两套节奏；合并后只留一个标题、
 * 一行空隙，关节角与 TCP 位姿逐行对齐，扫一眼就能把两者对上。
 *
 * ⚠ 两栏行数不同（7 轴 = 7 行、6 个笛卡尔量 = 6 行），所以是两列各自堆叠，
 * 不是按行配对的网格——配对网格会在最后一格留一个空位。
 */
export function PosePanel({
  jointPose,
  cartPose,
  cartHintKey,
  cartPoseHintKey = null,
  cartPoseNotice = null,
}: {
  jointPose: PoseRow[]
  /** null = 没有可显示的 TCP 位姿（未连接 / 还没读到 / 读取失败 / 笛卡尔不可用）。 */
  cartPose: PoseRow[] | null
  /**
   * 笛卡尔不可用时该说的那一句（`useSoloState.cartHintKey`）——**与笛卡尔面板、与
   * 两条被拒的 toast 同一句**。起因有两种（固件确报不支持 / 探测没问出来），这里再
   * 自己判断一次就会出现同一屏两句话打架的情况。
   * null 只是兜底：`cartPose` 为 null 而调用方没给原因时，至少说清"读不到"，不编数。
   */
  cartHintKey: string | null
  /**
   * `cartPose` 为 null 时更具体的一句：正在读 / 读取失败 / 未连接 / 仿真。
   * 缺省时回落到 `cartHintKey`，保持旧调用方的行为。
   */
  cartPoseHintKey?: string | null
  /** 有旧读数但已过期时的提示（例如 daemon 暂时读不到）。 */
  cartPoseNotice?: string | null
}) {
  const { t } = useTranslation(['common', 'solo'])

  return (
    <Card className="flex-none gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
          <Gauge className="size-4 text-primary" />
          {t('solo:pose.title')}
        </div>
        {cartPose && cartPoseNotice ? (
          <div className="text-right text-[0.6875rem] leading-tight text-warn">
            {t(cartPoseNotice)}
          </div>
        ) : null}
      </div>
      <div className="grid min-h-0 grid-cols-2 gap-x-5">
        <PoseColumn items={jointPose} labelOf={(_row, i) => t('solo:pose.jointLabel', { n: i + 1 })} />
        {cartPose ? (
          <PoseColumn items={cartPose} labelOf={(row) => `${row.k}:`} />
        ) : (
          <div className="flex items-center px-2 text-center text-[0.71875rem] leading-relaxed text-muted-foreground">
            {t(cartPoseHintKey ?? cartHintKey ?? 'solo:cartesian.poseUnavailable')}
          </div>
        )}
      </div>
    </Card>
  )
}

function PoseColumn({
  items,
  labelOf,
}: {
  items: PoseRow[]
  labelOf: (row: PoseRow, index: number) => string
}) {
  return (
    <div className="flex min-h-0 flex-col">
      {items.map((p, i) => (
        <div key={p.k} className="flex min-h-0 items-center justify-between border-b border-dashed py-[0.1875rem]">
          <div className="flex items-center gap-1.5">
            <div className="size-1.5 rounded-full bg-muted-foreground" />
            <div className="font-mono text-[0.78125rem] text-muted-foreground">{labelOf(p, i)}</div>
          </div>
          <div className="font-mono text-[0.8125rem] font-semibold text-foreground">
            {p.v}
            <span className="ml-[0.1875rem] text-[0.65625rem] text-muted-foreground">{p.u}</span>
          </div>
        </div>
      ))}
    </div>
  )
}
