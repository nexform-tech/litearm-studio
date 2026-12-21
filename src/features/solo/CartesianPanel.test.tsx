import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { PadCell } from '@/components/DirectionPad'
import type { SegItem } from '@/components/SegmentedControl'
import { CartesianPanel, type MovePathResult } from './CartesianPanel'
import { WAYPOINT_STORAGE_KEY } from './waypoints'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，queryByText 会命中别人的节点。
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  localStorage.clear()
  toastMocks.warning.mockReset()
  toastMocks.error.mockReset()
  toastMocks.success.mockReset()
  toastMocks.info.mockReset()
  // 默认模拟纯浏览器/dev：没有本地 daemon 接口，走 localStorage 兜底。
  vi.stubGlobal('fetch', undefined)
})

const toastMocks = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))

// 面板本身没有 i18n 之外的依赖；sonner 只是被 transitively 引到，替掉免得真弹窗。
vi.mock('sonner', () => ({ toast: toastMocks }))

const NOTICE_ID = 'solo-waypoint-notice'

const frames: SegItem[] = [
  { key: 'base', label: '基坐标系', active: true, onClick: vi.fn() },
  { key: 'tool', label: '工具坐标系', active: false, onClick: vi.fn() },
]
// 盘面顺序即位置（十字形）：顶部一对 → 上 → 左/标签/右 → 下。
const transCells: PadCell[] = [
  ['Z+', '上'],
  ['Z−', '下'],
  ['X+', '前'],
  ['Y+', '左'],
  ['平移', '(mm)', true],
  ['Y−', '右'],
  ['X−', '后'],
]
const rotCells: PadCell[] = [
  ['RZ+', '绕基Z'],
  ['RZ−', '绕基Z'],
  ['RY−', '绕基Y'],
  ['RX+', '绕基X'],
  ['旋转', '(deg)', true],
  ['RX−', '绕基X'],
  ['RY+', '绕基Y'],
]

type PoseInput = {
  pos: [number, number, number]
  rpy: [number, number, number]
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function panel(overrides: Partial<Parameters<typeof CartesianPanel>[0]> = {}) {
  return (
    <CartesianPanel
      frames={frames}
      transCells={transCells}
      rotCells={rotCells}
      onJogPress={vi.fn()}
      transSteps={['10 mm']}
      rotSteps={['5 °']}
      transStep="10 mm"
      rotStep="5 °"
      setTransStep={vi.fn()}
      setRotStep={vi.fn()}
      zeroGravity={false}
      fault={false}
      speed={50}
      {...overrides}
    />
  )
}

function renderPanel(overrides: Partial<Parameters<typeof CartesianPanel>[0]> = {}) {
  return render(panel(overrides))
}

function waypointRows() {
  return screen.queryAllByTestId(/^waypoint-\d+$/)
}

async function clickAndFlush(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el)
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

/** Render the panel and record the given poses through the real Record button. */
async function seedWaypoints(
  poses: PoseInput[],
  overrides: Partial<Parameters<typeof CartesianPanel>[0]> = {},
) {
  const onSyncCurrentPose = vi.fn()
  for (const p of poses) onSyncCurrentPose.mockResolvedValueOnce(p)
  const utils = renderPanel({ onSyncCurrentPose, ...overrides })
  for (let i = 0; i < poses.length; i++) {
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(i + 1))
  }
  return { ...utils, onSyncCurrentPose }
}

function rowButton(index: number, label: string) {
  const row = within(screen.getByTestId(`waypoint-${index}`))
  return row.getByRole('button', { name: label }) as HTMLButtonElement
}

function poseInput(label: string) {
  return screen.getByLabelText(label) as HTMLInputElement
}

const poseA: PoseInput = { pos: [0.1, 0.2, 0.3], rpy: [0.01, 1.5, 0.02] }
const poseB: PoseInput = { pos: [0.4, 0.5, 0.6], rpy: [0.03, 1.55, 0.04] }
const poseC: PoseInput = { pos: [0.7, 0.8, 0.9], rpy: [0.05, 1.6, 0.06] }

const toPose = (p: PoseInput) => [...p.pos, ...p.rpy]

describe('CartesianPanel waypoint list', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('records the current pose and runs the collected waypoints after confirmation', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    await seedWaypoints([poseA, poseB], { onMovePath })

    expect(screen.getByTestId('waypoint-count').textContent).toContain('2/32')

    fireEvent.click(screen.getByTestId('waypoint-run'))
    expect(onMovePath).not.toHaveBeenCalled()
    const dialog = screen.getByTestId('waypoint-run-dialog')
    expect(within(dialog).getByText(i18n.t('solo:cartesian.waypoints.runConfirmTitle'))).toBeTruthy()
    expect(dialog.textContent).toContain('2')
    expect(dialog.textContent).toContain('50%')

    fireEvent.click(screen.getByTestId('waypoint-run-cancel'))
    expect(screen.queryByTestId('waypoint-run-dialog')).toBeNull()
    expect(onMovePath).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))
    expect(onMovePath).toHaveBeenCalledTimes(1)
    expect(onMovePath.mock.calls[0][0]).toEqual([toPose(poseA), toPose(poseB)])
  })

  it('shows the configured speed and count in the run confirmation', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    await seedWaypoints([poseA], { speed: 80, onMovePath })
    fireEvent.click(screen.getByTestId('waypoint-run'))
    const dialog = screen.getByTestId('waypoint-run-dialog')
    expect(dialog.textContent).toContain('80%')
    expect(dialog.textContent).toContain('1')
  })

  it('does not record when the current pose cannot be read', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(null)
    renderPanel({ onSyncCurrentPose })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(onSyncCurrentPose).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('#1')).toBeNull()
  })

  it('rejects a recorded pose with non-finite values', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue({
      pos: [0.1, Number.NaN, 0.3],
      rpy: [0, 1.5, 0],
    })
    renderPanel({ onSyncCurrentPose })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledWith(
        i18n.t('solo:cartesian.waypoints.invalidPose'),
        { id: NOTICE_ID },
      ),
    )
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect(waypointRows()).toHaveLength(0)
  })

  it('rounds a loaded waypoint to 4 decimals and updates the target fields', async () => {
    await seedWaypoints([
      {
        pos: [0.123456, 0.00004, 0.5],
        rpy: [0.123456, 1.23456, 0.987654],
      },
    ])

    fireEvent.click(screen.getByTestId('waypoint-0'))

    expect(poseInput('X (m)').value).toBe('0.1235')
    expect(poseInput('Y (m)').value).toBe('0')
    expect(poseInput('Z (m)').value).toBe('0.5')
    expect(poseInput('Roll (rad)').value).toBe('0.1235')
    expect(poseInput('Pitch (rad)').value).toBe('1.2346')
    expect(poseInput('Yaw (rad)').value).toBe('0.9877')
    expect(screen.getByTestId('waypoint-0').getAttribute('aria-current')).toBe('true')
  })

  it('supports selection, replace, reorder, remove and clear with confirmations', async () => {
    await seedWaypoints([poseA, poseB])

    // Selection follows the row.
    fireEvent.click(screen.getByTestId('waypoint-1'))
    expect(screen.getByTestId('waypoint-1').getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('waypoint-0').getAttribute('aria-current')).toBeNull()

    // Replace selected uses the target fields.
    fireEvent.click(screen.getByTestId('waypoint-0'))
    fireEvent.change(poseInput('X (m)'), { target: { value: '0.5' } })
    fireEvent.click(screen.getByTestId('waypoint-replace'))
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.500')

    // Reorder moves the selected waypoint and keeps it selected.
    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.down')))
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.400')
    expect(screen.getByTestId('waypoint-1').textContent).toContain('X 0.500')
    expect(screen.getByTestId('waypoint-1').getAttribute('aria-current')).toBe('true')

    // Delete asks for confirmation and adjusts selection.
    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.remove')))
    const deleteDialog = screen.getByTestId('waypoint-delete-dialog')
    expect(deleteDialog.textContent).toContain('第 1 个路点')
    fireEvent.click(screen.getByTestId('waypoint-delete-cancel'))
    expect(waypointRows()).toHaveLength(2)

    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.remove')))
    fireEvent.click(screen.getByTestId('waypoint-delete-confirm'))
    expect(waypointRows()).toHaveLength(1)
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.500')
    expect(screen.getByTestId('waypoint-0').getAttribute('aria-current')).toBe('true')

    // Clear asks for confirmation.
    fireEvent.click(screen.getByTestId('waypoint-clear'))
    const clearDialog = screen.getByTestId('waypoint-clear-dialog')
    expect(clearDialog.textContent).toContain('1')
    fireEvent.click(screen.getByTestId('waypoint-clear-cancel'))
    expect(waypointRows()).toHaveLength(1)

    fireEvent.click(screen.getByTestId('waypoint-clear'))
    fireEvent.click(screen.getByTestId('waypoint-clear-confirm'))
    expect(waypointRows()).toHaveLength(0)
    expect(screen.getByText(i18n.t('solo:cartesian.waypoints.empty'))).toBeTruthy()
    expect(screen.getByTestId('waypoint-count').textContent).toContain('0/32')
  })

  it('passes a snapshot of the reordered list to onMovePath', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    await seedWaypoints([poseA, poseB, poseC], { onMovePath })

    // Move #3 up one position: [A, C, B].
    fireEvent.click(rowButton(2, i18n.t('solo:cartesian.waypoints.up')))

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    expect(onMovePath).toHaveBeenCalledTimes(1)
    expect(onMovePath.mock.calls[0][0]).toEqual([
      toPose(poseA),
      toPose(poseC),
      toPose(poseB),
    ])
  })
})

describe('CartesianPanel waypoint gating', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('disables Record/Replace/Run in zero gravity with an exit hint', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    const { rerender } = renderPanel({ onSyncCurrentPose, onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-0'))

    rerender(panel({ onSyncCurrentPose, onMovePath, zeroGravity: true }))

    const add = screen.getByTestId('waypoint-add') as HTMLButtonElement
    const replace = screen.getByTestId('waypoint-replace') as HTMLButtonElement
    const run = screen.getByTestId('waypoint-run') as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect(replace.disabled).toBe(true)
    expect(run.disabled).toBe(true)
    const hint = i18n.t('solo:cartesian.waypoints.needExitZeroGravity')
    expect(add.title).toBe(hint)
    expect(replace.title).toBe(hint)
    expect(run.title).toBe(hint)
  })

  it('disables Record/Replace/Run on a fault with an arm-ready hint', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    const { rerender } = renderPanel({ onSyncCurrentPose, onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-0'))

    rerender(panel({ onSyncCurrentPose, onMovePath, fault: true }))

    const hint = i18n.t('solo:cartesian.waypoints.needEnabled')
    for (const id of ['waypoint-add', 'waypoint-replace', 'waypoint-run']) {
      const btn = screen.getByTestId(id) as HTMLButtonElement
      expect(btn.disabled).toBe(true)
      expect(btn.title).toBe(hint)
    }
  })

  it('disables waypoint actions in sim mode, unsupported firmware and when disconnected', () => {
    const hint = i18n.t('solo:cartesian.waypoints.needEnabled')
    const { rerender } = renderPanel({ simMode: true })
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).title).toBe(hint)

    rerender(panel({ cartUnsupported: true }))
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).title).toBe(hint)

    rerender(panel({ connected: false }))
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).title).toBe(hint)

    rerender(panel({ enabled: false }))
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).title).toBe(hint)
  })

  it('shows the empty hint on Run and replaceHint on Replace when disabled', () => {
    renderPanel({ onSyncCurrentPose: vi.fn(), onMovePath: vi.fn() })
    const run = screen.getByTestId('waypoint-run') as HTMLButtonElement
    expect(run.disabled).toBe(true)
    expect(run.title).toBe(i18n.t('solo:cartesian.waypoints.empty'))

    const replace = screen.getByTestId('waypoint-replace') as HTMLButtonElement
    expect(replace.disabled).toBe(true)
    expect(replace.title).toBe(i18n.t('solo:cartesian.waypoints.replaceHint'))
  })

  it('stops at 32 waypoints and explains the limit', async () => {
    const poses = Array.from({ length: 32 }, (_, i) => ({
      pos: [i / 100, 0, 0.4] as [number, number, number],
      rpy: [0, 1.57, 0] as [number, number, number],
    }))
    await seedWaypoints(poses)

    expect(screen.getByTestId('waypoint-count').textContent).toContain('32/32')
    const add = screen.getByTestId('waypoint-add') as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect(add.title).toBe(i18n.t('solo:cartesian.waypoints.atLimit'))
  })
})

describe('CartesianPanel waypoint execution', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('shows an indeterminate progress panel and reports pathDone on settle', async () => {
    const pending = deferred<MovePathResult | null>()
    const onMovePath = vi.fn().mockReturnValue(pending.promise)
    await seedWaypoints([poseA, poseB], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    const progress = screen.getByTestId('waypoint-progress')
    expect(progress.getAttribute('role')).toBe('progressbar')
    const runningText = i18n.t('solo:cartesian.waypoints.running', { total: 2 })
    expect(progress.getAttribute('aria-valuetext')).toBe(runningText)
    expect(within(progress).getByText(runningText)).toBeTruthy()
    // No fake per-point index.
    expect(progress.textContent).not.toContain('1/2')
    // The strip floats over the list body instead of pushing controls down.
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect(progress.className).toContain('absolute')
    expect(progress.className).toContain('z-10')
    expect(progress.className).toContain('bg-card')
    expect(progress.className).toContain('shadow')
    expect(progress.className).not.toContain('backdrop')
    expect(progress.parentElement?.className).toContain('relative')
    expect(screen.getByTestId('waypoint-panel').className).toContain('relative')
    expect(progress.parentElement?.contains(screen.getByTestId('waypoint-0'))).toBe(true)
    expect(progress.className).toContain('max-h-')
    expect(progress.className).toContain('overflow-y-auto')
    const list = screen.getByTestId('waypoint-0').parentElement
    expect(list?.className).toContain('overflow-y-auto')
    expect(list?.className).toContain('pb-24')
    expect(list?.style.paddingBottom).toBe('6rem')

    await act(async () => {
      pending.resolve({ ok: true, settled: true })
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })

    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect(screen.getByTestId('waypoint-0').parentElement?.className).not.toContain('pb-24')
    expect(screen.getByTestId('waypoint-0').parentElement?.style.paddingBottom).toBe('')
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('solo:cartesian.waypoints.pathDone'),
      { id: NOTICE_ID },
    )
  })

  it('leaves the notSettled warning to the hook without duplicating it', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: false })
    await seedWaypoints([poseA], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    expect(onMovePath).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect(toastMocks.warning).not.toHaveBeenCalled()
    expect(toastMocks.error).not.toHaveBeenCalled()
  })

  it('does not duplicate the hook failure notice when onMovePath returns null', async () => {
    const onMovePath = vi.fn().mockResolvedValue(null)
    await seedWaypoints([poseA], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    expect(onMovePath).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect(toastMocks.error).not.toHaveBeenCalled()
    expect(toastMocks.success).not.toHaveBeenCalled()
  })

  it('reports pathFailed when the hook returns ok=false', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: false, settled: false })
    await seedWaypoints([poseA], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith(
        i18n.t('solo:cartesian.waypoints.pathFailed'),
        { id: NOTICE_ID },
      ),
    )
  })

  it('catches a thrown error from onMovePath and reports pathFailed', async () => {
    const onMovePath = vi.fn().mockRejectedValue(new Error('controller busy'))
    await seedWaypoints([poseA], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenLastCalledWith(
        i18n.t('solo:cartesian.waypoints.pathFailed'),
        { id: NOTICE_ID },
      ),
    )
    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect((screen.getByTestId('waypoint-run') as HTMLButtonElement).disabled).toBe(false)
  })

  it('gates a stale confirmation dialog with one warning and does not call the hook', async () => {
    const onMovePath = vi.fn().mockResolvedValue({ ok: true, settled: true })
    const utils = await seedWaypoints([poseA], { onMovePath })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    expect(screen.getByTestId('waypoint-run-dialog')).toBeTruthy()

    // The arm enters zero gravity while the confirmation dialog is open.
    utils.rerender(panel({ onMovePath, zeroGravity: true }))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    expect(onMovePath).not.toHaveBeenCalled()
    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect(screen.queryByTestId('waypoint-notice')).toBeNull()
    expect(toastMocks.warning).toHaveBeenCalledTimes(1)
    expect(toastMocks.warning).toHaveBeenLastCalledWith(
      i18n.t('solo:cartesian.waypoints.needExitZeroGravity'),
      { id: NOTICE_ID },
    )
    expect(toastMocks.error).not.toHaveBeenCalled()
  })

  it('locks all editing and motion controls while the path is running', async () => {
    const pending = deferred<MovePathResult | null>()
    const onMovePath = vi.fn().mockReturnValue(pending.promise)
    const onJogPress = vi.fn()
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onSyncCurrentPose, onMovePath, onJogPress, onMovelTarget })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-0'))
    // Change the target so a row click during execution would be visible.
    fireEvent.change(poseInput('X (m)'), { target: { value: '0.5' } })

    fireEvent.click(screen.getByTestId('waypoint-run'))
    await clickAndFlush(screen.getByTestId('waypoint-run-confirm'))

    const runningText = i18n.t('solo:cartesian.waypoints.running', { total: 1 })
    const add = screen.getByTestId('waypoint-add') as HTMLButtonElement
    const replace = screen.getByTestId('waypoint-replace') as HTMLButtonElement
    const run = screen.getByTestId('waypoint-run') as HTMLButtonElement
    const clear = screen.getByTestId('waypoint-clear') as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect(replace.disabled).toBe(true)
    expect(run.disabled).toBe(true)
    expect(run.textContent).toContain(runningText)
    expect(clear.disabled).toBe(true)

    const loadBtn = rowButton(0, `${i18n.t('solo:cartesian.waypoints.load')} #1`)
    expect(loadBtn.disabled).toBe(true)
    expect(rowButton(0, i18n.t('solo:cartesian.waypoints.up')).disabled).toBe(true)
    expect(rowButton(0, i18n.t('solo:cartesian.waypoints.down')).disabled).toBe(true)
    expect(rowButton(0, i18n.t('solo:cartesian.waypoints.remove')).disabled).toBe(true)

    // Row click does not load the pose into the target fields.
    expect(poseInput('X (m)').value).toBe('0.5')
    fireEvent.click(screen.getByTestId('waypoint-0'))
    expect(poseInput('X (m)').value).toBe('0.5')

    expect(poseInput('X (m)').disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement).disabled,
    ).toBe(true)

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    fireEvent.pointerDown(screen.getByRole('button', { name: 'X+' }))
    expect(onJogPress).not.toHaveBeenCalled()

    // Frame / step controls are locked too.
    expect(
      (screen.getByRole('radio', { name: '工具坐标系' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    const stepTriggers = screen.getAllByRole('combobox') as HTMLButtonElement[]
    expect(stepTriggers.length).toBeGreaterThan(0)
    expect(stepTriggers.every((el) => el.disabled)).toBe(true)

    await act(async () => {
      pending.resolve({ ok: true, settled: true })
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })

    expect(screen.queryByTestId('waypoint-progress')).toBeNull()
    expect((screen.getByTestId('waypoint-add') as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByTestId('waypoint-run') as HTMLButtonElement).disabled).toBe(false)
    expect(poseInput('X (m)').disabled).toBe(false)
    expect(
      (screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(rowButton(0, `${i18n.t('solo:cartesian.waypoints.load')} #1`).disabled).toBe(false)
  })
})

describe('CartesianPanel pose input safety', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('does not turn an empty input into 0', async () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const x = poseInput('X (m)')
    fireEvent.change(x, { target: { value: '' } })
    expect(x.value).toBe('')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    await waitFor(() => expect(onMovelTarget).toHaveBeenCalledTimes(1))
    expect(onMovelTarget.mock.calls[0][0][0]).toBe(0.32)

    // Blur restores the last valid value.
    fireEvent.blur(x)
    expect(x.value).toBe('0.32')
  })

  it('ignores non-finite input values', async () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const y = poseInput('Y (m)')
    fireEvent.change(y, { target: { value: '1e999' } })
    fireEvent.change(y, { target: { value: 'NaN' } })

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    await waitFor(() => expect(onMovelTarget).toHaveBeenCalledTimes(1))
    expect(onMovelTarget.mock.calls[0][0][1]).toBe(0)
    expect(Number.isFinite(onMovelTarget.mock.calls[0][0][1])).toBe(true)
  })

  it('still accepts valid numeric edits', async () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    fireEvent.change(poseInput('X (m)'), { target: { value: '0.5' } })
    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    await waitFor(() => expect(onMovelTarget).toHaveBeenCalledTimes(1))
    expect(onMovelTarget.mock.calls[0][0][0]).toBe(0.5)
  })
})

describe('CartesianPanel record race', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('discards a late recorded pose when the list was deleted while reading', async () => {
    const pending = deferred<PoseInput | null>()
    const onSyncCurrentPose = vi
      .fn()
      .mockResolvedValueOnce(poseA)
      .mockImplementationOnce(() => pending.promise)
    renderPanel({ onSyncCurrentPose })

    // Record one point, then start a second record that stays pending.
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-add'))
    expect(screen.getByTestId('waypoint-add').hasAttribute('disabled')).toBe(true)

    // Clear and Run are disabled while the record read is pending.
    expect((screen.getByTestId('waypoint-clear') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('waypoint-run') as HTMLButtonElement).disabled).toBe(true)

    // Delete the existing waypoint while the read is still pending.
    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.remove')))
    fireEvent.click(screen.getByTestId('waypoint-delete-confirm'))
    expect(waypointRows()).toHaveLength(0)

    await act(async () => {
      pending.resolve(poseB)
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })

    // The late reading must not resurrect the deleted list.
    expect(waypointRows()).toHaveLength(0)
    expect(screen.getByText(i18n.t('solo:cartesian.waypoints.empty'))).toBeTruthy()
  })

  it('discards a late recorded pose when the list was reordered while reading', async () => {
    const pending = deferred<PoseInput | null>()
    const onSyncCurrentPose = vi
      .fn()
      .mockResolvedValueOnce(poseA)
      .mockResolvedValueOnce(poseB)
      .mockImplementationOnce(() => pending.promise)
    renderPanel({ onSyncCurrentPose })

    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(2))

    // Start a third record and reorder while it is pending.
    fireEvent.click(screen.getByTestId('waypoint-add'))
    fireEvent.click(rowButton(1, i18n.t('solo:cartesian.waypoints.up')))
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.400')

    await act(async () => {
      pending.resolve(poseC)
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })

    expect(waypointRows()).toHaveLength(2)
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.400')
    expect(screen.getByTestId('waypoint-1').textContent).toContain('X 0.100')
  })
})

describe('CartesianPanel capability notice', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('explains the missing planner and disables movel when cartUnsupported', () => {
    renderPanel({ cartUnsupported: true })

    expect(screen.getByText(/未编译笛卡尔规划/)).toBeTruthy()

    // 盘面与 movel 表单同屏并存，不需要先切子模式。
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('blames the link, not the firmware, when the probe went unanswered', () => {
    // 同样是"笛卡尔不可用"，但成因是探测那几帧丢了 —— 操作员该去看线缆，而不是刷固件。
    renderPanel({ cartUnsupported: true, cartProbeSilent: true })

    expect(screen.getByText(/没有应答笛卡尔规划探测/)).toBeTruthy()
    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()

    // 处理不变：不可用就是不可用，两个入口一样关掉。
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
  })

  it('leaves the panel fully usable when the firmware supports cartesian planning', () => {
    renderPanel()

    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(false)
    expect(screen.getByRole('button', { name: /同步当前位姿/ })).toBeTruthy()
  })

  it('keeps showing the simulation hint in sim mode', () => {
    renderPanel({ simMode: true })

    expect(screen.getByText('仿真模式仅支持关节空间操作')).toBeTruthy()
    expect(screen.queryByText(/未编译笛卡尔规划/)).toBeNull()
  })

  it('disables the cartesian controls while the arm is disconnected', () => {
    renderPanel({ connected: false })

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls while the arm is not enabled', () => {
    // 未使能时固件会以 ERR [3A,3] 拒绝每一条 movel；点动盘与 movel 都必须先置灰，
    // 不能等操作员点下去再弹一串固件报错。
    renderPanel({ connected: true, enabled: false })

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')

    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls in zero gravity mode with an explanation', () => {
    // 零重力下固件拒绝 movel，臂还会继续在重力下下垂（issue #299）。
    renderPanel({ zeroGravity: true })

    expect(screen.getByTestId('cartesian-zero-gravity-notice').textContent)
      .toBe(i18n.t('solo:cartesian.zeroGravityHint'))

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })

  it('disables the cartesian controls while faulted with an explanation', () => {
    renderPanel({ fault: true })

    expect(screen.getByTestId('cartesian-fault-notice').textContent)
      .toBe(i18n.t('solo:cartesian.faultHint'))

    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(movel.disabled).toBe(true)
    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
  })
})

describe('CartesianPanel target pose fields', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement

  it('accepts negative values and intermediate drafts in every pose field', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    for (const label of ['X (m)', 'Y (m)', 'Z (m)', 'Roll (rad)', 'Pitch (rad)', 'Yaw (rad)']) {
      const input = field(label)
      // 不用 type="number"：原生 spinner 又小又不受控，而且 WebKit/Chromium 会把
      // 单独的 "-" 报成空串。
      expect(input.type).toBe('text')
      expect(input.inputMode).toBe('decimal')

      for (const draft of ['-', '-0', '-0.', '-0.3']) {
        fireEvent.change(input, { target: { value: draft } })
        expect(input.value).toBe(draft)
      }
    }

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([-0.3, -0.3, -0.3], [-0.3, -0.3, -0.3])
  })

  it('keeps the last valid value when the draft is empty or only a sign', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const roll = field('Roll (rad)')
    fireEvent.change(roll, { target: { value: '-0.3' } })
    fireEvent.change(roll, { target: { value: '-' } })
    expect(roll.value).toBe('-')

    // 中间态不覆盖已提交的值：失焦后回到上一个合法值，movel 也用它。
    fireEvent.blur(roll)
    expect(roll.value).toBe('-0.3')

    fireEvent.change(roll, { target: { value: '' } })
    fireEvent.blur(roll)
    expect(roll.value).toBe('-0.3')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.32, 0, 0.45], [-0.3, 1.57, 0])
  })

  it('steps with the in-panel buttons, including below zero', () => {
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onMovelTarget })

    const yaw = field('Yaw (rad)')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) −' }))
    expect(yaw.value).toBe('-0.05')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) −' }))
    expect(yaw.value).toBe('-0.1')
    fireEvent.click(screen.getByRole('button', { name: 'Yaw (rad) +' }))
    expect(yaw.value).toBe('-0.05')

    // 0.32 - 0.005 不应带出浮点尾数。
    fireEvent.click(screen.getByRole('button', { name: 'X (m) −' }))
    expect(field('X (m)').value).toBe('0.315')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.315, 0, 0.45], [0, 1.57, -0.05])
  })

  it('commits on Enter and discards an invalid draft on Escape', () => {
    renderPanel()

    const x = field('X (m)')
    x.focus()
    fireEvent.change(x, { target: { value: '-1.5' } })
    fireEvent.keyDown(x, { key: 'Enter' })
    expect(x.value).toBe('-1.5')

    fireEvent.change(x, { target: { value: '-' } })
    fireEvent.keyDown(x, { key: 'Escape' })
    expect(x.value).toBe('-1.5')
  })

  it('replaces fields and drops an in-progress draft when syncing the current pose', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue({
      pos: [0.1, -0.2, 0.3],
      rpy: [-0.4, 0.5, -0.6],
    })
    const onMovelTarget = vi.fn().mockResolvedValue(undefined)
    renderPanel({ onSyncCurrentPose, onMovelTarget })

    fireEvent.change(field('X (m)'), { target: { value: '-' } })
    fireEvent.click(screen.getByRole('button', { name: /同步当前位姿/ }))

    await waitFor(() => expect(field('X (m)').value).toBe('0.1'))
    expect(field('Y (m)').value).toBe('-0.2')
    expect(field('Roll (rad)').value).toBe('-0.4')

    fireEvent.click(screen.getByRole('button', { name: /运动到目标位姿/ }))
    expect(onMovelTarget).toHaveBeenCalledWith([0.1, -0.2, 0.3], [-0.4, 0.5, -0.6])
  })
})

describe('CartesianPanel motion lock during trajectory replay', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('locks pads, movel/sync and waypoint actions with a hint while replay is active', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    const onJogPress = vi.fn()
    const onMovePath = vi.fn()
    const utils = renderPanel({ onSyncCurrentPose, onJogPress, onMovePath })
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    fireEvent.click(screen.getByTestId('waypoint-0'))
    expect((screen.getByTestId('waypoint-run') as HTMLButtonElement).disabled).toBe(false)

    utils.rerender(panel({ onSyncCurrentPose, onJogPress, onMovePath, motionLocked: true }))

    const locked = i18n.t('solo:trajectory.motionLocked')
    expect(screen.getByTestId('cartesian-motion-locked').textContent).toContain(locked)
    const pads = screen.getByTestId('cartesian-jog-pads') as HTMLElement
    expect(pads.style.pointerEvents).toBe('none')
    expect(pads.getAttribute('aria-disabled')).toBe('true')
    fireEvent.pointerDown(screen.getByRole('button', { name: 'X+' }))
    expect(onJogPress).not.toHaveBeenCalled()

    const sync = screen.getByRole('button', { name: /同步当前位姿/ }) as HTMLButtonElement
    const movel = screen.getByRole('button', { name: /运动到目标位姿/ }) as HTMLButtonElement
    expect(sync.disabled).toBe(true)
    expect(movel.disabled).toBe(true)
    expect(sync.title).toBe(locked)
    expect(movel.title).toBe(locked)

    const add = screen.getByTestId('waypoint-add') as HTMLButtonElement
    const replace = screen.getByTestId('waypoint-replace') as HTMLButtonElement
    const run = screen.getByTestId('waypoint-run') as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect(replace.disabled).toBe(true)
    expect(run.disabled).toBe(true)
    expect(add.title).toBe(locked)
    expect(replace.title).toBe(locked)
    expect(run.title).toBe(locked)

    fireEvent.click(add)
    expect(waypointRows()).toHaveLength(1)
  })
})


function okResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

describe('CartesianPanel waypoint persistence', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it('persists recorded waypoints to localStorage across unmount and remount', async () => {
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    const first = renderPanel({ onSyncCurrentPose })
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))

    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([toPose(poseA)])
    first.unmount()

    renderPanel()
    expect(waypointRows()).toHaveLength(1)
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.100')
  })

  it('loads the daemon waypoint list as authoritative on mount', async () => {
    const fetchMock = vi.fn(async () => okResponse({ ok: true, poses: [toPose(poseB)] }))
    vi.stubGlobal('fetch', fetchMock)
    renderPanel()
    await waitFor(() => expect(waypointRows()).toHaveLength(1))
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.400')
    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([toPose(poseB)])
  })

  it('migrates local waypoints to the daemon when the daemon list is empty', async () => {
    localStorage.setItem(WAYPOINT_STORAGE_KEY, JSON.stringify([toPose(poseA)]))
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? okResponse({ ok: true }) : okResponse({ ok: true, poses: [] }),
    )
    vi.stubGlobal('fetch', fetchMock)
    renderPanel()
    expect(waypointRows()).toHaveLength(1)
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/waypoints',
        expect.objectContaining({ method: 'PUT' }),
      ),
    )
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(JSON.parse((putCall![1] as RequestInit).body as string)).toEqual({
      poses: [toPose(poseA)],
    })
  })

  it('persists edits, reorder, delete and clear to the daemon and localStorage', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? okResponse({ ok: true }) : okResponse({ ok: false }),
    )
    vi.stubGlobal('fetch', fetchMock)
    await seedWaypoints([poseA, poseB])

    fireEvent.click(screen.getByTestId('waypoint-0'))
    fireEvent.click(screen.getByTestId('waypoint-replace'))
    const replaced = toPose(poseA)
    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([
      replaced,
      toPose(poseB),
    ])

    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.down')))
    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([
      toPose(poseB),
      replaced,
    ])

    fireEvent.click(rowButton(0, i18n.t('solo:cartesian.waypoints.remove')))
    fireEvent.click(screen.getByTestId('waypoint-delete-confirm'))
    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([replaced])

    fireEvent.click(screen.getByTestId('waypoint-clear'))
    fireEvent.click(screen.getByTestId('waypoint-clear-confirm'))
    expect(JSON.parse(localStorage.getItem(WAYPOINT_STORAGE_KEY) ?? '[]')).toEqual([])
    await waitFor(() => {
      const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')
      expect(puts.length).toBeGreaterThanOrEqual(4)
      expect(JSON.parse((puts.at(-1)![1] as RequestInit).body as string)).toEqual({ poses: [] })
    })
  })

  it('does not let a late daemon load overwrite a newer local change', async () => {
    const load = deferred<Response>()
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? Promise.resolve(okResponse({ ok: true })) : load.promise,
    )
    vi.stubGlobal('fetch', fetchMock)
    const onSyncCurrentPose = vi.fn().mockResolvedValue(poseA)
    renderPanel({ onSyncCurrentPose })
    fireEvent.click(screen.getByTestId('waypoint-add'))
    await waitFor(() => expect(waypointRows()).toHaveLength(1))

    await act(async () => {
      load.resolve(okResponse({ ok: true, poses: [toPose(poseB)] }))
      for (let i = 0; i < 10; i++) await Promise.resolve()
    })
    expect(waypointRows()).toHaveLength(1)
    expect(screen.getByTestId('waypoint-0').textContent).toContain('X 0.100')
  })
})
