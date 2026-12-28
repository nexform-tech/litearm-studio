/**
 * Wire types for the daemon's parameter tuning RPCs (``tuning_*`` / ``model_*``).
 *
 * The catalog is bilingual: every label/hint/detail carries both ``zh`` and
 * ``en`` so the page can switch language without refetching.
 */

export type LocalizedText = { zh: string; en: string }

export type TuningJointParam = {
  key: string
  unit: string
  lo: number
  hi: number
  decimals: number
  kind: 'ctrl' | 'limits' | 'vec'
  item: number
  safety: boolean
  integer: boolean
  hiByJoint: number[] | null
  label: LocalizedText
  role: LocalizedText
  hint: LocalizedText
  detail: LocalizedText
}

export type TuningGlobalParam = {
  key: string
  unit: string
  lo: number
  hi: number
  decimals: number
  item: number
  subs: number[]
  isArray: boolean
  model: boolean
  choices: number[] | null
  safety: boolean
  label: LocalizedText
  role: LocalizedText
  hint: LocalizedText
  detail: LocalizedText
}

export type TuningMotionParam = {
  key: 'speed_limit' | 'vel_max' | 'acc_max' | 'jerk'
  unit: string
  lo: number
  hi: number
  decimals: number
  hiByJoint: number[] | null
  label: LocalizedText
  hint: LocalizedText
}

export type TuningFfBit = {
  bit: number
  name: string
  label: LocalizedText
  detail: LocalizedText
}

export type TuningModelCatalog = {
  bodyKeys: string[]
  bodyLabels: { zh: string[]; en: string[] }
  bodyDecimals: number
  nbody: number
  jmN: number
  absMax: number
  maskWritten: number
}

export type TuningRelationRule = {
  leftKey: string
  rightKey: string
  strict: boolean
  containsCurrentQ?: boolean
}

export type TuningValidationRules = {
  modelValues: number[]
  relations: {
    limits: TuningRelationRule
    motion: TuningRelationRule
  }
}

export type TuningCatalog = {
  numJoints: number
  ffAllMask: number
  ffBits: TuningFfBit[]
  tauHardMax: number[]
  speedHwMax: number[]
  joints: TuningJointParam[]
  globals: TuningGlobalParam[]
  motion: TuningMotionParam[]
  model: TuningModelCatalog
  validation: TuningValidationRules
}

export type TuningModelStatus = {
  override: number
  staged_mask: number
  dirty: number
}

export type TuningModel = {
  body: number[][]
  jm: number[]
  status: TuningModelStatus
}

export type TuningMotionRow = {
  idx: number
  speed_limit: number
  vel_max: number
  acc_max: number
  jerk: number
}

export type TuningSnapshot = {
  joints: Array<Record<string, number | null>>
  global: Record<string, number | number[]>
  supported: { vec: number[]; scalar: number[] }
  readableJoints: number
  motion: { supported: boolean; joints: TuningMotionRow[] }
  modelSupported: boolean
}

export type TuningDiff = { label: string; old: number | null; new: number | null }

/**
 * Where a preset / HYY config comes from: a host path picked by the desktop
 * window, or the file's text read by the browser when no local window exists.
 */
export type TuningFileSource =
  | { path: string }
  | { name: string; content: string }

export type TuningPresetPreview = {
  path: string
  name: string
  snapshot: { joints: Array<Record<string, number | null>>; global: Record<string, number | number[]> }
  diffs: TuningDiff[]
}

export type TuningApplyResult = {
  joints: {
    ok: Array<{ key: string; joint: number; value: number }>
    fail: Array<{ key: string; joint: number; code: number | null }>
  }
  global: {
    ok: Record<string, number>
    fail: Record<string, number | null>
    mask: { ok: boolean; code: number | null; value: number } | null
  }
  save: { ok: boolean; code: number | null } | null
  saveRequested: boolean
}

export type TuningAsymmetry = {
  joint: number
  fc0: number
  fc1: number
  a: number
  b: number
  delta: number
  ratio: number | null
  infinite: boolean
  suspicious: boolean
}

export type TuningHyyPreview = {
  path: string
  name: string
  sha256_16: string
  version: string
  serial: string
  description: string
  snapshot: { joints: Array<Record<string, number | null>>; global: Record<string, number | number[]> }
  model: { body: number[][]; jm: number[] }
  frictionDiffs: TuningDiff[]
  modelDiffs: TuningDiff[]
  unmapped: Array<{ path: string; reason: string }>
  asymmetry: TuningAsymmetry[]
  suspicious: TuningAsymmetry[]
  notes: string[]
}

export type TuningHyyApplyResult = {
  friction: {
    ok: Array<{ key: string; joint: number; value: number }>
    fail: Array<{ key: string; joint: number; code: number | null }>
  }
  model: {
    frames: Array<{ kind: string; index: number; ok: boolean; code: number | null }>
    commit: { ok: boolean; code: number | null }
    aborted: { stage: string; index: number; code: number | null } | null
  } | null
  readbackDiffs: Array<{ label: string; want: number | null; got: number | string | null }>
  save: { ok: boolean; code: number | null } | null
  saveRequested: boolean
  modelNow: TuningModel | null
  sha256_16: string
  aborted?: { stage: string }
}
