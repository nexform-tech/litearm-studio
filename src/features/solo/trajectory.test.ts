import { describe, expect, it, vi } from 'vitest'
import {
  addTrajectory,
  canAddTrajectory,
  DEFAULT_REPLAY_SPEED,
  deleteTrajectorySample,
  editTrajectorySample,
  estimatedReplayDurationMs,
  formatDuration,
  formatTimestamp,
  jointLimitFor,
  loadTrajectories,
  MAX_TRAJECTORIES,
  MAX_TRAJECTORY_SAMPLES,
  parseJointInput,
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
  trimTrajectorySamples,
  updateTrajectorySamples,
  validateTrajectorySamples,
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

describe('trajectory editing helpers', () => {
  const good = [sample(0, [0, 0, 0]), sample(0.5, [0.1, 0.2, 0.3])]

  it('accepts valid edited samples including values exactly on soft limits', () => {
    expect(validateTrajectorySamples(good, { jointCount: 3 })).toBeNull()
    const atLimits = [
      sample(0, [2.809547, -1.727547, 0, 0.017547, 0, 0, 0]),
      sample(1, [-2.809547, 1.727547, 0, -3.071547, 0, 0, 0]),
    ]
    expect(validateTrajectorySamples(atLimits)).toBeNull()
    // 裁剪首部后首点时间戳大于 0 仍然合法。
    expect(
      validateTrajectorySamples([sample(0.25, [0, 0, 0]), sample(0.75, [0, 0, 0])]),
    ).toBeNull()
  })

  it('rejects too few or too many samples', () => {
    expect(validateTrajectorySamples([sample(0)])).toEqual({ code: 'tooFew', min: 2 })
    expect(validateTrajectorySamples([])).toEqual({ code: 'tooFew', min: 2 })
    const tooMany = Array.from({ length: MAX_TRAJECTORY_SAMPLES + 1 }, (_, i) =>
      sample(i / 100, [0]),
    )
    expect(validateTrajectorySamples(tooMany)).toEqual({
      code: 'tooMany',
      max: MAX_TRAJECTORY_SAMPLES,
    })
  })

  it('rejects invalid numbers, time order, joint counts and velocities', () => {
    expect(
      validateTrajectorySamples([
        sample(0, [0, 0, 0]),
        sample(0.5, [Number.NaN, 0, 0]),
      ]),
    ).toEqual({ code: 'invalidNumber', index: 1, joint: 0 })
    expect(
      validateTrajectorySamples([
        sample(0, [0, 0, 0]),
        { t: Number.POSITIVE_INFINITY, q: [0, 0, 0], dq: [0, 0, 0] },
      ]),
    ).toEqual({ code: 'invalidTime', index: 1 })
    expect(
      validateTrajectorySamples([sample(-0.1, [0, 0, 0]), sample(0.5, [0, 0, 0])]),
    ).toEqual({ code: 'invalidTime', index: 0 })
    expect(
      validateTrajectorySamples([sample(0, [0, 0, 0]), sample(0, [0, 0, 0])]),
    ).toEqual({ code: 'timeOrder', index: 1 })
    expect(
      validateTrajectorySamples([sample(0, [0, 0, 0]), sample(0.5, [0, 0, 0]), sample(0.4, [0, 0, 0])]),
    ).toEqual({ code: 'timeOrder', index: 2 })
    expect(
      validateTrajectorySamples(
        [sample(0, [0, 0, 0]), sample(0.5, [0, 0])],
        { jointCount: 3 },
      ),
    ).toEqual({ code: 'jointCount', index: 1, joints: 3 })
    expect(
      validateTrajectorySamples([
        sample(0, [0, 0, 0]),
        { t: 0.5, q: [0, 0, 0], dq: [0, 0] },
      ]),
    ).toEqual({ code: 'jointCount', index: 1, joints: 3 })
    expect(
      validateTrajectorySamples([
        sample(0, [0, 0, 0]),
        { t: 0.5, q: [0, 0, 0], dq: [0, Number.NaN, 0] },
      ]),
    ).toEqual({ code: 'invalidVelocity', index: 1 })
  })

  it('rejects joint values outside the controller soft limits', () => {
    expect(
      validateTrajectorySamples([sample(0, [0, 0, 0]), sample(0.5, [2.9, 0, 0])]),
    ).toEqual({
      code: 'outOfLimit',
      index: 1,
      joint: 0,
      min: -2.809547,
      max: 2.809547,
    })
    // J4 上限只有 0.017547 rad，且限位非对称。
    expect(
      validateTrajectorySamples([
        sample(0, [0, 0, 0, 0]),
        sample(0.5, [0, 0, 0, 0.02]),
      ]),
    ).toEqual({
      code: 'outOfLimit',
      index: 1,
      joint: 3,
      min: -3.071547,
      max: 0.017547,
    })
  })

  it('uses daemon-reported joint limits with per-joint built-in fallback', () => {
    const custom = [{ min: -0.5, max: 0.5 }]
    expect(jointLimitFor(0, custom)).toEqual({ min: -0.5, max: 0.5 })
    expect(jointLimitFor(1, custom)).toEqual({ min: -1.727547, max: 1.727547 })
    expect(jointLimitFor(0, null)).toEqual({ min: -2.809547, max: 2.809547 })
    expect(
      validateTrajectorySamples([sample(0, [0.6, 0]), sample(0.5, [0, 0])], {
        limits: custom,
      }),
    ).toEqual({ code: 'outOfLimit', index: 0, joint: 0, min: -0.5, max: 0.5 })
    expect(
      validateTrajectorySamples([sample(0, [0.4, 0]), sample(0.5, [0, 0])], {
        limits: custom,
      }),
    ).toBeNull()
    // 第 2 轴没有自定义限位时回退到内置 JOINT_LIMITS。
    expect(
      validateTrajectorySamples([sample(0, [0, 2]), sample(0.5, [0, 0])], {
        limits: custom,
      }),
    ).toEqual({ code: 'outOfLimit', index: 0, joint: 1, min: -1.727547, max: 1.727547 })
  })

  it('parses finite decimal joint inputs and rejects malformed text', () => {
    expect(parseJointInput('0')).toBe(0)
    expect(parseJointInput(' -0.5 ')).toBe(-0.5)
    expect(parseJointInput('+1.25')).toBe(1.25)
    expect(parseJointInput('1e-3')).toBe(0.001)
    expect(parseJointInput('.5')).toBe(0.5)
    for (const bad of ['', '   ', 'abc', 'NaN', 'Infinity', '-Infinity', '1e999', '0x10', '1,2']) {
      expect(parseJointInput(bad)).toBeNull()
    }
  })

  it('edits a sample joint value and recomputes its dq from neighbours only', () => {
    const samples = [
      sample(0, [0], [0]),
      sample(1, [1], [1]),
      sample(2, [3], [3]),
    ]
    const central = editTrajectorySample(samples, 1, [2])
    expect(central.map((s) => s.t)).toEqual([0, 1, 2])
    expect(central[1].q).toEqual([2])
    expect(central[1].dq).toEqual([1.5]) // (3 - 0) / (2 - 0)
    expect(central[0]).toEqual(samples[0])
    expect(central[2]).toEqual(samples[2])
    // 原数组不被修改。
    expect(samples[1].q).toEqual([1])
    expect(samples[1].dq).toEqual([1])

    expect(editTrajectorySample(samples, 0, [2])[0].dq).toEqual([-1]) // (1 - 2) / 1
    expect(editTrajectorySample(samples, 2, [4])[2].dq).toEqual([3]) // (4 - 1) / 1
  })

  it('deletes a sample and trims head/tail while preserving remaining timestamps', () => {
    const samples = [
      sample(0, [0], [0]),
      sample(0.5, [0.1], [0.2]),
      sample(1, [0.2], [0.3]),
      sample(1.5, [0.3], [0.4]),
      sample(2, [0.4], [0.5]),
    ]
    const deleted = deleteTrajectorySample(samples, 2)
    expect(deleted.map((s) => s.t)).toEqual([0, 0.5, 1.5, 2])
    expect(deleted[1].dq).toEqual([0.2])
    expect(deleteTrajectorySample(samples, 99).map((s) => s.t)).toEqual([
      0, 0.5, 1, 1.5, 2,
    ])

    const trimmed = trimTrajectorySamples(samples, 1, 2)
    expect(trimmed?.map((s) => s.t)).toEqual([0.5, 1])
    expect(trimmed?.[0].dq).toEqual([0.2])
    // 至少保留一个点；负数、非整数或裁光全部点都拒绝。
    expect(trimTrajectorySamples(samples, 4, 0)?.map((s) => s.t)).toEqual([2])
    expect(trimTrajectorySamples(samples, 3, 2)).toBeNull()
    expect(trimTrajectorySamples(samples, -1, 0)).toBeNull()
    expect(trimTrajectorySamples(samples, 0.5, 0)).toBeNull()
  })

  it('replaces samples by id while keeping identity fields', () => {
    const list = [trajectory(0), trajectory(1)]
    const replacement = [sample(0.25, [0.2]), sample(0.75, [0.3])]
    const next = updateTrajectorySamples(list, 't1', replacement)
    expect(next[0]).toBe(list[0])
    expect(next[1]).toEqual({
      ...list[1],
      samples: replacement,
    })
    expect(next[1].id).toBe('t1')
    expect(next[1].name).toBe(list[1].name)
    expect(next[1].createdAt).toBe(list[1].createdAt)
    expect(updateTrajectorySamples(list, 'missing', replacement)).toBe(list)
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
