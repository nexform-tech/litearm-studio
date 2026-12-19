import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { normalizeTimeZone } from '@/lib/timeDisplay'

const LIST_ID = 'litearm-time-zone-options'
const MAX_MATCHES = 80

/**
 * 时区选择器：输入框 + 可筛选的固定高度下拉列表（issue #290）。
 *
 * 为什么不用原生 `<datalist>`：它把 400 多个 IANA 时区原样铺出来，高度不受控、
 * 不能按拼音/城市名筛选，也不能用方向键确认。这里沿用项目的 `Input`，下面挂一个
 * `role="listbox"` 的滚动列表：输入即筛选（先匹配城市名开头），方向键移动、回车或
 * 点击选中；没输入时只列常用时区。
 */
export function TimeZoneCombobox({
  value,
  zones,
  common,
  onChange,
  onSelect,
  onEnterFree,
  ariaLabel,
  placeholder,
  testId,
}: {
  value: string
  zones: string[]
  common: string[]
  onChange: (value: string) => void
  /** 选中列表里的一项（立即生效）。 */
  onSelect: (zone: string) => void
  /** 列表里没有可选项时按回车 —— 交给外层按输入值校验并应用。 */
  onEnterFree: () => void
  ariaLabel: string
  placeholder: string
  testId?: string
}) {
  const { t } = useTranslation(['settings'])
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const matches = useMemo(() => {
    const query = value.trim().toLowerCase().replace(/_/g, ' ')
    if (!query) return common
    const starts: string[] = []
    const contains: string[] = []
    for (const zone of zones) {
      const name = zone.toLowerCase().replace(/_/g, ' ')
      const city = name.split('/').pop() ?? name
      if (city.startsWith(query) || name.startsWith(query)) starts.push(zone)
      else if (name.includes(query)) contains.push(zone)
    }
    const found = [...starts, ...contains]
    // 输入框里已经是一个完整合法的时区名（刚切到「指定时区」时预填的就是系统时区）：
    // 把它排第一（回车直接确认它），后面补上常用时区，方便直接换一个而不是先删光。
    const canonical = normalizeTimeZone(value)
    if (canonical) {
      const rest = common.filter((z) => z !== canonical && !found.includes(z))
      return [canonical, ...found.filter((z) => z !== canonical), ...rest].slice(0, MAX_MATCHES)
    }
    return found.slice(0, MAX_MATCHES)
  }, [value, zones, common])

  useEffect(() => {
    setActive(0)
  }, [value, open])

  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const select = (zone: string) => {
    onChange(zone)
    onSelect(zone)
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
      } else {
        setActive((i) => Math.min(matches.length - 1, i + 1))
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (open) setActive((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (open && matches[active]) select(matches[active])
      else if (open) onEnterFree()
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        setOpen(false)
      }
    } else if (e.key === 'Tab') {
      setOpen(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div ref={containerRef} className="relative w-[16rem]">
          <Input
            ref={inputRef}
            data-testid={testId}
            role="combobox"
            aria-label={ariaLabel}
            aria-expanded={open}
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-activedescendant={
              open && matches[active] ? `${LIST_ID}-${active}` : undefined
            }
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => {
              onChange(e.target.value)
              setOpen(true)
            }}
            onFocus={(e) => {
              setOpen(true)
              e.currentTarget.select()
            }}
            onClick={() => setOpen(true)}
            onBlur={(e) => {
              // 点列表项时 mousedown 被拦了，焦点仍在输入框里；真正离开才收起。
              if (!containerRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false)
            }}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            className="h-8 w-[16rem] pr-7 font-mono text-xs"
          />
          <button
            type="button"
            tabIndex={-1}
            aria-label={ariaLabel}
            onMouseDown={(e) => {
              e.preventDefault()
              // 输入框未聚焦时，focus() 会触发 onFocus 里的 setOpen(true)；
              // 同一事件里不能紧接着再取反，否则批处理后 true → false，第一次点击打不开。
              const wasFocused = document.activeElement === inputRef.current
              inputRef.current?.focus()
              setOpen(wasFocused ? !open : true)
            }}
            className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
          </button>
        </div>
      </PopoverAnchor>
      {/* 列表走 portal 挂到 body 上：Card 是 overflow-hidden，放在卡片里的绝对定位列表
          会被卡片裁掉。宽度与输入框对齐，高度由列表自己限在 max-h-60 内滚动。 */}
      <PopoverContent
        align="start"
        sideOffset={4}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => {
          if (containerRef.current?.contains(e.target as Node)) e.preventDefault()
        }}
        className="flex max-h-(--radix-popover-content-available-height) w-[16rem] flex-col overflow-hidden p-1"
      >
        <ul
          ref={listRef}
          id={LIST_ID}
          role="listbox"
          aria-label={ariaLabel}
          className="max-h-60 min-h-0 overflow-y-auto"
        >
          {matches.length === 0 ? (
            <li className="px-2 py-1.5 text-xs text-muted-foreground">
              {t('settings:display.noZoneMatch')}
            </li>
          ) : (
            matches.map((zone, i) => (
              <li
                key={zone}
                id={`${LIST_ID}-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => select(zone)}
                className={cn(
                  'cursor-pointer rounded-md px-2 py-1.5 font-mono text-xs',
                  i === active ? 'bg-accent text-accent-foreground' : 'text-foreground',
                )}
              >
                {zone}
              </li>
            ))
          )}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
