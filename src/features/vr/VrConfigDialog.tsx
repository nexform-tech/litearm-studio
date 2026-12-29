import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { SlidersHorizontal, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { SegmentedControl } from '@/components/SegmentedControl'
import { useBridgeConfig } from './useBridgeConfig'
import type { BridgeConfigRow } from './useBridgeConfig'
import { armClient } from '@/lib/arm'
import { normalizeLimits, type JointLimits } from '../solo/soloUtils'
import { vrLink } from './vrLink'
import type { VrLinkSnapshot } from './vrTypes'

/**
 * 桥的配置面 —— 顶栏右上角那颗按钮点开的表单。
 *
 * 为什么收进弹窗、而不是在页面上再占一格：这一页六格摆的是**遥操时要一直盯着**的东西
 * （链路、负载、3D、臂映射）。配置改一次就不用再看了，占一格会把常看的那几张挤小。
 * 而它又必须在这一页上 —— 改的是同一台桥。
 *
 * 表单**不写死有哪些键**：能改哪些、各自什么取值、改完怎么生效、不给改的为什么，
 * 全是桥下发的（`config.schema`）。桥以后新增配置项，这里自动多一行。
 * 例外是 `STUDIO_HIDDEN_CONFIG_PATHS`：只对独立运行桥有意义的几项在 Studio 里不显示。
 *
 * ⚠ 但**名字要给人看的**：桥下发的是键名（`ctrl_mode` 这种，写给配置文件看的，且全是
 *   英文）。所以按路径查一句人话（`config.label.<路径>`），**查不到就退回键名** ——
 *   桥新增的键照样出现，只是暂时没名字。两个取值那一类的键连两态的名字也给人话：
 *   写"开/关"对"真机"没有任何意义，得写"真机/仿真"。
 *
 * 三件事必须看得见，否则就是现场最难查的那类问题：
 *
 *   * **这个值来自哪一层** —— 出厂默认 / 环境变量（systemd EnvironmentFile）/
 *     页面改过。页面写的覆盖层**压过**环境变量，所以"改了 EnvironmentFile
 *     重启却什么都没变"是正常行为。
 *   * **改完怎么生效** —— 立即 / 需重启桥。后一档存下去但**不当场生效**，
 *     页面上要写明，不能显示成已经生效。
 *   * **不给改的为什么** —— 也列出来、标只读、写明理由。操作员该知道为什么，
 *     而不是在页面上找不到它（找不到会以为是自己没看见）。
 *
 * ⚠ 改的是**桥那台机器**上的配置（一层覆盖，落在桥的家目录里），不是这个弹窗的状态：
 *   换台上位机连过去看到的是同一份。
 *
 * 三个向量类配置有结构化编辑器（issue #345）：夹爪 TCP 偏置按 x/y/z（米），
 * 两套 home 位姿按 J1–J7（度，提交前换算弧度）。schema 里它们仍是 text（桥按
 * 原始 JSON 校验）；未写覆盖时 schema 的 `value` 是空串，当前生效值从桥快照补。
 * 保存仍走弹窗统一的 `config.set` —— 桥对这三项是 live 档，会立即（对当前构型的
 * home 还会热推给运行中的 teleop）生效。
 */
export function VrConfigButton() {
  const { t } = useTranslation('vr')
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="vr-topbar-config"
        className="h-9 flex-none gap-1.5 rounded-[0.5rem] px-3 text-[0.875rem]"
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal className="size-4" />
        {t('config.open')}
      </Button>
      {/* 弹窗开着才挂载：`useBridgeConfig` 在挂载时拉一次配置面，
          关着的时候不该有一条常驻的取数在跑 */}
      {open ? <VrConfigDialog open={open} onOpenChange={setOpen} /> : null}
    </>
  )
}

const TCP_OFFSET_PATH = 'effector.gripper_tcp_offset'
const HOME_SIDE_PATH = 'teleop.q_home'
const HOME_UPRIGHT_PATH = 'teleop.single_q_home'

/**
 * 在 Studio 集成下没有意义、或会误导操作员的桥配置（它们对独立 `up.sh` / CLI 运行
 * 仍有意义，桥的 schema 保持不变）：
 *
 * - `machine.real`：Studio 没有 VR 仿真视图，3D 预览读的是真机 `vr_arm`；而且
 *   `false` 仍会拉起 follow_server、占住机械臂串口，"只跑仿真、不碰机械臂"不成立。
 * - `machine.viewer`：Studio 开始遥操固定传 `viewer=none`（自带 3D 预览），只对独立启动生效。
 * - `machine.hand`：Studio 只支持 LiteGrip 夹爪，没有灵巧手状态与控制。
 * - `follow.mode` / `follow.ctrl_mode` / `follow.serial` / `follow.can`：Studio 的臂连接、
 *   设备租约和「臂映射」卡都按 USB 串口 + stm32 设计；映射记录优先于 `follow.serial`，
 *   sdk/CAN 主机控制律与映射卡不兼容，控制律切换还需要 follow.yaml 的配合增益。
 * - `bridge.status_hz`：Studio 的通知已节流，3D 姿态来自 `vr_arm`（100Hz）而非桥快照。
 *
 * 临时在上位机侧过滤；后续由桥把这些键标成 hidden / locked（上游 issue）后可删掉。
 */
const STUDIO_HIDDEN_CONFIG_PATHS = new Set([
  'machine.real',
  'machine.viewer',
  'machine.hand',
  'follow.mode',
  'follow.ctrl_mode',
  'follow.serial',
  'follow.can',
  'bridge.status_hz',
])
const JOINT_LABELS = ['J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7']
const RAD2DEG = 180 / Math.PI
const DEG2RAD = Math.PI / 180

/** 软限位（弧度）换算成度并向内取两位小数；范围显示与校验用同一组值。 */
function softLimitsDeg(limits: JointLimits[] | null): { min: number; max: number }[] | null {
  if (!limits) return null
  return limits.map(({ min, max }) => ({
    min: Math.ceil(min * RAD2DEG * 100) / 100,
    max: Math.floor(max * RAD2DEG * 100) / 100,
  }))
}

function rangeText(range: { min: number; max: number }): string {
  const lo = fmtNum(range.min, 2)
  const hi = fmtNum(range.max, 2)
  return Math.abs(range.min + range.max) < 0.01 ? `±${hi}°` : `${lo}° ~ ${hi}°`
}

type TeleopInfo = Pick<
  VrLinkSnapshot,
  | 'teleopMount'
  | 'teleopPendingMount'
  | 'teleopHomeKey'
  | 'teleopTcpOffset'
  | 'teleopQHome'
  | 'teleopSingleQHome'
>

function isVectorPath(path: string): boolean {
  return path === TCP_OFFSET_PATH || path === HOME_SIDE_PATH || path === HOME_UPRIGHT_PATH
}

/** schema 里的向量值是桥落盘的 JSON 字符串（或空串）；解析不出定长数值就当没给。 */
function parseVector(value: unknown, length: number): number[] | null {
  if (typeof value !== 'string' && !Array.isArray(value)) return null
  let raw: unknown = value
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    try {
      raw = JSON.parse(text)
    } catch {
      raw = text.replace(/,/g, ' ').split(/\s+/).filter(Boolean)
    }
  }
  if (!Array.isArray(raw) || raw.length !== length) return null
  const numbers = raw.map((item) => (typeof item === 'boolean' ? NaN : Number(item)))
  return numbers.every(Number.isFinite) ? numbers : null
}

function parseFinite(text: string): number | null {
  const value = text.trim()
  if (!value) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function fmtNum(n: number, decimals: number): string {
  return String(parseFloat(n.toFixed(decimals)))
}

function mountTextOf(
  t: (key: string, options?: Record<string, unknown>) => string,
  mount: string,
): string {
  return mount ? t(`config.option.machine.mount.${mount}`, { defaultValue: mount }) : ''
}

export function VrConfigDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('vr')
  const v = useBridgeConfig()
  const snap = useSyncExternalStore(vrLink.subscribe, () => vrLink.snapshot)
  const teleop: TeleopInfo = {
    teleopMount: snap.teleopMount,
    teleopPendingMount: snap.teleopPendingMount,
    teleopHomeKey: snap.teleopHomeKey,
    teleopTcpOffset: snap.teleopTcpOffset,
    teleopQHome: snap.teleopQHome,
    teleopSingleQHome: snap.teleopSingleQHome,
  }
  const [invalid, setInvalid] = useState<Record<string, string>>({})
  const [jointLimits, setJointLimits] = useState<JointLimits[] | null>(null)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    armClient
      .getJointParams()
      .then((raw) => {
        if (cancelled) return
        const normalized = normalizeLimits(raw)
        if (normalized) setJointLimits(normalized)
      })
      .catch(() => {
        // 手动臂未连接时读不到限位：范围与预校验留空，由桥侧拒绝超限值。
      })
    return () => {
      cancelled = true
    }
  }, [open])
  const homeLimitsDeg = useMemo(() => softLimitsDeg(jointLimits), [jointLimits])
  const validateHomePose = useCallback(
    (numbers: number[]) => {
      for (let i = 0; i < numbers.length; i++) {
        const lim = homeLimitsDeg?.[i]
        const degrees = numbers[i] * RAD2DEG
        if (lim && (degrees < lim.min - 1e-9 || degrees > lim.max + 1e-9)) {
          return t('config.homeOutOfLimits', {
            joint: i + 1,
            value: fmtNum(degrees, 2),
            min: fmtNum(lim.min, 2),
            max: fmtNum(lim.max, 2),
          })
        }
      }
      return null
    },
    [homeLimitsDeg, t],
  )
  // 限位异步读回：提交前按当前限位复检已改的 home 位姿，刚到的限位不会放行超限草稿。
  const homeLimitErrors = useMemo(() => {
    const out: Record<string, string> = {}
    for (const row of v.rows) {
      if (row.path !== HOME_SIDE_PATH && row.path !== HOME_UPRIGHT_PATH) continue
      if (!row.dirty) continue
      const numbers = parseVector(row.draft, 7)
      if (!numbers) continue
      const problem = validateHomePose(numbers)
      if (problem) out[row.path] = problem
    }
    return out
  }, [v.rows, validateHomePose])
  const setValidity = useCallback((path: string, message: string | null) => {
    setInvalid((prev) => {
      if (message === null) {
        if (!(path in prev)) return prev
        const next = { ...prev }
        delete next[path]
        return next
      }
      return prev[path] === message ? prev : { ...prev, [path]: message }
    })
  }, [])
  const hasInvalid =
    Object.keys(invalid).length > 0 || Object.keys(homeLimitErrors).length > 0
  // 只显示**能改且对 Studio 有意义**的项。只读的、以及上面的隐藏清单都不出现。
  const sections = groupBySection(
    v.rows.filter((row) => row.writable && !STUDIO_HIDDEN_CONFIG_PATHS.has(row.path)),
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[44rem]" data-testid="vr-config-dialog">
        <DialogHeader>
          <DialogTitle className="text-lg">{t('config.title')}</DialogTitle>
        </DialogHeader>

        <div className="flex max-h-[32rem] flex-col gap-3 overflow-y-auto pr-1">
          {v.rows.length === 0 ? (
            <div className="text-[0.9375rem] text-muted-foreground">
              {v.loading ? t('config.loading') : t('config.unavailable')}
            </div>
          ) : (
            sections.map(([section, rows]) => (
              <div key={section} className="flex flex-col gap-2">
                <div className="text-[0.875rem] font-medium tracking-wide text-muted-foreground">
                  {t(`config.section.${section}`, { defaultValue: section })}
                </div>
                {rows.map((row) => (
                  <ConfigRow
                    key={row.path}
                    row={row}
                    teleop={teleop}
                    homeLimitsDeg={homeLimitsDeg}
                    validateHomePose={validateHomePose}
                    disabled={!v.canEdit || !row.writable}
                    onChange={(next) => v.set(row.path, next)}
                    onRevert={() => {
                      setValidity(row.path, null)
                      v.revert(row.path)
                    }}
                    onReset={() => {
                      setValidity(row.path, null)
                      v.reset(row.path)
                    }}
                    onValidity={setValidity}
                  />
                ))}
              </div>
            ))
          )}

          {v.error ? (
            <div className="flex items-start gap-1.5 rounded-[0.625rem] border border-danger-line bg-danger-soft px-2.5 py-2 text-[0.875rem] leading-relaxed text-danger">
              <TriangleAlert className="mt-px size-4 flex-none" />
              {/* 桥拒绝的原话（"不从页面上改"、取值不认、链路忙…），不翻译 */}
              <span>{v.error}</span>
            </div>
          ) : null}

          {v.saved !== null ? (
            <div className="text-[0.875rem] text-muted-foreground">
              {v.saved.length === 0
                ? t('config.savedNothing')
                : t('config.saved', { keys: v.saved.join('、') })}
            </div>
          ) : null}

          {v.pendingRestart.length > 0 ? (
            <div
              data-testid="vr-config-pending-restart"
              className="rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2 text-[0.875rem] leading-relaxed text-warn"
            >
              <div>{t('config.pendingRestart', { keys: v.pendingRestart.join('、') })}</div>
              <div className="mt-1 font-mono text-[0.875rem]">
                {t('config.restartHint', {
                  command: 'systemctl --user restart litearm-vr-bridge',
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 truncate font-mono text-[0.875rem] text-muted-foreground">
            {v.overridesFile ? t('config.livesAt', { path: v.overridesFile }) : ''}
          </div>
          <div className="flex flex-none items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="rounded-[0.5rem] text-[0.875rem]"
              disabled={!v.canEdit || v.loading}
              onClick={v.refresh}
            >
              {t('config.refresh')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="rounded-[0.5rem] text-[0.875rem]"
              disabled={!v.canEdit || v.saving || hasInvalid || !v.rows.some((row) => row.dirty)}
              onClick={v.save}
            >
              {v.saving ? t('config.saving') : t('config.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function groupBySection(rows: BridgeConfigRow[]): Array<[string, BridgeConfigRow[]]> {
  const out = new Map<string, BridgeConfigRow[]>()
  for (const row of rows) {
    const bucket = out.get(row.section)
    if (bucket) bucket.push(row)
    else out.set(row.section, [row])
  }
  return [...out.entries()]
}

/** 这一项叫什么（给人看的）。查不到就退回键名 —— 桥新增的键照样能改。 */
function labelOf(
  t: (key: string, options?: Record<string, unknown>) => string,
  row: BridgeConfigRow,
): string {
  return t(`config.label.${row.path}`, { defaultValue: row.key })
}

/** 这一项的值是谁定的 —— 页面上最要紧的一件事（页面改过的压过配置文件）。 */
function sourceLabelKey(source: string): string {
  if (source === 'override') return 'config.sourceOverride'
  if (source === 'config') return 'config.sourceConfig'
  return 'config.sourceDefault'
}

type ValidityReporter = (path: string, message: string | null) => void

function ConfigRow({
  row,
  teleop,
  homeLimitsDeg,
  validateHomePose,
  disabled,
  onChange,
  onRevert,
  onReset,
  onValidity,
}: {
  row: BridgeConfigRow
  teleop: TeleopInfo
  homeLimitsDeg: { min: number; max: number }[] | null
  validateHomePose: (numbers: number[]) => string | null
  disabled: boolean
  onChange: (value: unknown) => void
  onRevert: () => void
  onReset: () => void
  onValidity: ValidityReporter
}) {
  const { t } = useTranslation('vr')
  return (
    <div
      className="flex flex-col gap-1.5 rounded-[0.625rem] border border-line-soft px-3 py-2.5"
      data-testid={`config-row-${row.path}`}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="text-[0.9375rem] font-medium text-foreground">{labelOf(t, row)}</span>
        </div>
        <div className="flex flex-none items-center gap-2">
          {row.apply === 'restart' ? (
            <span className="text-[0.875rem] text-warn">{t('config.needsRestart')}</span>
          ) : null}
          <span className="text-[0.875rem] text-muted-foreground">
            {t(sourceLabelKey(row.source))}
          </span>
        </div>
      </div>

      <Control
        row={row}
        teleop={teleop}
        homeLimitsDeg={homeLimitsDeg}
        validateHomePose={validateHomePose}
        disabled={disabled}
        onChange={onChange}
        onValidity={onValidity}
      />

      {row.doc && !isVectorPath(row.path) ? (
        <div className="text-[0.875rem] leading-relaxed text-muted-foreground">{row.doc}</div>
      ) : null}

      {row.pending_restart ? (
        <div className="text-[0.875rem] text-warn">{t('config.pendingThis')}</div>
      ) : null}

      <div className="flex items-center gap-3">
        {row.dirty ? (
          <button
            type="button"
            className="text-[0.875rem] text-muted-foreground underline-offset-2 hover:underline"
            onClick={onRevert}
          >
            {t('config.revert')}
          </button>
        ) : null}
        {row.resetable ? (
          <button
            type="button"
            className="text-[0.875rem] text-muted-foreground underline-offset-2 hover:underline"
            disabled={disabled}
            onClick={onReset}
          >
            {t('config.reset')}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** 按桥说的 `kind` 选控件 —— 键名换了、增了，这里都不用改。 */
function Control({
  row,
  teleop,
  homeLimitsDeg,
  validateHomePose,
  disabled,
  onChange,
  onValidity,
}: {
  row: BridgeConfigRow
  teleop: TeleopInfo
  homeLimitsDeg: { min: number; max: number }[] | null
  validateHomePose: (numbers: number[]) => string | null
  disabled: boolean
  onChange: (value: unknown) => void
  onValidity: ValidityReporter
}) {
  const { t } = useTranslation('vr')

  if (row.path === TCP_OFFSET_PATH) {
    return (
      <VectorEditor
        row={row}
        labels={['x', 'y', 'z']}
        testPrefix={`vr-vec-${row.path}`}
        effective={parseVector(row.value, 3) ?? teleop.teleopTcpOffset}
        toTexts={(numbers) => numbers.map((n) => fmtNum(n, 4))}
        parseEdited={(texts, base, effective) => {
          // 没改的轴沿用当前生效的原值，别把显示用的四舍五入再写回桥
          const numbers = texts.map((text, i) =>
            effective && text === base[i] ? effective[i] : parseFinite(text),
          )
          return numbers.some((n) => n === null) ? null : (numbers as number[])
        }}
        invalidMessage={t('config.tcpInvalid')}
        hint={t('config.tcpHint')}
        disabled={disabled}
        onChange={onChange}
        onValidity={onValidity}
      />
    )
  }

  if (row.path === HOME_SIDE_PATH || row.path === HOME_UPRIGHT_PATH) {
    const side = row.path === HOME_SIDE_PATH
    const homeKey = side ? 'q_home' : 'single_q_home'
    const effective =
      parseVector(row.value, 7) ?? (side ? teleop.teleopQHome : teleop.teleopSingleQHome)
    const active = teleop.teleopHomeKey === homeKey
    const mount = mountTextOf(t, teleop.teleopMount)
    const pendingMount = mountTextOf(t, teleop.teleopPendingMount ?? '')
    const hint =
      active && mount
        ? t('config.homeHintActive', { key: homeKey, mount })
        : teleop.teleopHomeKey && !active
          ? t('config.homeHintInactive', { key: homeKey })
          : t('config.homeHint', { key: homeKey })
    return (
      <VectorEditor
        row={row}
        labels={JOINT_LABELS}
        testPrefix={`vr-vec-${row.path}`}
        effective={effective}
        toTexts={(numbers) => numbers.map((n) => fmtNum(n * RAD2DEG, 2))}
        parseEdited={(texts, base, effective) => {
          // 没改的关节沿用当前生效的原始弧度，别把显示的两位小数舍入回去
          const numbers = texts.map((text, i) => {
            if (effective && text === base[i]) return effective[i]
            const degrees = parseFinite(text)
            return degrees === null ? null : degrees * DEG2RAD
          })
          return numbers.some((n) => n === null) ? null : (numbers as number[])
        }}
        validate={validateHomePose}
        ranges={homeLimitsDeg ?? undefined}
        invalidMessage={t('config.homeInvalid')}
        hint={hint}
        disabled={disabled}
        onChange={onChange}
        onValidity={onValidity}
      >
        {teleop.teleopPendingMount && active ? (
          <div
            data-testid={`vr-home-pending-mount-${row.path}`}
            className="rounded-[0.625rem] border border-warn-line bg-warn-soft px-2.5 py-2 text-[0.875rem] leading-relaxed text-warn"
          >
            {t('config.homePendingMount', { current: mount, pending: pendingMount })}
          </div>
        ) : null}
      </VectorEditor>
    )
  }

  if (row.kind === 'bool') {
    const on = row.draft === true || String(row.draft) === 'true'
    // 两态的名字也给人话：写"开/关"对"真机"没有任何意义。
    // 认得的键在 i18n 里给一对词，认不得就退回 开/关。
    const words = t(`config.bool.${row.path}`, {
      returnObjects: true,
      defaultValue: [t('config.on'), t('config.off')],
    }) as unknown as string[]
    const [onWord, offWord] = Array.isArray(words) ? words : ['开', '关']
    return (
      <SegmentedControl
        ariaLabel={row.path}
        items={[
          {
            key: 'on',
            label: onWord,
            active: on,
            disabled,
            title: t('config.boolHint', { on: onWord, off: offWord }),
            onClick: () => onChange(true),
          },
          {
            key: 'off',
            label: offWord,
            active: !on,
            disabled,
            title: t('config.boolHint', { on: onWord, off: offWord }),
            onClick: () => onChange(false),
          },
        ]}
        containerStyle={SEGMENT.containerStyle}
        itemStyle={SEGMENT.itemStyle}
        activeItemStyle={SEGMENT.activeItemStyle}
      />
    )
  }

  if (row.kind === 'enum') {
    return (
      <Select
        value={String(row.draft ?? '')}
        onValueChange={(next) => onChange(next)}
        disabled={disabled}
      >
        <SelectTrigger
          className="h-9 w-full text-[0.9375rem]"
          data-testid={`config-select-${row.path}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {row.values.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`config.option.${row.path}.${option}`, { defaultValue: option })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  // text / int / manage：都退回手填 —— 桥按声明的类型收值，写错它会当场点名
  return (
    <Input
      value={String(row.draft ?? '')}
      disabled={disabled}
      placeholder={t('config.noValue')}
      className="h-9 w-full font-mono text-[0.9375rem]"
      data-testid={`config-input-${row.path}`}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

/**
 * 定长向量的结构化编辑器（TCP 偏置 / home 位姿）。
 *
 * 显示口径与提交口径不同（米制 / 度 → rad），所以没改过的输入直接沿用当前生效的
 * 原值，只把改过的那几格换算后提交。校验不过时给出明确错误并让弹窗的保存按钮禁用。
 */
function VectorEditor({
  row,
  labels,
  testPrefix,
  effective,
  toTexts,
  parseEdited,
  validate,
  ranges,
  invalidMessage,
  hint,
  disabled,
  onChange,
  onValidity,
  children,
}: {
  row: BridgeConfigRow
  labels: string[]
  testPrefix: string
  effective: number[] | null
  toTexts: (numbers: number[]) => string[]
  parseEdited: (texts: string[], base: string[], effective: number[] | null) => number[] | null
  /** 换算后的数值再做一次业务校验（如软限位）；返回错误文案或 null。 */
  validate?: (numbers: number[]) => string | null
  /** 每格显示的单位范围（与输入同口径，度）；同时作为 number input 的 min / max。 */
  ranges?: { min: number; max: number }[]
  invalidMessage: string
  hint: string
  disabled: boolean
  onChange: (value: unknown) => void
  onValidity: ValidityReporter
  children?: ReactNode
}) {
  const base = effective ? toTexts(effective) : labels.map(() => '')
  const baseKey = base.join('\u0000')
  const baseRef = useRef(base)
  baseRef.current = base
  const [texts, setTexts] = useState<string[]>(base)
  // 每次渲染按当前规则（含晚到的软限位）校验已改的格子，不做成一次性状态。
  const edited = texts.some((text, i) => text !== (base[i] ?? ''))
  const numbers = edited ? parseEdited(texts, base, effective) : null
  const error = !edited
    ? null
    : numbers === null
      ? invalidMessage
      : (validate?.(numbers) ?? null)
  // 首次挂载时 state 已经是 base，同步 effect 只在桥里的值或 dirty 真的变了时才跑：
  // 否则 async 加载出来的行在挂载 effect 落地前就被改动时（单测里 findBy* 看到 DOM
  // 就输入），刚输入的内容和校验错误会被这次多余的同步抹掉。
  const syncedRef = useRef({ baseKey, dirty: row.dirty })

  // 没有未保存改动时跟着桥的当前生效值走（保存 / 重置 / 快照刷新后回到最新值）
  useEffect(() => {
    const previous = syncedRef.current
    syncedRef.current = { baseKey, dirty: row.dirty }
    if (row.dirty) return
    if (previous.baseKey === baseKey && previous.dirty === row.dirty) return
    setTexts(baseRef.current)
    onValidity(row.path, null)
  }, [row.dirty, baseKey, onValidity, row.path])

  // 行被卸载（刷新后消失 / 弹窗关闭）时清掉它留下的校验错误，别把保存永远锁住
  useEffect(() => () => onValidity(row.path, null), [onValidity, row.path])

  useEffect(() => {
    onValidity(row.path, error)
  }, [error, onValidity, row.path])

  const change = (index: number, next: string) => {
    const nextTexts = texts.map((v, i) => (i === index ? next : v))
    setTexts(nextTexts)
    const nextNumbers = parseEdited(nextTexts, base, effective)
    if (nextNumbers === null) return
    if (validate?.(nextNumbers)) return
    onChange(JSON.stringify(nextNumbers))
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div
        className="grid gap-1.5"
        style={{ gridTemplateColumns: `repeat(${labels.length > 3 ? 4 : labels.length}, minmax(0, 1fr))` }}
      >
        {labels.map((label, i) => {
          const range = ranges?.[i]
          return (
            <label key={label} className="flex min-w-0 flex-col gap-0.5">
              <span className="font-mono text-[0.875rem] text-muted-foreground">{label}</span>
              <Input
                type="number"
                step="any"
                inputMode="decimal"
                min={range?.min}
                max={range?.max}
                value={texts[i] ?? ''}
                disabled={disabled}
                data-testid={`${testPrefix}-${label}`}
                className="h-9 w-full font-mono text-[0.9375rem]"
                onChange={(event) => change(i, event.target.value)}
              />
              {range ? (
                <span
                  data-testid={`${testPrefix}-range-${label}`}
                  className="font-mono text-[0.875rem] whitespace-nowrap text-muted-foreground/80"
                >
                  {rangeText(range)}
                </span>
              ) : null}
            </label>
          )
        })}
      </div>
      <div className="text-[0.875rem] leading-relaxed text-muted-foreground">{hint}</div>
      {children}
      {error ? (
        <div data-testid={`${testPrefix}-error`} className="text-[0.875rem] text-danger">
          {error}
        </div>
      ) : null}
    </div>
  )
}

/** 两态那两粒：与设置页同一套（这一页没有自己的设计语言，照抄才是对的）。 */
const SEGMENT = {
  containerStyle: {
    display: 'flex' as const,
    gap: '0.1875rem',
    background: 'var(--line-soft)',
    borderRadius: '0.5625rem',
    padding: '0.1875rem',
    alignSelf: 'flex-start' as const,
  },
  itemStyle: {
    padding: '0.25rem 0.75rem',
    borderRadius: '0.4375rem',
    fontSize: '0.875rem',
    color: 'var(--ink-subtle)',
    fontWeight: 500,
  },
  activeItemStyle: {
    background: 'var(--seg-active)',
    color: 'var(--ink)',
    fontWeight: 600,
  },
}
