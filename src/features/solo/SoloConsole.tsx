import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSoloState } from './useSoloState'
import { PreviewPanel } from './PreviewPanel'
import { PosePanel } from './PosePanel'
import { MetricsPanel } from './MetricsPanel'
import { ControlBar } from './ControlBar'
import { JointSpacePanel } from './JointSpacePanel'
import { CartesianPanel } from './CartesianPanel'
import { TrajectoryPanel } from './TrajectoryPanel'
import { GripperPanel } from './GripperPanel'
import { SpeedCard } from './SpeedCard'
import { SegmentedControl, type SegItem } from '../../components/SegmentedControl'
import { StopButton } from '../../components/StopButton'
import { ROW_OVERFLOW, SCROLL_COLUMN, SIDE_COL_WIDE } from '../../lib/responsive'

type JogMode = 'joint' | 'cartesian'

export function SoloConsole() {
  const vm = useSoloState()
  const { t } = useTranslation(['common', 'solo'])
  const simMode = vm.simMode
  const [jogMode, setJogMode] = useState<JogMode>('joint')
  const [showMetrics, setShowMetrics] = useState(true)
  const jogTabs: SegItem[] = [
    { key: 'joint', label: t('solo:submodes.joint'), active: jogMode === 'joint', onClick: () => setJogMode('joint') },
    { key: 'cartesian', label: t('solo:submodes.cartesian'), active: jogMode === 'cartesian', onClick: () => setJogMode('cartesian') },
  ]

  return (
    <div style={{ flex: 1, display: 'flex', gap: '0.875rem', padding: '0.875rem', minHeight: '0rem', ...ROW_OVERFLOW }}>
      {/* LEFT: 状态 —— 3D 吃掉剩余高度，关节与笛卡尔合成一张卡，曲线压扁垫在最底下 */}
      <div style={{ ...SCROLL_COLUMN, ...SIDE_COL_WIDE, gap: '0.75rem' }}>
        <PreviewPanel viewTabs={vm.viewTabs} viewBadge={vm.viewBadge} preview={vm.preview} moving={vm.moving} />
        <PosePanel
          jointPose={vm.poseJoint}
          cartPose={vm.poseCart}
          cartHintKey={vm.cartHintKey}
          cartPoseHintKey={vm.cartPoseHintKey}
          cartPoseNotice={vm.cartPoseNotice}
        />
        <MetricsPanel
          compact
          collapsed={!showMetrics}
          onToggleCollapsed={() => setShowMetrics((v) => !v)}
          metrics={vm.metricSeries}
          activeMetric={vm.activeMetric}
          selectMetric={vm.selectMetric}
          pauseLabel={vm.pauseLabel}
          togglePause={vm.togglePause}
          series={vm.series}
          shown={vm.shown}
          liveData={vm.liveData}
          simMode={vm.simMode}
          chips={vm.chips}
          selectAll={vm.selectAll}
        />
      </div>

      {/* MIDDLE: 操作 */}
      <div style={{ ...SCROLL_COLUMN, flex: '1 1 26rem', minWidth: '23rem', gap: '0.75rem' }}>
        <ControlBar
          enabled={vm.enabled}
          toggleEnable={vm.toggleEnable}
          faultReason={vm.faultReason}
          reset={vm.resetArm}
          clearFault={vm.clearFault}
          zeroJoints={vm.zeroJoints}
          zeroGravity={vm.zeroGravity}
          toggleZeroGravity={vm.toggleZeroGravity}
          readyPose={vm.homeJoints}
        />

        {simMode ? <SimModeBanner /> : null}

        {/* 关节 + 笛卡尔的整块内容：窗口够高时吃掉中列剩余高度（关节列表把余量分给
            各行），窗口不够高时保持内容高度、绝不压缩 —— 否则这里的 flex:1 会把
            关节卡片挤到内容高度以下，再被卡片的 overflow-hidden 裁掉，中列反而不滚。 */}
        <div style={{ flex: '1 0 auto', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {/* 运动模式切换与速度左右分成两张卡片 */}
          <div className="flex items-stretch gap-2">
            {/* 关节与笛卡尔共用一块操作区：模式只决定下面渲染哪一组控件，不再上下各占一块。 */}
            <div className="flex flex-none items-center rounded-[0.875rem] border border-line bg-card px-3 py-2">
              <SegmentedControl
                items={jogTabs}
                ariaLabel={t('solo:jog.title')}
                containerStyle={{ display: 'flex', gap: '0.1875rem', background: 'var(--line-soft)', borderRadius: '0.5625rem', padding: '0.1875rem' }}
                itemStyle={{ padding: '0.25rem 0.75rem', borderRadius: '0.4375rem', fontSize: '0.75rem', color: 'var(--ink-subtle)', fontWeight: 500 }}
                activeItemStyle={{ background: 'var(--seg-active)', color: 'var(--ink)', fontWeight: 650, boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.1)' }}
              />
            </div>

            {/* 速度单独一张卡片，与运动模式切换隔离，占满右侧剩余宽度 */}
            <SpeedCard speed={vm.speed} setSpeed={vm.setSpeed} />
          </div>

          {jogMode === 'joint' ? (
            <>
              <JointSpacePanel
                joints={vm.joints}
                releaseOnly={vm.releaseOnly}
                toggleReleaseOnly={vm.toggleReleaseOnly}
                disabled={!vm.enabled}
                onDispatch={vm.dispatchJoint}
                onDispatchAll={vm.dispatchJoints}
                radOfPct={vm.radOfPct}
                onJogStart={vm.startJointJog}
                onJogEnd={vm.stopJointJog}
              />
              {/* 关节模式底部显示示教轨迹（关节空间录制/回放），由它吃掉剩余高度。 */}
              <TrajectoryPanel
                zeroGravity={vm.zeroGravity}
                enabled={vm.enabled}
                connected={vm.realConnected}
                simMode={simMode}
                speed={vm.speed}
              />
            </>
          ) : null}
          {/* 笛卡尔面板常挂、只切换显隐：Joint 模式用 display:none 隐藏，
              切回笛卡尔时 React 不卸载它，目标位姿与多点路点列表不会丢；
              显示时 display:contents 让卡片与路点列表仍是中列的直接 flex 子项。 */}
          <div className={jogMode === 'cartesian' ? 'contents' : 'hidden'}>
            <CartesianPanel
              simMode={simMode}
              connected={vm.realConnected}
              enabled={vm.enabled}
              cartUnsupported={vm.cartUnsupported}
              cartProbeSilent={vm.cartProbeSilent}
              zeroGravity={vm.cartesianZeroGravityBlocked}
              fault={vm.fault}
              frames={vm.frames}
              transCells={vm.transCells}
              rotCells={vm.rotCells}
              onJogPress={vm.onJogPress}
              onJogRelease={vm.onJogRelease}
              transSteps={vm.transSteps}
              rotSteps={vm.rotSteps}
              transStep={vm.transStep}
              rotStep={vm.rotStep}
              setTransStep={vm.setTransStep}
              setRotStep={vm.setRotStep}
              onMovelTarget={vm.movelTarget}
              onSyncCurrentPose={vm.syncCurrentTcpPose}
              onMovePath={vm.movePath}
            />
          </div>
        </div>
      </div>

      {/* RIGHT: 任务（急停常驻）+ 夹爪 */}
      <div style={{ ...SCROLL_COLUMN, flex: '0 1 clamp(20.5rem, 25vw, 28rem)', minWidth: '20.5rem', gap: '0.75rem' }}>
        <StopButton inert={simMode} />
        {/* 夹爪和机械臂共用一条总线，操作它不该离开这一页。 */}
        <GripperPanel />
      </div>
    </div>
  )
}

export function SimModeBanner() {
  const { t } = useTranslation('solo')
  return (
    <div className="flex items-center gap-2 rounded-xl border border-warn-line bg-warn-soft px-3.5 py-2.5">
      <div className="size-2 flex-none rounded-full bg-[#f5a524]" />
      <div className="text-[0.8125rem] font-medium text-warn">
        {t('simBanner')}
      </div>
    </div>
  )
}
