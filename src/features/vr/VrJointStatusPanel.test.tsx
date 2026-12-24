import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import i18n from '@/i18n'
import { VrJointStatusPanel } from './VrJointStatusPanel'
import { readArmLoads, type ArmLoadView, type ArmReadoutSource, type PeakBook } from './useArmLoads'

/**
 * 电机负载表：数从哪来、条怎么分档、**没读到数时说什么**。
 *
 * 读数来源是上游汇总服务发的真机状态（`vr_arm` 的 `joints.tau` / `t_mos` / `t_coil`，
 * 夹爪在 `vr_grip`），不是上位机那条本机串口链路 —— VR 遥操时串口在跟随服务手里。
 * 所以这里的载荷照 `litearm-vr-follow/status_msgs.py` 的 `ArmStatus` / `GripperStatus`
 * 写成真形状，而不是顺手编一个 `{tau: 3}`。
 *
 * 条的配色靠 inline style / `data-level` 断言，不去猜 class。
 */

type Frame = Record<string, unknown>

const RATED = 120

/** 一条臂的真机状态（`ArmStatus.to_dict()` 的形状，stm32 版：带 joints）。 */
function armState(tau: number[], over: Frame = {}): Frame {
  const zeros = tau.map(() => 0)
  return {
    device: '/dev/ttyACM0',
    connected: true,
    ok: true,
    source: 'stm32',
    state: 'following',
    mode: null,
    enabled: true,
    following: true,
    flags: [],
    fault: [],
    joint_fault: null,
    q: zeros,
    target: null,
    anchor: null,
    cmd_q: null,
    joints: {
      q: zeros,
      dq: zeros,
      tau,
      // 两个温度是并行数组（℃）：MOS 板温 / 线圈温度
      t_mos: tau.map((_, i) => 40 + i),
      t_coil: tau.map((_, i) => 30 + i),
      err: zeros,
    },
    age_ms: 12.5,
    error: null,
    ...over,
  }
}

/** 夹爪的真机状态（`GripperStatus.to_dict()`）。 */
function gripState(over: Frame = {}): Frame {
  return {
    device: 'can0',
    connected: true,
    ok: true,
    q: 0.31,
    tau: 1.25,
    enabled: true,
    error_code: 0,
    age_ms: 12.5,
    error: null,
    ...over,
  }
}

/**
 * 假读数源：`vrBridge` 就长这样（见 useArmLoads 的 `ArmReadoutSource`）。
 *
 * `sides` 是桥在快照里报的槽位（`arm.side`）：它决定这条臂摆在哪一行。不写就是"桥没说"，
 * 那时按臂清单的顺序补空位（第一条补左、第二条补右）。
 */
function sourceOf(
  arms: string[],
  states: Record<string, Frame | null>,
  grips: Record<string, Frame | null> = {},
  sides: Record<string, 'left' | 'right'> = {},
): ArmReadoutSource {
  return {
    arms,
    snapshotFor: (arm) => (sides[arm] ? { arm: { side: sides[arm] } } : null),
    armStateFor: (arm) => states[arm] ?? null,
    gripStateFor: (arm) => grips[arm] ?? null,
  }
}

/** 一次采样就是读一遍（面板只吃读出来的结果，不认数据源）。 */
function loadsOf(src: ArmReadoutSource, peaks: PeakBook = new Map()): ArmLoadView[] {
  return readArmLoads(src, peaks)
}

/** 取一段（按臂身份）：两条臂的行名一样，断言得限定在段内。 */
function sectionOf(arm: string): HTMLElement {
  const found = screen.getAllByTestId('load-arm').find((el) => el.getAttribute('data-arm') === arm)
  if (!found) throw new Error(`没有 ${arm} 那一段`)
  return found
}

/** 取一段（按槽位）：空槽没有臂身份，只能用 left / right 找。 */
function slotOf(side: 'left' | 'right'): HTMLElement {
  const found = screen.getAllByTestId('load-arm').find((el) => el.getAttribute('data-side') === side)
  if (!found) throw new Error(`没有 ${side} 那个槽`)
  return found
}

/** 内置轴数 7 的那套行名 + 夹爪：认不到轴数时摆的就是这几行（面板的 `DEFAULT_JOINT_COUNT`）。 */
const EMPTY_ROWS = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', '夹爪']

/** 断言"这一段摆着完整骨架、每个格子写"—""；行名顺序固定：关节行在前、夹爪在末。 */
function expectEmptyRows(rowsRoot: HTMLElement, names: string[]) {
  for (const name of names) expect(within(rowsRoot).getByText(name)).toBeTruthy()
  expect(within(rowsRoot).getAllByText('—')).toHaveLength(names.length * 3)
  expect(rowsRoot.textContent).toBe(names.map((name) => `${name}———`).join(''))
}

/**
 * 读数来源：真机状态里有什么就是什么。
 *
 * 这一组钉的全是"没读到"与"读到 0"的区别 —— 填 0 会让操作员以为机械臂没在使劲。
 */
describe('电机负载 · 读数来源（真机状态）', () => {
  it('tau 逐轴取自 vr_arm 的 joints.tau，峰值只涨不落', () => {
    const peaks: PeakBook = new Map()
    const first = loadsOf(sourceOf(['armA'], { armA: armState([-5.09, 0.43]) }), peaks)[0]

    expect(first.arm).toBe('armA')
    expect(first.device).toBe('/dev/ttyACM0')
    expect(first.status).toBe('live')
    expect(first.joints.map((row) => row.tau)).toEqual([-5.09, 0.43])
    expect(first.joints.map((row) => row.peak)).toEqual([5.09, 0.43])

    // 下一拍变小：峰值不跟着回落
    const second = loadsOf(sourceOf(['armA'], { armA: armState([-1, 0.1]) }), peaks)[0]
    expect(second.joints.map((row) => row.tau)).toEqual([-1, 0.1])
    expect(second.joints.map((row) => row.peak)).toEqual([5.09, 0.43])
  })

  it('跟随服务报断开时，那几组数组不当当前值：读数留空、峰值也清掉', () => {
    const peaks: PeakBook = new Map()
    loadsOf(sourceOf(['armA'], { armA: armState([-5.09, 0.43]) }), peaks)
    expect(peaks.size).toBe(2)

    // 真机状态报断开：数组可能还是上一帧的量，拿它当"当前值"比空着更危险
    const offline = loadsOf(
      sourceOf(['armA'], { armA: armState([-5.09, 0.43], { connected: false, state: 'error' }) }),
      peaks,
    )[0]

    expect(offline.status).toBe('offline')
    expect(offline.joints).toEqual([])
    expect(peaks.size).toBe(0) // 本次连接到此为止，峰值不留
  })

  it('这一帧一个字节都没收到过：missing，而不是 0', () => {
    const view = loadsOf(sourceOf(['armA'], { armA: null }))[0]

    expect(view.status).toBe('missing')
    expect(view.joints).toEqual([])
    expect(view.device).toBe('')
  })

  it('这一版跟随服务不发 joints（sdk 版就是）：连着也没有读数', () => {
    // 上游文档写明 joints 只有 stm32 版有，sdk 版缺省为 null
    const view = loadsOf(sourceOf(['armA'], { armA: armState([], { joints: null }) }))[0]

    expect(view.status).toBe('missing')
    expect(view.joints).toEqual([])
  })

  it('数组里的空洞与非数一律算"没读到"，不当 0', () => {
    const view = loadsOf(
      sourceOf(['armA'], {
        armA: armState([], {
          joints: { tau: [1.5, null, 'x'], t_mos: [41.5], t_coil: [null, 33.25, 34.0], err: [] },
        }),
      }),
    )[0]

    expect(view.joints).toHaveLength(3)
    expect(view.joints[0].tau).toBe(1.5)
    expect(view.joints[1].tau).toBeNull()
    expect(view.joints[2].tau).toBeNull()
    // 温度是短的并行数组：缺的那几位同样是"没读到"
    expect(view.joints[0].tMos).toBe(41.5)
    expect(view.joints[1].tMos).toBeNull()
    expect(view.joints[0].tCoil).toBeNull()
    expect(view.joints[1].tCoil).toBe(33.25)
  })

  it('夹爪那行取 vr_grip 的 tau；没收到过就是 null', () => {
    const withGrip = loadsOf(
      sourceOf(['armA'], { armA: armState([1]) }, { armA: gripState() }),
    )[0]
    expect(withGrip.gripper?.tau).toBe(1.25)
    expect(withGrip.gripper?.peak).toBe(1.25)
    // 夹爪没有温度这项
    expect(withGrip.gripper?.tMos).toBeUndefined()

    const noGrip = loadsOf(sourceOf(['armA'], { armA: armState([1]) }))[0]
    expect(noGrip.gripper).toBeNull()

    const gripOffline = loadsOf(
      sourceOf(['armA'], { armA: armState([1]) }, { armA: gripState({ connected: false, tau: 1.25 }) }),
    )[0]
    expect(gripOffline.gripper?.tau).toBeNull()
  })

  it('桥一条臂都没认到：两个槽照样在，槽里没有臂、没有读数', () => {
    // 槽位是页面自己的结构（这一页盯的是左右两条臂），不随桥在不在变；但槽里**不编**
    // 一条臂出来 —— 臂身份是空串，读数一格都没有
    expect(loadsOf(sourceOf([], {}))).toEqual([
      { side: 'left', arm: '', device: '', status: 'missing', joints: [], gripper: null },
      { side: 'right', arm: '', device: '', status: 'missing', joints: [], gripper: null },
    ])
  })

  it('桥改口不再报某条臂时，它的峰值一起丢掉', () => {
    const peaks: PeakBook = new Map()
    loadsOf(
      sourceOf(['armA', 'armB'], { armA: armState([2]), armB: armState([3]) }),
      peaks,
    )
    expect(peaks.size).toBe(2)

    const after = loadsOf(sourceOf(['armA'], { armA: armState([2]) }), peaks)
    expect(after[0].arm).toBe('armA')
    expect(after[1].arm).toBe('') // 右槽空着，但槽还在
    expect([...peaks.keys()]).toEqual(['armA#0'])
  })
})

describe('电机负载 · 槽位（左臂在上、右臂在下）', () => {
  const dual = () =>
    loadsOf(
      sourceOf(
        ['armA', 'armB'],
        { armA: armState([1]), armB: armState([2]) },
        {},
        { armA: 'left', armB: 'right' },
      ),
    )

  it('槽位由桥报的 arm.side 定，不由臂身份的名字定', () => {
    // 身份跟着话题走、槽位跟着手柄走：这两件事不是一回事。故意把 B 放在左手柄那侧，
    // 页面就得照桥说的摆 —— 名字排序摆出来的顺序在改过接线的机器上是错的
    const views = loadsOf(
      sourceOf(
        ['armA', 'armB'],
        { armA: armState([1]), armB: armState([2]) },
        {},
        { armA: 'right', armB: 'left' },
      ),
    )

    expect(views.map((v) => [v.side, v.arm])).toEqual([
      ['left', 'armB'],
      ['right', 'armA'],
    ])
  })

  it('两个槽恒在：只有一条臂时另一个槽空着，第三条第臂跟在后头', () => {
    const one = loadsOf(sourceOf(['armA'], { armA: armState([1]) }, {}, { armA: 'right' }))
    expect(one.map((v) => [v.side, v.arm])).toEqual([
      ['left', ''],
      ['right', 'armA'],
    ])

    const three = loadsOf(
      sourceOf(['armA', 'armB', 'armC'], { armA: armState([1]), armB: armState([2]), armC: armState([3]) }),
    )
    // 桥没报槽位的两条按顺序补空位（第一条补左、第二条补右），补不进去的照旧跟在后面
    expect(three.map((v) => [v.side, v.arm])).toEqual([
      ['left', 'armA'],
      ['right', 'armB'],
      ['', 'armC'],
    ])
  })

  it('两个槽都排好后再轮到臂身份：读到的臂一条都不吞', () => {
    const views = dual()
    expect(views.map((v) => v.arm)).toEqual(['armA', 'armB'])
    expect(views.map((v) => v.side)).toEqual(['left', 'right'])
  })
})

describe('关节状态表 · 渲染', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })
  afterEach(() => cleanup())

  it('每条臂一段：身份与设备名、逐轴当前/峰值、夹爪行与温度提示', () => {
    const views = loadsOf(
      sourceOf(
        ['armA', 'armB'],
        {
          armA: armState([-5.09, 0.43]),
          armB: armState([], { device: 'can0', joints: null }),
        },
        { armA: gripState() },
      ),
    )
    render(<VrJointStatusPanel arms={views} rated={[RATED, RATED]} />)

    const sections = screen.getAllByTestId('load-arm')
    expect(sections.map((el) => el.getAttribute('data-side'))).toEqual(['left', 'right'])
    const a = sectionOf('armA')
    expect(a.textContent).toContain('armA')
    expect(a.textContent).toContain('/dev/ttyACM0')
    expect(within(a).getByText('-5.09 (4%)')).toBeTruthy()
    const peak = within(a).getByText('5.09')
    expect(peak.getAttribute('title')).toBe('MOS 40.0 ℃ · 线圈 30.0 ℃')
    // 末尾一行夹爪，读的是 vr_grip 的 tau
    const grip = within(a).getByText('夹爪').parentElement as HTMLElement
    expect(within(grip).getAllByText('1.25')).toHaveLength(2)

    // 另一条臂没读数：照摆 7 行 + 夹爪，全写"—"，不编数
    const b = sectionOf('armB')
    expect(b.getAttribute('data-status')).toBe('missing')
    expect(within(b).getByText('没数据')).toBeTruthy()
    expectEmptyRows(within(b).getByTestId('load-rows'), ['J1', 'J2', '夹爪'])
  })

  it('没读到额定值时不编百分比；没有 vr_grip 时夹爪行照在', () => {
    const views = loadsOf(sourceOf(['armA'], { armA: armState([4.2]) }))
    render(<VrJointStatusPanel arms={views} rated={null} />)

    expect(screen.getAllByText('4.20')).toHaveLength(2)
    expect(screen.queryByText(/\(\d+%\)/)).toBeNull()
    const grip = within(sectionOf('armA')).getByText('夹爪').parentElement as HTMLElement
    expect(within(grip).getAllByText('—')).toHaveLength(3)
  })

  it('断开与没收到过分开说，不拿上一帧当当前值', () => {
    const views = loadsOf(
      sourceOf(['armA', 'armB', 'armC'], {
        armA: null,
        armB: armState([1.2], { connected: false }),
        armC: armState([], { joints: null }),
      }),
    )
    render(<VrJointStatusPanel arms={views} rated={[RATED]} />)

    expect(within(sectionOf('armA')).getByText('没数据')).toBeTruthy()
    expect(within(sectionOf('armB')).getByText('未连接')).toBeTruthy()
    expect(within(sectionOf('armC')).getByText('没数据')).toBeTruthy()
    expect(within(sectionOf('armB')).getByTestId('load-rows').textContent).toBe(EMPTY_ROWS.map((n) => `${n}———`).join(''))
  })

  it('一条臂都没认到：两个空槽与列头都在；英文也说得出来；没有输入框/按钮', async () => {
    render(<VrJointStatusPanel arms={loadsOf(sourceOf([], {}))} rated={null} />)

    const sections = screen.getAllByTestId('load-arm')
    expect(sections.map((el) => el.getAttribute('data-side'))).toEqual(['left', 'right'])
    for (const col of ['电机', '关节角 (°)', '当前力矩 (N·m)', '本次峰值 (N·m)']) {
      expect(screen.getAllByText(col)).toHaveLength(2)
    }
    expect(screen.getByText('左臂')).toBeTruthy()
    expect(screen.getByText('右臂')).toBeTruthy()
    expectEmptyRows(within(slotOf('left')).getByTestId('load-rows'), EMPTY_ROWS)
    expect(screen.queryAllByRole('textbox')).toHaveLength(0)
    expect(screen.queryAllByRole('button')).toHaveLength(0)

    await i18n.changeLanguage('en')
    cleanup()
    render(<VrJointStatusPanel arms={loadsOf(sourceOf([], {}))} rated={null} />)
    expect(screen.getByText('Left arm')).toBeTruthy()
    expect(screen.getByText('Right arm')).toBeTruthy()
    expectEmptyRows(
      within(slotOf('left')).getByTestId('load-rows'),
      ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', 'Gripper'],
    )
  })
})
