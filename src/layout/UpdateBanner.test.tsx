import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  visible: true,
  state: null as unknown,
  dismiss: vi.fn(),
}))

vi.mock('@/lib/useUpdate', () => ({
  useUpdateState: () => ({
    state: mocks.state,
    checking: false,
    visible: mocks.visible,
    dismiss: mocks.dismiss,
    checkNow: vi.fn(),
  }),
}))

const { UpdateBanner } = await import('./UpdateBanner')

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
