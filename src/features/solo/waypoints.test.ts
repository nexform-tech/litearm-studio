import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Pose6 } from '@/lib/arm'
import {
  isFinitePose,
  loadWaypoints,
  loadWaypointsFromDaemon,
  MAX_WAYPOINTS,
  normalizeWaypointList,
  saveWaypoints,
  saveWaypointsToDaemon,
  WAYPOINT_STORAGE_KEY,
  WAYPOINT_STORE_TIMEOUT_MS,
} from './waypoints'

function pose(x = 0.1): Pose6 {
  return [x, 0.2, 0.3, 0, 1.57, 0]
}

function storage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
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

describe('waypoint validation', () => {
  it('accepts only six finite numbers and caps the list at 32', () => {
    expect(isFinitePose(pose())).toBe(true)
    expect(isFinitePose([0, 0, 0, 0, 0])).toBe(false)
    expect(isFinitePose([0, 0, 0, 0, 0, Number.NaN])).toBe(false)
    expect(isFinitePose([0, 0, 0, 0, 0, '1'])).toBe(false)
    expect(isFinitePose('not a pose')).toBe(false)

    const tooMany = Array.from({ length: MAX_WAYPOINTS + 3 }, (_, i) => pose(i))
    const list = normalizeWaypointList([pose(0), 'bad', [0, 1], ...tooMany])
    expect(list).toHaveLength(MAX_WAYPOINTS)
    expect(list[0]).toEqual(pose(0))
    expect(normalizeWaypointList('nope')).toEqual([])
  })
})

describe('waypoint localStorage', () => {
  it('round-trips valid poses and ignores malformed storage', () => {
    const store = storage()
    expect(saveWaypoints([pose(0), pose(1)], store)).toBe(true)
    expect(loadWaypoints(store)).toEqual([pose(0), pose(1)])

    store.setItem(WAYPOINT_STORAGE_KEY, '{not json')
    expect(loadWaypoints(store)).toEqual([])
    expect(loadWaypoints(undefined)).toEqual([])
    expect(saveWaypoints([pose()], null as unknown as Storage)).toBe(false)
  })

  it('survives a storage quota error', () => {
    const store = storage()
    vi.spyOn(store, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(saveWaypoints([pose()], store)).toBe(false)
  })
})

describe('loadWaypointsFromDaemon', () => {
  it('GETs /api/waypoints with no-store and normalizes the list', async () => {
    const fetchMock = vi.fn(async () =>
      okJson({ ok: true, poses: [pose(0), 'bad', [0, 1], pose(1)] }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadWaypointsFromDaemon()).resolves.toEqual([pose(0), pose(1)])
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/waypoints')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeTruthy()
  })

  it('returns null on unavailable fetch, failures and bad shapes', async () => {
    vi.stubGlobal('fetch', undefined)
    await expect(loadWaypointsFromDaemon()).resolves.toBeNull()

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    fetchMock.mockResolvedValueOnce(okJson({ ok: true }, false, 500))
    await expect(loadWaypointsFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(okJson({ ok: false }))
    await expect(loadWaypointsFromDaemon()).resolves.toBeNull()

    fetchMock.mockResolvedValueOnce(okJson({ ok: true, poses: 'nope' }))
    await expect(loadWaypointsFromDaemon()).resolves.toBeNull()

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(loadWaypointsFromDaemon()).resolves.toBeNull()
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
    const pending = loadWaypointsFromDaemon().then((value) => {
      settled = true
      return value
    })
    await vi.advanceTimersByTimeAsync(WAYPOINT_STORE_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBeNull()
    expect(signal?.aborted).toBe(true)
  })
})

describe('saveWaypointsToDaemon', () => {
  it('PUTs {poses} as JSON and returns true only when ok is true', async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const list = [pose(0), pose(1)]

    await expect(saveWaypointsToDaemon(list)).resolves.toBe(true)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/waypoints')
    expect(init.method).toBe('PUT')
    expect(init.cache).toBe('no-store')
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(JSON.parse(init.body as string)).toEqual({ poses: list })
    expect(init.signal).toBeTruthy()
  })

  it('returns false on non-ok, bad body, network error or unavailable fetch', async () => {
    vi.stubGlobal('fetch', undefined)
    await expect(saveWaypointsToDaemon([pose()])).resolves.toBe(false)

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(okJson({ ok: true }, false, 413))
    await expect(saveWaypointsToDaemon([pose()])).resolves.toBe(false)
    fetchMock.mockResolvedValueOnce(okJson({ ok: false }))
    await expect(saveWaypointsToDaemon([pose()])).resolves.toBe(false)
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(saveWaypointsToDaemon([pose()])).resolves.toBe(false)
  })
})
