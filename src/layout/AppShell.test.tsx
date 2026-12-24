import { StrictMode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const connectAuto = vi.hoisted(() => vi.fn())

vi.mock('@/lib/arm/client', () => ({ armClient: { connectAuto } }))
vi.mock('./RailNav', () => ({ RailNav: () => null }))
vi.mock('./TopBar', () => ({ TopBar: () => <div data-testid="topbar" /> }))
vi.mock('./TeleopTopBar', () => ({ TeleopTopBar: () => <div data-testid="teleop-topbar" /> }))
vi.mock('./VrTopBar', () => ({ VrTopBar: () => <div data-testid="vr-topbar" /> }))
vi.mock('./UpdateBanner', () => ({ UpdateBanner: () => null }))

function Nav() {
  const navigate = useNavigate()
  return (
    <div>
      {['/control', '/settings', '/tuning', '/log', '/telemetry', '/vr/', '/teleop/'].map((to) => (
        <button key={to} type="button" onClick={() => navigate(to)}>
          go:{to}
        </button>
      ))}
    </div>
  )
}

async function renderAt(path: string) {
  // 每次测试重置模块级的“已自动连接”标志。
  vi.resetModules()
  const { AppShell } = await import('./AppShell')
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <AppShell />
        <Nav />
      </MemoryRouter>
    </StrictMode>,
  )
}

beforeEach(() => {
  connectAuto.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('AppShell auto-connect', () => {
  it.each(['/control', '/control/', '/settings', '/tuning'])(
    'auto-connects the manual session once on direct %s load',
    async (path) => {
      await renderAt(path)
      expect(connectAuto).toHaveBeenCalledTimes(1)
    },
  )

  it('never auto-connects on /teleop, /vr or /log, and only does so on the first session route', async () => {
    await renderAt('/teleop/')
    expect(screen.getByTestId('teleop-topbar')).toBeTruthy()
    expect(connectAuto).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('go:/vr/'))
    expect(screen.getByTestId('vr-topbar')).toBeTruthy()
    expect(connectAuto).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('go:/log'))
    expect(screen.getByTestId('topbar')).toBeTruthy()
    expect(connectAuto).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('go:/telemetry'))
    expect(connectAuto).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('go:/control'))
    expect(connectAuto).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('go:/log'))
    fireEvent.click(screen.getByText('go:/settings'))
    fireEvent.click(screen.getByText('go:/tuning'))
    fireEvent.click(screen.getByText('go:/control'))
    expect(connectAuto).toHaveBeenCalledTimes(1)
  })
})
