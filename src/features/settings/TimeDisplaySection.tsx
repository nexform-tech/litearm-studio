import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/SegmentedControl'
import {
  commonTimeZones,
  formatDateTime,
  resolveTimeZone,
  setTimeDisplay,
  supportedTimeZones,
  systemTimeZone,
  timeZoneOffsetLabel,
  useTimeDisplay,
} from '@/lib/timeDisplay'
import { TimeZoneCombobox } from './TimeZoneCombobox'

const segmentContainerStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '0.1875rem',
  background: 'var(--line-soft)',
  borderRadius: '0.5625rem',
  padding: '0.1875rem',
  width: 'fit-content',
}
const segmentItemStyle: CSSProperties = {
  padding: '0.3125rem 0.875rem',
  borderRadius: '0.4375rem',
  fontSize: '0.75rem',
  color: 'var(--ink-subtle)',
  fontWeight: 500,
}
const segmentActiveStyle: CSSProperties = {
  background: 'var(--seg-active)',
  color: 'var(--ink)',
  fontWeight: 600,
  boxShadow: '0 0.0625rem 0.125rem rgba(16,24,40,.08)',
}

/**
 * 设置 → 显示：时间戳的时区与 12/24 小时制（issue #290）。
 *
 * 设置一改就落盘并通过 `useTimeDisplay` 的订阅立刻传到日志页、更新区和曲线图，
 * 不需要刷新页面。只影响显示与导出，不写控制器。
 */
export function TimeDisplaySection() {
  const { t, i18n } = useTranslation(['settings'])
  const { settings, invalidZone } = useTimeDisplay()
  const [now, setNow] = useState(() => Date.now())
  const [customMode, setCustomMode] = useState(settings.timeZone !== null)
  const [draft, setDraft] = useState(settings.timeZone ?? '')
  const zones = useMemo(() => supportedTimeZones(), [])
  const common = useMemo(() => commonTimeZones(), [])
  const systemZone = systemTimeZone()

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  // 时区从外部（或恢复默认）变成显式值时才同步草稿；`null` 不在这里切模式 ——
  // 否则操作员在「指定时区」里还没点「应用」，就会被这个 effect 弹回「跟随系统」。
  useEffect(() => {
    if (settings.timeZone !== null) {
      setCustomMode(true)
      setDraft(settings.timeZone)
    }
  }, [settings.timeZone])

  const zone = resolveTimeZone(settings)
  const currentTime = formatDateTime(now, settings, i18n.language)

  const chooseSystem = () => {
    setCustomMode(false)
    setDraft('')
    setTimeDisplay({ timeZone: null })
  }

  const chooseCustom = () => {
    setCustomMode(true)
    setDraft(settings.timeZone ?? systemZone)
  }

  const applyZoneValue = (raw: string) => {
    const next = raw.trim()
    if (!next) return
    const result = setTimeDisplay({ timeZone: next })
    if (result.invalidZone !== null) {
      // 设置模块已按验收要求回退到系统时区；选择也切回去，并保留提示说明原因。
      setCustomMode(false)
      setDraft('')
    } else {
      setDraft(result.settings.timeZone ?? '')
    }
  }

  const applyZone = () => applyZoneValue(draft)

  return (
    <Card className="flex flex-col gap-4 rounded-[0.875rem] p-5">
      <div>
        <h2 className="text-sm font-bold text-foreground">{t('settings:display.title')}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('settings:display.desc')}</p>
      </div>

      <div className="rounded-lg border border-line bg-muted/40 px-3 py-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-[0.6875rem] font-medium text-muted-foreground">
            {t('settings:display.currentTime')}
          </span>
          <span
            data-testid="display-current-time"
            className="font-mono text-sm font-semibold text-foreground"
          >
            {currentTime}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 text-[0.6875rem] text-muted-foreground">
          <span>
            {t('settings:display.timeZone')}:{' '}
            <span data-testid="display-zone" className="font-mono text-foreground">
              {zone}
            </span>
          </span>
          <span data-testid="display-zone-offset" className="font-mono">
            {timeZoneOffsetLabel(zone, now)}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-[0.8125rem] font-semibold text-foreground">
          {t('settings:display.timeZone')}
        </h3>
        <SegmentedControl
          ariaLabel={t('settings:display.timeZone')}
          items={[
            {
              key: 'system',
              label: t('settings:display.followSystemZone', { zone: systemZone }),
              active: !customMode,
              onClick: chooseSystem,
            },
            {
              key: 'custom',
              label: t('settings:display.customZone'),
              active: customMode,
              onClick: chooseCustom,
            },
          ]}
          containerStyle={segmentContainerStyle}
          itemStyle={segmentItemStyle}
          activeItemStyle={segmentActiveStyle}
        />
        {customMode ? (
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[0.6875rem] font-medium text-muted-foreground">
                {t('settings:display.zoneLabel')}
              </span>
              <TimeZoneCombobox
                testId="display-zone-input"
                value={draft}
                zones={zones}
                common={common}
                onChange={setDraft}
                onSelect={applyZoneValue}
                onEnterFree={applyZone}
                ariaLabel={t('settings:display.zoneLabel')}
                placeholder={t('settings:display.zonePlaceholder')}
              />
            </label>
            <Button
              data-testid="display-zone-apply"
              size="sm"
              disabled={draft.trim() === ''}
              onClick={applyZone}
            >
              {t('settings:display.apply')}
            </Button>
          </div>
        ) : null}
        {invalidZone !== null ? (
          <p
            data-testid="display-invalid-zone"
            className="text-[0.6875rem] leading-relaxed text-destructive"
          >
            {t('settings:display.invalidZone', { zone: invalidZone })}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 border-t border-line-soft pt-3.5">
        <h3 className="text-[0.8125rem] font-semibold text-foreground">
          {t('settings:display.hourFormat')}
        </h3>
        <SegmentedControl
          ariaLabel={t('settings:display.hourFormat')}
          items={[
            {
              key: '24',
              label: t('settings:display.hour24'),
              active: !settings.hour12,
              onClick: () => setTimeDisplay({ hour12: false }),
            },
            {
              key: '12',
              label: t('settings:display.hour12'),
              active: settings.hour12,
              onClick: () => setTimeDisplay({ hour12: true }),
            },
          ]}
          containerStyle={segmentContainerStyle}
          itemStyle={segmentItemStyle}
          activeItemStyle={segmentActiveStyle}
        />
      </div>
    </Card>
  )
}
