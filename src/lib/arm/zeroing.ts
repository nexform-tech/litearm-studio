/**
 * Joint zero calibration (issue #273) — wire types and defensive normalization.
 *
 * The daemon drives the `litearm_auto_zero` library and broadcasts `zero_state`
 * snapshots (also sent in the handshake and returned by the `zero_state`
 * command). Every field is parsed defensively so an older daemon or a partial
 * frame cannot break the page.
 */

export const ZEROING_FW_MIN = '1.14.2'
export const ZEROING_FW_MIN_TUPLE = [1, 14, 2] as const
export const ZEROING_AXES_DEFAULT = [7, 6, 5, 4, 3, 2, 1] as const

export type ZeroingMode = 'auto' | 'manual' | 'home' | null

export type ZeroingAxisResult = {
  axis: number
  /** written | seek_only | verify_failed | failed (unknown values stay as-is). */
  status: string
  code: string | null
  detail: string
  qAfter: number | null
}

export type ZeroingErrorState = {
  reason: string
  message: string
  messageEn: string
  detail: Record<string, unknown>
}

export type ZeroingState = {
  rev: number
  active: boolean
  phase: string
  mode: ZeroingMode
  axis: number | null
  side: number | null
  index: number | null
  total: number | null
  axes: number[] | null
  q: number | null
  manualAxis: number | null
  holding: boolean
  results: ZeroingAxisResult[]
  ok: boolean | null
  cancelled: boolean
  error: ZeroingErrorState | null
}

export const EMPTY_ZEROING_STATE: ZeroingState = {
  rev: 0,
  active: false,
  phase: 'idle',
  mode: null,
  axis: null,
  side: null,
  index: null,
  total: null,
  axes: null,
  q: null,
  manualAxis: null,
  holding: false,
  results: [],
  ok: null,
  cancelled: false,
  error: null,
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function int(v: unknown): number | null {
  const n = num(v)
  return n === null ? null : Math.trunc(n)
}

function nullableStr(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function ints(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null
  const out: number[] = []
  for (const item of v) {
    const n = int(item)
    if (n !== null) out.push(n)
  }
  return out
}

function normalizeResult(raw: unknown): ZeroingAxisResult | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const axis = int(r.axis)
  if (axis === null) return null
  return {
    axis,
    status: typeof r.status === 'string' ? r.status : 'failed',
    code: nullableStr(r.code),
    detail: typeof r.detail === 'string' ? r.detail : '',
    qAfter: num(r.qAfter),
  }
}

function normalizeError(raw: unknown): ZeroingErrorState | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  return {
    reason: typeof r.reason === 'string' ? r.reason : 'failed',
    message: typeof r.message === 'string' ? r.message : '',
    messageEn: typeof r.messageEn === 'string' ? r.messageEn : '',
    detail:
      r.detail && typeof r.detail === 'object' && !Array.isArray(r.detail)
        ? (r.detail as Record<string, unknown>)
        : {},
  }
}

export function normalizeZeroingState(raw: unknown): ZeroingState {
  if (!raw || typeof raw !== 'object') return EMPTY_ZEROING_STATE
  const r = raw as Record<string, unknown>
  const results = Array.isArray(r.results)
    ? r.results.map(normalizeResult).filter((x): x is ZeroingAxisResult => x !== null)
    : []
  const mode =
    r.mode === 'auto' || r.mode === 'manual' || r.mode === 'home' ? r.mode : null
  const ok = typeof r.ok === 'boolean' ? r.ok : null
  return {
    rev: int(r.rev) ?? 0,
    active: r.active === true,
    phase: typeof r.phase === 'string' && r.phase ? r.phase : 'idle',
    mode,
    axis: int(r.axis),
    side: int(r.side),
    index: int(r.index),
    total: int(r.total),
    axes: ints(r.axes),
    q: num(r.q),
    manualAxis: int(r.manualAxis),
    holding: r.holding === true,
    results,
    ok,
    cancelled: r.cancelled === true,
    error: normalizeError(r.error),
  }
}

/**
 * True when the firmware string reports >= 1.14.2 (0x0C motor zero + 0x23 RAM
 * limit widening). Unknown/unparseable versions are treated as unsupported.
 */
export function firmwareSupportsZeroing(firmware: string | null | undefined): boolean {
  if (!firmware) return false
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(firmware)
  if (!m) return false
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (let i = 0; i < 3; i++) {
    if (parts[i] > ZEROING_FW_MIN_TUPLE[i]) return true
    if (parts[i] < ZEROING_FW_MIN_TUPLE[i]) return false
  }
  return true
}

export function zeroingResultIsOk(result: ZeroingAxisResult): boolean {
  return result.status === 'written'
}

/** Extract the stable `reason` from a daemon CommandError (if present). */
export function zeroingErrorReason(err: unknown): string | null {
  const e = err as { err?: { reason?: unknown }; reason?: unknown } | null
  const reason = e?.err?.reason ?? e?.reason
  return typeof reason === 'string' && reason ? reason : null
}

/** Extract structured detail from a daemon CommandError (if present). */
export function zeroingErrorDetail(err: unknown): Record<string, unknown> {
  const e = err as { err?: { detail?: unknown } } | null
  const detail = e?.err?.detail
  return detail && typeof detail === 'object' && !Array.isArray(detail)
    ? (detail as Record<string, unknown>)
    : {}
}
