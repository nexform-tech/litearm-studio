import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import {
  formatDuration,
  formatTimestamp,
  TRAJECTORY_EDITOR_PAGE_SIZE,
  TRAJECTORY_STORAGE_KEY,
  type Trajectory,
  type TrajectorySample,
} from './trajectory'
import type {
  TrajectoryRecordProgress,
  TrajectoryRecordResult,
  TrajectoryReplayProgress,
  TrajectoryReplayResult,
} from '@/lib/arm'

const mocks = vi.hoisted(() => ({
  state: { q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] } as {
    q: number[]
    dq?: number[]
  },
  listeners: [] as Array<() => void>,
  progressListeners: [] as Array<(p: TrajectoryReplayProgress) => void>,
  recordProgressListeners: [] as Array<(p: TrajectoryRecordProgress) => void>,
  trajectoryReplay: vi.fn(),
  trajectoryStop: vi.fn(),
  trajectoryRecord: vi.fn(),
  trajectoryRecordStop: vi.fn(),
  enterZeroGravity: vi.fn(),
  exitZeroGravity: vi.fn(),
  loadDaemon: vi.fn(),
  saveDaemon: vi.fn(),
  gripperAvailable: true as boolean | null,
  gripperStatus: 'disconnected' as string,
  gripperState: null as Record<string, unknown> | null,
  setZeroGravity: vi.fn(),
}))

vi.mock('@/lib/arm/gripperClient', () => ({
  gripperClient: { setZeroGravity: mocks.setZeroGravity },
}))

vi.mock('@/lib/arm/useGripper', () => ({
  useGripperConnection: () => ({
    conn: null,
    status: mocks.gripperStatus,
    present: mocks.gripperAvailable !== false,
    available: mocks.gripperAvailable,
    busy: { busy: false, what: '' },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }),
  useGripperState: () => mocks.gripperState,
}))

vi.mock('@/lib/arm', async () => {
  const { formatArmError } = await import('@/lib/arm/errors')
  return {
    armClient: {
      get state() {
        return mocks.state
      },
      subscribeStateFast: (cb: () => void) => {
        mocks.listeners.push(cb)
        return () => {
          const i = mocks.listeners.indexOf(cb)
          if (i >= 0) mocks.listeners.splice(i, 1)
        }
      },
      onTrajectoryProgress: (cb: (p: TrajectoryReplayProgress) => void) => {
        mocks.progressListeners.push(cb)
        return () => {
          const i = mocks.progressListeners.indexOf(cb)
          if (i >= 0) mocks.progressListeners.splice(i, 1)
        }
      },
      onTrajectoryRecordProgress: (cb: (p: TrajectoryRecordProgress) => void) => {
        mocks.recordProgressListeners.push(cb)
        return () => {
          const i = mocks.recordProgressListeners.indexOf(cb)
          if (i >= 0) mocks.recordProgressListeners.splice(i, 1)
        }
      },
      trajectoryReplay: mocks.trajectoryReplay,
      trajectoryStop: mocks.trajectoryStop,
      trajectoryRecord: mocks.trajectoryRecord,
      trajectoryRecordStop: mocks.trajectoryRecordStop,
    },
    formatArmError,
  }
})

vi.mock('./trajectory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./trajectory')>()
  return {
    ...actual,
    loadTrajectoriesFromDaemon: mocks.loadDaemon,
    saveTrajectoriesToDaemon: mocks.saveDaemon,
  }
})

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: toastMocks }))

const { TrajectoryPanel } = await import('./TrajectoryPanel')
const { TrajectoryEditorDialog } = await import('./TrajectoryEditorDialog')

const NOTICE_ID = 'solo-trajectory-notice'

let now = 1_000

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderPanel(overrides: Partial<Parameters<typeof TrajectoryPanel>[0]> = {}) {
  return render(
    <TrajectoryPanel
      zeroGravity
      enabled
      connected
      fault={false}
      simMode={false}
      onEnterZeroGravity={mocks.enterZeroGravity}
      onExitZeroGravity={mocks.exitZeroGravity}
      {...overrides}
    />,
  )
}

function sample(
  t: number,
  q0 = 0,
  dq0 = 0,
  jointCount = 7,
): TrajectorySample {
  return {
    t,
    q: Array.from({ length: jointCount }, (_, i) => (i === 0 ? q0 : 0)),
    dq: Array.from({ length: jointCount }, (_, i) => (i === 0 ? dq0 : 0)),
  }
}

function emitRecordProgress(count: number, elapsedMs: number) {
  act(() => {
    for (const cb of [...mocks.recordProgressListeners]) cb({ count, elapsedMs })
  })
}

const recordResult = (samples: TrajectorySample[]): TrajectoryRecordResult => ({
  samples,
  count: samples.length,
  durationMs: samples.length > 1 ? (samples[samples.length - 1].t - samples[0].t) * 1000 : 0,
})

/** Arm `trajectoryRecord` with a controllable pending promise (resolves on stop). */
function startRecordingMock(): Deferred<TrajectoryRecordResult> {
  const rec = deferred<TrajectoryRecordResult>()
  mocks.trajectoryRecord.mockImplementationOnce(() => rec.promise)
  return rec
}

const SAVED_AT = new Date(2026, 4, 6, 7, 8).getTime()

function connectGripper(overrides: Record<string, unknown> = {}) {
  mocks.gripperAvailable = true
  mocks.gripperStatus = 'connected'
  mocks.gripperState = {
    positionMm: 40,
    forceN: 0,
    torqueNm: 0,
    velocityMmS: 0,
    enabled: true,
    state: 'holding',
    errorCode: 1,
    temps: { mosTemp: 30, coilTemp: 30 },
    fresh: true,
    gate: 'READY',
    gateReason: '实测标定',
    ...overrides,
  }
}

function makeTrajectory(overrides: Partial<Trajectory> = {}): Trajectory {
  return {
    id: 'saved',
    name: 'Saved path',
    samples: [sample(0, 0), sample(1, 0.1)],
    createdAt: SAVED_AT,
    ...overrides,
  }
}

const saved = makeTrajectory()

function seed(trajectories: Trajectory[]) {
  localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify(trajectories))
}

async function recordAndSave(name: string) {
  const rec = startRecordingMock()
  fireEvent.click(screen.getByTestId('trajectory-record'))
  emitRecordProgress(2, 100)
  fireEvent.click(screen.getByTestId('trajectory-stop'))
  await resolveDeferred(
    rec,
    recordResult([
      { t: 0, q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
      { t: 0.1, q: [0.1, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
    ]),
  )
  fireEvent.change(screen.getByTestId('trajectory-name'), {
    target: { value: name },
  })
  await clickAndFlush(screen.getByTestId('trajectory-save'))
}

async function clickAndFlush(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el)
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

async function resolveDeferred<T>(d: Deferred<T>, value: T) {
  await act(async () => {
    d.resolve(value)
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

async function rejectDeferred<T>(d: Deferred<T>, err: unknown) {
  await act(async () => {
    d.reject(err)
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

function emitProgress(p: TrajectoryReplayProgress) {
  act(() => {
    for (const cb of [...mocks.progressListeners]) cb(p)
  })
}

function replayButton() {
  return screen.getByRole('button', {
    name: i18n.t('solo:trajectory.replay'),
  }) as HTMLButtonElement
}

function confirmReplay() {
  return clickAndFlush(screen.getByTestId('trajectory-replay-confirm'))
}

function startReplayOnRow(id: string) {
  const row = within(screen.getByTestId(`trajectory-row-${id}`))
  fireEvent.click(row.getByRole('button', { name: i18n.t('solo:trajectory.replay') }))
}

function stopReplayButton() {
  return screen.getByRole('button', {
    name: i18n.t('solo:trajectory.stopReplay'),
  }) as HTMLButtonElement
}

const okResult = (overrides: Partial<TrajectoryReplayResult> = {}): TrajectoryReplayResult => ({
  frames: 50,
  lateTicks: 0,
  elapsedMs: 1_000,
  interrupted: false,
  total: 2,
  ...overrides,
})

beforeEach(async () => {
  await i18n.changeLanguage('zh')
  localStorage.clear()
  mocks.state = { q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] }
  mocks.listeners = []
  mocks.progressListeners = []
  mocks.recordProgressListeners = []
  mocks.trajectoryReplay.mockReset().mockResolvedValue(okResult())
  mocks.trajectoryStop.mockReset().mockResolvedValue({ stopped: true })
  mocks.trajectoryRecord.mockReset()
  mocks.trajectoryRecordStop.mockReset().mockResolvedValue({ stopped: true })
  mocks.enterZeroGravity.mockReset().mockResolvedValue(true)
  mocks.exitZeroGravity.mockReset().mockResolvedValue(true)
  // 默认模拟纯浏览器/dev：daemon 轨迹接口不可用，维持 localStorage 回退行为。
  mocks.loadDaemon.mockReset().mockResolvedValue(null)
  mocks.saveDaemon.mockReset().mockResolvedValue(false)
  mocks.gripperAvailable = true
  mocks.gripperStatus = 'disconnected'
  mocks.gripperState = null
  mocks.setZeroGravity.mockReset().mockResolvedValue({ ok: true })
  toastMocks.success.mockReset()
  toastMocks.warning.mockReset()
  toastMocks.error.mockReset()
  toastMocks.info.mockReset()
  now = 1_000
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 4, 6, 9, 0, 0))
  vi.spyOn(performance, 'now').mockImplementation(() => now)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TrajectoryPanel recording', () => {
  it('keeps recording enabled when the arm is ready even outside zero gravity', () => {
    renderPanel({ zeroGravity: false })
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it('disables recording when the arm is not ready', () => {
    const { rerender } = renderPanel({ zeroGravity: false, connected: false })
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled={false}
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('starts recording immediately without entering zero gravity when already active', () => {
    renderPanel({ zeroGravity: true })
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(mocks.enterZeroGravity).not.toHaveBeenCalled()
    expect(mocks.trajectoryRecord).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()
  })

  it('enters zero gravity before recording when needed, showing a busy state while pending', async () => {
    const enter = deferred<boolean>()
    mocks.enterZeroGravity.mockImplementationOnce(() => enter.promise)
    const rec = startRecordingMock()
    renderPanel({ zeroGravity: false })

    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-record'))
    })
    expect(mocks.enterZeroGravity).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    const pending = screen.getByTestId('trajectory-record') as HTMLButtonElement
    expect(pending.disabled).toBe(true)
    expect(pending.getAttribute('aria-busy')).toBe('true')
    expect(pending.title).toBe(i18n.t('solo:trajectory.enteringZeroGravity'))
    expect(pending.textContent).toContain(i18n.t('solo:trajectory.enteringZeroGravity'))
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-recording-indicator')).toBeNull()

    // 进入途中再次点击不得重复发命令。
    fireEvent.click(pending)
    expect(mocks.enterZeroGravity).toHaveBeenCalledTimes(1)

    await resolveDeferred(enter, true)
    expect(mocks.trajectoryRecord).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()
    expect(screen.getByTestId('trajectory-recording-indicator')).toBeTruthy()

    emitRecordProgress(2, 1000)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    await resolveDeferred(
      rec,
      recordResult([
        { t: 0, q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
        { t: 1, q: [0.2, 0, 0, 0, 0, 0, 0], dq: [0.02, 0, 0, 0, 0, 0, 0] },
      ]),
    )
    await clickAndFlush(screen.getByTestId('trajectory-save'))
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].samples).toHaveLength(2)
    expect(stored[0].samples[1].t).toBe(1)
  })

  it('does not duplicate the hook error toast when entering zero gravity returns false', async () => {
    mocks.enterZeroGravity.mockResolvedValueOnce(false)
    renderPanel({ zeroGravity: false })
    await clickAndFlush(screen.getByTestId('trajectory-record'))

    expect(mocks.enterZeroGravity).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    // The hook (useSoloState) already toasts the concrete failure; the panel stays quiet.
    expect(toastMocks.error).not.toHaveBeenCalled()
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    const btn = screen.getByTestId('trajectory-record') as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    expect(btn.textContent).not.toContain(i18n.t('solo:trajectory.enteringZeroGravity'))
  })

  it('does not record when entering zero gravity rejects', async () => {
    mocks.enterZeroGravity.mockRejectedValueOnce(new Error('zero-g refused'))
    renderPanel({ zeroGravity: false })
    await clickAndFlush(screen.getByTestId('trajectory-record'))

    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.enterZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
  })

  it('does not start recording when unmounted while entering zero gravity', async () => {
    const enter = deferred<boolean>()
    mocks.enterZeroGravity.mockImplementationOnce(() => enter.promise)
    const { unmount } = renderPanel({ zeroGravity: false })
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-record'))
    })
    unmount()
    await resolveDeferred(enter, true)
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels a pending enter and does not record when a fault appears', async () => {
    const enter = deferred<boolean>()
    mocks.enterZeroGravity.mockImplementationOnce(() => enter.promise)
    const { rerender } = renderPanel({ zeroGravity: false })
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-record'))
    })
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    const btn = screen.getByTestId('trajectory-record') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(btn.textContent).not.toContain(i18n.t('solo:trajectory.enteringZeroGravity'))
    await resolveDeferred(enter, true)
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-recording-indicator')).toBeNull()
  })

  it('cancels a pending enter and does not record when disconnected', async () => {
    const enter = deferred<boolean>()
    mocks.enterZeroGravity.mockImplementationOnce(() => enter.promise)
    const { rerender } = renderPanel({ zeroGravity: false })
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-record'))
    })
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected={false}
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    await resolveDeferred(enter, true)
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-recording-indicator')).toBeNull()
  })

  it('disables replay while an automatic zero-gravity entry is pending', async () => {
    seed([saved])
    const enter = deferred<boolean>()
    const rec = startRecordingMock()
    mocks.enterZeroGravity.mockImplementationOnce(() => enter.promise)
    renderPanel({ zeroGravity: false })

    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-record'))
    })
    expect(mocks.enterZeroGravity).toHaveBeenCalledTimes(1)
    const btn = replayButton()
    expect(btn.disabled).toBe(true)
    expect(btn.title).toBe(i18n.t('solo:trajectory.enteringZeroGravity'))
    fireEvent.click(btn)
    expect(screen.queryByTestId('trajectory-replay-dialog')).toBeNull()
    expect(mocks.exitZeroGravity).not.toHaveBeenCalled()
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()

    // 进入成功后按操作员的录制意图开始录制，不会误触发回放或并发的 zero_g_stop。
    await resolveDeferred(enter, true)
    expect(mocks.trajectoryRecord).toHaveBeenCalledTimes(1)
    expect(mocks.exitZeroGravity).not.toHaveBeenCalled()
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
  })

  it('disables recording while the arm is in a fault state', () => {
    renderPanel({ fault: true })
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('records real timestamps and velocities, then saves all samples without reduction', async () => {
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()
    expect(screen.getByTestId('trajectory-recording-indicator')).toBeTruthy()

    emitRecordProgress(1, 0)
    emitRecordProgress(2, 500)
    emitRecordProgress(3, 1000)
    expect(screen.getByTestId('trajectory-recording-indicator').textContent).toContain('3')
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    await resolveDeferred(
      rec,
      recordResult([
        { t: 0, q: [0.1, 0, 0, 0, 0, 0, 0], dq: [0.01, 0.02, 0, 0, 0, 0, 0.07] },
        { t: 0.5, q: [0.2, 0, 0, 0, 0, 0, 0], dq: [0.03, 0, 0, 0, 0, 0, 0] },
        { t: 1, q: [0.3, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
      ]),
    )

    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    expect(screen.getByTestId('trajectory-pending').textContent).toContain('3 个采样')
    expect(screen.getByTestId('trajectory-pending').textContent).toContain('1s')

    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'My path' },
    })
    await clickAndFlush(screen.getByTestId('trajectory-save'))

    expect(screen.getByText('My path')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored).toHaveLength(1)
    expect(stored[0].name).toBe('My path')
    expect(stored[0].samples).toEqual([
      { t: 0, q: [0.1, 0, 0, 0, 0, 0, 0], dq: [0.01, 0.02, 0, 0, 0, 0, 0.07] },
      { t: 0.5, q: [0.2, 0, 0, 0, 0, 0, 0], dq: [0.03, 0, 0, 0, 0, 0, 0] },
      { t: 1, q: [0.3, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
    ])
  })

  it('discards a take with fewer than 2 samples returned by the daemon', async () => {
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(1, 0)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0, 0)]))

    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.tooShort'),
      { id: NOTICE_ID },
    )
    expect(screen.queryByTestId('trajectory-pending')).toBeNull()
  })

  it('shows the daemon error and leaves recording when trajectoryRecord rejects', async () => {
    renderPanel()
    const rec = deferred<TrajectoryRecordResult>()
    mocks.trajectoryRecord.mockImplementationOnce(() => rec.promise)
    fireEvent.click(screen.getByTestId('trajectory-record'))
    await rejectDeferred(rec, { kind: 'TrajectoryRecordError', msg: '机械臂未使能，无法录制轨迹' })

    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      expect.stringContaining('机械臂未使能'),
      { id: NOTICE_ID },
    )
  })

  it('discards a recording when zero gravity ends and stops the daemon', async () => {
    const rec = startRecordingMock()
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(1, 0)

    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )

    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.dragEnded'),
      { id: NOTICE_ID },
    )
    // 迟到的录制结果不应进入待保存状态。
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
    expect(screen.queryByTestId('trajectory-pending')).toBeNull()
  })

  it('discards a recording and shows a notice when a fault appears', async () => {
    const rec = startRecordingMock()
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(1, 0)

    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled
        connected
        fault
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )

    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.faultStopped'),
      { id: NOTICE_ID },
    )
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
    expect(screen.queryByTestId('trajectory-pending')).toBeNull()
  })

  it('aborts recording and stops the daemon when the arm is disabled', async () => {
    const rec = startRecordingMock()
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled={false}
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.recordingAborted'),
      { id: NOTICE_ID },
    )
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
    expect(screen.queryByTestId('trajectory-pending')).toBeNull()
  })

  it('does not send a stop command when the arm already disconnected', async () => {
    const rec = startRecordingMock()
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled
        connected={false}
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(mocks.trajectoryRecordStop).not.toHaveBeenCalled()
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.recordingAborted'),
      { id: NOTICE_ID },
    )
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
  })

  it('refuses to save at 10 entries and keeps the pending take', async () => {
    const full = Array.from({ length: 10 }, (_, i) =>
      makeTrajectory({ id: `t${i}`, name: `Path ${i}` }),
    )
    seed(full)
    renderPanel()
    expect(screen.getByTestId('trajectory-count').textContent).toContain('10/10')

    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 60)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.06, 0.1)]))
    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'Overflow' },
    })
    fireEvent.click(screen.getByTestId('trajectory-save'))

    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.libraryFull'),
      { id: NOTICE_ID },
    )
    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored).toHaveLength(10)
    expect(stored.some((t) => t.name === 'Overflow')).toBe(false)
  })

  it('shows saveFailed and keeps the pending take when both daemon and storage fail', async () => {
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 60)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.06, 0.1)]))
    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'Doomed' },
    })

    mocks.saveDaemon.mockResolvedValueOnce(false)
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota')
      })
    await clickAndFlush(screen.getByTestId('trajectory-save'))
    spy.mockRestore()

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.saveFailed'),
      { id: NOTICE_ID },
    )
    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    expect(localStorage.getItem(TRAJECTORY_STORAGE_KEY)).toBeNull()
  })

  it('stops recording on unmount and releases its listeners', async () => {
    const rec = startRecordingMock()
    const { unmount } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(mocks.recordProgressListeners.length).toBeGreaterThan(0)
    expect(mocks.progressListeners.length).toBeGreaterThan(0)
    unmount()
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    expect(mocks.recordProgressListeners).toHaveLength(0)
    expect(mocks.progressListeners).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
  })
})

describe('TrajectoryPanel gripper events', () => {
  it('marks grasp/release events with a target force, shows them, and saves them', async () => {
    connectGripper()
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(5, 400)
    fireEvent.change(screen.getByTestId('trajectory-grasp-force'), {
      target: { value: '15' },
    })
    fireEvent.click(screen.getByTestId('trajectory-mark-grasp'))
    expect(screen.getByTestId('trajectory-recording-event-0').textContent).toContain('夹取 15 N')
    expect(screen.getByTestId('trajectory-recording-event-0').textContent).toContain('第 5 点')

    emitRecordProgress(9, 800)
    fireEvent.click(screen.getByTestId('trajectory-mark-release'))
    expect(screen.getByTestId('trajectory-recording-event-1').textContent).toContain('放开')
    expect(screen.getByTestId('trajectory-recording-event-1').textContent).toContain('第 9 点')

    fireEvent.click(screen.getByTestId('trajectory-stop'))
    const samples = Array.from({ length: 10 }, (_, i) => sample(i * 0.1, i * 0.01))
    await resolveDeferred(rec, recordResult(samples))
    expect(screen.getByTestId('trajectory-pending-events').textContent).toContain('2')
    expect(screen.getByTestId('trajectory-pending-event-0').textContent).toContain('夹取 15 N')

    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'Pick and place' },
    })
    await clickAndFlush(screen.getByTestId('trajectory-save'))

    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].events).toEqual([
      { sampleIndex: 4, action: 'grasp', forceN: 15 },
      { sampleIndex: 8, action: 'release' },
    ])
    const id = stored[0].id
    const rowEvents = screen.getByTestId(`trajectory-events-${id}`)
    expect(rowEvents.textContent).toContain('夹取 15 N')
    expect(rowEvents.textContent).toContain('放开')
  })

  it('removes a marked event before saving and drops events past the sample count', async () => {
    connectGripper()
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 100)
    fireEvent.click(screen.getByTestId('trajectory-mark-release'))
    fireEvent.click(screen.getByTestId('trajectory-recording-event-remove-0'))
    expect(screen.queryByTestId('trajectory-recording-event-0')).toBeNull()

    emitRecordProgress(20, 1900)
    fireEvent.click(screen.getByTestId('trajectory-mark-grasp'))
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0), sample(0.1)]))
    // The event at sample 19 is outside the returned 2-sample take.
    expect(screen.queryByTestId('trajectory-pending-events')).toBeNull()
    await clickAndFlush(screen.getByTestId('trajectory-save'))
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].events).toBeUndefined()
  })

  it('removes events from a pending take before saving', async () => {
    connectGripper()
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 100)
    fireEvent.click(screen.getByTestId('trajectory-mark-grasp'))
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0), sample(0.1)]))
    expect(screen.getByTestId('trajectory-pending-event-0')).toBeTruthy()
    fireEvent.click(screen.getByTestId('trajectory-pending-event-remove-0'))
    expect(screen.queryByTestId('trajectory-pending-events')).toBeNull()
    await clickAndFlush(screen.getByTestId('trajectory-save'))
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].events).toBeUndefined()
  })

  it('does not silently treat an empty or invalid target force as 0 N', () => {
    connectGripper()
    renderPanel()
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    const force = screen.getByTestId('trajectory-grasp-force') as HTMLInputElement
    const mark = screen.getByTestId('trajectory-mark-grasp') as HTMLButtonElement

    fireEvent.change(force, { target: { value: '' } })
    expect(force.value).toBe('')
    expect(mark.disabled).toBe(true)
    expect(screen.getByTestId('trajectory-gripper-reason').textContent).toBe(
      i18n.t('solo:trajectory.eventsForceInvalid'),
    )
    fireEvent.click(mark)
    expect(screen.queryByTestId('trajectory-recording-event-0')).toBeNull()

    fireEvent.change(force, { target: { value: '41' } })
    expect(mark.disabled).toBe(true)
    fireEvent.change(force, { target: { value: 'abc' } })
    expect(mark.disabled).toBe(true)

    fireEvent.change(force, { target: { value: '0' } })
    expect(mark.disabled).toBe(false)
    fireEvent.click(mark)
    expect(screen.getByTestId('trajectory-recording-event-0').textContent).toContain('夹取 0 N')
  })

  it('disables gripper event controls with a clear reason on a no-gripper host', () => {
    mocks.gripperAvailable = false
    mocks.gripperStatus = 'disconnected'
    mocks.gripperState = null
    renderPanel()
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))

    expect((screen.getByTestId('trajectory-mark-grasp') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('trajectory-mark-release') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('trajectory-grasp-force') as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByTestId('trajectory-gripper-reason').textContent).toBe(
      i18n.t('solo:trajectory.eventsUnsupported'),
    )
  })

  it('explains why gripper events are disabled when disconnected or calibration is template', () => {
    renderPanel()
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(screen.getByTestId('trajectory-gripper-reason').textContent).toBe(
      i18n.t('solo:trajectory.eventsGripperDisconnected'),
    )
    cleanup()

    connectGripper({ gate: 'TEMPLATE', gateReason: '标称模板' })
    renderPanel()
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect((screen.getByTestId('trajectory-mark-grasp') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('trajectory-mark-release') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('trajectory-gripper-reason').textContent).toBe(
      i18n.t('solo:trajectory.eventsGripperCalibration'),
    )
  })

  it('passes events to trajectoryReplay and shows gripper event progress', async () => {
    connectGripper()
    const eventTrajectory = makeTrajectory({
      id: 'events',
      name: 'Pick',
      events: [
        { sampleIndex: 1, action: 'grasp', forceN: 20 },
        { sampleIndex: 1, action: 'release' },
      ],
    })
    seed([eventTrajectory])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    const dialog = screen.getByTestId('trajectory-replay-dialog')
    expect(within(dialog).getByTestId('trajectory-replay-events').textContent).toContain('2')
    expect(within(dialog).getByTestId('trajectory-replay-events').textContent).toContain('夹取 20 N')
    await confirmReplay()

    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][2]).toEqual(eventTrajectory.events)

    emitProgress({
      phase: 'gripper',
      current: 2,
      total: 2,
      elapsedMs: 500,
      durationMs: 1_000,
      eventIndex: 1,
      eventTotal: 2,
      eventAction: 'grasp',
      eventForceN: 20,
    })
    expect(screen.getByTestId('trajectory-replay-phase').textContent).toBe(
      i18n.t('solo:trajectory.replayStage.gripper'),
    )
    expect(screen.getByTestId('trajectory-replay-event').textContent).toBe(
      i18n.t('solo:trajectory.replayEventProgress', {
        index: 1,
        total: 2,
        action: i18n.t('solo:trajectory.eventGrasp', { force: 20 }),
      }),
    )
    await resolveDeferred(replay, okResult())
  })

  it('disables replay of an event trajectory on a host with no gripper while motion-only replay works', async () => {
    mocks.gripperAvailable = false
    mocks.gripperStatus = 'disconnected'
    mocks.gripperState = null
    const motionOnly = makeTrajectory({ id: 'motion', name: 'Motion only' })
    const withEvents = makeTrajectory({
      id: 'events',
      name: 'Events',
      events: [{ sampleIndex: 1, action: 'grasp', forceN: 20 }],
    })
    seed([motionOnly, withEvents])
    renderPanel({ zeroGravity: false })

    const eventRow = within(screen.getByTestId('trajectory-row-events'))
    const eventReplay = eventRow.getByRole('button', {
      name: i18n.t('solo:trajectory.replay'),
    }) as HTMLButtonElement
    expect(eventReplay.disabled).toBe(true)
    expect(eventReplay.title).toBe(i18n.t('solo:trajectory.eventsNeedGripperTitle'))

    const motionRow = within(screen.getByTestId('trajectory-row-motion'))
    const motionReplay = motionRow.getByRole('button', {
      name: i18n.t('solo:trajectory.replay'),
    }) as HTMLButtonElement
    expect(motionReplay.disabled).toBe(false)
    fireEvent.click(motionReplay)
    await confirmReplay()
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][2]).toBeUndefined()
  })

  it('shows a no-gripper warning and disables confirm in the replay dialog', async () => {
    connectGripper()
    const withEvents = makeTrajectory({
      id: 'events',
      name: 'Events',
      events: [{ sampleIndex: 1, action: 'release' }],
    })
    seed([withEvents])
    const { rerender } = renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    expect(screen.getByTestId('trajectory-replay-dialog')).toBeTruthy()

    mocks.gripperAvailable = false
    mocks.gripperStatus = 'disconnected'
    mocks.gripperState = null
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(screen.getByTestId('trajectory-replay-no-gripper').textContent).toBe(
      i18n.t('solo:trajectory.eventsUnsupported'),
    )
    expect(
      (screen.getByTestId('trajectory-replay-confirm') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
  })

  it('formats structured gripper event failures with stage, event index, force and cause', async () => {
    connectGripper()
    const withEvents = makeTrajectory({
      id: 'events',
      name: 'Events',
      events: [
        { sampleIndex: 0, action: 'grasp', forceN: 20 },
        { sampleIndex: 1, action: 'grasp', forceN: 20 },
      ],
    })
    seed([withEvents])
    mocks.trajectoryReplay.mockRejectedValueOnce(
      Object.assign(new Error('gripper failed'), {
        err: {
          kind: 'TrajectoryReplayError',
          msg: '夹爪急停已触发',
          stage: 'gripper',
          sampleIndex: 2,
          sampleTotal: 2,
          eventIndex: 2,
          eventTotal: 2,
          eventAction: 'grasp',
          eventForceN: 20,
          causeKind: 'GripperEstoppedError',
          causeMsg: '夹爪急停已触发',
        },
      }),
    )
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()

    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayFailedEventDetailed', {
        stage: i18n.t('solo:trajectory.replayStage.gripper'),
        index: 2,
        total: 2,
        action: i18n.t('solo:trajectory.eventGraspShort', { force: 20 }),
        sample: 2,
        sampleTotal: 2,
        message: i18n.t('common:errors.gripperEstopped'),
      }),
      { id: NOTICE_ID },
    )
  })

  it('reports a latched gripper e-stop in failures and stopped replay notices', async () => {
    connectGripper()
    const withEvents = makeTrajectory({
      id: 'events',
      name: 'Events',
      events: [{ sampleIndex: 1, action: 'grasp', forceN: 20 }],
    })
    seed([withEvents])
    mocks.trajectoryReplay.mockRejectedValueOnce(
      Object.assign(new Error('arm fault'), {
        err: {
          kind: 'TrajectoryReplayError',
          msg: '夹爪事件执行期间机械臂故障',
          stage: 'gripper',
          sampleIndex: 2,
          sampleTotal: 2,
          eventIndex: 1,
          eventTotal: 1,
          eventAction: 'grasp',
          eventForceN: 20,
          gripperStopped: true,
        },
      }),
    )
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      `${i18n.t('solo:trajectory.replayFailedEventDetailed', {
        stage: i18n.t('solo:trajectory.replayStage.gripper'),
        index: 1,
        total: 1,
        action: i18n.t('solo:trajectory.eventGraspShort', { force: 20 }),
        sample: 2,
        sampleTotal: 2,
        message: '夹爪事件执行期间机械臂故障',
      })}${i18n.t('solo:trajectory.gripperEstoppedNote')}`,
      { id: NOTICE_ID },
    )
  })

  it('shows the gripper e-stop notice when stop latches the gripper', async () => {
    connectGripper()
    const withEvents = makeTrajectory({
      id: 'events',
      name: 'Events',
      events: [{ sampleIndex: 1, action: 'grasp', forceN: 20 }],
    })
    seed([withEvents])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    mocks.trajectoryStop.mockResolvedValueOnce({ stopped: true, gripperStopped: true })
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    await clickAndFlush(stopReplayButton())
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stoppedGripperEstopped'),
      { id: NOTICE_ID },
    )
    await resolveDeferred(
      replay,
      okResult({ interrupted: true, gripperStopped: true }),
    )
  })
})

describe('TrajectoryPanel stop auto-exit', () => {
  it('exits zero gravity after a confirmed stop and keeps the pending take', async () => {
    const rec = startRecordingMock()
    const stop = deferred<{ stopped: boolean }>()
    const exit = deferred<boolean>()
    mocks.trajectoryRecordStop.mockImplementationOnce(() => stop.promise)
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    const { rerender } = renderPanel({ zeroGravity: true })

    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 100)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)
    expect(mocks.exitZeroGravity).not.toHaveBeenCalled()

    await resolveDeferred(stop, { stopped: true })
    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(1)

    // 模拟 hook 乐观切到位置模式：仍在途的录制结果必须保留为待保存轨迹。
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(screen.queryByText(i18n.t('solo:trajectory.dragEnded'))).toBeNull()
    expect(mocks.trajectoryRecordStop).toHaveBeenCalledTimes(1)

    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
    expect(screen.getByTestId('trajectory-pending')).toBeTruthy()
    await resolveDeferred(exit, true)
    expect(screen.getByTestId('trajectory-pending')).toBeTruthy()
  })

  it('does not exit zero gravity when the stop request fails', async () => {
    renderPanel({ zeroGravity: true })
    startRecordingMock()
    const stop = deferred<{ stopped: boolean }>()
    mocks.trajectoryRecordStop.mockImplementationOnce(() => stop.promise)

    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(1, 50)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await rejectDeferred(stop, new Error('stop refused'))

    expect(mocks.exitZeroGravity).not.toHaveBeenCalled()
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      expect.stringContaining('stop refused'),
      { id: NOTICE_ID },
    )
  })

  it('keeps the pending take when auto-exit fails and leaves the guided replay exit available', async () => {
    seed([saved])
    const rec = startRecordingMock()
    mocks.exitZeroGravity.mockResolvedValueOnce(false)
    renderPanel({ zeroGravity: true })

    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 100)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await flush()
    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(1)

    await resolveDeferred(rec, recordResult([sample(0, 0), sample(0.1, 0.1)]))
    expect(screen.getByTestId('trajectory-pending')).toBeTruthy()
    // 面板不重复报错（错误 toast 由 hook 的 exitZeroGravity 统一发出）。
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()

    const replay = deferred<TrajectoryReplayResult>()
    const exit2 = deferred<boolean>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    mocks.exitZeroGravity.mockImplementationOnce(() => exit2.promise)
    fireEvent.click(replayButton())
    expect(screen.getByTestId('trajectory-replay-zero-gravity-hint')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(2)
    await resolveDeferred(exit2, true)
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    await resolveDeferred(replay, okResult())
  })
})

describe('TrajectoryPanel replay', () => {
  it('keeps replay clickable in zero gravity and explains the exit transition in the dialog', () => {
    seed([saved])
    renderPanel({ zeroGravity: true })
    const btn = replayButton()
    expect(btn.disabled).toBe(false)
    expect(btn.title).toBe(i18n.t('solo:trajectory.replayWillExitZeroGravity'))

    fireEvent.click(btn)
    const dialog = screen.getByTestId('trajectory-replay-dialog')
    expect(
      within(dialog).getByTestId('trajectory-replay-zero-gravity-hint').textContent,
    ).toBe(i18n.t('solo:trajectory.replayExitZeroGravityHint'))
    expect(screen.getByTestId('trajectory-replay-confirm').textContent).toContain(
      i18n.t('solo:trajectory.exitZeroGravityAndReplay'),
    )
  })

  it('shows the normal replay action without the zero-gravity hint in position mode', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    const btn = replayButton()
    expect(btn.title).toBe(i18n.t('solo:trajectory.replay'))
    fireEvent.click(btn)
    expect(screen.queryByTestId('trajectory-replay-zero-gravity-hint')).toBeNull()
    expect(screen.getByTestId('trajectory-replay-confirm').textContent).toContain(
      i18n.t('solo:trajectory.replayConfirmAction'),
    )
  })

  it('exits zero gravity first, then starts replay with the selected speed', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    const replay = deferred<TrajectoryReplayResult>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    fireEvent.click(screen.getByTestId('trajectory-replay-speed-0.5'))
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })

    expect(screen.queryByTestId('trajectory-replay-dialog')).toBeNull()
    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(active).toHaveBeenLastCalledWith(true)
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitingZeroGravity'),
      { id: NOTICE_ID },
    )
    expect((screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled).toBe(true)
    expect(replayButton().disabled).toBe(true)
    expect(replayButton().title).toBe(i18n.t('solo:trajectory.exitingZeroGravity'))

    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][1]).toBe(0.5)
    expect(screen.getByTestId('trajectory-progress')).toBeTruthy()
    expect(active).toHaveBeenLastCalledWith(true)

    await resolveDeferred(replay, okResult())
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('ignores a second confirm while the exit transition is already running', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    const replay = deferred<TrajectoryReplayResult>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    const confirm = screen.getByTestId('trajectory-replay-confirm')
    await act(async () => {
      fireEvent.click(confirm)
      fireEvent.click(confirm)
    })
    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(active).toHaveBeenCalledTimes(1)
    expect(active).toHaveBeenLastCalledWith(true)

    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    await resolveDeferred(replay, okResult())
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('does not start replay when leaving zero gravity returns false', async () => {
    seed([saved])
    mocks.exitZeroGravity.mockResolvedValueOnce(false)
    const active = vi.fn()
    renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()

    expect(mocks.exitZeroGravity).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    expect(replayButton().disabled).toBe(false)
    expect((screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled).toBe(false)
  })

  it('does not start replay when leaving zero gravity rejects', async () => {
    seed([saved])
    mocks.exitZeroGravity.mockRejectedValueOnce(new Error('zero-g stop refused'))
    renderPanel({ zeroGravity: true })

    fireEvent.click(replayButton())
    await confirmReplay()

    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
  })

  it('aborts a pending exit-and-replay when a fault appears (e.g. global STOP)', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    const active = vi.fn()
    const { rerender } = renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    expect(active).toHaveBeenLastCalledWith(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
        onReplayActiveChange={active}
      />,
    )
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('aborts a pending exit-and-replay when the arm is disabled or disconnected', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    const active = vi.fn()
    const { rerender } = renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    expect(active).toHaveBeenLastCalledWith(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled={false}
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
        onReplayActiveChange={active}
      />,
    )
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(active).toHaveBeenLastCalledWith(false)

    cleanup()
    mocks.listeners = []
    mocks.progressListeners = []
    mocks.recordProgressListeners = []
    seed([saved])
    const exit2 = deferred<boolean>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit2.promise)
    const active2 = vi.fn()
    const second = renderPanel({ zeroGravity: true, onReplayActiveChange: active2 })
    fireEvent.click(replayButton())
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    expect(active2).toHaveBeenLastCalledWith(true)
    second.rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected={false}
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
        onReplayActiveChange={active2}
      />,
    )
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active2).toHaveBeenLastCalledWith(false)
    await resolveDeferred(exit2, true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(active2).toHaveBeenLastCalledWith(false)
  })

  it('replaces the leaving warning with a failure notice when the arm becomes unavailable before exit resolves', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    const active = vi.fn()
    const { rerender } = renderPanel({ zeroGravity: true, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitingZeroGravity'),
      { id: NOTICE_ID },
    )
    await act(async () => {
      rerender(
        <TrajectoryPanel
          zeroGravity={false}
          enabled={false}
          connected
          fault={false}
          simMode={false}
          onEnterZeroGravity={mocks.enterZeroGravity}
          onExitZeroGravity={mocks.exitZeroGravity}
          onReplayActiveChange={active}
        />,
      )
    })
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    // 迟到的成功结果不会再启动回放，也不会把失败提示改回「正在退出」。
    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.exitZeroGravityFailed'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('does not start replay when unmounted while leaving zero gravity', async () => {
    seed([saved])
    const exit = deferred<boolean>()
    mocks.exitZeroGravity.mockImplementationOnce(() => exit.promise)
    const { unmount } = renderPanel({ zeroGravity: true })

    fireEvent.click(replayButton())
    await act(async () => {
      fireEvent.click(screen.getByTestId('trajectory-replay-confirm'))
    })
    unmount()
    await resolveDeferred(exit, true)
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
  })

  it('does not replay when the arm is not enabled', () => {
    seed([saved])
    renderPanel({ zeroGravity: false, enabled: false })
    expect(replayButton().disabled).toBe(true)
  })

  it('disables replay while disconnected, in sim mode, or in fault', () => {
    seed([saved])
    const { rerender } = renderPanel({ zeroGravity: false, connected: false })
    expect(replayButton().disabled).toBe(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(replayButton().disabled).toBe(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(replayButton().disabled).toBe(true)
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(replayButton().disabled).toBe(false)
  })

  it('shows recorded metadata, replay multiplier and estimated duration in the confirm dialog', async () => {
    const longTrajectory = makeTrajectory({
      samples: [sample(0, 0), sample(5, 0.1), sample(10, 0.2)],
    })
    seed([longTrajectory])
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    const dialog = screen.getByTestId('trajectory-replay-dialog')
    expect(within(dialog).getByText(longTrajectory.name)).toBeTruthy()
    expect(
      within(dialog).getByText(new RegExp(formatTimestamp(longTrajectory.createdAt))),
    ).toBeTruthy()
    expect(within(dialog).getByText(/3 个采样/)).toBeTruthy()
    expect(within(dialog).getByText(/录制 10s/)).toBeTruthy()
    // 默认 1×，预计时长等于录制时长。
    expect(screen.getByTestId('trajectory-replay-speed-1').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('trajectory-replay-estimate').textContent).toBe(
      i18n.t('solo:trajectory.replayEstimatedDuration', { time: '10s' }),
    )

    // 不提供加速选项 (1.5×/2× 会让轨迹变形)。
    expect(screen.queryByTestId('trajectory-replay-speed-1.5')).toBeNull()
    expect(screen.queryByTestId('trajectory-replay-speed-2')).toBeNull()

    // 选 0.5×：预计时长翻倍。
    fireEvent.click(screen.getByTestId('trajectory-replay-speed-0.5'))
    expect(screen.getByTestId('trajectory-replay-speed-0.5').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('trajectory-replay-estimate').textContent).toBe(
      i18n.t('solo:trajectory.replayEstimatedDuration', { time: '20s' }),
    )
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()

    // 取消不发命令。
    fireEvent.click(screen.getByTestId('trajectory-replay-cancel'))
    expect(screen.queryByTestId('trajectory-replay-dialog')).toBeNull()
    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()

    // 再次打开恢复默认 1×。
    fireEvent.click(replayButton())
    expect(screen.getByTestId('trajectory-replay-speed-1').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('trajectory-replay-estimate').textContent).toBe(
      i18n.t('solo:trajectory.replayEstimatedDuration', { time: '10s' }),
    )
    fireEvent.click(screen.getByTestId('trajectory-replay-speed-0.25'))
    expect(screen.getByTestId('trajectory-replay-estimate').textContent).toBe(
      i18n.t('solo:trajectory.replayEstimatedDuration', { time: formatDuration(10_000 / 0.25) }),
    )
    await confirmReplay()
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][0]).toEqual(longTrajectory.samples)
    expect(mocks.trajectoryReplay.mock.calls[0][1]).toBe(0.25)
  })

  it('passes the default 1× multiplier to trajectoryReplay without using the global speed', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][0]).toEqual(saved.samples)
    expect(mocks.trajectoryReplay.mock.calls[0][1]).toBe(1)
  })

  it('starts with initial approach progress, updates from frames, and clears on success', async () => {
    const trajectory = makeTrajectory({
      samples: [sample(0, 0), sample(1, 0.1), sample(2, 0.2)],
    })
    seed([trajectory])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: false, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()

    expect(active).toHaveBeenLastCalledWith(true)
    const progress = () => screen.getByTestId('trajectory-progress')
    expect(progress().getAttribute('aria-valuenow')).toBe('1')
    expect(progress().getAttribute('aria-valuemax')).toBe('3')
    expect(
      screen.getByText(i18n.t('solo:trajectory.replaying', { current: 1, total: 3 })),
    ).toBeTruthy()
    expect(screen.getByTestId('trajectory-replay-phase').textContent).toBe(
      i18n.t('solo:trajectory.replayStage.approach'),
    )
    expect(screen.getByTestId('trajectory-replay-time').textContent).toBe('0s / 2s')

    emitProgress({
      phase: 'stream',
      current: 2,
      total: 3,
      elapsedMs: 1_250,
      durationMs: 2_000,
    })
    expect(progress().getAttribute('aria-valuenow')).toBe('2')
    expect(
      screen.getByText(i18n.t('solo:trajectory.replaying', { current: 2, total: 3 })),
    ).toBeTruthy()
    expect(screen.getByTestId('trajectory-replay-phase').textContent).toBe(
      i18n.t('solo:trajectory.replayStage.stream'),
    )
    expect(screen.getByTestId('trajectory-replay-time').textContent).toBe('1s / 2s')

    emitProgress({
      phase: 'hold',
      current: 3,
      total: 3,
      elapsedMs: 2_000,
      durationMs: 2_000,
    })
    expect(progress().getAttribute('aria-valuenow')).toBe('3')
    expect(screen.getByTestId('trajectory-replay-phase').textContent).toBe(
      i18n.t('solo:trajectory.replayStage.hold'),
    )

    await resolveDeferred(replay, okResult({ frames: 200, elapsedMs: 2_000, total: 3 }))
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayDone'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    expect(replayButton()).toBeTruthy()
    expect(mocks.trajectoryStop).not.toHaveBeenCalled()
  })

  it('floats the replay progress strip over the list body without an in-flow notice', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()

    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    const strip = screen.getByTestId('trajectory-replay-panel')
    expect(strip.className).toContain('absolute')
    expect(strip.className).toContain('z-10')
    expect(strip.className).toContain('bg-card')
    expect(strip.className).toContain('shadow')
    expect(strip.className).not.toContain('backdrop')
    expect(strip.getAttribute('role')).toBe('status')
    expect(strip.parentElement?.className).toContain('relative')
    expect(screen.getByTestId('trajectory-panel').className).toContain('relative')
    // The strip lives inside the list body, below the header and pending row.
    expect(strip.parentElement?.contains(screen.getByTestId('trajectory-row-saved'))).toBe(true)
    // Scroll padding keeps rows scrollable above the floating strip.
    const list = screen.getByTestId('trajectory-row-saved').parentElement
    expect(list?.className).toContain('pb-24')
    expect(list?.style.paddingBottom).toBe('6rem')
    await resolveDeferred(replay, okResult())
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.className).not.toContain('pb-24')
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.style.paddingBottom).toBe('')
  })

  it('pads the scroll list so the last row and its stop button stay reachable under the strip', async () => {
    const second = makeTrajectory({
      id: 'second',
      name: 'Second path',
      samples: [sample(0, 0.2), sample(1, 0.3)],
    })
    seed([saved, second])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    renderPanel({ zeroGravity: false })

    startReplayOnRow('second')
    await confirmReplay()

    const lastRow = screen.getByTestId('trajectory-row-second')
    const list = lastRow.parentElement
    expect(list?.className).toContain('overflow-y-auto')
    expect(list?.className).toContain('pb-24')
    const stop = within(lastRow).getByRole('button', {
      name: i18n.t('solo:trajectory.stopReplay'),
    }) as HTMLButtonElement
    expect(stop.disabled).toBe(false)
    expect(screen.getByTestId('trajectory-replay-panel').className).toContain('absolute')

    await resolveDeferred(replay, okResult())
    expect(screen.getByTestId('trajectory-row-second').parentElement?.className).not.toContain(
      'pb-24',
    )
  })

  it('treats an interrupted result as stopped/cancelled', async () => {
    seed([saved])
    mocks.trajectoryReplay.mockResolvedValueOnce(okResult({ interrupted: true }))
    const active = vi.fn()
    renderPanel({ zeroGravity: false, onReplayActiveChange: active })
    fireEvent.click(replayButton())
    await confirmReplay()

    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopped'),
      { id: NOTICE_ID },
    )
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(screen.queryByTestId('trajectory-replay-failure')).toBeNull()
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('keeps last progress and shows stage, sample index/total and structured cause on stream failure', async () => {
    const trajectory = makeTrajectory({
      samples: Array.from({ length: 50 }, (_, i) => sample(i * 0.1, i * 0.01)),
    })
    seed([trajectory])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: false, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()
    emitProgress({
      phase: 'stream',
      current: 10,
      total: 50,
      elapsedMs: 1_000,
      durationMs: 5_000,
    })
    expect(screen.getByTestId('trajectory-progress').getAttribute('aria-valuenow')).toBe('10')

    const failure = Object.assign(new Error('trajectory replay failed'), {
      err: {
        kind: 'TrajectoryReplayError',
        msg: '流式回放失败',
        stage: 'stream',
        sampleIndex: 10,
        sampleTotal: 50,
        elapsedMs: 1_000,
        causeKind: 'MotionTimeoutError',
        causeMsg: '未到位, 超时 15.0s',
      },
    })
    await rejectDeferred(replay, failure)

    const expected = i18n.t('solo:trajectory.replayFailedDetailed', {
      stage: i18n.t('solo:trajectory.replayStage.stream'),
      index: 10,
      total: 50,
      message: i18n.t('common:errors.motionTimeout'),
    })
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(expected, { id: NOTICE_ID })
    // 失败后进度面板保留最后一次进度、失败详情，并浮在列表上方。
    const strip = screen.getByTestId('trajectory-replay-panel')
    expect(strip.className).toContain('absolute')
    expect(strip.className).toContain('z-10')
    expect(strip.className).toContain('bg-card')
    expect(strip.getAttribute('role')).toBe('alert')
    expect(screen.getByTestId('trajectory-replay-failure').textContent).toBe(expected)
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.className).toContain('pb-48')
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.style.paddingBottom).toBe('12rem')
    const progress = screen.getByTestId('trajectory-progress')
    expect(progress.getAttribute('aria-valuenow')).toBe('10')
    expect(progress.getAttribute('aria-valuemax')).toBe('50')
    expect(
      screen.getByText(`${i18n.t('solo:trajectory.replayFailedLabel')} · 10/50`),
    ).toBeTruthy()
    expect(screen.getByTestId('trajectory-replay-time').textContent).toBe('1s / 5s')
    // 回放已不再进行：其它行的回放/改名/删除恢复可用，运动锁释放。
    expect(active).toHaveBeenLastCalledWith(false)
    expect(replayButton().disabled).toBe(false)
  })

  it('keeps failure details until dismissed and clears them on the next replay', async () => {
    seed([saved])
    mocks.trajectoryReplay
      .mockRejectedValueOnce(new Error('controller busy'))
      .mockResolvedValueOnce(okResult())
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()

    const expected = i18n.t('solo:trajectory.replayFailed', { message: 'controller busy' })
    expect(screen.getByTestId('trajectory-replay-failure').textContent).toBe(expected)
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.className).toContain('pb-48')
    const dismiss = screen.getByRole('button', { name: i18n.t('solo:trajectory.dismiss') })
    fireEvent.click(dismiss)
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(screen.queryByTestId('trajectory-replay-failure')).toBeNull()
    expect(screen.getByTestId('trajectory-row-saved').parentElement?.className).not.toContain('pb-48')

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(screen.queryByTestId('trajectory-replay-failure')).toBeNull()
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayDone'),
      { id: NOTICE_ID },
    )
  })

  it('formats structured failures without a stage or with a raw cause message', async () => {
    seed([saved])
    mocks.trajectoryReplay.mockRejectedValueOnce(
      Object.assign(new Error('failed'), {
        err: {
          kind: 'TrajectoryReplayError',
          sampleIndex: 2,
          sampleTotal: 5,
          causeMsg: 'J6 抖动超限',
        },
      }),
    )
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()

    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayFailedAtSample', {
        index: 2,
        total: 5,
        message: 'J6 抖动超限',
      }),
      { id: NOTICE_ID },
    )
  })

  it('shows the actual message for generic failures and keeps progress visible', async () => {
    seed([saved])
    mocks.trajectoryReplay.mockRejectedValueOnce(new Error('controller busy'))
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()

    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayFailed', { message: 'controller busy' }),
      { id: NOTICE_ID },
    )
    expect(screen.getByTestId('trajectory-replay-panel')).toBeTruthy()
    expect(screen.getByTestId('trajectory-replay-failure').textContent).toBe(
      i18n.t('solo:trajectory.replayFailed', { message: 'controller busy' }),
    )
    expect(screen.getByTestId('trajectory-progress')).toBeTruthy()
  })

  it('formats a structured outer error kind through formatArmError when there is no cause', async () => {
    seed([saved])
    mocks.trajectoryReplay.mockRejectedValueOnce(
      Object.assign(new Error('serial bug'), {
        err: { kind: 'TransportError', msg: '串口断开' },
      }),
    )
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()

    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayFailed', {
        message: i18n.t('common:errors.transportError'),
      }),
      { id: NOTICE_ID },
    )
  })

  it('keeps stopping state until trajectoryStop resolves, then clears and shows stopped', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    const stop = deferred<{ stopped: boolean }>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    mocks.trajectoryStop.mockImplementationOnce(() => stop.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: false, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(active).toHaveBeenLastCalledWith(true)

    fireEvent.click(stopReplayButton())
    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(1)
    // 停止未确认前：按钮变成「停止中…」且禁用，进度仍在，未释放运动锁。
    const stoppingButton = screen.getByRole('button', {
      name: i18n.t('solo:trajectory.stopping'),
    }) as HTMLButtonElement
    expect(stoppingButton.disabled).toBe(true)
    expect(stoppingButton.getAttribute('aria-busy')).toBe('true')
    expect(stoppingButton.title).toBe(i18n.t('solo:trajectory.stopping'))
    expect(screen.getByTestId('trajectory-stopping')).toBeTruthy()
    expect(screen.getByTestId('trajectory-progress')).toBeTruthy()
    expect(active).toHaveBeenCalledTimes(1)

    await resolveDeferred(stop, { stopped: true })
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(toastMocks.success).toHaveBeenCalledTimes(1)
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopped'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
    expect(replayButton()).toBeTruthy()

    // 在途的 trajectory_replay 应答晚到：已被过期丢弃，不覆盖停止提示。
    await resolveDeferred(replay, okResult({ interrupted: true }))
    expect(toastMocks.success).toHaveBeenCalledTimes(1)
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopped'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenCalledTimes(2)
  })

  it('shows stopped notice without error when trajectoryStop reports stopped:false', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    mocks.trajectoryStop.mockResolvedValueOnce({ stopped: false })
    renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    await clickAndFlush(stopReplayButton())

    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopped'),
      { id: NOTICE_ID },
    )
    expect(toastMocks.error).not.toHaveBeenCalled()
  })

  it('shows stop failure, clears stopping, and keeps replay active so the operator can retry', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    const stop = deferred<{ stopped: boolean }>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    mocks.trajectoryStop.mockImplementationOnce(() => stop.promise)
    const active = vi.fn()
    renderPanel({ zeroGravity: false, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()
    fireEvent.click(stopReplayButton())

    await rejectDeferred(stop, new Error('stop timeout'))
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopFailed', { message: 'stop timeout' }),
      { id: NOTICE_ID },
    )
    // 停止失败：仍在回放中，进度保留，按钮可再次点击重试，运动锁不释放。
    expect(screen.getByTestId('trajectory-progress')).toBeTruthy()
    expect(stopReplayButton().disabled).toBe(false)
    expect(active).toHaveBeenCalledTimes(1)

    const retryStop = deferred<{ stopped: boolean }>()
    mocks.trajectoryStop.mockImplementationOnce(() => retryStop.promise)
    fireEvent.click(stopReplayButton())
    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(2)
    await resolveDeferred(retryStop, { stopped: true })
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.stopped'),
      { id: NOTICE_ID },
    )
    expect(active).toHaveBeenLastCalledWith(false)
  })

  it('cancels replay, calls trajectoryStop, and shows faultStopped when a fault appears', async () => {
    const trajectory = makeTrajectory({
      samples: [sample(0), sample(1, 0.1), sample(2, 0.2)],
    })
    seed([trajectory])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const active = vi.fn()
    const { rerender } = renderPanel({ zeroGravity: false, onReplayActiveChange: active })

    fireEvent.click(replayButton())
    await confirmReplay()
    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault
        simMode={false}
        onReplayActiveChange={active}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )

    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(1)
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.faultStopped'),
      { id: NOTICE_ID },
    )
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(active).toHaveBeenLastCalledWith(false)
    await rejectDeferred(replay, new Error('late failure'))
    expect(toastMocks.error).toHaveBeenCalledTimes(1)
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.faultStopped'),
      { id: NOTICE_ID },
    )
  })

  it('cancels replay and calls trajectoryStop when zero gravity turns on', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const { rerender } = renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )

    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-replay-panel')).toBeNull()
    expect(replayButton().disabled).toBe(false)
    expect(replayButton().title).toBe(i18n.t('solo:trajectory.replayWillExitZeroGravity'))
    await resolveDeferred(replay, okResult({ interrupted: true }))
    expect(toastMocks.success).not.toHaveBeenCalled()
    expect(toastMocks.error).not.toHaveBeenCalled()
  })

  it('calls trajectoryStop on disable but not on disconnect or sim mode', async () => {
    // 失能：仍连着、不是仿真 —— 要发停止命令。
    seed([saved])
    const replay1 = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay1.promise)
    const first = renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    first.rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled={false}
        connected
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(1)
    first.unmount()

    cleanup()
    mocks.listeners = []
    mocks.progressListeners = []
    mocks.trajectoryStop.mockClear()

    // 断线：connected=false，不应该向已断的会话发停止命令。
    seed([saved])
    const replay2 = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay2.promise)
    const second = renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    second.rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected={false}
        fault={false}
        simMode={false}
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(mocks.trajectoryStop).not.toHaveBeenCalled()
    second.unmount()

    cleanup()
    mocks.listeners = []
    mocks.progressListeners = []

    // 仿真模式：同样不发。
    seed([saved])
    const replay3 = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay3.promise)
    const third = renderPanel({ zeroGravity: false })
    fireEvent.click(replayButton())
    await confirmReplay()
    third.rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode
        onEnterZeroGravity={mocks.enterZeroGravity}
        onExitZeroGravity={mocks.exitZeroGravity}
      />,
    )
    expect(mocks.trajectoryStop).not.toHaveBeenCalled()
    third.unmount()
  })

  it('stops the arm on unmount while replaying', async () => {
    seed([saved])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    const { unmount } = renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(screen.getByTestId('trajectory-progress')).toBeTruthy()

    unmount()
    expect(mocks.trajectoryStop).toHaveBeenCalledTimes(1)
    await resolveDeferred(replay, okResult({ interrupted: true }))
  })

  it('disables other rows and controls while a replay is active', async () => {
    const second = makeTrajectory({
      id: 'second',
      name: 'Second path',
      samples: [sample(0, 0.2), sample(1, 0.3)],
    })
    seed([saved, second])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    renderPanel({ zeroGravity: false })

    startReplayOnRow('saved')
    await confirmReplay()

    const firstRow = within(screen.getByTestId('trajectory-row-saved'))
    const secondRow = within(screen.getByTestId('trajectory-row-second'))
    expect(
      (secondRow.getByRole('button', { name: i18n.t('solo:trajectory.replay') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (secondRow.getByRole('button', { name: i18n.t('solo:trajectory.rename') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (secondRow.getByRole('button', { name: i18n.t('solo:trajectory.delete') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      firstRow.getByRole('button', { name: i18n.t('solo:trajectory.stopReplay') }),
    ).toBeTruthy()
    expect(
      (firstRow.getByRole('button', { name: i18n.t('solo:trajectory.rename') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)

    await resolveDeferred(replay, okResult())
  })
})

describe('TrajectoryPanel library', () => {
  it('shows the creation date alongside sample count and recorded duration', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    expect(screen.getByText(/2 个采样/)).toBeTruthy()
    expect(screen.getByText(/录制 1s/)).toBeTruthy()
    expect(screen.getByText(new RegExp(formatTimestamp(saved.createdAt)))).toBeTruthy()
  })

  it('renames a trajectory through an in-app dialog', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.rename') }),
    )
    const input = screen.getByTestId(
      'trajectory-rename-input',
    ) as HTMLInputElement
    expect(input.value).toBe('Saved path')

    fireEvent.change(input, { target: { value: '   ' } })
    expect(
      (screen.getByTestId('trajectory-rename-confirm') as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.change(input, { target: { value: '  New name  ' } })
    await clickAndFlush(screen.getByTestId('trajectory-rename-confirm'))

    expect(screen.queryByTestId('trajectory-rename-dialog')).toBeNull()
    expect(screen.getByText('New name')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].name).toBe('New name')
  })

  it('shows saveFailed when renaming cannot be persisted to daemon or storage', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.rename') }),
    )
    fireEvent.change(screen.getByTestId('trajectory-rename-input'), {
      target: { value: 'New name' },
    })
    mocks.saveDaemon.mockResolvedValueOnce(false)
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota')
      })
    await clickAndFlush(screen.getByTestId('trajectory-rename-confirm'))
    spy.mockRestore()

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.saveFailed'),
      { id: NOTICE_ID },
    )
    expect(screen.getByText('Saved path')).toBeTruthy()
    expect(screen.queryByText('New name')).toBeNull()
  })

  it('requires confirmation before deleting a trajectory', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.delete') }),
    )
    const dialog = screen.getByTestId('trajectory-delete-dialog')
    expect(within(dialog).getByText(new RegExp(saved.name))).toBeTruthy()
    expect(screen.getByText(saved.name)).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-delete-cancel'))
    expect(screen.queryByTestId('trajectory-delete-dialog')).toBeNull()
    expect(screen.getByText(saved.name)).toBeTruthy()

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.delete') }),
    )
    await clickAndFlush(screen.getByTestId('trajectory-delete-confirm'))

    expect(screen.queryByText(saved.name)).toBeNull()
    expect(screen.queryByTestId('trajectory-row-saved')).toBeNull()
    expect(
      screen.getByText(i18n.t('solo:trajectory.empty')),
    ).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored).toHaveLength(0)
  })
})

describe('TrajectoryPanel editor', () => {
  it('opens a saved trajectory with sample index, time and joints without sending motion', () => {
    const trajectory = makeTrajectory({
      samples: [
        { t: 0, q: [0.1, 0.2, 0.3, 0], dq: [0, 0, 0, 0] },
        { t: 0.5, q: [0.4, 0.5, 0.6, 0], dq: [0, 0, 0, 0] },
      ],
    })
    seed([trajectory])
    renderPanel({ zeroGravity: false })

    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    const dialog = screen.getByTestId('trajectory-editor-dialog')
    expect(within(dialog).getByText(/Saved path/)).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-row-1').textContent).toContain('0.000')
    expect(screen.getByTestId('trajectory-editor-row-1').textContent).toContain('0.100')
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.500')
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.600')
    // 关节列数随轨迹的关节数变化（这条是 4 轴）。
    expect(within(dialog).getByText('J4')).toBeTruthy()
    expect(within(dialog).queryByText('J5')).toBeNull()

    expect(mocks.trajectoryReplay).not.toHaveBeenCalled()
    expect(mocks.trajectoryStop).not.toHaveBeenCalled()
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(mocks.trajectoryRecordStop).not.toHaveBeenCalled()
    expect(mocks.enterZeroGravity).not.toHaveBeenCalled()
    expect(mocks.saveDaemon).not.toHaveBeenCalled()
  })

  it('paginates long recordings and jumps to a sample by index', () => {
    const total = TRAJECTORY_EDITOR_PAGE_SIZE * 2 + 5
    const samples = Array.from({ length: total }, (_, i) => sample(i * 0.01, i * 0.01))
    seed([makeTrajectory({ samples })])
    renderPanel({ zeroGravity: false })

    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    expect(screen.getByTestId('trajectory-editor-page').textContent).toBe(
      i18n.t('solo:trajectory.editorPageRange', {
        from: 1,
        to: TRAJECTORY_EDITOR_PAGE_SIZE,
        total,
      }),
    )
    expect(screen.queryByTestId(`trajectory-editor-row-${TRAJECTORY_EDITOR_PAGE_SIZE + 1}`)).toBeNull()

    fireEvent.click(screen.getByTestId('trajectory-editor-next'))
    expect(
      screen.getByTestId(`trajectory-editor-row-${TRAJECTORY_EDITOR_PAGE_SIZE + 1}`),
    ).toBeTruthy()
    fireEvent.click(screen.getByTestId('trajectory-editor-prev'))
    expect(screen.getByTestId('trajectory-editor-row-1')).toBeTruthy()

    fireEvent.change(screen.getByTestId('trajectory-editor-jump'), {
      target: { value: String(total) },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-jump-go'))
    expect(screen.getByTestId(`trajectory-editor-row-${total}`)).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-selected').textContent).toContain(String(total))

    fireEvent.change(screen.getByTestId('trajectory-editor-jump'), {
      target: { value: String(total + 1) },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-jump-go'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorJumpInvalid', { total }),
    )
  })

  it('edits a sample, persists via daemon and localStorage, survives reload and replays edited data', async () => {
    const trajectory = makeTrajectory({
      samples: [
        { t: 0, q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] },
        { t: 1, q: [0.1, 0, 0, 0, 0, 0, 0], dq: [0.1, 0, 0, 0, 0, 0, 0] },
        { t: 2, q: [0.3, 0, 0, 0, 0, 0, 0], dq: [0.2, 0, 0, 0, 0, 0, 0] },
      ],
    })
    seed([trajectory])
    mocks.saveDaemon.mockResolvedValue(true)
    const first = renderPanel({ zeroGravity: false })

    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    fireEvent.change(screen.getByTestId('trajectory-editor-q-1'), {
      target: { value: '0.2' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.200')

    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    const sent = mocks.saveDaemon.mock.calls[0][0] as Trajectory[]
    expect(sent[0].id).toBe('saved')
    expect(sent[0].name).toBe('Saved path')
    expect(sent[0].createdAt).toBe(SAVED_AT)
    expect(sent[0].samples[1]).toEqual({
      t: 1,
      q: [0.2, 0, 0, 0, 0, 0, 0],
      // 编辑点按相邻采样点中心差分重算 dq：(0.3 - 0) / (2 - 0)。
      dq: [0.15, 0, 0, 0, 0, 0, 0],
    })
    expect(sent[0].samples.map((s) => s.t)).toEqual([0, 1, 2])
    expect(screen.queryByTestId('trajectory-editor-dialog')).toBeNull()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached).toEqual(sent)

    // 模拟重新加载页面：新面板从 localStorage 缓存恢复编辑后的轨迹。
    first.unmount()
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.200')
    fireEvent.click(screen.getByTestId('trajectory-editor-cancel'))

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
    expect(mocks.trajectoryReplay.mock.calls[0][0]).toEqual(sent[0].samples)
    expect(mocks.trajectoryReplay.mock.calls[0][1]).toBe(1)

    // 打开、编辑、保存全程不下发任何运动命令。
    expect(mocks.trajectoryStop).not.toHaveBeenCalled()
    expect(mocks.trajectoryRecord).not.toHaveBeenCalled()
    expect(mocks.trajectoryRecordStop).not.toHaveBeenCalled()
    expect(mocks.enterZeroGravity).not.toHaveBeenCalled()
  })

  it('rejects invalid numbers and out-of-soft-limit values before applying an edit', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))

    const input = screen.getByTestId('trajectory-editor-q-1') as HTMLInputElement
    expect(input.value).toBe('0.1')

    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorInvalidNumber', { index: 2, joint: 1 }),
    )
    expect(screen.queryByTestId('trajectory-editor-dirty')).toBeNull()

    fireEvent.change(input, { target: { value: 'Infinity' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorInvalidNumber', { index: 2, joint: 1 }),
    )

    fireEvent.change(input, { target: { value: '2.9' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorOutOfLimit', {
        index: 2,
        joint: 1,
        min: -2.809547,
        max: 2.809547,
      }),
    )
    expect(screen.queryByTestId('trajectory-editor-dirty')).toBeNull()
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.100')

    // J4 软限位非对称（上限 0.017547 rad）。
    fireEvent.change(input, { target: { value: '0.1' } })
    fireEvent.change(screen.getByTestId('trajectory-editor-q-4'), {
      target: { value: '0.02' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorOutOfLimit', {
        index: 2,
        joint: 4,
        min: -3.071547,
        max: 0.017547,
      }),
    )

    fireEvent.change(screen.getByTestId('trajectory-editor-q-4'), {
      target: { value: '0' },
    })
    fireEvent.change(input, { target: { value: '0.25' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.queryByTestId('trajectory-editor-error')).toBeNull()
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('0.250')
  })

  it('deletes a sample and trims head/tail while preserving remaining timestamps', async () => {
    const trajectory = makeTrajectory({
      samples: [
        sample(0, 0),
        sample(0.5, 0.1),
        sample(1, 0.2),
        sample(1.5, 0.3),
        sample(2, 0.4),
      ],
    })
    seed([trajectory])
    mocks.saveDaemon.mockResolvedValue(true)
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))

    fireEvent.click(screen.getByTestId('trajectory-editor-row-3'))
    fireEvent.click(screen.getByTestId('trajectory-editor-delete-sample'))
    expect(screen.getByTestId('trajectory-editor-summary').textContent).toContain('4 个采样')
    expect(screen.getByTestId('trajectory-editor-row-3').textContent).toContain('1.500')
    expect(screen.getByTestId('trajectory-editor-row-4').textContent).toContain('2.000')

    // 非法裁剪（会裁光全部点 / 负数）给出提示且不改草稿。
    fireEvent.change(screen.getByTestId('trajectory-editor-trim-head'), {
      target: { value: '4' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-trim-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorTrimInvalid'),
    )
    expect(screen.getByTestId('trajectory-editor-summary').textContent).toContain('4 个采样')
    fireEvent.change(screen.getByTestId('trajectory-editor-trim-head'), {
      target: { value: '-1' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-trim-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorTrimInvalid'),
    )

    fireEvent.change(screen.getByTestId('trajectory-editor-trim-head'), {
      target: { value: '1' },
    })
    fireEvent.change(screen.getByTestId('trajectory-editor-trim-tail'), {
      target: { value: '1' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-trim-apply'))
    expect(screen.queryByTestId('trajectory-editor-error')).toBeNull()
    expect(screen.getByTestId('trajectory-editor-page').textContent).toContain('共 2 点')
    expect(screen.getByTestId('trajectory-editor-row-1').textContent).toContain('0.500')
    expect(screen.getByTestId('trajectory-editor-row-2').textContent).toContain('1.500')

    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    const sent = mocks.saveDaemon.mock.calls[0][0] as Trajectory[]
    expect(sent[0].samples.map((s) => s.t)).toEqual([0.5, 1.5])
    expect(sent[0].samples.map((s) => s.q[0])).toEqual([0.1, 0.3])
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached[0].samples.map((s) => s.t)).toEqual([0.5, 1.5])
  })

  it('rejects saving when fewer than 2 samples remain', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-1'))
    fireEvent.click(screen.getByTestId('trajectory-editor-delete-sample'))

    expect(screen.getByTestId('trajectory-editor-page').textContent).toContain('共 1 点')
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorTooFew', { min: 2 }),
    )
    expect(
      (screen.getByTestId('trajectory-editor-delete-sample') as HTMLButtonElement).disabled,
    ).toBe(true)

    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    expect(mocks.saveDaemon).not.toHaveBeenCalled()
    expect(screen.getByTestId('trajectory-editor-dialog')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].samples).toHaveLength(2)
  })

  it('discards edits only after confirming on cancel', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    fireEvent.change(screen.getByTestId('trajectory-editor-q-1'), {
      target: { value: '0.5' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-editor-cancel'))
    expect(screen.getByTestId('trajectory-editor-discard-dialog')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-dialog')).toBeTruthy()
    // 继续编辑：保留草稿与弹窗。
    fireEvent.click(screen.getByTestId('trajectory-editor-discard-cancel'))
    expect(screen.queryByTestId('trajectory-editor-discard-dialog')).toBeNull()
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-editor-cancel'))
    fireEvent.click(screen.getByTestId('trajectory-editor-discard-confirm'))
    expect(screen.queryByTestId('trajectory-editor-dialog')).toBeNull()
    expect(mocks.saveDaemon).not.toHaveBeenCalled()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].samples).toEqual(saved.samples)

    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    expect((screen.getByTestId('trajectory-editor-q-1') as HTMLInputElement).value).toBe('0.1')
  })

  it('closes directly on cancel when there are no unsaved edits', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-cancel'))
    expect(screen.queryByTestId('trajectory-editor-discard-dialog')).toBeNull()
    expect(screen.queryByTestId('trajectory-editor-dialog')).toBeNull()
  })

  it('asks for confirmation before closing via the close button or Escape', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    // 尚未点「应用修改」的输入也算未保存改动。
    fireEvent.change(screen.getByTestId('trajectory-editor-q-1'), {
      target: { value: '0.5' },
    })
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:close') }))
    expect(screen.getByTestId('trajectory-editor-discard-dialog')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-dialog')).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-editor-discard-cancel'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('trajectory-editor-discard-dialog')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-dialog')).toBeTruthy()
  })

  it('validates edits against daemon-reported joint limits with built-in fallback', () => {
    seed([saved])
    renderPanel({ zeroGravity: false, jointLimits: [{ min: -0.5, max: 0.5 }] })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    expect(screen.getByTestId('trajectory-editor-q-1').closest('label')?.title).toBe(
      '-0.5..0.5 rad',
    )

    const input = screen.getByTestId('trajectory-editor-q-1') as HTMLInputElement
    fireEvent.change(input, { target: { value: '0.6' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorOutOfLimit', {
        index: 2,
        joint: 1,
        min: -0.5,
        max: 0.5,
      }),
    )
    expect(screen.queryByTestId('trajectory-editor-dirty')).toBeNull()

    // 自定义限位内可应用；未提供限位的 J2 回退到内置 JOINT_LIMITS。
    fireEvent.change(input, { target: { value: '0.2' } })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.queryByTestId('trajectory-editor-error')).toBeNull()
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()
    fireEvent.change(screen.getByTestId('trajectory-editor-q-2'), {
      target: { value: '2.9' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorOutOfLimit', {
        index: 2,
        joint: 2,
        min: -1.727547,
        max: 1.727547,
      }),
    )
  })

  it('selects samples with the keyboard and labels the sample table', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    const table = screen.getByRole('table', {
      name: i18n.t('solo:trajectory.editorTableLabel', { name: saved.name }),
    })
    for (const header of within(table).getAllByRole('columnheader')) {
      expect(header.getAttribute('scope')).toBe('col')
    }
    const row2 = screen.getByTestId('trajectory-editor-row-2')
    expect(row2.getAttribute('tabindex')).toBe('0')
    row2.focus()
    fireEvent.keyDown(row2, { key: 'Enter' })
    expect(screen.getByTestId('trajectory-editor-selected').textContent).toContain('2')
    expect(row2.getAttribute('aria-selected')).toBe('true')
    const row1 = screen.getByTestId('trajectory-editor-row-1')
    fireEvent.keyDown(row1, { key: ' ' })
    expect(screen.getByTestId('trajectory-editor-selected').textContent).toContain('1')
    expect(row1.getAttribute('aria-selected')).toBe('true')
  })

  it('shows the specific validation error returned by the save handler', async () => {
    const onSave = vi.fn().mockResolvedValue({
      ok: false,
      validation: { code: 'outOfLimit', index: 0, joint: 0, min: -0.5, max: 0.5 },
    })
    render(
      <TrajectoryEditorDialog
        trajectory={saved}
        locked={false}
        onCancel={vi.fn()}
        onSave={onSave}
      />,
    )
    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.editorErrorOutOfLimit', {
        index: 1,
        joint: 1,
        min: -0.5,
        max: 0.5,
      }),
    )
    expect(screen.queryByText(i18n.t('solo:trajectory.saveFailed'))).toBeNull()
  })

  it('keeps the editor open with saveFailed when persistence fails', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    fireEvent.change(screen.getByTestId('trajectory-editor-q-1'), {
      target: { value: '0.2' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))

    mocks.saveDaemon.mockResolvedValueOnce(false)
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    spy.mockRestore()

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-editor-dialog')).toBeTruthy()
    expect(screen.getByTestId('trajectory-editor-error').textContent).toBe(
      i18n.t('solo:trajectory.saveFailed'),
    )
    expect(screen.getByTestId('trajectory-editor-dirty')).toBeTruthy()
  })

  it('blocks editing while a replay is active', async () => {
    const second = makeTrajectory({
      id: 'second',
      name: 'Second path',
      samples: [sample(0, 0.2), sample(1, 0.3)],
    })
    seed([saved, second])
    const replay = deferred<TrajectoryReplayResult>()
    mocks.trajectoryReplay.mockImplementationOnce(() => replay.promise)
    renderPanel({ zeroGravity: false })

    startReplayOnRow('saved')
    await confirmReplay()
    for (const id of ['saved', 'second']) {
      const btn = screen.getByTestId(`trajectory-edit-${id}`) as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe(i18n.t('solo:trajectory.editLocked'))
      fireEvent.click(btn)
    }
    expect(screen.queryByTestId('trajectory-editor-dialog')).toBeNull()
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)

    await resolveDeferred(replay, okResult())
    expect(
      (screen.getByTestId('trajectory-edit-saved') as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it('does not let a late daemon load overwrite an edited save', async () => {
    seed([saved])
    const remote = makeTrajectory({ id: 'remote', name: 'Stale remote' })
    const load = deferred<Trajectory[] | null>()
    mocks.loadDaemon.mockImplementationOnce(() => load.promise)
    mocks.saveDaemon.mockResolvedValue(true)
    renderPanel({ zeroGravity: false })

    fireEvent.click(screen.getByTestId('trajectory-edit-saved'))
    fireEvent.click(screen.getByTestId('trajectory-editor-row-2'))
    fireEvent.change(screen.getByTestId('trajectory-editor-q-1'), {
      target: { value: '0.2' },
    })
    fireEvent.click(screen.getByTestId('trajectory-editor-apply'))
    await clickAndFlush(screen.getByTestId('trajectory-editor-save'))
    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)

    await resolveDeferred(load, [remote])
    expect(screen.getByTestId('trajectory-row-saved')).toBeTruthy()
    expect(screen.queryByTestId('trajectory-row-remote')).toBeNull()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached[0].samples[1].q[0]).toBe(0.2)
    expect(cached.some((t) => t.id === 'remote')).toBe(false)
  })
})

describe('TrajectoryPanel daemon library sync', () => {
  it('uses the daemon list as authoritative on mount and caches it locally', async () => {
    seed([saved])
    const remote = makeTrajectory({
      id: 'remote',
      name: 'Remote path',
      samples: [sample(0, 0.4), sample(2, 0.5)],
    })
    mocks.loadDaemon.mockResolvedValueOnce([remote])
    renderPanel({ zeroGravity: false })
    await flush()

    expect(mocks.loadDaemon).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('trajectory-row-remote')).toBeTruthy()
    expect(screen.queryByTestId('trajectory-row-saved')).toBeNull()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached).toEqual([remote])
    expect(mocks.saveDaemon).not.toHaveBeenCalled()
  })

  it('migrates the local library to the daemon when the daemon store is empty', async () => {
    seed([saved])
    mocks.loadDaemon.mockResolvedValueOnce([])
    mocks.saveDaemon.mockResolvedValueOnce(true)
    renderPanel({ zeroGravity: false })
    await flush()

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    expect(mocks.saveDaemon.mock.calls[0][0]).toEqual([saved])
    expect(screen.getByTestId('trajectory-row-saved')).toBeTruthy()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached).toEqual([saved])
  })

  it('keeps the local library when the daemon store is unavailable', async () => {
    seed([saved])
    mocks.loadDaemon.mockResolvedValueOnce(null)
    renderPanel({ zeroGravity: false })
    await flush()

    expect(screen.getByTestId('trajectory-row-saved')).toBeTruthy()
    expect(mocks.saveDaemon).not.toHaveBeenCalled()
  })

  it('saves pending takes through the daemon and caches localStorage', async () => {
    mocks.saveDaemon.mockResolvedValueOnce(true)
    renderPanel()
    await flush()
    await recordAndSave('Daemon path')

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    const sent = mocks.saveDaemon.mock.calls[0][0] as Trajectory[]
    expect(sent).toHaveLength(1)
    expect(sent[0].name).toBe('Daemon path')
    expect(screen.getByText('Daemon path')).toBeTruthy()
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.saved'),
      { id: NOTICE_ID },
    )
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached[0].name).toBe('Daemon path')
  })

  it('still succeeds when the daemon save works but the localStorage cache throws', async () => {
    mocks.saveDaemon.mockResolvedValueOnce(true)
    renderPanel()
    await flush()
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota')
      })
    await recordAndSave('Daemon only')
    spy.mockRestore()

    expect(screen.getByText('Daemon only')).toBeTruthy()
    expect(toastMocks.error).not.toHaveBeenCalled()
  })

  it('persists rename and delete through the daemon and caches localStorage', async () => {
    seed([saved])
    mocks.saveDaemon.mockResolvedValue(true)
    renderPanel({ zeroGravity: false })
    await flush()

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.rename') }),
    )
    fireEvent.change(screen.getByTestId('trajectory-rename-input'), {
      target: { value: 'Renamed' },
    })
    await clickAndFlush(screen.getByTestId('trajectory-rename-confirm'))
    expect(mocks.saveDaemon.mock.calls[0][0]).toEqual([{ ...saved, name: 'Renamed' }])
    let cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached[0].name).toBe('Renamed')

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.delete') }),
    )
    await clickAndFlush(screen.getByTestId('trajectory-delete-confirm'))
    expect(mocks.saveDaemon.mock.calls[1][0]).toEqual([])
    cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached).toEqual([])
  })

  it('falls back to localStorage when the daemon save fails', async () => {
    seed([saved])
    mocks.saveDaemon.mockResolvedValueOnce(false)
    renderPanel({ zeroGravity: false })
    await flush()

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.rename') }),
    )
    fireEvent.change(screen.getByTestId('trajectory-rename-input'), {
      target: { value: 'Local fallback' },
    })
    await clickAndFlush(screen.getByTestId('trajectory-rename-confirm'))

    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Local fallback')).toBeTruthy()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached[0].name).toBe('Local fallback')
  })

  it('does not let a late daemon load overwrite a newer local save', async () => {
    seed([saved])
    const remote = makeTrajectory({ id: 'remote', name: 'Stale remote' })
    const load = deferred<Trajectory[] | null>()
    mocks.loadDaemon.mockImplementationOnce(() => load.promise)
    mocks.saveDaemon.mockResolvedValue(true)
    renderPanel()
    expect(screen.getByTestId('trajectory-row-saved')).toBeTruthy()

    await recordAndSave('Fresh path')
    expect(screen.getByText('Fresh path')).toBeTruthy()
    expect(mocks.saveDaemon).toHaveBeenCalledTimes(1)

    await resolveDeferred(load, [remote])
    expect(screen.getByText('Fresh path')).toBeTruthy()
    expect(screen.queryByText('Stale remote')).toBeNull()
    const cached = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(cached.some((t) => t.name === 'Fresh path')).toBe(true)
    expect(cached.some((t) => t.name === 'Stale remote')).toBe(false)
  })

  it('localizes precondition and stop replay failure stages', async () => {
    seed([saved])
    mocks.trajectoryReplay
      .mockRejectedValueOnce(
        Object.assign(new Error('pre'), {
          err: {
            kind: 'TrajectoryReplayError',
            msg: 'check failed',
            stage: 'precondition',
          },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('stop'), {
          err: { kind: 'TrajectoryReplayError', msg: 'hold failed', stage: 'stop' },
        }),
      )
    renderPanel({ zeroGravity: false })
    await flush()

    fireEvent.click(replayButton())
    await confirmReplay()
    const precheck = i18n.t('solo:trajectory.replayFailedAtStage', {
      stage: i18n.t('solo:trajectory.replayStage.precondition'),
      message: 'check failed',
    })
    expect(screen.queryByTestId('trajectory-notice')).toBeNull()
    expect(toastMocks.error).toHaveBeenLastCalledWith(precheck, { id: NOTICE_ID })
    expect(screen.getByTestId('trajectory-replay-failure').textContent).toBe(precheck)
    expect(screen.getByTestId('trajectory-replay-failure').textContent).not.toContain(
      'precondition',
    )

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(toastMocks.error).toHaveBeenLastCalledWith(
      i18n.t('solo:trajectory.replayFailedAtStage', {
        stage: i18n.t('solo:trajectory.replayStage.stop'),
        message: 'hold failed',
      }),
      { id: NOTICE_ID },
    )
  })
})

describe('TrajectoryPanel gripper zero gravity during recording', () => {
  const panel = (overrides: Partial<Parameters<typeof TrajectoryPanel>[0]> = {}) => (
    <TrajectoryPanel
      zeroGravity
      enabled
      connected
      fault={false}
      simMode={false}
      onEnterZeroGravity={mocks.enterZeroGravity}
      onExitZeroGravity={mocks.exitZeroGravity}
      {...overrides}
    />
  )

  it('switches the gripper to zero gravity when recording starts and restores holding on stop', async () => {
    connectGripper()
    const { rerender } = renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(mocks.setZeroGravity).toHaveBeenCalledWith(true)
    expect(screen.queryByTestId('trajectory-gripper-zero-gravity')).toBeNull()

    // The gripper state frame arrives showing zero gravity.
    connectGripper({ state: 'released' })
    rerender(panel())
    expect(screen.getByTestId('trajectory-gripper-zero-gravity')).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0), sample(0.1)]))
    await flush()
    expect(mocks.setZeroGravity).toHaveBeenLastCalledWith(false)
  })

  it('does not switch a grasping gripper and says why', () => {
    connectGripper({ state: 'grasping' })
    renderPanel()
    startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(mocks.setZeroGravity).not.toHaveBeenCalled()
    expect(screen.getByTestId('trajectory-gripper-not-zero-gravity')).toBeTruthy()
  })

  it('restores gripper holding before replaying a trajectory with events', async () => {
    connectGripper({ state: 'released' })
    seed([
      makeTrajectory({
        id: 'events',
        events: [{ sampleIndex: 1, action: 'grasp', forceN: 20 }],
      }),
    ])
    renderPanel({ zeroGravity: false })
    startReplayOnRow('events')
    await confirmReplay()
    expect(mocks.setZeroGravity).toHaveBeenCalledWith(false)
    expect(mocks.trajectoryReplay).toHaveBeenCalledTimes(1)
  })

  it('asks before discarding an unsaved pending take and keeps it on cancel', async () => {
    renderPanel()
    const rec = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    emitRecordProgress(2, 100)
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(rec, recordResult([sample(0), sample(0.1)]))
    expect(screen.getByTestId('trajectory-pending')).toBeTruthy()

    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(screen.getByTestId('trajectory-discard-pending-dialog')).toBeTruthy()
    expect(mocks.trajectoryRecord).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('trajectory-discard-pending-cancel'))
    expect(screen.queryByTestId('trajectory-discard-pending-dialog')).toBeNull()
    expect(screen.getByTestId('trajectory-pending')).toBeTruthy()

    const second = startRecordingMock()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    fireEvent.click(screen.getByTestId('trajectory-discard-pending-confirm'))
    expect(mocks.trajectoryRecord).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('trajectory-pending')).toBeNull()
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    await resolveDeferred(second, recordResult([sample(0), sample(0.1)]))
  })

  it('shows the recording guidance and the pre-record gripper reason', () => {
    renderPanel()
    expect(screen.getByTestId('trajectory-events-guidance').textContent).toBe(
      i18n.t('solo:trajectory.eventsGuidance'),
    )
    expect(screen.getByTestId('trajectory-precheck-reason').textContent).toBe(
      i18n.t('solo:trajectory.eventsGripperDisconnected'),
    )
  })
})
