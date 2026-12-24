import { useTranslation } from 'react-i18next'
import type { VrLinkView } from './useVrLink'

/**
 * VR 页的急停 —— 与控制页那颗通栏 `StopButton` 同一位置、同一造型（右列最上方），
 * 作用的是 VR 链路（桥向跟随服务下发 stop 并停止转发）。
 *
 * 桥没连上或头显不在线时禁用：按钮亮着却发不出去，比直接灰掉更危险。
 */
export function VrStopButton({ vm }: { vm: VrLinkView }) {
  const { t } = useTranslation('vr')
  const disabled = !vm.bridgeOnline || !vm.headsetOnline

  return (
    <button
      type="button"
      aria-label={t('control.estop')}
      title={t('control.estopHint')}
      disabled={disabled}
      onClick={vm.emergencyStop}
      className="flex h-[5.75rem] flex-none basis-[5.75rem] cursor-pointer items-center justify-center gap-3 rounded-[0.875rem] disabled:cursor-not-allowed"
      style={{
        background: 'linear-gradient(180deg,#f0424a,#d5262e)',
        boxShadow: '0 0.125rem 0.375rem rgba(213,38,46,.3)',
        ...(disabled ? { opacity: 0.45, filter: 'grayscale(0.6)' } : {}),
      }}
    >
      <div className="text-[2.25rem] font-extrabold tracking-[0.25rem] text-white">
        {t('control.estop')}
      </div>
    </button>
  )
}
