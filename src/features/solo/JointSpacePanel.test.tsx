import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { JointSpacePanel } from './JointSpacePanel'
// 取 i18n 实例而不是写死标题：jsdom 的 navigator 语言决定了这里的默认语言，
// 写死中文会在英文环境下翻车。这个 import 同时把实例注册给 react-i18next。
import i18n from '@/i18n'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，slider 数量会叠加。
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// Radix 的 Slider 会量自己的宽度（`use-size`），jsdom 没有 ResizeObserver。
// 这里只补这一个测试需要的接口，不去改全局的 vitest setup。
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

// 副标题以前是词条里写死的 "J1–J7"，`{1J}` 台架上仍然这么写（issue #37）。
function joints(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    key: i,
    name: `关节 ${i + 1}`,
    val: '0.000',
    pct: 50,
    dot: 'var(--ok)',
    dotTitle: `关节 ${i + 1} · 正常`,
  }))
}

function renderPanel(count: number, releaseOnly = true) {
  return render(
    <JointSpacePanel
      joints={joints(count)}
      releaseOnly={releaseOnly}
      toggleReleaseOnly={vi.fn()}
      disabled={false}
      onDispatch={vi.fn()}
      onDispatchAll={vi.fn()}
      radOfPct={() => '0.000'}
    />,
  )
}

describe('JointSpacePanel axis range', () => {
  it('shows one slider on a one-axis arm', () => {
    renderPanel(1)

    expect(screen.getAllByRole('slider')).toHaveLength(1)
    expect(screen.queryByText('J1–J1')).toBeNull()
  })

  it('shows the title and every slider on a seven-axis arm without the range subtitle', () => {
    renderPanel(7)

    expect(screen.getByText(i18n.t('solo:jointSpace.title'))).toBeDefined()
    expect(screen.getAllByRole('slider')).toHaveLength(7)
    expect(screen.queryByText('J1–J7')).toBeNull()
  })
})

describe('JointSpacePanel inline direction buttons', () => {
  function renderJogPanel({ releaseOnly = true, disabled = false, count = 1 } = {}) {
    const onDispatch = vi.fn()
    const onJogStart = vi.fn()
    const onJogEnd = vi.fn()
    render(
      <JointSpacePanel
        joints={joints(count)}
        releaseOnly={releaseOnly}
        toggleReleaseOnly={vi.fn()}
        disabled={disabled}
        onDispatch={onDispatch}
        onDispatchAll={vi.fn()}
        radOfPct={() => '0.000'}
        onJogStart={onJogStart}
        onJogEnd={onJogEnd}
      />,
    )
    return { onDispatch, onJogStart, onJogEnd }
  }

  const direction = (joint: string, sign: 'plus' | 'minus') =>
    screen.getByRole('button', {
      name: i18n.t(`solo:jointSpace.jog${sign === 'plus' ? 'Plus' : 'Minus'}`, { joint }),
    })

  it('renders one direction pair per joint, inline with each row', () => {
    renderJogPanel({ count: 7 })

    for (let i = 1; i <= 7; i++) {
      expect(direction(`J${i}`, 'plus')).toBeDefined()
      expect(direction(`J${i}`, 'minus')).toBeDefined()
    }
    expect(screen.queryByTestId('joint-jog-pad')).toBeNull()
  })

  it('steps 1% on a tap and does not start a jog', () => {
    vi.useFakeTimers()
    const { onDispatch, onJogStart } = renderJogPanel()

    const plus = direction('J1', 'plus')
    fireEvent.mouseDown(plus, { button: 0 })
    expect(onDispatch).toHaveBeenCalledWith(0, 51)

    fireEvent.mouseUp(plus)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onJogStart).not.toHaveBeenCalled()
  })

  it('starts continuous jog after the hold delay and stops on release', () => {
    vi.useFakeTimers()
    const { onDispatch, onJogStart, onJogEnd } = renderJogPanel()

    const plus = direction('J1', 'plus')
    fireEvent.mouseDown(plus, { button: 0 })
    expect(onDispatch).toHaveBeenCalledWith(0, 51)
    expect(onJogStart).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onJogStart).toHaveBeenCalledWith(0, 1)

    fireEvent.mouseUp(plus)
    expect(onJogEnd).toHaveBeenCalledTimes(1)
  })

  it('repeats the staged step while held in staging mode, without any motion', () => {
    vi.useFakeTimers()
    const { onDispatch, onJogStart } = renderJogPanel({ releaseOnly: false })

    const plus = direction('J1', 'plus')
    fireEvent.mouseDown(plus, { button: 0 })
    expect(screen.getByText('51%')).toBeDefined()

    act(() => {
      vi.advanceTimersByTime(300 + 120 * 2)
    })
    expect(screen.getByText('53%')).toBeDefined()
    expect(onJogStart).not.toHaveBeenCalled()
    expect(onDispatch).not.toHaveBeenCalled()

    fireEvent.mouseUp(plus)
  })

  it('stops a held jog when released outside the button', () => {
    vi.useFakeTimers()
    const { onJogStart, onJogEnd } = renderJogPanel()

    const plus = direction('J1', 'plus')
    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onJogStart).toHaveBeenCalledTimes(1)

    fireEvent.mouseUp(window)
    expect(onJogEnd).toHaveBeenCalledTimes(1)
  })

  it('stops a held jog when the window loses focus', () => {
    vi.useFakeTimers()
    const { onJogStart, onJogEnd } = renderJogPanel()

    const plus = direction('J1', 'plus')
    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(onJogStart).toHaveBeenCalledTimes(1)

    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(onJogEnd).toHaveBeenCalledTimes(1)
  })

  it('does nothing while the arm is disabled', () => {
    vi.useFakeTimers()
    const { onDispatch, onJogStart } = renderJogPanel({ disabled: true })

    const plus = direction('J1', 'plus') as HTMLButtonElement
    expect(plus.disabled).toBe(true)
    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onDispatch).not.toHaveBeenCalled()
    expect(onJogStart).not.toHaveBeenCalled()
  })

  it('steps from the keyboard without starting a jog', () => {
    const { onDispatch, onJogStart } = renderJogPanel()

    fireEvent.click(direction('J1', 'plus'))
    expect(onDispatch).toHaveBeenCalledWith(0, 51)
    expect(onJogStart).not.toHaveBeenCalled()
  })
})

describe('JointSpacePanel send button', () => {
  // 勾选“松手即下发”时按钮只是置灰，不能消失：隐藏会让标题行抖动，
  // 操作员也会以为功能被移走了。
  it('keeps the send button in the DOM but disabled while send-on-release is on', () => {
    renderPanel(7, true)

    const send = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('solo:jointSpace.send') })
    expect(send.disabled).toBe(true)
  })

  it('enables the send button once send-on-release is off', () => {
    renderPanel(7, false)

    const send = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('solo:jointSpace.send') })
    expect(send.disabled).toBe(false)
  })
})

describe('JointSpacePanel motion lock during trajectory replay', () => {
  const direction = (joint: string, sign: 'plus' | 'minus') =>
    screen.getByRole('button', {
      name: i18n.t(`solo:jointSpace.jog${sign === 'plus' ? 'Plus' : 'Minus'}`, { joint }),
    })

  it('disables sliders, jog buttons and send while motion is locked', () => {
    vi.useFakeTimers()
    const onDispatch = vi.fn()
    const onJogStart = vi.fn()
    const onDispatchAll = vi.fn()
    render(
      <JointSpacePanel
        joints={joints(2)}
        releaseOnly={false}
        toggleReleaseOnly={vi.fn()}
        disabled={false}
        onDispatch={onDispatch}
        onDispatchAll={onDispatchAll}
        radOfPct={() => '0.000'}
        onJogStart={onJogStart}
        motionLocked
      />,
    )

    expect(screen.getByTestId('joint-motion-locked').textContent).toContain(
      i18n.t('solo:trajectory.motionLocked'),
    )
    const sliders = screen.getAllByRole('slider')
    expect(sliders).toHaveLength(2)
    for (const slider of sliders) {
      expect(
        slider.getAttribute('aria-disabled') === 'true' ||
          slider.closest('[data-disabled]') !== null ||
          slider.hasAttribute('data-disabled'),
      ).toBe(true)
    }

    const plus = direction('J1', 'plus') as HTMLButtonElement
    expect(plus.disabled).toBe(true)
    fireEvent.mouseDown(plus, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(onDispatch).not.toHaveBeenCalled()
    expect(onJogStart).not.toHaveBeenCalled()

    const send = screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('solo:jointSpace.send') })
    expect(send.disabled).toBe(true)
    expect(send.title).toBe(i18n.t('solo:trajectory.motionLocked'))
    fireEvent.click(send)
    expect(onDispatchAll).not.toHaveBeenCalled()
  })

  it('shows the recording lock label while recording', () => {
    render(
      <JointSpacePanel
        joints={joints(2)}
        releaseOnly={false}
        toggleReleaseOnly={vi.fn()}
        disabled={false}
        onDispatch={vi.fn()}
        onDispatchAll={vi.fn()}
        radOfPct={() => '0.000'}
        motionLocked
        motionLockKind="recording"
      />,
    )

    const locked = i18n.t('solo:trajectory.motionLockedRecording')
    expect(screen.getByTestId('joint-motion-locked').textContent).toContain(locked)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: i18n.t('solo:jointSpace.send') }).title,
    ).toBe(locked)
  })
})
