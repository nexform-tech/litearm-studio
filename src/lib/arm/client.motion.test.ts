import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 最小可用的假 WebSocket：测试手动控制 open/message/close。 */
class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  url: string
  readyState = FakeWebSocket.CONNECTING
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  sent: string[] = []

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  // ── 测试助手 ──
  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.({} as Event)
  }

  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent)
  }

  drop() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({} as CloseEvent)
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
  }

  lastFrame(m?: string): Record<string, unknown> | undefined {
    const frames = this.frames()
    for (let i = frames.length - 1; i >= 0; i--) {
      if (!m || frames[i].t === m) return frames[i]
    }
    return undefined
  }
}

const { ArmClient, isMotionSuperseded } = await import('./client')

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

/**
 * 运动互斥的**释放**路径与两条未断言的节流/退避行为。
 *
 * client.test.ts 只钉住成功时释放互斥；这里的价值在于失败路径：`_guardMotion` 的
 * `finally`、掉线与 `disconnect()` 都必须把 `motionBusy` 放回 false，否则一次失败
 * 就会让 UI 永久拒绝之后的每一条运动指令。
 */
describe('ArmClient motion mutex and notify throttle', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('releases the motion mutex when the daemon discards the motion', async () => {
    const { client, ws } = connectedClient()
    const discarded = client.movej([0.1])
    expect(client.motionBusy).toBe(true)

    const frame = ws.lastFrame('cmd')!
    ws.receive({ t: 'res', id: frame.id, ok: false, err: { kind: 'MotionBusyError', msg: '已有运动在途' } })
    await expect(discarded).rejects.toThrow()

    // ok:false 走的是 throw 路径，不是 resolve：互斥必须在 finally 里释放，否则
    // 下一条运动会被本地的"正在运动"直接挡掉，UI 从此拒绝一切指令。
    expect(client.motionBusy).toBe(false)

    // 放行后必须真的能再下发一条，而不是只把标志位改回 false。
    const next = client.movej([0.2])
    expect(client.motionBusy).toBe(true)
    const nextFrame = ws.lastFrame('cmd')!
    expect(nextFrame).toMatchObject({ m: 'movej', p: { q: [0.2] } })
    ws.receive({ t: 'res', id: nextFrame.id, ok: true, v: null })
    await next
    expect(client.motionBusy).toBe(false)
  })

  it('sends movej_sync and releases the mutex on its reply', async () => {
    const { client, ws } = connectedClient()
    const inFlight = client.movejSync([0.1, 0, 0, 0, 0, 0, 0], 0.1)
    expect(client.motionBusy).toBe(true)

    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({
      m: 'movej_sync',
      p: { q: [0.1, 0, 0, 0, 0, 0, 0], speed: 0.1 },
    })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await inFlight
    expect(client.motionBusy).toBe(false)
  })

  it('lets a superseding movej_sync carry the takeover flag', async () => {
    const { client, ws } = connectedClient()
    const inFlight = client.movejSync([0.2], 0.4, { supersede: true })
    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({
      m: 'movej_sync',
      p: { q: [0.2], speed: 0.4, supersede: true },
    })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await inFlight
  })

  it('sends move_path with the pose list and releases the mutex on its reply', async () => {
    const { client, ws } = connectedClient()
    const poses = [
      [0.3, 0, 0.4, 3.1416, 0, 0],
      [0.31, 0, 0.4, 3.1416, 0, 0],
    ] as [number, number, number, number, number, number][]
    const inFlight = client.movePath(poses, 0.3)
    expect(client.motionBusy).toBe(true)

    const frame = ws.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'move_path', p: { poses, speed: 0.3 } })
    ws.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await inFlight
    expect(client.motionBusy).toBe(false)
  })

  it('releases the motion mutex when the socket drops mid-motion', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    const inFlight = client.movel([0, 0, 0, 0, 0, 0])
    expect(client.motionBusy).toBe(true)

    ws.drop()

    // 传输层一动，在途运动就作废：不释放的话，重连回来后 UI 仍会拒绝下一条运动。
    expect(client.status).toBe('reconnecting')
    expect(client.motionBusy).toBe(false)
    await expect(inFlight).rejects.toThrow()

    // 退避后重连，下一条运动必须发得出去，而不是被"正在运动"拦下。
    await vi.advanceTimersByTimeAsync(1000)
    const ws2 = FakeWebSocket.instances.at(-1)!
    ws2.open()
    ws2.receive({ t: 'conn', status: 'connected', port: null, firmware: '', n: 7, cart: true, error: null })

    const next = client.movej([0.3])
    const frame = ws2.lastFrame('cmd')!
    expect(frame).toMatchObject({ m: 'movej', p: { q: [0.3] } })
    ws2.receive({ t: 'res', id: frame.id, ok: true, v: null })
    await next
  })

  it('releases the motion mutex when disconnect() interrupts a motion', async () => {
    const { client, ws } = connectedClient()
    const inFlight = client.home()
    expect(client.motionBusy).toBe(true)
    let settled = false
    void inFlight.then(
      () => { settled = true },
      () => { settled = true },
    )

    // 断开是一条**带确认的请求**（#82）：先给 daemon 应答，收尾才发生。
    // ⚠ 收尾**不关链路**（见 `ArmClient.disconnect`），所以在途的那条运动不会由本地
    //   一句"作废"了事 —— 刚把链路拆掉的是 daemon，它的结局该由 daemon 说。
    const done = client.disconnect()
    ws.receive({ t: 'res', id: ws.lastFrame('disconnect')!.id, ok: true, v: { stopped: true } })
    await done

    expect(client.status).toBe('disconnected')
    // ⚠ 互斥**立刻**放开（`disconnect()` 自己放），否则界面会一直拒下一条运动。
    expect(client.motionBusy).toBe(false)
    // 而那条在途运动还没有结局：链路还在，谁都不许替 daemon 说它失败了。
    expect(settled).toBe(false)

    // daemon 说完了 —— 这时才该落地，且终局不许再动互斥位。
    const frame = ws.frames().filter((f) => f.m === 'home').at(-1)!
    ws.receive({ t: 'res', id: frame.id, ok: false, err: { kind: 'TransportError', msg: '链路已断开' } })
    await expect(inFlight).rejects.toThrow()
    expect(client.motionBusy).toBe(false)
  })

  it('coalesces ordinary telemetry inside the 50ms notify window', () => {
    const { client, ws } = connectedClient()
    let notifications = 0
    client.subscribeState(() => notifications++)
    let fast = 0
    client.subscribeStateFast(() => fast++)

    const now = vi.spyOn(performance, 'now')
    now.mockReturnValue(1_000)

    // 首帧一定通知（前一个状态为空）。
    ws.receive({ t: 'state', state: { q: [1], errs: [1], state: 'ready' } })
    expect(notifications).toBe(1)

    now.mockReturnValue(1_030)
    ws.receive({ t: 'state', state: { q: [2], errs: [1], state: 'ready' } })
    // 状态本身已更新，命令式消费方（3D 预览）每帧跟随；但 React 侧的订阅被 50ms
    // 节流挡住，窗口内的普通遥测不重复通知 —— 否则 daemon 的 50Hz 广播
    // （session.STATE_PUSH_INTERVAL_S）会把整页反复重渲染。
    expect(client.state?.q).toEqual([2])
    expect(fast).toBe(2)
    expect(notifications).toBe(1)

    now.mockReturnValue(1_050)
    ws.receive({ t: 'state', state: { q: [3], errs: [1], state: 'ready' } })
    // 到窗口边界（>=50ms）就放行：节流是"合并窗口内的"，不是把遥测永久停掉。
    expect(client.state?.q).toEqual([3])
    expect(fast).toBe(3)
    expect(notifications).toBe(2)
  })

  it('lets a superseding movej take over and hides the old late failure', async () => {
    const { client, ws } = connectedClient()

    const first = client.movej([0.1], 0.5)
    const firstFrame = ws.frames().filter((f) => f.m === 'movej').at(-1)!
    expect(client.motionBusy).toBe(true)

    // 不带 supersede 的新运动仍然被本地互斥拒掉。
    await expect(client.movej([0.2], 0.5)).rejects.toThrow()

    // 带 supersede 的放行，并且参数里真的带上了标记。
    const second = client.movej([0.3], 0.5, { supersede: true })
    const secondFrame = ws.frames().filter((f) => f.m === 'movej').at(-1)!
    expect(secondFrame.p).toMatchObject({ supersede: true })

    ws.receive({ t: 'res', id: secondFrame.id, ok: true, v: null })
    await second
    expect(client.motionBusy).toBe(false)

    // 旧命令晚到的超时不是操作员该看到的失败 —— 它被标成 superseded。
    ws.receive({
      t: 'res', id: firstFrame.id, ok: false,
      err: { kind: 'MotionTimeoutError', msg: '未到位, 超时 15.0s' },
    })
    const oldError = await first.then(() => null, (e) => e)
    expect(isMotionSuperseded(oldError)).toBe(true)
  })

  it('treats a daemon-reported superseded replacement as superseded', async () => {
    const { client, ws } = connectedClient()

    // daemon 的接管队列在排队时把这条替换掉了 —— 即使它是本客户端"最新"的一条，
    // 也不该把一句 "已被更新的目标接管" 当成操作员错误弹出来 (issue #281)。
    const move = client.movej([0.4], 0.5, { supersede: true })
    const frame = ws.frames().filter((f) => f.m === 'movej').at(-1)!
    ws.receive({
      t: 'res', id: frame.id, ok: false,
      err: { kind: 'MotionSupersededError', msg: '这条关节运动已被更新的目标接管' },
    })

    const err = await move.then(() => null, (e) => e)
    expect(isMotionSuperseded(err)).toBe(true)
    expect(client.motionBusy).toBe(false)
  })

  it('uses the generous socket fallback for slow long joint moves', async () => {
    vi.useFakeTimers()
    const { client } = connectedClient()
    const move = client.movej([-3, 0, 0, 0, 0, 0, 0], 0.01)
    const outcome = move.then(() => 'ok', (e: unknown) => e)
    let done = false
    void outcome.then(() => {
      done = true
    })

    // 默认 75s 兜底不会先把慢速运动判成超时。
    await vi.advanceTimersByTimeAsync(75_000)
    await Promise.resolve()
    expect(done).toBe(false)

    // 15 分钟兜底到点才放弃等待。
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 75_000)
    const err = await outcome
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('900')
    expect(client.motionBusy).toBe(false)
  })

  it('recognizes a daemon MotionSupersededError as superseded, not a failure', async () => {
    const { client, ws } = connectedClient()
    const inFlight = client.movePath([[0.3, 0, 0.4, 0, 0, 0]], 0.3)
    const frame = ws.lastFrame('cmd')!
    ws.receive({
      t: 'res', id: frame.id, ok: false,
      err: { kind: 'MotionSupersededError', msg: '这条笛卡尔请求被固件的另一条请求取代' },
    })
    const err = await inFlight.then(() => null, (e) => e)
    expect(isMotionSuperseded(err)).toBe(true)
    expect(client.motionBusy).toBe(false)

    // 客户端标记与 daemon 错误对象两种形状都要认；别的错误不能误判。
    expect(isMotionSuperseded({ superseded: true })).toBe(true)
    expect(isMotionSuperseded({ kind: 'MotionSupersededError' })).toBe(true)
    expect(isMotionSuperseded({ err: { kind: 'MotionSupersededError' } })).toBe(true)
    expect(isMotionSuperseded({ err: { kind: 'MotionBusyError' } })).toBe(false)
    expect(isMotionSuperseded(null)).toBe(false)
  })

  it('walks the reconnect backoff up to the 30s clamp', async () => {
    vi.useFakeTimers()
    const { client, ws } = connectedClient()
    ws.drop()
    expect(client.status).toBe('reconnecting')

    // RECONNECT_DELAYS_MS 的完整台阶，末两档都落在 30s 上限上。
    const delays = [1000, 2000, 4000, 8000, 16000, 30000, 30000]
    for (const delay of delays) {
      const before = FakeWebSocket.instances.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(FakeWebSocket.instances).toHaveLength(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeWebSocket.instances).toHaveLength(before + 1)
      // 让刚建立的连接再次失败，进入下一档退避。
      FakeWebSocket.instances.at(-1)!.drop()
    }
  })
})
