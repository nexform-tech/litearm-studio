import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { HandeyeState } from '@/lib/handeye/client'

const mocks = vi.hoisted(() => {
  const state = { current: null as HandeyeState | null }
  const socket = { open: false }
  return {
    state,
    socket,
    refresh: vi.fn(() => Promise.resolve()),
    scanCameras: vi.fn(() =>
      Promise.resolve({ cameras: [], errors: [] } as {
        cameras: {
          backend: string
          name: string
          path: string
          preferred: [number, number] | null
          sizes: {
            width: number
            height: number
            source: 'factory' | 'saved' | null
            K: number[][] | null
            dist: number[] | null
            rms: number | null
            file: string | null
            adaptation: Record<string, unknown> | null
            warning: string | null
          }[]
        }[]
        errors: string[]
      }),
    ),
    useCameraIntrinsics: vi.fn((_params: unknown) => Promise.resolve()),
    importIntrinsics: vi.fn((_path: string) => Promise.resolve()),
    cameraStatus: vi.fn(() =>
      Promise.resolve({ connected: false, error: '', camera: null, detection: null }),
    ),
    cameraStart: vi.fn((_params: unknown) => Promise.resolve()),
    cameraStop: vi.fn(() => Promise.resolve()),
    resetIntrinsicsCalibration: vi.fn(() => Promise.resolve()),
    captureStart: vi.fn((_params: unknown) => Promise.resolve()),
    capturePose: vi.fn((_pose: number[]) => Promise.resolve()),
    captureTake: vi.fn((_pose: number[]) => Promise.resolve()),
    captureUndo: vi.fn(() => Promise.resolve()),
    captureFinish: vi.fn(() => Promise.resolve()),
    captureReset: vi.fn(() => Promise.resolve()),
    applyIntrinsicsCalibration: vi.fn(() =>
      Promise.resolve({ path: '/tmp/intrinsics.json', applied: true, warning: null }),
    ),
    solve: vi.fn(),
    exclude: vi.fn((..._args: unknown[]) => {}),
    exportResult: vi.fn((..._args: unknown[]) =>
      Promise.resolve({ format: 'json' as const, path: '/tmp/out.json' }),
    ),
  }
})

vi.mock('@/lib/handeye/client', () => ({
  handeyeClient: {
    socket: mocks.socket,
    get state() {
      return mocks.state.current
    },
    subscribe: () => () => {},
    refresh: () => mocks.refresh(),
    scanCameras: () => mocks.scanCameras(),
    useCameraIntrinsics: (params: unknown) => mocks.useCameraIntrinsics(params),
    importIntrinsics: (path: string) => mocks.importIntrinsics(path),
    cameraStatus: () => mocks.cameraStatus(),
    cameraStart: (params: unknown) => mocks.cameraStart(params),
    cameraStop: () => mocks.cameraStop(),
    captureCalibrationView: vi.fn(() => Promise.resolve()),
    undoCalibrationView: vi.fn(() => Promise.resolve()),
    clearCalibrationViews: vi.fn(() => Promise.resolve()),
    solveIntrinsics: vi.fn((_fixK3: boolean) => Promise.resolve()),
    applyIntrinsicsCalibration: () => mocks.applyIntrinsicsCalibration(),
    resetIntrinsicsCalibration: () => mocks.resetIntrinsicsCalibration(),
    captureStart: (params: unknown) => mocks.captureStart(params),
    capturePose: (pose: number[]) => mocks.capturePose(pose),
    captureTake: (pose: number[]) => mocks.captureTake(pose),
    captureUndo: () => mocks.captureUndo(),
    captureFinish: () => mocks.captureFinish(),
    captureReset: () => mocks.captureReset(),
    setMode: vi.fn(),
    loadDemo: vi.fn(),
    loadDataset: vi.fn(),
    setThresholds: vi.fn(),
    exclude: (...args: unknown[]) => mocks.exclude(...args),
    solve: () => mocks.solve(),
    selectMethod: vi.fn(),
    exportResult: (...args: unknown[]) => mocks.exportResult(...(args as ['json' | 'yaml'])),
  },
}))

const { HandeyePage } = await import('./HandeyePage')

const board = {
  squaresX: 7,
  squaresY: 5,
  cornerCount: 24,
  squareLengthMm: 30,
  markerLengthMm: 22,
  dictionary: 'DICT_5X5_1000',
  layoutName: '7×5 格',
  physicalWidthMm: 210,
  physicalHeightMm: 150,
}

const base: HandeyeState = {
  mode: 'eye_in_hand',
  dataset: {
    name: 'demo_eye_in_hand',
    root: '/tmp/demo',
    source: 'demo',
    samples: 2,
    width: 960,
    height: 720,
    warnings: [],
  },
  board,
  defaultBoard: board,
  intrinsics: {
    source: 'dataset',
    width: 960,
    height: 720,
    matrix: [
      [700, 0, 480],
      [0, 700, 360],
      [0, 0, 1],
    ],
    distortion: [0, 0, 0, 0, 0],
    meta: {},
    rms: null,
  },
  intrinsicsCalibration: { views: [], board: null, result: null },
  capture: null,
  diversity: { level: 'sufficient', medianDeg: 20, maxDeg: 65, spanMm: 300 },
  thresholds: { minCorners: 8, maxReprojPx: 2 },
  detected: true,
  views: [
    {
      index: 0,
      image: '0000.jpg',
      nCorners: 24,
      reprojPx: 0.31,
      status: 'pass',
      poseMm: [300, 100, 400],
    },
    {
      index: 1,
      image: '0001.jpg',
      nCorners: 24,
      reprojPx: 3.5,
      status: 'high_error',
      poseMm: [310, 105, 405],
    },
  ],
  counts: { pass: 1, undetected: 0, excluded: 0, low_corners: 0, high_error: 1 },
  included: 1,
  canSolve: false,
  result: null,
  lastExport: null,
}

afterEach(() => {
  cleanup()
  mocks.state.current = null
  mocks.socket.open = false
  mocks.scanCameras.mockClear()
  mocks.useCameraIntrinsics.mockClear()
  mocks.cameraStart.mockClear()
  mocks.resetIntrinsicsCalibration.mockClear()
  mocks.captureStart.mockClear()
  mocks.captureReset.mockClear()
})

describe('HandeyePage', () => {
  it('shows the loaded views and lets an operator exclude one', () => {
    mocks.state.current = base
    render(<HandeyePage />)

    expect(screen.getByText('demo_eye_in_hand')).toBeTruthy()
    expect(screen.getByText(i18n.t('handeye:statusPass'))).toBeTruthy()
    expect(screen.getByText(i18n.t('handeye:statusHighError'))).toBeTruthy()
    expect(
      screen.getByText(`${i18n.t('handeye:statusPass')} ${base.counts.pass}`),
    ).toBeTruthy()
    expect(
      screen.getByText(`${i18n.t('handeye:statusHighError')} ${base.counts.high_error}`),
    ).toBeTruthy()
    const solve = screen.getByRole('button', { name: i18n.t('handeye:solveAction') })
    expect(solve.hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getAllByRole('button', { name: i18n.t('handeye:excludeAction') })[0])
    expect(mocks.exclude).toHaveBeenCalledWith([0])

    fireEvent.click(
      screen.getByRole('button', {
        name: `${i18n.t('handeye:previewAction')} ${base.views[0].image}`,
      }),
    )
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByAltText(base.views[0].image)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('handeye:previewNext') }))
    expect(within(dialog).getByAltText(base.views[1].image)).toBeTruthy()
  })

  it('renders the solved transform and exports the result', () => {
    mocks.state.current = {
      ...base,
      included: 2,
      canSolve: true,
      result: {
        bestMethod: 'PARK',
        selectedMethod: 'PARK',
        quality: 'excellent',
        methods: [
          {
            method: 'PARK',
            medianMm: 0.42,
            medianDeg: 0.11,
            maxMm: 0.9,
            maxDeg: 0.3,
            zSpreadMm: 0.2,
            quality: 'excellent',
          },
        ],
        metrics: {
          median_translation_mm: 0.42,
          median_rotation_deg: 0.11,
          max_translation_mm: 0.9,
          max_rotation_deg: 0.3,
          constant_frame_spread_mm: 0.2,
          constant_frame_spread_deg: 0.05,
        },
        poseDiversity: {
          median_relative_rotation_deg: 12,
          max_relative_rotation_deg: 40,
          translation_span_mm: 300,
          level: 'moderate',
        },
        transforms: [
          {
            name: 'T_flange_cam',
            matrix: [
              [1, 0, 0, 0.05],
              [0, 1, 0, 0.01],
              [0, 0, 1, 0.12],
              [0, 0, 0, 1],
            ],
            summary: {
              translation_m: [0.05, 0.01, 0.12],
              translation_mm: [50, 10, 120],
              rpy_deg: [0, 0, 0],
              rotation_angle_deg: 0,
            },
          },
        ],
        poses: [
          {
            image: '0000.jpg',
            residualMm: 0.3,
            residualDeg: 0.1,
            TBaseFlange: [
              [1, 0, 0, 0.3],
              [0, 1, 0, 0.1],
              [0, 0, 1, 0.4],
              [0, 0, 0, 1],
            ],
          },
        ],
      },
    }
    render(<HandeyePage />)

    expect(
      screen.getAllByText(i18n.t('handeye:transformTFlangeCam')).length,
    ).toBeGreaterThan(0)
    expect(screen.getByText(/z 120\.0 mm/)).toBeTruthy()
    expect(screen.getByRole('button', { name: i18n.t('handeye:copyMatrix') })).toBeTruthy()
    expect(screen.getAllByText(i18n.t('handeye:quality_excellent')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: i18n.t('handeye:exportJson') }))
    expect(mocks.exportResult).toHaveBeenCalledWith('json')
  })

  it('shows the default board and applies intrinsics from a scanned camera', async () => {
    mocks.socket.open = true
    mocks.scanCameras.mockResolvedValue({
      cameras: [
        {
          backend: 'realsense',
          name: 'D435i',
          path: '123',
          preferred: [960, 720],
          sizes: [
            {
              width: 960,
              height: 720,
              source: 'factory',
              K: [[700, 0, 480], [0, 700, 360], [0, 0, 1]],
              dist: [0, 0, 0, 0, 0],
              rms: null,
              file: null,
              adaptation: null,
              warning: null,
            },
          ],
        },
      ],
      errors: [],
    })
    mocks.state.current = {
      ...base,
      intrinsics: null,
      views: [],
      detected: false,
      included: 0,
      canSolve: false,
      counts: { pass: 0, undetected: 0, excluded: 0, low_corners: 0, high_error: 0 },
    }
    render(<HandeyePage />)

    expect(screen.getByText(i18n.t('handeye:boardTitle'))).toBeTruthy()
    expect(screen.getByText(i18n.t('handeye:boardLayout', { squares: '7×5' }))).toBeTruthy()
    expect(
      screen.getByText(i18n.t('handeye:boardPatternSize', { width: 210, height: 150 })),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: i18n.t('handeye:downloadBoardPdf') })).toBeTruthy()
    expect(screen.getByText(i18n.t('handeye:viewsNeedIntrinsics'))).toBeTruthy()

    const apply = screen.getByRole('button', { name: i18n.t('handeye:applyCameraIntrinsics') })
    await waitFor(() => expect(apply.hasAttribute('disabled')).toBe(false))
    fireEvent.click(apply)
    expect(mocks.useCameraIntrinsics).toHaveBeenCalledWith({
      backend: 'realsense',
      path: '123',
      width: 960,
      height: 720,
    })
  })

  it('opens the intrinsics calibration dialog and connects the selected camera', async () => {
    mocks.scanCameras.mockResolvedValue({
      cameras: [
        {
          backend: 'uvc',
          name: 'Fake UVC',
          path: '/dev/video-fake',
          preferred: [960, 720],
          sizes: [
            {
              width: 960,
              height: 720,
              source: null,
              K: null,
              dist: null,
              rms: null,
              file: null,
              adaptation: null,
              warning: null,
            },
          ],
        },
      ],
      errors: [],
    })
    mocks.state.current = base
    render(<HandeyePage />)

    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('handeye:recalibrateIntrinsics') }),
    )
    expect(screen.getByText(i18n.t('handeye:calibrationTitle'))).toBeTruthy()
    const connect = await screen.findByRole('button', {
      name: i18n.t('handeye:calibrationConnect'),
    })
    await waitFor(() => expect(connect.hasAttribute('disabled')).toBe(false))
    fireEvent.click(connect)
    await waitFor(() =>
      expect(mocks.cameraStart).toHaveBeenCalledWith({
        backend: 'uvc',
        path: '/dev/video-fake',
        width: 960,
        height: 720,
        fps: 30,
      }),
    )
  })

  it('opens live capture, resets capture state, and connects the selected camera', async () => {
    mocks.scanCameras.mockResolvedValue({
      cameras: [
        {
          backend: 'uvc',
          name: 'Fake UVC',
          path: '/dev/video-fake',
          preferred: [960, 720],
          sizes: [
            {
              width: 960,
              height: 720,
              source: null,
              K: null,
              dist: null,
              rms: null,
              file: null,
              adaptation: null,
              warning: null,
            },
          ],
        },
      ],
      errors: [],
    })
    mocks.state.current = base
    render(<HandeyePage />)

    fireEvent.click(screen.getByRole('button', { name: i18n.t('handeye:liveCapture') }))
    expect(screen.getByText(i18n.t('handeye:captureTitle', { mode: i18n.t('handeye:modeEyeInHand') }))).toBeTruthy()
    expect(mocks.captureReset).toHaveBeenCalled()
    const connect = await screen.findByRole('button', {
      name: i18n.t('handeye:calibrationConnect'),
    })
    await waitFor(() => expect(connect.hasAttribute('disabled')).toBe(false))
    fireEvent.click(connect)
    await waitFor(() =>
      expect(mocks.captureStart).toHaveBeenCalledWith({
        backend: 'uvc',
        path: '/dev/video-fake',
        width: 960,
        height: 720,
        fps: 30,
      }),
    )
  })

})
