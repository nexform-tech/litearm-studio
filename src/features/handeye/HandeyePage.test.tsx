import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { HandeyeState } from '@/lib/handeye/client'

const mocks = vi.hoisted(() => {
  const state = { current: null as HandeyeState | null }
  return {
    state,
    refresh: vi.fn(() => Promise.resolve()),
    solve: vi.fn(),
    exclude: vi.fn((..._args: unknown[]) => {}),
    exportResult: vi.fn((..._args: unknown[]) =>
      Promise.resolve({ format: 'json' as const, path: '/tmp/out.json' }),
    ),
  }
})

vi.mock('@/lib/handeye/client', () => ({
  handeyeClient: {
    socket: { open: false },
    get state() {
      return mocks.state.current
    },
    subscribe: () => () => {},
    refresh: () => mocks.refresh(),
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

const base: HandeyeState = {
  mode: 'eye_in_hand',
  dataset: {
    name: 'demo_eye_in_hand',
    root: '/tmp/demo',
    source: 'demo',
    samples: 2,
    width: 960,
    height: 720,
  },
  board: { squaresX: 7, squaresY: 5, cornerCount: 24 },
  thresholds: { minCorners: 8, maxReprojPx: 2 },
  detected: true,
  views: [
    { index: 0, image: '0000.jpg', nCorners: 24, reprojPx: 0.31, status: 'pass' },
    { index: 1, image: '0001.jpg', nCorners: 24, reprojPx: 3.5, status: 'high_error' },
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
        poses: [{ image: '0000.jpg', residualMm: 0.3, residualDeg: 0.1 }],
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
})
