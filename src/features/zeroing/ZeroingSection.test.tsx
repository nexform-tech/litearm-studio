import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { EMPTY_ZEROING_STATE, type ZeroingState } from '@/lib/arm/zeroing'

const mocks = vi.hoisted(() => ({
  status: 'connected' as string,
  conn: { port: '/dev/ttyACM0', firmware: 'Litearm1.14.3-7J', n: 7 } as {
    port: string | null
    firmware: string
    n: number
  } | null,
  robot: { q: [0, 0, 0, 0, 0, 0, 0] } as { q: number[] } | null,
  zeroing: null as ZeroingState | null,
  zeroAuto: vi.fn(),
  zeroManualStart: vi.fn(),
  zeroJog: vi.fn(),
  zeroManualWrite: vi.fn(),
  zeroManualCancel: vi.fn(),
  zeroHome: vi.fn(),
  zeroStop: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}))

vi.mock('@/lib/arm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/arm')>()
  return {
    ...actual,
    armClient: {
      subscribeZeroing: () => () => {},
      get zeroing() {
        return mocks.zeroing ?? actual.EMPTY_ZEROING_STATE
      },
      zeroAuto: mocks.zeroAuto,
      zeroManualStart: mocks.zeroManualStart,
      zeroJog: mocks.zeroJog,
      zeroManualWrite: mocks.zeroManualWrite,
      zeroManualCancel: mocks.zeroManualCancel,
      zeroHome: mocks.zeroHome,
      zeroStop: mocks.zeroStop,
    },
    useArmConnection: () => ({ status: mocks.status, conn: mocks.conn }),
    useArmState: () => mocks.robot,
  }
})

const { SEEK_SPEED_KEY, ZeroingSection } = await import('./ZeroingSection')
const autoZeroingReminder =
  'The arm moves through a wide range during automatic zeroing. Make sure the surrounding area is safe, the end effector has been completely removed, and the arm is near its zero position.'

function renderPage(state: Partial<ZeroingState> = {}) {
  mocks.zeroing = { ...EMPTY_ZEROING_STATE, ...state }
  return render(
    <MemoryRouter>
      <ZeroingSection />
    </MemoryRouter>,
  )
}

describe('ZeroingSection', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
    mocks.status = 'connected'
    mocks.conn = { port: '/dev/ttyACM0', firmware: 'Litearm1.14.3-7J', n: 7 }
    mocks.robot = { q: [0, 0, 0, 0, 0, 0, 0] }
    mocks.zeroAuto.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroManualStart.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroJog.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroManualWrite.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroManualCancel.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroHome.mockResolvedValue(EMPTY_ZEROING_STATE)
    mocks.zeroStop.mockResolvedValue(EMPTY_ZEROING_STATE)
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem(SEEK_SPEED_KEY)
  })

  it('shows the ready view and confirms before auto zeroing', () => {
    const page = renderPage()
    expect(screen.getByText('Fix the arm and clear the workspace before you start.')).toBeTruthy()
    expect(screen.getByText('Auto zeroing')).toBeTruthy()
    expect(screen.getByText('Manual zeroing')).toBeTruthy()

    const speed = screen.getByLabelText('Speed (rad/s)')
    fireEvent.change(speed, { target: { value: '0.5' } })
    fireEvent.blur(speed)
    page.unmount()
    renderPage()
    expect(screen.getByDisplayValue('0.50')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Start auto zeroing' }))
    const dialog = screen.getByTestId('zeroing-auto-confirm')
    expect(within(dialog).getByText(/Zeroes all 7 joints/)).toBeTruthy()
    expect(within(dialog).getByText(autoZeroingReminder)).toBeTruthy()
    expect(mocks.zeroAuto).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start auto zeroing' }))
    expect(mocks.zeroAuto).toHaveBeenCalledWith(undefined, 0.5)
  })

  it.each([
    ['invalid', '0.30'],
    ['0.5\n', '0.30'],
    ['0x03', '0.30'],
    ['0b10', '0.30'],
    ['0.01', '0.30'],
    ['3.01', '0.30'],
    ['0.02', '0.02'],
    ['3', '3.00'],
    ['0.125', '0.125'],
  ])('displays stored speed %s as %s', (value, expected) => {
    localStorage.setItem(SEEK_SPEED_KEY, value)
    renderPage()
    expect(screen.getByDisplayValue(expected)).toBeTruthy()
  })

  it('shows the safety reminder for one joint and cancels without starting', async () => {
    await i18n.changeLanguage('zh')
    renderPage()
    const scope = within(screen.getByRole('group', { name: '范围' }))
    for (const axis of [2, 3, 4, 5, 6, 7]) {
      fireEvent.click(scope.getByRole('button', { name: `J${axis}` }))
    }
    fireEvent.click(screen.getByRole('button', { name: '开始自动标零' }))
    const dialog = within(screen.getByTestId('zeroing-auto-confirm'))
    expect(dialog.getByText('自动标零机械臂移动幅度较大，请确保周边环境安全，末端执行器已完全卸下，且已将机械臂移动到近零位。')).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(mocks.zeroAuto).not.toHaveBeenCalled()
  })

  it('multi-selects auto zeroing joints and rejects an empty selection', () => {
    renderPage()
    const start = screen.getByRole('button', { name: 'Start auto zeroing' })
    const scope = within(screen.getByRole('group', { name: 'Scope' }))
    // 默认全选；取消 J1、J3、J4、J6、J7 后只剩 J2、J5。
    for (const axis of [1, 3, 4, 6, 7]) {
      fireEvent.click(scope.getByRole('button', { name: `J${axis}` }))
    }
    fireEvent.click(scope.getByRole('button', { name: 'J5' }))
    fireEvent.click(scope.getByRole('button', { name: 'J2' }))
    expect(start.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Select at least one joint.')).toBeTruthy()

    fireEvent.click(scope.getByRole('button', { name: 'J2' }))
    fireEvent.click(scope.getByRole('button', { name: 'J5' }))
    fireEvent.click(start)
    const dialog = screen.getByTestId('zeroing-auto-confirm')
    expect(within(dialog).getByText(/Zeroes J5 → J2 in order/)).toBeTruthy()
    expect(within(dialog).getByText(autoZeroingReminder)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start auto zeroing' }))
    expect(mocks.zeroAuto).toHaveBeenCalledWith([5, 2], 0.3)
  })

  it('defaults manual zeroing to J1 and confirms before starting', () => {
    renderPage()
    const start = screen.getByRole('button', { name: 'Start manual zeroing' })
    expect(start.hasAttribute('disabled')).toBe(false)
    const manual = within(screen.getByRole('group', { name: 'Joint' }))
    expect(manual.getByRole('button', { name: 'J1' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(manual.getByRole('button', { name: 'J4' }))
    const speed = screen.getByLabelText('Speed (rad/s)')
    fireEvent.change(speed, { target: { value: '0.5' } })
    fireEvent.blur(speed)
    fireEvent.click(start)
    const dialog = screen.getByTestId('zeroing-manual-start-confirm')
    expect(within(dialog).getByText(/J4 will be disabled and released/)).toBeTruthy()
    expect(mocks.zeroManualStart).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start manual zeroing' }))
    expect(mocks.zeroManualStart).toHaveBeenCalledWith(4, 0.5)
  })

  it.each(['0.30', '0.125'])('confirms the exact home speed of %s rad/s', (speed) => {
    localStorage.setItem(SEEK_SPEED_KEY, speed)
    renderPage()
    expect(screen.getByDisplayValue(speed)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go home' }))
    const dialog = screen.getByTestId('zeroing-home-confirm')
    expect(dialog.textContent).toContain(`move to 0 rad at ${speed} rad/s`)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Go home' }))
    expect(mocks.zeroHome).toHaveBeenCalledWith(Number(speed))
  })

  it('blocks with a visible reason when firmware is too old', () => {
    mocks.conn = { port: '/dev/ttyACM0', firmware: 'Litearm1.14.1-7J', n: 7 }
    renderPage()
    expect(screen.getByText(/Firmware too old: current Litearm1\.14\.1-7J/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open firmware update' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start auto zeroing' }).hasAttribute('disabled')).toBe(true)
  })

  it('blocks zeroing in simulation', () => {
    mocks.conn = { port: 'fake', firmware: 'Litearm1.8.0-7J', n: 7 }
    renderPage()
    expect(screen.getByText('Zeroing is not available in simulation. Connect to the real arm.')).toBeTruthy()
  })

  it('renders auto progress with per-joint states and stops', () => {
    renderPage({
      active: true,
      phase: 'seeking',
      mode: 'auto',
      axis: 5,
      side: 1,
      index: 3,
      total: 7,
      axes: [7, 6, 5, 4, 3, 2, 1],
      results: [
        { axis: 7, status: 'written', code: 'ok', detail: '', qAfter: 0 },
        { axis: 6, status: 'written', code: 'ok', detail: '', qAfter: 0 },
      ],
    })
    expect(screen.getByText('J5: seeking the positive stop…')).toBeTruthy()
    expect(screen.getByText(/J5 \(3\/7\)/)).toBeTruthy()
    expect(screen.getAllByText('Written')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Stop and disable' }))
    expect(mocks.zeroStop).toHaveBeenCalledTimes(1)
  })

  it('drives manual jog, confirms the write, and cancels', async () => {
    mocks.robot = { q: [0, 0, 0, 0.031, 0, 0, 0] }
    renderPage({
      active: true,
      phase: 'manual',
      mode: 'manual',
      axis: 4,
      manualAxis: 4,
      axes: [4],
      holding: true,
    })
    expect(screen.getByText(/J4 is released/)).toBeTruthy()

    const plus = screen.getByRole('button', { name: '+ Jog' })
    fireEvent.pointerDown(plus)
    expect(mocks.zeroJog).toHaveBeenCalledWith(1)
    fireEvent.pointerUp(plus)
    expect(mocks.zeroJog).toHaveBeenLastCalledWith(0)

    fireEvent.click(screen.getByRole('button', { name: 'Write zero' }))
    const dialog = screen.getByTestId('zeroing-write-confirm')
    expect(within(dialog).getByText(/Write J4's current position as zero/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Write zero' }))
    expect(mocks.zeroManualWrite).toHaveBeenCalledTimes(1)
    const cancel = screen.getByRole('button', { name: 'Cancel and disable' })
    await waitFor(() => expect(cancel.hasAttribute('disabled')).toBe(false))
    fireEvent.click(cancel)
    expect(mocks.zeroManualCancel).toHaveBeenCalledTimes(1)
  })

  it('shows a completed result and disables the held arm', () => {
    renderPage({
      active: true,
      holding: true,
      ok: true,
      phase: 'holding',
      mode: 'auto',
      results: [
        { axis: 7, status: 'written', code: 'ok', detail: '', qAfter: 0.0002 },
        { axis: 6, status: 'written', code: 'ok', detail: '', qAfter: -0.0001 },
      ],
    })
    expect(screen.getByText('Zeroing complete')).toBeTruthy()
    expect(screen.getByText('The arm is still held.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }))
    expect(mocks.zeroStop).toHaveBeenCalledTimes(1)
  })

  it('lets manual zeroing start right after auto zeroing while the arm is held', () => {
    renderPage({
      active: false,
      holding: true,
      ok: true,
      phase: 'holding',
      mode: 'auto',
      results: [{ axis: 7, status: 'written', code: 'ok', detail: '', qAfter: 0 }],
    })
    const manual = within(screen.getByRole('group', { name: 'Joint' }))
    fireEvent.click(manual.getByRole('button', { name: 'J4' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start manual zeroing' }))
    const dialog = screen.getByTestId('zeroing-manual-start-confirm')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start manual zeroing' }))
    expect(mocks.zeroManualStart).toHaveBeenCalledWith(4, 0.3)
  })
})
