import { beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import {
  HOME_JOINTS,
  JOINT_JOG_INTERVAL_MS,
  JOINT_JOG_SPEED,
  JOINT_JOG_STEP_PCT,
  JOINT_LIMITS,
  NEXT_SEGMENT_MAX_ROT_RAD,
  NEXT_SEGMENT_MAX_TRANS_M,
  NEXT_SEGMENT_POINTS,
  READY_POSE_STORAGE_KEY,
  READY_POSE_STORAGE_VERSION,
  SEED_JOINT_PCT,
  describeArmFault,
  describeArmFaultParts,
  describeReadyPoseError,
  describeReadyPoseTargetError,
  fitJointPct,
  fitJoints,
  jointRangeLabel,
  jointTargetFrom,
  movelUnsettled,
  nextSegmentPoints,
  pctToRadNum,
  readStoredReadyPose,
  resolveReadyPose,
  validateReadyPose,
  writeStoredReadyPose,
} from './soloUtils'

// `describeArmFault` 现在收一个查表函数（见 `Translate`），下面强制中文再按中文断言 ——
// 词条本身就是它的输入，写死中文句子就等于把这一层当成没翻译过。
const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options) as string

describe('fitting per-axis values to the reported joint count', () => {
  it('trims a longer list and pads a shorter one', () => {
    expect(fitJoints([1, 2, 3], 2)).toEqual([1, 2])
    expect(fitJoints([1, 2, 3], 1)).toEqual([1])
    expect(fitJoints([1], 3)).toEqual([1, 0, 0])
    expect(fitJoints([], 2, 7)).toEqual([7, 7])
  })

  it('keeps a single-axis arm at one value', () => {
    expect(fitJoints([0, 0.5, 0, -1, 0, 0.6, 0], 1)).toEqual([0])
    expect(fitJointPct(SEED_JOINT_PCT, 1)).toEqual([SEED_JOINT_PCT[0]])
  })

  it('pads percentages with the built-in seeds instead of zero', () => {
    expect(fitJointPct([50], 3)).toEqual([50, SEED_JOINT_PCT[1], SEED_JOINT_PCT[2]])
    // 轴数超过内置表长时也不会变短（补 50%）
    expect(fitJointPct(SEED_JOINT_PCT, 9)).toHaveLength(9)
  })
})

describe('jointTargetFrom', () => {
  it('keeps the measured pose when no move is in flight', () => {
    expect(jointTargetFrom([10, 20, 30], null, 0, 60)).toEqual([60, 20, 30])
  })

  it('keeps an axis still travelling toward the in-flight target', () => {
    // J2 实测 20%，在途目标 50%：还在动，新命令必须继续把它送到 50%。
    expect(jointTargetFrom([10, 20, 30], [60, 50, 30], 0, 60))
      .toEqual([60, 50, 30])
  })

  it('uses the measured value for an axis that already arrived', () => {
    // J3 实测 29.5%，在途目标 30%：已经到位，不能把旧目标带进下一条命令。
    expect(jointTargetFrom([10, 20, 29.5], [60, 50, 30], 0, 60))
      .toEqual([60, 50, 29.5])
  })

  it('tolerates a sent target shorter than the measured pose', () => {
    expect(jointTargetFrom([10, 20, 30], [60], 0, 60)).toEqual([60, 20, 30])
  })
})

describe('jointRangeLabel', () => {
  it('names the range without writing "J1–J1" for a single-axis arm', () => {
    expect(jointRangeLabel(1)).toBe('J1')
    expect(jointRangeLabel(2)).toBe('J1–J2')
    expect(jointRangeLabel(7)).toBe('J1–J7')
  })
})

describe('nextSegmentPoints', () => {
  it('keeps the full 16 points when the step is small', () => {
    expect(nextSegmentPoints(0.001, false)).toBe(NEXT_SEGMENT_POINTS)   // 1 mm
    expect(nextSegmentPoints(Math.PI / 180, true)).toBe(NEXT_SEGMENT_POINTS) // 1°
  })

  it('caps the continuation at 50 mm / 20°', () => {
    expect(nextSegmentPoints(0.01, false)).toBe(5)      // 10 mm → 50 mm
    expect(nextSegmentPoints(0.025, false)).toBe(2)     // 25 mm → 50 mm
    expect(nextSegmentPoints(0.05, false)).toBe(1)      // 50 mm
    expect(nextSegmentPoints((5 * Math.PI) / 180, true)).toBe(4)   // 5° → 20°
    expect(nextSegmentPoints((10 * Math.PI) / 180, true)).toBe(2)  // 10° → 20°
    expect(nextSegmentPoints((30 * Math.PI) / 180, true)).toBe(1)  // 30°
  })

  it('never exceeds the cap unless a single step is already larger', () => {
    // 续段至少 1 点；若用户选的单步本身超过封顶（例如 30° > 20°），
    // 最多也只能走这一小步——这仍比 16×步长小一个数量级。
    for (const step of [0.001, 0.005, 0.01, 0.025, 0.05]) {
      const cap = Math.max(NEXT_SEGMENT_MAX_TRANS_M, step)
      expect(nextSegmentPoints(step, false) * step)
        .toBeLessThanOrEqual(cap + 1e-9)
    }
    for (const deg of [1, 5, 10, 15, 30]) {
      const step = (deg * Math.PI) / 180
      const cap = Math.max(NEXT_SEGMENT_MAX_ROT_RAD, step)
      expect(nextSegmentPoints(step, true) * step)
        .toBeLessThanOrEqual(cap + 1e-9)
    }
    expect(nextSegmentPoints(0, false)).toBe(NEXT_SEGMENT_POINTS)
  })
})

describe('movelUnsettled', () => {
  it('flags a segment that was accepted but did not settle on the target', () => {
    expect(movelUnsettled({ ok: true, settled: false })).toBe(true)
    expect(movelUnsettled({ ok: false })).toBe(true)
  })

  it('accepts settled segments and responses without settled information', () => {
    expect(movelUnsettled({ ok: true, settled: true })).toBe(false)
    // 旧版守护进程/测试替身没有 CartPlan 字段：不臆造失败。
    expect(movelUnsettled(null)).toBe(false)
    expect(movelUnsettled(undefined)).toBe(false)
    expect(movelUnsettled({ ok: true })).toBe(false)
  })
})

describe('joint jog step rate', () => {
  it('stays within what the 10% speed cap can track on Litearm1.12.3 firmware', () => {
    // 固件 speed_limit 1.75 rad/s × 点动倍率上限 10% = 0.175 rad/s；最广的关节量程
    // 约 5.62 rad（J3）。目标推进速度超过它，长按目标就会跑在手臂前面、松手拖尾
    // （PR #292 实机观察约 2 s）。
    const maxRangeRad = Math.max(...JOINT_LIMITS.map((r) => r.max - r.min))
    const pctPerSec = (JOINT_JOG_STEP_PCT * 1000) / JOINT_JOG_INTERVAL_MS
    const targetRadPerSec = (pctPerSec / 100) * maxRangeRad
    const trackableRadPerSec = 1.75 * JOINT_JOG_SPEED
    expect(targetRadPerSec).toBeCloseTo(0.1405, 4)
    expect(targetRadPerSec).toBeLessThan(trackableRadPerSec)
  })
})

describe('fallback joint limits', () => {
  //: 固件出厂默认的 7J 软限位。抄自 `litearm-tool-for-stm32/presets/current_master_defaults.yaml`
  //: （由固件 `defaults.c` 的 7J 表生成）与 `pylitearm/src/pylitearm/config/litearm.yaml` ——
  //: 就是说，回退量程必须**不比固件允许的范围宽**，否则滑条推到底就是在要求一个固件会拒绝
  //: 或钳住的角度（issue #133）。
  const FIRMWARE_SOFT_LIMITS: [number, number][] = [
    [-2.809547, 2.809547],
    [-1.727547, 1.727547],
    [-2.809547, 2.809547],
    [-3.071547, 0.017547],
    [-2.809547, 2.809547],
    [-1.553547, 1.553547],
    [-1.553547, 1.553547],
  ]

  it('is the firmware default table, axis by axis', () => {
    expect(JOINT_LIMITS).toHaveLength(FIRMWARE_SOFT_LIMITS.length)
    JOINT_LIMITS.forEach((range, i) => {
      expect([range.min, range.max]).toEqual(FIRMWARE_SOFT_LIMITS[i])
    })
  })

  it('maps a slider at 100% onto the firmware limit, not past it', () => {
    // 最坏的一轴：旧表给到 0.647 rad（37°），而固件在 0.017547 rad（1°）就停下。
    JOINT_LIMITS.forEach((_range, i) => {
      expect(pctToRadNum(0, i)).toBeCloseTo(FIRMWARE_SOFT_LIMITS[i][0], 9)
      expect(pctToRadNum(100, i)).toBeCloseTo(FIRMWARE_SOFT_LIMITS[i][1], 9)
      // 端点用浮点算出来会差最后一位（`min + (max - min)` 不保证退回 max），所以给个容差。
      expect(pctToRadNum(100, i)).toBeLessThanOrEqual(FIRMWARE_SOFT_LIMITS[i][1] + 1e-9)
      expect(pctToRadNum(0, i)).toBeGreaterThanOrEqual(FIRMWARE_SOFT_LIMITS[i][0] - 1e-9)
    })
    expect(JOINT_LIMITS[3].max).toBeLessThan(0.02)
  })
})

describe('describeArmFault with daemon state shapes', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('handles null, empty objects, and state with omitted repeated fields gracefully', () => {
    expect(describeArmFault(null, t)).toBeNull()
    expect(describeArmFault({} as any, t)).toBeNull()
    expect(describeArmFault({ state: 'ready', seq: 1 } as any, t)).toBeNull()
  })

  it('reports the faulted flag with its detail string', () => {
    expect(describeArmFault({ faulted: true, faultDetail: '到位超时' } as any, t)).toBe('控制器故障：到位超时')
    expect(describeArmFault({ faulted: true, faultDetail: '' } as any, t)).toBe('控制器处于故障状态')
  })

  it('maps per-joint driver fault codes to human labels', () => {
    expect(describeArmFault({ fault: [{ joint: 3, errCode: 0xa }], errs: [] } as any, t)).toBe('关节 3 驱动过流')
    expect(describeArmFault({ fault: [{ joint: 2, errCode: 99 }], errs: [] } as any, t)).toBe('关节 2 驱动故障（状态码 99）')
  })

  it('falls back to the per-axis errs and the jointFault bitmap', () => {
    expect(describeArmFault({ errs: [1, 9], fault: [] } as any, t)).toBe('关节 2 驱动欠压')
    expect(describeArmFault({ errs: [], jointFault: 2, faultDetailAvailable: false } as any, t))
      .toBe('关节故障位图：0x2')
  })

  it('shows firmware per-axis reasons with remedies and the arm hold reason', () => {
    const st = {
      errs: [1, 1, 1, 1, 1, 1, 1], fault: [], jointFault: 0b1000, faultAxes: [3],
      faultDetailAvailable: true, faultReasons: [{ joint: 4, reason: 1 }],
      dropHoldReason: 1,
    } as any
    expect(describeArmFault(st, t)).toBe(
      'J4：CAN 反馈丢失；整臂刚性持位：CAN 反馈丢失',
    )
    const parts = describeArmFaultParts(st, t)
    expect(parts[0]).toMatchObject({
      kind: 'joint', text: 'J4：CAN 反馈丢失',
      body: i18n.t('solo:fault.reason.feedbackStale.action'),
    })
    expect(parts[1]).toMatchObject({
      kind: 'hold', text: '整臂刚性持位：CAN 反馈丢失',
      body: i18n.t('solo:fault.dropHold.feedbackStale.action'),
    })
  })

  it('says the reason is unavailable when bit11 is set but no detail arrived', () => {
    const st = {
      errs: [1, 1], fault: [], jointFault: 0b10, faultAxes: [1],
      faultDetailAvailable: true, faultReasons: [],
    } as any
    expect(describeArmFault(st, t)).toBe('J2：原因不可知')
  })

  it('localizes the firmware reason and remedy in English', async () => {
    await i18n.changeLanguage('en')
    try {
      const st = {
        errs: [1], fault: [], jointFault: 1, faultAxes: [0],
        faultDetailAvailable: true, faultReasons: [{ joint: 1, reason: 6 }],
      } as any
      expect(describeArmFault(st, t)).toBe('J1: following error too large')
      expect(describeArmFaultParts(st, t)[0].body).toBe(
        i18n.t('solo:fault.reason.followingError.action'),
      )
    } finally {
      await i18n.changeLanguage('zh')
    }
  })
})

describe('ready/folded pose validation and persistence (issue #291)', () => {
  const custom = [0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7]

  it('accepts a finite pose whose length matches the arm and is inside the soft limits', () => {
    const result = validateReadyPose(custom, 7)
    expect(result).toEqual({ ok: true, joints: custom })
  })

  it('rejects a pose with the wrong joint count', () => {
    expect(validateReadyPose([0, 0, 0], 7)).toEqual({
      ok: false, reason: 'count', expected: 7, actual: 3,
    })
    expect(validateReadyPose(null, 7)).toEqual({
      ok: false, reason: 'count', expected: 7, actual: 0,
    })
  })

  it('rejects non-finite values and reports the 1-based joint', () => {
    const bad = [...custom]
    bad[2] = Number.NaN
    expect(validateReadyPose(bad, 7)).toEqual({ ok: false, reason: 'nonFinite', joint: 3 })
    const inf = [...custom]
    inf[0] = Number.POSITIVE_INFINITY
    expect(validateReadyPose(inf, 7)).toEqual({ ok: false, reason: 'nonFinite', joint: 1 })
  })

  it('rejects values outside the soft limits, honouring runtime limits when given', () => {
    const out = [...HOME_JOINTS]
    out[3] = 0.5 // J4 upper soft limit is 0.017547 rad
    const result = validateReadyPose(out, 7)
    expect(result).toMatchObject({
      ok: false,
      reason: 'outOfLimits',
      joint: 4,
      min: JOINT_LIMITS[3].min,
      max: JOINT_LIMITS[3].max,
    })

    // get_joint_params 读回的限位比内置表更窄时按实测限位判定。
    const narrow = Array.from({ length: 7 }, () => ({ min: -1, max: 1 }))
    expect(validateReadyPose(custom, 7, narrow).ok).toBe(true)
    const overNarrow = [...custom]
    overNarrow[0] = 1.2
    expect(validateReadyPose(overNarrow, 7, narrow)).toMatchObject({
      ok: false, reason: 'outOfLimits', joint: 1, value: 1.2,
    })
  })

  it('describes validation failures in the interface language', () => {
    const count = describeReadyPoseError(t, {
      ok: false, reason: 'count', expected: 7, actual: 6,
    })
    expect(count).toContain('7')
    expect(count).toContain('6')
    expect(describeReadyPoseError(t, { ok: false, reason: 'nonFinite', joint: 3 })).toContain('3')
    const limits = describeReadyPoseError(t, {
      ok: false, reason: 'outOfLimits', joint: 4, value: 0.5, min: -3.071547, max: 0.017547,
    })
    expect(limits).toContain('0.500')
    expect(limits).toContain('-3.072')
    expect(limits).toContain('0.018')
  })

  it('writes and reads a custom pose under the versioned key', () => {
    const storage = new Map<string, string>()
    const fake = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
    }
    expect(writeStoredReadyPose({ custom: true, joints: custom }, fake)).toBe(true)
    expect(storage.has(READY_POSE_STORAGE_KEY)).toBe(true)
    expect(JSON.parse(storage.get(READY_POSE_STORAGE_KEY)!)).toEqual({
      version: READY_POSE_STORAGE_VERSION,
      custom: true,
      joints: custom,
    })
    expect(readStoredReadyPose(fake)).toEqual({ custom: true, joints: custom })
  })

  it('falls back to default for missing, corrupt, wrong-version or invalid stored data', () => {
    const fallback = { custom: false, joints: null }
    const make = (raw: string | null) => ({
      getItem: () => raw,
    })
    expect(readStoredReadyPose(make(null))).toEqual(fallback)
    expect(readStoredReadyPose(make('{not json'))).toEqual(fallback)
    expect(readStoredReadyPose(make(JSON.stringify({ version: 2, custom: true, joints: custom })))).toEqual(fallback)
    expect(readStoredReadyPose(make(JSON.stringify({ version: 1, custom: true, joints: ['x'] })))).toEqual(fallback)
    expect(readStoredReadyPose(make(JSON.stringify({ version: 1, custom: true, joints: [] })))).toEqual(fallback)
    expect(readStoredReadyPose(make(JSON.stringify({ version: 1, custom: false })))).toEqual(fallback)
    expect(readStoredReadyPose(make(JSON.stringify([1, 2, 3])))).toEqual(fallback)
  })

  it('returns false from writeStoredReadyPose when storage throws and falls back on read errors', () => {
    const failingWrite = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError') },
    }
    expect(writeStoredReadyPose({ custom: true, joints: custom }, failingWrite)).toBe(false)
    expect(readStoredReadyPose({ getItem: () => { throw new Error('denied') } })).toEqual({
      custom: false,
      joints: null,
    })
  })

  it('survives a localStorage getter that throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    expect(descriptor?.configurable).toBe(true)
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage disabled')
      },
    })
    try {
      expect(readStoredReadyPose()).toEqual({ custom: false, joints: null })
      expect(writeStoredReadyPose({ custom: true, joints: custom })).toBe(false)
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    }
  })

  it('resolves a custom pose for the matching arm and falls back to HOME_JOINTS otherwise', () => {
    const stored = { custom: true, joints: custom }
    expect(resolveReadyPose(stored, 7)).toEqual({ joints: custom, custom: true })
    // 轴数不匹配：回退到按当前轴数裁剪的出厂默认姿态。
    expect(resolveReadyPose(stored, 1)).toEqual({ joints: [HOME_JOINTS[0]], custom: false })
    expect(resolveReadyPose(stored, 9)).toEqual({
      joints: [...HOME_JOINTS, 0, 0], custom: false,
    })
    // 存储里的自定义姿态越限时也回退默认。
    const outOfLimits = { custom: true, joints: [...custom.slice(0, 3), 0.5, ...custom.slice(4)] }
    expect(resolveReadyPose(outOfLimits, 7)).toEqual({ joints: HOME_JOINTS, custom: false })
    expect(resolveReadyPose({ custom: false, joints: null }, 7)).toEqual({
      joints: HOME_JOINTS, custom: false,
    })
  })

  it('returns no executable target when the fitted default pose violates current soft limits (#362)', () => {
    const narrow = Array.from({ length: 7 }, () => ({ min: -1, max: 1 }))
    narrow[1] = { min: -0.2, max: 0.2 }
    const expected = {
      joints: null,
      custom: false,
      failure: { ok: false, reason: 'outOfLimits', joint: 2, value: 0.5, min: -0.2, max: 0.2 },
    }
    expect(resolveReadyPose({ custom: false, joints: null }, 7, narrow)).toEqual(expected)
    // 不合法的自定义姿态回退到默认；默认同样越限时仍不可执行。
    const outOfLimits = { custom: true, joints: [2, ...custom.slice(1)] }
    expect(resolveReadyPose(outOfLimits, 7, narrow)).toEqual(expected)
    // 合法的自定义姿态不受影响。
    expect(resolveReadyPose({ custom: true, joints: custom }, 7, narrow)).toEqual({
      joints: custom,
      custom: true,
    })
  })

  it('describes an unrunnable default ready pose with the joint and limits', () => {
    const message = describeReadyPoseTargetError(t, {
      ok: false, reason: 'outOfLimits', joint: 2, value: 0.5, min: -0.2, max: 0.2,
    })
    expect(message).toContain('2')
    expect(message).toContain('0.500')
    expect(message).toContain('-0.200')
    expect(message).toContain('0.200')
  })

  it.each([
    [0.5, 0.49985, 0.4999],
    [-0.5, -0.4999, -0.49985],
    [0.0001, -1, 0],
    [-0.0001, 0, 1],
  ])('keeps target %s distinguishable from the rounded limits [%s, %s]', (value, min, max) => {
    const message = describeReadyPoseTargetError(t, {
      ok: false, reason: 'outOfLimits', joint: 2, value, min, max,
    })
    expect(message).toBe(t('solo:controlBar.readyPoseTargetInvalidLimits', {
      joint: 2, value: String(value), min: String(min), max: String(max),
    }))
  })
})
