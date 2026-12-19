import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { setTimeDisplay, systemTimeZone } from '@/lib/timeDisplay'
import { TopBarClock } from './TopBarClock'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.localStorage.clear()
  setTimeDisplay({ timeZone: null, hour12: false })
})

beforeEach(async () => {
  window.localStorage.clear()
  setTimeDisplay({ timeZone: null, hour12: false })
  await i18n.changeLanguage('zh')
})

describe('TopBarClock', () => {
  it('shows the time in the chosen zone with its UTC offset suffix', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T06:03:05Z'))
    setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: false })
    render(<TopBarClock />)

    const clock = screen.getByTestId('topbar-clock')
    expect(clock.textContent).toContain('14:03:05')
    expect(screen.getByTestId('topbar-clock-offset').textContent).toBe('UTC+08:00')
    expect(clock.getAttribute('title')).toContain('2026-12-19 14:03:05')
    expect(clock.getAttribute('title')).toContain('Asia/Shanghai')
    expect(clock.getAttribute('title')).toContain('UTC+08:00')
  })

  it('ticks every second without a remount', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T06:03:05Z'))
    setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: false })
    render(<TopBarClock />)
    expect(screen.getByTestId('topbar-clock').textContent).toContain('14:03:05')

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByTestId('topbar-clock').textContent).toContain('14:03:06')
  })

  it('has no offset suffix when following the system zone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T06:03:05Z'))
    render(<TopBarClock />)

    expect(screen.queryByTestId('topbar-clock-offset')).toBeNull()
    expect(screen.getByTestId('topbar-clock').getAttribute('title')).toContain(systemTimeZone())
  })

  it('follows the 12-hour preference', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T06:03:05Z'))
    setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: true })
    render(<TopBarClock />)

    const text = screen.getByTestId('topbar-clock').textContent ?? ''
    expect(text).toContain('02:03:05')
    expect(text).toContain('下午')
  })
})
