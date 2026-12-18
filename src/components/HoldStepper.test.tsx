import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HoldStepper } from './HoldStepper'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderStepper(overrides: Partial<Parameters<typeof HoldStepper>[0]> = {}) {
  const onStep = vi.fn((sign: 1 | -1) => {
    void sign
    return true
  })
  const props = {
    value: '50%',
    minusLabel: 'minus',
    plusLabel: 'plus',
    onStep,
    holdDelayMs: 300,
    repeatIntervalMs: 100,
    ...overrides,
  }
  const utils = render(<HoldStepper {...props} />)
  return { ...utils, onStep, props }
}

describe('HoldStepper', () => {
  it('renders the value and steps once on a pointer tap without double-stepping', () => {
    const { onStep } = renderStepper()
    expect(screen.getByText('50%')).toBeDefined()

    const plus = screen.getByRole('button', { name: 'plus' })
    fireEvent.mouseDown(plus, { button: 0 })
    fireEvent.mouseUp(plus)
    fireEvent.click(plus, { detail: 1 })
    expect(onStep).toHaveBeenCalledTimes(1)
    expect(onStep).toHaveBeenCalledWith(1)
  })

  it('steps once on keyboard activation (detail 0)', () => {
    const { onStep } = renderStepper()
    fireEvent.click(screen.getByRole('button', { name: 'minus' }))
    expect(onStep).toHaveBeenCalledTimes(1)
    expect(onStep).toHaveBeenCalledWith(-1)
  })

  it('repeats while held and stops on release', () => {
    vi.useFakeTimers()
    const { onStep } = renderStepper()
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    expect(onStep).toHaveBeenCalledTimes(1)

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onStep).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(onStep).toHaveBeenCalledTimes(3)

    fireEvent.mouseUp(plus)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onStep).toHaveBeenCalledTimes(3)
  })

  it('keeps repeating when a spurious lostpointercapture does not stop the hold; window mouseup does', () => {
    vi.useFakeTimers()
    const { onStep } = renderStepper()
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300 + 200)
    })
    expect(onStep).toHaveBeenCalledTimes(3)

    fireEvent(plus, new Event('lostpointercapture'))
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(onStep).toHaveBeenCalledTimes(5)

    act(() => {
      window.dispatchEvent(new Event('mouseup'))
    })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onStep).toHaveBeenCalledTimes(5)
  })

  it('stops repeating when onStep reports a limit', () => {
    vi.useFakeTimers()
    const onStep = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false)
    renderStepper({ onStep })
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300 + 500)
    })
    expect(onStep).toHaveBeenCalledTimes(3)
    fireEvent.mouseUp(plus)
  })

  it('does not start a hold when the first step hits the limit', () => {
    vi.useFakeTimers()
    const onStep = vi.fn(() => false)
    renderStepper({ onStep })
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(onStep).toHaveBeenCalledTimes(1)
    fireEvent.mouseUp(plus)
  })

  it('calls onHoldStart / onHoldEnd instead of repeating when provided', () => {
    vi.useFakeTimers()
    const onHoldStart = vi.fn()
    const onHoldEnd = vi.fn()
    const { onStep } = renderStepper({
      onHoldStart,
      onHoldEnd,
      repeatOnHold: false,
    })
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    expect(onStep).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onHoldStart).toHaveBeenCalledWith(1)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onStep).toHaveBeenCalledTimes(1)

    fireEvent.mouseUp(plus)
    expect(onHoldEnd).toHaveBeenCalledTimes(1)
  })

  it('stops holding on window blur and unmount', () => {
    vi.useFakeTimers()
    const onHoldStart = vi.fn()
    const onHoldEnd = vi.fn()
    const { onStep, unmount } = renderStepper({ onHoldStart, onHoldEnd, repeatOnHold: false })
    const plus = screen.getByRole('button', { name: 'plus' })

    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onHoldStart).toHaveBeenCalledTimes(1)
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(onHoldEnd).toHaveBeenCalledTimes(1)

    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    unmount()
    expect(onHoldEnd).toHaveBeenCalledTimes(2)
    expect(onStep).toHaveBeenCalledTimes(2)
  })

  it('ignores pointer and click input while disabled', () => {
    vi.useFakeTimers()
    const { onStep } = renderStepper({ disabled: true })
    const plus = screen.getByRole('button', { name: 'plus' }) as HTMLButtonElement
    expect(plus.disabled).toBe(true)

    fireEvent.mouseDown(plus, { button: 0 })
    fireEvent.click(plus)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onStep).not.toHaveBeenCalled()
  })
})
