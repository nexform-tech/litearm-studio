import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n from '@/i18n'
import { VrControlPanel } from './VrControlPanel'
import { VrGripperPanel } from './VrGripperPanel'
import { VrLinkPanel } from './VrLinkPanel'
import { VrLinkSummary } from './VrLinkSummary'
import { VrStopButton } from './VrStopButton'
import { armFieldsOf, gripperFieldsOf, mapBridgeSnapshot, type VrArmView } from './vrLink'
import type { VrBridgeSnapshot } from './vrTypes'
import type { VrLinkView } from './useVrLink'
import { synthesizeOwnership, type VrConsoleSignals } from './vrOwnership'
import {
  SNAP_FALLBACK,
  SNAP_FOLLOWING,
  SNAP_NO_HEADSET,
  SNAP_STOPPED,
} from './__fixtures__/bridgeSnapshots'
import {
  ARM_FOLLOWING,
  ARM_HOLDING,
  armStatus,
  type ArmStatusFrame,
} from './__fixtures__/armStatus'

/**
 * 用真实固件把三个面板渲染一遍：i18n 键写错、字段改名、条件分支漏判都会在这里炸。
 */

const CONSOLE_OFFLINE: VrConsoleSignals = {
  connected: false,
  endpoint: '',
  motionBusy: false,
  robotState: null,
}

/**
 * 整页视图：桥的快照（链路那一段）+ 真机状态（臂那一段）**分开喂** —— 与线上一样，
 * 这是两份独立的数据源（见 `vrLink.readArm`）。
 */
function viewOf(
  snapshot: VrBridgeSnapshot,
  consoleSignals: VrConsoleSignals = CONSOLE_OFFLINE,
  arms: VrArmView[] = [],
  status: ArmStatusFrame | null = ARM_HOLDING,
  actionError: string | null = null,
): VrLinkView {
  const fields = mapBridgeSnapshot(snapshot)
  const armFields = armFieldsOf(status)
  return {
    ...fields,
    ...armFields,
    ...gripperFieldsOf(null),
    // 关节角走 3D 视口那条高频通道（`vrLink.poseFor`），不在这份视图里
    q: null,
    arms,
    ownership: synthesizeOwnership({
      bridgeOwner: fields.owner,
      bridgeFollowing: fields.following,
      bridgeArmState: armFields.armState,
      console: consoleSignals,
    }),
    actionError,
    armDevices: [],
    startFollow: () => {},
    stopFollow: () => {},
    emergencyStop: () => {},
    releasePort: () => Promise.resolve({ released: false, devices: [] }),
  }
}

/** 一条臂的视图：与 `vrLink` 的逐臂视图同形（整机字段 + 臂身份 + 真机状态）。 */
function armViewOf(
  arm: string,
  device: string,
  status: ArmStatusFrame | null = ARM_FOLLOWING,
  side = 'left',
): VrArmView {
  return {
    ...mapBridgeSnapshot(SNAP_FOLLOWING),
    ...armFieldsOf(status),
    ...gripperFieldsOf(null),
    q: null,
    arm,
    side,
    device,
  }
}

/** 桥完全连不上时的视图：整份空态，一个真实字节都没收到过 */
function offlineView(): VrLinkView {
  // 真机状态也一帧都没有：`status` 传 null，臂那一组才是空态
  return viewOf({}, CONSOLE_OFFLINE, [], null)
}

describe('VR 面板 · 真实固件渲染', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('跟随中：链路逐跳与桥的开销都显示出来', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING)} />)

    expect(screen.getByText('跟随中')).toBeTruthy()
    // 逐跳叫的是各自职责（两字 + 服务）；产品名留在「数据源」那一行
    expect(screen.getByText('桥接服务')).toBeTruthy()
    expect(screen.getByText('逆解服务')).toBeTruthy()
    expect(screen.getByText('跟随服务')).toBeTruthy()
    expect(screen.getByText('数据源 · litearm-vr-bridge')).toBeTruthy()
    expect(screen.getByText('桥转发耗时')).toBeTruthy()
    expect(screen.getByText('转发帧数')).toBeTruthy()
    // 逐跳只剩「名称 / 状态」两列：端口是各服务的配置，不在这张表里
    expect(screen.queryByText(/8766/)).toBeNull()
    expect(screen.queryByText(/9001/)).toBeNull()
  })

  it('本页不再就地改桥地址：输入框已移除', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING)} />)

    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('兜底态：徽标与红条都指向兜底（而不是"未连接"）', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_FALLBACK)} />)

    expect(screen.getByText('已进入兜底持位')).toBeTruthy()
    expect(screen.getByText(/no_frame>500ms/)).toBeTruthy()
    // 兜底时头显必然判离线，但徽标要说兜底
    expect(screen.getByText('兜底持位')).toBeTruthy()
    // 逐跳里头显那一跳仍然是"离线"（如实反映它确实不推帧了）
    expect(screen.getAllByText('离线').length).toBeGreaterThan(0)
  })

  it('停止遥操后：拦截计数与重按提示可见', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_STOPPED)} />)

    expect(screen.getByText('持位')).toBeTruthy()
    expect(screen.getAllByText('拦截').length).toBeGreaterThan(0)
    expect(screen.getByText(/需重新按一次右手 grip/)).toBeTruthy()
  })

  it('重定位后：链路卡说"头显已重定位"，不是停止/急停', () => {
    const snapshot: VrBridgeSnapshot = {
      ...SNAP_FOLLOWING,
      headset: {
        ...SNAP_FOLLOWING.headset,
        following: false,
        grip: false,
        recenter: 1,
        recenter_pending: true,
      },
      link: {
        ...SNAP_FOLLOWING.link,
        state: 'latched',
        rearm_required: true,
        recenter_required: true,
        recenter_count: 1,
      },
    }
    render(<VrLinkPanel vm={viewOf(snapshot)} />)

    expect(screen.getByTestId('vr-recenter-hint')).toBeTruthy()
    expect(screen.getByText(/头显已重定位/)).toBeTruthy()
    expect(screen.queryByText(/已停止或急停过/)).toBeNull()
  })

  it('重定位后：控制卡的提示也说"重定位"', () => {
    const snapshot: VrBridgeSnapshot = {
      ...SNAP_FOLLOWING,
      headset: {
        ...SNAP_FOLLOWING.headset,
        following: false,
        recenter_pending: true,
      },
      link: {
        ...SNAP_FOLLOWING.link,
        state: 'latched',
        rearm_required: true,
        recenter_required: true,
      },
    }
    render(<VrControlPanel vm={viewOf(snapshot)} />)

    expect(screen.getByText(/头显已重定位：松开再按 grip/)).toBeTruthy()
    expect(screen.queryByText(/已停止或急停过/)).toBeNull()
  })

  it('兜底关闭时按桥的开关说话：写清阈值，不承诺页面上有告警', () => {
    // 桥侧 FALLBACK_ENABLED=0：无帧超时只记事件、不下发 latch，页面没有告警面板可显示
    const snapshot: VrBridgeSnapshot = {
      ...SNAP_FOLLOWING,
      fallback: { active: false, reason: null, guard_enabled: false },
    }
    render(<VrLinkPanel vm={viewOf(snapshot)} />)

    expect(screen.getByText(/FALLBACK_ENABLED=0/)).toBeTruthy()
    expect(screen.getByText(/500 ms 没有新帧也不会自动持位/)).toBeTruthy()
  })

  it('头显时钟不可比时，延迟换成"相对基线"的口径并说明', () => {
    const snapshot: VrBridgeSnapshot = {
      ...SNAP_FOLLOWING,
      headset: { ...SNAP_FOLLOWING.headset, latency_estimated: true },
    }
    render(<VrLinkPanel vm={viewOf(snapshot)} />)

    expect(screen.getByText('无线段延迟（相对基线）')).toBeTruthy()
    expect(screen.getByText(/不是绝对延迟/)).toBeTruthy()
    // 不能再挂着"无线段延迟"这个绝对值口径的标签
    expect(screen.queryByText('无线段延迟')).toBeNull()
  })

  it('控制面板：停过遥操就提示要重按 grip（卡片里只剩按钮与归属）', () => {
    render(<VrControlPanel vm={viewOf(SNAP_STOPPED)} />)

    expect(screen.getByText(/已停止或急停过/)).toBeTruthy()
    expect(screen.queryByText(/只改页面状态/)).toBeNull()
    // 会话已停：开始可点，停止不可点
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /停止遥操/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('控制面板：会话开着但没按 grip 时，开始禁用、停止可用（issue #18）', () => {
    // teleop.start 已接受、头显在线、grip 没按：following=false，但会话仍然是开的
    const active = {
      ...SNAP_STOPPED,
      link: {
        ...SNAP_STOPPED.link!,
        enabled: true,
        forward_enabled: true,
        state: 'latched',
        rearm_required: false,
      },
    }
    const vm = viewOf(active)
    render(<VrControlPanel vm={vm} />)

    expect(vm.linkEnabled).toBe(true)
    expect(vm.following).toBe(false)
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /停止遥操/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('控制面板：桥开机 enabled=true 但 teleop 没起时，开始仍可点（issue #27）', () => {
    // 桥的 governor 开机就报 enabled=true（转发没被停止），但进程全停、teleop 也没订帧。
    // 旧逻辑把这种情况当"会话开着"，开始按钮永久禁用，一条 teleop.start 都发不出去。
    const booted = {
      ...SNAP_FOLLOWING,
      bridge: { ...SNAP_FOLLOWING.bridge!, teleop_connected: false },
      headset: { ...SNAP_FOLLOWING.headset!, following: false, grip: false },
      link: {
        ...SNAP_FOLLOWING.link!,
        enabled: true,
        forward_enabled: true,
        state: 'idle' as const,
        rearm_required: false,
      },
      owner: 'none',
    }
    const vm = viewOf(booted)
    render(<VrControlPanel vm={vm} />)

    expect(vm.linkEnabled).toBe(true)
    expect(vm.teleopConnected).toBe(false)
    expect(vm.upstreamRunning).toBe(false)
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /停止遥操/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/遥操尚未开始/)).toBeTruthy()
  })

  it('控制面板：teleop 没起时按了 grip 也不能把开始锁死（issue #27）', () => {
    // 桥会按 grip 推断 following，但 teleop 没订上帧——这仍是"遥操没开始"，
    // 开始要能点（去拉起 teleop），停止也要能点（把桥侧跟随状态停掉）。
    const gripWithoutTeleop = {
      ...SNAP_FOLLOWING,
      bridge: { ...SNAP_FOLLOWING.bridge!, teleop_connected: false },
      headset: { ...SNAP_FOLLOWING.headset!, following: true, grip: true },
      link: { ...SNAP_FOLLOWING.link!, enabled: true, forward_enabled: true, state: 'following' as const },
      owner: 'vr',
    }
    const vm = viewOf(gripWithoutTeleop)
    render(<VrControlPanel vm={vm} />)

    expect(vm.following).toBe(true)
    expect(vm.upstreamRunning).toBe(false)
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /停止遥操/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('控制面板：桥拒绝动作时把原话显示出来（issue #27）', () => {
    const vm = viewOf(
      SNAP_STOPPED,
      CONSOLE_OFFLINE,
      [],
      ARM_HOLDING,
      '进程启动失败 —— follow_server：日志文件打不开: Permission denied',
    )
    render(<VrControlPanel vm={vm} />)

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('桥拒绝了这次动作')).toBeTruthy()
    expect(screen.getByText(/日志文件打不开/)).toBeTruthy()
  })

  it('控制面板：头显掉线进入兜底后仍能从页面停止遥操', () => {
    const vm = viewOf(SNAP_FALLBACK)
    render(<VrControlPanel vm={vm} />)

    expect(vm.fallbackActive).toBe(true)
    expect(vm.linkEnabled).toBe(true)
    expect((screen.getByRole('button', { name: /停止遥操/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('控制面板：上位机侧在控时给出互斥提示并拦住"开始遥操"', () => {
    // 桥报 owner=none、头显在线但没跟随（VR 侧空闲），studio 这一侧却在跑运动指令
    const vm = viewOf(SNAP_STOPPED, {
      connected: true,
      endpoint: '192.168.31.139:7449',
      motionBusy: true,
      robotState: 'moving',
    })
    render(<VrControlPanel vm={vm} />)

    expect(screen.getByText('上位机正在控制机械臂')).toBeTruthy()
    expect(screen.getByText(/正在执行运动指令/)).toBeTruthy()
    expect(vm.following).toBe(false)
    expect(vm.headsetOnline).toBe(true)
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('控制面板：两条链路同时在控时报警（合成归属 conflict）', () => {
    const vm = viewOf(SNAP_FOLLOWING, {
      connected: true,
      endpoint: '192.168.31.139:7449',
      motionBusy: false,
      robotState: 'zero_gravity',
    })
    render(<VrControlPanel vm={vm} />)

    expect(screen.getByText('两条链路同时在控机械臂')).toBeTruthy()
    expect(vm.ownership.conflict).toBe(true)
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('控制面板：上位机连着但空闲不算在控（VR 仍可开始）', () => {
    const vm = viewOf(SNAP_STOPPED, {
      connected: true,
      endpoint: '192.168.31.139:7449',
      motionBusy: false,
      robotState: 'holding',
    })
    render(<VrControlPanel vm={vm} />)

    expect(vm.ownership.console.inControl).toBe(false)
    expect(vm.ownership.owner).toBe('none')
    // 上位机空闲就不出告警条，也不拦"开始遥操"
    expect(screen.queryByText('上位机正在控制机械臂')).toBeNull()
    expect((screen.getByRole('button', { name: /开始遥操/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('控制面板：机械臂被手动控制占用时给出接管按钮，只有显式接管才带 takeover 开始', () => {
    const calls: boolean[] = []
    const vm: VrLinkView = {
      ...viewOf(SNAP_STOPPED),
      armConflict: {
        id: 'arm:serial',
        kind: 'arm',
        label: 'serial',
        owner: 'manual',
        ownerLabel: '手动控制',
        mode: 'exclusive',
        since: null,
        abnormal: null,
      },
      startFollow: (takeover?: boolean) => calls.push(takeover === true),
    }
    render(<VrControlPanel vm={vm} />)

    expect(screen.getByTestId('vr-arm-ownership')).toBeTruthy()
    expect(screen.getByText('机械臂正被占用')).toBeTruthy()
    expect((screen.getByRole('button', { name: '▶ 开始遥操' }) as HTMLButtonElement).disabled).toBe(true)
    const takeover = screen.getByRole('button', { name: '接管并开始遥操' })
    takeover.click()
    expect(calls).toEqual([true])
  })

  it('控制面板：夹爪被手动控制占用时同样要显式接管才开始', () => {
    const calls: boolean[] = []
    const vm: VrLinkView = {
      ...viewOf(SNAP_STOPPED),
      gripperConflict: {
        id: 'gripper:can0:8',
        kind: 'gripper',
        label: 'can0 · 0x08',
        owner: 'manual',
        ownerLabel: '手动控制',
        mode: 'exclusive',
        since: null,
        abnormal: null,
      },
      startFollow: (takeover?: boolean) => calls.push(takeover === true),
    }
    render(<VrControlPanel vm={vm} />)

    expect(screen.getByTestId('vr-arm-ownership')).toBeTruthy()
    expect(screen.getByText('夹爪正被占用')).toBeTruthy()
    expect((screen.getByRole('button', { name: '▶ 开始遥操' }) as HTMLButtonElement).disabled).toBe(true)
    const takeover = screen.getByRole('button', { name: '接管并开始遥操' })
    takeover.click()
    expect(calls).toEqual([true])
  })

  it.each([
    { devices: ['arm:serial'] },
    { devices: ['arm:serial', 'gripper:can0:8'] },
  ])('控制面板：遥操已停时释放 $devices，串口归属更新为未占用', async ({ devices }) => {
    let calls = 0
    const held = {
      id: 'arm:serial',
      kind: 'arm' as const,
      label: 'serial',
      address: '/dev/ttyACM0',
      owner: 'vr',
      ownerLabel: 'VR 遥操作',
      mode: 'exclusive',
      since: null,
      abnormal: null,
    }
    const vm: VrLinkView = {
      ...viewOf(SNAP_STOPPED),
      armDevices: [held],
      releasePort: () => {
        calls += 1
        return Promise.resolve({ released: true, devices })
      },
    }
    const { rerender } = render(<VrControlPanel vm={vm} />)

    expect(screen.getByTestId('vr-port-ownership').textContent).toContain('VR 桥占用')
    const button = screen.getByRole('button', { name: '释放串口' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    await waitFor(() => expect(calls).toBe(1))
    await waitFor(() => expect(button.textContent).toBe('释放串口'))

    rerender(
      <VrControlPanel
        vm={{ ...vm, armDevices: [{ ...held, owner: null, ownerLabel: undefined }] }}
      />,
    )
    expect(screen.queryByRole('button', { name: '释放串口' })).toBeNull()
    expect(screen.getByTestId('vr-port-ownership').textContent).toContain('未占用')
    expect(screen.getByTestId('vr-port-released').textContent).toContain('串口已释放')

    rerender(
      <VrControlPanel
        vm={{
          ...vm,
          armDevices: [{ ...held, owner: 'manual', ownerLabel: '手动控制' }],
        }}
      />,
    )
    expect(screen.queryByTestId('vr-port-released')).toBeNull()
    expect(screen.getByTestId('vr-port-ownership').textContent).toContain('手动控制')
  })

  it('控制面板：daemon 返回未释放时不显示成功提示', async () => {
    const held = {
      id: 'arm:serial',
      kind: 'arm' as const,
      label: 'serial',
      address: '/dev/ttyACM0',
      owner: 'vr',
      ownerLabel: 'VR 遥操作',
      mode: 'exclusive',
      since: null,
      abnormal: null,
    }
    const vm: VrLinkView = {
      ...viewOf(SNAP_STOPPED),
      armDevices: [held],
      releasePort: () => Promise.resolve({ released: false, devices: [] }),
    }
    render(<VrControlPanel vm={vm} />)

    fireEvent.click(screen.getByRole('button', { name: '释放串口' }))
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '释放串口' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    )
    expect(screen.queryByTestId('vr-port-released')).toBeNull()
  })

  it('控制面板：释放被拦住时显示原因并允许重试', async () => {
    let calls = 0
    const held = {
      id: 'arm:serial',
      kind: 'arm' as const,
      label: 'serial',
      address: '/dev/ttyACM0',
      owner: 'vr',
      ownerLabel: 'VR 遥操作',
      mode: 'exclusive',
      since: null,
      abnormal: null,
    }
    const rejection = Object.assign(
      new Error('无法确认遥操已停止并持位：跟随服务不可达或拒绝'),
      {
        err: {
          kind: 'VrReleaseBlockedError',
          reason: 'vr_stop_unconfirmed',
          msg: '无法确认遥操已停止并持位：跟随服务不可达或拒绝',
        },
      },
    )
    const vm: VrLinkView = {
      ...viewOf(SNAP_FOLLOWING),
      armDevices: [held],
      releasePort: () => {
        calls += 1
        return Promise.reject(rejection)
      },
    }
    render(<VrControlPanel vm={vm} />)

    const button = screen.getByRole('button', { name: '释放串口' }) as HTMLButtonElement
    fireEvent.click(button)
    const alert = await screen.findByTestId('vr-release-error')
    expect(alert.textContent).toContain('无法确认遥操已停止并持位：跟随服务不可达或拒绝')
    expect(alert.textContent).toContain('重试')
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(calls).toBe(2))
  })

  it('夹爪卡片：服务不可达时说出原因，并提供重新确认按钮', () => {
    const vm: VrLinkView = {
      ...viewOf({
        ...SNAP_FOLLOWING,
        effector: {
          kind: 'gripper', managed: true, status: 'running',
          remote: '127.0.0.1:9003', gripper_managed: true,
        },
        processes: {
          teleop: 'running', follow_server: 'running',
          effector: 'running', gripper_server: 'running',
        },
      }),
      gripperServiceConnected: false,
      gripperServiceError: 'connect: [Errno 111] Connection refused',
    }
    render(<VrGripperPanel vm={vm} />)

    const panel = screen.getByTestId('vr-gripper-panel')
    expect(panel.textContent).toContain('夹爪服务 127.0.0.1:9003 不可达')
    expect(panel.textContent).toContain('头显扳机')
    expect(screen.getByRole('button', { name: /重新确认夹爪/ })).toBeTruthy()
  })

  it('夹爪卡片：夹爪服务崩溃时显示状态并提供重试启动', () => {
    const vm: VrLinkView = {
      ...viewOf({
        ...SNAP_FOLLOWING,
        effector: {
          kind: 'gripper', managed: true, status: 'running',
          remote: '127.0.0.1:9003', gripper_managed: true,
        },
        processes: {
          teleop: 'running', follow_server: 'running',
          effector: 'running', gripper_server: 'crashed',
        },
      }),
      gripperServiceConnected: null,
    }
    render(<VrGripperPanel vm={vm} />)

    const panel = screen.getByTestId('vr-gripper-panel')
    expect(panel.textContent).toContain('gripper_server')
    expect(panel.textContent).toContain('已崩溃')
    expect(screen.getByRole('button', { name: /重试启动/ })).toBeTruthy()
  })
})

describe('VR 面板 · 桥连不上时（没有兜底数据）', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('桥连不上时：徽标不出现（没有状态可报），数据源那一行也不出现', () => {
    render(<VrLinkPanel vm={offlineView()} />)

    // 徽标只报状态机那一档；通断由流程条上每一格自己说，不再重复一句"桥未连接"
    expect(screen.queryByText('跟随中')).toBeNull()
    expect(screen.queryByText('待机')).toBeNull()
    // 数据源那一行讲的是"哪一路、什么版本、跑了多久"，桥不在时这三样都没意义
    expect(screen.queryByText(/^数据源 · /)).toBeNull()
    // 五跳逐跳如实报离线，机械臂那一跳也不能写"仿真"（无从判断，见 useVrLink）
    expect(screen.getAllByText('离线')).toHaveLength(5)
    // 转发耗时/丢弃/拦截都得是空，不然会被当成链路在跑
    expect(screen.queryByText(/^v0\./)).toBeNull()
    // 还没收到 `vr_conn.bridge`：不抢先说"桥起不来"（首帧未到 / 旧 daemon）
    expect(screen.queryByTestId('vr-bridge-hint')).toBeNull()
  })

  it('桥起不来：按 daemon 报的结局给出可抄的命令与日志位置', () => {
    render(
      <VrLinkPanel
        vm={{
          ...offlineView(),
          bridgeStatus: {
            state: 'not_installed', mode: 'none', port: 8765,
            command: null, endpoint: null,
          },
        }}
      />,
    )

    const hint = screen.getByTestId('vr-bridge-hint')
    expect(hint.textContent).toContain('VR 桥不在线')
    expect(hint.textContent).toContain('systemctl --user start litearm-vr-bridge')
    expect(hint.textContent).toContain('journalctl --user -u litearm-vr-bridge')
    expect(hint.textContent).toContain('~/.local/state/litearm-vr-bridge/logs/')
  })

  it('端口被别的进程占着：说清是谁占的，不给"启动单元"那种只会继续崩溃的命令', () => {
    render(
      <VrLinkPanel
        vm={{
          ...offlineView(),
          bridgeStatus: {
            state: 'port_occupied', mode: 'systemd', port: 8765,
            command: null, endpoint: null,
          },
        }}
      />,
    )

    const hint = screen.getByTestId('vr-bridge-hint')
    expect(hint.textContent).toContain('端口 8765')
    expect(hint.textContent).toContain("ss -ltnp 'sport = :8765'")
    expect(hint.textContent).not.toContain('systemctl --user start')
  })

  it('远端桥：给端点，不给会误导的本机命令', () => {
    render(
      <VrLinkPanel
        vm={{
          ...offlineView(),
          bridgeStatus: {
            state: 'remote', mode: 'remote', port: null,
            command: null, endpoint: 'tcp/192.168.31.20:7447',
          },
        }}
      />,
    )

    const hint = screen.getByTestId('vr-bridge-hint')
    expect(hint.textContent).toContain('tcp/192.168.31.20:7447')
    expect(hint.textContent).not.toContain('systemctl')
  })

  it('fake：桥不在线是假件的结果，不给修复提示', () => {
    render(
      <VrLinkPanel
        vm={{
          ...offlineView(),
          bridgeStatus: {
            state: 'fake', mode: 'none', port: null, command: null, endpoint: null,
          },
        }}
      />,
    )

    expect(screen.queryByTestId('vr-bridge-hint')).toBeNull()
  })

  it('桥在、头显不推帧时：徽标报状态机的"待机"，头显那一格自己说离线', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_NO_HEADSET)} />)

    expect(screen.getByText('待机')).toBeTruthy()
    // 头显那一跳如实报离线 —— 通断只在流程条上说
    expect(screen.getByText('离线')).toBeTruthy()
    // 数据源那一行照常：桥是连着的
    expect(screen.getByText('数据源 · litearm-vr-bridge')).toBeTruthy()
    // 桥从未收到过帧：距上一帧写"—"，而不是假的 0 ms
    const since = screen.getByText('距上一帧').parentElement
    expect(since?.textContent).toBe('距上一帧—')
  })

  it('头显离线：距上一帧写"—"，不把桥那边不断增长的年龄端出来', () => {
    // 桥是常驻进程，头显断开后 last_frame_age_ms 会一直涨（现场见过 18.5 h）
    const offline = {
      ...SNAP_FOLLOWING,
      headset: { ...SNAP_FOLLOWING.headset, online: false, last_frame_age_ms: 66_744_142 },
    }
    render(<VrLinkPanel vm={viewOf(offline)} />)

    const since = screen.getByText('距上一帧').parentElement
    expect(since?.textContent).toBe('距上一帧—')
    expect(since?.textContent).not.toContain('66')
  })

  it('桥连不上时：开始 / 停止 / 急停全禁用', () => {
    render(
      <>
        <VrControlPanel vm={offlineView()} />
        <VrStopButton vm={offlineView()} />
      </>,
    )

    for (const name of [/开始遥操/, /停止遥操/, /急停/]) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
  })
})

/**
 * 跟随服务的故障与错误：桥报得出"为什么"，页面以前一个字都不说。
 *
 * 载荷是手写的：真快照里这两个字段始终是空的（健康的桥就这么报），所以这里没法拿真固件钉。
 */
describe('VR 链路卡 · 跟随服务的故障与错误', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('故障码两种形状都显示出来，而不是只说"有故障"', () => {
    // 两种形状是真的会同时出现：stm32 版的置位名在 `flags`，sdk 版的两元组在 `fault`
    const faulty = armStatus({ flags: ['FB_STALE'], fault: [[3, 5]] })
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE, [], faulty)} />)

    const banner = screen.getByTestId('vr-arm-fault')
    expect(banner.textContent).toContain('跟随服务报故障（2 条）')
    // sdk 版的两元组与 stm32 版的 flag 名
    expect(banner.textContent).toContain('J3: 5')
    expect(banner.textContent).toContain('FB_STALE')
  })

  it('健康的时候不出现故障条', () => {
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING)} />)

    expect(screen.queryByTestId('vr-arm-fault')).toBeNull()
  })

  it('连不上跟随服务时，把原因一并说出来', () => {
    const down = armStatus({ connected: false, error: 'TimeoutError: ' })
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE, [], down)} />)

    expect(screen.getByTestId('vr-arm-error').textContent).toContain('TimeoutError: ')
  })

  it('桥离线时不编原因', () => {
    render(<VrLinkPanel vm={offlineView()} />)

    expect(screen.queryByTestId('vr-arm-error')).toBeNull()
    expect(screen.queryByTestId('vr-arm-fault')).toBeNull()
  })
})

/**
 * 逐臂那一段：桥报几条臂就有几条，跟随态与故障各报各的。
 *
 * 双臂部署下"跟随中 / 持位"这种话必须能落到具体哪条臂上 —— 挤成一份会让人以为两条臂
 * 是同一个状态（其中一条停了、另一条还在动，这种局面现场是会有的）。
 */
describe('VR 链路卡 · 双臂', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('两条臂各报各的：身份、设备、跟随态、故障、错误都在自己那一段里', () => {
    const armA = armViewOf('armA', '/dev/ttyACM0')
    const armB = armViewOf('armB', 'can0', armStatus({
      state: 'holding',
      flags: ['FB_STALE'],
      error: 'TimeoutError: ',
    }))
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE, [armA, armB])} />)

    const rows = screen.getByTestId('vr-arm-rows')
    const [rowA, rowB] = Array.from(rows.children) as HTMLElement[]
    expect(rowA.textContent).toContain('armA')
    expect(rowA.textContent).toContain('/dev/ttyACM0')
    expect(rowA.textContent).toContain('following')
    expect(rowB.textContent).toContain('armB')
    expect(rowB.textContent).toContain('can0')
    expect(rowB.textContent).toContain('holding')
    // 出事的那条臂自己说，另一条不受牵连
    expect(rowA.textContent).not.toContain('FB_STALE')
    expect(rowB.textContent).toContain('故障 1 条')
    expect(rowB.textContent).toContain('FB_STALE')
    expect(rowB.textContent).toContain('TimeoutError: ')
  })

  it('双臂时不整张卡再报一遍故障（逐臂那一段已经说过了）', () => {
    const faulty = armStatus({ fault: [[3, 5]] })
    render(
      <VrLinkPanel
        vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE, [
          armViewOf('armA', '/dev/ttyACM0', faulty),
          armViewOf('armB', 'can0'),
        ], faulty)}
      />,
    )

    expect(screen.queryByTestId('vr-arm-fault')).toBeNull()
    expect(screen.getByTestId('vr-arm-rows').textContent).toContain('J3: 5')
  })

  it('单臂部署不出逐臂那一段：整张卡本来就是它的', () => {
    const faulty = armStatus({ fault: [[3, 5]] })
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE,
      [armViewOf('armA', '/dev/ttyACM0', faulty)], faulty)} />)

    expect(screen.queryByTestId('vr-arm-rows')).toBeNull()
    // 同一条故障还是说出来，只是由整张卡的那条横幅说
    expect(screen.getByTestId('vr-arm-fault').textContent).toContain('J3: 5')
  })

  it('主页的链路概要也按臂显示链路状态、控制方与跟随进程', () => {
    const proc = (name: string, status: string) => ({
      name, status, pid: null, uptimeS: null, exitCode: null, lastError: null,
    })
    const armA = {
      ...armViewOf('armA', '/dev/ttyACM0', ARM_FOLLOWING, 'left'),
      linkState: 'following' as const,
      following: true,
      headsetOnline: true,
      owner: 'vr',
      processes: [proc('follow_server_armA', 'running')],
    }
    const armB = {
      ...armViewOf('armB', 'can0', armStatus({ state: 'holding', flags: ['FB_STALE'] }), 'right'),
      linkState: 'latched' as const,
      following: false,
      headsetOnline: true,
      owner: 'none',
      processes: [proc('follow_server_armB', 'crashed')],
    }
    render(<VrLinkSummary vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE, [armA, armB])} />)

    const rows = screen.getByTestId('vr-arm-rows')
    const [rowA, rowB] = Array.from(rows.children) as HTMLElement[]
    expect(rowA.textContent).toContain('armA')
    expect(rowA.textContent).toContain('链路状态: 跟随中')
    expect(rowA.textContent).toContain('控制方: VR 头显')
    expect(rowA.textContent).toContain('follow_server_armA')
    expect(rowA.textContent).toContain('运行中')
    expect(rowB.textContent).toContain('armB')
    expect(rowB.textContent).toContain('链路状态: 持位')
    expect(rowB.textContent).toContain('控制方: 无')
    expect(rowB.textContent).toContain('follow_server_armB')
    expect(rowB.textContent).toContain('已崩溃')
    expect(rowB.textContent).toContain('FB_STALE')
  })

  it('单臂时链路概要不出逐臂那一段', () => {
    render(<VrLinkSummary vm={viewOf(SNAP_FOLLOWING, CONSOLE_OFFLINE,
      [armViewOf('armA', '/dev/ttyACM0')])} />)

    expect(screen.queryByTestId('vr-arm-rows')).toBeNull()
  })
})

/**
 * 桥版本护栏：契约哪天变了，页面得说出来，而不是静默少显示几样。
 */
describe('VR 链路卡 · 桥版本', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('对得上（含补丁号不同）就不吵', () => {
    render(<VrLinkPanel vm={viewOf({ bridge: { online: true, version: '0.1.7' } })} />)

    expect(screen.queryByTestId('vr-version-warning')).toBeNull()
    expect(screen.getByText('v0.1.7')).toBeTruthy()
  })

  it('minor 变了就挂一枚徽标，并在悬停里说清对着哪一版写的', () => {
    render(<VrLinkPanel vm={viewOf({ bridge: { online: true, version: '0.2.0' } })} />)

    const chip = screen.getByTestId('vr-version-warning')
    expect(chip.textContent).toBe('版本不匹配')
    expect(chip.getAttribute('title')).toContain('0.2.0')
    expect(chip.getAttribute('title')).toContain('0.1')
  })

  it('桥没报版本就什么都不说', () => {
    // 真固件就是没有 version 的那种（早起版本没发这个字段）
    render(<VrLinkPanel vm={viewOf(SNAP_FOLLOWING)} />)

    expect(screen.queryByTestId('vr-version-warning')).toBeNull()
  })
})
