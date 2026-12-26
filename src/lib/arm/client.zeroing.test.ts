import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@/test/fakeWebSocket'

const { ArmClient } = await import('./client')

function connectedClient() {
  const client = new ArmClient()
  client.connect()
  const ws = FakeWebSocket.instances.at(-1)!
  ws.open()
  ws.receive({ t: 'hello', daemon: '0.1.0', sdk: '2.1.0' })
  ws.receive({ t: 'conn', status: 'connected', port: '/dev/ttyACM0', firmware: 'Litearm1.14.3-7J', n: 7, cart: true, error: null })
  return { client, ws }
}

describe('ArmClient zeroing state', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('applies zero_state frames in revision order and clears on link loss', () => {
    const { client, ws } = connectedClient()
    ws.receive({
      t: 'zero_state', rev: 2, active: true, phase: 'seeking', mode: 'auto',
      axis: 5, side: 1, index: 3, total: 7, axes: [7, 6, 5, 4, 3, 2, 1],
    })
    expect(client.zeroing.phase).toBe('seeking')
    expect(client.zeroing.axis).toBe(5)

    ws.receive({ t: 'zero_state', rev: 1, active: false, phase: 'idle' })
    expect(client.zeroing.phase).toBe('seeking')

    ws.drop()
    expect(client.zeroing).toMatchObject({ rev: 0, active: false, phase: 'idle' })
  })

  it('sends zeroing commands and applies the returned snapshot', async () => {
    const { client, ws } = connectedClient()
    const p = client.zeroAuto([7, 6], 0.5)
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'zero_auto', p: { axes: [7, 6], v_seek: 0.5 } })
    ws.receive({
      t: 'res', id: frame.id, ok: true,
      v: { rev: 4, active: true, phase: 'starting', mode: 'auto', axes: [7, 6], total: 2 },
    })
    await expect(p).resolves.toMatchObject({ phase: 'starting', total: 2 })

    const stop = client.zeroStop()
    const stopFrame = ws.lastFrame('cmd')!
    expect(stopFrame).toMatchObject({ m: 'zero_stop', p: {} })
    ws.receive({
      t: 'res', id: stopFrame.id, ok: true,
      v: { rev: 5, active: false, phase: 'idle' },
    })
    await expect(stop).resolves.toMatchObject({ active: false, rev: 5 })

    const manual = client.zeroManualStart(4, 0.5)
    const manualFrame = ws.lastFrame('cmd')!
    expect(manualFrame).toMatchObject({ m: 'zero_manual_start', p: { axis: 4, v_seek: 0.5 } })
    ws.receive({
      t: 'res', id: manualFrame.id, ok: true,
      v: { rev: 6, active: true, phase: 'manual', mode: 'manual', manualAxis: 4 },
    })
    await expect(manual).resolves.toMatchObject({ phase: 'manual' })

    const home = client.zeroHome(0.4)
    const homeFrame = ws.lastFrame('cmd')!
    expect(homeFrame).toMatchObject({ m: 'zero_home', p: { v_seek: 0.4 } })
    ws.receive({
      t: 'res', id: homeFrame.id, ok: true,
      v: { rev: 7, active: true, phase: 'homing', mode: 'home' },
    })
    await expect(home).resolves.toMatchObject({ mode: 'home' })
  })
})
