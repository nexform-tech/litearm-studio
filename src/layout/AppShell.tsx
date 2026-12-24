import { useEffect } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { armClient } from '@/lib/arm/client'
import { RailNav } from './RailNav'
import { TeleopTopBar } from './TeleopTopBar'
import { TopBar } from './TopBar'
import { UpdateBanner } from './UpdateBanner'
import { VrTopBar } from './VrTopBar'

/** 每次应用启动只自动连接一次手动会话；之后路由切换不再自动重连。 */
let autoConnectAttempted = false

/**
 * Ports the mockup's fixed 1920x1080 "canvas card" shell as a real full-viewport
 * page: rail on the left, header on top, routed page content filling the rest.
 */
export function AppShell() {
  const { pathname } = useLocation()
  const route = pathname.replace(/\/+$/, '') || '/'

  useEffect(() => {
    // 首屏在遥操页时不抢设备：手动会话若先连上，遥操会看到虚假的“被手动控制占用”。
    if (route === '/teleop' || route === '/vr') return
    if (autoConnectAttempted) return
    autoConnectAttempted = true
    armClient.connectAuto()
  }, [route])

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--app-bg)]">
      <RailNav />
      <div className="flex min-w-0 flex-1 flex-col">
        {route === '/vr' ? <VrTopBar /> : route === '/teleop' ? <TeleopTopBar /> : <TopBar />}
        <UpdateBanner />
        <div className="flex min-h-0 flex-1">
          <Outlet />
        </div>
      </div>
    </div>
  )
}
