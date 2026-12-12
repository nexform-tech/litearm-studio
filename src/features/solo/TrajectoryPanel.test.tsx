import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { TRAJECTORY_STORAGE_KEY, type Trajectory } from './trajectory'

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
  isMotionSuperseded: () => false,
}))

const { TrajectoryPanel } = await import('./TrajectoryPanel')

let now = 1_000

function renderPanel(overrides: Partial<Parameters<typeof TrajectoryPanel>[0]> = {}) {
  return render(
    <TrajectoryPanel
      zeroGravity
      enabled
      connected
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

const saved: Trajectory = {
  id: 'saved',
  name: 'Saved path',
  points: [
    [0, 0, 0, 0, 0, 0, 0],
    [0.1, 0, 0, 0, 0, 0, 0],
  ],
  createdAt: 1,
  durationMs: 1_000,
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
    expect((screen.getByTestId('trajectory-record') as HTMLButtonElement).disabled).toBe(true)
  })

  it('records, stops, and saves a trajectory to the library', async () => {
    renderPanel()
    fireEvent.click(screen.getByTestId('trajectory-record'))
    expect(screen.getByTestId('trajectory-stop')).toBeTruthy()

    for (let i = 0; i < 4; i++) {
      now += 60
      sample(i / 10)
    }
    fireEvent.click(screen.getByTestId('trajectory-stop'))

    expect(screen.getByTestId('trajectory-name')).toBeTruthy()
    fireEvent.change(screen.getByTestId('trajectory-name'), { target: { value: 'My path' } })
    fireEvent.click(screen.getByTestId('trajectory-save'))

    expect(screen.getByText('My path')).toBeTruthy()
    const stored = JSON.parse(localStorage.getItem(TRAJECTORY_STORAGE_KEY) ?? '[]') as Trajectory[]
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
      <TrajectoryPanel zeroGravity={false} enabled connected simMode={false} speed={50} />,
    )

    expect(screen.queryByTestId('trajectory-stop')).toBeNull()
    expect(screen.getByText(i18n.t('solo:trajectory.dragEnded'))).toBeTruthy()
  })
})

describe('TrajectoryPanel replay', () => {
  it('replays a saved trajectory through movej', async () => {
    localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([saved]))
    renderPanel()

    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:trajectory.replay') }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })

    expect(mocks.movej).toHaveBeenCalled()
    expect(mocks.movej.mock.calls[0][0]).toEqual(saved.points[0])
  })

  it('does not replay when the arm is not enabled', () => {
    localStorage.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([saved]))
    renderPanel({ enabled: false })

    expect(
      (screen.getByRole('button', { name: i18n.t('solo:trajectory.replay') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
  })
})
