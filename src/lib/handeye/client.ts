/**
 * 手眼标定 (离线流程) 的 daemon 客户端。
 *
 * 与 `GripperClient` 一样共用 `armClient.socket`: daemon 的 `/ws` 只有一条连接、
 * 一个命令 id 空间。这里的命令走 `handeye.*` 前缀, 状态由两个来源更新:
 *
 * - 握手/广播帧 `handeye_state` (daemon 在每次状态变化时推一份完整快照);
 * - 每条命令的 `res` 应答本身就是同一份快照 (这里同样落一次)。
 *
 * 算法、检测与导出都在 `litearm-hand-eye-calibration` 库里; 这里只做类型与订阅。
 */
import { armClient } from '@/lib/arm/client'
import type { DaemonSocket } from '@/lib/arm/socket'

export type HandeyeMode = 'eye_in_hand' | 'eye_to_hand'
export type HandeyeQuality = 'excellent' | 'good' | 'usable' | 'low'
export type HandeyeViewStatus = 'pass' | 'undetected' | 'excluded' | 'low_corners' | 'high_error'

export type HandeyeDatasetInfo = {
  name: string
  root: string
  source: 'demo' | 'path' | null
  samples: number
  width: number
  height: number
  warnings: string[]
}

export type HandeyeBoardInfo = {
  squaresX: number
  squaresY: number
  cornerCount: number
  squareLengthMm: number
  markerLengthMm: number
  dictionary: string
  layoutName: string
  physicalWidthMm: number
  physicalHeightMm: number
}

export type HandeyeIntrinsicsSource = 'dataset' | 'factory' | 'json' | 'saved' | 'calibrated'

export type HandeyeAdaptation = {
  original?: string
  status?: string
  max_px?: number
  roundtrip_px?: number
}

export type HandeyeIntrinsicsMeta = {
  backend?: string
  name?: string
  path?: string
  serial?: string
  device?: string
  file?: string
  adaptation?: HandeyeAdaptation
}

export type HandeyeIntrinsicsInfo = {
  source: HandeyeIntrinsicsSource
  width: number
  height: number
  matrix: number[][]
  distortion: number[]
  meta: HandeyeIntrinsicsMeta
  rms: number | null
}

export type HandeyeCameraSizeProfile = {
  width: number
  height: number
  source: 'factory' | 'saved' | null
  K: number[][] | null
  dist: number[] | null
  rms: number | null
  file: string | null
  adaptation: HandeyeAdaptation | null
  warning: string | null
}

export type HandeyeCamera = {
  backend: string
  name: string
  path: string
  preferred: [number, number] | null
  sizes: HandeyeCameraSizeProfile[]
}

export type HandeyeCameraScan = { cameras: HandeyeCamera[]; errors: string[] }

export type HandeyeCalibrationView = {
  index: number
  nCorners: number
  cornerCount: number
  layoutName: string
}

export type HandeyeCalibrationResult = {
  matrix: number[][]
  distortion: number[]
  width: number
  height: number
  rmsPx: number
  quality: HandeyeQuality
  perViewErrors: number[]
  views: number
  fixK3: boolean
  distortionWarning: boolean
}

export type HandeyeIntrinsicsCalibration = {
  views: HandeyeCalibrationView[]
  board: HandeyeBoardInfo | null
  result: HandeyeCalibrationResult | null
}

export type HandeyeCameraStatus = {
  connected: boolean
  error: string
  camera: {
    backend: string
    name: string
    serial: string
    width: number
    height: number
    fps: number
    measuredFps: number
    warning: string | null
  } | null
  detection: {
    detected: boolean
    nCorners: number
    cornerCount: number
    squaresX: number
    squaresY: number
    layoutName: string
    reprojPx: number | null
  } | null
}

export type HandeyeCaptureRecord = {
  index: number
  image: string
  nCorners: number
  reprojPx: number
}

export type HandeyeCaptureInfo = {
  active: boolean
  mode: HandeyeMode
  folder: string | null
  board: HandeyeBoardInfo | null
  captures: HandeyeCaptureRecord[]
  diversity: HandeyeDiversity | null
  warning: string | null
}

export type HandeyeView = {
  index: number
  image: string
  nCorners: number | null
  reprojPx: number | null
  status: HandeyeViewStatus
  poseMm: number[] | null
}

export type HandeyeDiversityLevel = 'sufficient' | 'moderate' | 'low'

export type HandeyeDiversity = {
  level: HandeyeDiversityLevel
  medianDeg: number
  maxDeg: number
  spanMm: number
}

export type HandeyeCounts = Record<HandeyeViewStatus, number>

export type HandeyeMethodRow = {
  method: string
  medianMm: number
  medianDeg: number
  maxMm: number
  maxDeg: number
  zSpreadMm: number
  quality: HandeyeQuality
}

export type HandeyeTransformSummary = {
  translation_m: number[]
  translation_mm: number[]
  rpy_deg: number[]
  rotation_angle_deg: number
}

export type HandeyeTransform = {
  name: string
  matrix: number[][]
  summary: HandeyeTransformSummary
}

export type HandeyeResult = {
  bestMethod: string
  selectedMethod: string
  quality: HandeyeQuality
  methods: HandeyeMethodRow[]
  metrics: {
    median_translation_mm: number
    median_rotation_deg: number
    max_translation_mm: number
    max_rotation_deg: number
    constant_frame_spread_mm: number
    constant_frame_spread_deg: number
  }
  poseDiversity: {
    median_relative_rotation_deg: number
    max_relative_rotation_deg: number
    translation_span_mm: number
    level: HandeyeDiversityLevel
  }
  transforms: HandeyeTransform[]
  poses: {
    image: string
    residualMm: number
    residualDeg: number
    TBaseFlange: number[][]
  }[]
}

export type HandeyeState = {
  mode: HandeyeMode
  dataset: HandeyeDatasetInfo | null
  board: HandeyeBoardInfo | null
  defaultBoard: HandeyeBoardInfo | null
  intrinsics: HandeyeIntrinsicsInfo | null
  intrinsicsCalibration: HandeyeIntrinsicsCalibration
  capture: HandeyeCaptureInfo | null
  diversity: HandeyeDiversity | null
  thresholds: { minCorners: number; maxReprojPx: number }
  detected: boolean
  views: HandeyeView[]
  counts: HandeyeCounts
  included: number
  canSolve: boolean
  result: HandeyeResult | null
  lastExport: { format: 'json' | 'yaml'; path: string } | null
}

export type HandeyeExportOutcome = { format: 'json' | 'yaml'; path: string }

type Rec = Record<string, unknown>
type Listener = () => void

const QUALITIES: readonly HandeyeQuality[] = ['excellent', 'good', 'usable', 'low']
const VIEW_STATUSES: readonly HandeyeViewStatus[] = [
  'pass',
  'undetected',
  'excluded',
  'low_corners',
  'high_error',
]

function rec(value: unknown): Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Rec)
    : {}
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function optionalNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numList(value: unknown): number[] {
  return Array.isArray(value) ? value.map((v) => num(v)) : []
}

function qualityOf(value: unknown): HandeyeQuality {
  return QUALITIES.includes(value as HandeyeQuality) ? (value as HandeyeQuality) : 'low'
}

function diversityLevelOf(value: unknown): HandeyeDiversityLevel {
  return value === 'sufficient' || value === 'moderate' || value === 'low'
    ? value
    : 'low'
}

function diversityOf(value: unknown): HandeyeDiversity | null {
  if (value == null) return null
  const raw = rec(value)
  return {
    level: diversityLevelOf(raw.level),
    medianDeg: num(raw.medianDeg),
    maxDeg: num(raw.maxDeg),
    spanMm: num(raw.spanMm),
  }
}

function statusOf(value: unknown): HandeyeViewStatus {
  return VIEW_STATUSES.includes(value as HandeyeViewStatus)
    ? (value as HandeyeViewStatus)
    : 'undetected'
}

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function boardOf(value: unknown): HandeyeBoardInfo | null {
  if (value == null) return null
  const raw = rec(value)
  return {
    squaresX: num(raw.squaresX),
    squaresY: num(raw.squaresY),
    cornerCount: num(raw.cornerCount),
    squareLengthMm: num(raw.squareLengthMm),
    markerLengthMm: num(raw.markerLengthMm),
    dictionary: str(raw.dictionary),
    layoutName: str(raw.layoutName),
    physicalWidthMm: num(raw.physicalWidthMm),
    physicalHeightMm: num(raw.physicalHeightMm),
  }
}

function adaptationOf(value: unknown): HandeyeAdaptation | undefined {
  const raw = rec(value)
  const out: HandeyeAdaptation = {}
  const original = optStr(raw.original)
  const status = optStr(raw.status)
  const maxPx = optionalNum(raw.max_px)
  const roundtripPx = optionalNum(raw.roundtrip_px)
  if (original) out.original = original
  if (status) out.status = status
  if (maxPx != null) out.max_px = maxPx
  if (roundtripPx != null) out.roundtrip_px = roundtripPx
  return Object.keys(out).length > 0 ? out : undefined
}

function metaOf(value: unknown): HandeyeIntrinsicsMeta {
  const raw = rec(value)
  const meta: HandeyeIntrinsicsMeta = {}
  for (const key of ['backend', 'name', 'path', 'serial', 'device', 'file'] as const) {
    const text = optStr(raw[key])
    if (text) meta[key] = text
  }
  const adaptation = adaptationOf(raw.adaptation)
  if (adaptation) meta.adaptation = adaptation
  return meta
}

function intrinsicsOf(value: unknown): HandeyeIntrinsicsInfo | null {
  if (value == null) return null
  const raw = rec(value)
  const sources: readonly HandeyeIntrinsicsSource[] = [
    'dataset',
    'factory',
    'json',
    'saved',
    'calibrated',
  ]
  const source = sources.includes(raw.source as HandeyeIntrinsicsSource)
    ? (raw.source as HandeyeIntrinsicsSource)
    : 'dataset'
  return {
    source,
    width: num(raw.width),
    height: num(raw.height),
    matrix: Array.isArray(raw.matrix)
      ? raw.matrix.map((row) => numList(row))
      : [],
    distortion: numList(raw.distortion),
    meta: metaOf(raw.meta),
    rms: optionalNum(raw.rms),
  }
}

function calibrationOf(value: unknown): HandeyeIntrinsicsCalibration {
  const raw = rec(value)
  const views = (Array.isArray(raw.views) ? raw.views : []).map((entry, i) => {
    const view = rec(entry)
    return {
      index: num(view.index, i),
      nCorners: num(view.nCorners),
      cornerCount: num(view.cornerCount),
      layoutName: str(view.layoutName),
    }
  })
  const rawResult = raw.result == null ? null : rec(raw.result)
  const result = rawResult
    ? {
        matrix: Array.isArray(rawResult.matrix)
          ? rawResult.matrix.map((row) => numList(row))
          : [],
        distortion: numList(rawResult.distortion),
        width: num(rawResult.width),
        height: num(rawResult.height),
        rmsPx: num(rawResult.rmsPx),
        quality: qualityOf(rawResult.quality),
        perViewErrors: numList(rawResult.perViewErrors),
        views: num(rawResult.views),
        fixK3: rawResult.fixK3 !== false,
        distortionWarning: rawResult.distortionWarning === true,
      }
    : null
  return { views, board: boardOf(raw.board), result }
}

/** 把 `/api/handeye/camera/status` 的回应归一化。 */
export function normalizeCameraStatus(value: unknown): HandeyeCameraStatus {
  const raw = rec(value)
  const rawCamera = raw.camera == null ? null : rec(raw.camera)
  const rawDetection = raw.detection == null ? null : rec(raw.detection)
  return {
    connected: raw.connected === true,
    error: str(raw.error),
    camera: rawCamera
      ? {
          backend: str(rawCamera.backend),
          name: str(rawCamera.name),
          serial: str(rawCamera.serial),
          width: num(rawCamera.width),
          height: num(rawCamera.height),
          fps: num(rawCamera.fps),
          measuredFps: num(rawCamera.measuredFps),
          warning: optStr(rawCamera.warning) ?? null,
        }
      : null,
    detection: rawDetection
      ? {
          detected: rawDetection.detected === true,
          nCorners: num(rawDetection.nCorners),
          cornerCount: num(rawDetection.cornerCount),
          squaresX: num(rawDetection.squaresX),
          squaresY: num(rawDetection.squaresY),
          layoutName: str(rawDetection.layoutName),
          reprojPx: optionalNum(rawDetection.reprojPx),
        }
      : null,
  }
}

function captureOf(value: unknown): HandeyeCaptureInfo | null {
  if (value == null) return null
  const raw = rec(value)
  return {
    active: raw.active === true,
    mode: raw.mode === 'eye_to_hand' ? 'eye_to_hand' : 'eye_in_hand',
    folder: optStr(raw.folder) ?? null,
    board: boardOf(raw.board),
    captures: (Array.isArray(raw.captures) ? raw.captures : []).map((entry, i) => {
      const row = rec(entry)
      return {
        index: num(row.index, i),
        image: str(row.image),
        nCorners: num(row.nCorners),
        reprojPx: num(row.reprojPx),
      }
    }),
    diversity: diversityOf(raw.diversity),
    warning: optStr(raw.warning) ?? null,
  }
}

/** 把 daemon 的 `handeye.scan_cameras` 扫描结果归一化。 */
export function normalizeCameraScan(value: unknown): HandeyeCameraScan {
  const raw = rec(value)
  const cameras = (Array.isArray(raw.cameras) ? raw.cameras : []).map((entry) => {
    const camera = rec(entry)
    const preferred =
      Array.isArray(camera.preferred) && camera.preferred.length === 2
        ? ([num(camera.preferred[0]), num(camera.preferred[1])] as [number, number])
        : null
    const sizes = (Array.isArray(camera.sizes) ? camera.sizes : [])
      .map((sizeEntry) => {
        const size = rec(sizeEntry)
        const width = num(size.width)
        const height = num(size.height)
        if (!width || !height) return null
        const source =
          size.source === 'factory' || size.source === 'saved' ? size.source : null
        return {
          width,
          height,
          source,
          K: Array.isArray(size.K) ? size.K.map((row) => numList(row)) : null,
          dist: Array.isArray(size.dist) ? numList(size.dist) : null,
          rms: optionalNum(size.rms),
          file: optStr(size.file) ?? null,
          adaptation: adaptationOf(size.adaptation) ?? null,
          warning: optStr(size.warning) ?? null,
        } satisfies HandeyeCameraSizeProfile
      })
      .filter((item): item is HandeyeCameraSizeProfile => item != null)
    return {
      backend: str(camera.backend),
      name: str(camera.name),
      path: str(camera.path),
      preferred,
      sizes,
    } satisfies HandeyeCamera
  })
  const errors = (Array.isArray(raw.errors) ? raw.errors : []).map(str).filter(Boolean)
  return { cameras, errors }
}

/** 把 daemon 的 `handeye_state` 快照归一化; 缺字段按空值处理, 不抛。 */
export function normalizeHandeyeState(msg: Rec): HandeyeState {
  const dataset = msg.dataset == null ? null : rec(msg.dataset)
  const thresholds = rec(msg.thresholds)
  const counts = rec(msg.counts)
  const views: HandeyeView[] = (Array.isArray(msg.views) ? msg.views : []).map((v, i) => {
    const r = rec(v)
    return {
      index: num(r.index, i),
      image: str(r.image),
      nCorners: optionalNum(r.nCorners),
      reprojPx: optionalNum(r.reprojPx),
      status: statusOf(r.status),
      poseMm: Array.isArray(r.poseMm) && r.poseMm.length >= 3 ? numList(r.poseMm) : null,
    }
  })
  const rawResult = msg.result == null ? null : rec(msg.result)
  let result: HandeyeResult | null = null
  if (rawResult) {
    const metrics = rec(rawResult.metrics)
    const diversity = rec(rawResult.poseDiversity)
    result = {
      bestMethod: str(rawResult.bestMethod),
      selectedMethod: str(rawResult.selectedMethod),
      quality: qualityOf(rawResult.quality),
      methods: (Array.isArray(rawResult.methods) ? rawResult.methods : []).map((m) => {
        const r = rec(m)
        return {
          method: str(r.method),
          medianMm: num(r.medianMm),
          medianDeg: num(r.medianDeg),
          maxMm: num(r.maxMm),
          maxDeg: num(r.maxDeg),
          zSpreadMm: num(r.zSpreadMm),
          quality: qualityOf(r.quality),
        }
      }),
      metrics: {
        median_translation_mm: num(metrics.median_translation_mm),
        median_rotation_deg: num(metrics.median_rotation_deg),
        max_translation_mm: num(metrics.max_translation_mm),
        max_rotation_deg: num(metrics.max_rotation_deg),
        constant_frame_spread_mm: num(metrics.constant_frame_spread_mm),
        constant_frame_spread_deg: num(metrics.constant_frame_spread_deg),
      },
      poseDiversity: {
        median_relative_rotation_deg: num(diversity.median_relative_rotation_deg),
        max_relative_rotation_deg: num(diversity.max_relative_rotation_deg),
        translation_span_mm: num(diversity.translation_span_mm),
        level: diversityLevelOf(diversity.level),
      },
      transforms: (Array.isArray(rawResult.transforms) ? rawResult.transforms : []).map(
        (t) => {
          const r = rec(t)
          const summary = rec(r.summary)
          return {
            name: str(r.name),
            matrix: Array.isArray(r.matrix) ? (r.matrix as number[][]) : [],
            summary: {
              translation_m: numList(summary.translation_m),
              translation_mm: numList(summary.translation_mm),
              rpy_deg: numList(summary.rpy_deg),
              rotation_angle_deg: num(summary.rotation_angle_deg),
            },
          }
        },
      ),
      poses: (Array.isArray(rawResult.poses) ? rawResult.poses : []).map((p) => {
        const r = rec(p)
        return {
          image: str(r.image),
          residualMm: num(r.residualMm),
          residualDeg: num(r.residualDeg),
          TBaseFlange: Array.isArray(r.TBaseFlange)
            ? r.TBaseFlange.map((row) => numList(row))
            : [],
        }
      }),
    }
  }
  const rawExport = msg.lastExport == null ? null : rec(msg.lastExport)
  return {
    mode: msg.mode === 'eye_to_hand' ? 'eye_to_hand' : 'eye_in_hand',
    dataset: dataset
      ? {
          name: str(dataset.name),
          root: str(dataset.root),
          source: dataset.source === 'demo' || dataset.source === 'path' ? dataset.source : null,
          samples: num(dataset.samples),
          width: num(dataset.width),
          height: num(dataset.height),
          warnings: (Array.isArray(dataset.warnings) ? dataset.warnings : [])
            .map(str)
            .filter(Boolean),
        }
      : null,
    board: boardOf(msg.board),
    defaultBoard: boardOf(msg.defaultBoard),
    intrinsics: intrinsicsOf(msg.intrinsics),
    intrinsicsCalibration: calibrationOf(msg.intrinsicsCalibration),
    capture: captureOf(msg.capture),
    diversity: diversityOf(msg.diversity),
    thresholds: {
      minCorners: num(thresholds.minCorners, 8),
      maxReprojPx: num(thresholds.maxReprojPx, 2),
    },
    detected: msg.detected === true,
    views,
    counts: {
      pass: num(counts.pass),
      undetected: num(counts.undetected),
      excluded: num(counts.excluded),
      low_corners: num(counts.low_corners),
      high_error: num(counts.high_error),
    },
    included: num(msg.included),
    canSolve: msg.canSolve === true,
    result,
    lastExport:
      rawExport && (rawExport.format === 'json' || rawExport.format === 'yaml')
        ? { format: rawExport.format, path: str(rawExport.path) }
        : null,
  }
}

export class HandeyeClient {
  readonly socket: DaemonSocket
  private _state: HandeyeState | null = null
  private listeners = new Set<Listener>()

  constructor(socket: DaemonSocket) {
    this.socket = socket
    this.socket.onFrame('handeye_state', (msg) => this._applyState(normalizeHandeyeState(msg)))
    // 重连/首次连接后 daemon 的握手帧里已经带了一份, 这里不重复问; 页面挂载时再 refresh。
  }

  get state(): HandeyeState | null {
    return this._state
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 主动拉一次当前状态 (页面打开时调用; daemon 一直保留着流程状态)。 */
  async refresh(): Promise<void> {
    const snapshot = await this._cmd<Rec>('handeye.status')
    this._applyState(normalizeHandeyeState(snapshot))
  }

  async setMode(mode: HandeyeMode): Promise<void> {
    await this._snapshot('handeye.set_mode', { mode })
  }

  async loadDemo(mode: HandeyeMode): Promise<void> {
    await this._snapshot('handeye.load_demo', { mode })
  }

  async loadDataset(path: string): Promise<void> {
    await this._snapshot('handeye.load_dataset', { path })
  }

  async setThresholds(params: { min_corners?: number; max_reproj_px?: number }): Promise<void> {
    await this._snapshot('handeye.set_thresholds', params)
  }

  async exclude(indices: number[]): Promise<void> {
    await this._snapshot('handeye.exclude', { indices })
  }

  async redetect(): Promise<void> {
    await this._snapshot('handeye.redetect', {})
  }

  async solve(): Promise<void> {
    await this._snapshot('handeye.solve')
  }

  async selectMethod(method: string): Promise<void> {
    await this._snapshot('handeye.select_method', { method })
  }

  async exportResult(format: 'json' | 'yaml'): Promise<HandeyeExportOutcome> {
    const value = rec(await this._cmd<Rec>('handeye.export', { format }))
    return {
      format: value.format === 'yaml' ? 'yaml' : 'json',
      path: str(value.path),
    }
  }

  async scanCameras(): Promise<HandeyeCameraScan> {
    return normalizeCameraScan(await this._cmd<Rec>('handeye.scan_cameras'))
  }

  async useCameraIntrinsics(params: {
    backend: string
    path: string
    width: number
    height: number
  }): Promise<void> {
    await this._snapshot('handeye.use_camera_intrinsics', params)
  }

  async importIntrinsics(path: string): Promise<void> {
    await this._snapshot('handeye.import_intrinsics', { path })
  }

  async cameraStatus(): Promise<HandeyeCameraStatus> {
    const response = await fetch('/api/handeye/camera/status', { cache: 'no-store' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return normalizeCameraStatus(await response.json())
  }

  async cameraStart(params: {
    backend: string
    path: string
    width: number
    height: number
    fps: number
  }): Promise<void> {
    await this._snapshot('handeye.camera.start', params)
  }

  async cameraStop(): Promise<void> {
    await this._snapshot('handeye.camera.stop', {})
  }

  async captureCalibrationView(): Promise<void> {
    await this._snapshot('handeye.intrinsics.capture', {})
  }

  async undoCalibrationView(): Promise<void> {
    await this._snapshot('handeye.intrinsics.undo', {})
  }

  async clearCalibrationViews(): Promise<void> {
    await this._snapshot('handeye.intrinsics.clear', {})
  }

  async solveIntrinsics(fixK3: boolean): Promise<void> {
    await this._snapshot('handeye.intrinsics.solve', { fix_k3: fixK3 })
  }

  async applyIntrinsicsCalibration(): Promise<{
    path: string
    applied: boolean
    warning: string | null
  }> {
    const value = rec(await this._cmd<Rec>('handeye.intrinsics.apply', {}))
    if (value.snapshot != null) {
      this._applyState(normalizeHandeyeState(rec(value.snapshot)))
    }
    return {
      path: str(value.path),
      applied: value.applied === true,
      warning: optStr(value.warning) ?? null,
    }
  }

  async resetIntrinsicsCalibration(): Promise<void> {
    await this._snapshot('handeye.intrinsics.reset', {})
  }

  async captureStart(params: {
    backend: string
    path: string
    width: number
    height: number
    fps: number
  }): Promise<void> {
    await this._snapshot('handeye.capture.start', params)
  }

  async capturePose(pose: number[]): Promise<void> {
    await this._cmd<unknown>('handeye.capture.pose', { pose })
  }

  async captureTake(pose: number[]): Promise<void> {
    await this._snapshot('handeye.capture.take', { pose })
  }

  async captureUndo(): Promise<void> {
    await this._snapshot('handeye.capture.undo', {})
  }

  async captureFinish(): Promise<void> {
    await this._snapshot('handeye.capture.finish', {})
  }

  async captureReset(): Promise<void> {
    await this._snapshot('handeye.capture.reset', {})
  }

  private _cmd<T>(m: string, p?: Record<string, unknown>): Promise<T> {
    return this.socket.sendCmd(m, p) as Promise<T>
  }

  private async _snapshot(m: string, p?: Record<string, unknown>): Promise<void> {
    const snapshot = await this._cmd<Rec>(m, p)
    this._applyState(normalizeHandeyeState(snapshot))
  }

  private _applyState(state: HandeyeState): void {
    this._state = state
    for (const listener of [...this.listeners]) listener()
  }
}

export const handeyeClient = new HandeyeClient(armClient.socket)
