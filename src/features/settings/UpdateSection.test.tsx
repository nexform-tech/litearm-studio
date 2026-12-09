import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  state: { current: null as unknown },
  checking: false,
  checkNow: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock('@/lib/useUpdate', () => ({
  useUpdateState: () => ({
    state: mocks.state.current,
    checking: mocks.checking,
    visible: false,
    dismiss: mocks.dismiss,
    checkNow: mocks.checkNow,
  }),
}))

vi.mock('@/lib/arm', () => ({
  armClient: { versions: { daemon: '0.26.1', sdk: '2.1.0' } },
}))

const { UpdateSection } = await import('./UpdateSection')

const AVAILABLE = {
  enabled: true,
  reason: null,
  current: '0.26.1',
  distribution: 'portable',
  platform: 'windows-amd64',
  status: 'available',
  lastCheckedAt: '2026-12-09T08:00:00Z',
  latest: {
    version: '0.27.0',
    notesUrl: 'https://example.test/notes',
    size: 21897752,
    kind: 'exe',
    required: false,
  },
  required: false,
  error: null,
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.state.current = AVAILABLE
  mocks.checking = false
  await i18n.changeLanguage('en')
})

describe('UpdateSection', () => {
  it('shows the available version, size and the release-notes link', () => {
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toContain('0.27.0')
    expect(screen.getByText(/20.9 MB/)).toBeTruthy()
    // P1 没有安装动作：页面必须如实说"去 Release 页面下载"，而不是画一个假按钮。
    expect(screen.getByText(/Download the new version/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Release notes/ })).toBeTruthy()
    expect(screen.getByTestId('update-check')).toBeTruthy()
  })

  it('does not offer a check when the daemon disabled updates', () => {
    mocks.state.current = {
      ...AVAILABLE, enabled: false, status: 'disabled', reason: 'source', latest: null,
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/Update checks are off/)
    expect(screen.getByText(/development build/)).toBeTruthy()
    expect((screen.getByTestId('update-check') as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the error reason instead of dumping the raw message', () => {
    mocks.state.current = {
      ...AVAILABLE, status: 'error', latest: null,
      error: { reason: 'offline', message: '连不上更新源: timed out' },
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/Check failed/)
    expect(screen.getByText('Could not reach the update server.')).toBeTruthy()
  })

  it('tells the operator when the daemon is not reachable', () => {
    mocks.state.current = null
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/not reachable/)
    expect((screen.getByTestId('update-check') as HTMLButtonElement).disabled).toBe(true)
  })

  it('runs a manual check from the button', () => {
    render(<UpdateSection />)

    fireEvent.click(screen.getByTestId('update-check'))

    expect(mocks.checkNow).toHaveBeenCalledTimes(1)
  })
})
