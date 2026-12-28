import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { ControlBar } from './ControlBar'

// vitest 未开 globals，RTL 的自动 cleanup 不会注册：不手动挂 afterEach 的话，
// 上一个用例的 DOM 会留在 document 里，按钮计数会叠加。
afterEach(cleanup)

beforeEach(async () => {
  // 断言里的按钮名一律从 i18n 实例取，不写死中文：默认语言跟运行环境走，
  // 写死会在英文环境（或 CI 的 navigator 语言）下翻车。
  await i18n.changeLanguage('zh')
})

function renderBar(overrides: Partial<Parameters<typeof ControlBar>[0]> = {}) {
  const props: Parameters<typeof ControlBar>[0] = {
    enabled: false,
    toggleEnable: vi.fn(),
    reset: vi.fn(),
    clearFault: vi.fn(),
    zeroJoints: vi.fn(),
    zeroGravity: false,
    toggleZeroGravity: vi.fn(),
    readyPose: vi.fn(),
    ...overrides,
  }
  return { props, ...render(<ControlBar {...props} />) }
}

function openReadyOptions() {
  fireEvent.click(screen.getByTestId('ready-pose-options'))
  return screen.getByTestId('ready-pose-dialog')
}

describe('ControlBar action row', () => {
  it('carries the six actions in operator order: switches, then fault recovery, then commands', () => {
    renderBar()

    const row = screen.getByTestId('control-bar-actions')

    // 分组只靠顺序：前两颗是改状态的开关（使能 / 零重力），中间两颗是故障恢复
    // （复位 / 清除故障），后两颗是运动指令（回零点 / 就绪姿态）。这一行必须是平铺的
    // 六颗，中间不夹分隔线之类的元素 —— 分隔线会把每颗按钮挤得更窄，而这一行在窄窗里
    // 已经要折成两行才盛得下（见 ControlBar 里 BIG_BUTTON 的宽度账）。
    const buttons = within(row).getAllByRole('button')
    expect(buttons.filter((b) => b.textContent).map((b) => b.textContent)).toEqual([
      i18n.t('solo:controlBar.enable'),
      i18n.t('solo:modes.drag'),
      i18n.t('solo:controlBar.reset'),
      i18n.t('solo:controlBar.clearFault'),
      i18n.t('solo:controlBar.home'),
      i18n.t('solo:controlBar.readyPose'),
    ])
    // 就绪姿态仍是同一格里的那一颗主按钮，旁边多一颗箭头打开就绪/折叠姿态选项。
    expect(within(row).getByTestId('ready-pose-options')).toBeTruthy()
    expect(row.children).toHaveLength(6)
  })

  it('gives every button exactly one icon, all in the same colour', () => {
    renderBar()
    const row = screen.getByTestId('control-bar-actions')

    for (const button of within(row).getAllByRole('button')) {
      expect(button.querySelectorAll('svg')).toHaveLength(1)
      // 六颗图标一律继承按钮文字色：没有哪一颗自带行内颜色。使能那颗曾经单独染成状态色，
      // 于是同一行里出现两种图标色 —— 图标是"这颗按钮管什么"的标识，不是状态灯。
      expect((button.querySelector('svg') as SVGElement).style.color).toBe('')
    }
  })

  it('turns zero gravity on with the first press and off with the second', () => {
    const { props, rerender } = renderBar()
    const button = screen.getByRole('button', { name: i18n.t('solo:modes.drag') })

    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(button.getAttribute('title')).toBe(i18n.t('solo:controlBar.zeroGravityOffTitle'))

    fireEvent.click(button)
    expect(props.toggleZeroGravity).toHaveBeenCalledTimes(1)

    // 受控开关：按下态由 `zeroGravity` 决定，不由 Toggle 自己记 —— 状态只从 useSoloState
    // 来（实机是广播的真实模式），否则界面会显示成操作员并未真正进入的模式。
    rerender(<ControlBar {...props} zeroGravity />)
    const pressed = screen.getByRole('button', { name: i18n.t('solo:modes.drag') })
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    expect(pressed.getAttribute('title')).toBe(i18n.t('solo:controlBar.zeroGravityOnTitle'))

    // 第二下就是关闭：同一个回调，目标模式由 hook 按当前模式取反。
    fireEvent.click(pressed)
    expect(props.toggleZeroGravity).toHaveBeenCalledTimes(2)
  })

  it('disables the zero gravity switch while a motion is active', () => {
    const { props } = renderBar({ motionActive: true })
    const zeroG = screen.getByRole('button', { name: i18n.t('solo:modes.drag') }) as HTMLButtonElement
    const home = screen.getByRole('button', { name: i18n.t('solo:controlBar.home') }) as HTMLButtonElement

    expect(zeroG.disabled).toBe(true)
    expect(zeroG.title).toBe(i18n.t('solo:controlBar.zeroGravityMotionHint'))
    fireEvent.click(zeroG)
    expect(props.toggleZeroGravity).not.toHaveBeenCalled()
    // 回零/就绪姿态不随 motionActive 禁用（就绪姿态是 supersede 接管，回零按调用时判定）。
    expect(home.disabled).toBe(false)
  })

  it('runs the ready-pose move from the same row', () => {
    const { props } = renderBar()

    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:controlBar.readyPose') }))

    expect(props.readyPose).toHaveBeenCalledTimes(1)
  })

  it('keeps every one-shot action wired to its own handler', () => {
    const { props } = renderBar()

    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:controlBar.reset') }))
    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:controlBar.clearFault') }))
    fireEvent.click(screen.getByRole('button', { name: i18n.t('solo:controlBar.home') }))

    // 复位与清除故障是两条不同的命令，各自那颗按钮必须打到各自的回调上。
    expect(props.reset).toHaveBeenCalledTimes(1)
    expect(props.clearFault).toHaveBeenCalledTimes(1)
    expect(props.zeroJoints).toHaveBeenCalledTimes(1)
  })

  it('locks zero gravity, home and ready pose while a trajectory replay is active', () => {
    const { props } = renderBar({ motionLocked: true })
    const locked = i18n.t('solo:trajectory.motionLocked')
    const zeroG = screen.getByRole('button', { name: i18n.t('solo:modes.drag') }) as HTMLButtonElement
    const home = screen.getByRole('button', { name: i18n.t('solo:controlBar.home') }) as HTMLButtonElement
    const ready = screen.getByRole('button', { name: i18n.t('solo:controlBar.readyPose') }) as HTMLButtonElement

    expect(zeroG.disabled).toBe(true)
    expect(home.disabled).toBe(true)
    expect(ready.disabled).toBe(true)
    expect(zeroG.title).toBe(locked)
    expect(home.title).toBe(locked)
    expect(ready.title).toBe(locked)
    // 回放锁定改由顶栏状态 chip 显示，按钮下方不再出现会撑高的提示条（见 TopBarStatus）。
    expect(screen.queryByTestId('control-bar-motion-locked')).toBeNull()

    fireEvent.click(zeroG)
    fireEvent.click(home)
    fireEvent.click(ready)
    expect(props.toggleZeroGravity).not.toHaveBeenCalled()
    expect(props.zeroJoints).not.toHaveBeenCalled()
    expect(props.readyPose).not.toHaveBeenCalled()

    // 使能 / 失能、复位、清除故障不是运动入口，回放期间仍然可用。
    const enable = screen.getByRole('button', { name: i18n.t('solo:controlBar.enable') }) as HTMLButtonElement
    const reset = screen.getByRole('button', { name: i18n.t('solo:controlBar.reset') }) as HTMLButtonElement
    const clearFault = screen.getByRole('button', { name: i18n.t('solo:controlBar.clearFault') }) as HTMLButtonElement
    expect(enable.disabled).toBe(false)
    expect(reset.disabled).toBe(false)
    expect(clearFault.disabled).toBe(false)
  })
})

describe('ControlBar ready/folded pose customization', () => {
  it('marks a custom ready pose with an indicator and tooltip, and leaves the default unmarked', () => {
    const { rerender, props } = renderBar()
    const ready = () => screen.getByRole('button', { name: i18n.t('solo:controlBar.readyPose') })
    expect(screen.queryByTestId('ready-pose-custom-indicator')).toBeNull()
    expect(ready().getAttribute('data-ready-pose')).toBe('default')
    expect(ready().getAttribute('title')).toBe(i18n.t('solo:controlBar.readyPoseTitle'))

    rerender(<ControlBar {...props} readyPoseCustom />)
    expect(screen.getByTestId('ready-pose-custom-indicator')).toBeTruthy()
    expect(ready().getAttribute('data-ready-pose')).toBe('custom')
    expect(ready().getAttribute('title')).toBe(i18n.t('solo:controlBar.readyPoseTitleCustom'))
  })

  it('confirms before overwriting the ready pose and calls the save handler', () => {
    const onSaveReadyPose = vi.fn(() => null)
    renderBar({ readyPoseCustom: true, onSaveReadyPose })

    const dialog = openReadyOptions()
    expect(dialog.textContent).toContain(i18n.t('solo:controlBar.readyPoseStateCustom'))

    fireEvent.click(screen.getByTestId('ready-pose-save-current'))
    // 覆盖前先确认：此时还没有调用保存。
    expect(onSaveReadyPose).not.toHaveBeenCalled()
    expect(screen.getByTestId('ready-pose-dialog').textContent).toContain(
      i18n.t('solo:controlBar.readyPoseSaveConfirmTitle'),
    )

    fireEvent.click(screen.getByTestId('ready-pose-confirm-save'))
    expect(onSaveReadyPose).toHaveBeenCalledTimes(1)
    expect(onSaveReadyPose).toHaveBeenCalledWith(false)
    expect(screen.queryByTestId('ready-pose-dialog')).toBeNull()
  })

  it('asks to save (not overwrite) on the first save and disables confirm during replay', () => {
    const onSaveReadyPose = vi.fn(() => null)
    const { rerender, props } = renderBar({ onSaveReadyPose })

    openReadyOptions()
    expect(screen.getByTestId('ready-pose-dialog').textContent).toContain(
      i18n.t('solo:controlBar.readyPoseStateDefault'),
    )
    fireEvent.click(screen.getByTestId('ready-pose-save-current'))
    const dialog = screen.getByTestId('ready-pose-dialog')
    expect(dialog.textContent).toContain(i18n.t('solo:controlBar.readyPoseSaveConfirmTitleFirst'))
    expect(dialog.textContent).not.toContain(i18n.t('solo:controlBar.readyPoseSaveConfirmTitle'))

    // 确认框打开期间回放开始：确认键必须禁用，点击也不能调用保存。
    rerender(<ControlBar {...props} motionLocked onSaveReadyPose={onSaveReadyPose} />)
    const confirm = screen.getByTestId('ready-pose-confirm-save') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(confirm.title).toBe(i18n.t('solo:trajectory.motionLocked'))
    fireEvent.click(confirm)
    expect(onSaveReadyPose).not.toHaveBeenCalled()
  })

  it('cancelling the confirmation leaves the pose unchanged', () => {
    const onSaveReadyPose = vi.fn(() => null)
    renderBar({ onSaveReadyPose })

    openReadyOptions()
    fireEvent.click(screen.getByTestId('ready-pose-save-current'))
    fireEvent.click(screen.getByTestId('ready-pose-confirm-cancel'))

    expect(onSaveReadyPose).not.toHaveBeenCalled()
    // 回到选项页，而不是直接关掉对话框。
    expect(screen.getByTestId('ready-pose-save-current')).toBeTruthy()
  })

  it('shows a validation error from the save handler and keeps the dialog open', () => {
    const message = i18n.t('solo:controlBar.readyPoseInvalidLimits', {
      joint: 4, value: '1.000', min: '-3.072', max: '0.018',
    })
    const onSaveReadyPose = vi.fn(() => message)
    renderBar({ onSaveReadyPose })

    openReadyOptions()
    fireEvent.click(screen.getByTestId('ready-pose-save-current'))
    fireEvent.click(screen.getByTestId('ready-pose-confirm-save'))

    expect(screen.getByTestId('ready-pose-error').textContent).toBe(message)
    expect(screen.getByTestId('ready-pose-dialog')).toBeTruthy()
  })

  it('confirms restoring the default and allows clearing a stale custom pose', () => {
    const onRestoreDefaultReadyPose = vi.fn(() => null)
    const { rerender, props } = renderBar({ onRestoreDefaultReadyPose })

    openReadyOptions()
    expect((screen.getByTestId('ready-pose-restore-default') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('ready-pose-close'))

    // 自定义姿态生效时可恢复，且必须先确认。
    rerender(
      <ControlBar
        {...props}
        readyPoseCustom
        readyPoseStoredCustom
        onRestoreDefaultReadyPose={onRestoreDefaultReadyPose}
      />,
    )
    openReadyOptions()
    const restore = screen.getByTestId('ready-pose-restore-default') as HTMLButtonElement
    expect(restore.disabled).toBe(false)
    fireEvent.click(restore)
    expect(onRestoreDefaultReadyPose).not.toHaveBeenCalled()
    expect(screen.getByTestId('ready-pose-dialog').textContent).toContain(
      i18n.t('solo:controlBar.readyPoseRestoreConfirmTitle'),
    )
    expect(screen.queryByTestId('ready-pose-default-warning')).toBeNull()
    fireEvent.click(screen.getByTestId('ready-pose-confirm-restore'))
    expect(onRestoreDefaultReadyPose).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('ready-pose-dialog')).toBeNull()

    // 存储里留着与当前臂不匹配的过期自定义记录：生效的是默认姿态，但仍可清除它。
    rerender(
      <ControlBar
        {...props}
        readyPoseCustom={false}
        readyPoseStoredCustom
        onRestoreDefaultReadyPose={onRestoreDefaultReadyPose}
      />,
    )
    openReadyOptions()
    expect(screen.getByTestId('ready-pose-dialog').textContent).toContain(
      i18n.t('solo:controlBar.readyPoseStateStale'),
    )
    expect((screen.getByTestId('ready-pose-restore-default') as HTMLButtonElement).disabled).toBe(false)
  })

  it('warns before clearing a usable custom pose and allows either choice', () => {
    const onRestoreDefaultReadyPose = vi.fn(() => null)
    const message = 'J2 exceeds the current limit'
    renderBar({ readyPoseCustom: true, readyPoseDefaultError: message, onRestoreDefaultReadyPose })

    const dialog = openReadyOptions()
    expect(dialog.textContent).not.toContain(message)
    fireEvent.click(screen.getByTestId('ready-pose-restore-default'))
    expect(dialog.textContent).toContain(i18n.t('solo:controlBar.readyPoseRestoreConfirmBody'))
    expect(dialog.textContent).toContain(message)
    fireEvent.click(screen.getByTestId('ready-pose-confirm-cancel'))
    expect(onRestoreDefaultReadyPose).not.toHaveBeenCalled()
    expect(dialog.textContent).not.toContain(message)

    fireEvent.click(screen.getByTestId('ready-pose-restore-default'))
    fireEvent.click(screen.getByTestId('ready-pose-confirm-restore'))
    expect(onRestoreDefaultReadyPose).toHaveBeenCalledTimes(1)
  })

  it('shows a restore failure from the handler and keeps the dialog open', () => {
    const message = i18n.t('solo:controlBar.readyPoseRestoreFailed')
    const onRestoreDefaultReadyPose = vi.fn(() => message)
    renderBar({
      readyPoseCustom: true,
      readyPoseStoredCustom: true,
      onRestoreDefaultReadyPose,
    })

    openReadyOptions()
    fireEvent.click(screen.getByTestId('ready-pose-restore-default'))
    fireEvent.click(screen.getByTestId('ready-pose-confirm-restore'))

    expect(screen.getByTestId('ready-pose-error').textContent).toBe(message)
    expect(screen.getByTestId('ready-pose-dialog')).toBeTruthy()
  })

  it('disables saving while not enabled, moving, faulted, disconnected, in zero gravity, sim or replay', () => {
    const cases: Array<[Parameters<typeof ControlBar>[0]['readyPoseSaveBlockedReason'], string]> = [
      ['notEnabled', i18n.t('solo:controlBar.readyPoseSaveDisabledNotEnabled')],
      ['zeroGravity', i18n.t('solo:controlBar.readyPoseSaveDisabledZeroGravity')],
      ['moving', i18n.t('solo:controlBar.readyPoseSaveDisabledMoving')],
      ['faulted', i18n.t('solo:controlBar.readyPoseSaveDisabledFaulted')],
      ['notConnected', i18n.t('solo:controlBar.readyPoseSaveDisabledNotConnected')],
      ['sim', i18n.t('solo:controlBar.readyPoseSaveDisabledSim')],
    ]
    for (const [reason, title] of cases) {
      renderBar({ readyPoseSaveBlockedReason: reason })
      openReadyOptions()
      const save = screen.getByTestId('ready-pose-save-current') as HTMLButtonElement
      expect(save.disabled).toBe(true)
      expect(save.title).toBe(title)
      // 内嵌 WebKitGTK 不显示原生 title 悬停提示：原因必须同时以可见文字显示。
      expect(screen.getByTestId('ready-pose-blocked-reason').textContent).toBe(title)
      cleanup()
    }

    renderBar({ motionLocked: true })
    openReadyOptions()
    const lockedSave = screen.getByTestId('ready-pose-save-current') as HTMLButtonElement
    expect(lockedSave.disabled).toBe(true)
    expect(lockedSave.title).toBe(i18n.t('solo:trajectory.motionLocked'))
    expect(screen.getByTestId('ready-pose-blocked-reason').textContent).toBe(
      i18n.t('solo:trajectory.motionLocked'),
    )
  })

  it('localizes the ready pose options in English', async () => {
    await i18n.changeLanguage('en')
    renderBar({ readyPoseCustom: true })
    expect(screen.getByTestId('ready-pose-options').getAttribute('aria-label')).toBe('Ready pose options')
    openReadyOptions()
    expect(screen.getByTestId('ready-pose-dialog').textContent).toContain('Current pose: Custom')
    expect(screen.getByTestId('ready-pose-save-current').textContent).toBe(
      'Set current pose as ready/folded pose',
    )
    expect(screen.getByTestId('ready-pose-restore-default').textContent).toBe('Restore default')
    await i18n.changeLanguage('zh')
  })
})
