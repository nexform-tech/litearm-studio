import { useEffect, useSyncExternalStore } from 'react'
import { armClient, useArmConnection, useOwnership } from '../../lib/arm'
import type { OwnershipDevice } from '../../lib/arm'
import { synthesizeOwnership, type VrOwnership } from './vrOwnership'
import { vrLink, type VrArmView } from './vrLink'
import type { VrReleaseResult } from './vrDaemonClient'
import type { VrLinkSnapshot } from './vrTypes'

export type VrLinkView = VrLinkSnapshot & {
  /**
   * 逐臂视图：桥认到的每条臂一份（已排序）。双臂时页面要按它分开画 ——
   * 跟随态与故障本来就是每条臂各自的，挤成一份会让人以为只有一条臂。
   */
  arms: VrArmView[]
  /**
   * 跨两条链路的归属合成结果：VR 侧来自桥，上位机侧来自 studio 自己的
   * litearm-server 连接层。这是本页唯一一个必须由 studio 提供的信息
   * （桥看不见上位机链路），见 `vrOwnership.ts`。
   */
  ownership: VrOwnership
  /** 最近一次开关动作被桥拒绝的原话（桥没回执 / 桥拒绝）；成功后再清空。 */
  actionError: string | null
  /** 机械臂正被其它持有者占用或上次异常释放（daemon 的 ownership 帧）；没有则 null。 */
  armConflict?: OwnershipDevice | null
  /** 夹爪正被其它持有者占用或上次异常释放；没有则 null。 */
  gripperConflict?: OwnershipDevice | null
  /** daemon ownership 帧里的机械臂设备（串口归属：vr / manual / null …）。 */
  armDevices?: OwnershipDevice[]
  startFollow: (takeover?: boolean) => void
  stopFollow: () => void
  emergencyStop: () => void
  releasePort: () => Promise<VrReleaseResult | null>
}

/**
 * VR 链路数据 + 开关动作。整页只依赖这个 hook；
 * 换成真实数据源时只改 `vrLink.ts`，页面一行不用动。
 */
export function useVrLink(): VrLinkView {
  const snapshot = useSyncExternalStore(vrLink.subscribe, () => vrLink.snapshot)
  // 逐臂那一份是**另一个**快照对象（同一个订阅通道）：`vrLink` 每次 emit 都换新引用，
  // 所以这里两个 useSyncExternalStore 各自比较引用即可。
  const arms = useSyncExternalStore(vrLink.subscribe, () => vrLink.arms)
  // 上位机链路：studio 自己连着机械臂，桥看不到这一半。
  // 地址取 daemon 报的串口（`conn.port`）——本仓库的上位机链路是
  // studio → 本机 daemon → 串口，没有 litearm-server 那样的 host:port 端点，
  // 所以这里沿用 VrTopBar 显示连接用的同一个字段。
  const { status: armStatus, motionBusy, conn: armConn } = useArmConnection()
  // 只取状态机名字（字符串）而不是整份 RobotState：快照是引用比较，
  // 这样机械臂静止时（50Hz 广播内容不变）不会带着整页重渲染。
  const robotStateName = useSyncExternalStore(armClient.subscribeState, () => armClient.state?.state ?? null)
  const ownershipSnapshot = useOwnership()
  const armDevices = ownershipSnapshot?.devices.filter((d) => d.kind === 'arm') ?? []
  const armConflict =
    ownershipSnapshot?.devices.find(
      (d) =>
        d.kind === 'arm' &&
        ((d.owner !== null && d.owner !== 'vr') || d.abnormal !== null),
    ) ?? null
  const gripperConflict =
    ownershipSnapshot?.devices.find(
      (d) =>
        d.kind === 'gripper' &&
        ((d.owner !== null && d.owner !== 'vr') || d.abnormal !== null),
    ) ?? null

  useEffect(() => {
    vrLink.start()
    return () => {
      vrLink.stop()
    }
  }, [])

  const ownership = synthesizeOwnership({
    bridgeOwner: snapshot.owner,
    bridgeFollowing: snapshot.following,
    bridgeArmState: snapshot.armState,
    console: {
      connected: armStatus === 'connected',
      endpoint: armConn?.port ?? '',
      motionBusy,
      robotState: robotStateName,
    },
  })

  return {
    ...snapshot,
    arms,
    ownership,
    actionError: vrLink.actionError,
    armConflict,
    gripperConflict,
    armDevices,
    startFollow: vrLink.startFollow,
    stopFollow: vrLink.stopFollow,
    emergencyStop: vrLink.emergencyStop,
    releasePort: vrLink.releasePort,
  }
}
