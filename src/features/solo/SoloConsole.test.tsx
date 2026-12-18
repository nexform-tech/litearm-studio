import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { SimModeBanner, SoloConsole } from './SoloConsole'

const trajectoryMounts = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock('./useSoloState', () => ({
  useSoloState: () => ({
    simMode: true,
    speed: 50,
    setSpeed: vi.fn(),
    enabled: true,
    zeroGravity: true,
    fault: false,
    realConnected: true,
  }),
}))

vi.mock('./PreviewPanel', () => ({ PreviewPanel: () => null }))
vi.mock('./PosePanel', () => ({ PosePanel: () => null }))
vi.mock('./MetricsPanel', () => ({ MetricsPanel: () => null }))
vi.mock('./ControlBar', () => ({ ControlBar: () => null }))
vi.mock('./JointSpacePanel', () => ({ JointSpacePanel: () => null }))
vi.mock('./CartesianPanel', () => ({ CartesianPanel: () => null }))
vi.mock('./GripperPanel', () => ({ GripperPanel: () => null }))
vi.mock('../../components/StopButton', () => ({ StopButton: () => null }))
vi.mock('@/components/ui/slider', () => ({ Slider: () => null }))
vi.mock('./TrajectoryPanel', () => ({
  TrajectoryPanel: () => {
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
