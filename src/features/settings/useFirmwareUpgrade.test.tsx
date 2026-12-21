import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import '@/i18n'

const mocks = vi.hoisted(() => ({
  firmwareInspect: vi.fn(),
  firmwareUpgrade: vi.fn(),
  firmwareStatus: vi.fn(),
  firmwareCancel: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  onProgress: null as null | ((p: unknown) => void),
  onResult: null as null | ((r: unknown) => void),
  offProgress: vi.fn(),
  offResult: vi.fn(),
  // 可变的连接状态：升级期间守护进程把它报成 `upgrading`（见 `client.ts` 的 `_applyConn`），
  // 而 `connected` 在那一相位是假 —— 这条路径必须能被测到。
  connStatus: 'connected' as string,
}))

vi.mock('sonner', () => ({
  toast: { success: mocks.success, error: mocks.error },
}))

vi.mock('@/lib/arm', () => ({
  armClient: {
    firmwareInspect: mocks.firmwareInspect,
    firmwareUpgrade: mocks.firmwareUpgrade,
    firmwareStatus: mocks.firmwareStatus,
    firmwareCancel: mocks.firmwareCancel,
    onFirmwareProgress: (cb: (p: unknown) => void) => {
      mocks.onProgress = cb
      return mocks.offProgress
    },
    onFirmwareResult: (cb: (r: unknown) => void) => {
      mocks.onResult = cb
      return mocks.offResult
    },
  },
  useArmConnection: () => ({
    status: mocks.connStatus,
    conn: { status: mocks.connStatus, port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J', n: 7, cart: true, error: null },
  }),
  useArmState: () => ({ enabled: false }),
  formatArmError: (err: unknown) => String((err as Error)?.message ?? err),
  formatFirmwareReason: (reason: string | null, fallback: string) => reason ?? fallback,
}))

const { useFirmwareUpgrade } = await import('./useFirmwareUpgrade')

const SUMMARY = {
  token: 'tok-1',
  name: 'Litearm1.9.0-7J.hex',
  format: 'hex',
  base: 0x08000000,
  size: 103840,
  holes: 0,
  version: 'Litearm1.9.0-7J',
  versionNote: '',
  sha256: 'a'.repeat(64),
}

const file = () => new File([':00000001FF\n'], 'fw.hex')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useFirmwareUpgrade', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.connStatus = 'connected'
    mocks.onProgress = null
    mocks.onResult = null
    mocks.firmwareStatus.mockResolvedValue({
      job: null, engine: 'libusb-package: /x/libusb-1.0.so', engineReady: true,
      running: false,
    })
    mocks.firmwareInspect.mockResolvedValue(SUMMARY)
    mocks.firmwareUpgrade.mockResolvedValue({ job: 'fw-1', phase: 'validate' })
    mocks.firmwareCancel.mockResolvedValue({ cancelled: true })
  })

  it('reports engine readiness before anything is picked', async () => {
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.engineReady).toBe(true))
    expect(result.current.engineStatus).toBe('ready')
    expect(result.current.engine?.label).toContain('libusb')
  })

  // ── 请求在途 / 已解析失败 / 已解析不可用 是三种状态（issue #313）─────────────

  it('starts in checking and only reports readiness after the status request resolves', async () => {
    const pending = deferred<unknown>()
    mocks.firmwareStatus.mockReturnValueOnce(pending.promise)
    const { result } = renderHook(() => useFirmwareUpgrade())

    expect(result.current.engineStatus).toBe('checking')
    expect(result.current.engineReady).toBe(false)

    await act(async () => {
      pending.resolve({
        job: null, engine: 'libusb-package: /x/libusb-1.0.so', engineReady: true,
        running: false,
      })
      await pending.promise
    })
    await waitFor(() => expect(result.current.engineStatus).toBe('ready'))
    expect(result.current.engineReady).toBe(true)
  })

  it('reports the engine unavailable only after the status request resolves', async () => {
    const pending = deferred<unknown>()
    mocks.firmwareStatus.mockReturnValueOnce(pending.promise)
    const { result } = renderHook(() => useFirmwareUpgrade())

    expect(result.current.engineStatus).toBe('checking')

    await act(async () => {
      pending.resolve({
        job: null, engine: '未安装 pyusb (pip install pyusb)', engineReady: false,
        running: false,
      })
      await pending.promise
    })
    await waitFor(() => expect(result.current.engineStatus).toBe('unavailable'))
    expect(result.current.engineReady).toBe(false)
    expect(result.current.engine?.label).toContain('pyusb')
  })

  it('reports an error only after the status request fails', async () => {
    const pending = deferred<unknown>()
    mocks.firmwareStatus.mockReturnValueOnce(pending.promise)
    const { result } = renderHook(() => useFirmwareUpgrade())

    expect(result.current.engineStatus).toBe('checking')

    await act(async () => {
      pending.reject(new Error('daemon unavailable'))
      await pending.promise.catch(() => undefined)
    })
    await waitFor(() => expect(result.current.engineStatus).toBe('error'))
    expect(result.current.engine).toBeNull()
    expect(result.current.engineReady).toBe(false)
  })

  it('ignores a stale status response that arrives after a newer one', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    mocks.firmwareStatus
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const { result } = renderHook(() => useFirmwareUpgrade())

    act(() => {
      void result.current.refreshEngine()
    })
    expect(mocks.firmwareStatus).toHaveBeenCalledTimes(2)

    await act(async () => {
      second.resolve({
        job: null, engine: 'libusb-package: /x/libusb-1.0.so', engineReady: true,
        running: false,
      })
      await second.promise
    })
    await waitFor(() => expect(result.current.engineStatus).toBe('ready'))

    await act(async () => {
      first.reject(new Error('late failure'))
      await first.promise.catch(() => undefined)
      await Promise.resolve()
    })
    // 先发的那次已经过时：它的失败不能把后来的成功覆盖成 error。
    expect(result.current.engineStatus).toBe('ready')
    expect(result.current.engineReady).toBe(true)
  })

  it('returns to checking on remount instead of remembering the previous result', async () => {
    mocks.firmwareStatus.mockRejectedValueOnce(new Error('daemon unavailable'))
    const first = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(first.result.current.engineStatus).toBe('error'))
    first.unmount()

    const pending = deferred<unknown>()
    mocks.firmwareStatus.mockReturnValueOnce(pending.promise)
    const second = renderHook(() => useFirmwareUpgrade())
    expect(second.result.current.engineStatus).toBe('checking')

    await act(async () => {
      pending.resolve({
        job: null, engine: 'libusb-package: /x/libusb-1.0.so', engineReady: true,
        running: false,
      })
      await pending.promise
    })
    await waitFor(() => expect(second.result.current.engineStatus).toBe('ready'))
  })

  it('reports whether a board is sitting in the bootloader', async () => {
    // ⚠ 与 `engineReady` 是两件事，界面两个都要：前者决定"能不能烧"，它决定
    //   **"要不要在没有会话的情况下也开烧"**，以及那句提示该怎么说（issue #152）。
    mocks.firmwareStatus.mockResolvedValue({
      job: null, engine: 'libusb-package: /x/libusb-1.0.so', engineReady: true,
      dfuPresent: true, dfuLocation: '1-3', running: false,
    })
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.dfuPresent).toBe(true))
    expect(result.current.dfuLocation).toBe('1-3')
  })

  it('never claims a board is in the bootloader unless the daemon says so', async () => {
    // ⚠ 方向不能反：旧守护进程不发这个字段，这里若默认成 `true`，界面会在**没有板子**
    //   的时候也把"直接烧录"的入口打开 —— 那正是"没插线"和"在 DFU"被混为一谈的翻版。
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.engine).not.toBeNull())
    expect(result.current.dfuPresent).toBe(false)
    expect(result.current.dfuLocation).toBe('')
  })

  it('uploads the file and shows the summary the daemon returns', async () => {
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.engine).not.toBeNull())

    await act(async () => {
      await result.current.pick(file())
    })

    expect(mocks.firmwareInspect).toHaveBeenCalledTimes(1)
    expect(result.current.summary).toEqual(SUMMARY)
    expect(result.current.error).toBeNull()
  })

  it('clears the previous summary when a new file is rejected', async () => {
    // ⚠ 这里最危险的形状是：用户以为换好了文件，屏幕上却还留着上一份的摘要。
    mocks.firmwareInspect
      .mockResolvedValueOnce(SUMMARY)
      .mockRejectedValueOnce(new Error('镜像覆盖受保护扇区'))
    const { result } = renderHook(() => useFirmwareUpgrade())

    await act(async () => {
      await result.current.pick(file())
    })
    expect(result.current.summary).toEqual(SUMMARY)

    await act(async () => {
      await result.current.pick(file())
    })
    expect(result.current.summary).toBeNull()
    expect(result.current.error).toContain('受保护扇区')
  })

  it('treats a started job as running until the result frame arrives', async () => {
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(mocks.onProgress).not.toBeNull())

    await act(async () => {
      await result.current.pick(file())
    })
    await act(async () => {
      expect(await result.current.start()).toBe(true)
    })
    expect(mocks.firmwareUpgrade).toHaveBeenCalledWith('tok-1')
    // ⚠ `start()` 返回成功只说明"已经开跑"，不是"升级成功" —— 进度与终局只认帧。
    expect(result.current.result).toBeNull()

    act(() => {
      mocks.onProgress?.({ job: 'fw-1', phase: 'flash', done: 512, total: 1024, detail: '写入 512 B' })
    })
    expect(result.current.running).toBe(true)
    expect(result.current.progress?.phase).toBe('flash')

    act(() => {
      mocks.onResult?.({
        job: 'fw-1', ok: true, reason: null, msg: 'done',
        version: 'Litearm1.9.0-7J', port: '/dev/ttyACM0', warning: null,
      })
    })
    expect(result.current.running).toBe(false)
    expect(result.current.result?.ok).toBe(true)
    expect(mocks.success).toHaveBeenCalledTimes(1)
  })

  it('surfaces a failed result through the reason short code, not the daemon message', async () => {
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(mocks.onResult).not.toBeNull())
    await act(async () => {
      await result.current.pick(file())
    })
    await act(async () => {
      await result.current.start()
    })

    act(() => {
      mocks.onResult?.({
        job: 'fw-1', ok: false, reason: 'reconnect_failed',
        msg: '固件已写入…', version: null, port: null, warning: null,
      })
    })

    expect(result.current.result?.ok).toBe(false)
    // 文案按短码选 —— `msg` 是守护进程写的中文，英文界面必须换一句。
    expect(mocks.error).toHaveBeenCalledWith('reconnect_failed', expect.anything())
  })

  it('reports an error instead of silently failing when started without an image', async () => {
    // issue #301：`start()` 以前在 `!summary` 时静默 `return false`，调用方与界面
    // 都拿不到任何线索 —— 现在必须留下可见错误，且不能向 daemon 发命令。
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(mocks.onProgress).not.toBeNull())
    await act(async () => {
      expect(await result.current.start()).toBe(false)
    })
    expect(mocks.firmwareUpgrade).not.toHaveBeenCalled()
    expect(result.current.error).toBeTruthy()
    expect(result.current.error).toMatch(/固件镜像|firmware image/i)
  })

  it('reports a refused start instead of pretending the upgrade began', async () => {
    mocks.firmwareUpgrade.mockRejectedValueOnce(new Error('这台机器上没有可用的 USB 烧录引擎'))
    const { result } = renderHook(() => useFirmwareUpgrade())
    await act(async () => {
      await result.current.pick(file())
    })
    await act(async () => {
      expect(await result.current.start()).toBe(false)
    })
    expect(result.current.error).toContain('烧录引擎')
    expect(result.current.job).toBeNull()
  })

  it('asks the daemon to cancel', async () => {
    const { result } = renderHook(() => useFirmwareUpgrade())
    await act(async () => {
      await result.current.cancel()
    })
    expect(mocks.firmwareCancel).toHaveBeenCalledTimes(1)
  })

  it('clears a failed cancel once the retry succeeds', async () => {
    // 取消失败是一条**命令错误**，不是升级终局：重试成功之后还挂着它，界面就成了
    // 与事实相反的说法（取消其实已经生效）。
    const { result } = renderHook(() => useFirmwareUpgrade())

    mocks.firmwareCancel.mockRejectedValueOnce(new Error('取消失败'))
    await act(async () => {
      await result.current.cancel()
    })
    expect(result.current.error).toContain('取消失败')

    await act(async () => {
      await result.current.cancel()
    })
    expect(result.current.error).toBeNull()
  })

  it('picks a running job back up so a reloaded page keeps its progress bar', async () => {
    mocks.firmwareStatus.mockResolvedValue({
      job: 'fw-9', engine: 'e', engineReady: true, running: true, phase: 'flash',
      done: 5, total: 10, detail: '写入', result: null,
    })
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.job).toBe('fw-9'))
    expect(result.current.progress?.phase).toBe('flash')
    expect(result.current.running).toBe(true)
  })

  it('does not restore a finished job — no stale result, no stale progress', async () => {
    // ⚠ 守护进程会把**上一个** job 一直留着（连它的 `done` 相位和结果一起）。页面重开
    //   时若照单全收：轻则冒出"升级进行中 · 完成"这种自相矛盾的话，重则让操作员以为
    //   刚刚发生了一次升级。所以只恢复"还在跑"的那一次，结束的一律不要。
    mocks.firmwareStatus.mockResolvedValue({
      job: 'fw-8', engine: 'e', engineReady: true, running: false, phase: 'done',
      done: 10, total: 10, detail: '完成',
      result: {
        job: 'fw-8', ok: true, reason: null, msg: '升级完成并通过读回校验',
        version: 'Litearm1.9.0-7J', port: '/dev/ttyACM0', warning: null,
      },
    })
    const { result } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(result.current.engine).not.toBeNull())

    expect(result.current.result).toBeNull()
    expect(result.current.progress).toBeNull()
    expect(result.current.running).toBe(false)
    expect(result.current.job).toBeNull()
  })

  // ── 升级期间的状态不是"掉线" ──────────────────────────────────────────────
  //
  // `conn.status` 在烧录相位是 `upgrading`，于是 `connected` 为假。旧实现把这两件事当成
  // 同一件，一旦为假就把进度、job、结果一并清掉 —— 而那些正是**升级自己**产生的状态。

  it('keeps the upgrade state while the board is in the bootloader', async () => {
    const { result, rerender } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(mocks.onProgress).not.toBeNull())

    await act(async () => {
      await result.current.pick(file())
    })
    await act(async () => {
      expect(await result.current.start()).toBe(true)
    })
    act(() => {
      mocks.onProgress?.({ job: 'fw-1', phase: 'flash', done: 5, total: 10, detail: '写入' })
    })
    expect(result.current.job).toBe('fw-1')
    expect(result.current.progress?.phase).toBe('flash')

    // 设备进 bootloader：守护进程把状态报成 `upgrading`。
    mocks.connStatus = 'upgrading'
    rerender()

    expect(result.current.upgrading).toBe(true)
    expect(result.current.connected).toBe(false)
    // 清掉了就等于"正在进行的升级"凭空消失。
    expect(result.current.job).toBe('fw-1')
    expect(result.current.progress?.phase).toBe('flash')
  })

  it('still clears the upgrade state when the link really drops', async () => {
    const { result, rerender } = renderHook(() => useFirmwareUpgrade())
    await waitFor(() => expect(mocks.onProgress).not.toBeNull())

    await act(async () => {
      await result.current.pick(file())
    })
    await act(async () => {
      await result.current.start()
    })
    act(() => {
      mocks.onProgress?.({ job: 'fw-1', phase: 'flash', done: 5, total: 10, detail: '写入' })
    })
    expect(result.current.progress).not.toBeNull()

    // `error` 不是升级造成的 —— 这才是真的掉线，旧行为不变。
    mocks.connStatus = 'error'
    rerender()

    expect(result.current.upgrading).toBe(false)
    expect(result.current.progress).toBeNull()
    expect(result.current.job).toBeNull()
  })
})
