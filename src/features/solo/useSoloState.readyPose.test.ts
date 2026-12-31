import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { HOME_JOINTS, READY_POSE_STORAGE_KEY } from './soloUtils'

// 就绪/折叠姿态自定义（issue #291）：保存当前实测姿态只写本地存储、不下发运动；
// 移动到就绪姿态仍走 #269 的同步 `movej_sync` 路径（带接管）。
const mocks = vi.hoisted(() => ({
  getJointParams: vi.fn(),
  getTcpPose: vi.fn(),
  movej: vi.fn(),
  movejSync: vi.fn(),
  home: vi.fn(),
  setSpeed: vi.fn(),
  toastWarning: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  status: 'connected' as string,
  conn: null as unknown,
  armState: null as unknown,
  motionBusy: false,
}))

vi.mock('sonner', () => ({
  toast: {
    warning: mocks.toastWarning,
    error: mocks.toastError,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
  },
}))

vi.mock('@/lib/arm', () => ({
  armClient: {
    getJointParams: mocks.getJointParams,
    getTcpPose: mocks.getTcpPose,
    movej: mocks.movej,
    movejSync: mocks.movejSync,
    home: mocks.home,
    setSpeed: mocks.setSpeed,
  },
  formatArmError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isMotionSuperseded: () => false,
  useArmConnection: () => ({
    status: mocks.status,
    conn: mocks.conn,
    motionBusy: mocks.motionBusy,
  }),
  useArmState: () => mocks.armState,
  useArmMetrics: () => ({}),
}))

const { useSoloState } = await import('./useSoloState')

/** 每根轴范围都是 [-1, 1]，与 daemon get_joint_params 的实测软限位一致。 */
const LIMITS = Array.from({ length: 7 }, (_, i) => ({ idx: i, kp: 1, kd: 1, tau_max: 1, q_min: -1, q_max: 1 }))
const conn = (n: number) => ({ status: 'connected', port: null, firmware: '', n, cart: true, error: null })

const CUSTOM = [0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7]

function armWith(q: number[], overrides: Record<string, unknown> = {}) {
  return {
    q,
    dq: q.map(() => 0),
    tau: q.map(() => 1),
    errs: q.map(() => 1),
    temps: [],
    fault: [],
    mode: 1,
    modeName: 'MOVE_J',
    flags: 0,
    flagNames: [],
    jointFault: 0,
    faultAxes: [],
    enabled: true,
    cartBusy: false,
    faulted: false,
    faultDetail: '',
    seq: 1,
    state: 'ready',
    ...overrides,
  }
}

async function renderSolo() {
  const rendered = renderHook(() => useSoloState())
  await act(async () => {}) // 冲掉挂载时的 effect 与在途的关节限位读取
  return rendered
}

function okJson(body: unknown, ok = true, status = ok ? 200 : 400): Response {
  return { ok, status, json: async () => body } as unknown as Response
}

async function flushAsync() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

function storedRecord() {
  const raw = localStorage.getItem(READY_POSE_STORAGE_KEY)
  return raw ? JSON.parse(raw) : null
}

describe('useSoloState custom ready/folded pose', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    localStorage.clear()
    mocks.getJointParams.mockReset().mockResolvedValue(LIMITS)
    mocks.getTcpPose.mockReset().mockResolvedValue([0.32, 0, 0.45, 0, 1.57, 0])
    mocks.movej.mockReset().mockResolvedValue(null)
    mocks.movejSync.mockReset().mockResolvedValue(null)
    mocks.home.mockReset().mockResolvedValue(null)
    mocks.setSpeed.mockReset().mockResolvedValue(null)
    mocks.toastWarning.mockReset()
    mocks.toastSuccess.mockReset()
    mocks.toastError.mockReset()
    mocks.toastInfo.mockReset()
    mocks.status = 'connected'
    mocks.conn = conn(7)
    mocks.armState = armWith(Array.from({ length: 7 }, () => 0))
    mocks.motionBusy = false
  })

  it('saves the current measured pose locally without sending any motion', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    expect(result.current.readyPoseCustom).toBe(false)
    expect(result.current.readyPoseDefaultError).toBeNull()

    let outcome: string | null = null
    act(() => {
      outcome = result.current.saveReadyPose()
    })

    expect(outcome).toBeNull()
    expect(result.current.readyPoseCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
    expect(mocks.movej).not.toHaveBeenCalled()
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.home).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).toHaveBeenCalled()
  })

  it('persists the custom pose across a remount and moves to it via movej_sync', async () => {
    mocks.armState = armWith(CUSTOM)
    const first = await renderSolo()
    act(() => {
      first.result.current.saveReadyPose()
    })
    first.unmount()

    // 重新挂载（等同刷新/重启）：自定义姿态从 localStorage 恢复。
    mocks.armState = armWith(Array.from({ length: 7 }, () => 0))
    mocks.movejSync.mockClear()
    const second = await renderSolo()
    expect(second.result.current.readyPoseCustom).toBe(true)

    await act(async () => {
      await second.result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.movej).not.toHaveBeenCalled()
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    const [target, speed, opts] = mocks.movejSync.mock.calls[0]
    expect(target).toEqual(CUSTOM)
    expect(speed).toBeCloseTo(0.5, 6)
    expect(opts).toEqual({ supersede: true })
  })

  it('restores the factory default pose and sends no motion', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    act(() => {
      result.current.saveReadyPose()
    })
    expect(result.current.readyPoseCustom).toBe(true)
    mocks.movej.mockClear()
    mocks.movejSync.mockClear()
    mocks.home.mockClear()

    let restored: string | null = 'unset'
    act(() => {
      restored = result.current.restoreDefaultReadyPose()
    })

    expect(restored).toBeNull()
    expect(result.current.readyPoseCustom).toBe(false)
    expect(result.current.readyPoseStoredCustom).toBe(false)
    expect(storedRecord()).toEqual({ version: 1, custom: false })
    expect(mocks.movej).not.toHaveBeenCalled()
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.home).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(HOME_JOINTS)
  })

  it('persists restoring the default across a remount', async () => {
    mocks.armState = armWith(CUSTOM)
    const first = await renderSolo()
    act(() => {
      first.result.current.saveReadyPose()
    })
    expect(first.result.current.readyPoseCustom).toBe(true)
    act(() => {
      first.result.current.restoreDefaultReadyPose()
    })
    first.unmount()

    mocks.armState = armWith(Array.from({ length: 7 }, () => 0))
    mocks.movejSync.mockClear()
    const second = await renderSolo()
    expect(second.result.current.readyPoseCustom).toBe(false)
    expect(second.result.current.readyPoseStoredCustom).toBe(false)

    await act(async () => {
      await second.result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(HOME_JOINTS)
  })

  it('reports a storage write failure instead of claiming the pose was saved', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === READY_POSE_STORAGE_KEY) throw new Error('QuotaExceededError')
      original.call(this, key, value)
    })

    let outcome: string | null = null
    act(() => {
      outcome = result.current.saveReadyPose()
    })
    expect(outcome).toBe(i18n.t('solo:controlBar.readyPoseStorageFailed'))
    expect(result.current.readyPoseCustom).toBe(false)
    expect(mocks.toastWarning).toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    spy.mockRestore()

    // 先正常保存一条自定义姿态，再让恢复默认时的写入失败：不能丢掉自定义状态。
    act(() => {
      result.current.saveReadyPose()
    })
    expect(result.current.readyPoseCustom).toBe(true)
    const restoreSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === READY_POSE_STORAGE_KEY) throw new Error('QuotaExceededError')
      original.call(this, key, value)
    })
    let restored: string | null = null
    act(() => {
      restored = result.current.restoreDefaultReadyPose()
    })
    expect(restored).toBe(i18n.t('solo:controlBar.readyPoseRestoreFailed'))
    expect(result.current.readyPoseCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
    restoreSpy.mockRestore()
  })

  it('rejects saving while a trajectory replay is active even if the caller forgets to disable it', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()

    let outcome: string | null = null
    act(() => {
      outcome = result.current.saveReadyPose(true)
    })
    expect(outcome).toBe(i18n.t('solo:trajectory.motionLocked'))
    expect(result.current.readyPoseCustom).toBe(false)
    expect(storedRecord()).toBeNull()
    expect(mocks.toastWarning).toHaveBeenCalled()
  })

  it('rejects a pose with the wrong joint count, including a longer measured array', async () => {
    // 广播只回了 6 个角度，而 conn 报的是 7 轴。
    mocks.armState = armWith(CUSTOM.slice(0, 6))
    const first = await renderSolo()
    let outcome: string | null = null
    act(() => {
      outcome = first.result.current.saveReadyPose()
    })
    expect(outcome).toContain('7')
    expect(outcome).toContain('6')
    expect(first.result.current.readyPoseCustom).toBe(false)
    expect(storedRecord()).toBeNull()
    expect(mocks.toastWarning).toHaveBeenCalled()
    first.unmount()

    // 实测数组比当前轴数多：不能悄悄截掉多余轴再接受。
    mocks.armState = armWith([...CUSTOM, 0.1])
    const second = await renderSolo()
    act(() => {
      outcome = second.result.current.saveReadyPose()
    })
    expect(outcome).toContain('7')
    expect(outcome).toContain('8')
    expect(second.result.current.readyPoseCustom).toBe(false)
    expect(storedRecord()).toBeNull()
  })

  it('rejects non-finite and out-of-soft-limit poses', async () => {
    const nonFinite = [...CUSTOM]
    nonFinite[2] = Number.NaN
    mocks.armState = armWith(nonFinite)
    const first = await renderSolo()
    let outcome: string | null = null
    act(() => {
      outcome = first.result.current.saveReadyPose()
    })
    expect(outcome).toContain('3')
    expect(storedRecord()).toBeNull()
    expect(first.result.current.readyPoseCustom).toBe(false)
    first.unmount()

    const outside = [...CUSTOM]
    outside[0] = 2 // LIMITS are [-1, 1]
    mocks.armState = armWith(outside)
    const second = await renderSolo()
    act(() => {
      outcome = second.result.current.saveReadyPose()
    })
    expect(outcome).toContain('1')
    expect(storedRecord()).toBeNull()
    expect(second.result.current.readyPoseCustom).toBe(false)
  })

  it('rejects saving when disconnected, not enabled, moving or faulted', async () => {
    const cases: Array<{
      name: string
      setup: () => void
      reason: string
    }> = [
      {
        name: 'disconnected',
        setup: () => {
          mocks.status = 'disconnected'
          mocks.conn = null
        },
        reason: 'notConnected',
      },
      {
        name: 'not enabled',
        setup: () => {
          mocks.armState = armWith(CUSTOM, { enabled: false, state: 'disabled' })
        },
        reason: 'notEnabled',
      },
      {
        name: 'moving',
        setup: () => {
          mocks.armState = armWith(CUSTOM, { state: 'moving' })
        },
        reason: 'moving',
      },
      {
        name: 'zero gravity',
        setup: () => {
          mocks.armState = armWith(CUSTOM, { state: 'zero_gravity' })
        },
        reason: 'zeroGravity',
      },
      {
        name: 'faulted',
        setup: () => {
          mocks.armState = armWith(CUSTOM, { faulted: true })
        },
        reason: 'faulted',
      },
    ]

    for (const c of cases) {
      // 重置成可用状态后再按用例设置。
      mocks.status = 'connected'
      mocks.conn = conn(7)
      mocks.armState = armWith(CUSTOM)
      mocks.motionBusy = false
      localStorage.clear()
      c.setup()
      const { result, unmount } = await renderSolo()
      expect(result.current.readyPoseSaveBlockedReason).toBe(c.reason)

      let outcome: string | null = null
      act(() => {
        outcome = result.current.saveReadyPose()
      })
      expect(outcome).toBeTruthy()
      expect(result.current.readyPoseCustom).toBe(false)
      expect(storedRecord()).toBeNull()
      unmount()
    }
  })

  it('blocks saving in simulation mode', async () => {
    const { result } = await renderSolo()
    act(() => {
      result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick()
    })
    await act(async () => {})

    expect(result.current.readyPoseSaveBlockedReason).toBe('sim')
    let outcome: string | null = null
    act(() => {
      outcome = result.current.saveReadyPose()
    })
    expect(outcome).toBeTruthy()
    expect(storedRecord()).toBeNull()
  })

  it('falls back to the default when a stored custom pose does not fit the current arm', async () => {
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    // 1 轴台架：7 轴自定义姿态不能直接下发。
    mocks.conn = conn(1)
    mocks.armState = armWith([0])
    const { result } = await renderSolo()

    expect(result.current.readyPoseCustom).toBe(false)
    // 存储里仍有自定义记录：界面可据此提供「恢复默认」来清掉这条过期记录。
    expect(result.current.readyPoseStoredCustom).toBe(true)
    await act(async () => {
      await result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual([HOME_JOINTS[0]])

    act(() => {
      expect(result.current.restoreDefaultReadyPose()).toBeNull()
    })
    expect(result.current.readyPoseStoredCustom).toBe(false)
    expect(storedRecord()).toEqual({ version: 1, custom: false })
  })

  it('loads the daemon ready pose over the local cache and caches it back', async () => {
    const other = [0.2, 0.1, -0.3, 0.4, -0.5, 0.6, -0.7]
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    const fetchMock = vi.fn(async () =>
      okJson({ ok: true, pose: { version: 1, custom: true, joints: other } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { result } = await renderSolo()
    await flushAsync()

    expect(result.current.readyPoseCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: other })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/ready-pose')
    expect(init.method).toBe('GET')
    expect(init.cache).toBe('no-store')
  })

  it('migrates a local custom pose to the daemon when it has no record', async () => {
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? okJson({ ok: true }) : okJson({ ok: true, pose: null }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await renderSolo()
    await flushAsync()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(url).toBe('/api/ready-pose')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({
      pose: { version: 1, custom: true, joints: CUSTOM },
    })
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
  })

  it('keeps the local custom pose when the daemon is unavailable', async () => {
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    const { result } = await renderSolo()
    await flushAsync()

    expect(result.current.readyPoseCustom).toBe(true)
    expect(result.current.readyPoseStoredCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
  })

  it('writes saves and restores through to the daemon', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? okJson({ ok: true }) : okJson({ ok: true, pose: null }),
    )
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    await flushAsync()

    act(() => {
      result.current.saveReadyPose()
    })
    await flushAsync()
    const last = () => fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as unknown as [string, RequestInit]
    expect(last()[1].method).toBe('PUT')
    expect(JSON.parse(last()[1].body as string)).toEqual({
      pose: { version: 1, custom: true, joints: CUSTOM },
    })

    act(() => {
      result.current.restoreDefaultReadyPose()
    })
    await flushAsync()
    expect(last()[1].method).toBe('PUT')
    expect(JSON.parse(last()[1].body as string)).toEqual({
      pose: { version: 1, custom: false },
    })
  })

  it('does not let a late daemon load overwrite a save made meanwhile', async () => {
    const other = [0.2, 0.1, -0.3, 0.4, -0.5, 0.6, -0.7]
    let resolveGet!: (value: Response) => void
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return Promise.resolve(okJson({ ok: true }))
      return new Promise<Response>((resolve) => {
        resolveGet = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()

    let outcome: string | null = null
    act(() => {
      outcome = result.current.saveReadyPose()
    })
    expect(outcome).toBeNull()
    expect(result.current.readyPoseCustom).toBe(true)

    await act(async () => {
      resolveGet(okJson({ ok: true, pose: { version: 1, custom: true, joints: other } }))
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    expect(result.current.readyPoseCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
  })

  it('blocks the default ready pose when current soft limits exclude it (#362)', async () => {
    // J2 当前软限位收窄到 ±0.2 rad：出厂默认的 J2 = 0.5 rad 不可执行。
    const narrow = LIMITS.map((limit, index) =>
      index === 1 ? { ...limit, q_min: -0.2, q_max: 0.2 } : limit,
    )
    mocks.getJointParams.mockResolvedValue(narrow)
    const { result } = await renderSolo()
    await flushAsync()

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.stringContaining('2'),
      expect.objectContaining({ id: 'solo-ready-pose-target-invalid' }),
    )
    const [message] = mocks.toastWarning.mock.calls[0]
    expect(message).toContain('0.500')
    expect(message).toContain('-0.200')
    expect(message).toContain('0.200')
  })

  it('reports an invalid default even when the current custom pose is valid', async () => {
    // J2 软限位 ±0.2：CUSTOM 的 J2 = -0.2 刚好合法，但默认 J2 = 0.5 越限。
    const narrow = LIMITS.map((limit, index) =>
      index === 1 ? { ...limit, q_min: -0.2, q_max: 0.2 } : limit,
    )
    mocks.getJointParams.mockResolvedValue(narrow)
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    const { result } = await renderSolo()
    await flushAsync()

    expect(result.current.readyPoseCustom).toBe(true)
    expect(result.current.readyPoseDefaultError).toContain('2')
    expect(result.current.readyPoseDefaultError).toContain('0.500')
    expect(result.current.readyPoseDefaultError).toContain('-0.200')
    expect(result.current.readyPoseDefaultError).toContain('0.200')
  })

  it('blocks an invalid custom pose whose default fallback also violates limits (#362)', async () => {
    const narrow = LIMITS.map((limit, index) =>
      index === 1 ? { ...limit, q_min: -0.2, q_max: 0.2 } : limit,
    )
    mocks.getJointParams.mockResolvedValue(narrow)
    const outside = [...CUSTOM]
    outside[0] = 2
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: outside }),
    )
    const { result } = await renderSolo()
    await flushAsync()

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.stringContaining('-0.200'),
      expect.objectContaining({ id: 'solo-ready-pose-target-invalid' }),
    )
    expect(result.current.readyPoseStoredCustom).toBe(true)
  })

  it('re-resolves the ready pose against fresh limits before dispatch (#363)', async () => {
    const controllerLimits = LIMITS.map((limit) => ({ ...limit }))
    mocks.getJointParams.mockImplementation(async () =>
      controllerLimits.map((limit) => ({ ...limit })),
    )
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    const { result, rerender } = await renderSolo()
    await flushAsync()
    expect(result.current.readyPoseCustom).toBe(true)

    // 另一个客户端把 J3 上限收紧到 0.2 rad，低于保存的自定义姿态的 J3 = 0.3 rad。
    controllerLimits[2] = { ...controllerLimits[2], q_max: 0.2 }
    act(() => rerender())

    await act(async () => {
      await result.current.homeJoints()
    })

    // 过期目标不能原样下发；按当前限位重新解析后回退的默认姿态合法，可以下发。
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(HOME_JOINTS)
    expect(result.current.readyPoseCustom).toBe(false)
  })

  it('blocks the fresh default ready pose when it violates the refreshed limits (#363)', async () => {
    const controllerLimits = LIMITS.map((limit) => ({ ...limit }))
    mocks.getJointParams.mockImplementation(async () =>
      controllerLimits.map((limit) => ({ ...limit })),
    )
    const { result, rerender } = await renderSolo()
    await flushAsync()

    // J2 上限收紧到 0.2 rad：出厂默认的 J2 = 0.5 rad 超出当前软限位。
    controllerLimits[1] = { ...controllerLimits[1], q_max: 0.2 }
    act(() => rerender())

    await act(async () => {
      await result.current.homeJoints()
    })

    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.stringContaining('2'),
      { id: 'solo-ready-pose-target-invalid' },
    )
  })

  it('blocks dispatch when the limits cannot be refreshed and recovers on retry (#363)', async () => {
    mocks.getJointParams
      .mockResolvedValueOnce(LIMITS)
      .mockRejectedValueOnce(new Error('readback timeout'))
      .mockResolvedValueOnce(LIMITS)
    const { result } = await renderSolo()

    await act(async () => {
      await result.current.homeJoints()
    })

    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.readyPoseLimitRefreshFailed'),
      { id: 'solo-ready-pose-limits-refresh-failed' },
    )

    await act(async () => {
      await result.current.homeJoints()
    })

    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(HOME_JOINTS)
  })

  it('blocks dispatch when the arm context changes during the refresh (#363)', async () => {
    let resolveParams!: (value: unknown) => void
    mocks.getJointParams
      .mockResolvedValueOnce(LIMITS)
      .mockReturnValueOnce(new Promise((resolve) => { resolveParams = resolve }))
    const { result, rerender } = await renderSolo()
    await flushAsync()

    let move: Promise<void> = Promise.resolve()
    await act(async () => {
      move = result.current.homeJoints()
      await Promise.resolve()
    })

    // 读回还没落地，连接已经断开。
    mocks.status = 'disconnected'
    mocks.conn = null
    await act(async () => { rerender() })

    await act(async () => {
      resolveParams(LIMITS)
      await move
    })

    expect(mocks.movejSync).not.toHaveBeenCalled()
  })

  it('localizes the save rejection and blocked-state messages in English', async () => {
    await i18n.changeLanguage('en')
    mocks.armState = armWith(CUSTOM.slice(0, 6))
    const first = await renderSolo()
    let outcome: string | null = null
    act(() => {
      outcome = first.result.current.saveReadyPose()
    })
    expect(outcome).toContain('Cannot save the ready/folded pose')
    expect(outcome).toContain('7')
    first.unmount()

    mocks.armState = armWith(CUSTOM, { state: 'moving' })
    const second = await renderSolo()
    act(() => {
      outcome = second.result.current.saveReadyPose()
    })
    expect(outcome).toBe(i18n.t('solo:controlBar.readyPoseSaveDisabledMoving'))
    expect(outcome).toBe('Wait until the arm stops moving')
  })
})
