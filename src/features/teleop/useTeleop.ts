import { useSyncExternalStore } from 'react'
import { teleopClient, type TeleopStatus } from './teleopClient'

/** daemon `teleop_state` 快照；`null` = 还没收到握手帧 / 链路断开。 */
export function useTeleopStatus(): TeleopStatus | null {
  return useSyncExternalStore(teleopClient.subscribe, () => teleopClient.status)
}
