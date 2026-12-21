import { describe, expect, it, vi } from 'vitest'
import {
  addTrajectory,
  canAddTrajectory,
  DEFAULT_REPLAY_SPEED,
  estimatedReplayDurationMs,
  formatDuration,
  formatTimestamp,
  loadTrajectories,
  MAX_TRAJECTORIES,
  MAX_TRAJECTORY_SAMPLES,
  removeTrajectory,
  renameTrajectory,
  REPLAY_SPEED_OPTIONS,
  saveTrajectories,
  TRAJECTORY_STORAGE_KEY,
  trajectoryDurationMs,
  trajectoryEvents,
  sortTrajectoryEvents,
  MAX_TRAJECTORY_EVENTS,
  GRASP_FORCE_MAX_N,
  type Trajectory,
  type TrajectoryEvent,
  type TrajectorySample,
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

function sample(t: number, q: number[] = [0, 0, 0, 0, 0, 0, 0], dq = q.map(() => 0)): TrajectorySample {
  return { t, q, dq }
}

function trajectory(i: number): Trajectory {
  return {
    id: `t${i}`,
    name: `Trajectory ${i}`,
    samples: [sample(0), sample(0.5, [0.1, 0, 0, 0, 0, 0, 0])],
    createdAt: i,
  }
}

describe('trajectory duration helpers', () => {
  it('derives duration from the first and last sample timestamps', () => {
    const samples = [sample(0), sample(0.4), sample(1.2345)]
    expect(trajectoryDurationMs(samples)).toBe(1235)
    expect(trajectoryDurationMs({ ...trajectory(0), samples })).toBe(1235)
  })

  it('returns zero for short or invalid sample lists', () => {
    expect(trajectoryDurationMs([])).toBe(0)
    expect(trajectoryDurationMs([sample(0)])).toBe(0)
    expect(trajectoryDurationMs(undefined)).toBe(0)
    expect(trajectoryDurationMs([{ t: Number.NaN, q: [0], dq: [0] }, sample(1)])).toBe(0)
  })

  it('scales the recorded duration by the replay speed multiplier', () => {
    // 只允许放慢 (≤1×)：加速会让固件 joint-follow 跟不上、轨迹变形。
    expect(REPLAY_SPEED_OPTIONS).toEqual([0.25, 0.5, 0.75, 1])
    expect(REPLAY_SPEED_OPTIONS.every((s) => s <= 1)).toBe(true)
    expect(DEFAULT_REPLAY_SPEED).toBe(1)
    expect(estimatedReplayDurationMs(10_000, 0.25)).toBe(40_000)
    expect(estimatedReplayDurationMs(10_000, 0.5)).toBe(20_000)
    expect(estimatedReplayDurationMs(10_000, 1)).toBe(10_000)
    expect(estimatedReplayDurationMs(10_000, 0)).toBe(10_000)
    expect(estimatedReplayDurationMs(Number.NaN, 2)).toBe(0)
  })
})

describe('trajectory storage', () => {
  it('round-trips valid timestamped samples and drops invalid entries', () => {
    const store = storage()
    const good = trajectory(0)
    store.setItem(
      TRAJECTORY_STORAGE_KEY,
      JSON.stringify([good, { id: 'bad', name: 'x', samples: [] }]),
    )
    expect(loadTrajectories(store)).toEqual([good])
  })

  it('ignores the obsolete v1 shape and key', () => {
    const store = storage()
    store.setItem(
      'litearm_trajectories_v1',
      JSON.stringify([
        { id: 'old', name: 'old', points: [[0], [0.1]], createdAt: 1, durationMs: 100 },
      ]),
    )
    expect(loadTrajectories(store)).toEqual([])
    store.setItem(
      TRAJECTORY_STORAGE_KEY,
      JSON.stringify([
        { id: 'old', name: 'old', points: [[0], [0.1]], createdAt: 1, durationMs: 100 },
      ]),
    )
    expect(loadTrajectories(store)).toEqual([])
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

  it('drops trajectories with invalid sample shape, ordering or limits', () => {
    const store = storage()
    const good = trajectory(0)
    const tooFew: Trajectory = {
      ...trajectory(1),
      samples: [sample(0)],
    }
    const tooMany: Trajectory = {
      ...trajectory(2),
      samples: Array.from({ length: MAX_TRAJECTORY_SAMPLES + 1 }, (_, i) => sample(i / 100)),
    }
    const nonIncreasing: Trajectory = {
      ...trajectory(3),
      samples: [sample(0), sample(0.2), sample(0.2)],
    }
    const decreasing: Trajectory = {
      ...trajectory(4),
      samples: [sample(0.5), sample(0.2)],
    }
    const negativeTime: Trajectory = {
      ...trajectory(5),
      samples: [sample(-0.1), sample(0.2)],
    }
    const mismatchedJoints: Trajectory = {
      ...trajectory(6),
      samples: [
        sample(0, [0, 0, 0], [0, 0, 0]),
        sample(0.1, [0, 0], [0, 0]),
      ],
    }
    const mismatchedDq: Trajectory = {
      ...trajectory(7),
      samples: [
        sample(0, [0, 0, 0], [0, 0]),
        sample(0.1, [0, 0, 0], [0, 0, 0]),
      ],
    }
    const emptyQ: Trajectory = {
      ...trajectory(8),
      samples: [
        sample(0, [], []),
        sample(0.1, [], []),
      ],
    }
    const nonFinite: Trajectory = {
      ...trajectory(9),
      samples: [
        sample(0, [0, 0, 0], [0, 0, 0]),
        { t: 0.1, q: [0, null as unknown as number, 0], dq: [0, 0, 0] },
      ],
    }
    const nonFiniteT = '{ "id":"t10","name":"x","createdAt":1,"samples":[{"t":0,"q":[0],"dq":[0]},{"t":1e999,"q":[0],"dq":[0]}]}'
    const atLimit: Trajectory = {
      ...trajectory(11),
      samples: Array.from({ length: MAX_TRAJECTORY_SAMPLES }, (_, i) => sample(i / 100)),
    }
    store.setItem(
      TRAJECTORY_STORAGE_KEY,
      JSON.stringify([
        tooFew,
        good,
        tooMany,
        nonIncreasing,
        decreasing,
        negativeTime,
        mismatchedJoints,
        mismatchedDq,
        emptyQ,
        nonFinite,
        atLimit,
      ]),
    )
    expect(loadTrajectories(store).map((t) => t.id)).toEqual(['t0', 't11'])

    store.setItem(TRAJECTORY_STORAGE_KEY, `[${nonFiniteT}]`)
    expect(loadTrajectories(store)).toEqual([])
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

describe('trajectory grasp events', () => {
  it('loads legacy trajectories without events unchanged and round-trips events', () => {
    const store = storage()
    const legacy = trajectory(0)
    store.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([legacy]))
    expect(loadTrajectories(store)).toEqual([legacy])

    const withEvents: Trajectory = {
      ...trajectory(1),
      events: [
        { sampleIndex: 1, action: 'grasp', forceN: 20 },
        { sampleIndex: 1, action: 'release' },
      ],
    }
    store.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([legacy, withEvents]))
    expect(loadTrajectories(store)).toEqual([legacy, withEvents])
    expect(saveTrajectories([legacy, withEvents], store)).toBe(true)
    expect(loadTrajectories(store)[1].events).toEqual(withEvents.events)
    expect(trajectoryEvents(legacy)).toEqual([])
    expect(trajectoryEvents(withEvents)).toEqual(withEvents.events)
  })

  it('sorts events stably by sample index and accepts force boundaries', () => {
    const events: TrajectoryEvent[] = [
      { sampleIndex: 1, action: 'release' },
      { sampleIndex: 0, action: 'grasp', forceN: 40 },
      { sampleIndex: 0, action: 'grasp', forceN: 0 },
    ]
    expect(sortTrajectoryEvents(events)).toEqual([
      { sampleIndex: 0, action: 'grasp', forceN: 40 },
      { sampleIndex: 0, action: 'grasp', forceN: 0 },
      { sampleIndex: 1, action: 'release' },
    ])
    const store = storage()
    const traj = { ...trajectory(0), events }
    store.setItem(TRAJECTORY_STORAGE_KEY, JSON.stringify([traj]))
    expect(loadTrajectories(store)).toEqual([traj])
  })

  it('rejects malformed events on load (bad index/action/force/range)', () => {
    const base = trajectory(0)
    const badEvents: unknown[] = [
      'nope',
      [null],
      [{ sampleIndex: 0, action: 'pinch', forceN: 10 }],
      [{ sampleIndex: -1, action: 'grasp', forceN: 10 }],
      [{ sampleIndex: 2, action: 'grasp', forceN: 10 }],
      [{ sampleIndex: 1.5, action: 'grasp', forceN: 10 }],
      [{ sampleIndex: '0', action: 'grasp', forceN: 10 }],
      [{ sampleIndex: 0, action: 'grasp' }],
      [{ sampleIndex: 0, action: 'grasp', forceN: -1 }],
      [{ sampleIndex: 0, action: 'grasp', forceN: GRASP_FORCE_MAX_N + 0.1 }],
      [{ sampleIndex: 0, action: 'grasp', forceN: Number.NaN }],
      [{ sampleIndex: 0, action: 'grasp', forceN: Number.POSITIVE_INFINITY }],
      [{ sampleIndex: 0, action: 'release', forceN: 10 }],
      Array.from({ length: MAX_TRAJECTORY_EVENTS + 1 }, () => ({
        sampleIndex: 0,
        action: 'release',
      })),
    ]
    for (const events of badEvents) {
      const store = storage()
      store.setItem(
        TRAJECTORY_STORAGE_KEY,
        JSON.stringify([{ ...base, events }]),
      )
      expect(loadTrajectories(store)).toEqual([])
    }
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
