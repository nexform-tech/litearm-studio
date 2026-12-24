import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@/test/fakeWebSocket'
import { ArmClient } from './client'

function connectedClient() {
  const client = new ArmClient()
  client.connect()
  const ws = FakeWebSocket.instances.at(-1)!
  ws.open()
  ws.receive({ t: 'hello', daemon: '0.1.0', sdk: '2.5.0' })
  ws.receive({
    t: 'conn', status: 'connected', port: '/dev/ttyACM0',
    firmware: 'Litearm1.14.3-7J', n: 7, cart: true, error: null,
  })
  return { client, ws }
}

async function sendAndResolve<T>(
  ws: FakeWebSocket,
  method: string,
  invoke: () => Promise<T>,
  value: unknown,
): Promise<{ payload: Record<string, unknown> | undefined; result: T }> {
  const promise = invoke()
  const frame = ws.lastFrame('cmd')
  expect(frame?.m).toBe(method)
  ws.receive({ t: 'res', id: frame?.id, ok: true, v: value })
  const result = await promise
  return { payload: frame?.p as Record<string, unknown> | undefined, result }
}

describe('ArmClient tuning RPCs', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends catalog/snapshot/export commands', async () => {
    const { client, ws } = connectedClient()
    const cat = await sendAndResolve(ws, 'tuning_catalog', () => client.tuningCatalog(), { joints: [] })
    expect(cat.result).toEqual({ joints: [] })
    const snap = await sendAndResolve(ws, 'tuning_snapshot', () => client.tuningSnapshot(), { readableJoints: 7 })
    expect(snap.result).toEqual({ readableJoints: 7 })
    const exp = await sendAndResolve(ws, 'tuning_export', () => client.tuningExport(), { yaml: 'x', filename: 'a.yaml' })
    expect(exp.result.yaml).toBe('x')
  })

  it('sends individual write payloads with the daemon field names', async () => {
    const { client, ws } = connectedClient()
    const vec = await sendAndResolve(ws, 'set_ff_vec', () => client.setFfVec(9, [1, 2, 3, 4, 5, 6, 7]), null)
    expect(vec.payload).toEqual({ item: 9, values: [1, 2, 3, 4, 5, 6, 7] })
    const scalar = await sendAndResolve(ws, 'set_ff_scalar', () => client.setFfScalar(34, 0, 100), null)
    expect(scalar.payload).toEqual({ item: 34, sub: 0, value: 100 })
    const mask = await sendAndResolve(ws, 'set_ff_mask', () => client.setFfMask(447), null)
    expect(mask.payload).toEqual({ mask: 447 })
    const motion = await sendAndResolve(
      ws, 'set_joint_motion', () => client.setJointMotion(1, 2, 3, 12, 100), null,
    )
    expect(motion.payload).toEqual({
      idx: 1, speed_limit: 2, vel_max: 3, acc_max: 12, jerk: 100,
    })
  })

  it('passes flash and asymmetry confirmation flags through', async () => {
    const { client, ws } = connectedClient()
    const snapshot = { joints: [], global: {} }
    const apply = await sendAndResolve(
      ws, 'tuning_apply_snapshot', () => client.tuningApplySnapshot(snapshot, true), {},
    )
    expect(apply.payload).toEqual({ snapshot, flashSave: true })
    const preset = await sendAndResolve(
      ws, 'tuning_preset_preview', () => client.tuningPresetPreview('/tmp/p.yaml'), { diffs: [] },
    )
    expect(preset.payload).toEqual({ path: '/tmp/p.yaml' })
    const hyyPreview = await sendAndResolve(
      ws, 'tuning_hyy_preview', () => client.tuningHyyPreview('/tmp/DeviceConfig.yaml'), {},
    )
    expect(hyyPreview.payload).toEqual({ path: '/tmp/DeviceConfig.yaml' })
    const hyyApply = await sendAndResolve(
      ws, 'tuning_hyy_apply',
      () => client.tuningHyyApply('/tmp/DeviceConfig.yaml', true, true), {},
    )
    expect(hyyApply.payload).toEqual({
      path: '/tmp/DeviceConfig.yaml', flashSave: true, confirmAsymmetry: true,
    })
  })
})
