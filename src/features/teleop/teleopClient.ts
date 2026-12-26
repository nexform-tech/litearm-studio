import { armClient } from '@/lib/arm/client'
import type { DaemonSocket } from '@/lib/arm/socket'

/** daemon `teleop_state` 帧里的机械臂 worker 快照（vendored `ArmWorker.Snapshot`）。 */
export type TeleopArmSnapshot = {
  connected: boolean
  role: string
  firmware: string
  q: number[]
  dq: number[]
  tau: number[]
  t_mos: number[]
  t_coil: number[]
  err: number[]
  mode_name: string
  enabled: boolean
  faulted: boolean
  joint_fault: number
  flags: number
  flag_names: string[]
  seq: number
  state_hz: number
  link_hz: number
  teleop_active: boolean
  frames_sent: number
  frames_received: number
  matching: boolean
  frame_age: number | null
  watchdog_trips: number
  rejects: number
  payload_mass: number
  payload_com: number[]
  error: string
}

/** daemon `teleop_state` 帧里的夹爪 worker 快照（vendored `GripWorker.GripSnapshot`）。 */
export type TeleopGripSnapshot = {
  connected: boolean
  role: string
  topic: string
  openness: number
  position_mm: number
  force_n: number
  travel_mm: number
  frames_sent: number
  frames_received: number
  loop_hz: number
  matching: boolean
  frame_age: number | null
  stale: boolean
  watchdog_trips: number
  teleop_active: boolean
  rejected: number
  send_failed: number
  fault: string
  torque_nm: number
  over_torque: boolean
  torque_trips: number
  mismatch: string
  error: string
}

export type TeleopSide<Snap> = {
  active: boolean
  master: Snap | null
  slave: Snap | null
  error: string | null
}

export type TeleopLogEntry = {
  t: 'teleop_log'
  worker: string
  level: string
  text: string
  ts: number
}

export type TeleopArmPort = { device: string; serial: string; label: string }

export type TeleopStatus = {
  t: 'teleop_state'
  fake: boolean
  arm: TeleopSide<TeleopArmSnapshot>
  gripper: TeleopSide<TeleopGripSnapshot>
  ports: { arm: number | null; gripper: number | null }
  logs: TeleopLogEntry[]
}

type Listener = () => void

export class TeleopClient {
  private socket: DaemonSocket
  private statusValue: TeleopStatus | null = null
  private logs: TeleopLogEntry[] = []
  private listeners = new Set<Listener>()

  constructor(socket: DaemonSocket) {
    this.socket = socket
    socket.onFrame('teleop_state', (msg) => {
      const state = msg as unknown as TeleopStatus
      const incoming = Array.isArray(state.logs) ? state.logs : []
      this.mergeLogs(incoming)
      // 缓存完整快照（含 logs）：`useSyncExternalStore` 按引用比较，getter 若每次
      // 拼新对象会被判成"一直在变"，触发无限重渲染（整个 /teleop 页崩进 ErrorBoundary）。
      this.statusValue = { ...state, logs: this.logs }
      this.notify()
    })
    socket.onFrame('teleop_log', (msg) => {
      if (typeof msg.text !== 'string') return
      if (!this.mergeLogs([msg as unknown as TeleopLogEntry])) return
      this.refreshStatus()
      this.notify()
    })
    socket.onLifecycle((s) => {
      if (s === 'disconnected' || s === 'error' || s === 'connecting' || s === 'reconnecting') {
        // 链路断了旧快照不可信；重连握手时 daemon 会重发 teleop_state。
        if (this.statusValue !== null) {
          this.statusValue = null
          this.notify()
        }
      }
    })
  }

  /** 合并进日志缓冲；返回是否真的新增了条目（去重不算变化）。 */
  private mergeLogs(entries: TeleopLogEntry[]): boolean {
    const merged = [...this.logs]
    let changed = false
    for (const entry of entries) {
      if (!entry || typeof entry.text !== 'string') continue
      const dup = merged.some((e) => e.ts === entry.ts && e.text === entry.text && e.worker === entry.worker)
      if (dup) continue
      merged.push(entry)
      changed = true
    }
    if (!changed) return false
    this.logs = merged.length > 200 ? merged.slice(-200) : merged
    return true
  }

  /** logs 变了就换一份新快照 → `useSyncExternalStore` 才会重渲染。 */
  private refreshStatus() {
    if (this.statusValue !== null) {
      this.statusValue = { ...this.statusValue, logs: this.logs }
    }
  }

  get status(): TeleopStatus | null {
    return this.statusValue
  }

  subscribe = (cb: Listener) => {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private notify() {
    for (const cb of [...this.listeners]) cb()
  }

  takeoverArm(params: Record<string, unknown>) {
    return this.socket.sendCmd('teleop.takeover_arm', params, 60_000)
  }

  takeoverGripper(params: Record<string, unknown>) {
    return this.socket.sendCmd('teleop.takeover_gripper', params, 60_000)
  }

  startArm(params: Record<string, unknown>) {
    return this.socket.sendCmd('teleop.start_arm', params, 120_000)
  }

  stopArm() {
    return this.socket.sendCmd('teleop.stop_arm', {}, 90_000)
  }

  startGripper(params: Record<string, unknown>) {
    return this.socket.sendCmd('teleop.start_gripper', params, 90_000)
  }

  stopGripper() {
    return this.socket.sendCmd('teleop.stop_gripper', {}, 60_000)
  }

  estop() {
    return this.socket.sendCmd('teleop.estop', {}, 30_000)
  }

  armAction(action: string, side = 'both') {
    return this.socket.sendCmd('teleop.arm_action', { action, side }, 20_000)
  }

  setPayload(mass: number, com: number[], side = 'master') {
    return this.socket.sendCmd('teleop.set_payload', { mass, com, side }, 20_000)
  }

  async listArms(): Promise<TeleopArmPort[]> {
    const value = await this.socket.sendCmd('teleop.list_arms', {}, 10_000)
    if (!Array.isArray(value)) return []
    return value.filter(
      (v): v is TeleopArmPort =>
        typeof v === 'object' && v !== null &&
        typeof (v as TeleopArmPort).device === 'string' &&
        typeof (v as TeleopArmPort).label === 'string',
    )
  }
}

export const teleopClient = new TeleopClient(armClient.socket)
