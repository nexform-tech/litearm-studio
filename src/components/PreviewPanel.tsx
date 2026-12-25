import {
  forwardRef,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { Box, Eye, Focus, Maximize2, Axis3d } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl, type SegItem } from './SegmentedControl'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { RobotViewport, type RobotViewportHandle } from './RobotViewport'
import { SINGLE_ARM_MODEL, type RobotModel, type ViewportFaultMarker } from './robotModel'
import { readStoredPreviewAxes, storePreviewAxes, type PreviewAxesView } from '@/lib/arm/previewAxes'

/**
 * 姿态来源：把关节角推给视口。
 *
 * 面板挂载时调用 `subscribe`，把 `apply` 交给数据源；数据源每来一帧姿态就调一次
 * （主视口和放大视口会一起收到）。`key` 变了（换了模式 / 臂 / 模型）就重新订阅。
 * 姿态不走 React 状态：50Hz 的帧不能变成 50 次重渲染。
 */
export type PreviewPoseSource = {
  key: string
  subscribe: (apply: (q: number[], chain?: string) => void) => () => void
}

/**
 * 3D 预览卡：控制页和 VR 页共用。
 *
 * 卡片外壳、坐标系三态选择（跨刷新记忆）、聚焦 / 俯视 / 放大、模型加载与放大对话框
 * 都在这里；「姿态从哪来」「模型是哪一份」「角标说什么」由调用方给。
 */
export function PreviewPanel({
  title,
  headerExtra,
  model = SINGLE_ARM_MODEL,
  poses,
  badge,
  modelBadge,
  moving,
  faultMarkers = [],
}: {
  /** 卡片标题（已翻译）。 */
  title: string
  /** 标题行右侧：数据源切换或状态（控制页放仿真/实机切换，VR 页放姿态来源）。 */
  headerExtra?: ReactNode
  /** 视口加载的模型；省略就是单臂自己那份。 */
  model?: RobotModel
  /** 姿态来源（按模式 / 臂订阅关节角并推给视口）。 */
  poses: PreviewPoseSource
  /** 左下角角标（控制页是「模式 · 实机/仿真」，VR 页是臂清单）。 */
  badge?: ReactNode
  /** 右下角模型角标（VR 页用；控制页单臂只有一份模型，不显示）。 */
  modelBadge?: { text: string; hint?: string }
  /** 实机运动指示；不传则不显示（VR 页没有这个状态）。 */
  moving?: boolean
  /** 3D 故障高亮（控制页传；VR 页不传即空，不高亮任何关节）。 */
  faultMarkers?: ViewportFaultMarker[]
}) {
  const { t } = useTranslation('common')
  // 坐标系显示方式：关 / 基座 / 关节，合并成一个三态选择并跨刷新记忆。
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
      label: t('preview.baseAxes'),
      title: t('preview.baseAxesTitle'),
      active: axesView === 'base',
      onClick: () => setAxesView('base'),
    },
    {
      key: 'joint',
      label: t('preview.jointAxes'),
      title: t('preview.jointAxesTitle'),
      active: axesView === 'joint',
      onClick: () => setAxesView('joint'),
    },
    {
      key: 'off',
      label: t('preview.axesOff'),
      title: t('preview.axesOffTitle'),
      active: axesView === 'off',
      onClick: () => setAxesView('off'),
    },
  ]

  const miniRef = useRef<RobotViewportHandle | null>(null)
  const expandedRef = useRef<RobotViewportHandle | null>(null)
  const apply = useCallback((q: number[], chain?: string) => {
    miniRef.current?.setJointPositions(q, chain)
    expandedRef.current?.setJointPositions(q, chain)
  }, [])
  useEffect(() => poses.subscribe(apply), [poses, apply])

  const focusAll = () => {
    miniRef.current?.focus()
    expandedRef.current?.focus()
  }
  const topViewAll = () => {
    miniRef.current?.topView()
    expandedRef.current?.topView()
  }

  return (
    /* 吃掉所在列剩余高度；窗口矮时按内容高度（标题 + 视口 15rem 下限）撑住，
       让列滚动，而不是把 3D 视口压扁后裁掉。 */
    <Card className="flex-[1_0_auto] gap-2 rounded-[0.875rem] p-3">
      {/* 两行紧凑布局：第一行是标题 + 右侧控件（数据源）；第二行是画布工具。
          工具按功能分两组：左边是合并后的坐标系三态选择，右边是只保留图标的
          视角操作（聚焦/俯视/放大）；两组靠两端对齐分开，窄卡片里也不折行。 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[1rem] font-semibold text-foreground">
          <Box size="0.9375rem" className="shrink-0" />
          <span className="truncate">{title}</span>
        </div>
        {headerExtra}
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Axis3d size="0.75rem" className="shrink-0 text-ink-subtle" aria-hidden="true" />
          <SegmentedControl
            items={axesTabs}
            ariaLabel={t('preview.axes')}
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
            title={t('preview.focus')}
            aria-label={t('preview.focus')}
            className={ICON_BUTTON}
          >
            <Focus className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={topViewAll}
            title={t('preview.topView')}
            aria-label={t('preview.topView')}
            className={ICON_BUTTON}
          >
            <Eye className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            onClick={() => setExpanded(true)}
            title={t('preview.expand')}
            aria-label={t('preview.expand')}
            className={ICON_BUTTON}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
      </div>

      <ViewportFrame
        ref={miniRef}
        model={model}
        badge={badge}
        modelBadge={modelBadge}
        // 放大时小视口只是 visibility:hidden，仍留在 DOM 里；角标跟着它一起关掉，
        // 免得同一个运动状态出现两个 testid / 两个 role=status。
        moving={moving === undefined ? undefined : moving && !expanded}
        showAxes={showAxes}
        axesMode={axesMode}
        faultMarkers={faultMarkers}
        paused={expanded}
        hidden={expanded}
      />

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex h-[85vh] w-[92vw] max-w-6xl flex-col gap-3 overflow-hidden p-4 sm:max-w-6xl">
          <DialogTitle className="flex items-center gap-2 text-[1.03125rem]">
            <Box size="1rem" /> {title}
          </DialogTitle>
          <div className="min-h-0 flex-1">
            <ViewportFrame
              ref={expandedRef}
              model={model}
              badge={badge}
              modelBadge={modelBadge}
              moving={moving}
              showAxes={showAxes}
              axesMode={axesMode}
              faultMarkers={faultMarkers}
              fill
            />
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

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

const CHIP_STYLE: CSSProperties = {
  position: 'absolute',
  bottom: '0.75rem',
  fontFamily: "'JetBrains Mono',monospace",
  fontSize: '0.6875rem',
  color: 'var(--ink-muted)',
  background: 'var(--overlay)',
  padding: '0.1875rem 0.4375rem',
  borderRadius: '0.375rem',
  zIndex: 2,
}

const ViewportFrame = forwardRef<
  RobotViewportHandle,
  {
    model: RobotModel
    badge?: ReactNode
    modelBadge?: { text: string; hint?: string }
    moving?: boolean
    showAxes: boolean
    axesMode: 'base' | 'joint'
    faultMarkers?: ViewportFaultMarker[]
    fill?: boolean
    paused?: boolean
    hidden?: boolean
  }
>(function ViewportFrame(
  { model, badge, modelBadge, moving, showAxes, axesMode, faultMarkers = [], fill, paused, hidden },
  ref,
) {
  const { t } = useTranslation('common')
  const baseStyle: CSSProperties = fill
    ? {
        width: '100%',
        height: '100%',
        borderRadius: '0.625rem',
        position: 'relative',
        overflow: 'hidden',
      }
    : {
        flex: '1 1 auto',
        minHeight: '15rem',
        borderRadius: '0.625rem',
        position: 'relative',
        overflow: 'hidden',
      }
  return (
    <div style={hidden ? { ...baseStyle, visibility: 'hidden' } : baseStyle}>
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
            {t('preview.loading')}
          </div>
        }
      >
        <RobotViewport
          key={model.label}
          ref={ref}
          model={model}
          showAxes={showAxes}
          axesMode={axesMode}
          faultMarkers={faultMarkers}
          paused={paused}
        />
      </Suspense>
      {badge ? (
        <div style={{ ...CHIP_STYLE, left: '0.875rem', maxWidth: 'calc(100% - 8rem)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {badge}
        </div>
      ) : null}
      {modelBadge ? (
        <div title={modelBadge.hint} style={{ ...CHIP_STYLE, right: '0.875rem', maxWidth: 'calc(100% - 8rem)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {modelBadge.text}
        </div>
      ) : null}
      {/* 常驻的 live region：只在运动时改变文本。角标本身是条件挂载的，若把
          role=status 放在它上面，读屏器经常不会播报"节点和文本同时出现"的更新。 */}
      {moving !== undefined ? (
        <>
          <div data-testid="preview-moving-live" role="status" aria-live="polite" className="sr-only">
            {moving ? t('moving') : ''}
          </div>
          {/* 运动指示：广播 state 变成 moving 时出现，停下即消失。放在视口右上角，
              和左下角的“模式 · 实机/仿真”角标分开，不抢同一块视觉位置。 */}
          {moving ? (
            <div
              data-testid="preview-moving"
              aria-hidden="true"
              className="pointer-events-none absolute right-[0.875rem] top-[0.75rem] z-[2] inline-flex items-center gap-1.5 rounded-[0.375rem] border border-info-line bg-info-soft px-2 py-1 text-[0.75rem] font-semibold text-[var(--info)]"
            >
              <span className="size-1.5 animate-pulse rounded-full bg-[var(--info)]" />
              {t('moving')}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
})
