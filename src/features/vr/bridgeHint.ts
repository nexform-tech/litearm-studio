import type { VrBridgeStatus } from './vrTypes'

/**
 * "桥不在线"时给操作员的下一步（issue #14）。
 *
 * daemon 在 `vr_conn.bridge` 里报本次启动桥的结局（`BridgeStatus`），这里只做纯映射：
 * `messageKey` 是 `vr:link.*` 下的文案键，`commands` 是可以照抄的命令。页面不自己
 * 猜原因 —— "没装"和"起失败"对操作员是两件完全不同的事。
 */

/** 桥的用户级 systemd 单元；两种装法都叫这个名字。 */
export const BRIDGE_START_COMMAND = 'systemctl --user start litearm-vr-bridge'
export const BRIDGE_STATUS_COMMAND = 'systemctl --user status litearm-vr-bridge'
export const BRIDGE_LOG_COMMAND = 'journalctl --user -u litearm-vr-bridge -n 50 --no-pager'
/** 受管进程（teleop / follow）自己的日志，桥那边按进程落盘。 */
export const BRIDGE_LOG_DIR = '~/.local/state/litearm-vr-bridge/logs/'

export type BridgeHint = {
  /** `vr:link` 下的文案键（页面用 `t('link.' + messageKey)` 取）。 */
  messageKey: string
  /** 可以照抄的命令；为空 = 这个状态没有本机命令可给（远端桥 / 串口已占用）。 */
  commands: string[]
  /** 远端桥的端点，供文案插值。 */
  endpoint?: string
  /** 桥的 WebSocket 端口，供文案与排查命令插值。 */
  port?: number
}

/**
 * 结局 → 提示。`fake` / `vr_disabled` 返回 `null`：那两种情况下"桥不在线"是配置的
 * 结果，不是要修的故障，给命令只会误导。
 */
export function bridgeHintOf(status: VrBridgeStatus | null): BridgeHint | null {
  const state = status?.state ?? ''
  // 命令式启动给了明确的命令；systemd 装法用默认单元名。
  const start = status?.command || BRIDGE_START_COMMAND

  switch (state) {
    case 'fake':
    case 'vr_disabled':
      return null
    case 'not_installed':
      return {
        messageKey: 'bridgeHintNotInstalled',
        commands: [start, BRIDGE_LOG_COMMAND],
      }
    case 'start_failed':
      return {
        messageKey: 'bridgeHintStartFailed',
        commands: [start, BRIDGE_LOG_COMMAND],
      }
    case 'ready_timeout':
      return {
        messageKey: 'bridgeHintReadyTimeout',
        commands: [BRIDGE_STATUS_COMMAND, BRIDGE_LOG_COMMAND],
      }
    case 'not_managed':
      return {
        messageKey: 'bridgeHintNotManaged',
        commands: [start, BRIDGE_LOG_COMMAND],
      }
    case 'remote':
      return {
        messageKey: 'bridgeHintRemote',
        commands: [],
        endpoint: status?.endpoint ?? '',
      }
    case 'console_owns_serial':
      return {
        messageKey: 'bridgeHintConsoleOwnsSerial',
        commands: [],
      }
    case 'reused':
      // 启动前就在跑的桥（systemd 常驻或别人起的）：不是"本程序拉起过"，
      // 文案不能说成我们起的。
      return {
        messageKey: 'bridgeHintReused',
        commands: [BRIDGE_STATUS_COMMAND, BRIDGE_LOG_COMMAND],
      }
    case 'adopted':
      // 上一次会话拉起、这次被接管：同样是"本程序起过、现在却不可达"。
      return {
        messageKey: 'bridgeHintLost',
        commands: [BRIDGE_STATUS_COMMAND, BRIDGE_LOG_COMMAND],
      }
    case 'port_occupied': {
      // 端口被单元之外的进程占着：不要再给"启动单元"那条命令 —— 它只会继续
      // EADDRINUSE 崩溃重启。先让操作员看清是谁占着端口。
      const port = status?.port ?? 8765
      return {
        messageKey: 'bridgeHintPortOccupied',
        commands: [`ss -ltnp 'sport = :${port}'`],
        port,
      }
    }
    case 'ready':
      // 本进程确实把它拉起来过，现在却不可达：查服务与日志。
      return {
        messageKey: 'bridgeHintLost',
        commands: [BRIDGE_STATUS_COMMAND, BRIDGE_LOG_COMMAND],
      }
    case 'unknown':
    case '':
    default:
      return {
        messageKey: 'bridgeHintGeneric',
        commands: [start, BRIDGE_LOG_COMMAND],
      }
  }
}
