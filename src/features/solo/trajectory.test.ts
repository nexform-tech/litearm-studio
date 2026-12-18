import { describe, expect, it, vi } from 'vitest'
import {
  addTrajectory,
  buildReplaySchedule,
  canAddTrajectory,
  downsampleTrajectory,
  formatDuration,
  formatTimestamp,
  loadTrajectories,
  MAX_TRAJECTORIES,
  MAX_TRAJECTORY_POINTS,
  removeTrajectory,
  renameTrajectory,
  saveTrajectories,
  TRAJECTORY_STORAGE_KEY,
  type Trajectory,
} from './trajectory'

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

function trajectory(i: number): Trajectory {
  return {
    id: `t${i}`,
    name: `Trajectory ${i}`,
    points: [[0, 0, 0, 0, 0, 0, 0], [0.1, 0, 0, 0, 0, 0, 0]],
    createdAt: i,
    durationMs: 1200,
  }
}

describe('downsampleTrajectory', () => {
  it('keeps a short trajectory unchanged', () => {
    const points = Array.from({ length: 3 }, (_, i) => [i, i, i, i, i, i, i])
    expect(downsampleTrajectory(points)).toEqual(points)
  })

  it('limits a long trajectory and keeps both endpoints', () => {
    const points = Array.from({ length: 240 }, (_, i) => [i, 0, 0, 0, 0, 0, 0])
    const reduced = downsampleTrajectory(points)
    expect(reduced).toHaveLength(MAX_TRAJECTORY_POINTS)
    expect(reduced[0]).toEqual(points[0])
    expect(reduced.at(-1)).toEqual(points.at(-1))
  })

  it('handles a single-point limit', () => {
    const points = [[0, 1], [2, 3]]
    expect(downsampleTrajectory(points, 1)).toEqual([[0, 1]])
  })
})

describe('trajectory storage', () => {
  it('round-trips valid trajectories and drops invalid entries', () => {
    const store = storage()
    const good = trajectory(0)
    store.setItem(
      TRAJECTORY_STORAGE_KEY,
      JSON.stringify([good, { id: 'bad', name: 'x', points: [] }]),
    )
    expect(loadTrajectories(store)).toEqual([good])
  })

  it('ignores malformed JSON and unavailable storage', () => {
    const store = storage()
    store.setItem(TRAJECTORY_STORAGE_KEY, '{not json')
    expect(loadTrajectories(store)).toEqual([])
    expect(loadTrajectories(undefined)).toEqual([])
    expect(saveTrajectories([], null as unknown as Storage)).toBe(false)
  })

  it('prepends without dropping entries and guards the limit with canAddTrajectory', () => {
    let list: Trajectory[] = []
    for (let i = 0; i < MAX_TRAJECTORIES + 2; i++) list = addTrajectory(list, trajectory(i))
    expect(list).toHaveLength(MAX_TRAJECTORIES + 2)
    expect(list[0].id).toBe('t11')
    expect(list.at(-1)?.id).toBe('t0')
    expect(saveTrajectories(list, storage())).toBe(true)

    const nine = Array.from({ length: MAX_TRAJECTORIES - 1 }, (_, i) => trajectory(i))
    expect(canAddTrajectory(nine)).toBe(true)
    const ten = [...nine, trajectory(MAX_TRAJECTORIES)]
    expect(canAddTrajectory(ten)).toBe(false)
  })

  it('caps loaded and saved lists at ten trajectories', () => {
    const store = storage()
    const list = Array.from({ length: MAX_TRAJECTORIES + 2 }, (_, i) => trajectory(i))
    expect(saveTrajectories(list, store)).toBe(true)
    const loaded = loadTrajectories(store)
    expect(loaded).toHaveLength(MAX_TRAJECTORIES)
    expect(loaded[0].id).toBe('t0')
  })

  it('drops trajectories with too many points or mismatched joint counts', () => {
    const store = storage()
    const good = trajectory(0)
    const tooMany: Trajectory = {
      ...trajectory(1),
      points: Array.from({ length: MAX_TRAJECTORY_POINTS + 1 }, () => [0, 0, 0, 0, 0, 0, 0]),
    }
    const atLimit: Trajectory = {
      ...trajectory(2),
      points: Array.from({ length: MAX_TRAJECTORY_POINTS }, () => [0, 0, 0, 0, 0, 0, 0]),
    }
    const mismatched: Trajectory = {
      ...trajectory(3),
      points: [
        [0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0],
      ],
    }
    const nonFinite: Trajectory = {
      ...trajectory(4),
      points: [[0, Number.NaN, 0]],
    }
    store.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([tooMany, good, atLimit, mismatched, nonFinite]))
    expect(loadTrajectories(store).map((t) => t.id)).toEqual(['t0', 't2'])
  })

  it('removes and renames by id, ignoring an empty name', () => {
    const list = [trajectory(0), trajectory(1)]
    expect(removeTrajectory(list, 't0').map((t) => t.id)).toEqual(['t1'])
    expect(renameTrajectory(list, 't0', '  new name  ')[0].name).toBe('new name')
    expect(renameTrajectory(list, 't0', '   ')[0].name).toBe('Trajectory 0')
  })

  it('survives a storage quota error', () => {
    const store = storage()
    vi.spyOn(store, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(saveTrajectories([trajectory(0)], store)).toBe(false)
  })

  it('returns false when storage setItem throws', () => {
    const throwing = {
      ...storage(),
      setItem: () => {
        throw new Error('denied')
      },
    } as Storage
    expect(saveTrajectories([trajectory(0)], throwing)).toBe(false)
  })

  it('returns an empty list when storage getItem throws', () => {
    const throwing = {
      ...storage(),
      getItem: () => {
        throw new Error('denied')
      },
    } as Storage
    expect(loadTrajectories(throwing)).toEqual([])
  })
})

describe('formatDuration', () => {
  it('formats seconds and minutes', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(12_300)).toBe('12s')
    expect(formatDuration(65_000)).toBe('1:05')
  })
})

describe('formatTimestamp', () => {
  it('formats local time as YYYY-MM-DD HH:mm with zero padding', () => {
    expect(formatTimestamp(new Date(2026, 0, 5, 7, 3).getTime())).toBe('2026-01-05 07:03')
    expect(formatTimestamp(new Date(2025, 11, 31, 23, 59).getTime())).toBe('2025-12-31 23:59')
    expect(formatTimestamp(new Date(2024, 1, 29, 0, 0).getTime())).toBe('2024-02-29 00:00')
  })

  it('returns a dash for invalid or non-finite input', () => {
    expect(formatTimestamp(Number.NaN)).toBe('—')
    expect(formatTimestamp(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatTimestamp(Number.NEGATIVE_INFINITY)).toBe('—')
    expect(formatTimestamp(8.64e15 + 1)).toBe('—')
  })
})

describe('buildReplaySchedule', () => {
  it('spaces offsets evenly across the duration', () => {
    expect(buildReplaySchedule([[0], [1], [2]], 1000)).toEqual([0, 500, 1000])
    expect(buildReplaySchedule([[0], [1], [2], [3]], 1000)).toEqual([0, 333, 667, 1000])
  })

  it('handles single or empty point lists', () => {
    expect(buildReplaySchedule([[0, 1]], 1000)).toEqual([0])
    expect(buildReplaySchedule([], 1000)).toEqual([0])
  })

  it('returns zeros for non-positive or non-finite durations', () => {
    const points = [[0], [1], [2]]
    expect(buildReplaySchedule(points, 0)).toEqual([0, 0, 0])
    expect(buildReplaySchedule(points, -100)).toEqual([0, 0, 0])
    expect(buildReplaySchedule(points, Number.NaN)).toEqual([0, 0, 0])
    expect(buildReplaySchedule(points, Number.POSITIVE_INFINITY)).toEqual([0, 0, 0])
  })

  it('does not mutate the input points', () => {
    const points = [[0, 1], [2, 3], [4, 5]]
    const snapshot = points.map((p) => [...p])
    buildReplaySchedule(points, 500)
    expect(points).toEqual(snapshot)
  })
})
