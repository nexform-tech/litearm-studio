import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_METRICS_VISIBLE,
  METRICS_VISIBLE_STORAGE_KEY,
  readStoredMetricsVisible,
  storeMetricsVisible,
} from './metricsVisibility'

// 指标面板的折叠选择要跨刷新记住；坏值必须退回默认（展开），
// 与曲线指标选择的存储约定一致。
describe('live curve panel visibility', () => {
  afterEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('defaults to visible when nothing was stored', () => {
    expect(readStoredMetricsVisible()).toBe(DEFAULT_METRICS_VISIBLE)
    expect(DEFAULT_METRICS_VISIBLE).toBe(true)
  })

  it('round-trips collapsed and expanded choices', () => {
    storeMetricsVisible(false)
    expect(window.localStorage.getItem(METRICS_VISIBLE_STORAGE_KEY)).toBe('0')
    expect(readStoredMetricsVisible()).toBe(false)

    storeMetricsVisible(true)
    expect(window.localStorage.getItem(METRICS_VISIBLE_STORAGE_KEY)).toBe('1')
    expect(readStoredMetricsVisible()).toBe(true)
  })

  it('falls back to visible for a value that is not a stored flag', () => {
    window.localStorage.setItem(METRICS_VISIBLE_STORAGE_KEY, 'maybe')
    expect(readStoredMetricsVisible()).toBe(DEFAULT_METRICS_VISIBLE)

    window.localStorage.setItem(METRICS_VISIBLE_STORAGE_KEY, '')
    expect(readStoredMetricsVisible()).toBe(DEFAULT_METRICS_VISIBLE)
  })

  it('keeps working when localStorage throws (private mode / quota)', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(readStoredMetricsVisible()).toBe(DEFAULT_METRICS_VISIBLE)

    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => storeMetricsVisible(false)).not.toThrow()
  })
})
