import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_POLL_MS, useUpdateState } from './useUpdate'

const mocks = vi.hoisted(() => ({
  fetchUpdateState: vi.fn(),
  requestUpdateCheck: vi.fn(),
  requestUpdateDownload: vi.fn(),
  requestUpdateCancel: vi.fn(),
  requestUpdateApply: vi.fn(),
}))

vi.mock('./update', () => ({
  fetchUpdateState: mocks.fetchUpdateState,
  requestUpdateCheck: mocks.requestUpdateCheck,
  requestUpdateDownload: mocks.requestUpdateDownload,
  requestUpdateCancel: mocks.requestUpdateCancel,
  requestUpdateApply: mocks.requestUpdateApply,
}))

const SAFETY = {
  motionInFlight: false,
  firmwareRunning: false,
  armEnabled: false,
  gripperEnabled: false,
  gripperHolding: false,
  gripperMoving: false,
  targetWritable: true,
}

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
  download: null,
  install: null,
  applyError: null,
  targetWritable: true,
  safety: SAFETY,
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

const DOWNLOADING = {
  ...AVAILABLE,
  status: 'downloading',
  download: { received: 10485760, total: 21897752, percent: 47.9 },
}

const READY = {
  ...AVAILABLE,
  status: 'ready',
  download: { received: 21897752, total: 21897752, percent: 100 },
  install: { path: '/tmp/litearm-studio-daemon.new' },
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

  it('keeps polling on the download status until the file is ready', async () => {
    mocks.fetchUpdateState
      .mockResolvedValueOnce(DOWNLOADING)
      .mockResolvedValueOnce(READY)

    const { result } = renderHook(() => useUpdateState())
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.state?.status).toBe('downloading')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_POLL_MS)
    })
    expect(result.current.state?.status).toBe('ready')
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

  it('download, cancel and apply pass through to the daemon', async () => {
    mocks.fetchUpdateState.mockResolvedValue(AVAILABLE)
    mocks.requestUpdateDownload.mockResolvedValue({ state: DOWNLOADING, error: null })
    mocks.requestUpdateCancel.mockResolvedValue({ state: AVAILABLE, error: null })
    mocks.requestUpdateApply.mockResolvedValue({ state: READY, error: null })

    const { result } = renderHook(() => useUpdateState())
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      expect(await result.current.download()).toBe(true)
    })
    expect(result.current.state?.status).toBe('downloading')

    await act(async () => {
      await result.current.cancel()
    })
    expect(mocks.requestUpdateCancel).toHaveBeenCalledTimes(1)

    await act(async () => {
      expect(await result.current.apply(true)).toBeNull()
    })
    expect(mocks.requestUpdateApply).toHaveBeenCalledWith(true)
  })

  it('returns the apply refusal code so the caller can react immediately', async () => {
    mocks.fetchUpdateState.mockResolvedValue(READY)
    mocks.requestUpdateApply.mockResolvedValue({ state: READY, error: 'arm-busy' })

    const { result } = renderHook(() => useUpdateState())
    await act(async () => {
      await Promise.resolve()
    })

    let error: string | null = null
    await act(async () => {
      error = await result.current.apply(true)
    })
    expect(error).toBe('arm-busy')
  })
})
