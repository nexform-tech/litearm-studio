import { describe, expect, it, vi } from 'vitest'
import {
  addTrajectory,
  downsampleTrajectory,
  formatDuration,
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

  it('keeps at most ten trajectories, newest first', () => {
    const store = storage()
    let list: Trajectory[] = []
    for (let i = 0; i < MAX_TRAJECTORIES + 2; i++) list = addTrajectory(list, trajectory(i))
    expect(list).toHaveLength(MAX_TRAJECTORIES)
    expect(list[0].id).toBe('t11')
    expect(saveTrajectories(list, store)).toBe(true)
    expect(loadTrajectories(store)).toHaveLength(MAX_TRAJECTORIES)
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
})

describe('formatDuration', () => {
  it('formats seconds and minutes', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(12_300)).toBe('12s')
    expect(formatDuration(65_000)).toBe('1:05')
  })
})
