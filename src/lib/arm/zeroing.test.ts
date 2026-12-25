import { describe, expect, it } from 'vitest'
import { EMPTY_ZEROING_STATE, firmwareSupportsZeroing, normalizeZeroingState } from './zeroing'

describe('zeroing helpers', () => {
  it('compares firmware versions against 1.14.2', () => {
    expect(firmwareSupportsZeroing('Litearm1.14.2-7J')).toBe(true)
    expect(firmwareSupportsZeroing('Litearm1.14.3-7J')).toBe(true)
    expect(firmwareSupportsZeroing('Litearm1.15.0-7J')).toBe(true)
    expect(firmwareSupportsZeroing('Litearm1.14.1-7J')).toBe(false)
    expect(firmwareSupportsZeroing('Litearm1.8.0-7J')).toBe(false)
    expect(firmwareSupportsZeroing('')).toBe(false)
    expect(firmwareSupportsZeroing(null)).toBe(false)
  })

  it('normalizes a partial zero_state defensively', () => {
    expect(normalizeZeroingState(null)).toEqual(EMPTY_ZEROING_STATE)
    const s = normalizeZeroingState({
      rev: 3,
      active: true,
      phase: 'seeking',
      mode: 'auto',
      axis: 5,
      side: 1,
      index: 3,
      total: 7,
      axes: [7, 6, 5],
      q: 0.2,
      holding: false,
      results: [{ axis: 7, status: 'written', code: 'ok', qAfter: 0 }],
    })
    expect(s.rev).toBe(3)
    expect(s.phase).toBe('seeking')
    expect(s.axes).toEqual([7, 6, 5])
    expect(s.results).toHaveLength(1)
    expect(s.results[0].axis).toBe(7)
    expect(s.error).toBeNull()
  })
})
