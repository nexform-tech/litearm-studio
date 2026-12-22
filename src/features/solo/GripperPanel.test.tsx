import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import i18n from '@/i18n'

// vitest 未开 globals：RTL 的自动 cleanup 不会注册。
afterEach(cleanup)

// Radix 的 Slider 会量自己的宽度（`use-size`），jsdom 没有 ResizeObserver；
// 指针拖动还会用 Pointer Capture，jsdom 也没有实现。
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  // Radix 的 Select 打开时会把当前项滚进视野; jsdom 没有这个方法。
  HTMLElement.prototype.scrollIntoView = () => {}
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.releasePointerCapture = () => {}
  HTMLElement.prototype.hasPointerCapture = () => false
})

const mocks = vi.hoisted(() => {
  const conn = { current: null as Record<string, unknown> | null }
  const state = { current: null as Record<string, unknown> | null }
  const calib = { current: null as Record<string, unknown> | null }
  const status = { current: 'disconnected' as string }
  const present = { current: true }
  const available = { current: true as boolean | null }
  const channels = { current: ['can0'] as string[] }
  return {
    conn,
    state,
    calib,
    status,
    present,
    available,
    channels,
    open: vi.fn(),
    close: vi.fn(),
    grasp: vi.fn(),
    setZeroGravity: vi.fn(),
    stop: vi.fn(),
    resetStop: vi.fn(),
    clearFault: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    moveTo: vi.fn(),
    setMotion: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
  }
})

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('@/lib/arm/gripperClient', () => ({
  gripperClient: {
    open: mocks.open,
    close: mocks.close,
    grasp: mocks.grasp,
    setZeroGravity: mocks.setZeroGravity,
    stop: mocks.stop,
    resetStop: mocks.resetStop,
    clearFault: mocks.clearFault,
    enable: mocks.enable,
    disable: mocks.disable,
    moveTo: mocks.moveTo,
    setMotion: mocks.setMotion,
    connect: mocks.connect,
    disconnect: mocks.disconnect,
  },
}))

vi.mock('@/lib/arm/useGripper', () => ({
  useGripperConnection: () => ({
    conn: mocks.conn.current,
    status: mocks.status.current,
    present: mocks.present.current,
    available: mocks.available.current,
    busy: { busy: false, what: '' },
    connect: mocks.connect,
    disconnect: mocks.disconnect,
  }),
  useGripperState: () => mocks.state.current,
  useGripperCalibration: () => mocks.calib.current,
  useGripperAlerts: () => undefined,
  useGripperChannels: () => ({ channels: mocks.channels.current, reload: vi.fn() }),
}))

const { GripperPanel } = await import('./GripperPanel')

function connected(overrides: { conn?: Record<string, unknown>; state?: Record<string, unknown> } = {}) {
  mocks.present.current = true
  mocks.available.current = true
  mocks.status.current = 'connected'
  mocks.conn.current = {
    status: 'connected',
    channel: 'can0',
    canId: 8,
    mount: 'normal',
    declaredMount: 'normal',
    template: null,
    source: 'measured',
    path: '/home/u/.litegrip/can0_calibration.json',
    travelMm: 85,
    closedRad: 1.775959,
    openRad: -0.064279,
    fileRadToMm: 46.73,
    error: null,
    gate: 'READY',
    gateReason: '实测标定',
    ...overrides.conn,
  }
  mocks.state.current = {
    positionMm: 41.2,
    forceN: 2.5,
    torqueNm: 0.25,
    velocityMmS: 0,
    enabled: true,
    state: 'holding',
    errorCode: 1,
    temps: { mosTemp: 31, coilTemp: 34 },
    fresh: true,
    gate: 'READY',
    gateReason: '实测标定',
    ...overrides.state,
  }
}

describe('GripperPanel', () => {
  beforeEach(() => {
    window.localStorage.clear()
    connected()
    vi.clearAllMocks()
    for (const key of [
      'open', 'close', 'grasp', 'setZeroGravity', 'stop', 'resetStop', 'clearFault', 'moveTo', 'setMotion',
    ] as const) {
      mocks[key].mockResolvedValue(null)
    }
  })

  it('renders the live readings and the calibration provenance', () => {
    render(<GripperPanel />)
    expect(screen.getByTestId('gripper-panel')).toBeTruthy()
    expect(screen.getByTestId('gripper-position').textContent).toContain('41.2')
    expect(screen.getByTestId('gripper-temps').textContent).toContain('MOS 31')
    expect(screen.getByTestId('gripper-source').textContent).toMatch(/Measured|实测/)
    // 闸门正常（READY）时不显示徽标 —— 正常态保持安静。
    expect(screen.queryByTestId('gripper-gate')).toBeNull()
    // 标定和硬件细节默认展开，显示的是**具体数字**，不是一句"已标定"。
    expect(screen.getByTestId('gripper-details')).toBeTruthy()
    expect(screen.getByText('1.7760')).toBeTruthy()
    expect(screen.getByText('-0.0643')).toBeTruthy()
    // 仍然可以折叠。
    fireEvent.click(screen.getByTestId('gripper-details-toggle'))
    expect(screen.queryByTestId('gripper-details')).toBeNull()
  })

  it('offers the CAN channels and connects on the one the operator picked', () => {
    // 操作员在**这一页**驱动夹爪: 为了换一条 CAN 线跑回设置页、再回来重连, 是这里最没
    // 必要的一次往返。选了哪个通道, `gripper.connect` 就带哪个。
    mocks.status.current = 'disconnected'
    mocks.conn.current = null
    mocks.channels.current = ['can0', 'can1']
    render(<GripperPanel />)

    fireEvent.click(screen.getByTestId('gripper-panel-channel'))
    fireEvent.click(screen.getByRole('option', { name: 'can1' }))
    fireEvent.click(screen.getByTestId('gripper-connect'))

    expect(mocks.connect).toHaveBeenCalledWith({ channel: 'can1' })
  })

  it('locks the channel picker while the gripper is connected, and says why', () => {
    // daemon 会拒"连着的时候改通道/ID" (`_cmd_connect`), 所以这里放开只会让操作员撞
    // 一条拒绝; 锁住的同时必须把原因说出来。
    connected()
    render(<GripperPanel />)

    const picker = screen.getByTestId('gripper-panel-channel') as HTMLButtonElement
    expect(picker.disabled).toBe(true)
    expect(picker.getAttribute('title')).toMatch(/Disconnect|断开/)
  })

  it('lets the operator drive the gripper when the gate is ready', () => {
    render(<GripperPanel />)
    fireEvent.click(screen.getByTestId('gripper-open'))
    fireEvent.click(screen.getByTestId('gripper-close'))
    fireEvent.click(screen.getByTestId('gripper-grasp'))
    // 零重力是开关：没在零重力里时按下去, 发的是「进入」(`on:true`)。
    fireEvent.click(screen.getByTestId('gripper-release'))
    expect(mocks.open).toHaveBeenCalledTimes(1)
    expect(mocks.close).toHaveBeenCalledTimes(1)
    expect(mocks.grasp).toHaveBeenCalledTimes(1)
    expect(mocks.setZeroGravity).toHaveBeenCalledWith(true)
  })

  it('shows the zero-gravity state the daemon reports, and clears it when the axis moves again', () => {
    // 零重力是 daemon 报回来的 `state:"released"`, 不是界面猜的: 按钮亮起（不再额外
    // 加一行流内提示，避免切换时推挤下面区块），进入时弹一条提示。daemon 内部有两个
    // 状态都报这个值（`ZERO_G` / `RELEASE`），界面只看线上那个值。
    connected({ state: { state: 'released' } })
    const { rerender } = render(<GripperPanel />)
    expect((screen.getByTestId('gripper-release') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(toast.success).toHaveBeenCalled()

    // 在零重力里再按一下 = **退出**: 发的是 `on:false`（daemon 会 hold 住当前姿态）。
    fireEvent.click(screen.getByTestId('gripper-release'))
    expect(mocks.setZeroGravity).toHaveBeenCalledWith(false)

    // 一次运动把它带回位置控制: 按钮回到未按下态。
    connected({ state: { state: 'moving' } })
    rerender(<GripperPanel />)
    expect((screen.getByTestId('gripper-release') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false')
  })

  it('disables millimetre targets under a nominal template and explains why', () => {
    connected({
      conn: { gate: 'TEMPLATE', source: 'template', template: 'normal', mount: 'reverse', declaredMount: 'reverse' },
      state: { gate: 'TEMPLATE', gateReason: '标称模板（从未实测）' },
    })
    render(<GripperPanel />)
    expect((screen.getByTestId('gripper-grasp') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('gripper-open') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('gripper-close') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('gripper-disabled-reason').textContent).toBeTruthy()
    // "从未实测" 必须看得见，而不是暗示（§6.3）。
    expect(screen.getByTestId('gripper-source').textContent).toMatch(/never measured|从未实测/)
  })

  it('disables everything behind a blocked gate', () => {
    connected({
      conn: { gate: 'BLOCKED', source: 'missing', path: null, closedRad: null, openRad: null },
      state: { gate: 'BLOCKED', gateReason: '未找到任何标定文件' },
    })
    render(<GripperPanel />)
    for (const id of ['gripper-open', 'gripper-close', 'gripper-grasp']) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.getByTestId('gripper-disabled-reason').textContent).toBeTruthy()
  })

  it('explains a non-READY gate in the interface language, not with the daemon\'s text', async () => {
    // daemon 的 `gateReason` 是中文写死的；英文界面上把它接在英文标签后面就是混排
    // ("Nominal template：只声明了方向…")。解释要用翻译过的那条 `_why` (issue #128)。
    await i18n.changeLanguage('en')
    connected({
      conn: { gate: 'TEMPLATE', gateReason: '标称模板（从未实测）' },
      state: { gate: 'TEMPLATE', gateReason: '标称模板（从未实测）' },
    })
    render(<GripperPanel />)

    const reason = screen.getByTestId('gripper-disabled-reason').textContent ?? ''
    expect(reason).toContain('Nominal template')
    expect(reason).toContain('Only the direction is declared')
    expect(reason).not.toMatch(/标称模板|从未实测/)
    await i18n.changeLanguage('zh')
  })

  it('does not cry "no calibration" before the gripper is even connected', () => {
    // daemon 在**没连上**时也会推一帧 `gripper_conn`: source 为 null、gate 是占位的
    // `BLOCKED`（reason 是"后端尚未报告标定信息"）。把这份占位渲染成
    // "已阻断 / 没有可用标定"，会让一个完全正常的空闲面板看着像坏了。
    mocks.present.current = true
    mocks.status.current = 'disconnected'
    mocks.conn.current = {
      status: 'disconnected',
      channel: 'can0',
      canId: 8,
      mount: 'normal',
      declaredMount: 'normal',
      template: null,
      source: null,
      path: null,
      travelMm: 85,
      closedRad: null,
      openRad: null,
      fileRadToMm: null,
      error: null,
      gate: 'BLOCKED',
      gateReason: '后端尚未报告标定信息；运动已禁止',
    }
    mocks.state.current = null
    render(<GripperPanel />)
    expect(screen.queryByTestId('gripper-gate')).toBeNull()
    expect(screen.queryByText(/No usable calibration|没有可用标定/)).toBeNull()
    // 未连接时只留连接入口；「未连接」由状态徽标和连接按钮说清，不再多一条提示。
    expect(screen.getByTestId('gripper-status').textContent).toMatch(/Disconnected|未连接/)
    expect(screen.queryByTestId('gripper-disabled-reason')).toBeNull()
  })

  it('keeps the stop reachable while a move is running, and offers reset once latched', () => {
    connected({ state: { state: 'moving', positionMm: 30 } })
    const { rerender } = render(<GripperPanel />)
    expect((screen.getByTestId('gripper-stop') as HTMLButtonElement).disabled).toBe(false)
    // 没有急停锁存时不显示「解除急停」，避免一颗常年灰着的按钮。
    expect(screen.queryByTestId('gripper-reset-stop')).toBeNull()
    fireEvent.click(screen.getByTestId('gripper-stop'))
    expect(mocks.stop).toHaveBeenCalledTimes(1)

    connected({ state: { state: 'stopped', enabled: false } })
    rerender(<GripperPanel />)
    expect((screen.getByTestId('gripper-reset-stop') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('gripper-open') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('gripper-reset-stop'))
    expect(mocks.resetStop).toHaveBeenCalledTimes(1)
  })

  it('says the build has no gripper instead of showing a connection fault', () => {
    mocks.present.current = false
    mocks.available.current = false
    mocks.conn.current = null
    mocks.status.current = 'disconnected'
    mocks.state.current = null
    render(<GripperPanel />)
    // 状态说明块已经把平台限制说清，右上角不再重复一颗徽标（也不能说成"未连接/离线"）。
    expect(screen.queryByTestId('gripper-status')).toBeNull()
    // 连接控件没有意义，换成一块状态说明（讲清平台限制与怎么办），而不是一颗灰按钮。
    expect(screen.queryByTestId('gripper-connect')).toBeNull()
    expect(screen.queryByTestId('gripper-panel-channel')).toBeNull()
    const notice = screen.getByTestId('gripper-unsupported').textContent ?? ''
    expect(notice).toMatch(/Linux/)
    expect(notice).toMatch(/SocketCAN|PF_CAN/)
    // 没有夹爪会话时控件灰掉但仍可辨认面板能做什么；不能拖了没反应、像另一个故障。
    expect(screen.getByTestId('gripper-force-value-slider').getAttribute('data-disabled')).not.toBeNull()
    expect(screen.getByTestId('gripper-speed-value-slider').getAttribute('data-disabled')).not.toBeNull()
    expect((screen.getByTestId('gripper-open') as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows an unknown position as unknown rather than as zero', () => {
    connected({ state: { positionMm: null, enabled: false, state: 'disabled' } })
    render(<GripperPanel />)
    expect(screen.getByTestId('gripper-position').textContent).toContain('--')
  })

  it('does not echo the device position back into the slider while dragging', () => {
    const { container, rerender } = render(<GripperPanel />)
    // aria-label 挂在 Slider.Root 上，aria-valuenow 在它的 Thumb 上。
    const thumb = () => container.querySelector<HTMLElement>('#gripper-aperture [role="slider"]')!
    fireEvent.focus(thumb())
    expect(thumb().getAttribute('aria-valuenow')).toBe('41.2')

    // 按住滑块：拖动开始（指针按下），位置由手指决定。
    fireEvent.pointerDown(thumb())
    fireEvent.keyDown(thumb(), { key: 'ArrowRight' })
    fireEvent.keyUp(thumb(), { key: 'ArrowRight' })
    // 拖动期间设备报 10，滑块必须停在手指拖到的 42，而不是被拽回去（§6.3）。
    connected({ state: { positionMm: 10 } })
    rerender(<GripperPanel />)
    expect(thumb().getAttribute('aria-valuenow')).toBe('42')

    // 松手之后回读生效：这一刻设备报的是 10，滑块被拉回 10。
    fireEvent.pointerUp(thumb())
    rerender(<GripperPanel />)
    expect(thumb().getAttribute('aria-valuenow')).toBe('10')
  })
})
