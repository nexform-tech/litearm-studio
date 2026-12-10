import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  visible: true,
  state: null as unknown,
  dismiss: vi.fn(),
  download: vi.fn(),
  cancel: vi.fn(),
  apply: vi.fn(),
}))

vi.mock('@/lib/useUpdate', () => ({
  useUpdateState: () => ({
    state: mocks.state,
    checking: false,
    busy: false,
    visible: mocks.visible,
    dismiss: mocks.dismiss,
    checkNow: vi.fn(),
    download: mocks.download,
    cancel: mocks.cancel,
    apply: mocks.apply,
  }),
}))

const { UpdateBanner } = await import('./UpdateBanner')

const SAFETY = {
  motionInFlight: false,
  firmwareRunning: false,
  armEnabled: false,
  gripperEnabled: false,
  gripperHolding: false,
  gripperMoving: false,
  targetWritable: true,
}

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
  download: null,
  install: null,
  applyError: null,
  targetWritable: true,
  safety: SAFETY,
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.visible = true
  mocks.state = AVAILABLE
  await i18n.changeLanguage('en')
})

describe('UpdateBanner', () => {
  it('shows the new version without covering the control surface', () => {
    render(<UpdateBanner />)

    expect(screen.getByTestId('update-banner').textContent).toContain('0.27.0')
    expect(screen.getByTestId('update-banner').textContent).toContain('0.26.1')
    expect(screen.getByRole('link', { name: /Release notes/ })).toBeTruthy()
  })

  it('says arm motion is blocked when the update is required', () => {
    mocks.state = { ...AVAILABLE, required: true }
    render(<UpdateBanner />)

    expect(screen.getByTestId('update-banner').textContent).toMatch(/motion is blocked/)
  })

  it('opens the update dialog with the download action', () => {
    render(<UpdateBanner />)

    fireEvent.click(screen.getByTestId('update-open'))

    expect(screen.getByTestId('update-dialog')).toBeTruthy()
    expect(screen.getByTestId('update-download')).toBeTruthy()
    fireEvent.click(screen.getByTestId('update-download'))
    expect(mocks.download).toHaveBeenCalledTimes(1)
  })

  it('keeps a banner visible while downloading or ready', () => {
    mocks.state = {
      ...AVAILABLE,
      status: 'downloading',
      download: { received: 10485760, total: 21897752, percent: 47.9 },
    }
    const { rerender } = render(<UpdateBanner />)
    expect(screen.getByTestId('update-banner').textContent).toContain('48')

    mocks.state = {
      ...AVAILABLE,
      status: 'ready',
      install: { path: '/tmp/litearm-studio-daemon.new' },
    }
    rerender(<UpdateBanner />)
    expect(screen.getByTestId('update-banner').textContent).toContain('ready to install')
  })

  it('dismisses the banner for this version', () => {
    render(<UpdateBanner />)

    fireEvent.click(screen.getByRole('button', { name: /Later/ }))

    expect(mocks.dismiss).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when the hook says the banner is hidden', () => {
    mocks.visible = false
    render(<UpdateBanner />)

    expect(screen.queryByTestId('update-banner')).toBeNull()
  })
})
