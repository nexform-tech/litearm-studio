import { armClient } from '../../lib/arm/client'
import type { DaemonSocket } from '../../lib/arm/socket'
import type { VrBridgeSnapshot, VrBridgeStatus, VrConfigSchema } from './vrTypes'

/**
 * VR 通道客户端 —— 走 daemon，不再自己连桥。
 *
 * 页面说不了 zenoh（浏览器里要说得先有 remote-api 插件），而桥现在说的是 zenoh；
 * 替它说的是 daemon（见 `daemon/src/litearm_studio_daemon/vr/session.py`）。这边只订
 * 它转出来的四种帧：
 *
 *   `vr_conn`   通道连接态：桥在不在、端点、认到几条臂
 *   `vr_state`  桥的状态快照（**每条臂一份**，`arm` 是臂身份）
 *   `vr_arm`    真机状态：角度 / 力矩 / 温度（上游汇总发的，原样）
 *   `vr_grip`   夹爪
 *
 * 动作走 `vr.*` 命令 —— daemon 把它变成对桥的 query，回执里带着"跟随服务到底接没接"
 * （`receipt.ok` 的判据在下游，不是"桥收到了"）。回执是异步的，所以这里**存下来**
 * 给页面读，而不是像以前那样只能知道"送出去了没有"。
 *
 * 为什么不再有"桥地址"：地址是 daemon 的事（同机默认 `tcp/127.0.0.1:7447`），页面
 * 跟 daemon 同源，没有可填的东西。
 */

/** 高频率的帧（真机状态上游按 100Hz 发）不该每帧都惊动 React。 */
const NOTIFY_INTERVAL_MS = 100

/** 桥的动作名 → daemon 的命令名（`vr.` 前缀走它自己的命令表）。 */
const ACTIONS: Record<string, string> = {
  'teleop.start': 'vr.teleop_start',
  'teleop.stop': 'vr.teleop_stop',
  estop: 'vr.estop',
  // 通用配置面：桥把"能改哪些键、各自什么取值、改完怎么生效"当数据交出来。
  // 这三条走 `sendCmd` 直接发（配置面要显示桥拒绝的原话，与臂映射卡同一个理由 ——
  // `sendAction` 把回执存进三个开关按钮共用的槽位，读它会串台）。
  'config.get': 'vr.get_config',
  'config.set': 'vr.set_config',
  'config.reset': 'vr.reset_config',
}

/** `vr.release_port` 的结果：是否真的完成释放，以及放开了哪些设备。 */
export type VrReleaseResult = {
  released: boolean
  devices: string[]
}

/** daemon `vr_conn` 帧的连接信息。 */
export type VrConnInfo = {
  status: string
  endpoint: string
  /** 桥那边认到的臂（`vr_status` 报过来的）。 */
  arms: string[]
  error: string | null
}

type Json = Record<string, unknown>

function asObject(value: unknown): Json | null {
  return typeof value === 'object' && value !== null ? (value as Json) : null
}

export class VrDaemonClient {
  private socket: DaemonSocket
  private connValue: VrConnInfo | null = null
  /** 本进程启动桥的结局（`vr_conn.bridge`）；断线后清空（见 onLifecycle）。 */
  private bridgeValue: VrBridgeStatus | null = null
  private snapshots = new Map<string, VrBridgeSnapshot>()
  private armStates = new Map<string, Json>()
  private gripStates = new Map<string, Json>()
  private receiptValue: Json | null = null
  private actionError: string | null = null
  /**
   * 最近一次 `config.schema` 的结果。**按需拉**，不是 10Hz 推的：它是静态的
   * （改完之后自己再拉一次），而面板一渲染就要用，塞进快照只会白推。
   */
  private configValue: Json | null = null
  private listeners = new Set<() => void>()
  private lastNotifyAt = 0
  private pendingNotify: ReturnType<typeof setTimeout> | null = null

  constructor(socket: DaemonSocket) {
    this.socket = socket
    socket.onFrame('vr_conn', (msg) => {
      this.connValue = {
        status: typeof msg.status === 'string' ? msg.status : 'waiting',
        endpoint: typeof msg.endpoint === 'string' ? msg.endpoint : '',
        arms: Array.isArray(msg.arms) ? (msg.arms as string[]) : [],
        error: typeof msg.error === 'string' ? msg.error : null,
      }
      const bridge = asObject(msg.bridge)
      this.bridgeValue = bridge
        ? {
            state: typeof bridge.state === 'string' ? bridge.state : 'unknown',
            mode: typeof bridge.mode === 'string' ? bridge.mode : '',
            port: typeof bridge.port === 'number' ? bridge.port : null,
            command: typeof bridge.command === 'string' ? bridge.command : null,
            endpoint: typeof bridge.endpoint === 'string' ? bridge.endpoint : null,
          }
        : null
      // 连接态是"整页都在看"的东西：不节流
      this.notify()
    })
    socket.onFrame('vr_state', (msg) => this._applyDevice(msg, this.snapshots))
    socket.onFrame('vr_arm', (msg) => this._applyDevice(msg, this.armStates))
    socket.onFrame('vr_grip', (msg) => this._applyDevice(msg, this.gripStates))
    // 传输层一动，这些帧全都失效：不保留最后一帧"桥在线"，否则页面会在 daemon
    // 已经断掉之后继续显示读数（重连握手时 daemon 会重发 `vr_conn` 与已收到的快照）。
    socket.onLifecycle(() => {
      this.connValue = null
      this.bridgeValue = null
      this.snapshots.clear()
      this.armStates.clear()
      this.gripStates.clear()
      // 配置面同理：断线之后还留着上一份，页面会拿旧值当"现在能改的"
      this.configValue = null
      this.notify()
    })
  }

  /** 桥那条链路通不通（daemon 说的：它收到过快照才算在线）。 */
  get online(): boolean {
    return this.connValue?.status === 'connected'
  }

  get endpoint(): string {
    return this.connValue?.endpoint ?? ''
  }

  get conn(): VrConnInfo | null {
    return this.connValue
  }

  /** 本进程启动桥的结局；null = 还没收到 `vr_conn`（或旧 daemon 没发这一段）。 */
  get bridgeStatus(): VrBridgeStatus | null {
    return this.bridgeValue
  }

  /** 认到快照的臂（排序后稳定，页面按它渲染几条）。 */
  get arms(): string[] {
    return [...this.snapshots.keys()].sort()
  }

  /** 第一条臂的快照 —— 单臂部署就是"那份"，`vrLink` 的既有映射照旧吃它。 */
  get snapshot(): VrBridgeSnapshot | null {
    const first = this.arms[0]
    return first ? (this.snapshots.get(first) ?? null) : null
  }

  snapshotFor(arm: string): VrBridgeSnapshot | null {
    return this.snapshots.get(arm) ?? null
  }

  /** 这条臂的真机状态（上游汇总发的 `ArmStatus`，字段原样）。 */
  armStateFor(arm: string): Json | null {
    return this.armStates.get(arm) ?? null
  }

  gripStateFor(arm: string): Json | null {
    return this.gripStates.get(arm) ?? null
  }

  /** 最近一次动作回执（桥那边说"跟随服务接没接"），给页面显示用。 */
  get lastReceipt(): Json | null {
    return this.receiptValue
  }

  /** 最近一次动作失败的原因（桥没回执 / 桥拒绝），成功时清空。 */
  get lastActionError(): string | null {
    return this.actionError
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  /** 连接由 app 级的 daemon socket 管，这里只是接口的对称（离开页面不停连接）。 */
  start = () => {}
  stop = () => {}

  /**
   * 发一个动作（`teleop.start` / `teleop.stop` / `estop`）。
   *
   * 返回"通道通不通"——回执是异步的（`lastReceipt` / `lastActionError`），桥不在时
   * 调用方照旧该把按钮禁用。
   *
   * `payload` 原样进请求体（daemon 那边不解释、桥那边按动作自己读）—— 今天
   * `teleop.start` 用它传 `viewer`（Studio 有 3D 预览，按次要无头），另两个不带参数；
   * 这条通路要留着，否则"参数明明传了却没生效"的错最难查。
   */
  sendAction = (action: string, payload?: Record<string, unknown>): boolean => {
    const method = ACTIONS[action]
    if (!method) return false
    if (!this.online) return false
    this.socket
      .sendCmd(method, payload)
      .then((value) => {
        const reply = asObject(value)
        this.receiptValue = asObject(reply?.receipt) ?? reply
        this.actionError = null
        this.notify()
      })
      .catch((err: unknown) => {
        // 桥没回执 / 桥拒绝：如实记下来给页面读（急停没停成不能显示成成功）
        this.actionError = err instanceof Error ? err.message : String(err)
        this.notify()
      })
    return true
  }

  /**
   * 列出**桥那台机器**上可能是机械臂的硬件口。
   *
   * 为什么不自己列：默认同机、允许跨机（桥的设计文档决策 4）。桥在另一台机器上时，
   * 本机枚举出来的口与真正插着臂的那台毫无关系 —— 列得越多，越容易挑一个"本机看着对、
   * 现场其实不存在"的名字。
   */
  listPorts = async (): Promise<Json | null> =>
    asObject(await this.socket.sendCmd('vr.list_ports'))

  /**
   * 确认「哪条串口接在哪条臂、夹爪在哪个 CAN 口」—— 桥负责落盘并当场生效。
   *
   * 两张表都是**部分更新**：只放这次改动过的那几条臂。
   *
   * 与 `sendAction` 的差别：这里**把 promise 交回调用方**。那张卡要显示桥拒绝的原话
   * （同一个口给了两条臂、跟随服务还在跑、命令是自定义的…），而"最近一次回执"是给
   * 三个开关按钮共用的槽位，卡片读它会串台。
   */
  setArmDevices = async (
    devices: Record<string, string>,
    grippers: Record<string, string> = {},
  ): Promise<Json | null> =>
    asObject(await this.socket.sendCmd('vr.set_arm_devices', { devices, grippers }))

  /** 最近一次拉到的配置面（没拉过 / 断线之后是 null）。 */
  get config(): VrConfigSchema | null {
    return this.configValue as VrConfigSchema | null
  }

  /**
   * 问桥要一份配置面（能改哪些键、各自什么取值、改完怎么生效、不给改的为什么）。
   *
   * **按需拉**：它只在面板挂载、以及每次改完之后需要刷新 —— 是静态数据，不是状态流。
   * 桥没回执时抛（与 `setArmDevices` 一样把 promise 交回调用方，卡片要显示原话）。
   */
  loadConfig = async (): Promise<VrConfigSchema | null> => {
    // ⚠ 回执是**包在 `v.receipt` 里**的（`sendCmd` 解出来的是 `v`，不是 receipt 本身）——
    //   与 `setArmDevices` 那条路同一个形状，那边由 `asReceipt` 拆。这里直接读
    //   `reply.result` 会永远是 undefined，而症状是"横带整条不出现"，不报错。
    const value = asObject(await this.socket.sendCmd('vr.get_config'))
    const receipt = asObject(value?.receipt)
    this.configValue = asObject(receipt?.result) ?? null
    this.notify()
    return this.config as VrConfigSchema | null
  }

  /** 改配置。`patch` 按 `config.set` 的形状分组：`{"machine": {"real": false}}`。 */
  setConfig = async (patch: Record<string, unknown>): Promise<Json | null> =>
    asObject(await this.socket.sendCmd('vr.set_config', { config: patch }))

  /** 把这几项退回环境变量 / 出厂默认（清掉上位机写下的那一条覆盖）。 */
  resetConfig = async (paths: string[]): Promise<Json | null> =>
    asObject(await this.socket.sendCmd('vr.reset_config', { paths }))

  /**
   * 启动桥托管的进程（夹爪服务失败后的重试路径）。
   *
   * 把 promise 交回调用方：失败时卡片要显示桥/daemon 拒绝的原话，不挤进开关按钮共用的
   * `lastActionError` 槽位里。
   */
  startProcesses = async (processes: string[]): Promise<Json | null> =>
    asObject(await this.socket.sendCmd('vr.start_processes', { processes }))

  /** 显式释放桥持有的机械臂串口：交棒停遥操/持位/停进程，成功后不自动回收。 */
  releasePort = async (): Promise<VrReleaseResult | null> => {
    const reply = asObject(await this.socket.sendCmd('vr.release_port'))
    if (reply === null) return null
    return {
      released: reply.released === true,
      devices: Array.isArray(reply.devices)
        ? reply.devices.filter((d): d is string => typeof d === 'string')
        : [],
    }
  }

  private _applyDevice<T>(msg: Json, into: Map<string, T>) {
    const arm = typeof msg.arm === 'string' ? msg.arm : ''
    const state = asObject(msg.state)
    if (!arm || state === null) return
    into.set(arm, state as T)
    this.notifySoon()
  }

  private notify() {
    if (this.pendingNotify) {
      clearTimeout(this.pendingNotify)
      this.pendingNotify = null
    }
    this.lastNotifyAt = performance.now()
    for (const cb of this.listeners) cb()
  }

  /** 高频帧用：最多每 `NOTIFY_INTERVAL_MS` 惊动一次 React（值本身是每一帧都存）。 */
  private notifySoon() {
    const elapsed = performance.now() - this.lastNotifyAt
    if (elapsed >= NOTIFY_INTERVAL_MS) {
      this.notify()
      return
    }
    if (this.pendingNotify) return
    this.pendingNotify = setTimeout(() => {
      this.pendingNotify = null
      this.notify()
    }, NOTIFY_INTERVAL_MS - elapsed)
  }
}

export const vrBridge = new VrDaemonClient(armClient.socket)
