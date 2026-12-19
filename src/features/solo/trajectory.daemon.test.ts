import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  loadTrajectoriesFromDaemon,
  saveTrajectoriesToDaemon,
  TRAJECTORY_STORE_TIMEOUT_MS,
  type Trajectory,
  type TrajectorySample,
} from './trajectory'

function sample(t: number): TrajectorySample {
  return { t, q: [0, 0, 0, 0, 0, 0, 0], dq: [0, 0, 0, 0, 0, 0, 0] }
}

function trajectory(i: number): Trajectory {
  return {
    id: `t${i}`,
    name: `Trajectory ${i}`,
    samples: [sample(0), sample(1)],
    createdAt: i,
  }
}

function okJson(body: unknown, ok = true, status = ok ? 200 : 400): Response {
  return { ok, status, json: async () => body } as unknown as Response
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('loadTrajectoriesFromDaemon', () => {
  it('GETs /api/trajectories with no-store, validates, filters and caps at 10', async () => {
    const valid = Array.from({ length: 12 }, (_, i) => trajectory(i))
    const fetchMock = vi.fn(async () =>
      okJson({
        ok: true,
        trajectories: [
          { id: 'bad', name: 'bad', samples: [], createdAt: 1 },
          ...valid,
          { id: 'also-bad', name: 'bad', samples: [sample(0)], createdAt: 2 },
        ],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const loaded = await loadTrajectoriesFromDaemon()
    expect(loaded).toEqual(valid.slice(0, 10))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/trajectories')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeTruthy()
  })

  it('returns null on unavailable fetch, failures and bad shapes', async () => {
    vi.stubGlobal('fetch', undefined)
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    fetchMock.mockResolvedValueOnce(okJson({ ok: true, trajectories: [] }, false, 500))
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(okJson({ ok: false }))
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(okJson({ ok: true }))
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(okJson({ ok: true, trajectories: {} }))
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json')
      },
    } as unknown as Response)
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(loadTrajectoriesFromDaemon()).resolves.toBeNull()
  })

  it('aborts and returns null after the timeout', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)

    let settled = false
    const pending = loadTrajectoriesFromDaemon().then((value) => {
      settled = true
      return value
    })
    await vi.advanceTimersByTimeAsync(TRAJECTORY_STORE_TIMEOUT_MS - 1)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBeNull()
    expect(signal?.aborted).toBe(true)
  })
})

describe('saveTrajectoriesToDaemon', () => {
  it('PUTs the list as JSON and returns true only when ok is true', async () => {
    const list = [trajectory(0), trajectory(1)]
    const fetchMock = vi.fn(async () => okJson({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(saveTrajectoriesToDaemon(list)).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/trajectories')
    expect(init.method).toBe('PUT')
    expect(init.cache).toBe('no-store')
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body as string)).toEqual({ trajectories: list })
    expect(init.signal).toBeTruthy()
  })

  it('returns false on non-ok, bad body, json failure, network error or unavailable fetch', async () => {
    vi.stubGlobal('fetch', undefined)
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    fetchMock.mockResolvedValueOnce(okJson({ ok: true }, false, 413))
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)

    fetchMock.mockResolvedValueOnce(okJson({ ok: false, error: 'write-failed' }))
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)

    fetchMock.mockResolvedValueOnce(okJson(null))
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json')
      },
    } as unknown as Response)
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(saveTrajectoriesToDaemon([trajectory(0)])).resolves.toBe(false)
  })

  it('aborts and returns false after the timeout', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)

    let settled = false
    const pending = saveTrajectoriesToDaemon([trajectory(0)]).then((value) => {
      settled = true
      return value
    })
    await vi.advanceTimersByTimeAsync(TRAJECTORY_STORE_TIMEOUT_MS - 1)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBe(false)
    expect(signal?.aborted).toBe(true)
  })
})
