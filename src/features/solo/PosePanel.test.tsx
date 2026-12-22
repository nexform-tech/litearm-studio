import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import i18n from '@/i18n'
import { PosePanel, type PoseRow } from './PosePanel'

afterEach(cleanup)

/** 7 轴：与 `useSoloState` 交给面板的顺序一致（J1…Jn）。 */
const joint: PoseRow[] = Array.from({ length: 7 }, (_, i) => ({ k: `J${i + 1}`, v: `0.00${i}`, u: 'rad' }))

/** 笛卡尔：daemon `get_tcp` 的原生顺序，先位置后姿态。 */
const cart: PoseRow[] = [
  { k: 'X', v: '0.3241', u: 'm' },
  { k: 'Y', v: '-0.0182', u: 'm' },
  { k: 'Z', v: '0.4870', u: 'm' },
  { k: 'RX', v: '0.0000', u: 'rad' },
  { k: 'RY', v: '1.5701', u: 'rad' },
  { k: 'RZ', v: '-0.0004', u: 'rad' },
]

describe('PosePanel', () => {
  it('shows the joint and Cartesian readings side by side in a single card', () => {
    render(<PosePanel jointPose={joint} cartPose={cart} cartHintKey={null} />)

    expect(screen.getByText(i18n.t('solo:pose.title'))).toBeTruthy()
    // 两栏同时可见：关节角与 TCP 位姿不再靠页签二选一。
    for (let n = 1; n <= 7; n++) expect(screen.getByText(i18n.t('solo:pose.jointLabel', { n }))).toBeTruthy()
    for (const row of cart) expect(screen.getByText(`${row.k}:`)).toBeTruthy()
    expect(screen.getByText('0.3241')).toBeTruthy()
    expect(screen.getByText('1.5701')).toBeTruthy()
  })

  it('says the Cartesian pose is unavailable instead of inventing a value', () => {
    render(<PosePanel jointPose={joint} cartPose={null} cartHintKey="solo:cartesian.poseUnavailable" />)

    expect(screen.getByText(i18n.t('solo:cartesian.poseUnavailable'))).toBeTruthy()
    expect(screen.queryByText('RX:')).toBeNull()
    // 关节读数不受影响。
    expect(screen.getByText(i18n.t('solo:pose.jointLabel', { n: 7 }))).toBeTruthy()
  })

  it('blames the firmware only when the firmware said so', () => {
    // 固件确报不支持：这一句本来就对。
    render(<PosePanel jointPose={joint} cartPose={null} cartHintKey="solo:cartesian.unsupportedHint" />)

    expect(screen.getByText(i18n.t('solo:cartesian.unsupportedHint'))).toBeTruthy()
    expect(screen.queryByText(i18n.t('solo:cartesian.probeSilentHint'))).toBeNull()
    expect(screen.queryByText(i18n.t('solo:cartesian.poseUnavailable'))).toBeNull()
  })

  it('does not blame the firmware when the probe was merely lost', () => {
    // ⚠ 探测没答上来：这一句必须和笛卡尔面板同一句，否则同一屏里一边让查线缆、
    //    一边让重新烧固件，操作员无从下手。
    render(<PosePanel jointPose={joint} cartPose={null} cartHintKey="solo:cartesian.probeSilentHint" />)

    expect(screen.getByText(i18n.t('solo:cartesian.probeSilentHint'))).toBeTruthy()
    expect(screen.queryByText(i18n.t('solo:cartesian.poseUnavailable'))).toBeNull()
  })

  it('says the pose is still being read instead of inventing one', () => {
    render(
      <PosePanel
        jointPose={joint}
        cartPose={null}
        cartHintKey={null}
        cartPoseHintKey="solo:cartesian.poseReading"
      />,
    )

    expect(screen.getByText(i18n.t('solo:cartesian.poseReading'))).toBeTruthy()
    expect(screen.queryByText('X:')).toBeNull()
  })

  it('keeps the last pose but marks it stale when reads fail', () => {
    render(
      <PosePanel
        jointPose={joint}
        cartPose={cart}
        cartHintKey={null}
        cartPoseNotice="solo:cartesian.poseStale"
      />,
    )

    // 旧读数仍然显示（运动期间不清空），但右上角明确说它已过期。
    expect(screen.getByText('0.3241')).toBeTruthy()
    const notice = screen.getByText(i18n.t('solo:cartesian.poseStale'))
    expect(notice.previousElementSibling?.textContent).toContain(i18n.t('solo:pose.title'))
  })
})
