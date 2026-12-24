import { useTranslation } from 'react-i18next'
import { Card } from '@/components/ui/card'
import type { VrBridgeEvent } from './vrTypes'

const LEVEL_COLOR: Record<string, string> = {
  debug: 'var(--ink-faint)',
  info: 'var(--info)',
  warn: 'var(--warn)',
  danger: 'var(--danger)',
}

function clockOf(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 最近事件：桥推来的告警与动作回执（开始/停止跟随、进程起落、兜底……）。
 *
 * 新的在上，只显示最近一批；出状态变化时先看这里刚才发生了什么。
 */
export function VrEventsPanel({ events }: { events: VrBridgeEvent[] }) {
  const { t } = useTranslation('vr')
  const shown = events.slice(-10).reverse()

  return (
    <Card className="flex-none gap-2 rounded-[0.875rem] px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm font-semibold text-foreground">{t('events.title')}</div>
        <span className="font-mono text-xs text-muted-foreground">{shown.length}</span>
      </div>
      {shown.length === 0 ? (
        <div className="text-xs text-muted-foreground">{t('events.empty')}</div>
      ) : (
        <ol className="flex max-h-[12rem] flex-col gap-0.5 overflow-y-auto">
          {shown.map((event, index) => (
            <li
              key={`${event.id}-${event.ts}-${index}`}
              data-testid="event-row"
              className="flex items-start gap-2 rounded-[0.4375rem] px-1.5 py-1 odd:bg-muted/40"
            >
              <span
                className="mt-[0.3125rem] size-1.5 flex-none rounded-full"
                style={{ background: LEVEL_COLOR[event.level] ?? 'var(--ink-faint)' }}
              />
              <span className="flex-none font-mono text-xs text-ink-muted tabular-nums">
                {clockOf(event.ts)}
              </span>
              <span className="min-w-0 flex-1 text-xs leading-relaxed break-words text-foreground">
                {event.message}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  )
}
