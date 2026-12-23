import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

/**
 * VR 页的顶栏只放页面别处说不了的那一件事：上位机正在驱动机械臂。
 *
 * 所以这里既钉"有什么"（在动会亮），也钉"没有什么"——控制页那几个控制、桥的在线状态
 * 与版本（那些归下面链路卡说，说两遍会让人怀疑它们不是一个意思），以及**桥地址输入框**
 * （2026-10-15 起页面不再自己连桥：地址归 daemon 那台机器的配置，操作员没有可填的东西）。
 */
afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  pathname: { current: '/vr' as string },
  status: { current: 'disconnected' as string },
  conn: { current: null as Record<string, unknown> | null },
  motionBusy: { current: false },
  lastError: { current: null as string | null },
  armConflict: { current: null as Record<string, unknown> | null },
  robotState: { current: null as string | null },
}))

vi.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: mocks.pathname.current }) }))

vi.mock('@/lib/arm', () => ({
  useArmConnection: () => ({
    status: mocks.status.current,
    conn: mocks.conn.current,
    motionBusy: mocks.motionBusy.current,
    lastError: mocks.lastError.current,
  }),
  useArmConflict: () => mocks.armConflict.current,
  useArmPorts: () => ({ ports: [], loading: false, error: null, reload: vi.fn() }),
  useArmState: () => null,
  armClient: {
    subscribeState: () => () => {},
    get state() {
      return mocks.robotState.current ? { state: mocks.robotState.current } : null
    },
  },
}))

const { VrTopBar } = await import('./VrTopBar')

const activityChip = () => screen.queryByTestId('vr-topbar-console-activity')

beforeEach(async () => {
  mocks.pathname.current = '/vr'
  mocks.status.current = 'disconnected'
  mocks.conn.current = null
  mocks.motionBusy.current = false
  mocks.lastError.current = null
  mocks.armConflict.current = null
  mocks.robotState.current = null
  await i18n.changeLanguage('zh')
})

describe('VR 页顶栏', () => {
  it('写的是 VR 页的标题，控制页那几个控制一个都不在', () => {
    render(<VrTopBar />)

    expect(screen.getByText('VR 遥操控制台')).toBeTruthy()
    // 串口下拉、连接、断开：这些是"本控制台驱动哪台设备"，与 VR 链路无关
    expect(document.getElementById('topbar-port')).toBeNull()
    expect(document.getElementById('topbar-connect-btn')).toBeNull()
    expect(document.getElementById('topbar-disconnect-btn')).toBeNull()
    // 顶栏上**只有一颗**按钮：链路配置（`VrConfigDialog`，点开是表单）。它不依赖桥在不在，
    // 所以这一页的顶栏恒有且仅有它。地址仍然不填（归 daemon），动作按钮仍然在控制卡上
    // —— 这一条守的就是那两件事。
    const buttons = screen.queryAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.getAttribute('data-testid')).toBe('vr-topbar-config')
  })

  it('桥地址不再是个输入项（页面不自己连桥）', () => {
    render(<VrTopBar />)

    expect(screen.queryByLabelText('桥地址')).toBeNull()
    expect(screen.queryByText('应用')).toBeNull()
  })

  it('桥的在线状态与版本不在这里说（那是链路卡的事）', () => {
    render(<VrTopBar />)

    // 链路卡的说法（跟随中 / 兜底持位 / 已连接 · 待机…）不在顶栏出现
    for (const word of ['跟随中', '兜底持位', '已连接 · 待机', '已连接 · 持位']) {
      expect(screen.queryByText(word)).toBeNull()
    }
    expect(screen.queryByText(/^v\d/)).toBeNull()
  })

  it('左上角只读显示上位机链路的连接信息（与控制页共用），但没有连接控制', () => {
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0', firmware: '1.2.3' }
    render(<VrTopBar />)

    expect(document.getElementById('topbar-connection-status')?.textContent).toBe('已连接')
    expect(document.getElementById('topbar-port-firmware')?.textContent).toBe('/dev/ttyACM0 · 1.2.3')
    // 串口选择、连接/断开仍然只在控制页
    expect(document.getElementById('topbar-port')).toBeNull()
    expect(document.getElementById('topbar-connect-btn')).toBeNull()
    expect(document.getElementById('topbar-disconnect-btn')).toBeNull()
  })

  it('上位机闲着的时候不挂任何标签', () => {
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0' }
    render(<VrTopBar />)

    expect(activityChip()).toBeNull()
  })

  it('上位机在动的时候才亮一颗，且写明是谁在动', () => {
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0' }
    mocks.robotState.current = 'moving'
    render(<VrTopBar />)

    expect(activityChip()?.textContent).toBe('上位机在动')
    // 悬停里说明具体在干什么（复用控制卡那套文案）
    expect(activityChip()?.getAttribute('title')).toBe('正在执行运动指令')
  })
})
