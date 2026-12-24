import { memo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { formatArmError } from '@/lib/arm'
import { teleopClient } from './teleopClient'

function errorText(err: unknown): string {
  const formatted = formatArmError(err)
  if (formatted) return formatted
  return err instanceof Error ? err.message : String(err)
}

/**
 * 同构遥操页的急停 —— 与控制页 STOP、VR 页急停同一位置、同一造型（右列最上方）。
 * 停止机械臂与夹爪遥操，并使所有轴失能；任一侧在遥操时可用。
 */
export const TeleopStopButton = memo(function TeleopStopButton() {
  const { t } = useTranslation('teleop')
  const [busy, setBusy] = useState(false)
  // 只订阅"是否有任一链在遥操"这个布尔值：状态帧不会让这颗按钮重渲染。
  const active = useSyncExternalStore(
    teleopClient.subscribe,
    () => teleopClient.status?.arm.active === true || teleopClient.status?.gripper.active === true,
    () => false,
  )
  const disabled = !active || busy

  const estop = () => {
    if (disabled) return
    setBusy(true)
    void teleopClient
      .estop()
      .catch((err: unknown) => {
        const detail = errorText(err).replace(/^急停失败[:：]\s*/, '')
        toast.error(t('estop.failed', { message: detail }), {
          id: 'teleop-estop-failed',
        })
      })
      .finally(() => setBusy(false))
  }

  return (
    <button
      type="button"
      data-testid="teleop-estop"
      aria-label={t('estop.label')}
      title={t('estop.hint')}
      disabled={disabled}
      onClick={estop}
      className="flex h-[5.75rem] flex-none basis-[5.75rem] cursor-pointer items-center justify-center gap-3 rounded-[0.875rem] disabled:cursor-not-allowed"
      style={{
        background: 'linear-gradient(180deg,#f0424a,#d5262e)',
        boxShadow: '0 0.125rem 0.375rem rgba(213,38,46,.3)',
        ...(disabled ? { opacity: 0.45, filter: 'grayscale(0.6)' } : {}),
      }}
    >
      <div className="text-[2.25rem] font-extrabold tracking-[0.25rem] text-white">
        {t('estop.label')}
      </div>
    </button>
  )
})
