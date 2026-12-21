import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { setTimeDisplay } from '@/lib/timeDisplay'

afterEach(cleanup)

const mocks = vi.hoisted(() => ({
  state: { current: null as unknown },
  loading: false,
  checking: false,
  busy: false,
  checkNow: vi.fn(),
  download: vi.fn(),
  cancel: vi.fn(),
  apply: vi.fn(),
}))

vi.mock('@/lib/useUpdate', () => ({
  useUpdateState: () => ({
    state: mocks.state.current,
    loading: mocks.loading,
    checking: mocks.checking,
    busy: mocks.busy,
    visible: false,
    dismiss: vi.fn(),
    checkNow: mocks.checkNow,
    download: mocks.download,
    cancel: mocks.cancel,
    apply: mocks.apply,
  }),
}))

vi.mock('@/lib/arm', () => ({
  armClient: { versions: { daemon: '0.26.1', sdk: '2.1.0' } },
}))

const { UpdateSection } = await import('./UpdateSection')

const SAFETY = {
  motionInFlight: false,
  firmwareRunning: false,
  armEnabled: false,
  gripperEnabled: false,
  gripperHolding: false,
  gripperMoving: false,
  targetWritable: true,
}

const AVAILABLE = {
  enabled: true,
  reason: null,
  current: '0.26.1',
  distribution: 'portable',
  platform: 'windows-amd64',
  status: 'available',
  lastCheckedAt: '2026-12-09T08:00:00Z',
  latest: {
    version: '0.27.0',
    notesUrl: 'https://example.test/notes',
    size: 21897752,
    kind: 'exe',
    required: false,
  },
  required: false,
  error: null,
  download: null,
  install: null,
  applyError: null,
  targetWritable: true,
  safety: SAFETY,
}

const READY = {
  ...AVAILABLE,
  status: 'ready',
  download: { received: 21897752, total: 21897752, percent: 100 },
  install: { path: '/tmp/litearm-studio-daemon.new' },
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.state.current = AVAILABLE
  mocks.loading = false
  mocks.checking = false
  mocks.busy = false
  await i18n.changeLanguage('en')
})

describe('UpdateSection', () => {
  it('shows the available version, size and the release-notes link', () => {
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toContain('0.27.0')
    expect(screen.getByText(/20.9 MB/)).toBeTruthy()
    expect(screen.getByTestId('update-download')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Release notes/ })).toBeTruthy()
    expect(screen.getByTestId('update-check')).toBeTruthy()
  })

  it('states that a required update blocks arm motion until installed', () => {
    mocks.state.current = { ...AVAILABLE, required: true }
    render(<UpdateSection />)

    expect(screen.getByText(/Arm motion and gripper actions stay blocked/)).toBeTruthy()
  })

  it('starts a download from the button', () => {
    render(<UpdateSection />)

    fireEvent.click(screen.getByTestId('update-download'))

    expect(mocks.download).toHaveBeenCalledTimes(1)
  })

  it('shows progress and cancel while downloading', () => {
    mocks.state.current = {
      ...AVAILABLE,
      status: 'downloading',
      download: { received: 10485760, total: 21897752, percent: 47.9 },
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-progress')).toBeTruthy()
    expect(screen.getByText(/Downloading 48% \(10\.0 MB/)).toBeTruthy()
    fireEvent.click(screen.getByTestId('update-cancel'))
    expect(mocks.cancel).toHaveBeenCalledTimes(1)
  })

  it('requires an explicit confirmation before installing with a live arm', () => {
    mocks.state.current = {
      ...READY,
      safety: { ...SAFETY, armEnabled: true },
    }
    render(<UpdateSection />)

    expect(screen.getByText(/arm is still enabled/i)).toBeTruthy()
    const install = screen.getByTestId('update-install') as HTMLButtonElement
    expect(install.disabled).toBe(true)

    fireEvent.click(screen.getByTestId('update-confirm'))
    expect((screen.getByTestId('update-install') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('update-install'))
    expect(mocks.apply).toHaveBeenCalledWith(true)
  })

  it('warns when the gripper is holding an object', () => {
    mocks.state.current = {
      ...READY,
      safety: { ...SAFETY, gripperHolding: true },
    }
    render(<UpdateSection />)

    expect(screen.getByText(/gripper is holding an object/i)).toBeTruthy()
  })

  it('warns when the gripper is moving and requires confirmation', () => {
    mocks.state.current = {
      ...READY,
      safety: { ...SAFETY, gripperMoving: true },
    }
    render(<UpdateSection />)

    expect(screen.getByText(/gripper is moving/i)).toBeTruthy()
    expect((screen.getByTestId('update-install') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('update-confirm'))
    fireEvent.click(screen.getByTestId('update-install'))
    expect(mocks.apply).toHaveBeenCalledWith(true)
  })

  it('shows why a discarded download failed before offering it again', () => {
    // daemon 在 bad-package / bad-download 时会退回 available 并保留 applyError;
    // 只画"下载并安装"会让操作员不知道上一次为什么失败。
    mocks.state.current = {
      ...AVAILABLE,
      applyError: {
        reason: 'bad-package',
        message: '安装包版本与清单不一致',
        detail: null,
        command: null,
      },
    }
    render(<UpdateSection />)

    expect(screen.getByText(/not the expected LiteArm Studio release/)).toBeTruthy()
    expect(screen.getByTestId('update-download')).toBeTruthy()
  })

  it('never sends confirmation the operator did not give', () => {
    // 状态可能是旧快照 (ready 不轮询)。没有在当前渲染里看到警告时只能发 false;
    // 臂真的使能的话, daemon 会用 needs-confirmation 拒绝并带回新的 safety。
    mocks.state.current = READY
    render(<UpdateSection />)

    fireEvent.click(screen.getByTestId('update-install'))

    expect(mocks.apply).toHaveBeenCalledWith(false)
  })

  it('labels a download failure as a download failure', () => {
    mocks.state.current = {
      ...AVAILABLE,
      status: 'error',
      error: { reason: 'checksum-mismatch', message: 'bad hash' },
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/Download failed/)
  })

  it('shows the exact command when manual authorization is needed', () => {
    mocks.state.current = {
      ...READY,
      applyError: {
        reason: 'needs-privilege',
        message: '需要管理员授权',
        detail: 'no polkit agent',
        command: 'pkexec /usr/bin/apt-get install -y /tmp/litearm.deb',
      },
    }
    render(<UpdateSection />)

    expect(screen.getByText(/Administrator authorization is required/)).toBeTruthy()
    expect(screen.getByText(/pkexec \/usr\/bin\/apt-get/)).toBeTruthy()
  })

  it('stops offering the in-app install when the folder is read-only', () => {
    mocks.state.current = { ...AVAILABLE, targetWritable: false }
    render(<UpdateSection />)

    expect(screen.getByText(/folder it runs from is not writable/)).toBeTruthy()
    expect(screen.queryByTestId('update-download')).toBeNull()
  })

  it('does not offer a check when the daemon disabled updates', () => {
    mocks.state.current = {
      ...AVAILABLE, enabled: false, status: 'disabled', reason: 'source', latest: null,
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/Update checks are off/)
    expect(screen.getByText(/development build/)).toBeTruthy()
    expect((screen.getByTestId('update-check') as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the error reason instead of dumping the raw message', () => {
    mocks.state.current = {
      ...AVAILABLE, status: 'error', latest: null,
      error: { reason: 'offline', message: '连不上更新源: timed out' },
    }
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/Check failed/)
    expect(screen.getByText('Could not reach the update server.')).toBeTruthy()
  })

  it('tells the operator when the daemon is not reachable', () => {
    mocks.state.current = null
    mocks.loading = false
    render(<UpdateSection />)

    expect(screen.getByTestId('update-status').textContent).toMatch(/not reachable/)
    // 徽标与下面的提示都要说清 daemon 不可达（不是只在一处冒出来）。
    expect(screen.getAllByText(/local daemon is not reachable/)).toHaveLength(2)
    expect((screen.getByTestId('update-check') as HTMLButtonElement).disabled).toBe(true)
  })

  // ── 首次读取在途时不是"连不上本地程序"（issue #313）────────────────────────

  it('shows a neutral reading state while the update status is loading', () => {
    mocks.state.current = null
    mocks.loading = true
    render(<UpdateSection />)

    const badge = screen.getByTestId('update-status')
    expect(badge.getAttribute('data-variant')).toBe('outline')
    expect(badge.textContent).toMatch(/reading update status|正在读取更新状态/i)
    expect(badge.textContent).not.toMatch(/not reachable|连不上/i)
    expect(screen.queryByText(/local daemon is not reachable|连不上本地程序/)).toBeNull()
    expect((screen.getByTestId('update-check') as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the unavailable message only after the fetch resolves with failure', () => {
    mocks.state.current = null
    mocks.loading = false
    render(<UpdateSection />)

    const badge = screen.getByTestId('update-status')
    expect(badge.getAttribute('data-variant')).toBe('outline')
    expect(badge.textContent).toMatch(/not reachable/)
    expect(screen.getAllByText(/local daemon is not reachable/)).toHaveLength(2)
  })

  it('shows the real status once the fetch resolves', () => {
    mocks.state.current = { ...AVAILABLE, status: 'up-to-date', latest: null }
    mocks.loading = false
    render(<UpdateSection />)

    const badge = screen.getByTestId('update-status')
    expect(badge.getAttribute('data-variant')).toBe('success')
    expect(badge.textContent).toMatch(/Up to date/)
  })

  it('starts neutral again when the tab is re-entered', () => {
    // 切页签会重挂载这一段，hook 重新开始读取 —— 不能一上来就显示上次的不可用结论。
    mocks.state.current = null
    mocks.loading = false
    const first = render(<UpdateSection />)
    expect(screen.getByTestId('update-status').textContent).toMatch(/not reachable/)
    first.unmount()

    mocks.state.current = null
    mocks.loading = true
    render(<UpdateSection />)
    const badge = screen.getByTestId('update-status')
    expect(badge.textContent).toMatch(/reading update status|正在读取更新状态/i)
    expect(badge.textContent).not.toMatch(/not reachable|连不上/i)
  })

  it('formats the last-checked time in the chosen time zone', () => {
    setTimeDisplay({ timeZone: 'Asia/Shanghai', hour12: false })
    try {
      render(<UpdateSection />)
      expect(screen.getByText('2026-12-09 16:00:00')).toBeTruthy()
    } finally {
      setTimeDisplay({ timeZone: null, hour12: false })
    }
  })

  it('runs a manual check from the button', () => {
    render(<UpdateSection />)

    fireEvent.click(screen.getByTestId('update-check'))

    expect(mocks.checkNow).toHaveBeenCalledTimes(1)
  })
})
