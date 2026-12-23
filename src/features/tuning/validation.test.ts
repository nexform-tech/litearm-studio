import { describe, expect, it } from 'vitest'
import {
  formatLeafValue,
  parseNumber,
  sameF32,
  validateGlobalCell,
  validateJointCell,
  validateMotionCell,
  validateValue,
} from './validation'
import { makeCatalog } from './testFixtures'

const catalog = makeCatalog()

describe('tuning validation', () => {
  it('parses numbers and rejects empty, NaN and non-finite input', () => {
    expect(parseNumber(' 1.25 ')).toEqual({ value: 1.25 })
    expect(parseNumber('')).toEqual({ error: 'notNumber' })
    expect(parseNumber('abc')).toEqual({ error: 'notNumber' })
    expect(parseNumber('NaN')).toEqual({ error: 'nan' })
    expect(parseNumber('Infinity')).toEqual({ error: 'inf' })
  })

  it('applies per-joint tau_max and jf_vel_max caps and integer flags', () => {
    const tau = catalog.joints.find((p) => p.key === 'tau_max')!
    expect(validateJointCell(catalog, tau, 0, '97').error).toBeNull()
    expect(validateJointCell(catalog, tau, 0, '97.1').error?.kind).toBe('range')
    expect(validateJointCell(catalog, tau, 2, '40').error).toBeNull()
    expect(validateJointCell(catalog, tau, 2, '40.1').error?.kind).toBe('range')
    expect(validateJointCell(catalog, tau, 4, '12.5').error).toBeNull()
    expect(validateJointCell(catalog, tau, 4, '13').error?.kind).toBe('range')

    const jf = catalog.joints.find((p) => p.key === 'jf_vel_max')!
    expect(validateJointCell(catalog, jf, 0, '6.283').error).toBeNull()
    expect(validateJointCell(catalog, jf, 0, '6.5').error?.kind).toBe('range')

    const cycles = catalog.joints.find((p) => p.key === 'temp_warning_cycles')!
    expect(validateJointCell(catalog, cycles, 0, '5').error).toBeNull()
    expect(validateJointCell(catalog, cycles, 0, '5.5').error?.kind).toBe('integer')
  })

  it('validates global choices and friction_model', () => {
    const rate = catalog.globals.find((g) => g.key === 'status_rate_hz')!
    expect(validateGlobalCell(rate, '300').error).toBeNull()
    expect(validateGlobalCell(rate, '150').error?.kind).toBe('choices')
    const model = catalog.globals.find((g) => g.key === 'friction_model')!
    expect(validateGlobalCell(model, '2').error).toBeNull()
    expect(validateGlobalCell(model, '3').error?.kind).toBe('model')
    expect(validateValue('Infinity', { lo: 0, hi: 1 }).error?.kind).toBe('inf')
  })

  it('validates motion limits against per-joint hardware caps', () => {
    const vel = catalog.motion.find((m) => m.key === 'vel_max')!
    expect(validateMotionCell(vel, 0, '6.283').error).toBeNull()
    expect(validateMotionCell(vel, 0, '20').error?.kind).toBe('range')
    expect(validateMotionCell(vel, 4, '20.944').error).toBeNull()
  })

  it('compares float32 values and formats leaves', () => {
    expect(sameF32(0.7516675845629472, 0.7516675591468811)).toBe(true)
    expect(formatLeafValue(catalog, 'J1.kp', 50)).toBe('50.0')
    expect(formatLeafValue(catalog, 'global.ff_mask', 447)).toBe('447 (0x1BF)')
    expect(formatLeafValue(catalog, 'global.gravity[0]', -9.81)).toBe('-9.810')
    expect(formatLeafValue(catalog, 'motion.J1.vel_max', 4)).toBe('4.000')
    expect(formatLeafValue(catalog, 'B1.m', 1.234567891)).toBe('1.23456789')
  })
})
