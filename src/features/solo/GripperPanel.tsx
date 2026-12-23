import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import {
  Activity,
  ChevronDown,
  Feather,
  Gauge,
  Grab,
  Info,
  Maximize2,
  Minimize2,
  Power,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  TriangleAlert,
  Wrench,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Toggle } from '@/components/ui/toggle'
import { useGripperPanel, FORCE_MAX_N, SPEED_MAX_MM_S, SPEED_MIN_MM_S } from '@/features/gripper/useGripperPanel'
import type { GripperPanelVm } from '@/features/gripper/useGripperPanel'
import { useGripperChannels } from '@/lib/arm/useGripper'
import { useGripperConflict } from '@/lib/arm/useOwnership'
import { cn } from '@/lib/utils'
import type { CalibrationSource } from '@/lib/arm/gripperClient'

const SOURCE_KEYS: Record<CalibrationSource, string> = {
  measured: 'gripper:source.measured',
  template: 'gripper:source.template',
  factory: 'gripper:source.factory',
  missing: 'gripper:source.missing',
}

/**
 * 夹爪面板沿用机械臂控制栏的语言：两态动作（使能、零重力）各是一颗带按下态的开关按钮，
 * 文字写「按下去会发生什么」（已使能时显示「失能」），不再并排摆两颗一明一暗的按钮。
 * 颜色也与控制栏一致：使能 = 绿色实心，零重力 = 蓝色浅底。
 */
const ENABLE_BUTTON = cn(
  'h-8 min-w-0 flex-1 cursor-pointer gap-1.5 rounded-lg border-line-strong bg-card text-[0.8125rem] font-semibold text-ink-strong',
  'hover:bg-[var(--hover)]',
  'aria-pressed:border-transparent! aria-pressed:bg-ok-solid! aria-pressed:text-ok-solid-fg!',
  'aria-pressed:hover:bg-ok-solid/85!',
  'data-[state=on]:border-transparent! data-[state=on]:bg-ok-solid! data-[state=on]:text-ok-solid-fg!',
  'data-[state=on]:hover:bg-ok-solid/85!',
)

const ZERO_G_BUTTON = cn(
  'h-9 min-w-0 cursor-pointer gap-1.5 rounded-lg border-line-strong bg-card text-[0.8125rem] font-semibold text-ink-strong',
  'hover:bg-[var(--hover)]',
  'aria-pressed:border-info-line! aria-pressed:bg-info-soft! aria-pressed:text-[var(--info)]!',
  'data-[state=on]:border-info-line! data-[state=on]:bg-info-soft! data-[state=on]:text-[var(--info)]!',
)

const ACTION_BUTTON =
  'h-9! w-full min-w-0 cursor-pointer gap-1.5! rounded-lg! border-line-strong! bg-card! px-2! text-[0.8125rem]! font-semibold! text-ink-strong!'

/** 读数 / 标定信息里的小数据格：标签在上、数值在下，面板内统一用同一套。 */
const STAT_TILE = 'rounded-lg border border-line-soft bg-muted/20 px-2 py-1.5'
const SECTION_TITLE = 'flex items-center gap-1.5 text-[0.8125rem] font-semibold text-ink-strong'

function sourceLabel(vm: GripperPanelVm, t: (key: string) => string): string {
  const source = vm.conn?.source
  return source ? t(SOURCE_KEYS[source]) : t('gripper:source.none')
}

function mountLabel(vm: GripperPanelVm, t: (key: string) => string): string {
  const mount = vm.conn?.mount
  if (!mount) return '—'
  return t(`gripper:connection.mount${mount === 'reverse' ? 'Reverse' : 'Normal'}`)
}

/**
 * 控制页右列的夹爪组件（§6.2）：急停正下方一整块卡片，占满右列剩余高度。
 *
 * 配置（CAN ID、装配方向、标定文件、实测行程）不在这里，在设置页的 `GripperSection`；
 * 两处共用同一个 `gripperClient`，挂载在这一页之外的任何页面都会看到同一份连接。
 *
 * ⚠ **例外是 CAN 通道**：它也在这里选。操作员是在这一页连接并驱动夹爪的，为了换一条
 * CAN 线跑回设置页、改完再回来重连，是这一页最没必要的一次往返（§5.4 的"通道可枚举"
 * 本来就是给这里用的）。
 *
 * 版面按「状态 → 连接/使能 → 操作 → 读数与参数 → 标定与硬件」分层；未连接时各段仍然
 * 显示（灰掉），让操作员一眼看到面板能做什么。
 *
 * ⚠ 一次只能挂一个消费方：`useGripperAlerts()` 每次挂载都订阅一遍 `gripper_alert`，
 * 同时挂两处会让每条告警弹两次。
 */
export function GripperPanel() {
  const { t } = useTranslation(['common', 'gripper', 'nav'])
  const vm = useGripperPanel()
  const gripperConflict = useGripperConflict()
  const gripperConflictLabel = gripperConflict
    ? gripperConflict.abnormal
      ? t('common:ownership.abnormalTitle')
      : t('common:ownership.heldBy', {
          holder: t(`common:ownership.holders.${gripperConflict.owner ?? ''}`, {
            defaultValue: gripperConflict.ownerLabel || gripperConflict.owner || '',
          }),
        })
    : ''
  const state = vm.state
  // ⚠ 通道选在这里, 是因为操作员在**这一页**驱动夹爪: 为了换一条 CAN 线跑回设置页,
  //   再回来重连, 是这一页最没必要的往返 (§6.2 的配置留在设置页, 但连接目标不在此列)。
  const { channels } = useGripperChannels()
  const [picked, setPicked] = useState('')
  const [detailsOpen, setDetailsOpen] = useState(true)

  // 操作员选过的 → 引擎当前用的 → 枚举到的第一个。最后那个是"还没连过任何一次"时的
  // 合理默认, 与 daemon 侧的默认通道同源 (`store.lastChannel` / `constants.CAN_CHANNEL`)。
  const channel = picked || vm.conn?.channel || channels[0] || ''
  const channelOptions = Array.from(
    new Set([channel, vm.conn?.channel, ...channels].filter((c): c is string => !!c)),
  )

  const connected = vm.connected
  const connecting = vm.status === 'connecting'
  const statusTone = connected ? 'success' : vm.status === 'error' ? 'destructive' : 'outline'
  const source = vm.conn?.source ?? null
  // 闸门只有在一份标定**真正解析出来之后**才是已知的（`source` 非空）。连接之前 daemon
  // 也会推一帧 `gripper_conn`，但里面 `source` 是 null、`gate` 是占位的 `BLOCKED`。
  const gateKnown = source != null
  const gateKey = (vm.gate ?? 'BLOCKED') as 'READY' | 'TEMPLATE' | 'FACTORY' | 'BLOCKED'
  const busyText = vm.busy.busy ? vm.busy.what || t('gripper:busy.label') : ''
  const probing = vm.calib != null && vm.calib.phase !== 'done' && vm.calib.phase !== 'failed'
  const positionText = state?.positionMm == null ? t('gripper:aperture.unknown') : state.positionMm.toFixed(1)
  const canIdText = vm.conn ? `0x${vm.conn.canId.toString(16).toUpperCase().padStart(2, '0')}` : '—'
  const reasonWarn = connected && (vm.estopped || (vm.enabled && gateKnown && gateKey !== 'READY'))

  return (
    /* 撑满右列剩余高度：卡片吃掉余量，多出来的空间由 `justify-between` 均分到各段之间。
       未连接时各段仍然显示（灰掉），让操作员一眼看到这个面板能做什么。 */
    <Card
      id="gripper-panel"
      data-testid="gripper-panel"
      className={cn(
        'flex flex-[1_0_auto] flex-col gap-3 rounded-[0.875rem] p-3.5',
        detailsOpen && vm.available !== false && 'justify-between',
      )}
    >
      {/* ── 顶部标题与连接状态 ─────────────────────────────────── */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-2.5">
        <div className="flex items-center gap-1.5">
          <Grab className="size-4 flex-none text-primary" />
          <div className="text-[0.9375rem] font-bold text-foreground">
            {t('gripper:page.title')}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {/* 这个构建没有夹爪时，下面已有一块状态说明 —— 右上角不再重复一颗「仅 Linux 系统」徽标。 */}
          {vm.available === false ? null : (
            <Badge
              id="gripper-status"
              data-testid="gripper-status"
              variant={statusTone}
              className="h-auto rounded-full px-2 py-0.5 text-[0.75rem] font-semibold"
            >
              {connected
                ? t('common:connected')
                : connecting
                  ? t('common:connecting')
                  : vm.status === 'error'
                    ? t('common:connectFailed')
                    : t('common:disconnected')}
            </Badge>
          )}
          {/* 正常（READY）时不显示闸门徽标；只有标定异常才占位置。 */}
          {gateKnown && gateKey !== 'READY' ? (
            <Badge
              id="gripper-gate"
              data-testid="gripper-gate"
              variant="outline"
              className="h-auto rounded-full border-warn-line bg-warn-soft px-2 py-0.5 text-[0.75rem] font-semibold text-warn"
            >
              {t(`gripper:gate.${gateKey}`)}
            </Badge>
          ) : null}
        </div>
      </div>

      {vm.available === false ? (
        /* 这个构建根本没有夹爪会话：连接/通道控件没有意义，换成一块状态说明。
           其余各段仍显示（灰掉），让人看到面板能做什么。 */
        <div
          id="gripper-unsupported"
          data-testid="gripper-unsupported"
          className="flex items-start gap-2 rounded-lg border border-line bg-muted/30 px-3 py-2.5 text-[0.75rem] leading-relaxed text-ink-muted"
        >
          <Info className="mt-0.5 size-3.5 flex-none text-ink-soft" />
          <div className="min-w-0">
            <div className="text-[0.8125rem] font-semibold text-ink-strong">
              {t('gripper:connection.unsupportedShort')}
            </div>
            <div className="mt-0.5">{t('gripper:connection.unsupportedWhy')}</div>
          </div>
        </div>
      ) : (
        <>
          {/* 已连接且当前有阻塞原因时，这一行换成原因提示 —— 与锁住的通道选择共用
              同一个 32px 槽位，切换使能 / 急停时下面的区块不会上下跳。 */}
          {connected && vm.disabledReason ? (
            <div
              id="gripper-disabled-reason"
              data-testid="gripper-disabled-reason"
              className={cn(
                'flex min-h-8 items-center gap-1.5 text-[0.75rem] leading-snug',
                reasonWarn ? 'text-warn' : 'text-ink-soft',
              )}
            >
              {reasonWarn ? <TriangleAlert className="size-3.5 flex-none" /> : null}
              <span className="min-w-0">{vm.disabledReason}</span>
            </div>
          ) : (
          /* ── 连接：CAN 通道 + 一颗当前可用的按钮（连接 / 断开连接） ── */
          <div className="flex items-center gap-2">
        <span className="flex-none text-[0.75rem] font-medium text-ink-muted">
          {t('gripper:connection.channel')}
        </span>
        <Select
          value={channel}
          onValueChange={setPicked}
          disabled={!vm.present || connected || connecting}
        >
          <SelectTrigger
            id="gripper-panel-channel"
            data-testid="gripper-panel-channel"
            aria-label={t('gripper:connection.channel')}
            title={
              connected ? t('gripper:settings.needsDisconnect') : t('gripper:connection.connectHint')
            }
            className="h-8 min-w-0 flex-1 rounded-lg font-mono text-[0.78125rem]"
          >
            <SelectValue placeholder="—" />
          </SelectTrigger>
          <SelectContent>
            {channelOptions.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
          </div>
          )}

      {/* 连接与使能：两态动作各只出现一颗当前该按的按钮。 */}
      <div className="flex gap-2">
        {connected || connecting ? (
          <>
            <Button
              id="gripper-disconnect"
              data-testid="gripper-disconnect"
              size="sm"
              variant="outline"
              className="h-8 min-w-0 flex-1 cursor-pointer rounded-lg px-2.5 text-[0.8125rem] font-semibold"
              disabled={!vm.present}
              onClick={() => vm.disconnect()}
            >
              {t('common:disconnect')}
            </Button>
            <Toggle
              id="gripper-enable"
              data-testid="gripper-enable"
              variant="outline"
              pressed={vm.enabled}
              onPressedChange={(next) => {
                if (next) vm.enable()
                else vm.disable()
              }}
              disabled={!connected || vm.estopped}
              className={ENABLE_BUTTON}
            >
              <Power size="0.75rem" />
              {vm.enabled ? t('gripper:actions.disable') : t('gripper:actions.enable')}
            </Toggle>
          </>
        ) : (
          <>
            <Button
              id="gripper-connect"
              data-testid="gripper-connect"
              size="sm"
              className="h-8 flex-1 cursor-pointer rounded-lg px-3 text-[0.8125rem] font-semibold"
              disabled={!vm.present || gripperConflict !== null}
              title={gripperConflict ? gripperConflictLabel : t('gripper:connection.connectHint')}
              onClick={() => vm.connect(channel ? { channel } : {})}
            >
              {t('nav:connect')}
            </Button>
            {gripperConflict ? (
              <Button
                id="gripper-takeover"
                data-testid="gripper-takeover"
                size="sm"
                variant="outline"
                className="h-8 flex-1 cursor-pointer rounded-lg px-3 text-[0.8125rem] font-semibold"
                title={gripperConflictLabel}
                onClick={() =>
                  vm.connect({ ...(channel ? { channel } : {}), takeover: true })
                }
              >
                {t('common:ownership.takeover')}
              </Button>
            ) : null}
          </>
        )}
      </div>
        </>
      )}

      {/* ── 开合位置主控区 ─────────────────────────────────── */}
      <div className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between">
          <div className={cn(SECTION_TITLE, 'text-[0.875rem]')}>
            <SlidersHorizontal className="size-3.5 text-muted-foreground" />
            <span>{t('gripper:aperture.title')}</span>
          </div>
          <div className="flex items-baseline">
            <span
              id="gripper-position"
              data-testid="gripper-position"
              className="font-mono text-[1.625rem] leading-none font-extrabold tracking-tight text-foreground"
            >
              {positionText}
            </span>
            <span className="ml-1 text-[0.75rem] font-medium text-muted-foreground">mm</span>
          </div>
        </div>

        <Slider
          id="gripper-aperture"
          data-testid="gripper-aperture"
          aria-label={t('gripper:aperture.title')}
          value={[vm.aperture]}
          max={vm.travelMm}
          disabled={!vm.canControl}
          onValueChange={([v]) => vm.setAperture(v)}
          onValueCommit={([v]) => vm.commitAperture(v)}
          onPointerDown={() => vm.setDragging(true)}
          onPointerUp={() => vm.setDragging(false)}
          onPointerCancel={() => vm.setDragging(false)}
        />

        <div className="flex items-center justify-between gap-2 text-[0.75rem]">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!vm.canControl}
              onClick={() => {
                vm.setAperture(0)
                vm.commitAperture(0)
              }}
              className="cursor-pointer rounded-md border border-line bg-muted/40 px-2 py-0.5 font-mono text-[0.75rem] font-medium text-ink-muted transition-colors hover:bg-muted disabled:opacity-40"
            >
              0%
            </button>
            <button
              type="button"
              disabled={!vm.canControl}
              onClick={() => {
                const half = Math.round(vm.travelMm / 2)
                vm.setAperture(half)
                vm.commitAperture(half)
              }}
              className="cursor-pointer rounded-md border border-line bg-muted/40 px-2 py-0.5 font-mono text-[0.75rem] font-medium text-ink-muted transition-colors hover:bg-muted disabled:opacity-40"
            >
              50%
            </button>
            <button
              type="button"
              disabled={!vm.canControl}
              onClick={() => {
                vm.setAperture(vm.travelMm)
                vm.commitAperture(vm.travelMm)
              }}
              className="cursor-pointer rounded-md border border-line bg-muted/40 px-2 py-0.5 font-mono text-[0.75rem] font-medium text-ink-muted transition-colors hover:bg-muted disabled:opacity-40"
            >
              100%
            </button>
          </div>
          <span className="text-muted-foreground tabular-nums">
            {t('gripper:aperture.open', { max: vm.travelMm.toFixed(0) })}
          </span>
        </div>
      </div>

      {/* ── 四个动作 ─────────────────────────────────────── */}
      <div className="grid grid-cols-2 gap-2">
        <Button
          id="gripper-open"
          data-testid="gripper-open"
          variant="outline"
          className={ACTION_BUTTON}
          disabled={!vm.canDirection}
          onClick={vm.open}
        >
          <Maximize2 size="0.875rem" />
          {t('gripper:actions.open')}
        </Button>
        <Button
          id="gripper-close"
          data-testid="gripper-close"
          variant="outline"
          className={ACTION_BUTTON}
          disabled={!vm.canDirection}
          onClick={vm.close}
        >
          <Minimize2 size="0.875rem" />
          {t('gripper:actions.close')}
        </Button>
        <Button
          id="gripper-grasp"
          data-testid="gripper-grasp"
          variant="outline"
          className={ACTION_BUTTON}
          disabled={!vm.canControl}
          onClick={vm.grasp}
        >
          <Grab size="0.875rem" />
          {t('gripper:actions.grasp')}
        </Button>
        <Toggle
          id="gripper-release"
          data-testid="gripper-release"
          variant="outline"
          pressed={vm.released}
          onPressedChange={vm.setZeroGravity}
          title={vm.released ? t('gripper:zeroGravity.exitTitle') : t('gripper:zeroGravity.enterTitle')}
          className={ZERO_G_BUTTON}
          disabled={!vm.canDirection}
        >
          <Feather size="0.875rem" />
          {t('gripper:actions.release')}
        </Toggle>
      </div>

      {/* ── 安全与急停 ───────────────────────────────────── */}
      <div className="flex gap-2">
        <Button
          id="gripper-stop"
          data-testid="gripper-stop"
          variant="destructive"
          className="h-9 flex-1 gap-1.5 rounded-lg text-[0.8125rem] font-bold"
          disabled={!vm.present}
          title={t('gripper:actions.stop')}
          onClick={vm.stop}
        >
          <ShieldAlert size="0.875rem" />
          {t('gripper:actions.stop')}
        </Button>
        {vm.estopped ? (
          <Button
            id="gripper-reset-stop"
            data-testid="gripper-reset-stop"
            variant="outline"
            className="h-9 gap-1.5 rounded-lg px-2.5 text-[0.8125rem] font-semibold"
            disabled={!vm.present}
            onClick={vm.resetStop}
          >
            <RotateCcw size="0.75rem" />
            {t('gripper:actions.resetStop')}
          </Button>
        ) : null}
        <Button
          id="gripper-clear-fault"
          data-testid="gripper-clear-fault"
          variant="outline"
          className="h-9 gap-1.5 rounded-lg px-2.5 text-[0.8125rem] font-semibold"
          disabled={!connected}
          onClick={vm.clearFault}
        >
          <TriangleAlert size="0.75rem" />
          {t('gripper:actions.clearFault')}
        </Button>
      </div>

      {busyText ? (
        <div id="gripper-busy" data-testid="gripper-busy" className="flex items-center gap-1.5 text-[0.75rem] text-muted-foreground">
          <div className="size-1.5 animate-ping rounded-full bg-primary" />
          <span>{busyText}</span>
        </div>
      ) : null}

      {probing && vm.calib ? (
        <div className="flex flex-col gap-1.5">
          <Progress value={Math.round(vm.calib.progress * 100)} />
          <div className="text-[0.75rem] text-muted-foreground">{vm.calib.detail}</div>
        </div>
      ) : null}

      {/* ── 实时读数 ─────────────────────────────────────── */}
      <div className="flex flex-col gap-2 border-t border-line-soft pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className={SECTION_TITLE}>
            <Activity className="size-3.5 text-muted-foreground" />
            {t('gripper:readout.title')}
          </div>
          <div className="flex items-center gap-1.5">
            {state && !state.fresh ? (
              <span className="rounded-full border border-warn-line bg-warn-soft px-1.5 py-0.5 text-[0.75rem] font-medium text-warn">
                {t('gripper:readout.stale')}
              </span>
            ) : null}
            {state && state.errorCode !== 0 && state.errorCode !== 1 ? (
              <span className="rounded-full border border-danger-line bg-danger-soft px-1.5 py-0.5 text-[0.75rem] font-medium text-danger tabular-nums">
                {t('gripper:readout.errorCode')}: 0x{state.errorCode.toString(16).toUpperCase()}
              </span>
            ) : null}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <div className={cn(STAT_TILE, 'text-center')}>
            <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:readout.force')}</div>
            <div className="font-mono text-[0.9375rem] font-bold text-foreground tabular-nums">
              {state ? state.forceN.toFixed(2) : '--'}
              <span className="ml-0.5 font-sans text-[0.75rem] font-medium text-muted-foreground">N</span>
            </div>
          </div>
          <div className={cn(STAT_TILE, 'text-center')}>
            <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:readout.torque')}</div>
            <div className="font-mono text-[0.9375rem] font-bold text-foreground tabular-nums">
              {state ? state.torqueNm.toFixed(2) : '--'}
              <span className="ml-0.5 font-sans text-[0.75rem] font-medium text-muted-foreground">Nm</span>
            </div>
          </div>
          <div className={cn(STAT_TILE, 'text-center')}>
            <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:readout.velocity')}</div>
            <div className="font-mono text-[0.9375rem] font-bold text-foreground tabular-nums">
              {state ? state.velocityMmS.toFixed(1) : '--'}
              <span className="ml-0.5 font-sans text-[0.75rem] font-medium text-muted-foreground">mm/s</span>
            </div>
          </div>
        </div>

        {vm.conn?.error ? (
          <div className="truncate text-[0.75rem] text-danger" title={vm.conn.error}>
            {vm.conn.error}
          </div>
        ) : null}
      </div>

      {/* ── 夹爪参数 ─────────────────────────────────────── */}
      <div className="flex flex-col gap-2 border-t border-line-soft pt-2.5">
        <div className={SECTION_TITLE}>
          <Wrench className="size-3.5 text-muted-foreground" />
          {t('gripper:params.title')}
        </div>
        <div className="flex flex-col gap-2 px-0.5">
          <div className="flex items-center gap-2.5">
            <span className="w-20 flex-none text-[0.75rem] font-medium text-ink-soft">
              {t('gripper:params.targetForce')}
            </span>
            <Slider
              id="gripper-force-value-slider"
              data-testid="gripper-force-value-slider"
              aria-label={t('gripper:params.targetForce')}
              className="min-w-0 flex-1"
              value={[vm.forceN]}
              min={0}
              max={FORCE_MAX_N}
              step={1}
              disabled={!vm.connected}
              onValueChange={([v]) => vm.setForceN(v)}
              onValueCommit={([v]) => vm.commitForce(v)}
            />
            <span
              id="gripper-force-value"
              data-testid="gripper-force-value"
              className="w-[4.5rem] flex-none rounded-md border border-line-soft bg-muted/20 px-1.5 py-0.5 text-right font-mono text-[0.75rem] font-semibold text-foreground tabular-nums"
            >
              {vm.forceN} N
            </span>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="w-20 flex-none text-[0.75rem] font-medium text-ink-soft">
              {t('gripper:params.moveSpeed')}
            </span>
            <Slider
              id="gripper-speed-value-slider"
              data-testid="gripper-speed-value-slider"
              aria-label={t('gripper:params.moveSpeed')}
              className="min-w-0 flex-1"
              value={[vm.speedMmS]}
              min={SPEED_MIN_MM_S}
              max={SPEED_MAX_MM_S}
              step={1}
              disabled={!vm.connected}
              onValueChange={([v]) => vm.setSpeedMmS(v)}
              onValueCommit={([v]) => vm.commitSpeed(v)}
            />
            <span
              id="gripper-speed-value"
              data-testid="gripper-speed-value"
              className="w-[4.5rem] flex-none rounded-md border border-line-soft bg-muted/20 px-1.5 py-0.5 text-right font-mono text-[0.75rem] font-semibold text-foreground tabular-nums"
            >
              {vm.speedMmS} mm/s
            </span>
          </div>
        </div>
      </div>

      {/* ── 标定与硬件（默认展开）。没有夹爪会话时整段隐藏，不摆一排「—」占位。 ── */}
      {vm.available !== false ? (
      <div className="border-t border-line-soft pt-2.5">
        <button
          type="button"
          data-testid="gripper-details-toggle"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 text-left"
        >
          <span className={SECTION_TITLE}>
            <Gauge className="size-3.5 text-muted-foreground" />
            {t('gripper:source.section')}
          </span>
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              id="gripper-source"
              data-testid="gripper-source"
              className="truncate text-[0.75rem] font-medium text-ink-soft"
            >
              {sourceLabel(vm, t)}
            </span>
            <ChevronDown
              className={cn(
                'size-3.5 flex-none text-muted-foreground transition-transform',
                detailsOpen && 'rotate-180',
              )}
            />
          </span>
        </button>

        {detailsOpen ? (
          <div data-testid="gripper-details" className="mt-2 flex flex-col gap-2">
            <div className="grid grid-cols-2 gap-1.5">
              <div className={STAT_TILE}>
                <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:source.closed')}</div>
                <div className="font-mono text-[0.8125rem] font-semibold text-foreground tabular-nums">
                  <span>{vm.conn?.closedRad == null ? '—' : vm.conn.closedRad.toFixed(4)}</span>
                  {vm.conn?.closedRad != null ? (
                    <span className="ml-1 font-sans text-[0.75rem] font-normal text-muted-foreground">rad</span>
                  ) : null}
                </div>
              </div>
              <div className={STAT_TILE}>
                <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:source.open')}</div>
                <div className="font-mono text-[0.8125rem] font-semibold text-foreground tabular-nums">
                  <span>{vm.conn?.openRad == null ? '—' : vm.conn.openRad.toFixed(4)}</span>
                  {vm.conn?.openRad != null ? (
                    <span className="ml-1 font-sans text-[0.75rem] font-normal text-muted-foreground">rad</span>
                  ) : null}
                </div>
              </div>
              <div className={STAT_TILE}>
                <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:connection.travel')}</div>
                <div className="font-mono text-[0.8125rem] font-semibold text-foreground tabular-nums">
                  <span>{vm.travelMm.toFixed(1)}</span>
                  <span className="ml-1 font-sans text-[0.75rem] font-normal text-muted-foreground">mm</span>
                </div>
              </div>
              <div className={STAT_TILE}>
                <div className="text-[0.75rem] font-medium text-muted-foreground">{t('gripper:connection.mount')}</div>
                <div className="text-[0.8125rem] font-semibold text-foreground">
                  {mountLabel(vm, t)}
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-1 rounded-lg border border-line-soft bg-muted/20 px-2 py-1.5 text-[0.75rem]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span className="text-muted-foreground">
                  {t('gripper:connection.channel')}{' '}
                  <span className="font-mono font-semibold text-ink-strong">{vm.conn?.channel || '—'}</span>
                </span>
                <span className="text-muted-foreground">
                  {t('gripper:connection.canId')}{' '}
                  <span className="font-mono font-semibold text-ink-strong">{canIdText}</span>
                </span>
                <span
                  id="gripper-temps"
                  data-testid="gripper-temps"
                  className="ml-auto flex items-center gap-2"
                  title={t('gripper:readout.temperature')}
                >
                  <span>
                    <span className="font-medium text-ink-soft">MOS</span>{' '}
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {state?.temps.mosTemp ?? '—'} °C
                    </span>
                  </span>
                  <span>
                    <span className="font-medium text-ink-soft">COIL</span>{' '}
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {state?.temps.coilTemp ?? '—'} °C
                    </span>
                  </span>
                </span>
              </div>
              {vm.conn?.path ? (
                <div className="truncate font-mono text-muted-foreground" title={vm.conn.path}>
                  {vm.conn.path}
                </div>
              ) : null}
            </div>

            {vm.mountMismatch ? (
              <div className="text-[0.75rem] leading-relaxed text-warn">
                {t('gripper:connection.mountMismatch', {
                  declared: t(
                    `gripper:connection.mount${vm.conn?.declaredMount === 'reverse' ? 'Reverse' : 'Normal'}`,
                  ),
                  actual: t(`gripper:connection.mount${vm.conn?.mount === 'reverse' ? 'Reverse' : 'Normal'}`),
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      ) : null}
    </Card>
  )
}

export default GripperPanel
