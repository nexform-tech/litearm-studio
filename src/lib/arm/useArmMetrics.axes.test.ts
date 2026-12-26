import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

// 指标面板以前按写死的 7 色建芯片与曲线，`{1J}` 台架上 6 个芯片恒为 `—`（issue #37）。
// 这里从 `conn` 帧的 `n` 出发，钉住"画几个轴"这件事。
const mocks = vi.hoisted(() => ({
  status: 'connected' as string,
  conn: null as unknown,
  armState: null as unknown,
}))

vi.mock('./useArmConnection', () => ({
  useArmConnection: () => ({ status: mocks.status, conn: mocks.conn }),
}))
vi.mock('./useArmState', () => ({ useArmState: () => mocks.armState }))

const { useArmMetrics } = await import('./useArmMetrics')

const conn = (n: number) => ({ status: 'connected', port: null, firmware: '', n, cart: true, error: null }) as never

/** 带 `count` 路温度/速度/力矩的广播帧，每路的读数即它的序号，便于断言一一对应。
 *  温度指标取线圈温度（`coilTemp`）；`mosTemp` 给明显不同的值，误读 MOS 温度会立刻失败。 */
const armWith = (count: number) => ({
  q: Array.from({ length: count }, () => 0),
  dq: Array.from({ length: count }, (_, i) => i + 1),
  tau: Array.from({ length: count }, (_, i) => i + 1),
  temps: Array.from({ length: count }, (_, i) => ({ mosTemp: i + 101, coilTemp: i + 1 })),
  errs: Array.from({ length: count }, () => 0),
}) as never

describe('useArmMetrics axis count', () => {
  beforeEach(() => {
    window.localStorage.clear()
    mocks.status = 'connected'
    mocks.conn = conn(7)
    mocks.armState = armWith(7)
  })

  it('renders one chip per reported axis', () => {
    mocks.conn = conn(1)
    mocks.armState = armWith(1)

    const { result } = renderHook(() => useArmMetrics({ real: true }))

    expect(result.current.chips.map((c) => c.k)).toEqual(['J1'])
    // 读数不再挂在芯片上，而是按指标分开：温度那一路的 J1 读数就是它的序号。
    expect(result.current.metricSeries.find((m) => m.id === 'temp')?.live).toEqual(['1'])
    // 「全选」只能选出存在的轴。
    act(() => result.current.selectAll())
    expect(result.current.shown).toEqual([0])
  })

  it('renders the full arm when the daemon reports seven', () => {
    const { result } = renderHook(() => useArmMetrics({ real: true }))

    expect(result.current.chips.map((c) => c.k)).toEqual(['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7'])
    expect(result.current.metricSeries.find((m) => m.id === 'temp')?.live?.[6]).toBe('7')
    act(() => result.current.selectAll())
    expect(result.current.shown).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('reads coil temperature (T_coil), not MOSFET temperature (#350)', () => {
    vi.useFakeTimers()
    mocks.conn = conn(2)
    mocks.armState = {
      q: [0, 0],
      dq: [1, 2],
      tau: [1, 2],
      temps: [
        { mosTemp: 40, coilTemp: 55 },
        { mosTemp: 70, coilTemp: 61 },
      ],
      errs: [0, 0],
    }
    try {
      const { result, unmount } = renderHook(() => useArmMetrics({ real: true }))
      const temp = result.current.metricSeries.find((m) => m.id === 'temp')
      expect(temp?.name).toBe(i18n.t('common:metrics.temp'))
      expect(temp?.axis).toBe('T_coil (°C)')
      expect(temp?.live).toEqual(['55', '61'])

      act(() => {
        vi.advanceTimersByTime(60)
      })
      expect(result.current.series.at(-1)?.temp).toEqual([55, 61])
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('exposes the three metrics in panel order', () => {
    const { result } = renderHook(() => useArmMetrics({ real: true }))

    // 顺序即面板里的标签顺序，第一项是默认指标；满不满由用户切换决定，不再按高度丢弃。
    // 跟踪误差已从面板删除：实机广播里没有这个字段，仿真里画一条真机上永远不存在的曲线
    // 只会让人以为它在测。
    expect(result.current.metricSeries.map((m) => m.id)).toEqual(['temp', 'dq', 'tau'])
    expect(result.current.metricSeries.map((m) => m.unit)).toEqual(['°C', 'rad/s', 'Nm'])
  })

  it('gives every axis its own colour and cycles the palette past seven', () => {
    mocks.conn = conn(9)
    mocks.armState = armWith(9)

    const { result } = renderHook(() => useArmMetrics({ real: true }))

    expect(result.current.chips).toHaveLength(9)
    const colors = result.current.chips.map((c) => c.color)
    expect(new Set(colors.slice(0, 7)).size).toBe(7)
    // 调色板是配色而不是轴数上限：第 8、9 个关节循环复用，不必新增颜色。
    expect(colors[7]).toBe(colors[0])
    expect(colors[8]).toBe(colors[1])
  })

  it('keeps the built-in arm in simulation mode', () => {
    mocks.conn = conn(1)

    const { result } = renderHook(() => useArmMetrics({ real: false }))

    expect(result.current.chips).toHaveLength(7)
    expect(result.current.simMode).toBe(true)
  })

  it('stops sampling while the live-curve panel is collapsed and resumes on expand', () => {
    vi.useFakeTimers()
    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useArmMetrics({ real: false, enabled }),
      { initialProps: { enabled: false } },
    )
    try {
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(result.current.series).toEqual([])
      expect(result.current.metricSeries.every((m) => m.live === null)).toBe(true)

      rerender({ enabled: true })
      act(() => {
        vi.advanceTimersByTime(120)
      })
      expect(result.current.series.length).toBeGreaterThan(0)

      const count = result.current.series.length
      rerender({ enabled: false })
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(result.current.series.length).toBe(count)
    } finally {
      unmount()
      vi.useRealTimers()
    }
  })

  it('starts on temperature and remembers the metric the operator switched to', () => {
    // 右列只画得下选中的那一张图，所以“选中哪个指标”是必须跨刷新保留的用户选择。
    const first = renderHook(() => useArmMetrics({ real: true }))
    expect(first.result.current.activeMetric).toBe('temp')

    act(() => first.result.current.selectMetric('tau'))
    expect(first.result.current.activeMetric).toBe('tau')

    const reopened = renderHook(() => useArmMetrics({ real: true }))
    expect(reopened.result.current.activeMetric).toBe('tau')
  })
})
