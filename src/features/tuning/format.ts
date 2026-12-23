import type { TFunction } from 'i18next'
import type { TuningMotionParam } from '@/lib/arm'
import type { ValidationError } from './validation'

/** Localized text for a firmware ERR code (``null`` = timeout / no reply). */
export function firmwareCodeText(t: TFunction, code: number | null | undefined): string {
  if (code == null) return t('tuning:firmwareCodes.timeout')
  if (code >= 0 && code <= 7) return t(`tuning:firmwareCodes.${code}`)
  return t('tuning:firmwareCodes.code', { hex: code.toString(16).toUpperCase().padStart(2, '0') })
}

export function validationErrorText(t: TFunction, error: ValidationError): string {
  switch (error.kind) {
    case 'notNumber':
      return t('tuning:validation.notNumber')
    case 'nan':
      return t('tuning:validation.nan')
    case 'inf':
      return t('tuning:validation.inf')
    case 'range':
      return t('tuning:validation.range', {
        lo: Number(error.lo.toPrecision(6)),
        hi: Number(error.hi.toPrecision(6)),
      })
    case 'integer':
      return t('tuning:validation.integer')
    case 'choices':
      return t('tuning:validation.choices', { choices: error.choices.join(' / ') })
    case 'model':
      return t('tuning:validation.model')
    case 'motionRelation':
      return t('tuning:validation.motionRelation', { vel: error.vel })
    case 'limitsRelation':
      return t('tuning:validation.limitsRelation')
    case 'limitsExcludeQ':
      return t('tuning:validation.limitsExcludeQ', {
        q: error.q.toFixed(4),
        qmin: error.qmin.toFixed(4),
        qmax: error.qmax.toFixed(4),
      })
  }
}

export function unmappedReasonText(t: TFunction, reason: string): string {
  return t(`tuning:diff.unmappedReasons.${reason}`, { defaultValue: reason })
}

export function writePortText(
  t: TFunction,
  param: { kind?: string; item?: number },
): string {
  if (param.kind === 'ctrl') return t('tuning:table.write.ctrl')
  if (param.kind === 'limits') return t('tuning:table.write.limits')
  return t('tuning:table.write.vec', { item: param.item })
}

export function motionRangeText(
  t: TFunction,
  mp: TuningMotionParam,
  jointIdx: number,
): string {
  const hi = mp.hiByJoint && jointIdx < mp.hiByJoint.length ? mp.hiByJoint[jointIdx] : mp.hi
  return t('tuning:table.range', { lo: mp.lo, hi, unit: mp.unit })
}
