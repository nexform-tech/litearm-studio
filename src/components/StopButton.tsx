import { useArmConnection } from '@/lib/arm/useArmConnection'
import { useGripperConnection } from '@/lib/arm/useGripper'
import { useTranslation } from 'react-i18next'

/**
 * 控制页右上角常驻的统一急停（issue #337）。
 *
 * 一次点击同时向已连接的机械臂发 `estop`、向已连接的夹爪发 `gripper.stop`；
 * 两条命令同步发出、互不等待，一条失败或超时不会拦住另一条。失败提示由各自的
 * hook 弹出并点名设备（`estop-failed` / `gripper-estop-failed` 两个 id，同时失败
 * 时两条都可见）。
 *
 * ⚠ 禁用条件**只有**两个：仿真模式（`inert`），或机械臂与夹爪都未连接。
 * 零重力、轨迹回放、夹爪急停已锁存时 STOP 必须保持可用 —— 这些正是操作员需要
 * 急停的状态；只连了夹爪时 STOP 同样可用，只停夹爪。
 */
export function StopButton({ inert = false }: { inert?: boolean }) {
  const { t } = useTranslation('common')
  const { status, requestStop } = useArmConnection()
  const { status: gripperStatus, requestStop: requestGripperStop } = useGripperConnection()
  const armConnected = status === 'connected'
  const gripperConnected = gripperStatus === 'connected'
  const disabled = inert || (!armConnected && !gripperConnected)

  const title = inert
    ? t('stopSim')
    : armConnected && gripperConnected
      ? t('stopBoth')
      : armConnected
        ? t('stop')
        : gripperConnected
          ? t('stopGripper')
          : t('stopDisconnected')

  // 不用原生 disabled：部分浏览器不给 disabled 按钮显示 title，而禁用原因
  // 就写在 tooltip 里；aria-disabled + onClick 守卫等价。
  return (
    <button
      type="button"
      aria-label={t('stop')}
      title={title}
      aria-disabled={disabled}
      onClick={() => {
        if (disabled) return
        if (armConnected) requestStop()
        if (gripperConnected) requestGripperStop()
      }}
      className="flex h-[5.75rem] flex-none basis-[5.75rem] cursor-pointer items-center justify-center gap-3 rounded-[0.875rem]"
      style={{
        background: 'linear-gradient(180deg,#f0424a,#d5262e)',
        boxShadow: '0 0.125rem 0.375rem rgba(213,38,46,.3)',
        ...(disabled ? { opacity: 0.45, cursor: 'not-allowed', filter: 'grayscale(0.6)' } : {}),
      }}
    >
      <div className="text-[2.75rem] font-extrabold tracking-[0.1875rem] text-white">
        STOP
      </div>
    </button>
  )
}
