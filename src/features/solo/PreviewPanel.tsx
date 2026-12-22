import { Suspense, forwardRef, lazy, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Box, Eye, Focus, Maximize2, Axis3d } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl, type SegItem } from '../../components/SegmentedControl'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { RobotViewportHandle } from '@/components/RobotViewport'
import { armClient } from '@/lib/arm'
import { readStoredPreviewAxes, storePreviewAxes, type PreviewAxesView } from '@/lib/arm/previewAxes'
import type { PreviewFeed } from './useSoloState'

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
/** 视角操作用图标按钮：与分段控件同高，含义交给 title / aria-label。 */
const ICON_BUTTON = 'size-6 rounded-[0.375rem] text-ink-soft'

// 3D 视口按需加载：three.js / urdf-loader 体积大（压缩后约数百 KB），
// 只在进入机械臂控制台、真正需要渲染模型时才下载，避免拖慢首屏与其它页面。
const RobotViewport = lazy(() => import('@/components/RobotViewport').then((m) => ({ default: m.RobotViewport })))

export function PreviewPanel(vm: {
  viewTabs: SegItem[]
  viewBadge: string
  preview: PreviewFeed
  /** 实机广播正在运动：视口右上角显示“运动中”。 */
  moving: boolean
}) {
  const { t } = useTranslation(['common', 'solo'])
  // 坐标系开关与「基座/关节」合并成一个三态选择：关 / 基座 / 关节。
  const [axesView, setAxesView] = useState<PreviewAxesView>(() => readStoredPreviewAxes())
  const showAxes = axesView !== 'off'
  const axesMode: 'base' | 'joint' = axesView === 'joint' ? 'joint' : 'base'
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    storePreviewAxes(axesView)
  }, [axesView])
  const axesTabs: SegItem[] = [
    {
      key: 'base',
      label: t('solo:preview.baseAxes'),
      title: t('solo:preview.baseAxesTitle'),
      active: axesView === 'base',
      onClick: () => setAxesView('base'),
    },
    {
      key: 'joint',
      label: t('solo:preview.jointAxes'),
      title: t('solo:preview.jointAxesTitle'),
      active: axesView === 'joint',
      onClick: () => setAxesView('joint'),
    },
    {
      key: 'off',
      label: t('solo:preview.axesOff'),
      title: t('solo:preview.axesOffTitle'),
      active: axesView === 'off',
      onClick: () => setAxesView('off'),
    },
  ]
  const miniRef = useRef<RobotViewportHandle>(null)
  const expandedRef = useRef<RobotViewportHandle>(null)

  // 实机模式下最后一次广播的实际关节角：切到仿真时用它作为起始姿态，
  // 避免模型从零点或旧指令姿态跳变。
  const lastRealQRef = useRef<number[] | null>(null)
  // 仿真的当前展示姿态，在 rAF 循环里本地插值，不经过 React 渲染循环。
  const simQRef = useRef<number[] | null>(null)
  const targetQRef = useRef<number[] | null>(null)
  targetQRef.current = vm.preview.mode === 'sim' ? vm.preview.q : null

  // 离开仿真模式时清掉插值进度，下次进入仿真重新从实机姿态起步；
  // 仿真内部（如速度滑块变化）重跑动画 effect 时则保留当前进度，避免跳变。
  useEffect(() => {
    if (vm.preview.mode === 'real') simQRef.current = null
  }, [vm.preview.mode])

  // 实机：3D 直接订阅 50Hz 原始状态广播，命令式驱动模型（imperative ref 调用）。
  // 走 subscribeStateFast 每帧通道：既不经过 React 渲染循环，也不受 20Hz 降频影响。
  // 机械臂静止时广播仍在重复同一组角度；`RobotViewport.setJointPositions` 会按
  // `URDFJoint.setJointValue` 的返回值判断有没有真的变化，没变化就不排渲染帧。
  useEffect(() => {
    if (vm.preview.mode !== 'real') return
    const apply = () => {
      const q = armClient.state?.q
      if (!q) return
      lastRealQRef.current = q
      miniRef.current?.setJointPositions(q)
      expandedRef.current?.setJointPositions(q)
    }
    apply()
    return armClient.subscribeStateFast(apply)
  }, [vm.preview.mode])

  // 仿真：以平滑插值让模型逐步趋近纯前端虚拟姿态（jointPct），未连接时也能预览。
  useEffect(() => {
    if (vm.preview.mode !== 'sim') return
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
      miniRef.current?.setJointPositions(sim)
      expandedRef.current?.setJointPositions(sim)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
    }
  }, [vm.preview.mode])

  const focusAll = () => {
    miniRef.current?.focus()
    expandedRef.current?.focus()
  }
  const topViewAll = () => {
    miniRef.current?.topView()
    expandedRef.current?.topView()
  }

  return (
    /* 吃掉左列剩余高度；窗口矮时按内容高度（标题 + 视口 15rem 下限）撑住，
       让左列滚动，而不是把 3D 视口压扁后裁掉。 */
    <Card className="flex-[1_0_auto] gap-2 rounded-[0.875rem] p-3">
      {/* 两行紧凑布局：第一行是标题 + 预览来源（仿真/实机），第二行是画布工具。
          工具按功能分两组：左边是合并后的坐标系三态选择，右边是只保留图标的
          视角操作（聚焦/俯视/放大）；两组靠两端对齐分开，窄卡片里也不折行。 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
          <Box size="0.9375rem" className="shrink-0" />
          <span className="truncate">{t('solo:preview.title')}</span>
        </div>
        <SegmentedControl
          items={vm.viewTabs}
          ariaLabel={t('solo:preview.source')}
          containerStyle={SEG_CONTAINER}
          itemStyle={SEG_ITEM}
          activeItemStyle={SEG_ACTIVE}
        />
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Axis3d size="0.75rem" className="shrink-0 text-ink-subtle" aria-hidden="true" />
          <SegmentedControl
            items={axesTabs}
            ariaLabel={t('solo:preview.axes')}
            containerStyle={SEG_CONTAINER}
            itemStyle={SEG_ITEM}
            activeItemStyle={SEG_ACTIVE}
          />
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={focusAll}
            title={t('solo:preview.focus')}
            aria-label={t('solo:preview.focus')}
            className={ICON_BUTTON}
          >
            <Focus className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={topViewAll}
            title={t('solo:preview.topView')}
            aria-label={t('solo:preview.topView')}
            className={ICON_BUTTON}
          >
            <Eye className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={() => setExpanded(true)}
            title={t('solo:preview.expand')}
            aria-label={t('solo:preview.expand')}
            className={ICON_BUTTON}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
      </div>

      <PreviewViewport
        ref={miniRef}
        viewBadge={vm.viewBadge}
        // 放大时小视口只是 visibility:hidden，仍留在 DOM 里；角标跟着它一起关掉，
        // 免得同一个运动状态出现两个 testid / 两个 role=status。
        moving={vm.moving && !expanded}
        showAxes={showAxes}
        axesMode={axesMode}
        paused={expanded}
        hidden={expanded}
      />

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[85vh] w-[92vw] max-w-6xl flex-col gap-3 overflow-hidden p-4 sm:max-w-6xl">
          <DialogTitle className="flex items-center gap-2 text-[0.9375rem]">
            <Box size="1rem" /> {t('solo:preview.title')}
          </DialogTitle>
          <div className="min-h-0 flex-1">
            <PreviewViewport ref={expandedRef} viewBadge={vm.viewBadge} moving={vm.moving} showAxes={showAxes} axesMode={axesMode} fill />
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

const PreviewViewport = forwardRef<
  RobotViewportHandle,
  {
    viewBadge: string
    moving: boolean
    showAxes: boolean
    axesMode: 'base' | 'joint'
    fill?: boolean
    paused?: boolean
    hidden?: boolean
  }
>(function PreviewViewport({ viewBadge, moving, showAxes, axesMode, fill, paused, hidden }, ref) {
  const { t } = useTranslation(['common', 'solo'])
  const baseStyle: CSSProperties = fill
    ? {
        width: '100%',
        height: '100%',
        borderRadius: '0.625rem',
        position: 'relative',
        overflow: 'hidden',
      }
    : {
        // 视口吃掉左列剩余高度：位姿与曲线都是固定高度，窗口越高 3D 越大，
        // 而不是在底部留一条空白。minHeight 保住窄/矮窗口下的可用性。
        flex: '1 1 auto',
        minHeight: '15rem',
        borderRadius: '0.625rem',
        position: 'relative',
        overflow: 'hidden',
      }
  return (
    <div
      style={hidden ? { ...baseStyle, visibility: 'hidden' } : baseStyle}
    >
      <Suspense
        fallback={
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '0.75rem',
              color: '#8b97a6',
            }}
          >
            {t('solo:preview.loading')}
          </div>
        }
      >
        <RobotViewport ref={ref} showAxes={showAxes} axesMode={axesMode} paused={paused} />
      </Suspense>
      <div
        style={{
          position: 'absolute',
          left: '0.875rem',
          bottom: '0.75rem',
          fontFamily: "'JetBrains Mono',monospace",
          fontSize: '0.6875rem',
          color: 'var(--ink-muted)',
          background: 'var(--overlay)',
          padding: '0.1875rem 0.4375rem',
          borderRadius: '0.375rem',
          zIndex: 2,
        }}
      >
        {viewBadge}
      </div>
      {/* 常驻的 live region：只在运动时改变文本。角标本身是条件挂载的，若把
          role=status 放在它上面，读屏器经常不会播报"节点和文本同时出现"的更新。 */}
      <div data-testid="preview-moving-live" role="status" aria-live="polite" className="sr-only">
        {moving ? t('common:moving') : ''}
      </div>
      {/* 运动指示：广播 state 变成 moving 时出现，停下即消失。放在视口右上角，
          和左下角的“模式 · 实机/仿真”角标分开，不抢同一块视觉位置。 */}
      {moving ? (
        <div
          data-testid="preview-moving"
          aria-hidden="true"
          className="pointer-events-none absolute right-[0.875rem] top-[0.75rem] z-[2] inline-flex items-center gap-1.5 rounded-[0.375rem] border border-info-line bg-info-soft px-2 py-1 text-[0.6875rem] font-semibold text-[var(--info)]"
        >
          <span className="size-1.5 animate-pulse rounded-full bg-[var(--info)]" />
          {t('common:moving')}
        </div>
      ) : null}
    </div>
  )
})
