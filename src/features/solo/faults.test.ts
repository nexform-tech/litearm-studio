import { beforeAll, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import type { GripperConnInfo, GripperState, RobotState } from '@/lib/arm'
import {
  buildFaultMarkers,
  collectArmFaults,
  collectGripperFaults,
  formatFaultCode,
  type FaultTranslate,
} from './faults'

const t: FaultTranslate = (key, options) => i18n.t(key, options) as string

beforeAll(async () => {
  await i18n.changeLanguage('zh')
})

const armState = (overrides: Partial<RobotState> = {}): RobotState => ({
  q: [0, 0, 0, 0, 0, 0, 0],
  dq: [0, 0, 0, 0, 0, 0, 0],
  tau: [0, 0, 0, 0, 0, 0, 0],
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
  faultDetailAvailable: false,
  faultReasons: [],
  dropHoldReason: 0,
  faultTick: 0,
  faultCause: 0,
  seq: 1,
  state: 'ready',
  ...overrides,
})

const gripperState = (overrides: Partial<GripperState> = {}): GripperState => ({
  positionMm: 10,
  forceN: 0,
  torqueNm: 0,
  velocityMmS: 0,
  enabled: true,
  state: 'ready',
  errorCode: 1,
  temps: { mosTemp: 30, coilTemp: 30 },
  fresh: true,
  gate: 'READY',
  gateReason: '',
  ...overrides,
})

const gripperConn = (overrides: Partial<GripperConnInfo> = {}): GripperConnInfo => ({
  status: 'error',
  channel: 'can0',
  canId: 8,
  mstId: null,
  mount: 'normal',
  declaredMount: 'normal',
  template: null,
  source: null,
  path: null,
  travelMm: 85,
  allowFactory: false,
  closedRad: null,
  openRad: null,
  fileRadToMm: null,
  error: 'socketcan down',
  gate: null,
  gateReason: '',
  ...overrides,
})

describe('formatFaultCode', () => {
  it('pads driver codes to two hex digits', () => {
    expect(formatFaultCode(0x8)).toBe('0x08')
    expect(formatFaultCode(0x0a)).toBe('0x0A')
    expect(formatFaultCode(0x63)).toBe('0x63')
  })
})

describe('collectArmFaults', () => {
  it('maps per-joint driver codes to joints and highlights all of them', () => {
    const faults = collectArmFaults(
      armState({ errs: [1, 0x0a, 1, 0x0d, 1, 1, 1], fault: [{ joint: 2, errCode: 0x0a }, { joint: 4, errCode: 0x0d }] }),
      t,
    )
    expect(faults).toEqual([
      {
        id: 'joint-2-0x0A', kind: 'joint', joint: 2, targetLabel: 'J2',
        code: '0x0A', description: '过流', severity: 'critical',
      },
      {
        id: 'joint-4-0x0D', kind: 'joint', joint: 4, targetLabel: 'J4',
        code: '0x0D', description: '通讯丢失', severity: 'critical',
      },
    ])
  })

  it('falls back to per-axis errs when the merged fault list is absent', () => {
    const faults = collectArmFaults(armState({ errs: [1, 1, 0x0b], fault: [] }), t)
    expect(faults).toHaveLength(1)
    expect(faults[0]).toMatchObject({ kind: 'joint', joint: 3, code: '0x0B', description: 'MOS 过温' })
  })

  it('reports joint_fault bitmap axes as severed joints', () => {
    const faults = collectArmFaults(
      armState({ jointFault: 0b100, faultAxes: [2], faulted: true, state: 'fault', fault: [{ joint: 3, errCode: 0 }] }),
      t,
    )
    expect(faults).toEqual([
      {
        id: 'joint-3-severed', kind: 'joint', joint: 3, targetLabel: 'J3',
        code: '0x00', description: '断轴（关节被固件断开）', severity: 'critical',
      },
    ])
  })

  it('reports both the driver code and the severed-axis bit when a faulted joint has both', () => {
    const faults = collectArmFaults(
      armState({
        errs: [0x0a, 1],
        fault: [{ joint: 1, errCode: 0x0a }],
        jointFault: 0b01,
        faultAxes: [0],
        faulted: true,
        state: 'fault',
      }),
      t,
    )
    expect(faults.map((f) => [f.id, f.code, f.description])).toEqual([
      ['joint-1-0x0A', '0x0A', '过流'],
      ['joint-1-severed', '0x00', '断轴（关节被固件断开）'],
    ])
  })

  it('uses firmware per-axis reasons instead of the generic severed text', () => {
    const faults = collectArmFaults(
      armState({
        jointFault: 0b1000,
        faultAxes: [3],
        faulted: true,
        state: 'fault',
        faultDetailAvailable: true,
        faultReasons: [{ joint: 4, reason: 1, title: 'CAN 反馈丢失' }],
      }),
      t,
    )
    expect(faults).toEqual([
      {
        id: 'joint-4-ff-1', kind: 'joint', joint: 4, targetLabel: 'J4',
        code: 'FF-01', description: 'CAN 反馈丢失', severity: 'critical',
      },
    ])
    expect(buildFaultMarkers(faults)).toEqual([
      { target: 'joint', joint: 4, severity: 'critical', label: 'J4 · CAN 反馈丢失' },
    ])
  })

  it('keeps controller flags arm-level and ignores the healthy WD_TRIPPED bit', () => {
    const faults = collectArmFaults(
      armState({ flagNames: ['FAULT', 'WD_TRIPPED', 'TEMP_WARN', 'FB_STALE'] }),
      t,
    )
    expect(faults.map((f) => [f.kind, f.code, f.severity, f.targetLabel])).toEqual([
      ['arm', 'FAULT', 'critical', '机械臂'],
      ['arm', 'TEMP_WARN', 'warning', '机械臂'],
      ['arm', 'FB_STALE', 'critical', '机械臂'],
    ])
    expect(faults.every((f) => f.joint === undefined)).toBe(true)
  })

  it('falls back to an arm-level controller alert when faulted without details', () => {
    const faults = collectArmFaults(
      armState({ faulted: true, state: 'fault', flagNames: ['WD_TRIPPED'] }),
      t,
    )
    expect(faults).toEqual([
      {
        id: 'arm-controller-fault', kind: 'arm', targetLabel: '机械臂',
        code: 'FAULT', description: '控制器处于故障状态', severity: 'critical',
      },
    ])
  })

  it('returns nothing for a healthy state', () => {
    expect(collectArmFaults(armState({ errs: [0, 1, 1, 1, 1, 1, 1] }), t)).toEqual([])
    expect(collectArmFaults(null, t)).toEqual([])
  })
})

describe('collectGripperFaults', () => {
  it('maps gripper driver codes to the gripper', () => {
    expect(collectGripperFaults(gripperState({ errorCode: 0x0a }), null, t)).toEqual([
      {
        id: 'gripper-0x0A', kind: 'gripper', targetLabel: '夹爪',
        code: '0x0A', description: '过流', severity: 'critical',
      },
    ])
    expect(collectGripperFaults(gripperState({ errorCode: 0x0b }), null, t)[0].description).toBe('MOS 过温')
  })

  it('ignores healthy codes and reports a CAN link failure as arm-level', () => {
    expect(collectGripperFaults(gripperState({ errorCode: 1 }), null, t)).toEqual([])
    expect(collectGripperFaults(gripperState({ errorCode: 0 }), null, t)).toEqual([])

    const bus = collectGripperFaults(null, gripperConn(), t)
    expect(bus).toEqual([
      {
        id: 'arm-gripper-bus', kind: 'arm', targetLabel: '机械臂',
        code: 'LINK', description: '夹爪总线链路错误：socketcan down', severity: 'critical',
      },
    ])
  })
})

describe('buildFaultMarkers', () => {
  it('merges faults per target with the highest severity and skips arm-level alerts', () => {
    const faults = collectArmFaults(
      armState({
        errs: [0x0b, 1, 0x0a, 1, 1, 1, 1],
        fault: [{ joint: 1, errCode: 0x0b }, { joint: 3, errCode: 0x0a }],
        flagNames: ['FAULT'],
      }),
      t,
    )
    const markers = buildFaultMarkers(faults)
    expect(markers).toEqual([
      { target: 'joint', joint: 1, severity: 'critical', label: 'J1 · MOS 过温' },
      { target: 'joint', joint: 3, severity: 'critical', label: 'J3 · 过流' },
    ])
  })

  it('maps a gripper fault to the gripper marker', () => {
    const markers = buildFaultMarkers(collectGripperFaults(gripperState({ errorCode: 0x0c }), null, t))
    expect(markers).toEqual([
      { target: 'gripper', severity: 'critical', label: '夹爪 · 线圈过温' },
    ])
  })
})
