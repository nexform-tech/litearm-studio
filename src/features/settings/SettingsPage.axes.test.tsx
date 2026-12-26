import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，J1 的计数会叠加。
afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  readPayload: vi.fn(),
  setPayload: vi.fn(),
  readGravityVector: vi.fn(),
  setGravityVector: vi.fn(),
  saveParams: vi.fn(),
  kinBench: vi.fn(),
  connectionStatus: 'connected',
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

vi.mock('@/lib/arm', async () => {
  const { EMPTY_ZEROING_STATE } = await import('@/lib/arm/zeroing')
  return {
    armClient: {
      readPayload: mocks.readPayload,
      setPayload: mocks.setPayload,
      readGravityVector: mocks.readGravityVector,
      setGravityVector: mocks.setGravityVector,
      saveParams: mocks.saveParams,
      kinBench: mocks.kinBench,
      subscribeZeroing: () => () => {},
      zeroing: EMPTY_ZEROING_STATE,
    },
    formatArmError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    useArmConnection: () => ({ status: mocks.connectionStatus }),
    useArmState: () => null,
    firmwareSupportsZeroing: () => true,
    zeroingErrorReason: () => null,
    ZEROING_FW_MIN: '1.14.2',
  }
})

const { SettingsPage } = await import('./SettingsPage')

// 这个文件只关心"页签有没有被 URL 选中"；两个面板自身的行为由各自的
// `*.test.tsx` 覆盖（真渲染它们还要把整个 armClient 桩起来）。
vi.mock('./ActivationSection', () => ({
  ActivationSection: () => <div data-testid="activation-section" />,
}))
vi.mock('./FirmwareSection', () => ({
  FirmwareSection: () => <div data-testid="firmware-section" />,
}))
vi.mock('../zeroing/ZeroingSection', () => ({
  ZeroingSection: () => <div data-testid="zeroing-section" />,
}))

function primeArm() {
  mocks.readPayload.mockResolvedValue({ mass: 1, com: [0, 0, 0] })
  // ⚠ 量级按 m/s² 给 (9.81), 不是单位向量 —— 见 `installationPose.ts`。
  mocks.readGravityVector.mockResolvedValue([0, 0, -9.81])
}

/** 同步渲染（不等读回）—— 深链用例不一定会落在负载页。 */
function renderAt(entry: string) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <SettingsPage />
    </MemoryRouter>,
  )
}

/** 把当前 URL 的查询串渲染出来 —— 用来断言"切页签有没有写回地址栏"。 */
function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-search">{location.search}</div>
}

function renderWithUrl(entry: string) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <LocationProbe />
      <SettingsPage />
    </MemoryRouter>,
  )
}

/** Radix 的 Tab 在 mouseDown 上换页，click 不够。 */
function openTab(name: RegExp) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 })
}

describe('SettingsPage tabs', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    mocks.connectionStatus = 'connected'
    vi.clearAllMocks()
  })

  it('says nothing has been read yet while disconnected', async () => {
    mocks.connectionStatus = 'disconnected'
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <SettingsPage />
      </MemoryRouter>,
    )

    openTab(/安装方向/)
    // 没连上就没读回值, 装向只能如实说"还没读", 而不是显示一个像模像样的默认装法。
    expect(screen.getByText(/尚未从固件读取重力向量/)).toBeDefined()
  })

  it('opens the renamed installation tab from a legacy ?tab=gravity link', () => {
    // ⚠ 页签从「重力与惯量」改成「安装方向」之后, 说明书、书签和聊天记录里那条
    //   `?tab=gravity` 必须还落在同一个页签上 —— 掉回「末端负载」等于说这个功能没了。
    primeArm()
    renderAt('/settings?tab=gravity')
    expect(screen.getByRole('tab', { name: /安装方向/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('opens the tab named by ?tab=, and falls back on an unknown one', async () => {
    // ⚠ `/settings?tab=activation` 是说明书与支持话术里反复出现的入口。在它没实现之前，
    //   那条指引会静默落在「末端负载」页，操作员只会以为这个功能不存在。
    renderAt('/settings?tab=activation')
    expect(screen.getByTestId('activation-section')).toBeDefined()

    cleanup()
    // 固件升级同样要有 URL 入口 —— 支持话术会让人直接跳过去。
    renderAt('/settings?tab=firmware')
    expect(screen.getByTestId('firmware-section')).toBeDefined()

    cleanup()
    // 标零从独立页面挪进了设置页；旧的 `/zero` 路由重定向到这里。
    // 标零页签常驻挂载（forceMount），所以看页签选中与面板状态，而不是内容是否存在。
    renderAt('/settings?tab=zeroing')
    expect(screen.getByRole('tab', { name: /标零/ }).getAttribute('aria-selected')).toBe('true')
    expect(
      screen.getByTestId('zeroing-section').closest('[role="tabpanel"]')?.getAttribute('data-state'),
    ).toBe('active')

    cleanup()
    // 认不出的值退回默认页签 —— 这个查询串是别人给的，拼错不该让整页打不开。
    renderAt('/settings?tab=nonsense')
    expect(await screen.findByDisplayValue('1')).toBeDefined()
    expect(screen.queryByTestId('activation-section')).toBeNull()
    expect(screen.queryByTestId('firmware-section')).toBeNull()
  })

  it('opens the display tab from ?tab=display', () => {
    renderAt('/settings?tab=display')
    expect(screen.getByRole('tab', { name: /显示/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('display-current-time')).toBeDefined()
  })

  it('writes the selected tab back into ?tab=, so a refresh keeps it', async () => {
    // ⚠ 只"读"不"写"是不够的：那样 `?tab=` 只是首次挂载的初值（`defaultValue`），
    //   操作员切到「固件升级」再刷新会掉回默认页签 —— 看上去像那次切换没生效。
    primeArm()
    renderWithUrl('/settings')
    await screen.findByDisplayValue('1')
    expect(screen.getByTestId('location-search').textContent).toBe('')

    openTab(/固件升级/)
    await waitFor(() =>
      expect(screen.getByTestId('location-search').textContent).toBe('?tab=firmware'))
    expect(screen.getByTestId('firmware-section')).toBeDefined()

    openTab(/授权激活/)
    await waitFor(() =>
      expect(screen.getByTestId('location-search').textContent).toBe('?tab=activation'))
    expect(screen.getByTestId('activation-section')).toBeDefined()
  })
})
