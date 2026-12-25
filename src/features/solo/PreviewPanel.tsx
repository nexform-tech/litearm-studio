import { useMemo, useRef, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl, type SegItem } from '../../components/SegmentedControl'
import { PreviewPanel as PreviewCard, type PreviewPoseSource } from '@/components/PreviewPanel'
import { armClient, useGripperConnection, useGripperState } from '@/lib/arm'
import type { PreviewFeed } from './useSoloState'
import { buildFaultMarkers, collectGripperFaults, type ActiveFault } from './faults'

const HOME_Q = [0, 0, 0, 0, 0, 0, 0]

/** 仿真/实机与坐标系选择共用同一套紧凑分段样式，两组控件高度一致。 */
const SEG_CONTAINER: CSSProperties = {
  display: 'flex',
  gap: '0.125rem',
  background: 'var(--line-soft)',
  borderRadius: '0.5rem',
  padding: '0.125rem',
}
const SEG_ITEM: CSSProperties = {
  padding: '0.1875rem 0.5rem',
  borderRadius: '0.375rem',
  fontSize: '0.71875rem',
  lineHeight: 1.25,
  color: 'var(--ink-subtle)',
  fontWeight: 500,
  whiteSpace: 'nowrap',
}
const SEG_ACTIVE: CSSProperties = {
  background: 'var(--seg-active)',
  color: 'var(--ink)',
  fontWeight: 650,
  boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.1)',
}

/**
 * 控制页的预览姿态来源。
 *
 * 实机：3D 直接订阅 50Hz 原始状态广播，命令式驱动模型（imperative ref 调用）。
 * 走 subscribeStateFast 每帧通道：既不经过 React 渲染循环，也不受 20Hz 降频影响。
 * 机械臂静止时广播仍在重复同一组角度；`RobotViewport.setJointPositions` 会按
 * `URDFJoint.setJointValue` 的返回值判断有没有真的变化，没变化就不排渲染帧。
 *
 * 仿真：以平滑插值让模型逐步趋近纯前端虚拟姿态（jointPct），未连接时也能预览。
 */
function useSoloPreviewPoses(preview: PreviewFeed): PreviewPoseSource {
  // 实机模式下最后一次广播的实际关节角：切到仿真时用它作为起始姿态，
  // 避免模型从零点或旧指令姿态跳变。
  const lastRealQRef = useRef<number[] | null>(null)
  // 仿真的当前展示姿态，在 rAF 循环里本地插值，不经过 React 渲染循环。
  const simQRef = useRef<number[] | null>(null)
  const targetQRef = useRef<number[] | null>(null)
  targetQRef.current = preview.mode === 'sim' ? preview.q : null
  const mode = preview.mode

  return useMemo<PreviewPoseSource>(
    () => ({
      key: mode,
      subscribe(apply) {
        if (mode === 'real') {
          const push = () => {
            const q = armClient.state?.q
            if (!q) return
            lastRealQRef.current = q
            apply(q)
          }
          push()
          return armClient.subscribeStateFast(push)
        }

        if (!simQRef.current) {
          simQRef.current = [...(lastRealQRef.current ?? targetQRef.current ?? HOME_Q)]
        }
        let raf = 0
        let last = performance.now()
        const tick = (now: number) => {
          const dt = Math.min((now - last) / 1000, 0.1)
          last = now
          const sim = simQRef.current!
          const target = targetQRef.current
          if (target) {
            // 跟手：固定使用足够快的趋近速率（约 0.05s 到达 63%），
            // 让模型几乎立即跟上指令姿态，不受速度滑块拖慢。
            const k = 1 - Math.exp(-dt * 20)
            for (let i = 0; i < sim.length; i++) {
              sim[i] += (target[i] - sim[i]) * k
            }
          }
          apply(sim)
          raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
        return () => {
          cancelAnimationFrame(raf)
          // 离开仿真时清掉插值进度，下次进入仿真重新从实机姿态起步。
          simQRef.current = null
        }
      },
    }),
    [mode],
  )
}

export function PreviewPanel(vm: {
  viewTabs: SegItem[]
  viewBadge: string
  preview: PreviewFeed
  /** 实机广播正在运动：视口右上角显示“运动中”。 */
  moving: boolean
  /** 机械臂当前的活动故障（不含夹爪；夹爪故障在这里单独订阅）。 */
  armFaults: ActiveFault[]
}) {
  const { t } = useTranslation(['common', 'solo'])
  const poses = useSoloPreviewPoses(vm.preview)
  const { conn: gripperConn } = useGripperConnection()
  const gripperState = useGripperState()
  // 仿真预览时与故障灯一致：只显示实机故障。故障只在 3D 模型上高亮，不在上方占版面。
  const faultMarkers =
    vm.preview.mode === 'real'
      ? buildFaultMarkers([
          ...vm.armFaults,
          ...collectGripperFaults(gripperState, gripperConn, t),
        ])
      : []

  return (
    <PreviewCard
      title={t('solo:preview.title')}
      headerExtra={
        <SegmentedControl
          items={vm.viewTabs}
          ariaLabel={t('solo:preview.source')}
          containerStyle={SEG_CONTAINER}
          itemStyle={SEG_ITEM}
          activeItemStyle={SEG_ACTIVE}
        />
      }
      poses={poses}
      badge={vm.viewBadge}
      moving={vm.moving}
      faultMarkers={faultMarkers}
    />
  )
}
