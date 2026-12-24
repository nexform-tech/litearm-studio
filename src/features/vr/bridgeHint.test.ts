import { describe, expect, it } from 'vitest'
import { BRIDGE_LOG_COMMAND, BRIDGE_START_COMMAND, bridgeHintOf } from './bridgeHint'
import type { VrBridgeStatus } from './vrTypes'

function status(state: string, extra: Partial<VrBridgeStatus> = {}): VrBridgeStatus {
  return { state, mode: '', port: null, command: null, endpoint: null, ...extra }
}

describe('bridgeHintOf', () => {
  it('没装：说清装包，并给出启桥与日志命令', () => {
    const hint = bridgeHintOf(status('not_installed'))
    expect(hint?.messageKey).toBe('bridgeHintNotInstalled')
    expect(hint?.commands).toEqual([BRIDGE_START_COMMAND, BRIDGE_LOG_COMMAND])
  })

  it('起失败 / 等超时 / 之前拉起过：是几种不同的下一步', () => {
    expect(bridgeHintOf(status('start_failed'))?.messageKey).toBe('bridgeHintStartFailed')
    expect(bridgeHintOf(status('ready_timeout'))?.messageKey).toBe('bridgeHintReadyTimeout')
    expect(bridgeHintOf(status('ready'))?.messageKey).toBe('bridgeHintLost')
    // 上一次会话拉起、这次接管的桥：同样是"本程序起过、现在连不上"
    expect(bridgeHintOf(status('adopted'))?.messageKey).toBe('bridgeHintLost')
    // 复用别处已经在跑的桥：不能说成"本程序之前拉起过"
    expect(bridgeHintOf(status('reused'))?.messageKey).toBe('bridgeHintReused')
  })

  it('端口被单元之外的进程占用：不给"启动单元"那条只会继续崩溃循环的命令', () => {
    const hint = bridgeHintOf(status('port_occupied', { port: 8765 }))
    expect(hint?.messageKey).toBe('bridgeHintPortOccupied')
    expect(hint?.port).toBe(8765)
    // 只说清楚谁占着端口；不能再让操作员去 start 那个单元
    expect(hint?.commands).toEqual(["ss -ltnp 'sport = :8765'"])
    expect(hint?.commands.join(' ')).not.toContain('systemctl')
  })

  it('命令式启动：用配置的那条命令，不硬编码 systemd', () => {
    const hint = bridgeHintOf(
      status('not_installed', { command: 'litearm-vr-bridge --ctl up' }),
    )
    expect(hint?.commands[0]).toBe('litearm-vr-bridge --ctl up')
  })

  it('远端桥：给端点，不给本机命令', () => {
    const hint = bridgeHintOf(status('remote', { endpoint: 'tcp/192.168.31.20:7447' }))
    expect(hint?.messageKey).toBe('bridgeHintRemote')
    expect(hint?.endpoint).toBe('tcp/192.168.31.20:7447')
    expect(hint?.commands).toEqual([])
  })

  it('串口被控制台占用：不给命令，让操作员去掉 --port', () => {
    const hint = bridgeHintOf(status('console_owns_serial'))
    expect(hint?.messageKey).toBe('bridgeHintConsoleOwnsSerial')
    expect(hint?.commands).toEqual([])
  })

  it('fake / --no-vr：桥不在线是配置的结果，不吓人', () => {
    expect(bridgeHintOf(status('fake'))).toBeNull()
    expect(bridgeHintOf(status('vr_disabled'))).toBeNull()
  })

  it('旧 daemon 没发 bridge：退回通用提示', () => {
    expect(bridgeHintOf(null)?.messageKey).toBe('bridgeHintGeneric')
    expect(bridgeHintOf(status('unknown'))?.messageKey).toBe('bridgeHintGeneric')
  })
})
