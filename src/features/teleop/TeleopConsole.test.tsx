import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { TELEOP_CONFIG_KEY } from './teleopConfig'

// Radix 的 Select 在 jsdom 里需要 PointerEvent / ResizeObserver / Pointer Capture。
beforeAll(() => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.releasePointerCapture = () => {}
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.scrollIntoView = () => {}
})

const mocks = vi.hoisted(() => ({
  status: { current: null as Record<string, unknown> | null },
  ownership: { current: null as Record<string, unknown> | null },
  teleopLogs: { current: [] as Array<Record<string, unknown>> },
  armReload: vi.fn(),
  channelReload: vi.fn(),
  takeoverArm: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  takeoverGripper: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  startArm: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  stopArm: vi.fn(async () => ({})),
  startGripper: vi.fn(async (_params?: Record<string, unknown>) => ({})),
  stopGripper: vi.fn(async () => ({})),
  estop: vi.fn(async () => ({})),
  listArms: vi.fn(async (): Promise<Array<{ device: string; serial: string; label: string }>> => []),
}))

vi.mock('@/lib/arm', () => ({
  useArmPorts: () => ({
    ports: ['/dev/ttyACM0', '/dev/ttyACM1'],
    loading: false,
    error: null,
    reload: mocks.armReload,
  }),
  useGripperChannels: () => ({ channels: ['can0', 'can1'], reload: mocks.channelReload }),
  useOwnership: () => mocks.ownership.current,
  formatArmError: () => '',
}))

vi.mock('@/components/PreviewPanel', () => ({
  PreviewPanel: ({
    title,
    headerExtra,
    badge,
    poses,
  }: {
    title: string
    headerExtra?: ReactNode
    badge?: ReactNode
    poses?: { key: string }
  }) => (
    <div data-testid="teleop-preview-card" data-pose-key={poses?.key}>
      <div>{title}</div>
      {headerExtra}
      {badge}
    </div>
  ),
}))

vi.mock('./useTeleop', () => ({
  useTeleopStatus: () => mocks.status.current,
}))

vi.mock('./useTeleopLogs', () => ({
  useTeleopLogs: () => mocks.teleopLogs.current,
}))

vi.mock('./teleopClient', () => ({
  teleopClient: {
    get status() {
      return mocks.status.current
    },
    subscribe: () => () => {},
    takeoverArm: (params?: Record<string, unknown>) => mocks.takeoverArm(params),
    takeoverGripper: (params?: Record<string, unknown>) => mocks.takeoverGripper(params),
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

const gripSnapshot = {
  connected: true, role: 'master', topic: '', openness: 0.5, position_mm: 20, force_n: 1.2,
  travel_mm: 40, frames_sent: 2, frames_received: 0, loop_hz: 50, matching: true,
  frame_age: 0.01, stale: false, watchdog_trips: 0, teleop_active: true, rejected: 0,
  send_failed: 0, fault: '', torque_nm: 0.1, over_torque: false, torque_trips: 0,
  mismatch: '', error: '',
}

function renderConsole(extra?: ReactNode) {
  return render(
    <MemoryRouter>
      <TeleopConsole />
      {extra}
    </MemoryRouter>,
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('zh')
  localStorage.clear()
  mocks.status.current = idleStatus
  mocks.ownership.current = null
  mocks.teleopLogs.current = []
  mocks.armReload.mockClear()
  mocks.channelReload.mockClear()
  mocks.takeoverArm.mockClear()
  mocks.takeoverGripper.mockClear()
  mocks.startArm.mockClear()
  mocks.stopArm.mockClear()
  mocks.startGripper.mockClear()
  mocks.stopGripper.mockClear()
  mocks.estop.mockClear()
  mocks.listArms.mockClear()
})
afterEach(cleanup)

describe('Teleop page', () => {
  it('starts arm teleop without a checkbox and sends the saved config with confirm: true', async () => {
    renderConsole()
    const armCard = screen.getByTestId('teleop-arm-control')
    for (const id of [
      'teleop-leader-port',
      'teleop-follower-port',
      'teleop-arm-peer',
      'teleop-arm-id',
      'teleop-start-arm',
    ]) {
      expect(armCard.contains(screen.getByTestId(id))).toBe(true)
    }
    expect(screen.queryByTestId('teleop-confirm')).toBeNull()
    expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', false)

    fireEvent.click(screen.getByTestId('teleop-leader-port'))
    fireEvent.click(screen.getByRole('option', { name: '/dev/ttyACM0' }))
    fireEvent.click(screen.getByTestId('teleop-follower-port'))
    fireEvent.click(screen.getByRole('option', { name: '/dev/ttyACM1' }))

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

  it('takes over ownership without starting teleop, then leaves Start and Stop explicit', async () => {
    mocks.ownership.current = {
      revision: 1,
      devices: [{
        id: 'arm:serial', kind: 'arm', label: 'serial', owner: 'manual',
        ownerLabel: '手动控制', mode: 'exclusive', since: null, abnormal: null,
      }],
    }
    renderConsole()
    expect(screen.getByTestId('teleop-arm-ownership')).toBeTruthy()
    expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', true)
    const takeover = screen.getByRole('button', { name: '接管' })
    expect(takeover).toHaveProperty('disabled', false)

    fireEvent.click(takeover)
    await waitFor(() => expect(mocks.takeoverArm).toHaveBeenCalledTimes(1))
    expect(mocks.takeoverArm.mock.calls[0][0] as Record<string, unknown>).toMatchObject({
      leaderPort: '',
      followerPort: '',
    })
    expect(mocks.startArm).not.toHaveBeenCalled()
    cleanup()

    // 已接管、未启动：冲突横幅消失，启动与停止都可用。
    mocks.ownership.current = {
      revision: 2,
      devices: [{
        id: 'arm:serial', kind: 'arm', label: 'serial', owner: 'teleop',
        ownerLabel: '同构遥操作', mode: 'exclusive', since: null, abnormal: null,
      }],
    }
    renderConsole()
    expect(screen.queryByTestId('teleop-arm-ownership')).toBeNull()
    expect(screen.getByTestId('teleop-arm-state').textContent).toBe('已接管 · 未启动')
    expect(screen.getByTestId('teleop-start-arm')).toHaveProperty('disabled', false)
    const stop = screen.getByTestId('teleop-stop-arm')
    expect(stop).toHaveProperty('disabled', false)
    fireEvent.click(stop)
    await waitFor(() => expect(mocks.stopArm).toHaveBeenCalledTimes(1))
    cleanup()

    mocks.ownership.current = {
      revision: 3,
      devices: [{
        id: 'gripper:can0:8', kind: 'gripper', label: 'can0 · 0x08', owner: 'manual',
        ownerLabel: '手动控制', mode: 'exclusive', since: null, abnormal: null,
      }],
    }
    renderConsole()
    expect(screen.getByTestId('teleop-grip-ownership')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '接管' }))
    await waitFor(() => expect(mocks.takeoverGripper).toHaveBeenCalledTimes(1))
    expect(mocks.takeoverGripper.mock.calls[0][0] as Record<string, unknown>).toMatchObject({
      leaderChannel: '',
      followerChannel: '',
    })
    expect(mocks.startGripper).not.toHaveBeenCalled()
  })

  it('prefills leader/follower ports when two arms are found and no config was saved yet', async () => {
    const arms = [
      { device: '/dev/ttyACM0', serial: 'S1', label: '/dev/ttyACM0 · S/N S1' },
      { device: '/dev/ttyACM2', serial: 'S2', label: '/dev/ttyACM2 · S/N S2' },
    ]
    mocks.listArms.mockResolvedValueOnce(arms)
    renderConsole()
    await waitFor(() =>
      expect(screen.getByTestId('teleop-leader-port').textContent).toContain('/dev/ttyACM0'),
    )
    expect(screen.getByTestId('teleop-follower-port').textContent).toContain('/dev/ttyACM2')
    cleanup()

    localStorage.setItem(
      TELEOP_CONFIG_KEY,
      JSON.stringify({ leaderPort: '/dev/ttyACM9', followerPort: '' }),
    )
    mocks.listArms.mockResolvedValueOnce(arms)
    renderConsole()
    await waitFor(() => expect(mocks.listArms).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('teleop-leader-port').textContent).toContain('/dev/ttyACM9')
    expect(screen.getByTestId('teleop-follower-port').textContent).not.toContain('/dev/ttyACM2')
  })

  it('renders live arm state and offers Stop while running', async () => {
    mocks.status.current = {
      ...idleStatus,
      arm: { active: true, master: armSnapshot, slave: null, error: null },
    }
    renderConsole()
    expect(screen.getByTestId('teleop-arm-master')).toBeTruthy()
    expect(screen.getByText('已发 10 帧', { exact: false })).toBeTruthy()

    const start = screen.getByTestId('teleop-start-arm')
    const stop = screen.getByTestId('teleop-stop-arm')
    expect(start).toHaveProperty('disabled', true)
    expect(stop).toHaveProperty('disabled', false)
    fireEvent.click(stop)
    await waitFor(() => expect(mocks.stopArm).toHaveBeenCalledTimes(1))
  })

  it('starts gripper teleoperation independently with its own config', async () => {
    renderConsole()
    const gripCard = screen.getByTestId('teleop-grip-control')
    for (const id of [
      'teleop-leader-channel',
      'teleop-follower-channel',
      'teleop-grip-peer',
      'teleop-grip-id',
      'teleop-toggle-torque',
      'teleop-align',
      'teleop-start-grip',
    ]) {
      expect(gripCard.contains(screen.getByTestId(id))).toBe(true)
    }
    expect(screen.getByTestId('teleop-stop-grip')).toHaveProperty('disabled', true)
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

  it('renders the arm preview and switches between leader and follower', () => {
    mocks.status.current = {
      ...idleStatus,
      arm: { active: true, master: armSnapshot, slave: null, error: null },
    }
    renderConsole()
    expect(screen.getByText('机械臂预览')).toBeTruthy()
    expect(screen.getByTestId('teleop-preview-card').getAttribute('data-pose-key')).toBe('slave')
    expect(screen.getByTestId('teleop-preview-badge').textContent).toBe('未连接')

    fireEvent.click(screen.getByRole('radio', { name: '主臂' }))
    expect(screen.getByTestId('teleop-preview-card').getAttribute('data-pose-key')).toBe('master')
    expect(screen.getByTestId('teleop-preview-badge').textContent).toBe('数据源 · 主臂')

    fireEvent.click(screen.getByRole('radio', { name: '从臂' }))
    expect(screen.getByTestId('teleop-preview-card').getAttribute('data-pose-key')).toBe('slave')
    expect(screen.getByTestId('teleop-preview-badge').textContent).toBe('未连接')
  })

  it('merges status into one card, compacts idle/disconnected state, and derives health alerts', () => {
    renderConsole()
    expect(screen.getByTestId('teleop-device-status')).toBeTruthy()
    expect(screen.getByText('设备状态')).toBeTruthy()
    expect(screen.getByText('未在遥操')).toBeTruthy()
    expect(screen.queryByTestId('teleop-arm-master')).toBeNull()
    expect(screen.queryByTestId('teleop-grip-master')).toBeNull()
    cleanup()

    mocks.status.current = {
      ...idleStatus,
      arm: { active: false, master: armSnapshot, slave: null, error: null },
    }
    renderConsole()
    expect(screen.getByTestId('teleop-arm-master')).toBeTruthy()
    expect(screen.getByText('夹爪未连接')).toBeTruthy()
    expect(screen.queryByTestId('teleop-grip-master')).toBeNull()
    cleanup()

    const slaveSnapshot = {
      ...armSnapshot,
      role: 'slave',
      frames_sent: 0,
      frames_received: 8,
      matching: false,
      frame_age: 0.4,
      watchdog_trips: 2,
      rejects: 3,
    }
    mocks.status.current = {
      ...idleStatus,
      arm: {
        active: true,
        master: { ...armSnapshot, matching: false },
        slave: slaveSnapshot,
        error: null,
      },
      gripper: {
        active: false,
        master: { ...gripSnapshot, stale: true, over_torque: true, rejected: 1, mismatch: 'grip id mismatch' },
        slave: null,
        error: null,
      },
    }
    renderConsole()
    expect(screen.getByTestId('teleop-arm-master')).toBeTruthy()
    expect(screen.getByTestId('teleop-arm-slave')).toBeTruthy()
    expect(screen.getByTestId('teleop-grip-master')).toBeTruthy()
    expect(screen.getByTestId('teleop-device-alerts').textContent).toContain('项告警')
    expect(screen.getByText('从臂未匹配主臂')).toBeTruthy()
    expect(screen.getByText('从臂帧龄 400 ms')).toBeTruthy()
    expect(screen.getByText('看门狗超时 2 次')).toBeTruthy()
    expect(screen.getByText('拒绝帧 3')).toBeTruthy()
    expect(screen.getByText('夹爪看门狗持位')).toBeTruthy()
    expect(screen.getByText('夹爪限力保持')).toBeTruthy()
    expect(screen.getAllByText('grip id mismatch').length).toBeGreaterThan(0)
    expect(screen.getByText('夹爪拒绝或发送失败 1 次')).toBeTruthy()
  })

  it('keeps E-STOP in the console, enabled for arm or gripper activity; top bar shows status only', async () => {
    renderConsole(<TeleopTopBar />)
    expect(screen.queryByTestId('teleop-topbar-estop')).toBeNull()
    expect(screen.getByTestId('teleop-topbar-status').textContent).toContain('待机')
    expect(screen.getByTestId('teleop-topbar-owner').textContent).toContain('空闲')
    expect(screen.getByTestId('teleop-estop')).toHaveProperty('disabled', true)
    expect(mocks.estop).not.toHaveBeenCalled()
    cleanup()

    mocks.status.current = {
      ...idleStatus,
      arm: { active: true, master: armSnapshot, slave: null, error: null },
    }
    renderConsole(<TeleopTopBar />)
    expect(screen.getByTestId('teleop-topbar-status').textContent).toContain('机械臂遥操中')
    expect(screen.getByTestId('teleop-topbar-owner').textContent).toContain('同构遥操')
    const armEstop = screen.getByTestId('teleop-estop')
    expect(armEstop).toHaveProperty('disabled', false)
    fireEvent.click(armEstop)
    await waitFor(() => expect(mocks.estop).toHaveBeenCalledTimes(1))
    cleanup()

    mocks.status.current = {
      ...idleStatus,
      gripper: { active: true, master: null, slave: null, error: null },
    }
    renderConsole(<TeleopTopBar />)
    expect(screen.getByTestId('teleop-topbar-status').textContent).toContain('夹爪遥操中')
    expect(screen.getByTestId('teleop-estop')).toHaveProperty('disabled', false)
  })

  it('shows another controller as the current owner in the top bar', () => {
    mocks.ownership.current = {
      revision: 1,
      devices: [{
        id: 'arm:serial', kind: 'arm', label: 'serial', owner: 'manual',
        ownerLabel: '手动控制', mode: 'exclusive', since: null, abnormal: null,
      }],
    }
    render(
      <MemoryRouter>
        <TeleopTopBar />
      </MemoryRouter>,
    )
    const owner = screen.getByTestId('teleop-topbar-owner')
    expect(owner.textContent).toContain('当前控制方')
    expect(owner.textContent).toContain('手动控制')
  })

  it('renders recent teleop logs from the shared stream and links to the filtered Logs page', () => {
    mocks.teleopLogs.current = [
      {
        id: 2, seq: 2, event: 'teleop.follower', kind: 'teleop', body: 'follower ready',
        severity: 'INFO', severityNumber: 9, tsNs: 1_700_000_000_000_000_000, ts: '',
        traceId: null, spanId: null, service: '', version: '', host: '', pid: 0, thread: '',
        source: '', fields: { worker: 'slave' },
      },
      {
        id: 1, seq: 1, event: 'teleop.leader', kind: 'teleop', body: 'leader started',
        severity: 'WARN', severityNumber: 13, tsNs: 1_700_000_000_000_000_000, ts: '',
        traceId: null, spanId: null, service: '', version: '', host: '', pid: 0, thread: '',
        source: '', fields: { worker: 'master' },
      },
    ]
    renderConsole()
    const rows = screen.getAllByTestId('teleop-log-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('follower ready')
    expect(rows[0].textContent).toContain('[slave]')
    expect(rows[0].textContent).toMatch(/\d{1,2}:\d{2}:\d{2}/)
    expect(rows[1].textContent).toContain('leader started')
    expect(rows[1].textContent).toContain('[master]')

    const link = screen.getByTestId('teleop-open-logs')
    expect(link.getAttribute('href')).toBe('/log?kind=teleop')
    expect(link.textContent).toContain('查看更多')
  })
})
