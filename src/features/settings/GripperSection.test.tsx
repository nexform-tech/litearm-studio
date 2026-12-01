import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@/i18n'

afterEach(cleanup)

const mocks = vi.hoisted(() => {
  const conn = { current: null as Record<string, unknown> | null }
  const state = { current: null as Record<string, unknown> | null }
  const calib = { current: null as Record<string, unknown> | null }
  const available = { current: true as boolean | null }
  const present = { current: true }
  return {
    conn,
    state,
    calib,
    available,
    present,
    connect: vi.fn(),
    disconnect: vi.fn(),
    listChannels: vi.fn(),
    loadTemplate: vi.fn(),
    importCalibration: vi.fn(),
    setAllowFactory: vi.fn(),
    writeZero: vi.fn(),
    pickFile: vi.fn(),
  }
})

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('@/lib/arm/gripperClient', () => ({
  gripperClient: {
    connect: mocks.connect,
    disconnect: mocks.disconnect,
    listChannels: mocks.listChannels,
    loadTemplate: mocks.loadTemplate,
    importCalibration: mocks.importCalibration,
    setAllowFactory: mocks.setAllowFactory,
    writeZero: mocks.writeZero,
  },
}))

// "浏览…"由**本地程序**弹原生对话框（`POST /api/pick-file`）—— 测试里把它整条换掉。
vi.mock('@/lib/pickFile', () => ({
  pickFileThroughDaemon: mocks.pickFile,
}))

vi.mock('@/lib/arm/useGripper', () => ({
  useGripperConnection: () => ({
    conn: mocks.conn.current,
    status: mocks.conn.current ? 'connected' : 'disconnected',
    present: mocks.present.current,
    available: mocks.available.current,
    busy: { busy: false, what: '' },
    connect: mocks.connect,
    disconnect: mocks.disconnect,
  }),
  useGripperState: () => mocks.state.current,
  useGripperCalibration: () => mocks.calib.current,
  useGripperAlerts: () => undefined,
}))

const { GripperSection } = await import('./GripperSection')

const CANDIDATE = {
  path: '/home/u/.litegrip/can0_calibration.json',
  source: 'measured',
  provenance: 'user_file',
  template: null,
  channel: 'can0',
  valid: true,
  problems: [],
  warnings: [],
  closedRad: 1.7,
  openRad: -0.06,
  fileRadToMm: 46.7,
  mount: 'normal',
}

describe('GripperSection', () => {
  beforeEach(() => {
    mocks.conn.current = {
      status: 'connected',
      channel: 'can0',
      canId: 8,
      mstId: 24,
      mount: 'normal',
      declaredMount: 'normal',
      template: null,
      source: 'measured',
      path: CANDIDATE.path,
      travelMm: 85,
      allowFactory: false,
      closedRad: 1.7,
      openRad: -0.06,
      fileRadToMm: 46.7,
      error: null,
      gate: 'READY',
      gateReason: '',
    }
    mocks.state.current = { enabled: true, state: 'holding', gate: 'READY', positionMm: 5 }
    mocks.calib.current = null
    mocks.available.current = true
    mocks.present.current = true
    vi.clearAllMocks()
    mocks.listChannels.mockResolvedValue(['can0'])
    mocks.writeZero.mockResolvedValue({ ok: true, beforeRad: 1.7, afterRad: 0.0001 })
    mocks.pickFile.mockResolvedValue({ kind: 'cancelled' })
  })

  it('names the Linux-only limitation when the daemon has no gripper session', async () => {
    mocks.available.current = false
    mocks.present.current = false
    mocks.conn.current = null
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect(screen.getByTestId('gripper-settings-status').textContent).toMatch(/Linux only|仅 Linux/)
    // 设置段整体惰性：通道与 ID 也不能编辑（改了也应用不了）。
    expect((screen.getByTestId('gripper-channel') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('gripper-import-path') as HTMLInputElement).disabled).toBe(true)
    // 设置页给出完整原因，而不只是一句"离线"。
    expect(screen.getByText(/SocketCAN/)).toBeTruthy()
  })

  it('writes the encoder zero from the current position', async () => {
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    await waitFor(() =>
      expect((screen.getByTestId('gripper-write-zero') as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByTestId('gripper-write-zero'))
    await waitFor(() => expect(mocks.writeZero).toHaveBeenCalled())
  })

  it('disables write-zero until the drive is enabled', async () => {
    mocks.state.current = { enabled: false, state: 'disabled', gate: 'READY', positionMm: null }
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect((screen.getByTestId('gripper-write-zero') as HTMLButtonElement).disabled).toBe(true)
  })

  it('no longer offers a mounting-direction selector', async () => {
    // 装配方向固定为正装（参考硬件就是正装）：设置页不再让操作员选。
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect(screen.queryByTestId('gripper-mount')).toBeNull()
  })

  it('shows the master ID the device actually answers on', async () => {
    // 记录里 mst_id 是 `null`（自动），SDK 连接后自动探测到 0x18（24）—— 那一格显示的是**实际**值。
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect((screen.getByDisplayValue('24') as HTMLInputElement).value).toBe('24')
  })

  it('leaves the master ID blank when the device has not reported one', async () => {
    mocks.conn.current = { ...(mocks.conn.current as Record<string, unknown>), mstId: null }
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect(screen.queryByDisplayValue('24')).toBeNull()
  })

  it('persists the factory acknowledgement through the toggle', async () => {
    mocks.setAllowFactory.mockResolvedValue({ allowFactory: true })
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('gripper-allow-factory'))
    await waitFor(() => expect(mocks.setAllowFactory).toHaveBeenCalledWith(true))
  })

  it('imports a calibration from a typed path', async () => {
    mocks.importCalibration.mockResolvedValue({ path: '/tmp/my.json', source: 'measured' })
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    fireEvent.change(screen.getByTestId('gripper-import-path'), { target: { value: '/tmp/my.json' } })
    fireEvent.click(screen.getByTestId('gripper-import'))
    await waitFor(() => expect(mocks.importCalibration).toHaveBeenCalledWith('/tmp/my.json'))
  })

  // ── 浏览（由本地程序弹原生打开对话框） ──────────────────────────────────────

  it('fills the path box from the file the native dialog returned', async () => {
    mocks.pickFile.mockResolvedValue({ kind: 'picked', path: CANDIDATE.path })
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId('gripper-import-browse'))

    await waitFor(() => expect(mocks.pickFile).toHaveBeenCalled())
    expect((screen.getByTestId('gripper-import-path') as HTMLInputElement).value).toBe(CANDIDATE.path)
    // 路径填上了、又连着，导入按钮就该亮起来。
    expect((screen.getByTestId('gripper-import') as HTMLButtonElement).disabled).toBe(false)
  })

  it('browses without a connection but still gates import on it', async () => {
    mocks.conn.current = null             // 断开：选文件免连接，导入不然
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())
    expect((screen.getByTestId('gripper-import-browse') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.change(screen.getByTestId('gripper-import-path'), { target: { value: '/tmp/a.json' } })
    expect((screen.getByTestId('gripper-import') as HTMLButtonElement).disabled).toBe(true)
  })

  it('says so when there is no local program to open the dialog', async () => {
    mocks.pickFile.mockResolvedValue({ kind: 'unavailable' })
    const { toast } = await import('sonner')
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())

    fireEvent.click(screen.getByTestId('gripper-import-browse'))

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    // 没选到文件，路径框不动。
    expect((screen.getByTestId('gripper-import-path') as HTMLInputElement).value).toBe('')
  })

  // ── 行程：只回读，不可编辑 ─────────────────────────────────────────────────
  //
  // 它属于工作台，不属于界面偏好（`gripper/constants.py`：「刻意没有开关、设置项或控件
  // 能改它」），线协议里也没有写它的位置。以前这里是个输入框：改完点「应用」会弹成功
  // 提示，值却从没发出去过 —— 这两条用例把"只读"钉住。

  it('shows the travel the device reports, not a default of its own', async () => {
    mocks.conn.current = { ...mocks.conn.current, travelMm: 92.5 }
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())

    expect(screen.getByTestId('gripper-travel-readback').textContent).toBe('92.5')
  })

  it('gives the travel field no way to be edited', async () => {
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())

    // 那一格只有一个只读文本：既没有输入框，也没有数字调节控件。
    const readback = screen.getByTestId('gripper-travel-readback')
    expect(readback.querySelector('input')).toBeNull()
    expect(readback.getAttribute('role')).not.toBe('spinbutton')
  })

  it('shows no travel at all when there is nothing to read it from', async () => {
    mocks.conn.current = null
    render(<GripperSection />)
    await waitFor(() => expect(mocks.listChannels).toHaveBeenCalled())

    // 编一个 85 出来比留空更糟：操作员会以为那是设备在用的值。
    expect(screen.getByTestId('gripper-travel-readback').textContent).toBe('—')
  })
})
