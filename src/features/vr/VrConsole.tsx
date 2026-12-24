import type { CSSProperties } from 'react'
import { ROW_OVERFLOW, SCROLL_COLUMN, SIDE_COL_WIDE } from '../../lib/responsive'
import { useVrLink } from './useVrLink'
import { useArmLoads } from './useArmLoads'
import { useArmManifest } from './useArmManifest'
import { VrArmManifestPanel } from './VrArmManifestPanel'
import { VrControlPanel } from './VrControlPanel'
import { VrGripperPanel } from './VrGripperPanel'
import { VrLinkSummary } from './VrLinkSummary'
import { VrMotorLoadPanel } from './VrMotorLoadPanel'
import { VrPosePanel } from './VrPosePanel'
import { VrPreviewPanel } from './VrPreviewPanel'
import { VrStopButton } from './VrStopButton'

/**
 * 三列职责与控制页（`SoloConsole`）一一对应：
 *
 *   左列 = 状态（看）：3D 预览、VR 链路概要、关节角、电机负载
 *   中列 = 操作（控）：开始 / 停止与归属告警、臂映射
 *   右列 = 任务（停 / 末端）：通栏急停（与控制页 STOP 同位）、夹爪
 *
 * 完整链路诊断（指标、进程、事件）收进「链路详情」弹窗，不占操作台的主视线。
 */
const ROW: CSSProperties = {
  flex: 1,
  display: 'flex',
  gap: '0.875rem',
  padding: '0.875rem',
  minHeight: '0rem',
  ...ROW_OVERFLOW,
}

const MIDDLE: CSSProperties = {
  ...SCROLL_COLUMN,
  flex: '1 1 24rem',
  minWidth: '21rem',
  gap: '0.75rem',
}

const RIGHT: CSSProperties = {
  ...SCROLL_COLUMN,
  flex: '0 1 clamp(20.5rem, 25vw, 28rem)',
  minWidth: '20.5rem',
  gap: '0.75rem',
}

/**
 * VR 遥操控制台。
 *
 * 定位：只做「看状态」和「按开关」。手柄数据 90Hz 直接进 teleop 做逆解并驱动
 * 机械臂，控制回路不经过上位机（多一跳就多一份延迟，也把上位机的可用性绑到机械臂上）。
 *
 * 数据源：都走 daemon 转出来的帧（见 `vrDaemonClient`）。桥连不上就显示空态，
 * 不拿本地编造的数据顶上。见 `vrLink.ts` 与 `__fixtures__/bridgeSnapshots.ts`。
 */
export function VrConsole() {
  const vm = useVrLink()
  const loads = useArmLoads()
  const manifest = useArmManifest()

  return (
    <div style={ROW}>
      {/* 左列：状态 —— 3D 预览占主导，下面依次是链路、关节角、电机负载 */}
      <div style={{ ...SCROLL_COLUMN, ...SIDE_COL_WIDE, gap: '0.75rem' }}>
        <VrPreviewPanel armSource={vm.bridgeOnline ? vm.armSource : null} arms={vm.arms} />
        <VrLinkSummary vm={vm} />
        <VrPosePanel arms={vm.arms} />
        <VrMotorLoadPanel arms={loads.arms} rated={loads.rated} />
      </div>

      {/* 中列：操作。起停 / 归属与接线确认（臂映射） */}
      <div style={MIDDLE}>
        <VrControlPanel vm={vm} />
        <VrArmManifestPanel v={manifest} />
      </div>

      {/* 右列：急停常驻顶部，下面是夹爪（服务状态 + 失败重试） */}
      <div style={RIGHT}>
        <VrStopButton vm={vm} />
        <VrGripperPanel vm={vm} />
      </div>
    </div>
  )
}
