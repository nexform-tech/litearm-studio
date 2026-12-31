import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { METRICS_VISIBLE_STORAGE_KEY } from '@/lib/arm/metricsVisibility'
import { resetConsoleStatus } from '@/lib/arm/consoleStatus'
import { SimModeBanner, SoloConsole } from './SoloConsole'

const trajectoryMounts = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))
const cartesianProps = vi.hoisted(() => ({
  latest: null as Record<string, unknown> | null,
}))
const soloState = vi.hoisted(() => ({
  speed: 50,
  setSpeed: vi.fn(),
  enterZeroGravity: vi.fn().mockResolvedValue(true),
  exitZeroGravity: vi.fn().mockResolvedValue(true),
  saveReadyPose: vi.fn(() => null),
  restoreDefaultReadyPose: vi.fn(),
  jointLimits: null as Array<{ min: number; max: number }> | null,
  useSoloStateOptions: null as Record<string, unknown> | null,
}))
const motionProps = vi.hoisted(() => ({
  controlBar: null as Record<string, unknown> | null,
  jointSpace: null as Record<string, unknown> | null,
}))
const trajectoryProps = vi.hoisted(() => ({
  onReplayActiveChange: null as ((active: boolean) => void) | null,
  onRecordingActiveChange: null as ((active: boolean) => void) | null,
  onEnterZeroGravity: null as (() => Promise<boolean>) | null,
  onExitZeroGravity: null as (() => Promise<boolean>) | null,
  jointLimits: null as Array<{ min: number; max: number }> | null,
}))
const metricsProps = vi.hoisted(() => ({
  latest: null as Record<string, unknown> | null,
}))

vi.mock('./useSoloState', () => ({
  useSoloState: (options?: Record<string, unknown>) => {
    soloState.useSoloStateOptions = options ?? null
    const [speed, setSpeedState] = useState(soloState.speed)
    const setSpeed = (v: number) => {
      soloState.speed = v
      soloState.setSpeed(v)
      setSpeedState(v)
    }
    return {
      simMode: true,
      speed,
      setSpeed,
      // 故障但驱动仍带电的场景：运动门禁为假，使能开关仍应拿到 driveEnergized（issue #231）。
      enabled: false,
      driveEnergized: true,
      zeroGravity: true,
      cartesianZeroGravityBlocked: true,
      fault: false,
      realConnected: true,
      jointLimits: soloState.jointLimits,
      enterZeroGravity: soloState.enterZeroGravity,
      exitZeroGravity: soloState.exitZeroGravity,
      readyPoseCustom: true,
      readyPoseStoredCustom: true,
      readyPoseSaveBlockedReason: null,
      saveReadyPose: soloState.saveReadyPose,
      restoreDefaultReadyPose: soloState.restoreDefaultReadyPose,
    }
  },
}))

vi.mock('./PreviewPanel', () => ({ PreviewPanel: () => null }))
vi.mock('./PosePanel', () => ({ PosePanel: () => null }))
vi.mock('./MetricsPanel', () => ({
  MetricsPanel: (props: Record<string, unknown>) => {
    metricsProps.latest = props
    return (
      <button
        type="button"
        data-testid="metrics-toggle"
        onClick={props.onToggleCollapsed as () => void}
      >
        {props.collapsed ? 'collapsed' : 'expanded'}
      </button>
    )
  },
}))
vi.mock('./ControlBar', () => ({
  ControlBar: (props: Record<string, unknown>) => {
    motionProps.controlBar = props
    return null
  },
}))
vi.mock('./JointSpacePanel', () => ({
  JointSpacePanel: (props: Record<string, unknown>) => {
    motionProps.jointSpace = props
    return null
  },
}))
vi.mock('./CartesianPanel', () => ({
  CartesianPanel: (props: Record<string, unknown>) => {
    cartesianProps.latest = props
    return null
  },
}))
vi.mock('./GripperPanel', () => ({ GripperPanel: () => null }))
vi.mock('../../components/StopButton', () => ({ StopButton: () => null }))
vi.mock('@/components/ui/slider', () => ({ Slider: () => null }))
vi.mock('./TrajectoryPanel', () => ({
  TrajectoryPanel: (props: {
    onReplayActiveChange?: (active: boolean) => void
    onRecordingActiveChange?: (active: boolean) => void
    onEnterZeroGravity?: () => Promise<boolean>
    onExitZeroGravity?: () => Promise<boolean>
    jointLimits?: Array<{ min: number; max: number }> | null
  }) => {
    trajectoryProps.onReplayActiveChange = props.onReplayActiveChange ?? null
    trajectoryProps.onRecordingActiveChange = props.onRecordingActiveChange ?? null
    trajectoryProps.onEnterZeroGravity = props.onEnterZeroGravity ?? null
    trajectoryProps.onExitZeroGravity = props.onExitZeroGravity ?? null
    trajectoryProps.jointLimits = props.jointLimits ?? null
    useEffect(() => {
      trajectoryMounts.mounts += 1
      return () => {
        trajectoryMounts.unmounts += 1
      }
    }, [])
    return <div data-testid="trajectory-panel" />
  },
}))
vi.mock('../../components/SegmentedControl', () => ({
  SegmentedControl: ({
    items,
  }: {
    items: { key: string; label: string; onClick: () => void }[]
  }) => (
    <div>
      {items.map((it) => (
        <button key={it.key} type="button" onClick={it.onClick}>
          {it.label}
        </button>
      ))}
    </div>
  ),
}))

beforeEach(() => {
  resetConsoleStatus()
  soloState.speed = 50
  soloState.setSpeed.mockClear()
  soloState.enterZeroGravity.mockClear()
  soloState.exitZeroGravity.mockClear()
  soloState.saveReadyPose.mockClear()
  soloState.restoreDefaultReadyPose.mockClear()
  soloState.jointLimits = null
  soloState.useSoloStateOptions = null
  trajectoryProps.jointLimits = null
  metricsProps.latest = null
  window.localStorage.clear()
})

afterEach(cleanup)

// 横幅从前手写了一段中英二选一的三元，英文那句还漏了"切回实机后仿真状态全部丢弃"。
describe('SimModeBanner', () => {
  afterEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('renders the banner in the interface language', async () => {
    await i18n.changeLanguage('en')

    render(<SimModeBanner />)

    expect(screen.getByText(i18n.t('solo:simBanner'))).toBeTruthy()
    // 英文界面下不该再有一句写死的中文
    expect(screen.queryByText(/仿真模式/)).toBeNull()
  })

  it('keeps the Chinese copy for the Chinese interface', async () => {
    await i18n.changeLanguage('zh')

    render(<SimModeBanner />)

    expect(screen.getByText(i18n.t('solo:simBanner'))).toBeTruthy()
  })
})

// 笛卡尔面板需要全局零重力/故障/速度来门禁路点操作并在确认框里展示速度。
describe('SoloConsole cartesian props', () => {
  it('passes zeroGravity, fault and speed to the Cartesian panel', async () => {
    await i18n.changeLanguage('zh')
    cartesianProps.latest = null
    render(<SoloConsole />)

    const latest = cartesianProps.latest as Record<string, unknown> | null
    expect(latest?.zeroGravity).toBe(true)
    expect(latest?.fault).toBe(false)
    expect(latest?.speed).toBe(50)
    expect(latest?.motionLocked).toBe(false)
  })
})

describe('SoloConsole ready pose customization props', () => {
  it('wires the custom ready pose state and handlers to the control bar', async () => {
    await i18n.changeLanguage('zh')
    motionProps.controlBar = null
    render(<SoloConsole />)

    const controlBar = motionProps.controlBar as Record<string, unknown> | null
    expect(controlBar?.enabled).toBe(true)
    expect(controlBar?.readyPoseCustom).toBe(true)
    expect(controlBar?.readyPoseStoredCustom).toBe(true)
    expect(controlBar?.readyPoseSaveBlockedReason).toBeNull()
    expect(controlBar?.onSaveReadyPose).toBe(soloState.saveReadyPose)
    expect(controlBar?.onRestoreDefaultReadyPose).toBe(soloState.restoreDefaultReadyPose)
  })
})

// 指标面板的折叠选择要跨刷新记住（issue #267 R-U-14）。
describe('SoloConsole metrics visibility persistence', () => {
  it('restores the stored collapsed choice and persists expanding it', async () => {
    await i18n.changeLanguage('zh')
    window.localStorage.setItem(METRICS_VISIBLE_STORAGE_KEY, '0')
    render(<SoloConsole />)
    expect(metricsProps.latest?.collapsed).toBe(true)
    expect(soloState.useSoloStateOptions?.metricsVisible).toBe(false)

    fireEvent.click(screen.getByTestId('metrics-toggle'))
    expect(metricsProps.latest?.collapsed).toBe(false)
    expect(soloState.useSoloStateOptions?.metricsVisible).toBe(true)
    expect(window.localStorage.getItem(METRICS_VISIBLE_STORAGE_KEY)).toBe('1')

    cleanup()
    render(<SoloConsole />)
    expect(metricsProps.latest?.collapsed).toBe(false)
  })

  it('persists collapsing the panel and tells the state hook to stop sampling', async () => {
    await i18n.changeLanguage('zh')
    render(<SoloConsole />)
    expect(metricsProps.latest?.collapsed).toBe(false)
    expect(soloState.useSoloStateOptions?.metricsVisible).toBe(true)

    fireEvent.click(screen.getByTestId('metrics-toggle'))
    expect(metricsProps.latest?.collapsed).toBe(true)
    expect(soloState.useSoloStateOptions?.metricsVisible).toBe(false)
    expect(window.localStorage.getItem(METRICS_VISIBLE_STORAGE_KEY)).toBe('0')
  })
})

// 示教轨迹录制前需要自动进入零重力，回放前需要退出零重力，SoloConsole 把 hook 的两个回调透传给面板。
describe('SoloConsole trajectory zero-gravity transitions', () => {
  it('passes the enterZeroGravity and exitZeroGravity callbacks to the trajectory panel', async () => {
    await i18n.changeLanguage('zh')
    trajectoryProps.onEnterZeroGravity = null
    trajectoryProps.onExitZeroGravity = null
    render(<SoloConsole />)
    expect(trajectoryProps.onEnterZeroGravity).toBe(soloState.enterZeroGravity)
    expect(trajectoryProps.onExitZeroGravity).toBe(soloState.exitZeroGravity)
  })

  it('passes daemon-reported joint limits to the trajectory panel', async () => {
    await i18n.changeLanguage('zh')
    const limits = [{ min: -0.5, max: 0.5 }]
    soloState.jointLimits = limits
    render(<SoloConsole />)
    expect(trajectoryProps.jointLimits).toEqual(limits)
  })
})

// 示教轨迹回放期间，其它运动入口要一起锁定：由 SoloConsole 把回放状态提升后传给三个面板。
describe('SoloConsole replay motion lock', () => {
  it('propagates replay active state to control bar, joint and cartesian panels', async () => {
    await i18n.changeLanguage('zh')
    motionProps.controlBar = null
    motionProps.jointSpace = null
    cartesianProps.latest = null
    render(<SoloConsole />)

    const controlBar = motionProps.controlBar as Record<string, unknown> | null
    const jointSpace = motionProps.jointSpace as Record<string, unknown> | null
    const cartesian = cartesianProps.latest as Record<string, unknown> | null
    expect(controlBar?.motionLocked).toBe(false)
    expect(jointSpace?.motionLocked).toBe(false)
    expect(cartesian?.motionLocked).toBe(false)

    act(() => {
      trajectoryProps.onReplayActiveChange?.(true)
    })
    const lockedControlBar = motionProps.controlBar as Record<string, unknown> | null
    const lockedJointSpace = motionProps.jointSpace as Record<string, unknown> | null
    const lockedCartesian = cartesianProps.latest as Record<string, unknown> | null
    expect(lockedControlBar?.motionLocked).toBe(true)
    expect(lockedJointSpace?.motionLocked).toBe(true)
    expect(lockedCartesian?.motionLocked).toBe(true)

    act(() => {
      trajectoryProps.onReplayActiveChange?.(false)
    })
    const unlockedControlBar = motionProps.controlBar as Record<string, unknown> | null
    const unlockedJointSpace = motionProps.jointSpace as Record<string, unknown> | null
    const unlockedCartesian = cartesianProps.latest as Record<string, unknown> | null
    expect(unlockedControlBar?.motionLocked).toBe(false)
    expect(unlockedJointSpace?.motionLocked).toBe(false)
    expect(unlockedCartesian?.motionLocked).toBe(false)
  })

  it('locks motion controls with the recording label while recording', async () => {
    await i18n.changeLanguage('zh')
    motionProps.controlBar = null
    motionProps.jointSpace = null
    cartesianProps.latest = null
    render(<SoloConsole />)

    act(() => {
      trajectoryProps.onRecordingActiveChange?.(true)
    })
    const controlBar = motionProps.controlBar as Record<string, unknown> | null
    const jointSpace = motionProps.jointSpace as Record<string, unknown> | null
    const cartesian = cartesianProps.latest as Record<string, unknown> | null
    expect(controlBar?.motionLocked).toBe(true)
    expect(controlBar?.motionLockKind).toBe('recording')
    expect(jointSpace?.motionLocked).toBe(true)
    expect(jointSpace?.motionLockKind).toBe('recording')
    expect(cartesian?.motionLocked).toBe(true)
    expect(cartesian?.motionLockKind).toBe('recording')

    act(() => {
      trajectoryProps.onRecordingActiveChange?.(false)
    })
    expect((motionProps.controlBar as Record<string, unknown> | null)?.motionLocked).toBe(false)
    expect((motionProps.jointSpace as Record<string, unknown> | null)?.motionLocked).toBe(false)
    expect((cartesianProps.latest as Record<string, unknown> | null)?.motionLocked).toBe(false)
  })

  it('keeps the replay label when replay is active', async () => {
    await i18n.changeLanguage('zh')
    render(<SoloConsole />)

    act(() => {
      trajectoryProps.onReplayActiveChange?.(true)
    })
    expect((motionProps.controlBar as Record<string, unknown> | null)?.motionLockKind).toBe('replay')
    expect((motionProps.jointSpace as Record<string, unknown> | null)?.motionLockKind).toBe('replay')
    expect((cartesianProps.latest as Record<string, unknown> | null)?.motionLockKind).toBe('replay')
  })

  it('releases motion locks when an exit-before-replay transition aborts', async () => {
    await i18n.changeLanguage('zh')
    render(<SoloConsole />)

    act(() => {
      trajectoryProps.onReplayActiveChange?.(true)
    })
    expect((motionProps.controlBar as Record<string, unknown> | null)?.motionLocked).toBe(true)
    expect((motionProps.jointSpace as Record<string, unknown> | null)?.motionLocked).toBe(true)
    expect((cartesianProps.latest as Record<string, unknown> | null)?.motionLocked).toBe(true)

    act(() => {
      trajectoryProps.onReplayActiveChange?.(false)
    })
    expect((motionProps.controlBar as Record<string, unknown> | null)?.motionLocked).toBe(false)
    expect((motionProps.jointSpace as Record<string, unknown> | null)?.motionLocked).toBe(false)
    expect((cartesianProps.latest as Record<string, unknown> | null)?.motionLocked).toBe(false)
  })
})

// 切换关节/笛卡尔模式时示教轨迹面板不能卸载，否则录制/回放中的轨迹会丢失。
describe('SoloConsole jog mode switching', () => {
  it('keeps the trajectory panel mounted when switching to cartesian mode', async () => {
    await i18n.changeLanguage('zh')
    trajectoryMounts.mounts = 0
    trajectoryMounts.unmounts = 0

    render(<SoloConsole />)

    const panel = screen.getByTestId('trajectory-panel')
    expect(panel.parentElement?.className).toBe('contents')
    expect(trajectoryMounts.mounts).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:submodes.cartesian') }))

    expect(screen.getByTestId('trajectory-panel')).toBe(panel)
    expect(panel.parentElement?.className).toBe('hidden')
    expect(trajectoryMounts.mounts).toBe(1)
    expect(trajectoryMounts.unmounts).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:submodes.joint') }))

    expect(screen.getByTestId('trajectory-panel')).toBe(panel)
    expect(panel.parentElement?.className).toBe('contents')
    expect(trajectoryMounts.mounts).toBe(1)
    expect(trajectoryMounts.unmounts).toBe(0)
  })
})

describe('SoloConsole speed stepper', () => {
  const speedUp = () => screen.getByRole('button', { name: i18n.t('solo:controlBar.speedUp') })
  const speedDown = () => screen.getByRole('button', { name: i18n.t('solo:controlBar.speedDown') })

  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('single click adjusts speed by 1', () => {
    render(<SoloConsole />)

    fireEvent.click(speedUp())
    expect(screen.getByText('51%')).toBeTruthy()
    fireEvent.click(speedDown())
    expect(screen.getByText('50%')).toBeTruthy()
  })

  it('keyboard activation (click with detail 0) steps once', () => {
    render(<SoloConsole />)

    fireEvent.click(speedUp(), { detail: 0 })
    expect(screen.getByText('51%')).toBeTruthy()
    fireEvent.click(speedUp(), { detail: 0 })
    expect(screen.getByText('52%')).toBeTruthy()
    expect(soloState.setSpeed).toHaveBeenCalledTimes(2)
  })

  it('does not double-step when a native click follows a mousedown', () => {
    render(<SoloConsole />)

    fireEvent.mouseDown(speedUp(), { button: 0 })
    fireEvent.mouseUp(speedUp())
    fireEvent.click(speedUp(), { detail: 1 })

    expect(screen.getByText('51%')).toBeTruthy()
    expect(soloState.setSpeed).toHaveBeenCalledTimes(1)
  })

  it('holding + steps immediately, repeats after the delay, and stops on mouseup', () => {
    vi.useFakeTimers()
    render(<SoloConsole />)
    const up = speedUp()

    fireEvent.mouseDown(up, { button: 0 })
    expect(screen.getByText('51%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(349)
    })
    expect(screen.getByText('51%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    // 延时刚结束还没到第一次重复间隔
    expect(screen.getByText('51%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(70)
    })
    expect(screen.getByText('52%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(140)
    })
    expect(screen.getByText('54%')).toBeTruthy()

    fireEvent.mouseUp(up)
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(screen.getByText('54%')).toBeTruthy()
  })

  it('holding − steps immediately, repeats after the delay, and stops on mouseup', () => {
    vi.useFakeTimers()
    render(<SoloConsole />)
    const down = speedDown()

    fireEvent.mouseDown(down, { button: 0 })
    expect(screen.getByText('49%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(350 + 70)
    })
    expect(screen.getByText('48%')).toBeTruthy()

    fireEvent.mouseUp(down)
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(screen.getByText('48%')).toBeTruthy()
  })

  it('stops repeating at the 100 clamp', () => {
    vi.useFakeTimers()
    soloState.speed = 99
    render(<SoloConsole />)
    const up = speedUp()

    fireEvent.mouseDown(up, { button: 0 })
    expect(screen.getByText('100%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(350 + 70 * 5)
    })
    expect(screen.getByText('100%')).toBeTruthy()
    expect(soloState.setSpeed).toHaveBeenCalledTimes(1)
    expect(soloState.setSpeed).toHaveBeenLastCalledWith(100)

    fireEvent.mouseUp(up)
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(soloState.setSpeed).toHaveBeenCalledTimes(1)
  })

  it('stops repeating at the 1 clamp', () => {
    vi.useFakeTimers()
    soloState.speed = 2
    render(<SoloConsole />)
    const down = speedDown()

    fireEvent.mouseDown(down, { button: 0 })
    expect(screen.getByText('1%')).toBeTruthy()

    act(() => {
      vi.advanceTimersByTime(350 + 70 * 5)
    })
    expect(screen.getByText('1%')).toBeTruthy()
    expect(soloState.setSpeed).toHaveBeenCalledTimes(1)
    expect(soloState.setSpeed).toHaveBeenLastCalledWith(1)

    fireEvent.mouseUp(down)
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(soloState.setSpeed).toHaveBeenCalledTimes(1)
  })

  it('stops repeating on window blur', () => {
    vi.useFakeTimers()
    render(<SoloConsole />)
    const up = speedUp()

    fireEvent.mouseDown(up, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(350 + 70)
    })
    expect(screen.getByText('52%')).toBeTruthy()

    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(screen.getByText('52%')).toBeTruthy()
    expect(soloState.setSpeed).toHaveBeenCalledTimes(2)
  })

  it('stops repeating on unmount', () => {
    vi.useFakeTimers()
    const { unmount } = render(<SoloConsole />)
    const up = speedUp()

    fireEvent.mouseDown(up, { button: 0 })
    act(() => {
      vi.advanceTimersByTime(350 + 70)
    })
    expect(screen.getByText('52%')).toBeTruthy()

    unmount()
    act(() => {
      vi.advanceTimersByTime(700)
    })
    expect(soloState.setSpeed).toHaveBeenCalledTimes(2)
  })
})
