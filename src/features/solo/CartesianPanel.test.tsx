import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { PadCell } from '@/components/DirectionPad'
import type { SegItem } from '@/components/SegmentedControl'
import { CartesianPanel } from './CartesianPanel'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，queryByText 会命中别人的节点。
afterEach(cleanup)

// 面板本身没有 i18n 之外的依赖；sonner 只是被 transitively 引到，替掉免得真弹窗。
vi.mock('sonner', () => ({
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn() },
}))

const frames: SegItem[] = [
  { key: 'base', label: '基坐标系', active: true, onClick: vi.fn() },
  { key: 'tool', label: '工具坐标系', active: false, onClick: vi.fn() },
]
// 盘面顺序即位置（十字形）：顶部一对 → 上 → 左/标签/右 → 下。
const transCells: PadCell[] = [
  ['Z+', '上'],
  ['Z−', '下'],
  ['X+', '前'],
  ['Y+', '左'],
  ['平移', '(mm)', true],
  ['Y−', '右'],
  ['X−', '后'],
]
const rotCells: PadCell[] = [
  ['RZ+', '绕基Z'],
  ['RZ−', '绕基Z'],
  ['RY−', '绕基Y'],
  ['RX+', '绕基X'],
  ['旋转', '(deg)', true],
  ['RX−', '绕基X'],
  ['RY+', '绕基Y'],
]

function renderPanel(overrides: Partial<Parameters<typeof CartesianPanel>[0]> = {}) {
  return render(
    <CartesianPanel
      frames={frames}
      transCells={transCells}
      rotCells={rotCells}
      onJogPress={vi.fn()}
      transSteps={['10 mm']}
      rotSteps={['5 °']}
      transStep="10 mm"
      rotStep="5 °"
      setTransStep={vi.fn()}
      setRotStep={vi.fn()}
      {...overrides}
    />,
  )
}

describe('CartesianPanel waypoint list', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('records the current pose and runs the collected waypoints', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue({
      pos: [0.3, 0, 0.4],
      rpy: [0, 1.57, 0],
    })
    const onMovePath = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onSyncCurrentPose, onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(screen.getByText('#1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(screen.getByText('#2')).toBeTruthy())

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await waitFor(() => expect(onMovePath).toHaveBeenCalledTimes(1))
    expect(onMovePath.mock.calls[0][0]).toHaveLength(2)
  })

  it('does not record when the current pose cannot be read', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(null)
    renderPanel({ onSyncCurrentPose })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(onSyncCurrentPose).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('#1')).toBeNull()
  })
})

describe('CartesianPanel capability notice', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('explains the missing planner and disables movel when cartUnsupported', () => {
    renderPanel({ cartUnsupported: true })

    expect(screen.getByText(/未编译笛卡尔规划/)).toBeTruthy()

    // 盘面与 movel 表单同屏并存，不需要先切子模式。
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('blames the link, not the firmware, when the probe went unanswered', () => {
    // 同样是"笛卡尔不可用"，但成因是探测那几帧丢了 —— 操作员该去看线缆，而不是刷固件。
    renderPanel({ cartUnsupported: true, cartProbeSilent: true })

    expect(screen.getByText(/没有应答笛卡尔规划探测/)).toBeTruthy()
    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()

    // 处理不变：不可用就是不可用，两个入口一样关掉。
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
  })

  it('leaves the panel fully usable when the firmware supports cartesian planning', () => {
    renderPanel()

    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(false)
    expect(screen.getByRole('button', { name: /同步当前位姿/ })).toBeTruthy()
  })

  it('keeps showing the simulation hint in sim mode', () => {
    renderPanel({ simMode: true })

    expect(screen.getByText('仿真模式仅支持关节空间操作')).toBeTruthy()
    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()
  })

  it('disables the cartesian controls while the arm is disconnected', () => {
    renderPanel({ connected: false })

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls while the arm is not enabled', () => {
    // 未使能时固件会以 ERR [3A,3] 拒绝每一条 movel；点动盘与 movel 都必须先置灰，
    // 不能等操作员点下去再弹一串固件报错。
    renderPanel({ connected: true, enabled: false })

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls in zero gravity mode with an explanation', () => {
    // 零重力下固件拒绝 movel，臂还会继续在重力下下垂（issue #299）。
    renderPanel({ zeroGravity: true })

    expect(screen.getByTestId('cartesian-zero-gravity-notice').textContent)
      .toBe(i18n.t('solo:cartesian.zeroGravityHint'))

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls while faulted with an explanation', () => {
    renderPanel({ fault: true })

    expect(screen.getByTestId('cartesian-fault-notice').textContent)
      .toBe(i18n.t('solo:cartesian.faultHint'))

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })
})

describe('CartesianPanel target pose fields', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement

  it('accepts negative values and intermediate drafts in every pose field', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    for (const label of ['X (m)', 'Y (m)', 'Z (m)', 'Roll (rad)', 'Pitch (rad)', 'Yaw (rad)']) {
      const input = field(label)
      // 不用 type="number"：原生 spinner 又小又不受控，而且 WebKit/Chromium 会把
      // 单独的 "-" 报成空串。
      expect(input.type).toBe('text')
      expect(input.inputMode).toBe('decimal')

      for (const draft of ['-', '-0', '-0.', '-0.3']) {
        fireEvent.change(input, { target: { value: draft } })
        expect(input.value).toBe(draft)
      }
    }

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([-0.3, -0.3, -0.3], [-0.3, -0.3, -0.3])
  })

  it('keeps the last valid value when the draft is empty or only a sign', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const roll = field('Roll (rad)')
    fireEvent.change(roll, { target: { value: '-0.3' } })
    fireEvent.change(roll, { target: { value: '-' } })
    expect(roll.value).toBe('-')

    // 中间态不覆盖已提交的值：失焦后回到上一个合法值，movel 也用它。
    fireEvent.blur(roll)
    expect(roll.value).toBe('-0.3')

    fireEvent.change(roll, { target: { value: '' } })
    fireEvent.blur(roll)
    expect(roll.value).toBe('-0.3')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.32, 0, 0.45], [-0.3, 1.57, 0])
  })

  it('steps with the in-panel buttons, including below zero', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const yaw = field('Yaw (rad)')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) −' }))
    expect(yaw.value).toBe('-0.05')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) −' }))
    expect(yaw.value).toBe('-0.1')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) +' }))
    expect(yaw.value).toBe('-0.05')

    // 0.32 - 0.005 不应带出浮点尾数。
    fireEvent.click(screen.getByRole('button', { name: 'X (m) −' }))
    expect(field('X (m)').value).toBe('0.315')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.315, 0, 0.45], [0, 1.57, -0.05])
  })

  it('commits on Enter and discards an invalid draft on Escape', () => {
    renderPanel()

    const x = field('X (m)')
    x.focus()
    fireEvent.change(x, { target: { value: '-1.5' } })
    fireEvent.keyDown(x, { key: 'Enter' })
    expect(x.value).toBe('-1.5')

    fireEvent.change(x, { target: { value: '-' } })
    fireEvent.keyDown(x, { key: 'Escape' })
    expect(x.value).toBe('-1.5')
  })

  it('replaces fields and drops an in-progress draft when syncing the current pose', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue({
      pos: [0.1, -0.2, 0.3],
      rpy: [-0.4, 0.5, -0.6],
    })
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onSyncCurrentPose, onMovelTarget })

    fireEvent.change(field('X (m)'), { target: { value: '-' } })
    fireEvent.click(screen.getByRole('button', { name: /同步当前位姿/ }))

    await waitFor(() => expect(field('X (m)').value).toBe('0.1'))
    expect(field('Y (m)').value).toBe('-0.2')
    expect(field('Roll (rad)').value).toBe('-0.4')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.1, -0.2, 0.3], [-0.4, 0.5, -0.6])
  })
})
