import { useSyncExternalStore } from 'react'
import { armClient, conflictingArmDevice, manualMayOwnArm } from './client'
import type { OwnershipDevice, OwnershipSnapshot } from './client'

/** 设备所有权快照（`ownership` 帧）；`null` = 还没收到握手帧。 */
export function useOwnership(): OwnershipSnapshot | null {
  return useSyncExternalStore(armClient.subscribeOwnership, () => armClient.ownership)
}

/** 当前挡着手动控制的机械臂（被其它持有者占用或异常释放）；没有则 `null`。 */
export function useArmConflict(): OwnershipDevice | null {
  return conflictingArmDevice(useOwnership())
}

/** 当前挡着手动控制的夹爪（被其它持有者占用或异常释放）；没有则 `null`。 */
export function useGripperConflict(): OwnershipDevice | null {
  const snapshot = useOwnership()
  return (
    snapshot?.devices.find(
      (d) =>
        d.kind === 'gripper' &&
        ((d.owner !== null && d.owner !== 'manual') || d.abnormal !== null),
    ) ?? null
  )
}

/** 手动模式此刻能不能占有机械臂（自动连接只在这种情况下发 connect）。 */
export function useManualMayOwnArm(): boolean {
  return manualMayOwnArm(useOwnership())
}
