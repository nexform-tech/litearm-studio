import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { SpeedCard } from './SpeedCard'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，按钮计数会叠加。
afterEach(cleanup)

// Radix 的 Slider（速度行）会量自己的宽度（`use-size`），jsdom 没有 ResizeObserver。
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

beforeEach(async () => {
  await i18n.changeLanguage('zh')
})

function renderCard(overrides: Partial<Parameters<typeof SpeedCard>[0]> = {}) {
  const props: Parameters<typeof SpeedCard>[0] = {
    speed: 50,
    setSpeed: vi.fn(),
    ...overrides,
  }
  return { props, ...render(<SpeedCard {...props} />) }
}

describe('SpeedCard speed units', () => {
  it('shows the concrete joint speed caps for the current percentage', () => {
    renderCard({ speed: 50 })

    const label = screen.getByText(/J1–J4/)
    expect(label.textContent).toContain('90')
    expect(label.textContent).toContain('112.5')
  })

  it('converts a J1–J4 speed in °/s back to a percentage on blur', () => {
    const { props } = renderCard({ speed: 50 })
    const input = screen.getByLabelText(i18n.t('solo:controlBar.speedUnit'))

    fireEvent.change(input, { target: { value: '180' } })
    fireEvent.blur(input)

    expect(props.setSpeed).toHaveBeenCalledWith(100)
  })

  it('clamps a unit input to the safe percentage range', () => {
    const { props } = renderCard({ speed: 50 })
    const input = screen.getByLabelText(i18n.t('solo:controlBar.speedUnit'))

    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.blur(input)

    expect(props.setSpeed).toHaveBeenCalledWith(1)
  })

  it('restores the current speed when the unit input is cleared and blurred', () => {
    const { props } = renderCard({ speed: 50 })
    const input = screen.getByLabelText(i18n.t('solo:controlBar.speedUnit')) as HTMLInputElement

    // 清空后失焦不该被当成输入 0 而把速度钳到 1%（Number('') === 0，PR #279 review）。
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)

    expect(props.setSpeed).not.toHaveBeenCalled()
    expect(input.value).toBe('90')
  })
})
