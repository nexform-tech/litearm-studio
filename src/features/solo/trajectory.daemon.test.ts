import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  deleteTrajectoryFromDaemon,
  fetchTrajectoryFromDaemon,
  importTrajectoriesToDaemon,
  loadTrajectoryLibraryFromDaemon,
  renameTrajectoryInDaemon,
  saveTrajectoryToDaemon,
  TRAJECTORY_STORE_TIMEOUT_MS,
  type Trajectory,
  type TrajectoryMeta,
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

function meta(i: number): TrajectoryMeta {
  return {
    id: `t${i}`,
    name: `Trajectory ${i}`,
    createdAt: i,
    sampleCount: 2,
    durationMs: 1000,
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

describe('loadTrajectoryLibraryFromDaemon', () => {
  it('GETs /api/trajectories, validates metadata and reads the configured limit', async () => {
    const valid = [meta(0), meta(1)]
    const fetchMock = vi.fn(async () =>
      okJson({
        ok: true,
        maxTrajectories: 25,
        trajectories: [{ id: 'bad', name: 'bad', sampleCount: 0 }, ...valid],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({
      kind: 'ok',
      value: { trajectories: valid, maxTrajectories: 25 },
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/trajectories')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeTruthy()
  })

  it('maps missing/bad shapes and network failures to unavailable, and daemon errors to error', async () => {
    vi.stubGlobal('fetch', undefined)
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({ kind: 'unavailable' })

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(okJson({ ok: true, trajectories: [] }))
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({ kind: 'unavailable' })
    fetchMock.mockResolvedValueOnce(okJson({ ok: true, maxTrajectories: 10 }))
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({ kind: 'unavailable' })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json')
      },
    } as unknown as Response)
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({ kind: 'unavailable' })
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({ kind: 'unavailable' })
    fetchMock.mockResolvedValueOnce(
      okJson({ ok: false, error: 'bad-request', detail: '不行' }, false, 400),
    )
    await expect(loadTrajectoryLibraryFromDaemon()).resolves.toEqual({
      kind: 'error',
      error: 'bad-request',
      detail: '不行',
    })
  })

  it('aborts and returns unavailable after the timeout', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)

    let settled = false
    const pending = loadTrajectoryLibraryFromDaemon().then((value) => {
      settled = true
      return value
    })
    await vi.advanceTimersByTimeAsync(TRAJECTORY_STORE_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toEqual({ kind: 'unavailable' })
    expect(signal?.aborted).toBe(true)
  })
})

describe('single-trajectory daemon requests', () => {
  it('fetches one trajectory by encoded id and validates its samples', async () => {
    const traj = trajectory(0)
    const fetchMock = vi.fn(async () => okJson({ ok: true, trajectory: traj }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(fetchTrajectoryFromDaemon('a/b')).resolves.toEqual({ kind: 'ok', value: traj })
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/trajectories/a%2Fb')

    fetchMock.mockResolvedValueOnce(okJson({ ok: true, trajectory: { ...traj, samples: [] } }))
    await expect(fetchTrajectoryFromDaemon('t0')).resolves.toEqual({ kind: 'unavailable' })
    fetchMock.mockResolvedValueOnce(okJson({ ok: false, error: 'not-found' }, false, 404))
    await expect(fetchTrajectoryFromDaemon('t0')).resolves.toEqual({
      kind: 'error',
      error: 'not-found',
      detail: 'not-found',
    })
  })

  it('PUTs a trajectory with its metadata response and maps library-full errors', async () => {
    const traj = trajectory(0)
    const fetchMock = vi.fn(async () => okJson({ ok: true, trajectory: meta(0) }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(saveTrajectoryToDaemon(traj)).resolves.toEqual({ kind: 'ok', value: meta(0) })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/trajectories/t0')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ trajectory: traj })

    fetchMock.mockResolvedValueOnce(
      okJson({ ok: false, error: 'library-full', detail: '轨迹库最多保存 1 条轨迹' }, false, 409),
    )
    await expect(saveTrajectoryToDaemon(traj)).resolves.toEqual({
      kind: 'error',
      error: 'library-full',
      detail: '轨迹库最多保存 1 条轨迹',
    })
  })

  it('renames with PATCH and deletes with DELETE', async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, trajectory: meta(0) }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(renameTrajectoryInDaemon('t0', 'New')).resolves.toEqual({
      kind: 'ok',
      value: meta(0),
    })
    const [, patchInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(patchInit).toMatchObject({ method: 'PATCH' })
    expect(JSON.parse(patchInit.body as string)).toEqual({ name: 'New' })

    fetchMock.mockResolvedValueOnce(okJson({ ok: true, deleted: true }))
    await expect(deleteTrajectoryFromDaemon('t0')).resolves.toEqual({ kind: 'ok', value: true })
    const [, deleteInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(deleteInit).toMatchObject({ method: 'DELETE' })
  })

  it('imports from a path or content', async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, imported: [meta(2)] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(importTrajectoriesToDaemon({ path: '/tmp/a.json' })).resolves.toEqual({
      kind: 'ok',
      value: [meta(2)],
    })
    const [importUrl, importInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(importUrl).toBe('/api/trajectories/import')
    expect(importInit.method).toBe('POST')
    expect(JSON.parse(importInit.body as string)).toEqual({ path: '/tmp/a.json' })
  })
})
