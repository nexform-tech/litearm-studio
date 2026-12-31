import { beforeEach, describe, expect, it } from 'vitest'
import { normalizeLimits, readStoredSpeed } from './useSoloState'

describe('normalizeLimits', () => {
  it('accepts {min,max} objects and [min,max] arrays', () => {
    expect(normalizeLimits({ limits: [{ min: -1, max: 1 }, [0, 2]] })).toEqual([
      { min: -1, max: 1 },
      { min: 0, max: 2 },
    ])
  })

  it('returns null for missing/empty/invalid limits', () => {
    expect(normalizeLimits(null)).toBeNull()
    expect(normalizeLimits({ limits: [] })).toBeNull()
    expect(normalizeLimits({ limits: [{ min: 1, max: 0 }] })).toBeNull()
    expect(normalizeLimits({ limits: [{ min: 'x', max: 1 }] })).toBeNull()
    expect(normalizeLimits({ limits: [null] })).toBeNull()
  })
})

describe('readStoredSpeed', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults to 50 when nothing is stored', () => {
    expect(readStoredSpeed()).toBe(50)
  })

  it('reads the persisted speed', () => {
    localStorage.setItem('litearm.solo.speed', '75')
    expect(readStoredSpeed()).toBe(75)
  })

  it('clamps out-of-range values into [0, 100]', () => {
    localStorage.setItem('litearm.solo.speed', '180')
    expect(readStoredSpeed()).toBe(100)
    localStorage.setItem('litearm.solo.speed', '-5')
    expect(readStoredSpeed()).toBe(1)
  })

  it('falls back to the default for invalid values', () => {
    localStorage.setItem('litearm.solo.speed', 'not-a-number')
    expect(readStoredSpeed()).toBe(50)
  })
})
