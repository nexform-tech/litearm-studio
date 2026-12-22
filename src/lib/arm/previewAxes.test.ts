import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PREVIEW_AXES,
  PREVIEW_AXES_STORAGE_KEY,
  readStoredPreviewAxes,
  storePreviewAxes,
} from './previewAxes'

describe('3D preview axes view persistence', () => {
  afterEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('defaults to base and tolerates invalid or unavailable storage', () => {
    expect(readStoredPreviewAxes()).toBe(DEFAULT_PREVIEW_AXES)

    window.localStorage.setItem(PREVIEW_AXES_STORAGE_KEY, 'world')
    expect(readStoredPreviewAxes()).toBe(DEFAULT_PREVIEW_AXES)

    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(readStoredPreviewAxes()).toBe(DEFAULT_PREVIEW_AXES)

    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => storePreviewAxes('joint')).not.toThrow()
  })
})
