import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@/test/fakeWebSocket'
import { REQUEST_TIMEOUT_MS } from './socket'
import {
  normalizeTrajectoryRecordProgress,
  normalizeTrajectoryRecordResult,
  normalizeTrajectoryReplayProgress,
  normalizeTrajectoryReplayResult,
  TRAJECTORY_RECORD_TIMEOUT_MS,
  trajectoryReplayTimeoutMs,
  type TrajectoryReplaySample,
} from './client'

const { ArmClient } = await import('./client')

function connectedClient() {
  const client = new ArmClient()
  client.connect()
  const ws = FakeWebSocket.instances.at(-1)!
  ws.open()
  ws.receive({ t: 'hello', daemon: '0.1.0', sdk: '2.1.0' })
  ws.receive({ t: 'conn', status: 'connected', port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J', n: 7, cart: true, error: null })
  return { client, ws }
}

function samples(durationS = 10): TrajectoryReplaySample[] {
  return [
    { t: 0, q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
    { t: durationS, q: [0.1, 0, 0, 0, 0, 0, 0], dq: [0.01, 0, 0, 0, 0, 0, 0] },
  ]
}

describe('trajectoryReplayTimeoutMs', () => {
  it('adds 75s headroom to the scaled recorded duration', () => {
    expect(trajectoryReplayTimeoutMs(samples(10), 1)).toBe(85_000)
    expect(trajectoryReplayTimeoutMs(samples(10), 0.75)).toBe(88_333)
    expect(trajectoryReplayTimeoutMs(samples(10), 0.5)).toBe(95_000)
  })

  it('falls back to the default request timeout for empty or invalid input', () => {
    expect(trajectoryReplayTimeoutMs([], 1)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs(null, 1)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs([{ t: Number.NaN }], 1)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs([{ t: 1 }, { t: 0 }], 1)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs(samples(10), 0)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs(samples(10), -1)).toBe(REQUEST_TIMEOUT_MS)
    expect(trajectoryReplayTimeoutMs(samples(10), Number.NaN)).toBe(REQUEST_TIMEOUT_MS)
  })

  it('adds a per-event wait budget for gripper events', () => {
    const events = [
      { sampleIndex: 0, action: 'grasp', forceN: 20 },
      { sampleIndex: 1, action: 'release' },
    ]
    // 10s / 1 + 75s + 2 * (60s + 10s) = 225s
    expect(trajectoryReplayTimeoutMs(samples(10), 1, events)).toBe(225_000)
    expect(trajectoryReplayTimeoutMs(samples(10), 1, [])).toBe(85_000)
    expect(trajectoryReplayTimeoutMs(samples(10), 1, 'nope')).toBe(85_000)
  })
})

describe('trajectory progress/result normalizers', () => {
  it('normalizes valid progress and defaults unknown phases to stream', () => {
    expect(
      normalizeTrajectoryReplayProgress({
        phase: 'hold',
        current: 3,
        total: 5,
        elapsedMs: 1_200,
        durationMs: 2_000,
      }),
    ).toEqual({ phase: 'hold', current: 3, total: 5, elapsedMs: 1_200, durationMs: 2_000 })
    expect(normalizeTrajectoryReplayProgress({ phase: 'weird' })).toEqual({
      phase: 'stream',
      current: 0,
      total: 0,
      elapsedMs: 0,
      durationMs: 0,
    })
    expect(normalizeTrajectoryReplayProgress(null)).toEqual({
      phase: 'stream',
      current: 0,
      total: 0,
      elapsedMs: 0,
      durationMs: 0,
    })
    expect(normalizeTrajectoryReplayProgress({ current: Number.POSITIVE_INFINITY })).toMatchObject({
      current: 0,
    })
    expect(
      normalizeTrajectoryReplayProgress({
        phase: 'gripper',
        current: 12,
        total: 40,
        elapsedMs: 1_100,
        durationMs: 4_000,
        eventIndex: 2,
        eventTotal: 3,
        eventAction: 'grasp',
        eventForceN: 20,
      }),
    ).toEqual({
      phase: 'gripper',
      current: 12,
      total: 40,
      elapsedMs: 1_100,
      durationMs: 4_000,
      eventIndex: 2,
      eventTotal: 3,
      eventAction: 'grasp',
      eventForceN: 20,
    })
    expect(
      normalizeTrajectoryReplayProgress({
        phase: 'gripper',
        eventAction: 'release',
        eventForceN: Number.NaN,
        eventIndex: '2',
      }),
    ).toEqual({
      phase: 'gripper',
      current: 0,
      total: 0,
      elapsedMs: 0,
      durationMs: 0,
      eventAction: 'release',
    })
  })

  it('normalizes record progress and results defensively', () => {
    expect(normalizeTrajectoryRecordProgress({ count: 12, elapsedMs: 340 })).toEqual({
      count: 12,
      elapsedMs: 340,
    })
    expect(normalizeTrajectoryRecordProgress({ count: '12', elapsedMs: Infinity })).toEqual({
      count: 0,
      elapsedMs: 0,
    })
    expect(normalizeTrajectoryRecordProgress(null)).toEqual({ count: 0, elapsedMs: 0 })

    const good = samples(1)
    expect(normalizeTrajectoryRecordResult({ samples: good, durationMs: 1000 })).toEqual({
      samples: good,
      count: 2,
      durationMs: 1000,
    })
    expect(
      normalizeTrajectoryRecordResult({
        samples: [
          good[0],
          { t: Number.NaN, q: [0], dq: [0] },
          { t: 1, q: [0, 1], dq: [0] },
          { t: 2, q: [0], dq: [0] },
          null,
        ],
      }),
    ).toEqual({
      samples: [good[0], { t: 2, q: [0], dq: [0] }],
      count: 2,
      durationMs: 0,
    })
    expect(normalizeTrajectoryRecordResult(null)).toEqual({ samples: [], count: 0, durationMs: 0 })
  })

  it('normalizes replay results defensively', () => {
    expect(
      normalizeTrajectoryReplayResult({
        frames: 120,
        lateTicks: 2,
        elapsedMs: 4_000,
        interrupted: true,
        total: 80,
      }),
    ).toEqual({ frames: 120, lateTicks: 2, elapsedMs: 4_000, interrupted: true, total: 80 })
    expect(normalizeTrajectoryReplayResult({ frames: '120', interrupted: 1 })).toEqual({
      frames: 0,
      lateTicks: 0,
      elapsedMs: 0,
      interrupted: false,
      total: 0,
    })
    expect(normalizeTrajectoryReplayResult(null)).toEqual({
      frames: 0,
      lateTicks: 0,
      elapsedMs: 0,
      interrupted: false,
      total: 0,
    })
    expect(
      normalizeTrajectoryReplayResult({
        frames: 1,
        lateTicks: 0,
        elapsedMs: 1,
        interrupted: true,
        total: 2,
        gripperStopped: true,
      }),
    ).toEqual({
      frames: 1,
      lateTicks: 0,
      elapsedMs: 1,
      interrupted: true,
      total: 2,
      gripperStopped: true,
    })
  })
})

describe('ArmClient trajectory replay commands', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sends samples and speed, guards motion, and normalizes the reply', async () => {
    const { client, ws } = connectedClient()
    const payload = samples(2)
    const inFlight = client.trajectoryReplay(payload, 0.5)

    expect(client.motionBusy).toBe(true)
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({
      m: 'trajectory_replay',
      p: { samples: payload, speed: 0.5 },
    })

    // 普通运动在回放 RPC 在途时被本地互斥挡住。
    await expect(client.movej([0.1])).rejects.toThrow()

    ws.receive({
      t: 'res',
      id: frame.id,
      ok: true,
      v: { frames: 200, lateTicks: 3, elapsedMs: 1_900, interrupted: false, total: 101 },
    })
    await expect(inFlight).resolves.toEqual({
      frames: 200,
      lateTicks: 3,
      elapsedMs: 1_900,
      interrupted: false,
      total: 101,
    })
    expect(client.motionBusy).toBe(false)
  })

  it('sends gripper events and uses the event-extended timeout', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    const events = [
      { sampleIndex: 0, action: 'grasp' as const, forceN: 20 },
      { sampleIndex: 1, action: 'release' as const },
    ]
    const inFlight = client.trajectoryReplay(samples(10), 1, events)
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({
      m: 'trajectory_replay',
      p: { samples: samples(10), speed: 1, events },
    })
    const outcome = inFlight.then(() => 'ok', (e: unknown) => e)
    let done = false
    void outcome.then(() => {
      done = true
    })
    // 10s + 75s + 2 * 70s = 225s.
    await vi.advanceTimersByTimeAsync(224_999)
    await Promise.resolve()
    expect(done).toBe(false)
    ws.receive({
      t: 'res',
      id: frame.id,
      ok: true,
      v: { frames: 1, lateTicks: 0, elapsedMs: 1, interrupted: false, total: 2 },
    })
    await expect(inFlight).resolves.toMatchObject({ interrupted: false })
  })

  it('defaults speed to 1 and surfaces structured TrajectoryReplayError fields', async () => {
    const { client, ws } = connectedClient()
    const inFlight = client.trajectoryReplay(samples(1))
    const frame = ws.lastFrame('cmd')!
    expect(frame.p).toMatchObject({ speed: 1 })
    expect(client.motionBusy).toBe(true)

    ws.receive({
      t: 'res',
      id: frame.id,
      ok: false,
      err: {
        kind: 'TrajectoryReplayError',
        msg: '流式回放失败',
        stage: 'stream',
        sampleIndex: 10,
        sampleTotal: 50,
        elapsedMs: 1_000,
        causeKind: 'MotionTimeoutError',
        causeMsg: '未到位',
      },
    })
    const err = await inFlight.then(() => null, (e) => e)
    expect(err).toBeTruthy()
    expect(err.err).toMatchObject({
      kind: 'TrajectoryReplayError',
      stage: 'stream',
      sampleIndex: 10,
      sampleTotal: 50,
      causeKind: 'MotionTimeoutError',
    })
    expect(client.motionBusy).toBe(false)
  })

  it('uses the computed timeout for long replays', async () => {
    vi.useFakeTimers()
    const { client } = connectedClient()
    const inFlight = client.trajectoryReplay(samples(10), 0.5)
    const outcome = inFlight.then(() => 'ok', (e: unknown) => e)
    let done = false
    void outcome.then(() => {
      done = true
    })

    // 10s / 0.5 + 75s = 95s；94.999s 时还没超时。
    await vi.advanceTimersByTimeAsync(94_999)
    await Promise.resolve()
    expect(done).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    const err = await outcome
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('95')
    expect(client.motionBusy).toBe(false)
  })

  it('trajectoryStop bypasses the motion mutex while replay is in flight', async () => {
    const { client, ws } = connectedClient()
    const replay = client.trajectoryReplay(samples(10), 1)
    const replayFrame = ws.lastFrame('cmd')!
    expect(client.motionBusy).toBe(true)

    const stop = client.trajectoryStop()
    const stopFrame = ws.lastFrame('cmd')!
    expect(stopFrame).toMatchObject({ m: 'trajectory_stop', p: {} })
    expect(stopFrame.id).not.toBe(replayFrame.id)

    ws.receive({ t: 'res', id: stopFrame.id, ok: true, v: { stopped: true } })
    await expect(stop).resolves.toEqual({ stopped: true })
    // 回放 RPC 仍在途，互斥位还归它。
    expect(client.motionBusy).toBe(true)

    ws.receive({
      t: 'res',
      id: replayFrame.id,
      ok: true,
      v: { frames: 100, lateTicks: 0, elapsedMs: 500, interrupted: true, total: 2 },
    })
    await expect(replay).resolves.toMatchObject({ interrupted: true })
    expect(client.motionBusy).toBe(false)
  })

  it('normalizes trajectoryStop replies', async () => {
    const { client, ws } = connectedClient()
    const stop = client.trajectoryStop()
    const frame = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame.id, ok: true, v: { stopped: 1 } })
    await expect(stop).resolves.toEqual({ stopped: false })

    const stop2 = client.trajectoryStop()
    const frame2 = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame2.id, ok: true, v: null })
    await expect(stop2).resolves.toEqual({ stopped: false })

    const stop3 = client.trajectoryStop()
    const frame3 = ws.lastFrame('cmd')!
    ws.receive({
      t: 'res',
      id: frame3.id,
      ok: true,
      v: { stopped: true, gripperStopped: true },
    })
    await expect(stop3).resolves.toEqual({ stopped: true, gripperStopped: true })
  })

  it('records through the daemon without the motion mutex and stops via takeover', async () => {
    const { client, ws } = connectedClient()
    const recording = client.trajectoryRecord()
    const recordFrame = ws.lastFrame('cmd')!
    expect(recordFrame).toMatchObject({ m: 'trajectory_record', p: {} })
    // 录制不占运动互斥位 (零重力下由 daemon 侧独占准入)。
    expect(client.motionBusy).toBe(false)

    const stop = client.trajectoryRecordStop()
    const stopFrame = ws.lastFrame('cmd')!
    expect(stopFrame).toMatchObject({ m: 'trajectory_record_stop', p: {} })
    expect(stopFrame.id).not.toBe(recordFrame.id)
    ws.receive({ t: 'res', id: stopFrame.id, ok: true, v: { stopped: true } })
    await expect(stop).resolves.toEqual({ stopped: true })

    const good = samples(1)
    ws.receive({
      t: 'res',
      id: recordFrame.id,
      ok: true,
      v: { samples: good, count: 2, durationMs: 1000 },
    })
    await expect(recording).resolves.toEqual({ samples: good, count: 2, durationMs: 1000 })
  })

  it('uses the fixed 660s timeout for trajectory_record', async () => {
    vi.useFakeTimers()
    const { client } = connectedClient()
    const recording = client.trajectoryRecord()
    const outcome = recording.then(() => 'ok', (e: unknown) => e)
    let done = false
    void outcome.then(() => {
      done = true
    })

    await vi.advanceTimersByTimeAsync(TRAJECTORY_RECORD_TIMEOUT_MS - 1)
    await Promise.resolve()
    expect(done).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    const err = await outcome
    expect(err).toBeInstanceOf(Error)
  })

  it('broadcasts normalized trajectory_record_progress frames to subscribers', () => {
    const { client, ws } = connectedClient()
    const seen: unknown[] = []
    const off = client.onTrajectoryRecordProgress((p) => seen.push(p))

    ws.receive({ t: 'trajectory_record_progress', count: 5, elapsedMs: 40 })
    expect(seen).toEqual([{ count: 5, elapsedMs: 40 }])
    ws.receive({ t: 'trajectory_record_progress', count: 'x' })
    expect(seen[1]).toEqual({ count: 0, elapsedMs: 0 })

    off()
    ws.receive({ t: 'trajectory_record_progress', count: 9, elapsedMs: 80 })
    expect(seen).toHaveLength(2)
  })

  it('broadcasts normalized trajectory_progress frames to subscribers', () => {
    const { client, ws } = connectedClient()
    const seen: unknown[] = []
    const off = client.onTrajectoryProgress((p) => seen.push(p))

    ws.receive({
      t: 'trajectory_progress',
      phase: 'stream',
      current: 4,
      total: 10,
      elapsedMs: 900,
      durationMs: 2_000,
    })
    expect(seen).toEqual([
      { phase: 'stream', current: 4, total: 10, elapsedMs: 900, durationMs: 2_000 },
    ])

    ws.receive({ t: 'trajectory_progress', phase: 'bogus', current: 'x' })
    expect(seen[1]).toEqual({
      phase: 'stream',
      current: 0,
      total: 0,
      elapsedMs: 0,
      durationMs: 0,
    })

    off()
    ws.receive({ t: 'trajectory_progress', phase: 'hold', current: 10, total: 10 })
    expect(seen).toHaveLength(2)
  })
})
