import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import {
  formatTimestamp,
  TRAJECTORY_STORAGE_KEY,
  type Trajectory,
} from './trajectory'

const mocks = vi.hoisted(() => ({
  state: { q: [0, 0, 0, 0, 0, 0, 0] } as { q: number[] },
  listeners: [] as Array<() => void>,
  movej: vi.fn(),
  stopJog: vi.fn(),
}))

vi.mock('@/lib/arm', () => ({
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
    movej: mocks.movej,
    stopJog: mocks.stopJog,
  },
  isMotionSuperseded: (err: unknown) =>
    err instanceof Error && err.name === 'MotionSupersededError',
}))

const { TrajectoryPanel } = await import('./TrajectoryPanel')

let now = 1_000

type Deferred = {
  promise: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (err: unknown) => void
}

function deferred(): Deferred {
  let resolve!: (value: unknown) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<unknown>((res, rej) => {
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
      speed={50}
      {...overrides}
    />,
  )
}

function sample(q0: number) {
  mocks.state = { q: [q0, 0, 0, 0, 0, 0, 0] }
  act(() => {
    for (const cb of [...mocks.listeners]) cb()
  })
}

const SAVED_AT = new Date(2026, 4, 6, 7, 8).getTime()

function makeTrajectory(overrides: Partial<Trajectory> = {}): Trajectory {
  return {
    id: 'saved',
    name: 'Saved path',
    points: [
      [0, 0, 0, 0, 0, 0, 0],
      [0.1, 0, 0, 0, 0, 0, 0],
    ],
    createdAt: SAVED_AT,
    durationMs: 1_000,
    ...overrides,
  }
}

const saved = makeTrajectory()

function seed(trajectories: Trajectory[]) {
  localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify(trajectories))
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

async function clickAndFlush(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function resolveDeferred(d: Deferred) {
  await act(async () => {
    d.resolve(null)
    for (let i = 0; i < 10; i++) await Promise.resolve()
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
  fireEvent.click(
    row.getByRole('button', { name: i18n.t('solo:trajectory.replay') }),
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('zh')
  localStorage.clear()
  mocks.state = { q: [0, 0, 0, 0, 0, 0, 0] }
  mocks.listeners = []
  mocks.movej.mockReset().mockResolvedValue(null)
  mocks.stopJog.mockReset().mockResolvedValue(null)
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
  it('requires zero gravity before recording', () => {
    renderPanel({ zeroGravity: false })
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('disables recording while the arm is in a fault state', () => {
    renderPanel({ fault: true })
    expect(
      (screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('records, stops, and saves a trajectory to the library', async () => {
    renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()
    expect(screen.getByTestId('trajectory-recording-indicator')).toBeTruthy()

    for (let i = 0; i < 4; i++) {
      now += 60
      sample(i / 10)
    }
    fireEvent.click(screen.getByTestId('trajectory-stop'))

    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'My path' },
    })
    fireEvent.click(screen.getByTestId('trajectory-save'))

    expect(screen.getByText('My path')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored).toHaveLength(1)
    expect(stored[0].name).toBe('My path')
    expect(stored[0].points.length).toBeGreaterThan(1)
  })

  it('discards a recording when zero gravity ends', () => {
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    now += 60
    sample(0.1)

    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault={false}
        simMode={false}
        speed={50}
      />,
    )

    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.getByText(i18n.t('solo:trajectory.dragEnded'))).toBeTruthy()
  })

  it('discards a recording and shows a notice when a fault appears', () => {
    const { rerender } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    now += 60
    sample(0.1)

    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled
        connected
        fault
        simMode={false}
        speed={50}
      />,
    )

    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.getByText(i18n.t('solo:trajectory.faultStopped'))).toBeTruthy()
  })

  it('refuses to save at 10 entries and keeps the pending take', () => {
    const full = Array.from({ length: 10 }, (_, i) =>
      makeTrajectory({ id: `t${i}`, name: `Path ${i}`, durationMs: 0 }),
    )
    seed(full)
    renderPanel()
    expect(screen.getByTestId('trajectory-count').textContent).toContain('10/10')

    fireEvent.click(screen.getByTestId('trajectory-record'))
    for (let i = 0; i < 3; i++) {
      now += 60
      sample(i / 10)
    }
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'Overflow' },
    })
    fireEvent.click(screen.getByTestId('trajectory-save'))

    expect(screen.getByText(i18n.t('solo:trajectory.libraryFull'))).toBeTruthy()
    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored).toHaveLength(10)
    expect(stored.some((t) => t.name === 'Overflow')).toBe(false)
  })

  it('shows saveFailed and keeps the pending take when storage throws', () => {
    renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    for (let i = 0; i < 3; i++) {
      now += 60
      sample(i / 10)
    }
    fireEvent.click(screen.getByTestId('trajectory-stop'))
    fireEvent.change(screen.getByTestId('trajectory-name'), {
      target: { value: 'Doomed' },
    })

    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota')
      })
    fireEvent.click(screen.getByTestId('trajectory-save'))
    spy.mockRestore()

    expect(screen.getByText(i18n.t('solo:trajectory.saveFailed'))).toBeTruthy()
    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    expect(localStorage.getItem(TRAJECTORY_STORAGE_KEY)).toBeNull()
  })

  it('stops recording on unmount and releases its timers', () => {
    const { unmount } = renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(mocks.listeners.length).toBeGreaterThan(0)
    unmount()
    expect(mocks.listeners).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('TrajectoryPanel replay', () => {
  it('disables replay in zero gravity with an exit hint', () => {
    seed([saved])
    renderPanel()
    const btn = replayButton()
    expect(btn.disabled).toBe(true)
    expect(btn.title).toBe(i18n.t('solo:trajectory.needExitZeroGravity'))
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
        speed={50}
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
        speed={50}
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
        speed={50}
      />,
    )
    expect(replayButton().disabled).toBe(false)
  })

  it('requires confirmation and shows trajectory details before replaying', async () => {
    seed([saved])
    renderPanel({ zeroGravity: false, speed: 80 })

    fireEvent.click(replayButton())
    const dialog = screen.getByTestId('trajectory-replay-dialog')
    expect(within(dialog).getByText(saved.name)).toBeTruthy()
    expect(
      within(dialog).getByText(new RegExp(formatTimestamp(saved.createdAt))),
    ).toBeTruthy()
    expect(mocks.movej).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('trajectory-replay-cancel'))
    expect(screen.queryByTestId('trajectory-replay-dialog')).toBeNull()
    expect(mocks.movej).not.toHaveBeenCalled()

    fireEvent.click(replayButton())
    await confirmReplay()

    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expect(mocks.movej.mock.calls[0][0]).toEqual(saved.points[0])
    // Speed 80% is capped at 50%.
    expect(mocks.movej.mock.calls[0][1]).toBe(0.5)
    expect(mocks.movej.mock.calls[0][2]).toEqual({ supersede: true })
  })

  it('uses the configured speed factor below the 50% cap', async () => {
    seed([makeTrajectory({ durationMs: 0 })])
    renderPanel({ zeroGravity: false, speed: 20 })
    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej.mock.calls[0][1]).toBe(0.2)
  })

  it('replays points strictly sequentially, waiting for each movej', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
        [0.2, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expect(mocks.movej.mock.calls[0][0]).toEqual(trajectory.points[0])

    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    await resolveDeferred(calls[0])
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    expect(mocks.movej.mock.calls[1][0]).toEqual(trajectory.points[1])

    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(2)

    await resolveDeferred(calls[1])
    expect(mocks.movej).toHaveBeenCalledTimes(3)
    expect(mocks.movej.mock.calls[2][0]).toEqual(trajectory.points[2])

    await resolveDeferred(calls[2])
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
    expect(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.replay') }),
    ).toBeTruthy()
  })

  it('preserves taught pacing using the replay schedule', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
        [0.2, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 2_000,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    await resolveDeferred(calls[0])
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    await advance(900)
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    await advance(100)
    expect(mocks.movej).toHaveBeenCalledTimes(2)

    await resolveDeferred(calls[1])
    await advance(900)
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    await advance(100)
    expect(mocks.movej).toHaveBeenCalledTimes(3)

    await resolveDeferred(calls[2])
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
  })

  it('proceeds immediately when a movej took longer than its schedule', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 1_000,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    await advance(1_500)
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    await resolveDeferred(calls[0])
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    expect(mocks.movej.mock.calls[1][0]).toEqual(trajectory.points[1])
  })

  it('updates progress after each awaited point and resets on finish', async () => {
    const trajectory = makeTrajectory({ durationMs: 0 })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()

    const progress = () => screen.getByTestId('trajectory-progress')
    expect(progress().getAttribute('role')).toBe('progressbar')
    expect(progress().getAttribute('aria-valuenow')).toBe('0')
    expect(progress().getAttribute('aria-valuemax')).toBe('2')
    expect(
      screen.getByText(
        i18n.t('solo:trajectory.replaying', { current: 0, total: 2 }),
      ),
    ).toBeTruthy()

    await resolveDeferred(calls[0])
    expect(progress().getAttribute('aria-valuenow')).toBe('1')
    expect(
      screen.getByText(
        i18n.t('solo:trajectory.replaying', { current: 1, total: 2 }),
      ),
    ).toBeTruthy()

    await resolveDeferred(calls[1])
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
  })

  it('stops replay, calls stopJog, and sends no further points', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
        [0.2, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    renderPanel({ zeroGravity: false, speed: 50 })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    fireEvent.click(
      screen.getByRole('button', {
        name: i18n.t('solo:trajectory.stopReplay'),
      }),
    )
    expect(mocks.stopJog).toHaveBeenCalledWith(0.5)
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()

    await resolveDeferred(calls[0])
    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(i18n.t('solo:trajectory.replayFailed'))).toBeNull()
    expect(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.replay') }),
    ).toBeTruthy()
  })

  it('shows replayFailed and stops on a non-superseded movej error', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
        [0.2, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    mocks.movej
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('controller busy'))
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    await flush()

    expect(screen.getByText(i18n.t('solo:trajectory.replayFailed'))).toBeTruthy()
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
  })

  it('treats a superseded movej error as cancellation, not failure', async () => {
    const trajectory = makeTrajectory({ durationMs: 0 })
    seed([trajectory])
    const superseded = new Error('superseded')
    superseded.name = 'MotionSupersededError'
    mocks.movej.mockRejectedValueOnce(superseded)
    renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    await flush()

    expect(screen.queryByText(i18n.t('solo:trajectory.replayFailed'))).toBeNull()
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
    expect(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.replay') }),
    ).toBeTruthy()
  })

  it('stops replay and shows a notice when a fault appears', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
        [0.2, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    const { rerender } = renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    rerender(
      <TrajectoryPanel
        zeroGravity={false}
        enabled
        connected
        fault
        simMode={false}
        speed={50}
      />,
    )

    expect(screen.getByText(i18n.t('solo:trajectory.faultStopped'))).toBeTruthy()
    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
    expect(replayButton().disabled).toBe(true)

    await resolveDeferred(calls[0])
    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(1)
  })

  it('cancels replay when zero gravity turns on', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    const { rerender } = renderPanel({ zeroGravity: false })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    rerender(
      <TrajectoryPanel
        zeroGravity
        enabled
        connected
        fault={false}
        simMode={false}
        speed={50}
      />,
    )

    expect(screen.queryByTestId('trajectory-progress')).toBeNull()
    expect(replayButton().disabled).toBe(true)
    expect(replayButton().title).toBe(
      i18n.t('solo:trajectory.needExitZeroGravity'),
    )

    await resolveDeferred(calls[0])
    await advance(5_000)
    expect(mocks.movej).toHaveBeenCalledTimes(1)
  })

  it('stops the arm on unmount while replaying', async () => {
    const trajectory = makeTrajectory({
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0.1, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([trajectory])
    const calls: Deferred[] = []
    mocks.movej.mockImplementation(() => {
      const d = deferred()
      calls.push(d)
      return d.promise
    })
    const { unmount } = renderPanel({ zeroGravity: false, speed: 50 })

    fireEvent.click(replayButton())
    await confirmReplay()
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    unmount()
    expect(mocks.stopJog).toHaveBeenCalledWith(0.5)

    await resolveDeferred(calls[0])
    expect(mocks.movej).toHaveBeenCalledTimes(1)
  })

  it('disables other rows while a replay is active', async () => {
    const second = makeTrajectory({
      id: 'second',
      name: 'Second path',
      points: [
        [0.2, 0, 0, 0, 0, 0, 0],
        [0.3, 0, 0, 0, 0, 0, 0],
      ],
      durationMs: 0,
    })
    seed([saved, second])
    const d = deferred()
    mocks.movej.mockImplementationOnce(() => d.promise)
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
      firstRow.getByRole('button', {
        name: i18n.t('solo:trajectory.stopReplay'),
      }),
    ).toBeTruthy()
    expect(
      (firstRow.getByRole('button', { name: i18n.t('solo:trajectory.rename') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    await resolveDeferred(d)
  })
})

describe('TrajectoryPanel library', () => {
  it('shows the creation date alongside points and duration', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })
    expect(
      screen.getByText(new RegExp(formatTimestamp(saved.createdAt))),
    ).toBeTruthy()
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
    fireEvent.click(screen.getByTestId('trajectory-rename-confirm'))

    expect(screen.queryByTestId('trajectory-rename-dialog')).toBeNull()
    expect(screen.getByText('New name')).toBeTruthy()
    const stored = JSON.parse(
      localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]',
    ) as Trajectory[]
    expect(stored[0].name).toBe('New name')
  })

  it('shows saveFailed when renaming cannot be persisted', () => {
    seed([saved])
    renderPanel({ zeroGravity: false })

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('solo:trajectory.rename') }),
    )
    fireEvent.change(screen.getByTestId('trajectory-rename-input'), {
      target: { value: 'New name' },
    })
    const spy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota')
      })
    fireEvent.click(screen.getByTestId('trajectory-rename-confirm'))
    spy.mockRestore()

    expect(screen.getByText(i18n.t('solo:trajectory.saveFailed'))).toBeTruthy()
    expect(screen.getByText('Saved path')).toBeTruthy()
    expect(screen.queryByText('New name')).toBeNull()
  })

  it('requires confirmation before deleting a trajectory', () => {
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
    fireEvent.click(screen.getByTestId('trajectory-delete-confirm'))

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
