import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import './styles/index.css'
import i18n, { i18nReady } from './i18n'
import { AppShell } from './layout/AppShell'
import { LogsPage, SettingsPage, SoloConsole, TeleopConsole, TuningPage, VrConsole } from './routes'
import { telemetryRecorder } from './features/telemetry/telemetryRecorder'
import { logStore } from './lib/log/logStore'
import { armClient } from './lib/arm/client'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ThemedToaster } from './components/ThemedToaster'
import { initTheme } from './lib/theme'

// 主题跟随「用户选择 → 系统偏好」。index.html 的内联脚本已经在首帧前
// 设过 class，这里再按同一规则算一次，保证 dev/web 版本行为一致。
initTheme()

// 所有页面都要连本机 daemon 的传输层（握手、遥操、VR、所有权、日志帧）；
// 但**不**在启动时自动申请手动机械臂会话 —— 那由 AppShell 在首个非遥操页面发起，
// 避免首屏是 /teleop 或 /vr 时手动会话先抢占设备。
// `disconnect()` 在 socket 尚未打开时只重置本地状态并把 `_wantSession` 置假，
// 随后的 `socket.connect()` 只开 WebSocket，不在 onOpen 发手动 `connect` 帧。
// daemon 按界面语言给故障原因文案（状态帧里的 title/action）。
function sendUiLanguage() {
  if (i18n.language) armClient.socket.sendFrame({ t: 'ui_language', locale: i18n.language })
}
armClient.socket.onOpen(sendUiLanguage)
i18n.on('languageChanged', sendUiLanguage)
void i18nReady.then(sendUiLanguage)
void armClient.disconnect()
// 网页版标签页标题与桌面窗口标题同口径，带上 daemon 版本号。
armClient.socket.onFrame('hello', (msg) => {
  if (typeof msg.daemon === 'string' && msg.daemon) {
    document.title = `LiteArm Studio ${msg.daemon}`
  }
})
armClient.socket.connect()

// 启动两条**与所在页面无关**的记录通道：
// - 遥测记录器：跟随机械臂连接把采样写进 IndexedDB；
// - 日志流：把 daemon 的 `log` 帧收进内存 + 缓存（权威历史是 daemon 的 JSONL 文件）。
telemetryRecorder.start()
logStore.start()

// React 19 dev 构建会对每次 commit 调 performance.measure() 且从不清理，
// 这是 dev 模式内存无限上涨的直接原因（生产构建无此代码，不受影响）。
// dev 下定期清空账本，保持内存平稳；该分支在生产构建中会被 tree-shaking 掉。
if (import.meta.env.DEV) {
  setInterval(() => performance.clearMeasures(), 10_000)
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <BrowserRouter>
        <ThemedToaster />
        <Suspense
          fallback={
            <div className="flex h-screen w-screen items-center justify-center bg-muted text-sm text-muted-foreground">
              LiteArm Studio
            </div>
          }
        >
          <Routes>
            <Route element={<AppShell />}>
              <Route index element={<Navigate to="/control" replace />} />
              <Route path="/control" element={<SoloConsole />} />
              {/* 旧路径兼容重定向 */}
              <Route path="/solo" element={<Navigate to="/control" replace />} />
              <Route path="/zero" element={<Navigate to="/settings?tab=zeroing" replace />} />
              <Route path="/tuning" element={<TuningPage />} />
              <Route path="/teleop" element={<TeleopConsole />} />
              <Route path="/log" element={<LogsPage />} />
              <Route path="/telemetry" element={<Navigate to="/log" replace />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/vr" element={<VrConsole />} />
              <Route path="*" element={<Navigate to="/control" replace />} />
            </Route>
          </Routes>
        </Suspense>
      </BrowserRouter>
    </ErrorBoundary>
  </StrictMode>,
)
