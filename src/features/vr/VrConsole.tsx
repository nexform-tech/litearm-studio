import type { CSSProperties } from 'react'
import { ROW_OVERFLOW, SCROLL_COLUMN } from '../../lib/responsive'
import { useVrLink } from './useVrLink'
import { useArmLoads } from './useArmLoads'
import { useArmManifest } from './useArmManifest'
import { VrArmManifestPanel } from './VrArmManifestPanel'
import { VrControlPanel } from './VrControlPanel'
import { VrGripperPanel } from './VrGripperPanel'
import { VrLinkSummary } from './VrLinkSummary'
import { VrJointStatusPanel } from './VrJointStatusPanel'
import { VrPreviewPanel } from './VrPreviewPanel'
import { VrStopButton } from './VrStopButton'

/**
 * 三列，按职责分工：
 *
 *   左列 = 状态（看）：VR 链路概要、关节状态（关节角 + 电机负载小表）
 *   中列 = 3D 预览（只此一张，占满整列）
 *   右列 = 操作（控）：通栏急停（与控制页 STOP 同位）、遥操控制、夹爪、臂映射
 *
 * 完整链路诊断（指标、进程、事件）收进「链路详情」弹窗。
 */
const GRID: CSSProperties = {
  flex: 1,
  display: 'grid',
  gridTemplateColumns: 'minmax(19rem, 0.95fr) minmax(24rem, 1.38fr) minmax(20.5rem, 1fr)',
  gridTemplateRows: 'minmax(0, 1fr)',
  gap: '0.875rem',
  padding: '0.875rem',
  minHeight: '0rem',
  ...ROW_OVERFLOW,
}

const CELL: CSSProperties = { ...SCROLL_COLUMN, gap: '0.75rem' }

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
    <div style={GRID}>
      {/* 左列：状态（只读） */}
      <div style={{ ...CELL, gridColumn: '1', gridRow: '1' }}>
        <VrLinkSummary vm={vm} />
        <VrJointStatusPanel arms={loads.arms} rated={loads.rated} />
      </div>

      {/* 中列：3D 预览只此一张，占满整列 */}
      <div style={{ ...CELL, gridColumn: '2', gridRow: '1' }}>
        <VrPreviewPanel armSource={vm.bridgeOnline ? vm.armSource : null} arms={vm.arms} />
      </div>

      {/* 右列：操作 —— 急停常驻顶部，下面依次是遥操控制、夹爪、臂映射 */}
      <div style={{ ...CELL, gridColumn: '3', gridRow: '1' }}>
        <VrStopButton vm={vm} />
        <VrControlPanel vm={vm} />
        <VrGripperPanel vm={vm} />
        <VrArmManifestPanel v={manifest} />
      </div>
    </div>
  )
}
