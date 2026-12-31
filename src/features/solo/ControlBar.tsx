import { useState } from 'react'
import { ChevronDown, Feather, House, Power, RotateCcw, Target, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import type { MotionLockKind } from '@/lib/arm/consoleStatus'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Toggle } from '@/components/ui/toggle'

/** 一行六颗等宽大按钮（使能 / 零重力 / 复位 / 清除故障 / 回零点 / 就绪姿态），撑满卡片宽度。
 *  顺序按操作性质分组：两颗开关在前、两颗故障恢复居中、
 *  两颗运动指令在后，不加分隔线。图标取自夹爪面板已经用熟的那一套（电源／羽毛／回转／
 *  警告三角／房子），同一个动作用同一个字形。
 *  皮肤全部交给现有 Button / Toggle 变体：扁平纯色、无渐变、无投影，尺寸与排版只在这里加。
 *  ⚠ 宽度是这一行最容易翻车的地方，加了图标之后更紧：中间列最窄只有 23rem（368px），
 *  扣掉卡片内边距与列间距后 3 列每颗只剩约 110px，而「就绪姿态」那颗现在是分段按钮
 *  （主按钮 + 1.5rem 下拉箭头），英文 "Ready Pose" 加图标和箭头要 ~122px，3 列放不下。
 *  所以列数分三档：卡片窄于 34rem 走 2 列（每颗约 168px），`@[34rem]` 起 3 列两行，
 *  `@[52rem]` 起才摊平成一整行 6 列。判据挂在**卡片自己的宽度**上
 *  （容器查询 `@container`，见下面 Card），不是视口断点：中间列宽随左右两列的 clamp 变，
 *  视口宽推不出这一行到底有多少地方。
 *  ⚠ 图标横排是要花宽度的：每颗的内容宽度是「内边距 + 图标 + 间距 + 文字」，六颗里最宽的
 *  那颗说了算。对着构建出的 CSS 在 Chromium 里量（`en` 的 "Zero Gravity" 最宽、`zh` 的是
 *  「清除故障」）：六颗等宽按钮英文要 48.0rem、中文要 33.1rem；就绪姿态分段按钮再加
 *  1.5rem 箭头（自定义圆点绝对定位，不占宽度），英文最宽那颗合计需要约 50rem 以上。
 *  门槛取 52rem，多出来的宽度给字体渲染抖动留余量（门槛贴着实测值设，英文那颗就会顶着
 *  边框）。自定义圆点必须保持绝对定位 —— 放回行内会把主按钮再撑宽，窄窗里重新溢出。
 *  1440 窗口里这一行只有约 39–40rem（左侧导航先拿走 5rem）⇒ 这个宽度上它折成 3 列两行 ——
 *  这是有意的取舍：宁可多一行，也不让文字顶出按钮边框。1920 窗口（约 53rem）是一行六颗。
 *  改字号、改横排为竖排或改按钮文案之前，先把两种语言都在中间列最窄的窗口下量一遍 ——
 *  门槛按英文最宽那颗算，不是按中文估的。 */
const BIG_BUTTON =
  'h-11! w-full min-w-0 cursor-pointer gap-1.5! rounded-[0.6875rem]! px-1! text-[1rem]! font-semibold!'

/** 按钮图标统一尺寸：与标签同高（1rem），按钮外框尺寸不变，只放大图标和字。 */
const ICON = 'size-4 flex-none'

/** 使能开关：按下 = 机械臂已使能，这时它才是这一行**唯一**的实心按钮 —— `--ok-solid` 实心绿、
 *  文字与图标反白，一眼看出"这台臂现在带电、在持位"。其余五颗（含「复位」）都走 outline 变体，
 *  一行里只留一颗实心，层次才不会糊；实心换了主人，是因为它标记的是**状态**，而六颗里只有这一颗
 *  有状态可标。
 *  ⚠ 六颗按钮的图标一律继承按钮文字色（不给任何一颗单独染色）：图标是"这颗按钮管什么"的标识，
 *  不是状态灯。反白是随这颗按钮的文字色走的，不是单独给图标上色。
 *  ⚠ 这个绿底说的是状态，不是"按了安全"：按下去是切断力矩、让臂掉下来。文字写的是**下一按会
 *  做什么**（已使能时显示「失能」），掉臂的警告在 tooltip（`disableTitle`）里。 */
const ENABLE_BUTTON = cn(
  BIG_BUTTON,
  'aria-pressed:border-transparent! aria-pressed:bg-ok-solid! aria-pressed:text-ok-solid-fg!',
  'aria-pressed:hover:bg-ok-solid/85!',
  'data-[state=on]:border-transparent! data-[state=on]:bg-ok-solid! data-[state=on]:text-ok-solid-fg!',
  'data-[state=on]:hover:bg-ok-solid/85!',
)

/** 零重力按一下进入、再按一下退出，所以是开关而不是一次性动作。按下时压一层蓝底：
 *  它和使能的绿底必须一眼分得开 —— 绿色是"带电锁位"，蓝色是"零力矩、可以用手拖"。 */
const ZERO_G_BUTTON = cn(
  BIG_BUTTON,
  'aria-pressed:border-info-line! aria-pressed:bg-info-soft! aria-pressed:text-[var(--info)]!',
  'data-[state=on]:border-info-line! data-[state=on]:bg-info-soft! data-[state=on]:text-[var(--info)]!',
)

export function ControlBar({
  enabled,
  toggleEnable,
  reset,
  clearFault,
  zeroJoints,
  zeroGravity,
  toggleZeroGravity,
  readyPose,
  motionLocked = false,
  motionLockKind = 'replay',
  motionActive = false,
  readyPoseCustom = false,
  readyPoseStoredCustom = false,
  readyPoseDefaultError = null,
  readyPoseSaveBlockedReason = null,
  onSaveReadyPose,
  onRestoreDefaultReadyPose,
}: {
  enabled: boolean
  toggleEnable: () => void
  /** 复位控制器（`reset`）：清锁存故障并把轨迹参考重新锚定到当前位姿。 */
  reset: () => void
  /** 清除故障（`clear_faults`）：只清驱动器 RAM 里的锁存故障位。 */
  clearFault: () => void
  zeroJoints: () => void
  /** 零重力开关当前是否激活（实机跟随广播，指令在途时跟随意图）。 */
  zeroGravity: boolean
  toggleZeroGravity: () => void
  readyPose: () => void
  /** 示教轨迹回放/录制进行中：锁定零重力、回零点与就绪姿态这些运动入口。 */
  motionLocked?: boolean
  motionLockKind?: MotionLockKind
  /** 有运动在执行：零重力开关禁用（运动中进入零重力会丢掉在途关节目标）。 */
  motionActive?: boolean
  /** 当前就绪/折叠姿态是否为操作员自定义（否则为出厂默认）。 */
  readyPoseCustom?: boolean
  /** 本地是否存着自定义记录（含与当前臂不匹配而被忽略的旧记录，供清除）。 */
  readyPoseStoredCustom?: boolean
  /** 拟恢复的出厂默认就绪姿态当前越限时的具体警告；合法时为 null。 */
  readyPoseDefaultError?: string | null
  /** 「将当前姿态设为就绪/折叠姿态」被禁用的原因；null 表示可保存。 */
  readyPoseSaveBlockedReason?: 'sim' | 'notConnected' | 'faulted' | 'notEnabled' | 'zeroGravity' | 'moving' | null
  /** 保存当前实测姿态为就绪/折叠姿态；成功返回 null，被拒返回给操作员看的原因。
   *  `motionLocked` 为 true（轨迹回放中）时 hook 也必须拒绝保存。 */
  onSaveReadyPose?: (motionLocked?: boolean) => string | null
  /** 恢复出厂就绪姿态；成功返回 null，写入失败返回原因。不发送运动指令。 */
  onRestoreDefaultReadyPose?: () => string | null
}) {
  const { t } = useTranslation('solo')
  const lockedTitle = t(
    motionLockKind === 'recording' ? 'trajectory.motionLockedRecording' : 'trajectory.motionLocked',
  )
  const [readyDialogOpen, setReadyDialogOpen] = useState(false)
  const [confirmAction, setConfirmAction] = useState<'save' | 'restore' | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  const closeReadyDialog = () => {
    setReadyDialogOpen(false)
    setConfirmAction(null)
    setSaveError(null)
  }

  const hasStoredCustom = readyPoseCustom || readyPoseStoredCustom
  const dialogTitle =
    confirmAction === 'save'
      ? hasStoredCustom
        ? t('controlBar.readyPoseSaveConfirmTitle')
        : t('controlBar.readyPoseSaveConfirmTitleFirst')
      : confirmAction === 'restore'
        ? t('controlBar.readyPoseRestoreConfirmTitle')
        : t('controlBar.readyPoseDialogTitle')
  const dialogDescription =
    confirmAction === 'save'
      ? hasStoredCustom
        ? t('controlBar.readyPoseSaveConfirmBody')
        : t('controlBar.readyPoseSaveConfirmBodyFirst')
      : confirmAction === 'restore'
        ? t('controlBar.readyPoseRestoreConfirmBody')
        : readyPoseCustom
          ? t('controlBar.readyPoseStateCustom')
          : readyPoseStoredCustom
            ? t('controlBar.readyPoseStateStale')
            : t('controlBar.readyPoseStateDefault')

  const saveBlockedTitle =
    readyPoseSaveBlockedReason === 'sim'
      ? t('controlBar.readyPoseSaveDisabledSim')
      : readyPoseSaveBlockedReason === 'notConnected'
        ? t('controlBar.readyPoseSaveDisabledNotConnected')
        : readyPoseSaveBlockedReason === 'faulted'
          ? t('controlBar.readyPoseSaveDisabledFaulted')
          : readyPoseSaveBlockedReason === 'notEnabled'
            ? t('controlBar.readyPoseSaveDisabledNotEnabled')
            : readyPoseSaveBlockedReason === 'zeroGravity'
              ? t('controlBar.readyPoseSaveDisabledZeroGravity')
              : readyPoseSaveBlockedReason === 'moving'
                ? t('controlBar.readyPoseSaveDisabledMoving')
                : null
  const saveDisabled = motionLocked || readyPoseSaveBlockedReason !== null
  const saveDisabledTitle = motionLocked ? lockedTitle : (saveBlockedTitle ?? undefined)

  const confirmSave = () => {
    const error = onSaveReadyPose?.(motionLocked) ?? null
    if (error) {
      setSaveError(error)
      return
    }
    closeReadyDialog()
  }

  const confirmRestore = () => {
    const error = onRestoreDefaultReadyPose?.() ?? null
    if (error) {
      setSaveError(error)
      return
    }
    closeReadyDialog()
  }

  return (
    <Card className="@container flex-none flex-col gap-2.5 rounded-[0.875rem] px-[0.8125rem] py-[0.6875rem]">
      {/* 第一行：六颗大按钮。前两颗是改状态的开关（使能、零重力），中间两颗是故障恢复
          （复位、清除故障），后两颗是运动指令（回零点、就绪姿态）——改状态的挨着改状态的、
          故障恢复的挨着故障恢复的，靠顺序分组，不加分隔线。
          零重力不再和「位置」配对成预览卡片下方的模式页签：它是一颗可以反复开关的按钮，
          再按一下就是退出，页签里的「位置」项因此没有存在的必要。
          列数分三档（见 BIG_BUTTON 上的宽度账）：卡片窄时 2 列，`@[34rem]` 起 3 列两行，
          够宽（`@[52rem]`）起 6 列一行。 */}
      <div
        data-testid="control-bar-actions"
        className="grid grid-cols-2 gap-1.5 @[34rem]:grid-cols-3 @[52rem]:grid-cols-6"
      >
        <Toggle
          variant="outline"
          pressed={enabled}
          onPressedChange={toggleEnable}
          title={enabled ? t('controlBar.disableTitle') : t('controlBar.enableTitle')}
          className={ENABLE_BUTTON}
        >
          <Power className={ICON} />
          {enabled ? t('controlBar.disable') : t('controlBar.enable')}
        </Toggle>

        <Toggle
          variant="outline"
          pressed={zeroGravity}
          onPressedChange={toggleZeroGravity}
          disabled={motionLocked || motionActive}
          title={
            motionLocked
              ? lockedTitle
              : motionActive
                ? t('controlBar.zeroGravityMotionHint')
                : zeroGravity
                  ? t('controlBar.zeroGravityOnTitle')
                  : t('controlBar.zeroGravityOffTitle')
          }
          className={ZERO_G_BUTTON}
        >
          <Feather className={ICON} />
          {t('modes.drag')}
        </Toggle>

        {/* 复位不锁状态：故障发生时它必须一点就有，不该先去想为什么它是灰的。
            它不再是实心绿那一颗 —— 实心让给"已使能"这个状态（见 ENABLE_BUTTON）。 */}
        <Button
          type="button"
          variant="outline"
          onClick={reset}
          title={t('controlBar.resetTitle')}
          className={BIG_BUTTON}
        >
          <RotateCcw className={ICON} />
          {t('controlBar.reset')}
        </Button>

        {/* 清除故障挨着复位：轴级报警（过流、过温）恢复后先按它，复位是更重的一档。 */}
        <Button
          type="button"
          variant="outline"
          onClick={clearFault}
          title={t('controlBar.clearFaultTitle')}
          className={BIG_BUTTON}
        >
          <TriangleAlert className={ICON} />
          {t('controlBar.clearFault')}
        </Button>

        <Button
          type="button"
          variant="outline"
          onClick={zeroJoints}
          disabled={motionLocked}
          title={motionLocked ? lockedTitle : t('controlBar.homeTitle')}
          className={BIG_BUTTON}
        >
          <House className={ICON} />
          {t('controlBar.home')}
        </Button>

        <div className="flex min-w-0">
          <Button
            type="button"
            variant="outline"
            onClick={readyPose}
            disabled={motionLocked}
            title={
              motionLocked
                ? lockedTitle
                : readyPoseCustom
                  ? t('controlBar.readyPoseTitleCustom')
                  : t('controlBar.readyPoseTitle')
            }
            data-ready-pose={readyPoseCustom ? 'custom' : 'default'}
            className={cn(BIG_BUTTON, 'relative w-auto! flex-1 rounded-r-none!')}
          >
            <Target className={ICON} />
            {t('controlBar.readyPose')}
            {readyPoseCustom ? (
              <span
                data-testid="ready-pose-custom-indicator"
                aria-hidden="true"
                className="absolute top-1 right-1 size-1.5 rounded-full bg-[var(--info)]"
              />
            ) : null}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setSaveError(null)
              setConfirmAction(null)
              setReadyDialogOpen(true)
            }}
            title={t('controlBar.readyPoseOptions')}
            aria-label={t('controlBar.readyPoseOptions')}
            data-testid="ready-pose-options"
            className="h-11! w-6! min-w-0 flex-none cursor-pointer rounded-[0.6875rem]! rounded-l-none! border-l-0! px-0! font-semibold!"
          >
            <ChevronDown className={ICON} />
          </Button>
        </div>
      </div>

      <Dialog
        open={readyDialogOpen}
        onOpenChange={(open) => {
          if (open) {
            setSaveError(null)
            setConfirmAction(null)
            setReadyDialogOpen(true)
          } else {
            closeReadyDialog()
          }
        }}
      >
        <DialogContent data-testid="ready-pose-dialog" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{dialogTitle}</DialogTitle>
            <DialogDescription>{dialogDescription}</DialogDescription>
          </DialogHeader>
          {confirmAction === 'restore' && readyPoseDefaultError ? (
            <p
              role="alert"
              data-testid="ready-pose-default-warning"
              className="rounded-[0.5rem] bg-danger-soft px-2.5 py-1.5 text-[0.84375rem] leading-[1.4] text-danger"
            >
              {readyPoseDefaultError}
            </p>
          ) : null}
          {/* 内嵌 WebKitGTK 窗口不显示禁用按钮的原生 title 悬停提示，原因必须可见。 */}
          {saveDisabled && saveDisabledTitle ? (
            <p
              data-testid="ready-pose-blocked-reason"
              className="rounded-[0.5rem] bg-info-soft px-2.5 py-1.5 text-[0.84375rem] leading-[1.4] text-[var(--info)]"
            >
              {saveDisabledTitle}
            </p>
          ) : null}
          {saveError ? (
            <p
              role="alert"
              data-testid="ready-pose-error"
              className="rounded-[0.5rem] bg-danger-soft px-2.5 py-1.5 text-[0.84375rem] leading-[1.4] text-danger"
            >
              {saveError}
            </p>
          ) : null}
          <DialogFooter className="sm:flex-wrap">
            {confirmAction !== null ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="ready-pose-confirm-cancel"
                  onClick={() => {
                    setSaveError(null)
                    setConfirmAction(null)
                  }}
                >
                  {t('common:cancel')}
                </Button>
                {confirmAction === 'save' ? (
                  <Button
                    type="button"
                    size="sm"
                    data-testid="ready-pose-confirm-save"
                    disabled={motionLocked}
                    title={motionLocked ? lockedTitle : undefined}
                    onClick={confirmSave}
                  >
                    {t('controlBar.readyPoseSaveConfirmAction')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    data-testid="ready-pose-confirm-restore"
                    onClick={confirmRestore}
                  >
                    {t('controlBar.readyPoseRestoreDefault')}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="ready-pose-close"
                  onClick={closeReadyDialog}
                >
                  {t('common:close')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="ready-pose-restore-default"
                  disabled={!hasStoredCustom}
                  title={
                    hasStoredCustom
                      ? t('controlBar.readyPoseRestoreDefault')
                      : t('controlBar.readyPoseRestoreDefaultDisabled')
                  }
                  onClick={() => {
                    setSaveError(null)
                    setConfirmAction('restore')
                  }}
                >
                  {t('controlBar.readyPoseRestoreDefault')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="ready-pose-save-current"
                  disabled={saveDisabled}
                  title={saveDisabledTitle}
                  onClick={() => {
                    setSaveError(null)
                    setConfirmAction('save')
                  }}
                >
                  {t('controlBar.readyPoseSaveCurrent')}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </Card>
  )
}
