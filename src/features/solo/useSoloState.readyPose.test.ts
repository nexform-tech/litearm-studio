import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { READY_POSE_STORAGE_KEY } from './soloUtils'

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

/** 出厂默认姿态（由 daemon 拥有；测试里的假 daemon 用同一组值）。 */
const DEFAULT_JOINTS = [0, 0.5, 0, -1, 0, 0.6, 0]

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

type DaemonRecord = { version: number; custom: boolean; joints?: number[] }
let daemonPose: DaemonRecord | null = null

function daemonJointCount(): number {
  const c = mocks.conn as { n?: number } | null
  return typeof c?.n === 'number' ? c.n : 7
}

function daemonLimits(): { min: number; max: number }[] {
  return Array.from({ length: daemonJointCount() }, () => ({ min: -1, max: 1 }))
}

function daemonResolve(pose: DaemonRecord | null) {
  const count = daemonJointCount()
  const limits = daemonLimits()
  if (pose?.custom && Array.isArray(pose.joints) && pose.joints.length === count) {
    const ok = pose.joints.every(
      (v, i) => Number.isFinite(v) && v >= limits[i].min && v <= limits[i].max,
    )
    if (ok) return { joints: [...pose.joints], custom: true }
  }
  return {
    joints: Array.from({ length: count }, (_, i) => DEFAULT_JOINTS[i] ?? 0),
    custom: false,
  }
}

function fakeDaemonFetch() {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { pose: DaemonRecord }
      const pose = body.pose
      if (pose.custom) {
        const count = daemonJointCount()
        const limits = daemonLimits()
        if (!Array.isArray(pose.joints) || pose.joints.length !== count) {
          return okJson({ ok: false, error: 'invalid',
            detail: { reason: 'count', expected: count, actual: pose.joints?.length ?? 0 } }, false, 400)
        }
        for (let i = 0; i < count; i++) {
          const v = pose.joints[i]
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            return okJson({ ok: false, error: 'invalid',
              detail: { reason: 'nonFinite', joint: i + 1 } }, false, 400)
          }
          if (v < limits[i].min || v > limits[i].max) {
            return okJson({ ok: false, error: 'invalid',
              detail: { reason: 'outOfLimits', joint: i + 1, value: v,
                min: limits[i].min, max: limits[i].max } }, false, 400)
          }
        }
      }
      daemonPose = pose
      return okJson({ ok: true, pose, resolved: daemonResolve(pose) })
    }
    return okJson({ ok: true, pose: daemonPose, resolved: daemonResolve(daemonPose),
      defaultJoints: DEFAULT_JOINTS })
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
    daemonPose = null
    vi.stubGlobal('fetch', fakeDaemonFetch())
  })

  it('saves the current measured pose locally without sending any motion', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    expect(result.current.readyPoseCustom).toBe(false)

    let outcome: string | null = null
    await act(async () => {
      outcome = await result.current.saveReadyPose()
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
    await act(async () => {
      await first.result.current.saveReadyPose()
    })
    first.unmount()

    // 重新挂载（等同刷新/重启）：自定义姿态从 localStorage 恢复。
    mocks.armState = armWith(Array.from({ length: 7 }, () => 0))
    mocks.movejSync.mockClear()
    const second = await renderSolo()
    expect(second.result.current.readyPoseCustom).toBe(true)

    await act(async () => {
      second.result.current.homeJoints()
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
    await act(async () => {
      await result.current.saveReadyPose()
    })
    expect(result.current.readyPoseCustom).toBe(true)
    mocks.movej.mockClear()
    mocks.movejSync.mockClear()
    mocks.home.mockClear()

    let restored: string | null = 'unset'
    await act(async () => {
      restored = await result.current.restoreDefaultReadyPose()
    })

    expect(restored).toBeNull()
    expect(result.current.readyPoseCustom).toBe(false)
    expect(result.current.readyPoseStoredCustom).toBe(false)
    expect(storedRecord()).toEqual({ version: 1, custom: false })
    expect(mocks.movej).not.toHaveBeenCalled()
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.home).not.toHaveBeenCalled()

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(DEFAULT_JOINTS)
  })

  it('persists restoring the default across a remount', async () => {
    mocks.armState = armWith(CUSTOM)
    const first = await renderSolo()
    await act(async () => {
      await first.result.current.saveReadyPose()
    })
    expect(first.result.current.readyPoseCustom).toBe(true)
    await act(async () => {
      await first.result.current.restoreDefaultReadyPose()
    })
    first.unmount()

    mocks.armState = armWith(Array.from({ length: 7 }, () => 0))
    mocks.movejSync.mockClear()
    const second = await renderSolo()
    expect(second.result.current.readyPoseCustom).toBe(false)
    expect(second.result.current.readyPoseStoredCustom).toBe(false)

    await act(async () => {
      second.result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(DEFAULT_JOINTS)
  })

  it('applies the daemon result even when the local cache write fails', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    await flushAsync()
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === READY_POSE_STORAGE_KEY) throw new Error('QuotaExceededError')
      original.call(this, key, value)
    })
    try {
      let outcome: string | null = null
      await act(async () => {
        outcome = await result.current.saveReadyPose()
      })
      expect(outcome).toBeNull()
      expect(result.current.readyPoseCustom).toBe(true)
      expect(storedRecord()).toBeNull()
      await act(async () => {
        result.current.homeJoints()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mocks.movejSync.mock.calls[0][0]).toEqual(CUSTOM)

      // 恢复默认：daemon 已存默认，缓存写失败也不许把旧的自定义目标留在内存里。
      mocks.movejSync.mockClear()
      let restored: string | null = null
      await act(async () => {
        restored = await result.current.restoreDefaultReadyPose()
      })
      expect(restored).toBeNull()
      expect(daemonPose).toEqual({ version: 1, custom: false })
      expect(result.current.readyPoseCustom).toBe(false)
      expect(result.current.readyPoseStoredCustom).toBe(false)
      await act(async () => {
        result.current.homeJoints()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mocks.movejSync.mock.calls[0][0]).toEqual(DEFAULT_JOINTS)
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects saving while a trajectory replay is active even if the caller forgets to disable it', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()

    let outcome: string | null = null
    await act(async () => {
      outcome = await result.current.saveReadyPose(true)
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
    await act(async () => {
      outcome = await first.result.current.saveReadyPose()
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
    await act(async () => {
      outcome = await second.result.current.saveReadyPose()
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
    await act(async () => {
      outcome = await first.result.current.saveReadyPose()
    })
    expect(outcome).toContain('3')
    expect(storedRecord()).toBeNull()
    expect(first.result.current.readyPoseCustom).toBe(false)
    first.unmount()

    const outside = [...CUSTOM]
    outside[0] = 2 // LIMITS are [-1, 1]
    mocks.armState = armWith(outside)
    const second = await renderSolo()
    await act(async () => {
      outcome = await second.result.current.saveReadyPose()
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
      await act(async () => {
        outcome = await result.current.saveReadyPose()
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
    await act(async () => {
      outcome = await result.current.saveReadyPose()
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
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual([DEFAULT_JOINTS[0]])

    await act(async () => {
      expect(await result.current.restoreDefaultReadyPose()).toBeNull()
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
      okJson({ ok: true, pose: { version: 1, custom: true, joints: other },
        resolved: { joints: other, custom: true }, defaultJoints: DEFAULT_JOINTS }),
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

    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PUT',
    ) as unknown as [string, RequestInit] | undefined
    expect(putCall).toBeTruthy()
    expect(putCall![0]).toBe('/api/ready-pose')
    expect(JSON.parse(putCall![1].body as string)).toEqual({
      pose: { version: 1, custom: true, joints: CUSTOM },
    })
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })
  })

  it('keeps the local custom pose cached but does not dispatch it when the daemon is unavailable', async () => {
    localStorage.setItem(
      READY_POSE_STORAGE_KEY,
      JSON.stringify({ version: 1, custom: true, joints: CUSTOM }),
    )
    mocks.conn = conn(1)
    mocks.armState = armWith([0])
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    const { result } = await renderSolo()
    await flushAsync()

    expect(result.current.readyPoseCustom).toBe(false)
    expect(result.current.readyPoseStoredCustom).toBe(true)
    expect(storedRecord()).toEqual({ version: 1, custom: true, joints: CUSTOM })

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.readyPoseUnavailable'),
      { id: 'solo-ready-pose-unavailable' },
    )
  })

  it('blocks dispatch when the daemon-resolved target does not match the arm joint count', async () => {
    mocks.conn = conn(1)
    mocks.armState = armWith([0])
    vi.stubGlobal('fetch', vi.fn(async () =>
      okJson({
        ok: true,
        pose: { version: 1, custom: true, joints: CUSTOM },
        resolved: { joints: CUSTOM, custom: true },
      }),
    ))
    const { result } = await renderSolo()
    await flushAsync()

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.readyPoseUnavailable'),
      { id: 'solo-ready-pose-unavailable' },
    )
  })

  it('clears a resolved pose on reconnect and only dispatches after the current daemon response resolves', async () => {
    const pending: Array<(value: Response) => void> = []
    let hold = false
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return Promise.resolve(okJson({ ok: true }))
      if (!hold) {
        return Promise.resolve(okJson({
          ok: true,
          pose: { version: 1, custom: true, joints: CUSTOM },
          resolved: { joints: CUSTOM, custom: true },
        }))
      }
      return new Promise<Response>((resolve) => pending.push(resolve))
    })
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result, rerender } = await renderSolo()
    await flushAsync()
    expect(result.current.readyPoseCustom).toBe(true)

    // 断线重连（轴数不变）：进入新上下文后先作废旧目标，GET 延迟返回期间不得下发。
    hold = true
    mocks.status = 'disconnected'
    mocks.conn = null
    await act(async () => {
      rerender()
    })
    await flushAsync()
    mocks.status = 'connected'
    mocks.conn = conn(7)
    await act(async () => {
      rerender()
    })
    await flushAsync()

    expect(result.current.readyPoseCustom).toBe(false)
    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
    })
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.readyPoseUnavailable'),
      { id: 'solo-ready-pose-unavailable' },
    )

    // 当前 GET 返回 resolved: null 也视为空目标，仍不得下发。
    await act(async () => {
      for (const resolve of pending.splice(0)) {
        resolve(okJson({
          ok: true,
          pose: { version: 1, custom: true, joints: CUSTOM },
          resolved: null,
        }))
      }
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    expect(result.current.readyPoseCustom).toBe(false)
    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
    })
    expect(mocks.movejSync).not.toHaveBeenCalled()

    // 下一次连接拿到当前臂的解析结果后才恢复可执行。
    hold = false
    mocks.status = 'disconnected'
    mocks.conn = null
    await act(async () => {
      rerender()
    })
    await flushAsync()
    mocks.status = 'connected'
    mocks.conn = conn(7)
    await act(async () => {
      rerender()
    })
    await flushAsync()
    expect(result.current.readyPoseCustom).toBe(true)
    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(CUSTOM)
  })

  it('writes saves and restores through to the daemon', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? okJson({ ok: true }) : okJson({ ok: true, pose: null }),
    )
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    await flushAsync()

    await act(async () => {
      await result.current.saveReadyPose()
    })
    await flushAsync()
    const last = () => fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as unknown as [string, RequestInit]
    expect(last()[1].method).toBe('PUT')
    expect(JSON.parse(last()[1].body as string)).toEqual({
      pose: { version: 1, custom: true, joints: CUSTOM },
    })

    await act(async () => {
      await result.current.restoreDefaultReadyPose()
    })
    await flushAsync()
    expect(last()[1].method).toBe('PUT')
    expect(JSON.parse(last()[1].body as string)).toEqual({
      pose: { version: 1, custom: false },
    })
  })

  it('serializes overlapping save and restore so both sides end on the last request', async () => {
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()
    await flushAsync()
    await act(async () => {
      await result.current.saveReadyPose()
    })
    expect(result.current.readyPoseCustom).toBe(true)

    let saving: Promise<string | null> = Promise.resolve(null)
    let restoring: Promise<string | null> = Promise.resolve(null)
    await act(async () => {
      saving = result.current.saveReadyPose()
      restoring = result.current.restoreDefaultReadyPose()
      await Promise.all([saving, restoring])
    })
    expect(await saving).toBeNull()
    expect(await restoring).toBeNull()
    expect(daemonPose).toEqual({ version: 1, custom: false })
    expect(result.current.readyPoseCustom).toBe(false)
    expect(result.current.readyPoseStoredCustom).toBe(false)
    expect(storedRecord()).toEqual({ version: 1, custom: false })

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(DEFAULT_JOINTS)
  })

  it('does not let a late daemon load overwrite a save made meanwhile', async () => {
    const other = [0.2, 0.1, -0.3, 0.4, -0.5, 0.6, -0.7]
    let resolveGet!: (value: Response) => void
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return Promise.resolve(okJson({
          ok: true,
          pose: { version: 1, custom: true, joints: CUSTOM },
          resolved: { joints: CUSTOM, custom: true },
        }))
      }
      return new Promise<Response>((resolve) => {
        resolveGet = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result } = await renderSolo()

    let outcome: string | null = null
    await act(async () => {
      outcome = await result.current.saveReadyPose()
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

  it('ignores a late save reply after the arm context changes', async () => {
    let resolvePut!: (value: Response) => void
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return new Promise<Response>((resolve) => {
          resolvePut = resolve
        })
      }
      return Promise.resolve(okJson({
        ok: true,
        pose: null,
        resolved: { joints: DEFAULT_JOINTS, custom: false },
      }))
    })
    vi.stubGlobal('fetch', fetchMock)
    mocks.armState = armWith(CUSTOM)
    const { result, rerender } = await renderSolo()
    await flushAsync()

    let saving: Promise<string | null> = Promise.resolve(null)
    await act(async () => {
      saving = result.current.saveReadyPose()
      await Promise.resolve()
    })
    mocks.status = 'disconnected'
    mocks.conn = null
    await act(async () => {
      rerender()
    })
    await flushAsync()
    mocks.status = 'connected'
    mocks.conn = conn(7)
    await act(async () => {
      rerender()
    })
    await flushAsync()

    await act(async () => {
      resolvePut(okJson({
        ok: true,
        pose: { version: 1, custom: true, joints: CUSTOM },
        resolved: { joints: CUSTOM, custom: true },
      }))
      expect(await saving).toBeNull()
    })
    expect(result.current.readyPoseCustom).toBe(false)

    await act(async () => {
      result.current.homeJoints()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.movejSync.mock.calls[0][0]).toEqual(DEFAULT_JOINTS)
  })

  it('localizes the save rejection and blocked-state messages in English', async () => {
    await i18n.changeLanguage('en')
    mocks.armState = armWith(CUSTOM.slice(0, 6))
    const first = await renderSolo()
    let outcome: string | null = null
    await act(async () => {
      outcome = await first.result.current.saveReadyPose()
    })
    expect(outcome).toContain('Cannot save the ready/folded pose')
    expect(outcome).toContain('7')
    first.unmount()

    mocks.armState = armWith(CUSTOM, { state: 'moving' })
    const second = await renderSolo()
    await act(async () => {
      outcome = await second.result.current.saveReadyPose()
    })
    expect(outcome).toBe(i18n.t('solo:controlBar.readyPoseSaveDisabledMoving'))
    expect(outcome).toBe('Wait until the arm stops moving')
  })
})
