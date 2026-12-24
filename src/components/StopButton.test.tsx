import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

const mocks = vi.hoisted(() => {
  const subscribe = () => () => {}
  return {
    armStatus: { current: 'connected' as string },
    gripperStatus: { current: 'connected' as string },
    subscribe,
    armRequestStop: vi.fn(),
    gripperStop: vi.fn(),
    toastError: vi.fn(),
  }
})

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    warning: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  },
}))

vi.mock('@/lib/arm/client', () => ({
  armClient: {
    get status() {
      return mocks.armStatus.current
    },
    conn: null,
    motionBusy: false,
    connectError: null,
    connectConflict: null,
    lastError: null,
    subscribeStatus: mocks.subscribe,
    subscribeMotion: mocks.subscribe,
    requestStop: mocks.armRequestStop,
    connect: vi.fn(),
    disconnect: vi.fn(),
    clearConnectError: vi.fn(),
  },
}))

vi.mock('@/lib/arm/gripperClient', () => ({
  gripperClient: {
    get status() {
      return mocks.gripperStatus.current
    },
    conn: null,
    present: true,
    available: true,
    busy: { busy: false, what: '' },
    subscribeConn: mocks.subscribe,
    subscribeBusy: mocks.subscribe,
    stop: mocks.gripperStop,
  },
}))

const { StopButton } = await import('./StopButton')

function stopButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: i18n.t('common:stop') }) as HTMLButtonElement
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  mocks.armStatus.current = 'connected'
  mocks.gripperStatus.current = 'connected'
  mocks.armRequestStop.mockReset().mockResolvedValue(null)
  mocks.gripperStop.mockReset().mockResolvedValue(null)
  mocks.toastError.mockReset()
})

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage('zh')
})

describe('StopButton unified E-stop', () => {
  it('sends estop to the arm and gripper.stop to the gripper in one click', () => {
    render(<StopButton />)
    expect(stopButton().title).toBe(i18n.t('common:stopBoth'))
    fireEvent.click(stopButton())
    expect(mocks.armRequestStop).toHaveBeenCalledTimes(1)
    expect(mocks.gripperStop).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('stays enabled with only the gripper connected and stops only the gripper', () => {
    mocks.armStatus.current = 'disconnected'
    render(<StopButton />)
    const button = stopButton()
    expect(button.getAttribute('aria-disabled')).toBe('false')
    expect(button.title).toBe(i18n.t('common:stopGripper'))
    fireEvent.click(button)
    expect(mocks.armRequestStop).not.toHaveBeenCalled()
    expect(mocks.gripperStop).toHaveBeenCalledTimes(1)
  })

  it('is disabled when neither the arm nor the gripper is connected', () => {
    mocks.armStatus.current = 'disconnected'
    mocks.gripperStatus.current = 'disconnected'
    render(<StopButton />)
    const button = stopButton()
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.title).toBe(i18n.t('common:stopDisconnected'))
    fireEvent.click(button)
    expect(mocks.armRequestStop).not.toHaveBeenCalled()
    expect(mocks.gripperStop).not.toHaveBeenCalled()
  })

  it('is disabled in sim mode even when both devices are connected', () => {
    render(<StopButton inert />)
    const button = stopButton()
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.title).toBe(i18n.t('common:stopSim'))
    fireEvent.click(button)
    expect(mocks.armRequestStop).not.toHaveBeenCalled()
    expect(mocks.gripperStop).not.toHaveBeenCalled()
  })

  it('reports an arm estop failure without suppressing the gripper stop', async () => {
    mocks.armRequestStop.mockRejectedValueOnce(new Error('arm timeout'))
    render(<StopButton />)
    fireEvent.click(stopButton())
    expect(mocks.gripperStop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    const [message, options] = mocks.toastError.mock.calls[0]
    expect(message).toMatch(/arm emergency stop/i)
    expect(message).toContain('arm timeout')
    expect(options).toMatchObject({ id: 'estop-failed' })
  })

  it('reports a gripper stop failure without suppressing the arm estop', async () => {
    mocks.gripperStop.mockRejectedValueOnce(new Error('gripper timeout'))
    render(<StopButton />)
    fireEvent.click(stopButton())
    expect(mocks.armRequestStop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1))
    const [message, options] = mocks.toastError.mock.calls[0]
    expect(message).toMatch(/gripper emergency stop/i)
    expect(message).toContain('gripper timeout')
    expect(options).toMatchObject({ id: 'gripper-estop-failed' })
  })

  it('shows both failure toasts with distinct ids when both devices fail', async () => {
    mocks.armRequestStop.mockRejectedValueOnce(new Error('arm timeout'))
    mocks.gripperStop.mockRejectedValueOnce(new Error('gripper timeout'))
    render(<StopButton />)
    fireEvent.click(stopButton())
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(2))
    const ids = mocks.toastError.mock.calls.map(([, options]) => options.id).sort()
    expect(ids).toEqual(['estop-failed', 'gripper-estop-failed'])
  })
})
