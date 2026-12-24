import { describe, expect, it, vi } from 'vitest'
import type { DaemonSocket } from '@/lib/arm/socket'
import { TeleopClient } from './teleopClient'

function fakeSocket() {
  const handlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>()
  const lifecycle = new Set<(s: string) => void>()
  const sendCmd = vi.fn(async () => ({ ok: true }))
  const socket = {
    onFrame: (tag: string, cb: (msg: Record<string, unknown>) => void) => {
      const set = handlers.get(tag) ?? new Set()
      set.add(cb)
      handlers.set(tag, set)
      return () => set.delete(cb)
    },
    onLifecycle: (cb: (s: string) => void) => {
      lifecycle.add(cb)
      return () => lifecycle.delete(cb)
    },
    sendCmd,
  } as unknown as DaemonSocket
  return {
    socket,
    sendCmd,
    emit: (tag: string, msg: Record<string, unknown>) => {
      for (const cb of handlers.get(tag) ?? []) cb(msg)
    },
    lifecycle: (s: string) => {
      for (const cb of lifecycle) cb(s)
    },
  }
}

const stateFrame = {
  t: 'teleop_state',
  fake: false,
  arm: { active: true, master: null, slave: null, error: null },
  gripper: { active: false, master: null, slave: null, error: null },
  ports: { arm: 17447, gripper: 17448 },
  logs: [],
}

describe('TeleopClient', () => {
  it('stores teleop_state and merges teleop_log without duplicates', () => {
    const fake = fakeSocket()
    const client = new TeleopClient(fake.socket)
    expect(client.status).toBeNull()

    fake.emit('teleop_state', {
      ...stateFrame,
      logs: [{ t: 'teleop_log', worker: 'master', level: 'INFO', text: 'hello', ts: 1 }],
    })
    expect(client.status?.arm.active).toBe(true)
    expect(client.status?.fake).toBe(false)
    expect(client.status?.logs.map((l) => l.text)).toEqual(['hello'])
    const firstLogs = client.status?.logs
    // useSyncExternalStore 靠引用比较：没变化时 getter 必须返回同一份快照。
    const settled = client.status
    expect(client.status).toBe(settled)

    fake.emit('teleop_log', { t: 'teleop_log', worker: 'master', level: 'INFO', text: 'hello', ts: 1 })
    expect(client.status).toBe(settled)
    fake.emit('teleop_log', { t: 'teleop_log', worker: 'master', level: 'WARN', text: 'watch out', ts: 2 })
    expect(client.status?.logs.map((l) => l.text)).toEqual(['hello', 'watch out'])
    // logs 必须是新数组引用，不能原地 mutate —— 否则 useMemo 按引用比较看不到更新。
    expect(client.status?.logs).not.toBe(firstLogs)
    expect(client.status).not.toBe(settled)
    const withLog = client.status
    expect(client.status).toBe(withLog)
  })

  it('clears stale status when the socket leaves and sends commands with the right names/timeouts', async () => {
    const fake = fakeSocket()
    const client = new TeleopClient(fake.socket)
    fake.emit('teleop_state', stateFrame)
    fake.lifecycle('disconnected')
    expect(client.status).toBeNull()

    await client.startArm({ confirm: true })
    expect(fake.sendCmd).toHaveBeenCalledWith('teleop.start_arm', { confirm: true }, 120_000)
    await client.estop()
    expect(fake.sendCmd).toHaveBeenLastCalledWith('teleop.estop', {}, 30_000)
  })
})
