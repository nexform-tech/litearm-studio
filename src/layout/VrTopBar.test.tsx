import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'

/**
 * VR 页顶栏只放整页层面的状态：VR 链路总体状态、当前控制方、链路配置与时钟。
 *
 * 它不显示上位机串口链路的连接状态 / 端口 / 固件 —— VR 遥操时串口归桥的跟随服务，
 * 那条链路不是这一页的控制路径，显示它既误导又会和页面状态重复。
 */
afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  status: { current: 'disconnected' as string },
  conn: { current: null as Record<string, unknown> | null },
  motionBusy: { current: false },
  robotState: { current: null as string | null },
  snapshot: { current: null as Record<string, unknown> | null },
}))

vi.mock('@/lib/arm', () => ({
  useArmConnection: () => ({
    status: mocks.status.current,
    conn: mocks.conn.current,
    motionBusy: mocks.motionBusy.current,
    lastError: null,
  }),
  useArmConflict: () => null,
  armClient: {
    subscribeState: () => () => {},
    get state() {
      return mocks.robotState.current ? { state: mocks.robotState.current } : null
    },
  },
}))

vi.mock('@/features/vr/vrLink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/vr/vrLink')>()
  return {
    ...actual,
    vrLink: {
      subscribe: () => () => {},
      get snapshot() {
        return mocks.snapshot.current ?? actual.emptyBridgeFields()
      },
    },
  }
})

const { emptyBridgeFields } = await import('@/features/vr/vrLink')
const { VrTopBar } = await import('./VrTopBar')

function setVr(over: Partial<ReturnType<typeof emptyBridgeFields>> = {}) {
  mocks.snapshot.current = { ...emptyBridgeFields(), ...over }
}

beforeEach(async () => {
  mocks.status.current = 'disconnected'
  mocks.conn.current = null
  mocks.motionBusy.current = false
  mocks.robotState.current = null
  setVr()
  await i18n.changeLanguage('zh')
})

describe('VR 页顶栏', () => {
  it('写的是 VR 页的标题；不显示上位机串口连接状态与端口/固件', () => {
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0', firmware: '1.2.3' }
    render(<VrTopBar />)

    expect(screen.getByText('VR 遥操控制台')).toBeTruthy()
    expect(screen.getByTestId('vr-topbar-status')).toBeTruthy()
    expect(screen.getByTestId('vr-topbar-owner')).toBeTruthy()
    // 控制页那一套串口连接信息不在 VR 顶栏出现
    expect(document.getElementById('topbar-connection-status')).toBeNull()
    expect(document.getElementById('topbar-port-firmware')).toBeNull()
    expect(document.getElementById('topbar-port')).toBeNull()
    expect(document.getElementById('topbar-connect-btn')).toBeNull()
    expect(document.getElementById('topbar-disconnect-btn')).toBeNull()
    expect(screen.queryByText('已连接')).toBeNull()
    // 顶栏上只有一颗按钮：链路配置；时钟与控制页共用
    const buttons = screen.queryAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]?.getAttribute('data-testid')).toBe('vr-topbar-config')
    expect(screen.getByTestId('topbar-clock')).toBeTruthy()
  })

  it('桥连不上：状态报"桥未连接"，控制方为无', () => {
    render(<VrTopBar />)

    expect(screen.getByTestId('vr-topbar-status').textContent).toContain('桥未连接')
    expect(screen.getByTestId('vr-topbar-owner').textContent).toContain('无')
    expect(screen.queryByLabelText('桥地址')).toBeNull()
    expect(screen.queryByText('应用')).toBeNull()
  })

  it('桥在线但头显离线：状态报"头显未连接"', () => {
    setVr({ bridgeOnline: true, headsetOnline: false, linkState: 'idle' })
    render(<VrTopBar />)

    expect(screen.getByTestId('vr-topbar-status').textContent).toContain('头显未连接')
  })

  it('跟随中：状态报"跟随中"，控制方是 VR 头显', () => {
    setVr({
      bridgeOnline: true, headsetOnline: true, linkState: 'following',
      following: true, owner: 'vr',
    })
    render(<VrTopBar />)

    expect(screen.getByTestId('vr-topbar-status').textContent).toContain('跟随中')
    expect(screen.getByTestId('vr-topbar-owner').textContent).toContain('VR 头显')
  })

  it('兜底持位优先于"头显未连接"', () => {
    setVr({
      bridgeOnline: true, headsetOnline: false, linkState: 'fallback',
      fallbackActive: true, owner: 'vr',
    })
    render(<VrTopBar />)

    expect(screen.getByTestId('vr-topbar-status').textContent).toContain('兜底持位')
  })

  it('上位机正在驱动机械臂时控制方是上位机；两条链路同时在控时报冲突', () => {
    mocks.status.current = 'connected'
    mocks.conn.current = { port: '/dev/ttyACM0' }
    mocks.motionBusy.current = true
    setVr({ bridgeOnline: true, headsetOnline: true, linkState: 'idle' })
    const { cleanup: c1 } = { cleanup }
    render(<VrTopBar />)
    expect(screen.getByTestId('vr-topbar-owner').textContent).toContain('上位机')
    c1()

    mocks.motionBusy.current = false
    mocks.robotState.current = 'zero_gravity'
    setVr({
      bridgeOnline: true, headsetOnline: true, linkState: 'following',
      following: true, owner: 'vr',
    })
    render(<VrTopBar />)
    expect(screen.getByTestId('vr-topbar-owner').textContent).toContain('两条链路同时在控')
  })
})
