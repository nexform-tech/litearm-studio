import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_POLL_MS, useUpdateState } from './useUpdate'

const mocks = vi.hoisted(() => ({
  fetchUpdateState: vi.fn(),
  requestUpdateCheck: vi.fn(),
}))

vi.mock('./update', () => ({
  fetchUpdateState: mocks.fetchUpdateState,
  requestUpdateCheck: mocks.requestUpdateCheck,
}))

const CHECKING = {
  enabled: true,
  reason: null,
  current: '0.26.1',
  distribution: 'portable',
  platform: 'windows-amd64',
  status: 'checking',
  lastCheckedAt: null,
  latest: null,
  required: false,
  error: null,
}

const AVAILABLE = {
  ...CHECKING,
  status: 'available',
  lastCheckedAt: '2026-12-09T08:00:00Z',
  latest: {
    version: '0.27.0',
    notesUrl: 'https://example.test/notes',
    size: 21897752,
    kind: 'exe',
    required: false,
  },
}

const NEWER = {
  ...AVAILABLE,
  latest: { ...AVAILABLE.latest, version: '0.28.0' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useUpdateState', () => {
  it('polls while the daemon is checking, then stops at the result', async () => {
    mocks.fetchUpdateState
      .mockResolvedValueOnce(CHECKING)
      .mockResolvedValueOnce(AVAILABLE)

    const { result } = renderHook(() => useUpdateState())

    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.state?.status).toBe('checking')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_POLL_MS)
    })
    expect(result.current.state?.status).toBe('available')
    expect(result.current.visible).toBe(true)
  })

  it('keeps a dismissed version hidden, but shows a newer one', async () => {
    mocks.fetchUpdateState.mockResolvedValue(AVAILABLE)
    mocks.requestUpdateCheck.mockResolvedValue(NEWER)

    const { result } = renderHook(() => useUpdateState())
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.visible).toBe(true)

    act(() => result.current.dismiss())
    expect(result.current.visible).toBe(false)

    // "稍后"只对那个版本有效；下一次检查发现了更新的版本，提示要重新出现。
    await act(async () => {
      await result.current.checkNow()
    })
    expect(result.current.state?.latest?.version).toBe('0.28.0')
    expect(result.current.visible).toBe(true)
  })
})
