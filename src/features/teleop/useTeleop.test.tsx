import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

const fake = vi.hoisted(() => {
  const handlers = new Map<string, Set<(msg: Record<string, unknown>) => void>>()
  const lifecycle = new Set<(s: string) => void>()
  return {
    socket: {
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
      sendCmd: vi.fn(async () => ({ ok: true })),
    },
    emit: (tag: string, msg: Record<string, unknown>) => {
      for (const cb of handlers.get(tag) ?? []) cb(msg)
    },
  }
})

vi.mock('@/lib/arm/client', () => ({ armClient: { socket: fake.socket } }))

vi.mock('@/lib/arm', () => ({ useOwnership: () => null }))

const { useTeleopStatus } = await import('./useTeleop')
const { TeleopTopBar } = await import('@/layout/TeleopTopBar')

const stateFrame = {
  t: 'teleop_state',
  fake: false,
  arm: { active: true, master: null, slave: null, error: null },
  gripper: { active: false, master: null, slave: null, error: null },
  ports: { arm: 17447, gripper: 17448 },
  logs: [],
}

function Probe() {
  const status = useTeleopStatus()
  return <div data-testid="probe">{status ? (status.arm.active ? 'active' : 'idle') : 'none'}</div>
}

afterEach(cleanup)

describe('useTeleopStatus', () => {
  it('renders with a stable snapshot after teleop_state and teleop_log', async () => {
    await i18n.changeLanguage('zh')
    render(
      <>
        <TeleopTopBar />
        <Probe />
      </>,
    )
    expect(screen.getByTestId('probe').textContent).toBe('none')

    act(() => fake.emit('teleop_state', stateFrame))
    expect(screen.getByTestId('probe').textContent).toBe('active')

    act(() => fake.emit('teleop_log', {
      t: 'teleop_log', worker: 'master', level: 'INFO', text: 'hello', ts: 1,
    }))
    expect(screen.getByTestId('probe').textContent).toBe('active')
  })
})
