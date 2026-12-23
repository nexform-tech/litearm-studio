import { StrictMode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { makeCatalog, makeSnapshot } from './testFixtures'
import type { TuningHyyApplyResult, TuningHyyPreview, TuningPresetPreview } from '@/lib/arm'

const mocks = vi.hoisted(() => ({
  status: 'connected' as string,
  robot: { enabled: false, q: [0, 0, 0, 0, 0, 0, 0] } as { enabled: boolean; q: number[] } | null,
  tuningCatalog: vi.fn(),
  tuningSnapshot: vi.fn(),
  setJointParam: vi.fn(),
  setJointLimits: vi.fn(),
  setFfVec: vi.fn(),
  setFfScalar: vi.fn(),
  setFfMask: vi.fn(),
  setJointMotion: vi.fn(),
  saveParams: vi.fn(),
  resetFactoryParams: vi.fn(),
  tuningExport: vi.fn(),
  tuningPresetPreview: vi.fn(),
  tuningApplySnapshot: vi.fn(),
  tuningHyyPreview: vi.fn(),
  tuningHyyApply: vi.fn(),
  pickFile: vi.fn(),
  exportFile: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
    warning: vi.fn(),
  },
}))

vi.mock('@/lib/arm', () => ({
  armClient: {
    tuningCatalog: mocks.tuningCatalog,
    tuningSnapshot: mocks.tuningSnapshot,
    setJointParam: mocks.setJointParam,
    setJointLimits: mocks.setJointLimits,
    setFfVec: mocks.setFfVec,
    setFfScalar: mocks.setFfScalar,
    setFfMask: mocks.setFfMask,
    setJointMotion: mocks.setJointMotion,
    saveParams: mocks.saveParams,
    resetFactoryParams: mocks.resetFactoryParams,
    tuningExport: mocks.tuningExport,
    tuningPresetPreview: mocks.tuningPresetPreview,
    tuningApplySnapshot: mocks.tuningApplySnapshot,
    tuningHyyPreview: mocks.tuningHyyPreview,
    tuningHyyApply: mocks.tuningHyyApply,
  },
  formatArmError: (e: unknown) =>
    (e as { err?: { msg?: string } } | null)?.err?.msg ??
    (e instanceof Error ? e.message : String(e)),
  useArmConnection: () => ({ status: mocks.status }),
  useArmState: () => mocks.robot,
}))

vi.mock('@/lib/pickFile', () => ({ pickTuningFile: mocks.pickFile }))
vi.mock('@/lib/export', () => ({ exportFile: mocks.exportFile }))

const { TuningPage } = await import('./TuningPage')

const catalog = makeCatalog()

async function renderPage(snapshot = makeSnapshot()) {
  mocks.tuningSnapshot.mockResolvedValue(snapshot)
  const utils = render(<TuningPage />)
  await screen.findByLabelText('J1.kp')
  return utils
}

function hyyPreview(suspicious = false): TuningHyyPreview {
  const snap = makeSnapshot()
  return {
    path: '/tmp/DeviceConfig.yaml',
    name: 'DeviceConfig.yaml',
    sha256_16: 'b423bf1ff35db041',
    version: '13.0.0',
    serial: 'damiao',
    description: 'test',
    snapshot: { joints: snap.joints, global: snap.global },
    model: {
      body: Array.from({ length: 9 }, () => Array(10).fill(1)),
      jm: Array(7).fill(0),
    },
    frictionDiffs: [],
    modelDiffs: [{ label: 'B1.m', old: 1, new: 2.5 }],
    unmapped: [{ path: 'robot_group.robot[].joint[].axis.smin', reason: 'hyy_ctrl_cfg' }],
    asymmetry: [],
    suspicious: suspicious
      ? [{ joint: 1, fc0: 5, fc1: -0.1, a: 5, b: 0.1, delta: 4.9, ratio: 50, infinite: false, suspicious: true }]
      : [],
    notes: [],
  }
}

function hyyResult(): TuningHyyApplyResult {
  return {
    friction: { ok: [{ key: 'friction_v', joint: 0, value: 0.05 }], fail: [] },
    model: {
      frames: [{ kind: 'body', index: 1, ok: true, code: null }],
      commit: { ok: true, code: null },
      aborted: null,
    },
    readbackDiffs: [],
    save: { ok: true, code: null },
    saveRequested: true,
    modelNow: null,
    sha256_16: 'b423bf1ff35db041',
  }
}

describe('TuningPage', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.clearAllMocks()
    mocks.status = 'connected'
    mocks.robot = { enabled: false, q: [0, 0, 0, 0, 0, 0, 0] }
    mocks.tuningCatalog.mockResolvedValue(catalog)
    mocks.tuningSnapshot.mockResolvedValue(makeSnapshot())
    mocks.setJointParam.mockResolvedValue(null)
    mocks.setJointLimits.mockResolvedValue(null)
    mocks.setFfVec.mockResolvedValue(null)
    mocks.setFfScalar.mockResolvedValue(null)
    mocks.setFfMask.mockResolvedValue(null)
    mocks.setJointMotion.mockResolvedValue(null)
    mocks.saveParams.mockResolvedValue(null)
    mocks.resetFactoryParams.mockResolvedValue(null)
    mocks.tuningExport.mockResolvedValue({ yaml: 'joints: []', filename: 'litearm_params.yaml' })
    mocks.exportFile.mockResolvedValue({ kind: 'saved', path: '/tmp/litearm_params.yaml' })
    mocks.pickFile.mockResolvedValue({ kind: 'cancelled' })
  })

  afterEach(() => {
    cleanup()
  })

  it('reads parameters from the controller automatically when entering the page', async () => {
    mocks.tuningSnapshot.mockResolvedValue(makeSnapshot())
    render(
      <StrictMode>
        <TuningPage />
      </StrictMode>,
    )
    await screen.findByLabelText('J1.kp')
    expect(mocks.tuningSnapshot).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/No parameters read yet/)).toBeNull()
  })

  it('reads the snapshot, hides unsupported rows and marks missing bench joints read-only', async () => {
    const snap = makeSnapshot({ readableJoints: 1 })
    snap.supported = { vec: snap.supported.vec.filter((i) => i !== 9), scalar: snap.supported.scalar }
    await renderPage(snap)

    expect(screen.getByText('Joint stiffness')).toBeTruthy()
    expect(screen.getByText('kp')).toBeTruthy()
    expect(screen.queryByLabelText('J1.friction_v')).toBeNull()
    expect(screen.queryByLabelText('J2.kp')).toBeNull()
    expect(screen.getByText(/RAM only — resets on reboot/)).toBeTruthy()
    expect(screen.getByText(/Read 1 joint/)).toBeTruthy()
  })

  it('validates inline, previews the diff and writes grouped joint values', async () => {
    await renderPage()
    const kp = screen.getByLabelText('J1.kp') as HTMLInputElement
    expect(kp.value).toBe('50.0')

    fireEvent.change(kp, { target: { value: '999' } })
    expect(await screen.findByText('Range [0, 500]')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Apply changes' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(kp, { target: { value: '60' } })
    const apply = screen.getByRole('button', { name: 'Apply changes' })
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(apply)

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Apply parameter changes')).toBeTruthy()
    expect(within(dialog).getByText('J1.kp')).toBeTruthy()
    expect(within(dialog).getByText('50.0')).toBeTruthy()
    expect(within(dialog).getByText('60.0')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(mocks.setJointParam).toHaveBeenCalledWith(0, 60, 2, 10))
    expect(mocks.setJointParam).toHaveBeenCalledTimes(1)
  })

  it('writes ff_mask and motion limits after diff confirmation', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('checkbox', { name: /Master switch/ }))
    const speed = screen.getByLabelText('motion.J1.speed_limit') as HTMLInputElement
    expect(speed.value).toBe('4.000')
    fireEvent.change(speed, { target: { value: '2' } })

    fireEvent.click(screen.getByRole('button', { name: 'Apply changes' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Feed-forward mask')).toBeTruthy()
    expect(within(dialog).getByText('Motion limits (RAM only)')).toBeTruthy()
    expect(within(dialog).getByText('447 (0x1BF)')).toBeTruthy()
    expect(within(dialog).getByText('446 (0x1BE)')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(mocks.setFfMask).toHaveBeenCalledWith(446))
    await waitFor(() => expect(mocks.setJointMotion).toHaveBeenCalledWith(0, 2, 4, 16, 320))
  })

  it('blocks flash operations while enabled and confirms them when disabled', async () => {
    mocks.robot = { enabled: true, q: [0, 0, 0, 0, 0, 0, 0] }
    const { rerender } = await renderPage()
    expect((screen.getByRole('button', { name: 'Save to flash' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Restore factory' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/Arm is enabled/)).toBeTruthy()

    mocks.robot = { enabled: false, q: [0, 0, 0, 0, 0, 0, 0] }
    rerender(<TuningPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Save to flash' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Save parameters to flash?')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save to flash' }))
    await waitFor(() => expect(mocks.saveParams).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: 'Restore factory' }))
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Restore factory defaults?')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore factory' }))
    await waitFor(() => expect(mocks.resetFactoryParams).toHaveBeenCalledTimes(1))
  })

  it('surfaces a flash-save rejection', async () => {
    await renderPage()
    mocks.saveParams.mockRejectedValueOnce({
      err: { kind: 'CommandRejectedError', cmd: 0x25, code: 4, msg: 'must disable' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save to flash' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save to flash' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
  })

  it('imports a preset: previews the diff and applies with the flash option', async () => {
    await renderPage()
    const snap = makeSnapshot()
    const preview: TuningPresetPreview = {
      path: '/tmp/preset.yaml',
      name: 'preset.yaml',
      snapshot: { joints: snap.joints, global: snap.global },
      diffs: [{ label: 'J1.kp', old: 50, new: 60 }],
    }
    mocks.pickFile.mockResolvedValueOnce({ kind: 'path', path: '/tmp/preset.yaml' })
    mocks.tuningPresetPreview.mockResolvedValueOnce(preview)
    mocks.tuningApplySnapshot.mockResolvedValueOnce({
      joints: { ok: [{ key: 'kp', joint: 0, value: 60 }], fail: [] },
      global: { ok: {}, fail: {}, mask: null },
      save: { ok: true, code: null },
      saveRequested: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Import preset' }))
    await waitFor(() => expect(mocks.pickFile).toHaveBeenCalledWith('data'))
    await waitFor(() =>
      expect(mocks.tuningPresetPreview).toHaveBeenCalledWith({ path: '/tmp/preset.yaml' }),
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Import preset — diff preview')).toBeTruthy()
    expect(within(dialog).getByText('J1.kp')).toBeTruthy()
    const body = dialog.querySelector('[data-slot="dialog-body"]')
    expect(body?.className).toContain('overflow-y-auto')
    expect(body?.textContent).not.toContain('Import preset — diff preview')
    expect(body?.textContent).not.toContain('Apply')
    const flash = within(dialog).getByRole('checkbox') as HTMLInputElement
    expect(flash.checked).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }))

    await waitFor(() =>
      expect(mocks.tuningApplySnapshot).toHaveBeenCalledWith(preview.snapshot, true),
    )
  })

  it('imports a preset from browser-read text when there is no local window', async () => {
    await renderPage()
    const snap = makeSnapshot()
    const preview: TuningPresetPreview = {
      path: '',
      name: 'preset.yaml',
      snapshot: { joints: snap.joints, global: snap.global },
      diffs: [{ label: 'J1.kp', old: 50, new: 60 }],
    }
    const source = { name: 'preset.yaml', content: 'joints: []' }
    mocks.pickFile.mockResolvedValueOnce({ kind: 'content', ...source })
    mocks.tuningPresetPreview.mockResolvedValueOnce(preview)

    fireEvent.click(screen.getByRole('button', { name: 'Import preset' }))
    await waitFor(() => expect(mocks.tuningPresetPreview).toHaveBeenCalledWith(source))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('preset.yaml')).toBeTruthy()
  })

  it('imports HYY config: asymmetry warning defaults to cancel; continue previews and applies', async () => {
    await renderPage()
    mocks.pickFile.mockResolvedValue({ kind: 'path', path: '/tmp/DeviceConfig.yaml' })
    mocks.tuningHyyPreview.mockResolvedValue(hyyPreview(true))

    fireEvent.click(screen.getByRole('button', { name: 'Import identification result' }))
    await waitFor(() => expect(mocks.pickFile).toHaveBeenCalledWith('yaml'))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Arm hardware may be faulty')).toBeTruthy()
    const cancel = within(dialog).getByRole('button', { name: 'Cancel (check first)' })
    expect(document.activeElement).toBe(cancel)
    fireEvent.click(cancel)
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalled())
    expect(mocks.tuningHyyApply).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Import identification result' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'I understand, continue' }))
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Import identification result — diff preview')).toBeTruthy()
    expect(within(dialog).getByText(/Unmapped fields \(1\)/)).toBeTruthy()
    expect(within(dialog).getByText(/Identification rig configuration/)).toBeTruthy()
    expect(within(dialog).getByText('Dynamics model (1)')).toBeTruthy()
    expect(within(dialog).getByText('B1.m')).toBeTruthy()
    mocks.tuningHyyApply.mockResolvedValueOnce(hyyResult())
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }))

    await waitFor(() =>
      expect(mocks.tuningHyyApply).toHaveBeenCalledWith(
        { path: '/tmp/DeviceConfig.yaml' },
        true,
        true,
      ),
    )
    const result = await screen.findByRole('dialog')
    expect(within(result).getByText('Import result')).toBeTruthy()
    expect(within(result).getByText('Model matches what was written')).toBeTruthy()
    expect(within(result).getByText('Saved to flash')).toBeTruthy()
  })

  it('exports the current parameters through the daemon export path', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    await waitFor(() => expect(mocks.tuningExport).toHaveBeenCalled())
    await waitFor(() => expect(mocks.exportFile).toHaveBeenCalled())
    const [blob, filename] = mocks.exportFile.mock.calls[0]
    expect(filename).toBe('litearm_params.yaml')
    expect(blob).toBeInstanceOf(Blob)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled())
  })

  it('shows explicit unsupported states for motion limits and model import', async () => {
    const snap = makeSnapshot({
      motion: { supported: false, joints: [] },
      modelSupported: false,
    })
    await renderPage(snap)
    expect(screen.getByText(/does not support motion limits/)).toBeTruthy()
    const importBtn = screen.getByRole('button', { name: 'Import identification result' })
    expect((importBtn as HTMLButtonElement).disabled).toBe(true)
    expect(importBtn.getAttribute('title')).toMatch(/does not support online model import/)
    expect(screen.queryByLabelText('motion.J1.speed_limit')).toBeNull()
  })

  it('shows catalog parameter details in the info dialog', async () => {
    await renderPage()
    const kp = catalog.joints.find((p) => p.key === 'kp')!
    fireEvent.click(screen.getByRole('button', { name: 'Show details for Joint stiffness' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(kp.role.en)).toBeTruthy()
    expect(within(dialog).getByText(kp.hint.en)).toBeTruthy()
    expect(within(dialog).getByText(kp.detail.en)).toBeTruthy()
    expect(within(dialog).getByText('kp')).toBeTruthy()
  })

  it('uses Simplified Chinese copy when the language is zh', async () => {
    await i18n.changeLanguage('zh')
    await renderPage()
    expect(screen.getByText('参数调参')).toBeTruthy()
    expect(screen.getByText('关节刚度')).toBeTruthy()
  })
})
