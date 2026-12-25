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
}

export type HandeyeBoardInfo = { squaresX: number; squaresY: number; cornerCount: number }

export type HandeyeView = {
  index: number
  image: string
  nCorners: number | null
  reprojPx: number | null
  status: HandeyeViewStatus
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
  }
  transforms: HandeyeTransform[]
  poses: { image: string; residualMm: number; residualDeg: number }[]
}

export type HandeyeState = {
  mode: HandeyeMode
  dataset: HandeyeDatasetInfo | null
  board: HandeyeBoardInfo | null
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

function statusOf(value: unknown): HandeyeViewStatus {
  return VIEW_STATUSES.includes(value as HandeyeViewStatus)
    ? (value as HandeyeViewStatus)
    : 'undetected'
}

/** 把 daemon 的 `handeye_state` 快照归一化; 缺字段按空值处理, 不抛。 */
export function normalizeHandeyeState(msg: Rec): HandeyeState {
  const dataset = msg.dataset == null ? null : rec(msg.dataset)
  const board = msg.board == null ? null : rec(msg.board)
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
        }
      : null,
    board: board
      ? {
          squaresX: num(board.squaresX),
          squaresY: num(board.squaresY),
          cornerCount: num(board.cornerCount),
        }
      : null,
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
