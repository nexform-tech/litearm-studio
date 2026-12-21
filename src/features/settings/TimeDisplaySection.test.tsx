import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import { TIME_DISPLAY_STORAGE_KEY, setTimeDisplay, systemTimeZone } from '@/lib/timeDisplay'
import { TimeDisplaySection } from './TimeDisplaySection'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  setTimeDisplay({ timeZone: null, hour12: false })
})

beforeEach(async () => {
  window.localStorage.clear()
  setTimeDisplay({ timeZone: null, hour12: false })
  await i18n.changeLanguage('zh')
})

function stored() {
  return JSON.parse(window.localStorage.getItem(TIME_DISPLAY_STORAGE_KEY) ?? '{}') as {
    timeZone?: string | null
    hour12?: boolean
  }
}

describe('TimeDisplaySection', () => {
  it('shows the current time and the effective zone with its offset', () => {
    render(<TimeDisplaySection />)

    expect(screen.getByTestId('display-zone').textContent).toBe(systemTimeZone())
    expect(screen.getByTestId('display-zone-offset').textContent).toMatch(/^UTC[+-]\d{2}:\d{2}$/)
    expect(screen.getByTestId('display-current-time').textContent).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    )
  })

  it('applies an explicit IANA zone immediately and persists it', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    fireEvent.change(screen.getByTestId('display-zone-input'), {
      target: { value: 'Asia/Shanghai' },
    })
    fireEvent.click(screen.getByTestId('display-zone-apply'))

    expect(screen.getByTestId('display-zone').textContent).toBe('Asia/Shanghai')
    expect(screen.getByTestId('display-zone-offset').textContent).toBe('UTC+08:00')
    expect(screen.getByTestId('display-current-time').textContent).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    )
    expect(stored()).toMatchObject({ timeZone: 'Asia/Shanghai', hour12: false })
  })

  it('filters the combobox list as you type and applies a clicked zone', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    const input = screen.getByTestId('display-zone-input')
    fireEvent.focus(input)
    const listbox = screen.getByRole('listbox')
    // 候选列表是固定高度的滚动列表，而不是把 400 多个时区全铺出来。
    expect(listbox.className).toContain('max-h-60')
    expect(screen.getByRole('option', { name: 'Asia/Shanghai' })).toBeTruthy()

    fireEvent.change(input, { target: { value: 'shang' } })
    expect(screen.queryByRole('option', { name: 'UTC' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'Asia/Shanghai' }))

    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('display-zone').textContent).toBe('Asia/Shanghai')
    expect(stored().timeZone).toBe('Asia/Shanghai')
  })

  it('opens the combobox list on the first click of the chevron and toggles it closed', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    const input = screen.getByTestId('display-zone-input')
    const chevron = screen.getByRole('button', { name: 'IANA 时区名称' })
    expect(document.activeElement).not.toBe(input)
    expect(screen.queryByRole('listbox')).toBeNull()

    fireEvent.mouseDown(chevron)
    expect(screen.getByRole('listbox')).toBeTruthy()
    expect(document.activeElement).toBe(input)

    fireEvent.mouseDown(chevron)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('selects the highlighted combobox option with Enter', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    const input = screen.getByTestId('display-zone-input')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'tokyo' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByTestId('display-zone').textContent).toBe('Asia/Tokyo')
    expect(stored().timeZone).toBe('Asia/Tokyo')
  })

  it('says so when the filter matches no zone', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    const input = screen.getByTestId('display-zone-input')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'mars' } })

    expect(screen.getByText('没有匹配的时区')).toBeTruthy()
  })

  it('falls back to the system zone with a message for an unknown zone', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '指定时区' }))
    fireEvent.change(screen.getByTestId('display-zone-input'), {
      target: { value: 'Mars/Olympus' },
    })
    fireEvent.click(screen.getByTestId('display-zone-apply'))

    expect(screen.getByTestId('display-invalid-zone').textContent).toContain('Mars/Olympus')
    expect(screen.getByTestId('display-zone').textContent).toBe(systemTimeZone())
    expect(stored().timeZone).toBeNull()
  })

  it('switches between 24-hour and 12-hour formats and persists the choice', () => {
    render(<TimeDisplaySection />)

    fireEvent.click(screen.getByRole('radio', { name: '12 小时制' }))

    expect(stored().hour12).toBe(true)
    expect(screen.getByTestId('display-current-time').textContent).toMatch(/(上午|下午)/)
  })

  it('returns to the system zone when following system is chosen again', () => {
    setTimeDisplay({ timeZone: 'Asia/Tokyo', hour12: false })
    render(<TimeDisplaySection />)
    expect(screen.getByTestId('display-zone').textContent).toBe('Asia/Tokyo')

    fireEvent.click(screen.getByRole('radio', { name: /跟随系统/ }))

    expect(screen.getByTestId('display-zone').textContent).toBe(systemTimeZone())
    expect(stored().timeZone).toBeNull()
  })

  it('renders the labels in English too', async () => {
    await i18n.changeLanguage('en')
    render(<TimeDisplaySection />)

    expect(screen.getByText('Time display')).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Custom time zone' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '12-hour' })).toBeTruthy()
  })
})
