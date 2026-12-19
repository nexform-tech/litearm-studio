import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  formatClock,
  formatDateTime,
  resolveTimeZone,
  timeZoneOffsetLabel,
  useTimeDisplay,
} from '@/lib/timeDisplay'

/**
 * 顶栏右侧的当前时刻（issue #290）。
 *
 * 为什么要有：操作员在控制页上看到的时刻，要和日志、CSV / JSONL 导出里的时间
 * 是同一个基准 —— 尤其选了「指定时区」时，它和系统任务栏的时钟并不一样。
 * 选了自定义时区就在时间后面带上 UTC 偏移，免得和系统时钟混淆；完整日期、时区名
 * 与偏移放在悬停提示里。
 *
 * ⚠ 自己每秒 tick，而不是把 `now` 提到 TopBar 里：TopBar 还有连接状态与实时状态，
 * 没必要为了秒针每秒重渲染整条顶栏。
 */
export function TopBarClock() {
  const { t, i18n } = useTranslation(['common'])
  const { settings } = useTimeDisplay()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const zone = resolveTimeZone(settings)
  const clock = formatClock(now, settings, i18n.language)
  const full = formatDateTime(now, settings, i18n.language)
  const offset = timeZoneOffsetLabel(zone, now)
  const description = `${t('common:currentTime')}: ${full} · ${zone} (${offset})`

  return (
    <div
      data-testid="topbar-clock"
      role="timer"
      aria-label={description}
      title={description}
      className="flex flex-none items-baseline gap-1.5 whitespace-nowrap"
    >
      <span className="font-mono text-sm font-bold text-foreground">{clock}</span>
      {/* 跟随系统时不加后缀：那就和系统时钟一致，多一段反而占地方。 */}
      {settings.timeZone !== null ? (
        <span data-testid="topbar-clock-offset" className="font-mono text-[0.6875rem] text-muted-foreground">
          {offset}
        </span>
      ) : null}
    </div>
  )
}
