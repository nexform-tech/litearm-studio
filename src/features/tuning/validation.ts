import type {
  LocalizedText,
  TuningCatalog,
  TuningGlobalParam,
  TuningJointParam,
  TuningMotionParam,
  TuningRelationRule,
  TuningValidationRules,
} from '@/lib/arm'

export type ValidationError =
  | { kind: 'notNumber' }
  | { kind: 'nan' }
  | { kind: 'inf' }
  | { kind: 'range'; lo: number; hi: number; value: number }
  | { kind: 'integer'; value: number }
  | { kind: 'choices'; choices: number[]; value: number }
  | { kind: 'model'; value: number }
  | { kind: 'motionRelation'; speed: number; vel: number }
  | { kind: 'limitsRelation'; qmin: number; qmax: number }
  | { kind: 'limitsExcludeQ'; q: number; qmin: number; qmax: number }

export type ParsedNumber = { value: number } | { error: 'notNumber' | 'nan' | 'inf' }

/** Firmware stores float32; compare at that precision so 20.944 == float32(20.944). */
export function f32(v: number): number {
  return Math.fround(v)
}

export function parseNumber(raw: string): ParsedNumber {
  const text = raw.trim()
  if (text === '') return { error: 'notNumber' }
  const lower = text.toLowerCase()
  if (lower === 'nan') return { error: 'nan' }
  if (lower === 'infinity' || lower === '+infinity' || lower === '-infinity' || lower === 'inf' || lower === '+inf' || lower === '-inf') {
    return { error: 'inf' }
  }
  const n = Number(text)
  if (Number.isNaN(n)) return { error: 'notNumber' }
  if (!Number.isFinite(n)) return { error: 'inf' }
  return { value: n }
}

export function validateValue(
  raw: string,
  spec: {
    lo: number
    hi: number
    integer?: boolean
    choices?: number[] | null
    model?: boolean
    modelValues?: readonly number[]
  },
): { value: number; error: null } | { value: null; error: ValidationError } {
  const parsed = parseNumber(raw)
  if ('error' in parsed) return { value: null, error: { kind: parsed.error } }
  const v = f32(parsed.value)
  if (spec.model) {
    if (spec.modelValues?.some((m) => f32(m) === v)) return { value: parsed.value, error: null }
    return { value: null, error: { kind: 'model', value: v } }
  }
  if (spec.choices && spec.choices.length > 0) {
    if (spec.choices.some((c) => f32(c) === v)) return { value: parsed.value, error: null }
    return { value: null, error: { kind: 'choices', choices: spec.choices, value: v } }
  }
  if (spec.integer && v !== Math.trunc(v)) {
    return { value: null, error: { kind: 'integer', value: v } }
  }
  if (!(f32(spec.lo) <= v && v <= f32(spec.hi))) {
    return { value: null, error: { kind: 'range', lo: spec.lo, hi: spec.hi, value: v } }
  }
  return { value: parsed.value, error: null }
}

export function effectiveJointHi(
  param: TuningJointParam,
  jointIdx: number,
): number {
  if (param.hiByJoint && jointIdx >= 0 && jointIdx < param.hiByJoint.length) {
    return param.hiByJoint[jointIdx]
  }
  return param.hi
}

export function effectiveMotionHi(
  param: TuningMotionParam,
  jointIdx: number,
): number {
  if (param.hiByJoint && jointIdx >= 0 && jointIdx < param.hiByJoint.length) {
    return param.hiByJoint[jointIdx]
  }
  return param.hi
}

export function validateJointCell(
  param: TuningJointParam,
  jointIdx: number,
  raw: string,
): { value: number; error: null } | { value: null; error: ValidationError } {
  return validateValue(raw, {
    lo: param.lo,
    hi: effectiveJointHi(param, jointIdx),
    integer: param.integer,
  })
}

export function validateMotionCell(
  param: TuningMotionParam,
  jointIdx: number,
  raw: string,
): { value: number; error: null } | { value: null; error: ValidationError } {
  return validateValue(raw, {
    lo: param.lo,
    hi: effectiveMotionHi(param, jointIdx),
  })
}

export function validateGlobalCell(
  param: TuningGlobalParam,
  raw: string,
  rules: TuningValidationRules,
): { value: number; error: null } | { value: null; error: ValidationError } {
  return validateValue(raw, {
    lo: param.lo,
    hi: param.hi,
    choices: param.choices,
    model: param.model,
    modelValues: rules.modelValues,
  })
}

function relationViolated(rule: TuningRelationRule, left: number, right: number): boolean {
  return rule.strict ? left >= right : left > right
}

export function checkLimitsRelation(
  rule: TuningRelationRule,
  qmin: number,
  qmax: number,
): ValidationError | null {
  if (!relationViolated(rule, qmin, qmax)) return null
  return { kind: 'limitsRelation', qmin, qmax }
}

export function checkLimitsExcludeQ(
  rule: TuningRelationRule,
  qmin: number,
  qmax: number,
  q: number,
): ValidationError | null {
  if (!rule.containsCurrentQ) return null
  if (q >= qmin && q <= qmax) return null
  return { kind: 'limitsExcludeQ', q, qmin, qmax }
}

export function checkMotionRelation(
  rule: TuningRelationRule,
  speed: number,
  vel: number,
): ValidationError | null {
  if (!relationViolated(rule, speed, vel)) return null
  return { kind: 'motionRelation', speed, vel }
}

export function sameF32(a: number, b: number): boolean {
  return f32(a) === f32(b)
}

export function formatNumber(v: number, decimals: number): string {
  return v.toFixed(decimals)
}

export function localized(text: LocalizedText | undefined, lang: string): string {
  if (!text) return ''
  return lang.startsWith('en') ? text.en || text.zh : text.zh || text.en
}

/** Decimal places for a flattened leaf label (J1.kp, global.gravity[0], B1.m, …). */
export function leafDecimals(catalog: TuningCatalog, label: string): number {
  if (label.startsWith('B') || label.startsWith('jm.')) return catalog.model.bodyDecimals
  if (label.startsWith('motion.')) {
    const key = label.split('.').pop() ?? ''
    return catalog.motion.find((p) => p.key === key)?.decimals ?? 3
  }
  if (label.startsWith('J')) {
    const key = label.split('.')[1] ?? ''
    return catalog.joints.find((p) => p.key === key)?.decimals ?? 4
  }
  if (label.startsWith('global.')) {
    const rest = label.slice('global.'.length)
    if (rest === 'ff_mask') return 0
    const key = rest.split('[')[0]
    return catalog.globals.find((p) => p.key === key)?.decimals ?? 4
  }
  return 4
}

export function formatLeafValue(
  catalog: TuningCatalog,
  label: string,
  value: number | null | undefined,
): string {
  if (value == null) return '—'
  if (label.endsWith('ff_mask')) {
    const n = Math.trunc(value)
    return `${n} (0x${n.toString(16).toUpperCase()})`
  }
  const decimals = leafDecimals(catalog, label)
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value)
  return value.toFixed(decimals)
}

export function isSafetyLeaf(catalog: TuningCatalog, label: string): boolean {
  if (label.startsWith('J')) {
    const key = label.split('.')[1] ?? ''
    return catalog.joints.find((p) => p.key === key)?.safety === true
  }
  if (label.startsWith('global.')) {
    const key = label.slice('global.'.length).split('[')[0]
    return catalog.globals.find((p) => p.key === key)?.safety === true
  }
  return false
}
