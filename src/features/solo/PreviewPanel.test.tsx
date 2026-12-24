import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { PREVIEW_AXES_STORAGE_KEY } from '@/lib/arm/previewAxes'

// 视口里的 three/urdf 与本地状态订阅都不是这条用例要测的；只保留"角标在不在"。
vi.mock('@/lib/arm', () => ({
  armClient: {
    state: null,
    subscribeStateFast: () => () => {},
  },
}))

const { viewportProps } = vi.hoisted(() => ({
  viewportProps: { current: {} as Record<string, unknown> },
}))

vi.mock('@/components/RobotViewport', () => ({
  RobotViewport: (props: Record<string, unknown>) => {
    viewportProps.current = props
    return <div data-testid="robot-viewport" />
  },
}))

const { PreviewPanel } = await import('./PreviewPanel')

const vm = (moving: boolean) => ({
  viewTabs: [],
  viewBadge: 'Position · Real',
  preview: { mode: 'real' as const, q: null },
  moving,
})

afterEach(cleanup)

beforeEach(async () => {
  viewportProps.current = {}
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
