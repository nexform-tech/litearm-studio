import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { resetConsoleStatus, setRecordingActive } from '@/lib/arm/consoleStatus'
import { MODE_INTENT_TIMEOUT_MS } from './soloUtils'

// 这组用例渲染真实的 useSoloState，覆盖它的**自身逻辑**（点动手势、步长单位换算、模式
// 意图对账、关节下发目标），而不是 soloUtils 里那些纯函数。useSoloState.test.ts 只测
// 后者的 re-export，文件名承诺的 hook 覆盖由这里补上。
const mocks = vi.hoisted(() => ({
  getJointParams: vi.fn(),
  getTcpPose: vi.fn(),
  movel: vi.fn(),
  movej: vi.fn(),
  movejSync: vi.fn(),
  stopJog: vi.fn(),
  jointJogStart: vi.fn(),
  jointJogStop: vi.fn(),
  // 连接时的调速器归一化（issue #236）会走这条；缺了 effect 里会抛 `not a function`。
  setSpeed: vi.fn(),
  zeroGStart: vi.fn(),
  zeroGStop: vi.fn(),
  home: vi.fn(),
  reset: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  status: 'connected' as string,
  conn: { cart: true } as { cart: boolean; n?: number } | null,
  armState: null as unknown,
  motionBusy: false as boolean,
}))

vi.mock('sonner', () => ({
  toast: {
    warning: mocks.toastWarning,
    error: mocks.toastError,
    success: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock('@/lib/arm', () => ({
  armClient: {
    getJointParams: mocks.getJointParams,
    getTcpPose: mocks.getTcpPose,
    movel: mocks.movel,
    movej: mocks.movej,
    movejSync: mocks.movejSync,
    stopJog: mocks.stopJog,
    jointJogStart: mocks.jointJogStart,
    jointJogStop: mocks.jointJogStop,
    setSpeed: mocks.setSpeed,
    zeroGStart: mocks.zeroGStart,
    zeroGStop: mocks.zeroGStop,
    home: mocks.home,
    reset: mocks.reset,
  },
  formatArmError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  // 与生产的 `isMotionSuperseded` 同形：看 MotionSupersededError 上的 `superseded` 标记，
  // 不看 message（message 是给人看的，测试不该依赖它的字面量）。
  isMotionSuperseded: (e: unknown) =>
    (e as { superseded?: boolean } | null | undefined)?.superseded === true,
  useArmConnection: () => ({ status: mocks.status, conn: mocks.conn, motionBusy: mocks.motionBusy }),
  useArmState: () => mocks.armState,
  useArmMetrics: () => ({}),
}))

const { useSoloState } = await import('./useSoloState')

/** 已连接、已使能、静止（`ready`）的机械臂 —— `realEnabled` 为真的最小状态。 */
function enabledArm(overrides: Record<string, unknown> = {}) {
  return {
    q: [0, 0, 0, 0, 0, 0, 0],
    dq: [0, 0, 0, 0, 0, 0, 0],
    tau: [1, 1, 1, 1, 1, 1, 1],
    errs: [1, 1, 1, 1, 1, 1, 1],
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

/** 每根轴范围都是 [-1, 1]，百分比换算一眼可算：pct = (rad + 1) * 50。 */
const LIMITS = Array.from({ length: 7 }, (_, i) => ({ idx: i, kp: 1, kd: 1, tau_max: 1, q_min: -1, q_max: 1 }))

const POSE = [0.3, 0, 0.4, 0, 0, 0]

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function renderSolo() {
  const rendered = renderHook(() => useSoloState())
  // 冲掉挂载时的 effect 与在途 promise（关节限位读取、TCP 位姿轮询）。轮询的 400ms
  // 定时器在 fake timers 下不会自己触发，所以这里落地的是 effect 里的第一次读取。
  await act(async () => {})
  return rendered
}

/** 冲掉 runJog 里 `getTcpPose` / `movel` 之间的多段 microtask。 */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
}

/**
 * 把 `getTcpPose` 换成由用例手动决定何时落地的 promise：点动链路是
 * `await getTcpPose()` → 生成路点 → `await movel()` 的循环，只有能停在任意一段的
 * 边界上，才测得出"松开后续段不再发生"。
 *
 * ⚠ 必须在 `renderSolo()` **之后**安装：挂载时 effect 里的第一次轮询也会调用
 * `getTcpPose`，否则它会占掉一个 deferred。
 */
function controlTcpPose() {
  const poses: Array<Deferred<number[]>> = []
  mocks.getTcpPose.mockReset()
  mocks.getTcpPose.mockImplementation(() => {
    const d = deferred<number[]>()
    poses.push(d)
    return d.promise
  })
  return poses
}

function controlMovel() {
  const calls: Array<Deferred<unknown>> = []
  mocks.movel.mockReset()
  mocks.movel.mockImplementation(() => {
    const d = deferred<unknown>()
    calls.push(d)
    return d.promise
  })
  return calls
}

function expectJointPct(result: { current: ReturnType<typeof useSoloState> }, expected: number[]) {
  const actual = result.current.joints.map((j) => j.pct)
  expect(actual).toHaveLength(expected.length)
  actual.forEach((pct, i) => expect(pct).toBeCloseTo(expected[i], 10))
}

beforeEach(async () => {
  await i18n.changeLanguage('zh')
  resetConsoleStatus()
  // 点动链路里的 `getTcpPose` 由用例逐段放行，同时要挡住 100ms 的 TCP 轮询：否则
  // 轮询会往同一串 deferred 里插队，测出来的就不再是点动链路的调用序列。
  vi.useFakeTimers()
  mocks.getJointParams.mockReset().mockResolvedValue(LIMITS)
  mocks.getTcpPose.mockReset().mockResolvedValue(POSE)
  mocks.movel.mockReset().mockResolvedValue(null)
  mocks.movej.mockReset().mockResolvedValue(null)
  mocks.movejSync.mockReset().mockResolvedValue(null)
  mocks.stopJog.mockReset().mockResolvedValue(null)
  mocks.setSpeed.mockReset().mockResolvedValue(null)
  mocks.zeroGStart.mockReset().mockResolvedValue(null)
  mocks.zeroGStop.mockReset().mockResolvedValue(null)
  mocks.home.mockReset().mockResolvedValue(null)
  mocks.reset.mockReset().mockResolvedValue(null)
  mocks.toastWarning.mockReset()
  mocks.toastError.mockReset()
  mocks.status = 'connected'
  mocks.conn = { cart: true, n: 7 }
  mocks.armState = enabledArm()
  mocks.motionBusy = false
  localStorage.clear()
})

afterEach(() => {
  resetConsoleStatus()
  vi.useRealTimers()
})

describe('useSoloState cartesian jog', () => {
  it('does not send a jog while the arm is not enabled', async () => {
    // 未使能时固件对每条 movel 回 ERR [3A,3]。面板已按 enabled 置灰，这里守住
    // 其它调用方也不能绕过使能门禁，把一次点动变成一串固件报错。
    mocks.armState = enabledArm({
      enabled: false,
      state: 'disabled',
      errs: [0, 0, 0, 0, 0, 0, 0],
    })
    const { result } = await renderSolo()
    const poses = controlTcpPose()

    act(() => result.current.onJogPress('X+'))
    await settle()

    expect(poses).toHaveLength(0)
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      '机械臂未使能 —— 请先使能再操作',
      { id: 'solo-not-enabled' },
    )
  })

  it('converts the mm step to metres on a base-frame translation press/release', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    mocks.movel.mockReset().mockResolvedValue(null)

    // 25 mm 的步长必须在 X+ 上变成 0.025 m：源串是 "25 mm"，不是毫米数直接当米用。
    act(() => result.current.setTransStep('25 mm'))
    act(() => {
      result.current.onJogPress('X+')
      // 单击：按下后马上松开。首段只有 1 个路点（FIRST_SEGMENT_POINTS），松开不得让
      // 链路续段 —— 这正是"单击变成异常长位移"那个竞态的反面。
      result.current.onJogRelease()
    })
    poses[0].resolve(POSE)
    await settle()

    expect(mocks.movel).toHaveBeenCalledTimes(1)
    const [pose, speed] = mocks.movel.mock.calls[0]
    expect(pose).toHaveLength(6)
    expect(pose[0]).toBeCloseTo(0.325, 10)
    expect(pose[1]).toBeCloseTo(0, 10)
    expect(pose[2]).toBeCloseTo(0.4, 10)
    // 速度按百分比下发：默认 50% ⇒ 0.5。
    expect(speed).toBeCloseTo(0.5, 10)
    // 单击只是首段 1 个步长，没有续段要停 —— 不该多发一条 stop_jog。
    expect(mocks.stopJog).not.toHaveBeenCalled()
  })

  it('keeps the sign on a negative translation step', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    mocks.movel.mockReset().mockResolvedValue(null)

    act(() => result.current.setTransStep('10 mm'))
    act(() => {
      result.current.onJogPress('Z−')
      result.current.onJogRelease()
    })
    poses[0].resolve(POSE)
    await settle()

    const [pose] = mocks.movel.mock.calls[0]
    expect(pose[2]).toBeCloseTo(0.39, 10)
  })

  it('converts the degree step to radians on a base-frame rotation press/release', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    mocks.movel.mockReset().mockResolvedValue(null)

    // 30° 必须变成 π/6 rad；姿态轴用 °→rad，绝不复用平移的 mm→m。
    act(() => result.current.setRotStep('30 °'))
    act(() => {
      result.current.onJogPress('RX+')
      result.current.onJogRelease()
    })
    poses[0].resolve(POSE)
    await settle()

    expect(mocks.movel).toHaveBeenCalledTimes(1)
    const [pose] = mocks.movel.mock.calls[0]
    expect(pose[0]).toBeCloseTo(0.3, 10)
    expect(pose[1]).toBeCloseTo(0, 10)
    expect(pose[2]).toBeCloseTo(0.4, 10)
    expect(pose[3]).toBeCloseTo(Math.PI / 6, 10)
    expect(pose[4]).toBeCloseTo(0, 10)
    expect(pose[5]).toBeCloseTo(0, 10)
  })

  it('cancels the chain but lets the in-flight segment finish when released mid-sequence', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    const movels = controlMovel()

    // 首段：1 个路点，落地后进入续段。
    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(POSE)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)
    movels[0].resolve(null)
    await settle()

    // 续段不再回读实测 TCP：从上一次目标（0.3 + 0.01 = 0.31）继续叠加。
    // 续段按 50mm 封顶：默认 10mm 步长 → 5 点 × 0.01 m = 0.05 m，到 0.36。
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)
    expect(mocks.movel).toHaveBeenCalledTimes(2)
    expect(mocks.movel.mock.calls[1][0][0]).toBeCloseTo(0.36, 10)

    // 松开时第二段（movel）还在途：作废这一代链路，但**不发 stop_jog** ——
    // 固件 1.12.3 在 movej 接管时会锁故障掉臂，模块级开关暂时关掉；代价是在途
    // 续段会走完（已按 50mm/20° 封顶），所以这一段落地后不能再拉下一段。
    act(() => result.current.onJogRelease())
    expect(mocks.stopJog).not.toHaveBeenCalled()
    movels[1].resolve(null)
    await settle()

    // 在途段落地后不得再拉一次位姿、也不得再发一段 —— 否则操作员松手后机械臂仍在续走。
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)
    expect(mocks.movel).toHaveBeenCalledTimes(2)
  })

  it('keeps continuous rotation targets on the press-start anchor instead of the drifting measured TCP', async () => {
    // issue #299 真机记录：旋转点动本该保持位置不变，但每段回读实测 TCP 后
    // 0.6–1.5mm 的重力下垂被当成下一段基准，6.6s 内 Z 掉了 12.9cm。
    // 这里让后续任何 getTcpPose 都返回明显漂移过的位姿；修复后点动链路只在按下时
    // 读一次，后续目标必须始终钉在按下时的位置/姿态上。
    const { result } = await renderSolo()
    mocks.movel.mockReset()
    const movels = controlMovel()
    const anchor = [0.3, 0.5, 0.5, 0, 0, 0]
    const drifted = [0.18, 0.55, 0.39, 0.44, 1.42, 2.0]
    mocks.getTcpPose.mockReset()
    mocks.getTcpPose.mockResolvedValueOnce(anchor).mockResolvedValue(drifted)

    act(() => result.current.onJogPress('RX+'))
    await settle()
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)
    expect(mocks.movel).toHaveBeenCalledTimes(1)
    // 首段 1 点 × 5°；续段（4 点 × 5°）在**上次目标**上继续加，而不是回锚实测。
    const roll1 = mocks.movel.mock.calls[0][0][3]
    expect(roll1).toBeCloseTo((5 * Math.PI) / 180, 10)
    movels[0].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
    const target2 = mocks.movel.mock.calls[1][0]
    expect(target2[0]).toBeCloseTo(anchor[0], 10)
    expect(target2[1]).toBeCloseTo(anchor[1], 10)
    expect(target2[2]).toBeCloseTo(anchor[2], 10)
    expect(target2[3]).toBeCloseTo((25 * Math.PI) / 180, 10)
    movels[1].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(3)
    const target3 = mocks.movel.mock.calls[2][0]
    expect(target3[0]).toBeCloseTo(anchor[0], 10)
    expect(target3[1]).toBeCloseTo(anchor[1], 10)
    expect(target3[2]).toBeCloseTo(anchor[2], 10)
    expect(target3[3]).toBeCloseTo((45 * Math.PI) / 180, 10)

    // 整个按住期间只读了一次实测位姿；漂移值从未进入目标。
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)
    act(() => result.current.onJogRelease())
    movels[2].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(3)
  })

  it('keeps translation jog orientation fixed while advancing targets from the anchor', async () => {
    const { result } = await renderSolo()
    mocks.movel.mockReset()
    const movels = controlMovel()
    const anchor = [0.3, 0.2, 0.4, 0.25, -0.4, 0.7]
    const drifted = [0.25, 0.25, 0.15, 0.8, 0.2, -1.0]
    mocks.getTcpPose.mockReset()
    mocks.getTcpPose.mockResolvedValueOnce(anchor).mockResolvedValue(drifted)

    act(() => result.current.onJogPress('Z+'))
    await settle()
    const first = mocks.movel.mock.calls[0][0]
    expect(first[0]).toBeCloseTo(anchor[0], 10)
    expect(first[1]).toBeCloseTo(anchor[1], 10)
    expect(first[2]).toBeCloseTo(anchor[2] + 0.01, 10)
    expect(first[3]).toBeCloseTo(anchor[3], 10)
    expect(first[4]).toBeCloseTo(anchor[4], 10)
    expect(first[5]).toBeCloseTo(anchor[5], 10)

    movels[0].resolve({ ok: true, settled: true })
    await settle()
    const second = mocks.movel.mock.calls[1][0]
    expect(second[0]).toBeCloseTo(anchor[0], 10)
    expect(second[1]).toBeCloseTo(anchor[1], 10)
    expect(second[2]).toBeCloseTo(anchor[2] + 0.01 + 0.05, 10)
    expect(second[3]).toBeCloseTo(anchor[3], 10)
    expect(second[4]).toBeCloseTo(anchor[4], 10)
    expect(second[5]).toBeCloseTo(anchor[5], 10)
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)

    act(() => result.current.onJogRelease())
    movels[1].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
  })

  it('re-anchors from the measured TCP on a new press', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    mocks.movel.mockReset().mockResolvedValue({ ok: true, settled: true })
    const firstPose = [0.3, 0, 0.4, 0, 0, 0]
    const secondPose = [0.5, 0.1, 0.2, 0, 0, 0]

    act(() => {
      result.current.onJogPress('X+')
      result.current.onJogRelease()
    })
    poses[0].resolve(firstPose)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)
    expect(mocks.movel.mock.calls[0][0][0]).toBeCloseTo(0.31, 10)

    // 新一次按下必须重新读取实测并以此为锚点，而不是沿用上一次按下的目标。
    act(() => {
      result.current.onJogPress('X+')
      result.current.onJogRelease()
    })
    poses[1].resolve(secondPose)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
    const target = mocks.movel.mock.calls[1][0]
    expect(target[0]).toBeCloseTo(0.51, 10)
    expect(target[1]).toBeCloseTo(0.1, 10)
    expect(target[2]).toBeCloseTo(0.2, 10)
  })

  it('re-anchors the fixed target when the operator syncs the current TCP pose', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    const movels = controlMovel()
    const anchor = [0.3, 0, 0.4, 0, 0, 0]
    const synced = [0.5, 0.1, 0.2, 0, 0, 0]

    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(anchor)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)
    expect(mocks.movel.mock.calls[0][0][0]).toBeCloseTo(0.31, 10)

    // 按住期间点「同步当前位姿」：下一段必须从这次实测重新锚定，而不是继续用
    // 按下时的旧锚点（issue #299）。
    let syncResult: { pos: [number, number, number]; rpy: [number, number, number] } | null = null
    act(() => {
      void result.current.syncCurrentTcpPose().then((r) => {
        syncResult = r
      })
    })
    expect(poses).toHaveLength(2)
    poses[1].resolve(synced)
    await settle()
    expect(syncResult).not.toBeNull()
    expect(syncResult!.pos).toEqual(synced.slice(0, 3))

    movels[0].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
    const target = mocks.movel.mock.calls[1][0]
    expect(target[0]).toBeCloseTo(0.55, 10)
    expect(target[1]).toBeCloseTo(synced[1], 10)
    expect(target[2]).toBeCloseTo(synced[2], 10)

    act(() => result.current.onJogRelease())
    movels[1].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
  })

  it('stops the continuous jog and warns when a segment reports settled=false', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    const movels = controlMovel()

    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(POSE)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)

    // daemon 的 movel 返回 SDK CartPlan：ok=true 只说明受理，settled=false 表示臂
    // 没有停在目标上（残差超差 / 被别的运动作废）。不能把偏差默默带进下一段。
    movels[0].resolve({ ok: true, settled: false })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)
    expect(mocks.getTcpPose).toHaveBeenCalledTimes(1)
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.jogUnsettled'),
      { id: 'solo-cart-jog-unsettled' },
    )

    // 已经停住：松开也不会再续段。
    act(() => result.current.onJogRelease())
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)
  })

  it('refuses Cartesian jog and movel in zero gravity mode', async () => {
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    const { result } = await renderSolo()
    const poses = controlTcpPose()

    act(() => result.current.onJogPress('X+'))
    await settle()
    expect(poses).toHaveLength(0)
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.zeroGravityHint'),
      { id: 'solo-cart-zero-gravity' },
    )

    mocks.toastWarning.mockClear()
    await act(async () => {
      await result.current.movelTarget([0.3, 0, 0.4], [0, 0, 0])
    })
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.zeroGravityHint'),
      { id: 'solo-cart-zero-gravity' },
    )
  })

  it('refuses ready pose and go-home in zero gravity mode', async () => {
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    const { result } = await renderSolo()

    await act(async () => {
      await result.current.homeJoints()
    })
    await settle()
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.zeroGravityJointHint'),
      { id: 'solo-joint-zero-gravity' },
    )

    mocks.toastWarning.mockClear()
    act(() => result.current.zeroJoints())
    await settle()
    expect(mocks.movejSync).not.toHaveBeenCalled()
    expect(mocks.home).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:controlBar.zeroGravityJointHint'),
      { id: 'solo-joint-zero-gravity' },
    )
  })

  it('refuses Cartesian jog and movel while the arm is faulted', async () => {
    // 逐轴 errs>=8 即使 daemon 的 faulted 位仍是 false 也算故障；state=fault 同理。
    mocks.armState = enabledArm({ errs: [1, 1, 1, 1, 1, 1, 8], faulted: false, state: 'ready' })
    const { result, rerender } = await renderSolo()
    const poses = controlTcpPose()

    act(() => result.current.onJogPress('Z+'))
    await settle()
    expect(poses).toHaveLength(0)
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.faultHint'),
      { id: 'solo-cart-fault' },
    )

    mocks.toastWarning.mockClear()
    mocks.armState = enabledArm({ state: 'fault', faulted: true })
    act(() => rerender())
    act(() => result.current.onJogPress('Z+'))
    await settle()
    expect(poses).toHaveLength(0)
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.faultHint'),
      { id: 'solo-cart-fault' },
    )

    mocks.toastWarning.mockClear()
    await act(async () => {
      await result.current.movelTarget([0.3, 0, 0.4], [0, 0, 0])
    })
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.faultHint'),
      { id: 'solo-cart-fault' },
    )
  })

  it('blocks Cartesian jog as soon as zero gravity is requested, before the broadcast confirms', async () => {
    const { result } = await renderSolo()
    const poses = controlTcpPose()

    act(() => result.current.toggleZeroGravity())
    act(() => result.current.onJogPress('X+'))
    await settle()

    expect(poses).toHaveLength(0)
    expect(mocks.movel).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:cartesian.zeroGravityHint'),
      { id: 'solo-cart-zero-gravity' },
    )
  })

  it('stops the continuous jog if the arm enters zero gravity while held', async () => {
    const { result, rerender } = await renderSolo()
    const poses = controlTcpPose()
    const movels = controlMovel()

    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(POSE)
    await settle()
    movels[0].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)

    // 在途段期间广播变成零重力：这一段落地后不得再拉下一段。
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    act(() => rerender())
    movels[1].resolve({ ok: true, settled: true })
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
  })

  it('clears the previous jog failure once a later segment succeeds', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = await renderSolo()
    const poses = controlTcpPose()

    // 第一段失败：保持按住才会被 reportError 认领（松开后的失败只是取消，不报错）。
    mocks.movel
      .mockReset()
      .mockRejectedValueOnce(new Error('收到 0x4E (笛卡尔规划应答) 但队列为空'))
    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(POSE)
    await settle()

    expect(mocks.movel).toHaveBeenCalledTimes(1)
    // 红框停在故障灯旁边：这里说的是**那一段**的失败，不是臂现在还坏着。
    expect(result.current.faultReason).toContain('笛卡尔点动失败')
    expect(result.current.faultReason).toContain('0x4E')

    // 第二段成功 = 规划链路恢复了。上一条错误必须随之消失，而不是等操作员去按
    // 「清除故障」——那颗按钮清的是驱动器锁存位，跟这条命令错误无关。
    mocks.movel.mockReset().mockResolvedValue(null)
    act(() => {
      result.current.onJogPress('X+')
      result.current.onJogRelease()
    })
    poses[1].resolve(POSE)
    await settle()

    expect(mocks.movel).toHaveBeenCalledTimes(1)
    expect(result.current.faultReason).toBeNull()
    consoleError.mockRestore()
  })

  it('does not let an obsolete segment success mask a newer jog failure', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = await renderSolo()
    const poses = controlTcpPose()
    const movels = controlMovel()

    // 上一代点动的一段还在途（例如一条较长的直线）。
    act(() => result.current.onJogPress('X+'))
    poses[0].resolve(POSE)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(1)

    // 操作员改按新一代：它这一段被拒，红框记的是新一代的失败。
    mocks.movel.mockRejectedValueOnce(new Error('新一次点动被拒'))
    act(() => result.current.onJogPress('X+'))
    poses[1].resolve(POSE)
    await settle()
    expect(mocks.movel).toHaveBeenCalledTimes(2)
    expect(result.current.faultReason).toContain('新一次点动被拒')

    // 上一代那一段这时才成功返回。它属于已作废的链路，不能抹掉新一代的失败。
    movels[0].resolve(null)
    await settle()
    expect(result.current.faultReason).toContain('新一次点动被拒')
    consoleError.mockRestore()
  })
})

describe('useSoloState joint dispatch', () => {
  it('refuses joint dispatch and jog while a trajectory recording is active', async () => {
    setRecordingActive(true)
    const { result } = await renderSolo()
    act(() => result.current.dispatchJoint(0, 60))
    act(() => result.current.dispatchJoints([60, 50, 50, 50, 50, 50, 50]))
    act(() => result.current.startJointJog(0, 1))
    await settle()

    expect(mocks.movej).not.toHaveBeenCalled()
    expect(mocks.jointJogStart).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      i18n.t('solo:trajectory.motionLockedRecording'),
      { id: 'solo-motion-locked' },
    )
  })

  it('dispatches the full pose the operator currently sees, not a captured snapshot', async () => {
    mocks.armState = enabledArm({ q: [-0.8, -0.4, 0, 0.2, 0.4, 0.6, 0.8] })
    const { result, rerender } = await renderSolo()
    // 广播把 [-1,1] 映射成滑条百分比：10/30/50/60/70/80/90。
    expectJointPct(result, [10, 30, 50, 60, 70, 80, 90])

    // 广播继续在动（操作员眼前的姿态也在变）。下发时其余轴必须取"当前"这一组，
    // 而不是闭包创建那一刻、更不是 seed 初值。
    mocks.armState = enabledArm({ q: [-0.6, -0.2, 0.2, 0.4, 0.6, 0.8, 0.9] })
    act(() => rerender())
    expectJointPct(result, [20, 40, 60, 70, 80, 90, 95])

    act(() => result.current.dispatchJoint(0, 60))
    await settle()

    expect(mocks.movej).toHaveBeenCalledTimes(1)
    const [target] = mocks.movej.mock.calls[0]
    // 只改 J1=60%，其余保持操作员当前看到的姿态：20/40/60/70/80/90/95%。
    expect(target).toHaveLength(7)
    const expected = [60, 40, 60, 70, 80, 90, 95].map((pct) => (pct / 100) * 2 - 1)
    target.forEach((v: number, i: number) => expect(v).toBeCloseTo(expected[i], 10))
  })

  it('sends the pose the operator synced for a movel, not the built-in fallback pose', async () => {
    const { result } = await renderSolo()

    // 操作员在笛卡尔面板里同步到当前 TCP 位姿后点「发送」：下发的必须是调用方给的那组
    // 坐标。若哪天改成读闭包里的 s.cart 兜底初值，发出去的就是开机默认位姿 —— 操作员
    // 眼前是一回事，机械臂走的是另一回事。
    const target = [0.9, 0.1, 0.2, 0.1, 0.2, 0.3] as [number, number, number, number, number, number]
    await act(async () => {
      await result.current.movelTarget([target[0], target[1], target[2]], [target[3], target[4], target[5]])
    })

    expect(mocks.movel).toHaveBeenCalledTimes(1)
    expect(mocks.movel.mock.calls[0][0]).toEqual(target)
    expect(mocks.toastWarning).not.toHaveBeenCalled()
  })

  // 反馈：“就拽这个条，拽完跳回去了，拽了好几次。过一会才动”——运动中拖 J7，
  // 广播在手臂起步前还报着旧角度，滑条不能因此把刚下发的目标弹回去。
  it('keeps the committed target on the slider until the move lands', async () => {
    const { result, rerender } = await renderSolo()
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])

    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // 广播还在报“手臂没动”的旧角度（这也是运动中拖动的场景）。滑条留在目标上，
    // 但状态卡（测量值）必须继续报真实姿态。
    mocks.armState = enabledArm()
    act(() => rerender())
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])
    expect(result.current.poseJoint[6].v).toBe('0.0000')

    // 落地 = 到位：此时广播已跟上目标，撤掉保持后跟随实测，数值不跳。
    mocks.armState = enabledArm({ q: [0, 0, 0, 0, 0, 0, 0.4] })
    act(() => rerender())
    move.resolve(null)
    await settle()
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])
    expect(result.current.poseJoint[6].v).toBe('0.4000')
  })

  it('returns the slider to the reported position when the move fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = await renderSolo()

    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // 不可达 / 固件拒绝 / 超时：命令 reject，保持必须撤掉，滑条回到实测，
    // 不能让操作员一直看到一条没走到的目标。
    move.reject(new Error('unreachable'))
    await settle()

    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    consoleError.mockRestore()
  })

  it('lets a newer drag own the slider when the older move settles late', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result, rerender } = await renderSolo()

    const first = deferred<unknown>()
    const second = deferred<unknown>()
    mocks.movej
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    act(() => result.current.dispatchJoint(6, 70))
    act(() => result.current.dispatchJoint(6, 80))
    // 滑条连续松手只保留最新目标：第一条在途中，80% 先排队，不抢发第二条。
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 80])

    // 被接管的旧命令晚到的失败不是操作员要的结果：它既不该报错，也不许
    // 把新目标从滑条上清掉。
    // 生产里是 MotionSupersededError（`superseded = true`），按同一个形状造。
    first.reject(Object.assign(new Error('superseded by a newer motion'), { superseded: true }))
    await settle()
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    // 第二条真的带上了最新目标 80%。
    expect(mocks.movej.mock.calls[1][0][6]).toBeCloseTo(0.6, 10)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 80])
    expect(mocks.toastError).not.toHaveBeenCalled()

    // 最新那条落地后才回到实测。
    mocks.armState = enabledArm({ q: [0, 0, 0, 0, 0, 0, 0.6] })
    act(() => rerender())
    second.resolve(null)
    await settle()
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 80])
    consoleError.mockRestore()
  })

  it('drops the held target as soon as the arm is no longer operational', async () => {
    const { result, rerender } = await renderSolo()

    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)
    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // 失能 / 故障 / 急停 / 断线：命令已经不可能按目标落地，立即回到实测。
    mocks.armState = enabledArm({ enabled: false })
    act(() => rerender())
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])
  })

  it('drops the held target when the controller is reset mid-move', async () => {
    const { result } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    act(() => result.current.resetArm())
    expect(mocks.reset).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])

    // 下一个目标必须以实测为基准，不能把 reset 前的 70% 当成其余轴的目标。
    mocks.movej.mockReset().mockResolvedValue(null)
    act(() => result.current.dispatchJoint(0, 60))
    const [target] = mocks.movej.mock.calls[0]
    expect(target).toHaveLength(7)
    expect(target[6]).toBeCloseTo(0, 10)
  })

  it('keeps the in-flight target for an axis that is still travelling', async () => {
    mocks.armState = enabledArm({ q: [-0.8, -0.4, 0, 0.2, 0.4, 0.6, 0.8] })
    const { result, rerender } = await renderSolo()
    const first = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValueOnce(first.promise).mockResolvedValue(null)

    // J1 从 10% 拖到 60%，命令在途；广播还没起步。
    act(() => result.current.dispatchJoint(0, 60))
    mocks.armState = enabledArm({ q: [-0.8, -0.4, 0, 0.2, 0.4, 0.6, 0.8] })
    act(() => rerender())

    // 再拖 J6：J1 仍在动，新目标必须继续把它送到 60%，不能按实测 10% 半路停下。
    act(() => result.current.dispatchJoint(6, 70))
    first.resolve(null)
    await settle()

    const [target] = mocks.movej.mock.calls[1]
    expect(target[0]).toBeCloseTo(0.2, 10)
    expect(target[6]).toBeCloseTo(0.4, 10)
  })

  it('uses the measured value for an axis that has already arrived', async () => {
    mocks.armState = enabledArm({ q: [-0.8, -0.4, 0, 0.2, 0.4, 0.6, 0.8] })
    const { result, rerender } = await renderSolo()
    const first = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValueOnce(first.promise).mockResolvedValue(null)

    act(() => result.current.dispatchJoint(0, 60))
    // 手臂已经到位（实测 59.5%，在 1% 容差内）。再拖 J6 时不能把没走到的 60%
    // 旧目标原样带上 —— 那正是 issue #281 里"只动手腕、整臂大挪"的来源。
    mocks.armState = enabledArm({ q: [0.19, -0.4, 0, 0.2, 0.4, 0.6, 0.8] })
    act(() => rerender())
    act(() => result.current.dispatchJoint(6, 70))
    first.resolve(null)
    await settle()

    const [target] = mocks.movej.mock.calls[1]
    expect(target[0]).toBeCloseTo(0.19, 10)
    expect(target[6]).toBeCloseTo(0.4, 10)
  })

  it('rebuilds a queued target from the measured pose after the in-flight move times out', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result, rerender } = await renderSolo()
    const first = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValueOnce(first.promise).mockResolvedValue(null)

    // 操作员把 J5 拖到 100%（软限位端点）。真机上这条到不了，会耗满 15 s 超时。
    act(() => result.current.dispatchJoint(4, 100))
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expect(mocks.movej.mock.calls[0][0][4]).toBeCloseTo(1, 10)

    // 它还在途时又松了一次 J7：这条目标先排队，不能立刻发第二条。
    act(() => result.current.dispatchJoint(6, 70))
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    // 第一条超时；广播报的是 J5 实际停下的位置（95%，够不到 100% 端点）。
    mocks.armState = enabledArm({ q: [0, 0, 0, 0, 0.9, 0, 0] })
    act(() => rerender())
    first.reject(new Error('MotionTimeoutError: 未到位, 超时 15.0s'))
    await settle()

    expect(mocks.movej).toHaveBeenCalledTimes(2)
    const [target] = mocks.movej.mock.calls[1]
    // 第二条只该动 J7。J5 必须按实测停位重发，不能继承那条到不了的 100% 端点
    // —— 真机上它会让第二条也卡满 15 s（PR #283 的追加真机测试）。
    expect(target[4]).toBeCloseTo(0.9, 10)
    expect(target[6]).toBeCloseTo(0.4, 10)
    consoleError.mockRestore()
  })

  it.each(['save', 'restore', 'speed', 'zero gravity', 'broadcast', 'disabled', 'fault'])(
    'cancels a ready-pose refresh on %s (#363)',
    async (change) => {
      const { result, rerender } = await renderSolo()
      if (change === 'restore') act(() => { expect(result.current.saveReadyPose()).toBeNull() })
      const refresh = deferred<unknown>()
      mocks.getJointParams.mockReturnValueOnce(refresh.promise)
      act(() => { void result.current.homeJoints() })
      expect(mocks.getJointParams).toHaveBeenCalledTimes(2)

      if (change === 'save') act(() => { expect(result.current.saveReadyPose()).toBeNull() })
      if (change === 'restore') act(() => { expect(result.current.restoreDefaultReadyPose()).toBeNull() })
      if (change === 'speed') act(() => result.current.setSpeed(10))
      if (change === 'zero gravity') act(() => result.current.toggleZeroGravity())
      if (change === 'broadcast') mocks.armState = enabledArm({ state: 'zero_gravity' })
      if (change === 'disabled') mocks.armState = enabledArm({ enabled: false })
      if (change === 'fault') mocks.armState = enabledArm({ errs: [1, 1, 1, 1, 1, 1, 8] })
      rerender()
      refresh.resolve(LIMITS)
      await settle()
      expect(mocks.movejSync).not.toHaveBeenCalled()

      if (change === 'speed') {
        await act(async () => { await result.current.homeJoints() })
        expect(mocks.movejSync.mock.calls[0][1]).toBe(0.1)
      }
    },
  )

  it.each(['success', 'failure', 'new drag'])(
    'drops only the old queued slider target while refreshing ready pose (%s)',
    async (outcome) => {
      const { result } = await renderSolo()
      const first = deferred<unknown>()
      const refresh = deferred<unknown>()
      mocks.movej.mockReturnValueOnce(first.promise)
      mocks.getJointParams.mockReturnValueOnce(refresh.promise)
      act(() => result.current.dispatchJoint(0, 60))
      act(() => result.current.dispatchJoint(6, 70))
      act(() => { void result.current.homeJoints() })

      // 读取失败时，第一条仍在途，已撤销的 J7 目标不能继续显示。
      if (outcome === 'failure') {
        refresh.reject(new Error('readback timeout'))
        await settle()
        expect(result.current.motionActive).toBe(true)
        expectJointPct(result, [60, 50, 50, 50, 50, 50, 50])
      }
      if (outcome === 'new drag') act(() => result.current.dispatchJoint(4, 80))
      first.resolve(null)
      await settle()
      expect(mocks.movej).toHaveBeenCalledTimes(outcome === 'new drag' ? 2 : 1)
      if (outcome === 'new drag') expect(mocks.movej.mock.calls[1][0][4]).toBeCloseTo(0.6)
      expect(result.current.motionActive).toBe(false)
      expect(mocks.movejSync).not.toHaveBeenCalled()

      if (outcome !== 'failure') refresh.resolve(LIMITS)
      await settle()
      expect(mocks.movejSync).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0)
    },
  )

  it('drops a queued slider target when Ready Pose is sent explicitly', async () => {
    const { result } = await renderSolo()
    const first = deferred<unknown>()
    const ready = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValueOnce(first.promise)
    mocks.movejSync.mockReset().mockReturnValueOnce(ready.promise)

    // 滑条连松两次：第一条在途，第二条排队。
    act(() => result.current.dispatchJoint(0, 60))
    act(() => result.current.dispatchJoint(6, 70))
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    // 排队期间点 Ready Pose：显式命令是最新目标，排队的滑条目标必须作废，
    // 否则第一条落地后泵会把它发出去，覆盖掉 Ready Pose（PR #283 review）。
    await act(async () => {
      await result.current.homeJoints()
    })
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expect(mocks.movejSync.mock.calls[0][0]).toEqual([0, 0.5, 0, -1, 0, 0.6, 0])
    expectJointPct(result, [50, 75, 50, 0, 50, 80, 50])

    // 第一条接管命令落地后不得再发那条排队的滑条目标。
    first.reject(Object.assign(new Error('superseded by a newer motion'), { superseded: true }))
    await settle()
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 75, 50, 0, 50, 80, 50])

    ready.resolve(null)
    await settle()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('drops a queued slider target when Go Home succeeds from the busy branch', async () => {
    const { result } = await renderSolo()
    const first = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValueOnce(first.promise)
    mocks.movejSync.mockReset().mockResolvedValue(null)

    // 一条滑条命令在途，第二条排队。
    act(() => result.current.dispatchJoint(0, 60))
    act(() => result.current.dispatchJoint(6, 70))
    expect(mocks.movej).toHaveBeenCalledTimes(1)

    // 界面以为还在途，但这条 movej_sync 恰好被接受并成功：回零已经落地，
    // 排队的滑条目标不能再发出去把臂带回滑条位置。
    mocks.motionBusy = true
    act(() => result.current.zeroJoints())
    await settle()
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expect(mocks.movejSync.mock.calls[0][0]).toEqual([0, 0, 0, 0, 0, 0, 0])

    // 在途的滑条命令被回零接管（真实客户端会把它落成 superseded）。
    first.reject(Object.assign(new Error('superseded by a newer motion'), { superseded: true }))
    await settle()
    expect(mocks.movej).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('keeps a newer slider target dragged while Go Home is in flight', async () => {
    const { result } = await renderSolo()
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const home = deferred<unknown>()
    mocks.movej.mockReset()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    mocks.movejSync.mockReset().mockReturnValue(home.promise)

    // 一条滑条命令在途时点 Go Home（busy 分支走同步零位 movej_sync），
    // 这条回零被接受并在途。
    act(() => result.current.dispatchJoint(0, 60))
    mocks.motionBusy = true
    act(() => result.current.zeroJoints())
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)

    // home 在途期间操作员又拖了 J7：supersede movej 绕过运动互斥，被接受。
    act(() => result.current.dispatchJoint(6, 70))
    first.reject(Object.assign(new Error('superseded by a newer motion'), { superseded: true }))
    await settle()
    expect(mocks.movej).toHaveBeenCalledTimes(2)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // 旧 movej 已被接管，home 随后成功落地：更新的滑条目标必须保留，
    // 不能被 home 的成功回调清掉（PR #283 review）。
    home.resolve(null)
    await settle()
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    second.resolve(null)
    await settle()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('holds the ready-pose target until its move lands', async () => {
    mocks.armState = enabledArm({ q: [-0.8, 0, 0, 0, 0, 0, 0] })
    const { result } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movejSync.mockReset().mockReturnValue(move.promise)

    await act(async () => {
      await result.current.homeJoints()
    })

    const [target] = mocks.movejSync.mock.calls[0]
    expect(target).toEqual([0, 0.5, 0, -1, 0, 0.6, 0])
    // J1 实测 10%，就绪姿态目标 50%：滑条显示目标，状态卡仍显示实测。
    expect(result.current.joints[0].pct).toBeCloseTo(50, 6)
    expect(result.current.poseJoint[0].v).toBe('-0.8000')
  })

  it('keeps the current target when Go Home is refused during a move', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    mocks.motionBusy = true
    mocks.movejSync.mockReset().mockRejectedValueOnce(new Error('busy'))
    act(() => result.current.zeroJoints())
    await settle()

    // 同步回零没有 supersede，会被拒；被拒不能把操作员正在走的那个目标抹掉。
    expect(mocks.movejSync).toHaveBeenCalledTimes(1)
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])
    expect(mocks.toastError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('drops the held target when a drive reports a fault without the faulted bit', async () => {
    const { result, rerender } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // 钩子自己的故障灯把 errs>=8 也算故障，即使 daemon 的 faulted 位仍是 false。
    mocks.armState = enabledArm({ errs: [1, 1, 1, 1, 1, 1, 8], faulted: false, state: 'ready' })
    act(() => rerender())
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 50])
  })

  it('keeps the target when the move lands before the next broadcast', async () => {
    const { result } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movej.mockReset().mockReturnValue(move.promise)

    act(() => result.current.dispatchJoint(6, 70))
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])

    // RPC 先返回、20 Hz 广播还没跟上：撤保持的这一帧不许掉回 50%。
    move.resolve(null)
    await settle()
    expectJointPct(result, [50, 50, 50, 50, 50, 50, 70])
  })

  // 3D 角标和顶栏呼吸点共用这个判断：广播 moving，或本客户端有运动指令在途。
  it('reports moving from the broadcast or an in-flight command, even in the sim view', async () => {
    const { result, rerender } = await renderSolo()
    expect(result.current.moving).toBe(false)

    mocks.armState = enabledArm({ state: 'moving' })
    act(() => rerender())
    expect(result.current.moving).toBe(true)

    // 切到仿真只换预览，真机还在动；顶栏也仍在提示，两个指示不能一个亮一个灭。
    act(() => result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick())
    expect(result.current.moving).toBe(true)

    // 广播还没翻到 moving 的那一下，命令在途也算。
    mocks.armState = enabledArm({ state: 'ready' })
    mocks.motionBusy = true
    act(() => rerender())
    expect(result.current.moving).toBe(true)

    mocks.motionBusy = false
    act(() => rerender())
    expect(result.current.moving).toBe(false)
  })

  it('marks motion active while a joint target is in flight', async () => {
    const { result } = await renderSolo()
    const move = deferred<unknown>()
    mocks.movejSync.mockReturnValueOnce(move.promise)
    expect(result.current.motionActive).toBe(false)

    await act(async () => {
      await result.current.homeJoints()
    })
    // 广播还是 ready、client motionBusy 也未置位：在途关节目标本身就算有运动。
    expect(result.current.motionActive).toBe(true)

    move.resolve(null)
    await settle()
    expect(result.current.motionActive).toBe(false)
  })
})

describe('useSoloState zero-gravity toggle', () => {
  it('enters zero gravity on the first press and leaves it on the second', async () => {
    const { result, rerender } = await renderSolo()
    expect(result.current.zeroGravity).toBe(false)

    act(() => result.current.toggleZeroGravity())
    expect(result.current.zeroGravity).toBe(true)
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
    expect(mocks.zeroGStop).not.toHaveBeenCalled()

    // 广播追上意图（固件进入 zero_gravity）后再按第二下：同一颗按钮必须退出零重力，
    // 而不是再发一条 zero_g_start。
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    act(() => rerender())
    act(() => result.current.toggleZeroGravity())

    expect(result.current.zeroGravity).toBe(false)
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
    expect(mocks.zeroGStop).toHaveBeenCalledTimes(1)
  })
})

describe('useSoloState enterZeroGravity', () => {
  it('enters zero gravity, shows the optimistic intent and resolves true', async () => {
    const pending = deferred<null>()
    mocks.zeroGStart.mockImplementationOnce(() => pending.promise)
    const { result } = await renderSolo()
    expect(result.current.zeroGravity).toBe(false)

    let request!: Promise<boolean>
    act(() => {
      request = result.current.enterZeroGravity()
    })
    expect(result.current.zeroGravity).toBe(true)
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(null)
      await expect(request).resolves.toBe(true)
    })
  })

  it('is idempotent when the broadcast already reports zero gravity', async () => {
    const { result, rerender } = await renderSolo()
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    act(() => rerender())

    await act(async () => {
      await expect(result.current.enterZeroGravity()).resolves.toBe(true)
    })
    expect(mocks.zeroGStart).not.toHaveBeenCalled()
  })

  it('reuses an in-flight entry and does not send a second zero_g_start', async () => {
    const pending = deferred<null>()
    mocks.zeroGStart.mockImplementationOnce(() => pending.promise)
    const { result } = await renderSolo()

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    act(() => {
      first = result.current.enterZeroGravity()
      second = result.current.enterZeroGravity()
    })
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)

    await act(async () => {
      pending.resolve(null)
      await expect(first).resolves.toBe(true)
    })
    // 广播还没翻过来，但意图仍是零重力：再次调用直接成功，不再发命令。
    await act(async () => {
      await expect(result.current.enterZeroGravity()).resolves.toBe(true)
    })
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
  })

  it('clears the intent, reports the error and returns false on rejection', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.zeroGStart.mockRejectedValueOnce(new Error('zero-g refused'))
    const { result } = await renderSolo()

    let request!: Promise<boolean>
    act(() => {
      request = result.current.enterZeroGravity()
    })
    expect(result.current.zeroGravity).toBe(true)

    await act(async () => {
      await expect(request).resolves.toBe(false)
    })
    expect(result.current.zeroGravity).toBe(false)
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    expect(mocks.toastError.mock.calls[0][0]).toContain(
      i18n.t('solo:ops.enterZeroGravity'),
    )
    expect(mocks.toastError.mock.calls[0][0]).toContain('zero-g refused')
    errorSpy.mockRestore()
  })

  it('returns false without hardware calls in simulation or when disconnected', async () => {
    const sim = await renderSolo()
    act(() => sim.result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick())
    await act(async () => {
      await expect(sim.result.current.enterZeroGravity()).resolves.toBe(false)
    })
    expect(mocks.zeroGStart).not.toHaveBeenCalled()
    sim.unmount()

    mocks.status = 'disconnected'
    const offline = await renderSolo()
    await act(async () => {
      await expect(offline.result.current.enterZeroGravity()).resolves.toBe(false)
    })
    expect(mocks.zeroGStart).not.toHaveBeenCalled()
  })
})

describe('useSoloState exitZeroGravity', () => {
  it('exits zero gravity, shows the optimistic intent and resolves true', async () => {
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    const pending = deferred<null>()
    mocks.zeroGStop.mockImplementationOnce(() => pending.promise)
    const { result } = await renderSolo()
    expect(result.current.zeroGravity).toBe(true)

    let request!: Promise<boolean>
    act(() => {
      request = result.current.exitZeroGravity()
    })
    expect(result.current.zeroGravity).toBe(false)
    expect(mocks.zeroGStop).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(null)
      await expect(request).resolves.toBe(true)
    })
  })

  it('is idempotent when the broadcast already reports position mode', async () => {
    const { result } = await renderSolo()
    expect(result.current.zeroGravity).toBe(false)

    await act(async () => {
      await expect(result.current.exitZeroGravity()).resolves.toBe(true)
    })
    expect(mocks.zeroGStop).not.toHaveBeenCalled()
  })

  it('reuses an in-flight exit and does not send a second zero_g_stop', async () => {
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    const pending = deferred<null>()
    mocks.zeroGStop.mockImplementationOnce(() => pending.promise)
    const { result } = await renderSolo()

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    act(() => {
      first = result.current.exitZeroGravity()
      second = result.current.exitZeroGravity()
    })
    expect(mocks.zeroGStop).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)

    await act(async () => {
      pending.resolve(null)
      await expect(first).resolves.toBe(true)
    })
    // 广播还没翻过来，但意图仍是位置：再次调用直接成功，不再发命令。
    await act(async () => {
      await expect(result.current.exitZeroGravity()).resolves.toBe(true)
    })
    expect(mocks.zeroGStop).toHaveBeenCalledTimes(1)
  })

  it('clears the intent, reports the error and returns false on rejection', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    mocks.zeroGStop.mockRejectedValueOnce(new Error('zero-g stop refused'))
    const { result } = await renderSolo()

    let request!: Promise<boolean>
    act(() => {
      request = result.current.exitZeroGravity()
    })
    expect(result.current.zeroGravity).toBe(false)

    await act(async () => {
      await expect(request).resolves.toBe(false)
    })
    expect(result.current.zeroGravity).toBe(true)
    expect(mocks.zeroGStop).toHaveBeenCalledTimes(1)
    expect(mocks.toastError).toHaveBeenCalledTimes(1)
    expect(mocks.toastError.mock.calls[0][0]).toContain(
      i18n.t('solo:ops.exitZeroGravity'),
    )
    expect(mocks.toastError.mock.calls[0][0]).toContain('zero-g stop refused')
    errorSpy.mockRestore()
  })

  it('returns false without hardware calls in simulation or when disconnected', async () => {
    const sim = await renderSolo()
    act(() => sim.result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick())
    await act(async () => {
      await expect(sim.result.current.exitZeroGravity()).resolves.toBe(false)
    })
    expect(mocks.zeroGStop).not.toHaveBeenCalled()
    sim.unmount()

    mocks.status = 'disconnected'
    const offline = await renderSolo()
    await act(async () => {
      await expect(offline.result.current.exitZeroGravity()).resolves.toBe(false)
    })
    expect(mocks.zeroGStop).not.toHaveBeenCalled()
  })
})

describe('useSoloState mode-intent reconciliation', () => {
  it('clears the optimistic intent once the broadcast confirms it', async () => {
    const { result, rerender } = await renderSolo()
    expect(result.current.viewBadge).toBe('位置 · 实机')

    act(() => result.current.toggleZeroGravity())
    // 指令在途时先按意图显示（广播还是"位置"）。
    expect(result.current.viewBadge).toBe('零重力 · 实机')
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)

    // 广播追上意图：进入零重力。
    mocks.armState = enabledArm({ state: 'zero_gravity' })
    act(() => rerender())
    // 再让广播回到"位置"：意图若已对账清除，显示就跟随广播；否则会残留"零重力"。
    mocks.armState = enabledArm({ state: 'ready' })
    act(() => rerender())
    expect(result.current.viewBadge).toBe('位置 · 实机')

    // 对账只是清掉乐观显示，不得把操作员的意图再镜像成一条真机命令。
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
    expect(mocks.zeroGStop).not.toHaveBeenCalled()
  })

  it('drops the optimistic intent when the broadcast never confirms it', async () => {
    const { result } = await renderSolo()

    act(() => result.current.toggleZeroGravity())
    expect(result.current.viewBadge).toBe('零重力 · 实机')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MODE_INTENT_TIMEOUT_MS - 1)
    })
    // 超时前一直保留乐观显示。
    expect(result.current.viewBadge).toBe('零重力 · 实机')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 超时仍未确认：放弃乐观显示，回到广播的真实状态。
    expect(result.current.viewBadge).toBe('位置 · 实机')
    expect(mocks.zeroGStart).toHaveBeenCalledTimes(1)
  })

  it('keeps a mode switch local in simulation instead of sending a zero-g command', async () => {
    const { result } = await renderSolo()

    // 仿真模式是纯前端 dry-run：按零重力只改本地显示，不能真去动机械臂。
    act(() => result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick())
    act(() => result.current.toggleZeroGravity())

    expect(result.current.zeroGravity).toBe(true)
    expect(mocks.zeroGStart).not.toHaveBeenCalled()
    expect(mocks.zeroGStop).not.toHaveBeenCalled()
  })
})

describe('joint hold-to-jog', () => {
  it('starts the daemon joint-follow jog at the 10% cap and stops on release', async () => {
    const { result } = await renderSolo()
    mocks.jointJogStart.mockClear()
    mocks.jointJogStop.mockClear()

    act(() => result.current.startJointJog(0, 1))

    expect(mocks.jointJogStart).toHaveBeenCalledTimes(1)
    expect(mocks.jointJogStart).toHaveBeenCalledWith(0, 1, 0.1)
    expect(mocks.movej).not.toHaveBeenCalled()

    act(() => result.current.stopJointJog())
    expect(mocks.jointJogStop).toHaveBeenCalledTimes(1)
  })

  it('never exceeds the global speed when the slider is lower than 10%', async () => {
    const { result } = await renderSolo()
    act(() => result.current.setSpeed(5))
    mocks.jointJogStart.mockClear()

    act(() => result.current.startJointJog(0, 1))

    expect(mocks.jointJogStart).toHaveBeenCalledWith(0, 1, 0.05)
    act(() => result.current.stopJointJog())
  })

  it('does not send a motion when the arm is not enabled', async () => {
    mocks.armState = enabledArm({ enabled: false, state: 'disabled' })
    const { result } = await renderSolo()
    mocks.jointJogStart.mockClear()

    act(() => result.current.startJointJog(0, 1))

    expect(mocks.jointJogStart).not.toHaveBeenCalled()
    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.stringContaining('使能'),
      { id: 'solo-not-enabled' },
    )
  })

  it('reports a rejected jog start for the joint row', async () => {
    mocks.jointJogStart.mockRejectedValueOnce(new Error('boom'))
    const { result } = await renderSolo()

    await act(async () => {
      result.current.startJointJog(2, -1)
    })

    expect(mocks.toastError).toHaveBeenCalled()
  })

  it('moves the virtual pose in simulation without sending a command', async () => {
    const { result } = await renderSolo()
    act(() => result.current.viewTabs.find((tab) => tab.key === 'sim')!.onClick())
    mocks.jointJogStart.mockClear()

    act(() => result.current.startJointJog(0, 1))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    act(() => result.current.stopJointJog())

    expect(mocks.jointJogStart).not.toHaveBeenCalled()
    expect(result.current.joints[0].pct).toBeGreaterThan(50)
  })
})
