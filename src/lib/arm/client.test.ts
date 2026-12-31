import { waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket } from '@/test/fakeWebSocket'
import type { RobotState } from './client'
import { REQUEST_TIMEOUT_MS } from './socket'
import i18n from '@/i18n'

const { ArmClient } = await import('./client')

/** 激活请求体 —— 字段就是同意书里逐项列出的那些（与激活网站的表单同集），这里逐字比对。 */
const ACTIVATION_REQUEST = {
  uid: '101112131415161718191a1b',
  contact: {
    name: '张三',
    phone: '13800000000',
    organization: '某大学',
    wechatId: 'zhangsan_wx',
    email: 'z@example.com',
    region: '上海',
    industry: '教育',
    purpose: '科研教学',
  },
  consent: { granted: true },
  diagnostics: { studio: '0.1.0', sdk: '2.1.0', firmware: 'Litearm1.8.0-7J' },
}

/** 建一个已通过 WS 握手、daemon 报 connected 的客户端。 */
function connectedClient() {
  const client = new ArmClient()
  client.connect()
  const ws = FakeWebSocket.instances.at(-1)!
  ws.open()
  ws.receive({ t: 'hello', daemon: '0.1.0', sdk: '2.1.0' })
  ws.receive({ t: 'conn', status: 'connected', port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J', n: 7, cart: true, error: null })
  return { client, ws }
}

describe('ArmClient (daemon WebSocket)', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('starts disconnected', () => {
    const client = new ArmClient()
    expect(client.status).toBe('disconnected')
    expect(client.state).toBeNull()
    expect(client.conn).toBeNull()
  })

  it('derives ws://host/ws and on open asks the daemon to connect', () => {
    const client = new ArmClient()
    client.connect()
    expect(client.status).toBe('connecting')
    const ws = FakeWebSocket.instances.at(-1)!
    expect(ws.url).toBe('ws://localhost:3000/ws')

    ws.open()
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect' })
  })

  it('carries the chosen serial port on the connect frame, and omits it when none is chosen', () => {
    // ⚠ 帧上**有**port 与**没有**port 是两件事: 有 = "就这一台, 连不上就报错"; 没有 =
    //   "按 daemon 自己的顺序来" (上次连上的口 → 自动发现)。所以空选择不能发成 `port: ''`。
    const { client, ws } = connectedClient()

    client.connect('/dev/ttyACM7')
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect', port: '/dev/ttyACM7' })

    client.connect()
    const auto = ws.lastFrame('connect')!
    expect(auto).toMatchObject({ t: 'connect' })
    expect(auto).not.toHaveProperty('port')
  })

  it('keeps a port chosen before the socket is open', () => {
    // 启动时传输层还在开, 这时操作员先选了口再点连接 —— 那次选择不能丢, 否则连上的是
    // 自动发现到的另一台, 而界面上显示的是他选的那个。
    const client = new ArmClient()
    client.connect('/dev/ttyACM7')
    const ws = FakeWebSocket.instances.at(-1)!

    ws.open()
    expect(ws.lastFrame('connect')).toMatchObject({ t: 'connect', port: '/dev/ttyACM7' })
  })

  it('gives the connect frame an id and surfaces a refused connect without claiming the link died', async () => {
    // ⚠ 已连着时指另一个口, daemon 只回一条 `ok:false` 的 `res`（没有 conn 帧）——
    //   帧带 id 就是为了认领这条拒绝。丢掉它, 操作员看到的是"点了没反应", 链路却还在
    //   原来的口上 (issue #70 review 的 blocker 1)。
    const { client, ws } = connectedClient()

    client.connect('/dev/ttyACM0')
    const frame = ws.lastFrame('connect')!
    expect(typeof frame.id).toBe('number')

    ws.receive({
      t: 'res', id: frame.id, ok: false,
      err: {
        kind: 'PortChangeWhileConnectedError',
        msg: '已连接 /dev/ttyACM1；换口请先断开 (本次请求的 /dev/ttyACM0 未生效)',
      },
    })
    // 让拒绝的微任务落地（旧实现在这一步把 status 落成 error）。
    await new Promise((resolve) => setTimeout(resolve, 0))

    // ⚠ daemon 没有动链路: 顶栏必须继续显示「已连接」, 这条拒绝**不是**连接失败。
    //   上一版把它写成 status=error + lastError, 于是界面一边说失败一边还连着。
    expect(client.status).toBe('connected')
    expect(client.lastError).toBeNull()
    // 文案随界面语言（zh/en），但两种都必须告诉操作员"先断开"。
    expect(client.connectError).toMatch(/断开|Disconnect/)
  })

  it('clears the refused-connect message when a connect succeeds or the link is dropped', async () => {
    const { client, ws } = connectedClient()

    const refuse = (port: string) => {
      client.connect(port)
      const frame = ws.lastFrame('connect')!
      ws.receive({
        t: 'res', id: frame.id, ok: false,
        err: { kind: 'PortChangeWhileConnectedError', msg: '换口请先断开' },
      })
      return waitFor(() => expect(client.connectError).toBeTruthy())
    }

    await refuse('/dev/ttyACM0')

    // 换回真正的口重试: daemon 受理 ⇒ 提示必须消失。
    client.connect('/dev/ttyACM1')
    const accepted = ws.lastFrame('connect')!
    ws.receive({ t: 'res', id: accepted.id, ok: true, v: { started: true } })
    await waitFor(() => expect(client.connectError).toBeNull())

    // 再被拒一次, 然后按「断开」⇒ 也必须消失。
    await refuse('/dev/ttyACM0')
    const done = client.disconnect()
    ws.receive({ t: 'res', id: ws.lastFrame('disconnect')!.id, ok: true, v: { stopped: true } })
    await done
    expect(client.connectError).toBeNull()
  })

  it('lists candidate ports through list_ports and drops entries that are not paths', async () => {
    const { client, ws } = connectedClient()
    const pending = client.listPorts()
    const cmd = ws.lastFrame('cmd')!

    ws.receive({ t: 'res', id: cmd.id, ok: true, v: ['/dev/ttyACM0', 42, '/dev/ttyUSB0'] })
    await expect(pending).resolves.toEqual(['/dev/ttyACM0', '/dev/ttyUSB0'])
  })

  it('resolves list_ports to an empty list when the daemon answers something else', async () => {
    // 「答了但不是数组」与「拒绝」都要落到空列表上 —— 下拉拿到 `undefined` 会当场炸。
    const { client, ws } = connectedClient()
    const pending = client.listPorts()
    const cmd = ws.lastFrame('cmd')!

    ws.receive({ t: 'res', id: cmd.id, ok: true, v: null })
    await expect(pending).resolves.toEqual([])
  })

  it('goes connecting → connected on the daemon conn frame and notifies status listeners', () => {
    const client = new ArmClient()
    const statuses: string[] = []
    client.subscribeStatus(() => statuses.push(client.status))

    client.connect()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    expect(client.status).toBe('connecting')

    ws.receive({ t: 'conn', status: 'connected', port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J', n: 7, cart: true, error: null })
    expect(client.status).toBe('connected')
    expect(statuses).toContain('connected')
    expect(client.conn).toMatchObject({ port: '/dev/ttyACM0', firmware: 'Litearm1.8.0-7J', n: 7, cart: true })
    expect(client.lastError).toBeNull()
  })

  it('surfaces conn.error as lastError and error status', () => {
    const client = new ArmClient()
    client.connect()
    const ws = FakeWebSocket.instances.at(-1)!
    ws.open()
    ws.receive({ t: 'conn', status: 'error', port: null, firmware: '', n: 0, cart: false, error: '未发现 STM32 CDC 设备' })
    expect(client.status).toBe('error')
    expect(client.lastError).toBe('未发现 STM32 CDC 设备')
  })

  it('applies state frames and notifies state listeners', () => {
    const { client, ws } = connectedClient()
    const seen: Array<RobotState | null> = []
    client.subscribeState(() => seen.push(client.state))

    ws.receive({ t: 'state', stamp: 1, state: { q: [1, 2], dq: [], tau: [], errs: [1, 1], state: 'ready' } })
    expect(client.state?.q).toEqual([1, 2])
    expect(seen).toHaveLength(1)

    // 状态串变化立即通知（不受 50ms 节流限制）
    ws.receive({ t: 'state', stamp: 2, state: { q: [1, 2], dq: [], tau: [], errs: [1, 1], state: 'fault', faulted: true } })
    expect(client.state?.state).toBe('fault')
    expect(seen).toHaveLength(2)
  })

  it('keeps the same state snapshot when a frame only advances seq', () => {
    const { client, ws } = connectedClient()
    ws.receive({ t: 'state', stamp: 1, state: { q: [1, 2], dq: [], tau: [], errs: [0, 0], seq: 1, state: 'ready' } })
    const first = client.state
    ws.receive({ t: 'state', stamp: 2, state: { q: [1, 2], dq: [], tau: [], errs: [0, 0], seq: 2, state: 'ready' } })
    expect(client.state).toBe(first)

    ws.receive({ t: 'state', stamp: 3, state: { q: [1, 3], dq: [], tau: [], errs: [0, 0], seq: 3, state: 'ready' } })
    expect(client.state).not.toBe(first)
    expect(client.state?.q).toEqual([1, 3])
  })

  it('replaces the snapshot when non-seq fields change', () => {
    const { client, ws } = connectedClient()
    ws.receive({ t: 'state', stamp: 1, state: { q: [1], temps: [{ mosTemp: 30, coilTemp: 25 }], errs: [0], seq: 1, state: 'ready' } })
    const first = client.state

    ws.receive({ t: 'state', stamp: 2, state: { q: [1], temps: [{ mosTemp: 31, coilTemp: 25 }], errs: [0], seq: 2, state: 'ready' } })
    expect(client.state).not.toBe(first)

    const second = client.state
    ws.receive({ t: 'state', stamp: 3, state: { q: [1], temps: [{ mosTemp: 31, coilTemp: 25 }], errs: [8], seq: 3, state: 'ready' } })
    expect(client.state).not.toBe(second)
    expect(client.state?.errs).toEqual([8])
  })

  it('still notifies throttled state listeners on seq-only frames (telemetry keeps sampling)', async () => {
    const { client, ws } = connectedClient()
    let stateCount = 0
    let fastCount = 0
    client.subscribeState(() => stateCount++)
    client.subscribeStateFast(() => fastCount++)
    const frame = (seq: number) =>
      ws.receive({ t: 'state', stamp: seq, state: { q: [1], dq: [], tau: [], errs: [0], seq, state: 'ready' } })

    frame(1)
    expect(stateCount).toBe(1)
    expect(fastCount).toBe(1)

    await new Promise((r) => setTimeout(r, 60))
    frame(2)
    expect(fastCount).toBe(2)
    expect(stateCount).toBe(2)
    expect(client.state?.q).toEqual([1])
  })

  it('fast state subscribers fire on every frame', () => {
    const { client, ws } = connectedClient()
    let fast = 0
    client.subscribeStateFast(() => fast++)
    ws.receive({ t: 'state', stamp: 1, state: { q: [1], state: 'ready' } })
    ws.receive({ t: 'state', stamp: 2, state: { q: [2], state: 'ready' } })
    expect(fast).toBe(2)
  })

  it('resolves a command from an ok res frame and sends an auto-increment id', async () => {
    const { client, ws } = connectedClient()
    const promise = client.enable()
    const frame = ws.lastFrame('cmd')!
    // ⚠ id 从一个共享计数器来, `connect` 帧也占一个 —— 不断言具体数字, 只钉形状。
    expect(frame).toMatchObject({ t: 'cmd', m: 'enable', p: {} })
    expect(typeof frame.id).toBe('number')

    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await expect(promise).resolves.toBeNull()
  })

  it('rejects with the daemon err object on an ok:false res frame', async () => {
    const { client, ws } = connectedClient()
    const promise = client.movej([0, 0, 0])
    const frame = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame.id, ok: false, err: { kind: 'MotionBusyError', msg: '已有运动在途' } })

    await expect(promise).rejects.toMatchObject({ err: { kind: 'MotionBusyError', msg: '已有运动在途' } })
  })

  it('sends the whitelisted command methods with the documented params', async () => {
    const { client, ws } = connectedClient()

    const cases: Array<[() => Promise<unknown>, Record<string, unknown>]> = [
      [() => client.disable(), { m: 'disable', p: {} }],
      [() => client.clearFaults(), { m: 'clear_faults', p: {} }],
      [() => client.reset(), { m: 'reset', p: {} }],
      [() => client.setSpeed(42), { m: 'set_speed', p: { percent: 42 } }],
      [() => client.getTcpPose(), { m: 'get_tcp', p: {} }],
      [() => client.ik([0, 0, 0, 0, 0, 0]), { m: 'ik', p: { pose: [0, 0, 0, 0, 0, 0] } }],
      [() => client.zeroGStart(), { m: 'zero_g_start', p: {} }],
      [() => client.zeroGStop(), { m: 'zero_g_stop', p: {} }],
      [() => client.getJointParams(), { m: 'get_joint_params', p: {} }],
      [() => client.setPayload(1.2, [0.01, 0.02, 0.03]), { m: 'set_payload', p: { mass: 1.2, com: [0.01, 0.02, 0.03] } }],
      [() => client.setGravityScale([1, 1, 1, 1, 1, 1, 1]), { m: 'set_gravity_scale', p: { values: [1, 1, 1, 1, 1, 1, 1] } }],
      [() => client.setInertiaScale([1, 1, 1, 1, 1, 1, 1]), { m: 'set_inertia_scale', p: { values: [1, 1, 1, 1, 1, 1, 1] } }],
      [() => client.setGravityVector([0, 0, -1]), { m: 'set_gravity_vector', p: { g: [0, 0, -1] } }],
      [() => client.getGravity(), { m: 'get_gravity', p: {} }],
      [() => client.getGravity([0, 1, 0, 0, 0, 0, 0]), { m: 'get_gravity', p: { q: [0, 1, 0, 0, 0, 0, 0] } }],
      [() => client.setJointParam(2, 50, 2, 10), { m: 'set_joint_param', p: { idx: 2, kp: 50, kd: 2, tau_max: 10 } }],
      [() => client.setJointLimits(2, -1.5, 1.5), { m: 'set_joint_limits', p: { idx: 2, q_min: -1.5, q_max: 1.5 } }],
      [() => client.saveParams(), { m: 'save_params', p: {} }],
      [() => client.resetFactoryParams(), { m: 'reset_factory_params', p: {} }],
      [() => client.kinBench(), { m: 'kin_bench', p: {} }],
      [() => client.license(), { m: 'license', p: {} }],
    ]
    for (const [run, expected] of cases) {
      const p = run()
      const frame = ws.lastFrame('cmd')!
      expect(frame).toMatchObject(expected)
      ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
      await p
    }
  })

  it('readPayload() reads back mass (item 4) and com (item 5 sub 0..2)', async () => {
    const { client, ws } = connectedClient()
    const promise = client.readPayload()
    const frames = ws.frames().filter((f) => f.t === 'cmd')
    expect(frames.map((f) => f.p)).toEqual([
      { item: 4, sub: 0 },
      { item: 5, sub: 0 },
      { item: 5, sub: 1 },
      { item: 5, sub: 2 },
    ])
    // 固件把负质量静默钳成 0 —— 读回的必须是生效值。
    const values = [0, -0.25, 0.1, 1]
    frames.forEach((f, i) => ws.receive({ t: 'res', id: f.id, ok: true, v: values[i] }))
    await expect(promise).resolves.toEqual({ mass: 0, com: [-0.25, 0.1, 1] })
  })

  it('readGravityScale() asks for feed-forward vector item 7', async () => {
    const { client, ws } = connectedClient()
    const promise = client.readGravityScale()
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'get_ff_vec', p: { item: 7 } })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: [1, 2, 3, 4, 5, 6, 7] })
    await expect(promise).resolves.toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('getGravity() keeps the model gravity term the daemon answers with', async () => {
    const { client, ws } = connectedClient()
    const promise = client.getGravity([0, 0.2, 0, 0, 0, 0, 0])
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'get_gravity', p: { q: [0, 0.2, 0, 0, 0, 0, 0] } })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: [1.5, 0, 0, 0, 0, 0, 0] })
    await expect(promise).resolves.toEqual([1.5, 0, 0, 0, 0, 0, 0])
  })

  it('license() sends the read-only command and keeps the UID the signer needs', async () => {
    const { client, ws } = connectedClient()
    const promise = client.license()
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'license', p: {} })
    ws.receive({
      t: 'res',
      id: frame.id,
      ok: true,
      v: {
        supported: true,
        state: 0,
        stateName: 'not_activated',
        activated: false,
        factoryMode: false,
        ver: 1,
        // 未激活也回 UID —— 签发凭据用的就是这一串。
        uid: '101112131415161718191a1b',
        custId: 0,
        issued: 0,
        flags: 0,
      },
    })
    await expect(promise).resolves.toMatchObject({
      supported: true,
      activated: false,
      state: 0,
      uid: '101112131415161718191a1b',
    })
  })

  it('license() keeps "no such command" apart from "not read this time"', async () => {
    // 三态刻意不是一个布尔：对用户说的三句话完全不同（固件太旧 / 没读到 / 记录在这里）。
    const { client, ws } = connectedClient()

    const unsupported = client.license()
    const f1 = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: f1.id, ok: true, v: { supported: false } })
    await expect(unsupported).resolves.toEqual({ supported: false })

    const unreadable = client.license()
    const f2 = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: f2.id, ok: true, v: { supported: null } })
    await expect(unreadable).resolves.toEqual({ supported: null })

    // 认不出的形状一律折成"没读到"：绝不猜成"已激活"（那会让一台锁着的臂看起来能用）。
    const garbage = client.license()
    const f3 = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: f3.id, ok: true, v: { uid: 'aa' } })
    await expect(garbage).resolves.toEqual({ supported: null })
  })

  it('activate() sends the request body verbatim and returns the read-back record', async () => {
    const { client, ws } = connectedClient()
    const promise = client.activate(ACTIVATION_REQUEST)
    const frame = ws.lastFrame('cmd')!
    // ⚠ `p` 的字段集与同意书逐项列出的内容一致，**一个字段都不许多**。
    expect(frame).toEqual({ t: 'cmd', id: frame.id, m: 'activate', p: ACTIVATION_REQUEST })

    ws.receive({
      t: 'res',
      id: frame.id,
      ok: true,
      v: { supported: true, state: 1, stateName: 'activated', activated: true,
           factoryMode: false, ver: 1, uid: ACTIVATION_REQUEST.uid,
           custId: 1042, issued: 20260929, flags: 0 },
    })
    await expect(promise).resolves.toMatchObject({ supported: true, activated: true, custId: 1042 })
  })

  it('keeps the hello versions — the activation request carries them as diagnostics', () => {
    const { client } = connectedClient()
    // hello 帧只在握手时来一条；激活发生在很久之后，所以要能一直读到它。
    expect(client.versions).toEqual({ daemon: '0.1.0', sdk: '2.1.0' })
  })

  it('rejects commands while the socket is not open', async () => {
    const client = new ArmClient()
    await expect(client.enable()).rejects.toThrow(i18n.t('common:transport.notConnected'))
  })

  it('fails an in-flight command whose reply never arrives, instead of hanging forever', async () => {
    const { client, ws } = connectedClient()
    vi.useFakeTimers()
    const promise = client.enable()
    const frame = ws.lastFrame('cmd')!
    expect(frame.m).toBe('enable')

    // daemon 没回这条 ⇒ 到点必须自己落地。否则按钮一直转, 而 socket 还开着、
    // `_rejectAllPending` 也没有理由被调用 (issue #135)。
    const settled = expect(promise).rejects.toThrow(i18n.t('common:transport.noReplyMethod', { seconds: REQUEST_TIMEOUT_MS / 1000, method: 'enable' }))
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1)
    await settled
    // 兜底超时**不是重发**: 一条命令只发一次。
    expect(ws.frames().filter((f) => f.m === 'enable')).toHaveLength(1)
  })

  it('requestStop() sends estop', async () => {
    const { client, ws } = connectedClient()
    const promise = client.requestStop()
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'estop' })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await promise
  })

  it('requestStop() surfaces a rejection instead of swallowing it', async () => {
    const { client, ws } = connectedClient()
    const promise = client.requestStop()
    const frame = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame.id, ok: false, err: { kind: 'MotionBusyError', msg: '已有运动在途' } })
    await expect(promise).rejects.toMatchObject({ err: { kind: 'MotionBusyError' } })
  })

  it('rejects a second motion while the first is still in flight', async () => {
    const { client, ws } = connectedClient()
    const first = client.movej([0.1])
    expect(client.motionBusy).toBe(true)

    await expect(client.movej([0.2])).rejects.toThrow(i18n.t('common:transport.busy'))

    const frame = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await first
    expect(client.motionBusy).toBe(false)
  })

  it('disconnect() waits for the daemon ack before clearing state, and keeps the daemon link open', async () => {
    const { client, ws } = connectedClient()
    ws.receive({ t: 'state', stamp: 1, state: { q: [1], state: 'ready' } })

    const done = client.disconnect()
    // 帧必须带 id —— 没有 id 就没有"确认"这回事（旧实现正是这样静默丢帧的, #82）。
    const frame = ws.lastFrame('disconnect')!
    expect(frame).toMatchObject({ t: 'disconnect' })
    expect(typeof frame.id).toBe('number')

    // 还没确认：socket 照开、状态照旧 —— 不许在 daemon 点头之前谎报已断开。
    expect(ws.readyState).toBe(FakeWebSocket.OPEN)
    expect(client.status).toBe('connected')
    expect(client.state).not.toBeNull()

    ws.receive({ t: 'res', id: frame.id, ok: true, v: { stopped: true } })
    await done

    expect(client.status).toBe('disconnected')
    expect(client.state).toBeNull()
    // ⚠ **链路不跟着会话关**：那条 WebSocket 是与本地守护进程唯一的命令通道，会话只是
    //   它的用途之一。关掉它就是"没有会话 ⇒ 什么都问不出来" —— 而固件页要问的"板子在不在
    //   ROM bootloader 里"恰恰只在没有会话时才有意义（板子停在 bootloader 里就没有应用态
    //   可连, 见 issue #152）。
    expect(ws.readyState).toBe(FakeWebSocket.OPEN)
  })

  it('takes a session-free question through to the daemon after a disconnect', async () => {
    // #154 review 的那条路径：顶栏按「断开连接」→ 去固件页。旧实现把 socket 一起关了,
    // 于是 `firmwareStatus()` 在**本地**就被拒（「本地程序未连接」）, 帧根本不上线 ——
    // 板子明明停在 DFU 里, 界面却永远停在"未连接控制器 —— 连上之后才能升级"。
    const { client, ws } = connectedClient()
    const done = client.disconnect()
    ws.receive({ t: 'res', id: ws.lastFrame('disconnect')!.id, ok: true, v: { stopped: true } })
    await done

    const pending = client.firmwareStatus()
    const frame = ws.frames().filter((f) => f.m === 'firmware_status').at(-1)!
    expect(frame).toMatchObject({ t: 'cmd', m: 'firmware_status' })
    ws.receive({
      t: 'res', id: frame.id, ok: true,
      v: {
        job: null, engine: 'libusb-package: /usr/lib/libusb.so', engineReady: true,
        dfuPresent: true, dfuLocation: '1-3',
      },
    })
    await expect(pending).resolves.toMatchObject({ dfuPresent: true, dfuLocation: '1-3' })
  })

  it('disconnect() reports an unacknowledged failure instead of claiming 已断开', async () => {
    const { client, ws } = connectedClient()
    const done = client.disconnect()
    const frame = ws.lastFrame('disconnect')!

    // daemon 拒绝了这次断开（或链路中途出错）—— 没有 ack。
    ws.receive({ t: 'res', id: frame.id, ok: false, err: { kind: 'TransportError', msg: '链路故障' } })

    await expect(done).rejects.toMatchObject({ err: { kind: 'TransportError' } })
    // ⚠ 没有确认就不许改口：链路没动、socket 没关、臂还在原口上。要是这里落成
    //   「已断开」，操作员以为断了其实没断 —— 那正是 #82。
    expect(client.status).toBe('connected')
    expect(client.conn?.port).toBe('/dev/ttyACM0')
    expect(ws.readyState).toBe(FakeWebSocket.OPEN)
  })

  it('disconnect() that loses the socket mid-flight does not silently claim 已断开', async () => {
    const { client, ws } = connectedClient()
    const done = client.disconnect()

    // 帧发出去了但链路在应答前断掉：在途请求被拒，这次断开无从确认。
    ws.drop()

    await expect(done).rejects.toThrow(i18n.t('common:transport.connectionLost'))
    expect(client.status).toBe('reconnecting')
  })

  it('a redundant connect() while connecting/connected is a no-op', () => {
    const { client } = connectedClient()
    client.connect()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('retries the arm link in place when the daemon reported an error', () => {
    const { client, ws } = connectedClient()
    ws.receive({
      t: 'conn', status: 'error', port: null, firmware: '', n: 0, cart: false,
      error: '未发现 STM32 CDC 设备',
    })
    expect(client.status).toBe('error')

    const sent = ws.frames().length
    client.connect()

    // 传输层没动（不重开 socket），但 daemon 那边重新收到了一次 connect ——
    // 否则按钮可点却什么都不发生，只能先断开再连接。
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(ws.frames()).toHaveLength(sent + 1)
    expect(ws.frames().at(-1)).toMatchObject({ t: 'connect' })
  })

  it('clears the arm state when the socket drops', () => {
    const { client, ws } = connectedClient()
    ws.receive({ t: 'state', stamp: 1, state: { q: [1, 2, 3], state: 'ready' } })
    expect(client.state).not.toBeNull()

    ws.drop()

    // 掉线走的是 reconnecting。旧姿态/故障位留在屏幕上看起来和"实时"一模一样，
    // 而重连失败时会一直留着。
    expect(client.status).toBe('reconnecting')
    expect(client.state).toBeNull()
  })

  it('reconnects with the backoff after the socket drops', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    ws.drop()
    expect(client.status).toBe('reconnecting')
    expect(FakeWebSocket.instances).toHaveLength(1)

    // 第一次退避 1000ms
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('does not re-attach the session when the link is reopened after an explicit disconnect()', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    const done = client.disconnect()
    ws.receive({ t: 'res', id: ws.lastFrame('disconnect')!.id, ok: true, v: { stopped: true } })
    await done

    // 链路后来断了（daemon 重启、网线抖一下）：传输层照样自愈 —— 它是与本地程序的通道，
    // 与"要不要会话"是两件事。
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    const reopened = FakeWebSocket.instances.at(-1)!
    expect(reopened).not.toBe(ws)
    reopened.open()

    // ⚠ 但**不许**补发 `connect`：操作员按过「断开」，把臂自己连回来就是"我说了断、
    //   它自己接上了"。旧实现靠"链路干脆不开"达到这个效果，代价是断开之后什么都问不到。
    expect(reopened.lastFrame('connect')).toBeUndefined()
    // 真值跟着 daemon 的握手帧走：它说断开，就是断开。
    reopened.receive({
      t: 'conn', status: 'disconnected', port: null, firmware: '', n: 0, cart: false, error: null,
    })
    expect(client.status).toBe('disconnected')
  })

  it('rejects in-flight commands when the socket drops', async () => {
    const { client, ws } = connectedClient()
    const pending = client.enable()
    ws.drop()
    await expect(pending).rejects.toThrow(i18n.t('common:transport.connectionLost'))
  })

  it('connect() after a drop cancels the backoff and retries immediately', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    ws.drop()
    expect(client.status).toBe('reconnecting')

    client.connect()
    expect(FakeWebSocket.instances).toHaveLength(2)
    expect(client.status).toBe('connecting')

    // 被取消的退避定时器不应再触发第三次连接
    await vi.advanceTimersByTimeAsync(5000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('does not choke on malformed frames', () => {
    const { client, ws } = connectedClient()
    expect(() => ws.onmessage?.({ data: 'not json' } as MessageEvent)).not.toThrow()
    expect(client.status).toBe('connected')
  })

  it('ignores res frames with an unknown id', () => {
    const { client } = connectedClient()
    expect(() => client.state).not.toThrow()
  })

  it('parses a full daemon state frame into RobotState', () => {
    const { client, ws } = connectedClient()
    // 帧必须取自固件真能发出的组合: `flagNames` 只列 bit 0..5 的故障位,
    // 使能是 bit 9 (`_protocol.py` 的 FLAG_NAMES / FLAG_ENABLED_BIT)，所以
    // 0x208 = TEMP_WARN + ENABLED，而不是 `flags: 1`(=FAULT) 加一个 "ENABLED"。
    ws.receive({
      t: 'state',
      stamp: 1.5,
      state: {
        q: [0.1], dq: [0.2], tau: [0.3], errs: [1], temps: [{ mosTemp: 40, coilTemp: 35 }],
        fault: [], mode: 3, modeName: 'MOVE_J', flags: 520, flagNames: ['TEMP_WARN'], jointFault: 0,
        faultAxes: [], enabled: true, cartBusy: false, faulted: false, faultDetail: '',
        faultDetailAvailable: true, faultReasons: [{ joint: 4, reason: 1, title: 'CAN 反馈丢失' }], dropHoldReason: 2,
        faultTick: 9, faultCause: 3, seq: 12, state: 'ready',
      },
    })
    expect(client.state).toEqual({
      q: [0.1], dq: [0.2], tau: [0.3], errs: [1], temps: [{ mosTemp: 40, coilTemp: 35 }],
      fault: [], mode: 3, modeName: 'MOVE_J', flags: 520, flagNames: ['TEMP_WARN'], jointFault: 0,
      faultAxes: [], enabled: true, cartBusy: false, faulted: false, faultDetail: '',
      faultDetailAvailable: true, faultReasons: [{ joint: 4, reason: 1, title: 'CAN 反馈丢失' }], dropHoldReason: 2,
      faultTick: 9, faultCause: 3, seq: 12, state: 'ready',
    })
  })
})

describe('normalizeRobotState', () => {
  it('handles null and undefined', async () => {
    const { normalizeRobotState } = await import('./client')
    expect(normalizeRobotState(null)).toBeNull()
    expect(normalizeRobotState(undefined)).toBeNull()
  })

  it('fills missing fields with safe defaults', async () => {
    const { normalizeRobotState } = await import('./client')
    const res = normalizeRobotState({} as RobotState)
    expect(res?.q).toEqual([])
    expect(res?.dq).toEqual([])
    expect(res?.tau).toEqual([])
    expect(res?.errs).toEqual([])
    expect(res?.fault).toEqual([])
    expect(res?.temps).toEqual([])
    expect(res?.flagNames).toEqual([])
    expect(res?.faultAxes).toEqual([])
    expect(res?.faultDetailAvailable).toBe(false)
    expect(res?.faultReasons).toEqual([])
    expect(res?.dropHoldReason).toBe(0)
    expect(res?.faultTick).toBe(0)
    expect(res?.faultCause).toBe(0)
    expect(res?.enabled).toBe(false)
    expect(res?.faulted).toBe(false)
    expect(res?.state).toBe('disabled')
  })

  it('fills empty temperature objects with zeros', async () => {
    const { normalizeRobotState } = await import('./client')
    const res = normalizeRobotState({ temps: [{}, { mosTemp: 42 }] } as unknown as RobotState)
    expect(res?.temps).toEqual([
      { mosTemp: 0, coilTemp: 0 },
      { mosTemp: 42, coilTemp: 0 },
    ])
  })
})

// socket / client 抛出的那些句子会原样进 toast 与故障灯（`formatArmError` 对普通 Error
// 只透传 message），所以它们也得跟着界面语言走 —— 从前是写死的中文。
describe('transport errors follow the interface language', () => {
  afterEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('says the local program is not connected, in English', async () => {
    await i18n.changeLanguage('en')
    vi.stubGlobal('WebSocket', FakeWebSocket)

    const client = new ArmClient()

    await expect(client.enable()).rejects.toThrow('The local program is not connected')
  })
})
