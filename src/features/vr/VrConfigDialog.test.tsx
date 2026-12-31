import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n from '@/i18n'
import { VrConfigDialog } from './VrConfigDialog'
import type { VrConfigEntry, VrConfigSchema } from './vrTypes'

const mocks = vi.hoisted(() => {
  const snapshot = {
    teleopMount: 'dual_side',
    teleopPendingMount: null as string | null,
    teleopHomeKey: 'q_home',
    teleopTcpOffset: [0, 0, 0.1] as number[] | null,
    teleopQHome: [0, Math.PI / 2, 0, -1.7, 0, 0, 0] as number[] | null,
    teleopSingleQHome: [0, -0.5, 0, -2.1, 0, 0, 0] as number[] | null,
  }
  return {
    snapshot,
    loadConfig: vi.fn(),
    setConfig: vi.fn(),
    resetConfig: vi.fn(),
    getJointParams: vi.fn(),
  }
})

function jointParams() {
  return [
    [-2.809547, 2.809547], [-1.727547, 1.727547], [-2.809547, 2.809547],
    [-3.071547, 0.017547], [-2.809547, 2.809547], [-1.553547, 1.553547],
    [-1.553547, 1.553547],
  ].map(([q_min, q_max], idx) => ({ idx, kp: 1, kd: 1, tau_max: 1, q_min, q_max }))
}

vi.mock('@/lib/arm', () => ({
  armClient: { getJointParams: mocks.getJointParams },
}))

vi.mock('./vrLink', () => ({
  vrLink: { subscribe: () => () => {}, snapshot: mocks.snapshot },
}))
vi.mock('./vrDaemonClient', () => ({
  vrBridge: {
    subscribe: () => () => {},
    online: true,
    loadConfig: mocks.loadConfig,
    setConfig: mocks.setConfig,
    resetConfig: mocks.resetConfig,
  },
}))

function entry(path: string, over: Partial<VrConfigEntry> = {}): VrConfigEntry {
  const [section, key] = path.split('.', 2)
  return {
    path,
    section,
    key,
    kind: 'text',
    values: [],
    apply: 'live',
    value: '',
    source: 'default',
    writable: true,
    locked_why: null,
    doc: 'bridge doc',
    ...over,
  }
}

function teleopSchema(): VrConfigSchema {
  return {
    config_file: null,
    overrides_file: '~/.config/litearm-vr-bridge/overrides.json',
    pending_restart: [],
    entries: [
      entry('effector.gripper_tcp_offset'),
      entry('teleop.q_home'),
      entry('teleop.single_q_home'),
    ],
  }
}

function renderDialog() {
  return render(<VrConfigDialog open onOpenChange={() => {}} />)
}

const saveButton = () => screen.getByRole('button', { name: '保存' }) as HTMLButtonElement

describe('VR 链路配置 · 遥操参数编辑器 (#345)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    Object.assign(mocks.snapshot, {
      teleopMount: 'dual_side',
      teleopPendingMount: null,
      teleopHomeKey: 'q_home',
      teleopTcpOffset: [0, 0, 0.1],
      teleopQHome: [0, Math.PI / 2, 0, -1.7, 0, 0, 0],
      teleopSingleQHome: [0, -0.5, 0, -2.1, 0, 0, 0],
    })
    mocks.loadConfig.mockReset().mockResolvedValue(teleopSchema())
    mocks.setConfig.mockReset().mockResolvedValue({
      receipt: { ok: true, code: 'config_set', result: { changed: ['teleop.q_home'] } },
    })
    mocks.resetConfig.mockReset().mockResolvedValue({
      receipt: { ok: true, code: 'config_reset' },
    })
    mocks.getJointParams.mockReset().mockResolvedValue(jointParams())
  })
  afterEach(() => cleanup())

  it('prefills the currently effective TCP offset and both home poses in degrees', async () => {
    renderDialog()

    expect(await screen.findByTestId('vr-vec-teleop.q_home-J2')).toHaveProperty('value', '90')
    expect(screen.getByTestId('vr-vec-teleop.q_home-J4')).toHaveProperty('value', '-97.4')
    // 正装那套 home 单独显示自己的值（-0.5 rad → -28.65°）
    expect(screen.getByTestId('vr-vec-teleop.single_q_home-J2')).toHaveProperty('value', '-28.65')
    expect(screen.getByTestId('vr-vec-effector.gripper_tcp_offset-x')).toHaveProperty('value', '0')
    expect(screen.getByTestId('vr-vec-effector.gripper_tcp_offset-z')).toHaveProperty('value', '0.1')
    expect(screen.getByText(/当前构型：双臂侧装立柱/)).toBeTruthy()
    // 每格 J 输入下方显示软限位（度，来自 daemon get_joint_params），只给 home 编辑器
    await waitFor(() => {
      expect(screen.getByTestId('vr-vec-teleop.q_home-range-J1').textContent).toBe('±160.97°')
    })
    expect(screen.getByTestId('vr-vec-teleop.q_home-range-J4').textContent).toBe('-175.98° ~ 1°')
    expect(screen.queryByTestId(/vr-vec-effector\.gripper_tcp_offset-range/)).toBeNull()
  })

  it('revalidates edited home poses when joint limits arrive late and blocks save', async () => {
    let resolveLimits!: (value: unknown) => void
    mocks.getJointParams.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveLimits = resolve
      }),
    )
    renderDialog()
    fireEvent.change(await screen.findByTestId('vr-vec-teleop.q_home-J4'), {
      target: { value: '100' },
    })
    // 限位未到时 100° 暂时判为合法，保存按钮可用。
    expect(saveButton().disabled).toBe(false)

    await act(async () => {
      resolveLimits(jointParams())
      await Promise.resolve()
    })

    const error = await screen.findByTestId('vr-vec-teleop.q_home-error')
    expect(error.textContent).toContain('关节 4')
    expect(error.textContent).toContain('超出软限位')
    expect(error.textContent).toContain('[-175.98°, 1°]')
    expect(saveButton().disabled).toBe(true)
    fireEvent.click(saveButton())
    expect(mocks.setConfig).not.toHaveBeenCalled()
  })

  it('rejects home pose values outside the soft limits and disables save', async () => {
    renderDialog()
    fireEvent.change(await screen.findByTestId('vr-vec-teleop.q_home-J4'), {
      target: { value: '100' },
    })

    const error = await screen.findByTestId('vr-vec-teleop.q_home-error')
    expect(error.textContent).toContain('关节 4')
    expect(error.textContent).toContain('超出软限位')
    expect(error.textContent).toContain('[-175.98°, 1°]')
    expect(saveButton().disabled).toBe(true)
    expect(mocks.setConfig).not.toHaveBeenCalled()

    // 改回软限位内（J4 上限 1°）后错误消失、可以保存
    fireEvent.change(screen.getByTestId('vr-vec-teleop.q_home-J4'), {
      target: { value: '1' },
    })
    expect(screen.queryByTestId('vr-vec-teleop.q_home-error')).toBeNull()
    expect(saveButton().disabled).toBe(false)

    // 显示出来的边界与实际校验一致：刚好到边界允许，超一点就拒绝
    fireEvent.change(screen.getByTestId('vr-vec-teleop.q_home-J1'), {
      target: { value: '160.97' },
    })
    expect(screen.queryByTestId('vr-vec-teleop.q_home-error')).toBeNull()
    fireEvent.change(screen.getByTestId('vr-vec-teleop.q_home-J1'), {
      target: { value: '160.98' },
    })
    expect(screen.getByTestId('vr-vec-teleop.q_home-error').textContent).toContain(
      '[-160.97°, 160.97°]',
    )
  })

  it('validates the TCP offset, saves it through config.set and surfaces refusals', async () => {
    renderDialog()
    const x = await screen.findByTestId('vr-vec-effector.gripper_tcp_offset-x')
    fireEvent.change(x, { target: { value: '0.01' } })
    fireEvent.change(screen.getByTestId('vr-vec-effector.gripper_tcp_offset-y'), {
      target: { value: '0.02' },
    })
    fireEvent.click(saveButton())

    await waitFor(() => expect(mocks.setConfig).toHaveBeenCalledTimes(1))
    expect(mocks.setConfig).toHaveBeenCalledWith({
      effector: { gripper_tcp_offset: JSON.stringify([0.01, 0.02, 0.1]) },
    })

    mocks.setConfig.mockReset().mockRejectedValue(new Error('effector.gripper_tcp_offset 需要 3 个数字'))
    fireEvent.change(screen.getByTestId('vr-vec-effector.gripper_tcp_offset-z'), {
      target: { value: '0.2' },
    })
    fireEvent.click(saveButton())
    expect(await screen.findByText(/需要 3 个数字/)).toBeTruthy()

    // 清空一格 → 明确的校验错误，且保存按钮被禁用、不会把无效值送到桥
    mocks.setConfig.mockClear()
    fireEvent.change(screen.getByTestId('vr-vec-effector.gripper_tcp_offset-x'), {
      target: { value: '' },
    })
    expect(await screen.findByTestId('vr-vec-effector.gripper_tcp_offset-error')).toBeTruthy()
    expect(saveButton().disabled).toBe(true)
    expect(mocks.setConfig).not.toHaveBeenCalled()
  })

  it('submits home pose in radians, leaving untouched joints at their exact snapshot values', async () => {
    renderDialog()
    fireEvent.change(await screen.findByTestId('vr-vec-teleop.q_home-J1'), {
      target: { value: '45' },
    })
    fireEvent.click(saveButton())

    await waitFor(() => expect(mocks.setConfig).toHaveBeenCalledTimes(1))
    const patch = mocks.setConfig.mock.calls[0][0] as {
      teleop: { q_home: string }
    }
    const sent = JSON.parse(patch.teleop.q_home) as number[]
    expect(sent[0]).toBeCloseTo(Math.PI / 4, 10)
    expect(sent[1]).toBeCloseTo(Math.PI / 2, 10)
    // 没改过的 J4 保留原弧度 -1.7，不被两位小数的度数显示舍入污染
    expect(sent[3]).toBe(-1.7)
  })

  it('rejects invalid home input with a clear message and disables save', async () => {
    renderDialog()
    fireEvent.change(await screen.findByTestId('vr-vec-teleop.q_home-J3'), {
      target: { value: '' },
    })
    expect(await screen.findByText('home 位姿需要 7 个有限数字（单位：度）')).toBeTruthy()
    expect(saveButton().disabled).toBe(true)
  })

  it('warns on the active home row while machine.mount has a pending restart', async () => {
    mocks.snapshot.teleopPendingMount = 'dual_upright'
    renderDialog()

    const warning = await screen.findByTestId('vr-home-pending-mount-teleop.q_home')
    expect(warning.textContent).toContain('双臂正装')
    expect(screen.queryByTestId('vr-home-pending-mount-teleop.single_q_home')).toBeNull()
  })

  it('hides bridge settings that have no effect or mislead in Studio', async () => {
    const hidden = [
      'machine.real',
      'machine.viewer',
      'machine.hand',
      'follow.mode',
      'follow.ctrl_mode',
      'follow.serial',
      'follow.can',
      'bridge.status_hz',
    ]
    mocks.loadConfig.mockResolvedValue({
      config_file: null,
      overrides_file: null,
      pending_restart: [],
      entries: [
        ...hidden.map((path) => entry(path)),
        entry('machine.mount', {
          kind: 'enum',
          value: 'dual_side',
          values: ['single_side', 'dual_side'],
        }),
        entry('machine.gripper', { kind: 'bool', value: true }),
        entry('bridge.log_level', { kind: 'enum', value: 'INFO', values: ['INFO', 'DEBUG'] }),
        entry('safety.frame_warn_ms', { kind: 'int', value: 200 }),
      ],
    })
    renderDialog()

    expect(await screen.findByTestId('config-row-machine.mount')).toBeTruthy()
    expect(screen.getByTestId('config-row-machine.gripper')).toBeTruthy()
    expect(screen.getByTestId('config-row-bridge.log_level')).toBeTruthy()
    expect(screen.getByTestId('config-row-safety.frame_warn_ms')).toBeTruthy()
    for (const path of hidden) {
      expect(screen.queryByTestId(`config-row-${path}`)).toBeNull()
    }
    // follow 分组整组隐藏，不再出现空的段标题
    expect(screen.queryByText('跟随链路')).toBeNull()
  })

  it('renders dual-arm settings coming from the bridge schema without code changes', async () => {
    mocks.loadConfig.mockResolvedValue({
      config_file: null,
      overrides_file: null,
      pending_restart: [],
      entries: [
        entry('follow.right_serial', { value: '/dev/ttyACM1' }),
        entry('follow.right_can', { value: 'can1' }),
      ],
    })
    renderDialog()

    expect(await screen.findByTestId('config-row-follow.right_serial')).toBeTruthy()
    expect(screen.getByTestId('config-row-follow.right_can')).toBeTruthy()
    expect(screen.getByText('右臂串口')).toBeTruthy()
    expect(screen.getByText('右臂 CAN 口')).toBeTruthy()
  })

  it('keeps working with an older bridge that does not expose the teleop settings', async () => {
    mocks.loadConfig.mockResolvedValue({
      config_file: null,
      overrides_file: null,
      pending_restart: [],
      entries: [entry('bridge.log_level', { kind: 'enum', value: 'INFO', values: ['INFO', 'DEBUG'] })],
    })
    renderDialog()

    expect(await screen.findByTestId('config-row-bridge.log_level')).toBeTruthy()
    expect(screen.queryByTestId(/^vr-vec-/)).toBeNull()
  })
})
