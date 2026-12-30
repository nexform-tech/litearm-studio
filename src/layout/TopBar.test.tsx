import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

afterEach(cleanup)

// Radix 的 Select 会量自己的宽度（`use-size`），指针交互还要 Pointer Capture ——
// jsdom 两样都没有。
beforeAll(() => {
  // jsdom 没有 PointerEvent: 不顶上的话 `fireEvent.pointerDown` 造出来的是没有 `button`
  // 的普通 Event, 而 Radix 的内部判据要看它。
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
  status: { current: 'disconnected' as string },
  conn: { current: null as Record<string, unknown> | null },
  ports: { current: [] as string[] },
  // 顶栏右侧的状态读数全部来自这一帧 —— 测试要能给它换值。
  armState: { current: null as Record<string, unknown> | null },
  motionBusy: { current: false as boolean },
  lastError: { current: null as string | null },
  connectError: { current: null as string | null },
  connectConflict: { current: null as Record<string, unknown> | null },
  armConflict: { current: null as Record<string, unknown> | null },
  clearConnectError: vi.fn(),
  reload: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
}))

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/control' }),
  useNavigate: () => vi.fn(),
}))

vi.mock('@/lib/arm', () => ({
  useArmConnection: () => ({
    status: mocks.status.current,
    conn: mocks.conn.current,
    motionBusy: mocks.motionBusy.current,
    lastError: mocks.lastError.current,
    connectError: mocks.connectError.current,
    connectConflict: mocks.connectConflict.current,
    clearConnectError: mocks.clearConnectError,
    connect: mocks.connect,
    disconnect: mocks.disconnect,
    requestStop: vi.fn(),
  }),
  useArmConflict: () => mocks.armConflict.current,
  useArmState: () => mocks.armState.current,
  useArmPorts: () => ({
    ports: mocks.ports.current,
    loading: false,
    error: null,
    reload: mocks.reload,
  }),
}))

const { TopBar } = await import('./TopBar')
const { getOpError, resetConsoleStatus, setOpError } = await import('@/lib/arm/consoleStatus')

const trigger = () => screen.getByTestId('topbar-port')
const connectButton = () => screen.getByRole('button', { name: /连接|Connect/ })

/** 打开下拉 —— Radix 在 jsdom 里只有 click 这一条路能真的把列表挂出来。 */
function openPicker() {
  fireEvent.click(trigger())
}

/** 打开下拉并点中某一项。 */
function pick(option: string | RegExp) {
  openPicker()
  fireEvent.click(screen.getByRole('option', { name: option }))
}

describe('TopBar port picker', () => {
  beforeEach(() => {
    resetConsoleStatus()
    mocks.status.current = 'disconnected'
    mocks.conn.current = null
    mocks.ports.current = ['/dev/ttyACM0', '/dev/ttyUSB0']
    mocks.armState.current = null
    mocks.motionBusy.current = false
    mocks.lastError.current = null
    mocks.connectError.current = null
    mocks.connectConflict.current = null
    mocks.armConflict.current = null
    vi.clearAllMocks()
  })

  it('connects on the port the operator picked, not on whatever discovery would find', () => {
    // ⚠ 这是这个功能的全部要点: 界面上选了哪个口, daemon 就只连哪个口。
    render(<TopBar />)

    pick('/dev/ttyUSB0')
    fireEvent.click(connectButton())

    expect(mocks.connect).toHaveBeenCalledWith('/dev/ttyUSB0')
  })

  it('sends no port at all when Auto-detect is selected', () => {
    // 没有 port 才是"交给 daemon 自己按顺序解析" —— 发空串会被当成"明确指出一个空路径"。
    render(<TopBar />)

    pick('/dev/ttyUSB0')
    expect(mocks.connect).not.toHaveBeenCalled()
    pick(/自动发现|Auto-detect/)

    fireEvent.click(connectButton())
    expect(mocks.connect).toHaveBeenCalledWith(undefined)
  })

  it('re-enumerates when the dropdown is opened', () => {
    render(<TopBar />)
    expect(mocks.reload).not.toHaveBeenCalled()

    openPicker()
    expect(mocks.reload).toHaveBeenCalled()
  })

  it('locks the picker while an arm is connected, and shows the port it resolved to', () => {
    // 换口必须先断开 (daemon 也会拒绝在途改口), 所以连着的时候这个下拉不该可点。
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J' }
    render(<TopBar />)

    expect(trigger().hasAttribute('disabled')).toBe(true)
    expect(screen.getByText(/\/dev\/ttyACM0 · Litearm1\.8\.0-7J/)).toBeTruthy()
  })

  it('keeps the picked port for a retry after a failed connect', () => {
    // 连不上之后操作员会再点一次「连接」—— 那一次必须还是**同一个口**。否则他以为在
    // 重试, 实际连的是自动发现到的另一台; 更糟的是下拉可能已经变回「自动发现」, 于是
    // 屏幕上没有任何东西说明这次连的是哪台。
    mocks.status.current = 'error'
    render(<TopBar />)

    pick('/dev/ttyUSB0')
    fireEvent.click(connectButton())
    fireEvent.click(connectButton())

    expect(mocks.connect).toHaveBeenNthCalledWith(1, '/dev/ttyUSB0')
    expect(mocks.connect).toHaveBeenNthCalledWith(2, '/dev/ttyUSB0')
    expect(trigger().textContent).toContain('/dev/ttyUSB0')
  })
})

describe('TopBar live arm state', () => {
  beforeEach(() => {
    resetConsoleStatus()
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J' }
    mocks.ports.current = []
    mocks.armState.current = null
    mocks.motionBusy.current = false
    mocks.lastError.current = null
    mocks.connectError.current = null
    mocks.connectConflict.current = null
    mocks.armConflict.current = null
  })

  it('summarises enabled and run state in one chip', () => {
    mocks.armState.current = { enabled: true, state: 'zero_gravity', errs: [0, 0] }
    render(<TopBar />)

    expect(screen.getByTestId('topbar-state').textContent).toContain(
      i18n.t('common:alert.state.zeroGravity'),
    )
    // 没有任何异常时不出现报警 chip —— 「故障：无」这类默认值不再占地方。
    expect(screen.queryByTestId('topbar-alert')).toBeNull()
  })

  it('invents no value before the first state frame arrives', () => {
    render(<TopBar />)

    expect(screen.queryByText('250')).toBeNull()
    expect(screen.getByTestId('topbar-state').textContent).toBe('—')
    expect(screen.queryByTestId('topbar-alert')).toBeNull()
  })

  it('marks a moving run state with a pulsing dot', () => {
    mocks.armState.current = { enabled: true, state: 'moving', errs: [0, 0] }
    render(<TopBar />)

    expect(screen.getByTestId('topbar-moving')).toBeDefined()
  })

  it('marks an in-flight command before the broadcast state changes', () => {
    mocks.armState.current = { enabled: true, state: 'ready', errs: [0, 0] }
    mocks.motionBusy.current = true
    render(<TopBar />)

    expect(screen.getByTestId('topbar-moving')).toBeDefined()
  })

  it('does not mark a ready arm as moving', () => {
    mocks.armState.current = { enabled: true, state: 'ready', errs: [0, 0] }
    render(<TopBar />)

    expect(screen.queryByTestId('topbar-moving')).toBeNull()
    expect(screen.getByTestId('topbar-state').textContent).toContain(
      i18n.t('common:alert.state.enabledIdle'),
    )
  })

  it('prints a state string it does not know verbatim', () => {
    // 固件加了新状态时, 让操作员看到固件真正说的那个词, 而不是一句我们猜的翻译。
    mocks.armState.current = { enabled: false, state: 'calibrating_j2', errs: [] }
    render(<TopBar />)

    expect(screen.getByTestId('topbar-state').textContent).toContain('calibrating_j2')
  })

  it('shows the top-bar clock on the right', () => {
    render(<TopBar />)
    expect(screen.getByTestId('topbar-clock')).toBeDefined()
  })

  it('lists controller and joint faults in one persistent alert, with recovery advice', () => {
    mocks.armState.current = {
      enabled: true, state: 'fault', faulted: true, faultDetail: '到位超时', errs: [8, 9, 0], fault: [],
    }
    render(<TopBar />)

    // 故障时仍带电：状态 chip 说「已使能」，故障细节交给旁边的报警 chip。
    expect(screen.getByTestId('topbar-state').textContent).toContain(
      i18n.t('common:alert.state.enabledOnly'),
    )
    const chip = screen.getByTestId('topbar-alert')
    expect(chip.dataset.tone).toBe('danger')
    expect(chip.textContent).toContain('3')

    fireEvent.click(chip)
    expect(screen.getAllByTestId('alert-item')).toHaveLength(3)
    const popover = screen.getByTestId('alert-popover')
    expect(popover.textContent).toContain(
      i18n.t('solo:fault.controllerDetail', { detail: '到位超时' }),
    )
    expect(popover.textContent).toContain(i18n.t('solo:fault.stateHint'))
  })

  it('shows firmware per-axis reason, remedy and arm hold reason in the alert', () => {
    mocks.armState.current = {
      enabled: true, state: 'fault', faulted: false, faultDetail: '',
      errs: [1, 1, 1, 1], fault: [], jointFault: 0b1000, faultAxes: [3],
      faultDetailAvailable: true, faultReasons: [{ joint: 4, reason: 1 }],
      dropHoldReason: 1,
    }
    render(<TopBar />)

    fireEvent.click(screen.getByTestId('topbar-alert'))
    const popover = screen.getByTestId('alert-popover')
    expect(popover.textContent).toContain(
      i18n.t('solo:fault.jointReason', {
        joint: 4, reason: i18n.t('solo:fault.reason.feedbackStale.title'),
      }),
    )
    expect(popover.textContent).toContain(i18n.t('solo:fault.reason.feedbackStale.action'))
    expect(popover.textContent).toContain(i18n.t('solo:fault.dropHold.feedbackStale.title'))
  })
})

describe('TopBar unified alerts', () => {
  beforeEach(() => {
    resetConsoleStatus()
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J' }
    mocks.ports.current = []
    mocks.armState.current = { enabled: false, state: 'disabled', errs: [] }
    mocks.motionBusy.current = false
    mocks.lastError.current = null
    mocks.connectError.current = null
    mocks.connectConflict.current = null
    mocks.armConflict.current = null
    vi.clearAllMocks()
  })

  it('keeps a failed command visible until dismissed, including a shortcut to activation', () => {
    setOpError({ opKey: 'solo:controlBar.enable', msg: '尚未激活', action: 'activate' })
    render(<TopBar />)

    const chip = screen.getByTestId('topbar-alert')
    expect(chip.textContent).toContain(
      i18n.t('common:alert.opFailed', { op: i18n.t('solo:controlBar.enable') }),
    )
    fireEvent.click(chip)
    expect(screen.getByTestId('alert-action-activate')).toBeTruthy()
    fireEvent.click(screen.getByTestId('alert-dismiss-op'))

    expect(screen.queryByTestId('topbar-alert')).toBeNull()
    expect(getOpError()).toBeNull()
  })

  it('surfaces link problems in the same chip, with warning tone while reconnecting', () => {
    mocks.status.current = 'reconnecting'
    const { rerender } = render(<TopBar />)

    expect(screen.getByTestId('topbar-state').textContent).toBe(
      i18n.t('common:alert.state.offline'),
    )
    expect(screen.getByTestId('topbar-alert').dataset.tone).toBe('warn')
    expect(screen.getByTestId('topbar-alert').textContent).toContain(
      i18n.t('common:alert.link.reconnecting'),
    )

    mocks.status.current = 'disconnected'
    rerender(<TopBar />)
    const chip = screen.getByTestId('topbar-alert')
    expect(chip.dataset.tone).toBe('danger')
    expect(chip.textContent).toContain(i18n.t('common:alert.link.down'))

    fireEvent.click(chip)
    fireEvent.click(screen.getByTestId('alert-action-reconnect'))
    expect(mocks.connect).toHaveBeenCalled()

    mocks.status.current = 'error'
    mocks.lastError.current = '无法连接本地程序'
    rerender(<TopBar />)
    fireEvent.click(screen.getByTestId('topbar-alert'))
    expect(screen.getByTestId('alert-popover').textContent).toContain('无法连接本地程序')
  })

  it('turns a rejected port change into a dismissible link alert without calling it a disconnect', () => {
    mocks.connectError.current = '机械臂已连接在另一个串口上'
    render(<TopBar />)

    const chip = screen.getByTestId('topbar-alert')
    expect(chip.textContent).toContain(i18n.t('common:alert.link.portRejected'))
    expect(screen.getByTestId('topbar-state').textContent).toContain(
      i18n.t('common:alert.state.disabled'),
    )
    fireEvent.click(chip)
    fireEvent.click(screen.getByTestId('alert-dismiss-connect'))
    expect(mocks.clearConnectError).toHaveBeenCalled()
  })
})

describe('TopBar device ownership (issue #334)', () => {
  beforeEach(() => {
    resetConsoleStatus()
    mocks.status.current = 'disconnected'
    mocks.conn.current = null
    mocks.ports.current = ['/dev/ttyACM0']
    mocks.armState.current = null
    mocks.motionBusy.current = false
    mocks.lastError.current = null
    mocks.connectError.current = null
    mocks.connectConflict.current = null
    mocks.armConflict.current = {
      id: 'arm:3244386E3233', kind: 'arm', label: '3244386E3233',
      owner: 'vr', ownerLabel: 'VR', mode: 'exclusive', since: 1, abnormal: null,
    }
    vi.clearAllMocks()
  })

  it('shows the holder, disables Connect and takes over only from the explicit button', () => {
    render(<TopBar />)
    expect(screen.getByTestId('topbar-arm-owner').textContent).toContain(
      i18n.t('common:ownership.holders.vr'),
    )
    expect((document.getElementById('topbar-connect-btn') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(document.getElementById('topbar-takeover-btn')!)
    expect(mocks.connect).toHaveBeenCalledWith(undefined, { takeover: true })
  })

  it('offers takeover from the ownership-conflict alert', () => {
    mocks.armConflict.current = null
    mocks.connectError.current = '设备正由 VR 占用'
    mocks.connectConflict.current = {
      device: { id: 'arm:3244386E3233', kind: 'arm', label: '3244386E3233' },
      holder: { owner: 'vr', label: 'VR', abnormal: null },
    }
    render(<TopBar />)
    const chip = screen.getByTestId('topbar-alert')
    expect(chip.textContent).toContain(i18n.t('common:ownership.conflictTitle'))
    fireEvent.click(chip)
    fireEvent.click(screen.getByTestId('alert-action-takeover'))
    expect(mocks.connect).toHaveBeenCalledWith(undefined, { takeover: true })
  })

  it('explains an external-instance conflict without offering takeover', () => {
    mocks.armConflict.current = null
    mocks.connectError.current = '设备正由另一个 LiteArm Studio 实例占用'
    mocks.connectConflict.current = {
      device: { id: 'arm:3244386E3233', kind: 'arm', label: '3244386E3233' },
      holder: { owner: 'external', label: '另一个实例', abnormal: null },
    }
    render(<TopBar />)
    fireEvent.click(screen.getByTestId('topbar-alert'))
    expect(screen.getByTestId('alert-popover').textContent).toContain(
      i18n.t('common:ownership.holders.external'),
    )
    expect(screen.queryByTestId('alert-action-takeover')).toBeNull()
  })
})
