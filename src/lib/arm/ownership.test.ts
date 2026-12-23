import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@/test/fakeWebSocket'

const { ArmClient, manualMayOwnArm, OWNERSHIP_HANDSHAKE_WAIT_MS } = await import('./client')

const heldByVr = {
  t: 'ownership',
  revision: 1,
  devices: [{
    id: 'arm:3244386E3233', kind: 'arm', label: '3244386E3233',
    owner: 'vr', ownerLabel: 'VR', mode: 'exclusive', since: 1, abnormal: null,
  }],
}

describe('device ownership on the arm client (issue #334)', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('auto-connect waits for the ownership frame and connects only when the arm is free', () => {
    const client = new ArmClient()
    client.connectAuto()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    // 握手帧还没到: 不抢串口。
    expect(ws.lastFrame('connect')).toBeUndefined()

    ws.receive({ t: 'ownership', devices: [], revision: 0 })
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect' })
    expect(client.ownership?.devices).toEqual([])
  })

  it('auto-connect does not connect when another owner holds the arm', () => {
    const client = new ArmClient()
    client.connectAuto()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    ws.receive(heldByVr)
    expect(ws.lastFrame('connect')).toBeUndefined()
    expect(client.status).toBe('disconnected')
    expect(manualMayOwnArm(client.ownership)).toBe(false)
    expect(client.ownership?.devices[0].owner).toBe('vr')
  })

  it('auto-connect falls back to the old behaviour when an older daemon sends no ownership frame', () => {
    vi.useFakeTimers()
    const client = new ArmClient()
    client.connectAuto()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    expect(ws.lastFrame('connect')).toBeUndefined()
    vi.advanceTimersByTime(OWNERSHIP_HANDSHAKE_WAIT_MS)
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect' })
  })

  it('surfaces an ownership conflict from connect and sends takeover only when asked', async () => {
    const client = new ArmClient()
    client.connect()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    ws.receive(heldByVr)
    const first = ws.lastFrame('connect')!
    ws.receive({
      t: 'res', id: first.id, ok: false,
      err: {
        kind: 'OwnershipConflict',
        msg: '设备正由VR占用 —— 需要显式接管',
        device: { id: 'arm:3244386E3233', kind: 'arm', label: '3244386E3233' },
        holder: { owner: 'vr', label: 'VR', abnormal: null },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.connectError).toBeTruthy()
    expect(client.connectConflict?.holder?.owner).toBe('vr')

    client.connect(undefined, { takeover: true })
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect', takeover: true })
    const taken = ws.lastFrame('connect')!
    ws.receive({ t: 'res', id: taken.id, ok: true, v: { started: true } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.connectConflict).toBeNull()
  })

  it('clears the ownership conflict when the holder releases the arm', async () => {
    const client = new ArmClient()
    client.connect()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    ws.receive(heldByVr)
    const frame = ws.lastFrame('connect')!
    ws.receive({
      t: 'res', id: frame.id, ok: false,
      err: {
        kind: 'OwnershipConflict',
        msg: '设备正由VR占用',
        device: { id: 'arm:3244386E3233', kind: 'arm' },
        holder: { owner: 'vr', label: 'VR', abnormal: null },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.connectConflict?.holder?.owner).toBe('vr')
    // 占用方释放后, 快照不再冲突 ⇒ 旧告警 / 接管按钮必须跟着消失。
    ws.receive({
      t: 'ownership', revision: 2,
      devices: [{ ...heldByVr.devices[0], owner: null, ownerLabel: undefined }],
    })
    expect(client.connectConflict).toBeNull()
    expect(client.connectError).toBeNull()
  })

  it('notifies ownership subscribers when the snapshot changes', () => {
    const client = new ArmClient()
    const seen: Array<string | null> = []
    client.subscribeOwnership(() => seen.push(client.ownership?.devices[0]?.owner ?? null))
    client.connect()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    ws.receive({ t: 'ownership', devices: [], revision: 0 })
    ws.receive(heldByVr)
    expect(seen).toContain('vr')
  })
})
