import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { PREVIEW_AXES_STORAGE_KEY } from '@/lib/arm/previewAxes'
import type { ActiveFault } from './faults'

const { viewportProps, gripper } = vi.hoisted(() => ({
  viewportProps: { current: {} as Record<string, unknown> },
  gripper: {
    state: null as Record<string, unknown> | null,
    conn: null as Record<string, unknown> | null,
  },
}))

// 视口里的 three/urdf 与本地状态订阅都不是这条用例要测的；只保留"角标在不在"。
vi.mock('@/lib/arm', () => ({
  armClient: {
    state: null,
    subscribeStateFast: () => () => {},
  },
  useGripperState: () => gripper.state,
  useGripperConnection: () => ({
    conn: gripper.conn,
    status: gripper.conn ? String(gripper.conn.status ?? 'disconnected') : 'disconnected',
    present: true,
    available: true,
    busy: { busy: false, what: '' },
    connect: () => {},
    disconnect: () => {},
  }),
}))

vi.mock('@/components/RobotViewport', () => ({
  RobotViewport: (props: Record<string, unknown>) => {
    viewportProps.current = props
    return <div data-testid="robot-viewport" />
  },
}))

const { PreviewPanel } = await import('./PreviewPanel')

const vm = (
  moving: boolean,
  armFaults: ActiveFault[] = [],
  previewMode: 'real' | 'sim' = 'real',
) => ({
  viewTabs: [],
  viewBadge: 'Position · Real',
  preview: previewMode === 'real'
    ? { mode: 'real' as const, q: null }
    : { mode: 'sim' as const, q: [0, 0, 0, 0, 0, 0, 0] },
  moving,
  armFaults,
})

afterEach(cleanup)

beforeEach(async () => {
  viewportProps.current = {}
  gripper.state = null
  gripper.conn = null
  window.localStorage.clear()
  await i18n.changeLanguage('en')
})

describe('PreviewPanel motion badge', () => {
  it('shows the moving badge while the arm reports moving', async () => {
    render(<PreviewPanel {...vm(true)} />)

    const badge = await screen.findByTestId('preview-moving')
    expect(badge.textContent).toContain(i18n.t('common:moving'))
    // live region 常驻，文本随运动状态切换；角标本身是 aria-hidden 的纯视觉件。
    const live = screen.getByTestId('preview-moving-live')
    expect(live.getAttribute('role')).toBe('status')
    expect(live.textContent).toContain(i18n.t('common:moving'))
  })

  it('hides the moving badge once the arm stops', async () => {
    render(<PreviewPanel {...vm(false)} />)

    // 等 lazy 视口挂载后再断言，避免把 Suspense 的空白误判成"没有角标"。
    expect(await screen.findByTestId('robot-viewport')).toBeDefined()
    expect(screen.queryByTestId('preview-moving')).toBeNull()
    expect(screen.getByTestId('preview-moving-live').textContent ?? '').toBe('')
  })
})

describe('PreviewPanel toolbar', () => {
  it('labels the icon-only view actions with both tooltip and accessible name', async () => {
    render(<PreviewPanel {...vm(false)} />)
    await screen.findByTestId('robot-viewport')

    for (const key of ['focus', 'topView', 'expand'] as const) {
      const label = i18n.t(`common:preview.${key}`)
      const button = screen.getByRole('button', { name: label })
      expect(button.getAttribute('title')).toBe(label)
    }
  })

  it('combines the axes toggle and base/joint mode into one three-state control', async () => {
    render(<PreviewPanel {...vm(false)} />)
    await screen.findByTestId('robot-viewport')

    expect(viewportProps.current.showAxes).toBe(true)
    expect(viewportProps.current.axesMode).toBe('base')

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('common:preview.jointAxes') }))
    expect(viewportProps.current.showAxes).toBe(true)
    expect(viewportProps.current.axesMode).toBe('joint')

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('common:preview.axesOff') }))
    expect(viewportProps.current.showAxes).toBe(false)

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('common:preview.baseAxes') }))
    expect(viewportProps.current.showAxes).toBe(true)
    expect(viewportProps.current.axesMode).toBe('base')
  })

  it('restores the stored axes view after a remount and persists changes', async () => {
    window.localStorage.setItem(PREVIEW_AXES_STORAGE_KEY, 'joint')
    const first = render(<PreviewPanel {...vm(false)} />)
    await screen.findByTestId('robot-viewport')
    expect(viewportProps.current.showAxes).toBe(true)
    expect(viewportProps.current.axesMode).toBe('joint')

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('common:preview.axesOff') }))
    expect(viewportProps.current.showAxes).toBe(false)
    expect(window.localStorage.getItem(PREVIEW_AXES_STORAGE_KEY)).toBe('off')
    first.unmount()

    viewportProps.current = {}
    render(<PreviewPanel {...vm(false)} />)
    await screen.findByTestId('robot-viewport')
    expect(viewportProps.current.showAxes).toBe(false)
  })
})

describe('PreviewPanel faults', () => {
  const jointFault = (joint: number, code: number): ActiveFault => ({
    id: `joint-${joint}-${code.toString(16).toUpperCase().padStart(2, '0')}`,
    kind: 'joint',
    joint,
    targetLabel: `J${joint}`,
    code: `0x${code.toString(16).toUpperCase().padStart(2, '0')}`,
    description: i18n.t('solo:fault.motor.overcurrent'),
    severity: 'critical',
  })

  it('highlights every faulty joint without adding a fault list above the viewport', async () => {
    const faults = [jointFault(2, 0x0a), jointFault(5, 0x0b)]
    render(<PreviewPanel {...vm(false, faults)} />)
    await screen.findByTestId('robot-viewport')

    expect(screen.queryByTestId('preview-faults')).toBeNull()
    expect(viewportProps.current.faultMarkers).toEqual([
      { target: 'joint', joint: 2, severity: 'critical', label: `J2 · ${i18n.t('solo:fault.motor.overcurrent')}` },
      { target: 'joint', joint: 5, severity: 'critical', label: `J5 · ${i18n.t('solo:fault.motor.overcurrent')}` },
    ])
  })

  it('maps gripper error codes to the gripper marker', async () => {
    gripper.state = { errorCode: 0x0a }
    render(<PreviewPanel {...vm(false)} />)
    await screen.findByTestId('robot-viewport')

    expect(viewportProps.current.faultMarkers).toEqual([
      { target: 'gripper', severity: 'critical', label: `${i18n.t('solo:fault.gripperLabel')} · ${i18n.t('solo:fault.motor.overcurrent')}` },
    ])
  })

  it('keeps arm-level alerts off the 3D model', async () => {
    const armFault: ActiveFault = {
      id: 'arm-flag-FB_STALE',
      kind: 'arm',
      targetLabel: i18n.t('solo:fault.armLabel'),
      code: 'FB_STALE',
      description: i18n.t('solo:fault.flags.fbStale'),
      severity: 'critical',
    }
    render(<PreviewPanel {...vm(false, [armFault])} />)
    await screen.findByTestId('robot-viewport')

    expect(viewportProps.current.faultMarkers).toEqual([])
  })

  it('clears highlights when faults are cleared', async () => {
    const { rerender } = render(<PreviewPanel {...vm(false, [jointFault(1, 0x0a)])} />)
    await screen.findByTestId('robot-viewport')
    expect((viewportProps.current.faultMarkers as unknown[]).length).toBe(1)

    rerender(<PreviewPanel {...vm(false, [])} />)
    expect(viewportProps.current.faultMarkers).toEqual([])
  })
})
