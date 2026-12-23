import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

const mocks = vi.hoisted(() => ({
  status: { current: null as Record<string, unknown> | null },
  ownership: { current: null as Record<string, unknown> | null },
  startArm: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  stopArm: vi.fn(async () => ({})),
  startGripper: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  stopGripper: vi.fn(async () => ({})),
  estop: vi.fn(async () => ({})),
  listArms: vi.fn(async () => []),
}))

vi.mock('@/lib/arm', () => ({
  useArmPorts: () => ({ ports: ['/dev/ttyACM0', '/dev/ttyACM1'], loading: false, error: null, reload: vi.fn() }),
  useGripperChannels: () => ({ channels: ['can0', 'can1'], reload: vi.fn() }),
  useOwnership: () => mocks.ownership.current,
  formatArmError: () => '',
}))

vi.mock('./useTeleop', () => ({
  useTeleopStatus: () => mocks.status.current,
}))

vi.mock('./teleopClient', () => ({
  teleopClient: {
    startArm: (params?: Record<string, unknown>) => mocks.startArm(params),
    stopArm: () => mocks.stopArm(),
    startGripper: (params?: Record<string, unknown>) => mocks.startGripper(params),
    stopGripper: () => mocks.stopGripper(),
    estop: () => mocks.estop(),
    listArms: () => mocks.listArms(),
  },
}))

const { TeleopConsole } = await import('./TeleopConsole')
const { TeleopTopBar } = await import('@/layout/TeleopTopBar')

const idleStatus = {
  t: 'teleop_state',
  fake: true,
  arm: { active: false, master: null, slave: null, error: null },
  gripper: { active: false, master: null, slave: null, error: null },
  ports: { arm: 17447, gripper: 17448 },
  logs: [],
}

const armSnapshot = {
  connected: true, role: 'master', firmware: 'Litearm1.8.0-7J',
  q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0], tau: [1, 1, 1, 1, 1, 1, 1],
  t_mos: [30, 30, 30, 30, 30, 30, 30], t_coil: [28, 28, 28, 28, 28, 28, 28],
  err: [1, 1, 1, 1, 1, 1, 1], mode_name: 'MOVE_J', enabled: true, faulted: false,
  joint_fault: 0, flags: 0, flag_names: [], seq: 1, state_hz: 50, link_hz: 200,
  teleop_active: true, frames_sent: 10, frames_received: 0, matching: true,
  frame_age: null, watchdog_trips: 0, rejects: 0, payload_mass: 0, payload_com: [], error: '',
}

beforeEach(async () => {
  await i18n.changeLanguage('zh')
  localStorage.clear()
  mocks.status.current = idleStatus
  mocks.ownership.current = null
  mocks.startArm.mockClear()
  mocks.stopArm.mockClear()
  mocks.startGripper.mockClear()
  mocks.stopGripper.mockClear()
  mocks.estop.mockClear()
})
afterEach(cleanup)

describe('Teleop page', () => {
  it('gates starting arm teleop on the safety confirmation and sends the saved config', async () => {
    render(<TeleopConsole />)
    expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', true)

    fireEvent.change(screen.getByTestId('teleop-leader-port'), { target: { value: '/dev/ttyACM0' } })
    fireEvent.change(screen.getByTestId('teleop-follower-port'), { target: { value: '/dev/ttyACM1' } })
    fireEvent.click(screen.getByTestId('teleop-confirm'))
    await waitFor(() => expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByTestId('teleop-start-arm'))
    await waitFor(() => expect(mocks.startArm).toHaveBeenCalledTimes(1))
    expect(mocks.startArm.mock.calls[0][0] as Record<string, unknown>).toMatchObject({
      leaderPort: '/dev/ttyACM0',
      followerPort: '/dev/ttyACM1',
      peer: '127.0.0.1',
      armId: 'armA',
      confirm: true,
    })
  })

  it('shows the ownership conflict and only takeover starts with takeover: true', async () => {
    mocks.ownership.current = {
      revision: 1,
      devices: [{
        id: 'arm:serial', kind: 'arm', label: 'serial', owner: 'manual',
        ownerLabel: '手动控制', mode: 'exclusive', since: null, abnormal: null,
      }],
    }
    render(<TeleopConsole />)
    expect(screen.getByTestId('teleop-arm-ownership')).toBeTruthy()
    expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByTestId('teleop-confirm'))
    const takeover = screen.getByRole('button', { name: '接管并开始遥操' })
    fireEvent.click(takeover)
    await waitFor(() => expect(mocks.startArm).toHaveBeenCalledTimes(1))
    expect(mocks.startArm.mock.calls[0][0] as Record<string, unknown>).toMatchObject({ takeover: true, confirm: true })
  })

  it('renders live arm state and offers Stop while running; top bar E-STOP follows active state', async () => {
    mocks.status.current = {
      ...idleStatus,
      arm: { active: true, master: armSnapshot, slave: null, error: null },
    }
    render(<TeleopConsole />)
    expect(screen.getByTestId('teleop-stop-arm')).toBeTruthy()
    expect(screen.getByText('已发 10 帧', { exact: false })).toBeTruthy()

    render(<TeleopTopBar />)
    const estop = screen.getByTestId('teleop-topbar-estop')
    expect(estop).toHaveProperty('disabled', false)
    fireEvent.click(estop)
    await waitFor(() => expect(mocks.estop).toHaveBeenCalledTimes(1))
  })
  it('starts gripper teleoperation independently with its own config', async () => {
    render(<TeleopConsole />)
    fireEvent.change(screen.getByTestId('teleop-leader-channel'), { target: { value: 'can0' } })
    fireEvent.change(screen.getByTestId('teleop-follower-channel'), { target: { value: 'can1' } })
    fireEvent.click(screen.getByTestId('teleop-start-grip'))
    await waitFor(() => expect(mocks.startGripper).toHaveBeenCalledTimes(1))
    expect((mocks.startGripper.mock.calls[0][0] as Record<string, unknown>)).toMatchObject({
      leaderChannel: 'can0',
      followerChannel: 'can1',
      peer: '127.0.0.1',
      gripId: 'gripA',
      align: true,
      torqueLimitNm: 0,
    })
  })
})
