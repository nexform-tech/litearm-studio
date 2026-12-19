import { beforeEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import {
  JOINT_JOG_INTERVAL_MS,
  JOINT_JOG_SPEED,
  JOINT_JOG_STEP_PCT,
  JOINT_LIMITS,
  NEXT_SEGMENT_MAX_ROT_RAD,
  NEXT_SEGMENT_MAX_TRANS_M,
  NEXT_SEGMENT_POINTS,
  SEED_JOINT_PCT,
  describeArmFault,
  fitJointPct,
  fitJoints,
  jointRangeLabel,
  jointTargetFrom,
  movelUnsettled,
  nextSegmentPoints,
  pctToRadNum,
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
    expect(describeArmFault({ errs: [], jointFault: 2 } as any, t)).toBe('关节故障位图：0x2')
  })
})
