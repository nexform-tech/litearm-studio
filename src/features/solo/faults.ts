import type { GripperConnInfo, GripperState, RobotState } from '@/lib/arm'
import type { ViewportFaultMarker, ViewportFaultSeverity } from '@/components/robotModel'
import { faultReasonByJoint, firmwareReasonTitle } from './soloUtils'

/** Translate function passed by callers (same shape as i18next's `t`). */
export type FaultTranslate = (key: string, options?: Record<string, unknown>) => string

export type FaultSeverity = ViewportFaultSeverity
/** Which part of the machine a fault belongs to; `arm` is an arm-level alert. */
export type FaultKind = 'joint' | 'gripper' | 'arm'

export type ActiveFault = {
  /** Stable key for list rendering and selection. */
  id: string
  kind: FaultKind
  /** 1-based joint number when `kind === 'joint'`. */
  joint?: number
  /** Localized target name, e.g. `J3`, `Gripper`, `Arm`. */
  targetLabel: string
  /** Machine code shown to the operator (driver/gripper code in hex or firmware flag). */
  code: string
  /** Decoded meaning in the interface language. */
  description: string
  severity: FaultSeverity
}

type CodeInfo = { key: string; severity: FaultSeverity }

/**
 * DM-series driver status code → meaning + severity (arm joints and gripper share
 * the same table). `0` = disabled and `1` = enabled are healthy; `>= 0x08` are
 * latched driver faults.
 */
export const DRIVER_ERROR_CODES: Record<number, CodeInfo> = {
  0x08: { key: 'solo:fault.motor.overvoltage', severity: 'critical' },
  0x09: { key: 'solo:fault.motor.undervoltage', severity: 'critical' },
  0x0a: { key: 'solo:fault.motor.overcurrent', severity: 'critical' },
  0x0b: { key: 'solo:fault.motor.mosOvertemp', severity: 'critical' },
  0x0c: { key: 'solo:fault.motor.coilOvertemp', severity: 'critical' },
  0x0d: { key: 'solo:fault.motor.commsLost', severity: 'critical' },
  0x0e: { key: 'solo:fault.motor.overload', severity: 'critical' },
}

/**
 * Firmware controller flags (`RobotState.flagNames`) are arm-level alerts: they
 * cannot be attributed to one joint. `WD_TRIPPED` is the idle command-watchdog
 * indicator that stays lit on a healthy enabled arm, so it is deliberately not a
 * fault.
 */
export const ARM_FLAG_CODES: Record<string, CodeInfo | null> = {
  FAULT: { key: 'solo:fault.flags.fault', severity: 'critical' },
  WD_TRIPPED: null,
  FB_STALE: { key: 'solo:fault.flags.fbStale', severity: 'critical' },
  TEMP_WARN: { key: 'solo:fault.flags.tempWarn', severity: 'warning' },
  POS_VIOL: { key: 'solo:fault.flags.posViol', severity: 'critical' },
  OVERSPEED: { key: 'solo:fault.flags.overspeed', severity: 'critical' },
}

const OK_ERROR_CODES = new Set([0, 1])

/** Render a driver/firmware error code as `0x0A`. */
export function formatFaultCode(code: number): string {
  return `0x${Math.trunc(code).toString(16).toUpperCase().padStart(2, '0')}`
}

/**
 * Active faults from the arm state: per-joint driver codes, the firmware
 * `joint_fault` ("断轴") bitmap, and arm-level controller flags. Codes that cannot
 * be attributed to a single joint stay arm-level (`kind: 'arm'`) — the 3D view
 * must not highlight an arbitrary joint for them.
 */
export function collectArmFaults(
  st: RobotState | null | undefined,
  t: FaultTranslate,
): ActiveFault[] {
  if (!st) return []
  const out: ActiveFault[] = []
  const armLabel = t('solo:fault.armLabel')

  // Per-joint driver error codes (>= 0x08). Prefer the daemon's merged `fault`
  // list; fall back to per-axis `errs` when that list is missing.
  const errByJoint = new Map<number, number>()
  const faultList = Array.isArray(st.fault) ? st.fault : []
  for (const f of faultList) {
    if (Number.isInteger(f.joint) && f.joint >= 1 && Number.isFinite(f.errCode) && f.errCode >= 8) {
      errByJoint.set(f.joint, f.errCode)
    }
  }
  const errs = Array.isArray(st.errs) ? st.errs : []
  errs.forEach((code, i) => {
    if (Number.isFinite(code) && code >= 8 && !errByJoint.has(i + 1)) errByJoint.set(i + 1, code)
  })

  // Firmware `joint_fault` bitmap ("断轴"): 0-based axis index in `faultAxes` and
  // the bits of `jointFault`; daemon's `fault` list also reports severed axes with
  // `errCode: 0`.
  const severed = new Set<number>()
  for (const axis of Array.isArray(st.faultAxes) ? st.faultAxes : []) {
    if (Number.isInteger(axis) && axis >= 0) severed.add(axis + 1)
  }
  const jointFault = Number.isFinite(st.jointFault) ? st.jointFault : 0
  for (let i = 0; i < 16; i++) {
    if (jointFault & (1 << i)) severed.add(i + 1)
  }
  for (const f of faultList) {
    if (Number.isInteger(f.joint) && f.joint >= 1 && f.errCode === 0) severed.add(f.joint)
  }

  // Firmware per-axis fault reasons (0x51 query, or 1.12.2 status frame): the
  // localized reason replaces the generic "severed" text when available.
  const reasonByJoint = faultReasonByJoint(st)

  const jointNumbers = [...new Set([
    ...errByJoint.keys(), ...severed, ...reasonByJoint.keys(),
  ])].sort((a, b) => a - b)
  for (const joint of jointNumbers) {
    const targetLabel = `J${joint}`
    const errCode = errByJoint.get(joint)
    if (errCode !== undefined) {
      const info = DRIVER_ERROR_CODES[errCode]
      const code = formatFaultCode(errCode)
      out.push({
        id: `joint-${joint}-${code}`,
        kind: 'joint',
        joint,
        targetLabel,
        code,
        description: info
          ? t(info.key)
          : t('solo:fault.unknownDriverCode', { code }),
        severity: info?.severity ?? 'critical',
      })
    }
    const reason = reasonByJoint.get(joint)
    if (reason !== undefined) {
      const hex = reason.reason.toString(16).toUpperCase().padStart(2, '0')
      out.push({
        id: `joint-${joint}-ff-${reason.reason}`,
        kind: 'joint',
        joint,
        targetLabel,
        code: `FF-${hex}`,
        description: firmwareReasonTitle(reason, t),
        severity: 'critical',
      })
    } else if (severed.has(joint)) {
      out.push({
        id: `joint-${joint}-severed`,
        kind: 'joint',
        joint,
        targetLabel,
        code: '0x00',
        description: t('solo:fault.severed'),
        severity: 'critical',
      })
    }
  }

  // Arm-level controller flags — never mapped onto a joint.
  const flags = Array.isArray(st.flagNames) ? st.flagNames : []
  const seenFlags = new Set<string>()
  for (const flag of flags) {
    if (!flag || seenFlags.has(flag)) continue
    seenFlags.add(flag)
    const mapped = Object.hasOwn(ARM_FLAG_CODES, flag) ? ARM_FLAG_CODES[flag] : undefined
    if (mapped === null) continue
    if (mapped) {
      out.push({
        id: `arm-flag-${flag}`,
        kind: 'arm',
        targetLabel: armLabel,
        code: flag,
        description: t(mapped.key),
        severity: mapped.severity,
      })
    } else {
      out.push({
        id: `arm-flag-${flag}`,
        kind: 'arm',
        targetLabel: armLabel,
        code: flag,
        description: t('solo:fault.unknownFlag'),
        severity: 'critical',
      })
    }
  }

  // The controller reports fault without a flag or axis explaining it (for
  // example EMERGENCY mode without the FAULT bit): show a generic arm alert.
  if (out.length === 0 && (st.faulted || st.state === 'fault')) {
    out.push({
      id: 'arm-controller-fault',
      kind: 'arm',
      targetLabel: armLabel,
      code: 'FAULT',
      description: t('solo:fault.controller'),
      severity: 'critical',
    })
  }

  return out
}

/**
 * Active faults from the gripper: its driver error code maps to the gripper, while
 * a CAN-link connection failure is a bus-level alert (`kind: 'arm'`).
 */
export function collectGripperFaults(
  state: GripperState | null | undefined,
  conn: GripperConnInfo | null | undefined,
  t: FaultTranslate,
): ActiveFault[] {
  const out: ActiveFault[] = []

  if (state) {
    const code = Number(state.errorCode)
    if (Number.isFinite(code) && !OK_ERROR_CODES.has(code)) {
      const hex = formatFaultCode(code)
      const info = DRIVER_ERROR_CODES[code]
      out.push({
        id: `gripper-${hex}`,
        kind: 'gripper',
        targetLabel: t('solo:fault.gripperLabel'),
        code: hex,
        description: info
          ? t(info.key)
          : t('solo:fault.unknownDriverCode', { code: hex }),
        severity: info?.severity ?? 'critical',
      })
    }
  }

  if (conn && conn.status === 'error') {
    const detail = typeof conn.error === 'string' ? conn.error.trim() : ''
    out.push({
      id: 'arm-gripper-bus',
      kind: 'arm',
      targetLabel: t('solo:fault.armLabel'),
      code: 'LINK',
      description: detail
        ? t('solo:fault.gripperBusErrorDetail', { detail })
        : t('solo:fault.gripperBusError'),
      severity: 'critical',
    })
  }

  return out
}

/**
 * Group active faults into 3D markers: one per joint/gripper, with the highest
 * severity and all decoded meanings joined into the label. Arm-level faults
 * produce no marker.
 */
export function buildFaultMarkers(faults: ActiveFault[]): ViewportFaultMarker[] {
  const groups = new Map<
    string,
    {
      kind: 'joint' | 'gripper'
      joint?: number
      targetLabel: string
      severity: FaultSeverity
      descriptions: string[]
    }
  >()

  for (const fault of faults) {
    if (fault.kind === 'arm') continue
    const key = fault.kind === 'gripper' ? 'gripper' : `joint-${fault.joint}`
    const existing = groups.get(key)
    if (existing) {
      existing.descriptions.push(fault.description)
      if (fault.severity === 'critical') existing.severity = 'critical'
    } else {
      groups.set(key, {
        kind: fault.kind,
        joint: fault.joint,
        targetLabel: fault.targetLabel,
        severity: fault.severity,
        descriptions: [fault.description],
      })
    }
  }

  return [...groups.values()].map((group): ViewportFaultMarker => {
    const label = `${group.targetLabel} · ${group.descriptions.join(' / ')}`
    if (group.kind === 'gripper') {
      return { target: 'gripper', severity: group.severity, label }
    }
    return { target: 'joint', joint: group.joint ?? 1, severity: group.severity, label }
  })
}
