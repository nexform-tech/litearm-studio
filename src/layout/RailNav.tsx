import { NavLink } from 'react-router-dom'
import { Activity, CircleDot, Crosshair, Glasses, Languages, Moon, Send, Settings, SlidersHorizontal, Sun } from 'lucide-react'
import type { ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { useTheme } from '@/lib/theme'

const RAIL_ITEMS: {
  to: string
  navKey: 'control' | 'vr' | 'teleop' | 'tuning' | 'handeye' | 'log' | 'settings'
  icon: ComponentType<{ size?: number | string; color?: string }>
}[] = [
  { to: '/control', navKey: 'control', icon: CircleDot },
  { to: '/vr', navKey: 'vr', icon: Glasses },
  { to: '/teleop', navKey: 'teleop', icon: Send },
  { to: '/tuning', navKey: 'tuning', icon: SlidersHorizontal },
  { to: '/handeye', navKey: 'handeye', icon: Crosshair },
  { to: '/log', navKey: 'log', icon: Activity },
  { to: '/settings', navKey: 'settings', icon: Settings },
]

// 侧栏宽度（w-20）不动，只把菜单项撑到 4.5rem、字放大到 0.875rem —— 英文
// 「Settings」在原来的 3.75rem 里放不下更大的字，但 5rem 的栏宽还留得出余量。
const railItemClass = 'flex w-[4.5rem] flex-col items-center gap-1 rounded-[0.6875rem] py-[0.5625rem] no-underline transition-colors hover:bg-[#222c3a]'
const railLabelClass = 'text-center text-[0.875rem] leading-tight font-semibold whitespace-nowrap'

export function RailNav() {
  const { t, i18n } = useTranslation('nav')
  const { theme, toggleTheme } = useTheme()

  const toggleLanguage = () => {
    const nextLang = i18n.language.startsWith('en') ? 'zh' : 'en'
    i18n.changeLanguage(nextLang)
  }

  // 与语言按钮一致：图标/文字显示的是「点击后会切换到」的那一侧。
  const toDark = theme === 'light'
  const ThemeIcon = toDark ? Moon : Sun

  return (
    <div className="flex w-20 flex-none basis-20 flex-col items-center gap-1.5 bg-[#141b26] px-0 pt-3.5 pb-3">
      {/* 装饰性图标：它不链接到任何地方, 也不标注任何控件, 所以不进可访问名 ——
          否则读屏在中文界面里念出一句写死的英文 "Logo"。产品的名字由窗口标题
          (index.html 的 <title>) 承担。 */}
      <img src="/logo.svg" alt="" aria-hidden="true" className="mb-3 h-5 w-auto brightness-0 invert" />

      {RAIL_ITEMS.map((r) => {
        const Icon = r.icon
        return (
          <NavLink
            key={r.to}
            to={r.to}
            className={({ isActive }) => cn(railItemClass, isActive && 'bg-[#2a3444] hover:bg-[#2a3444]')}
          >
            {({ isActive }) => (
              <>
                <Icon size="1.25rem" color={isActive ? '#fff' : '#8b97a6'} />
                <div className={cn(railLabelClass, isActive ? 'text-white' : 'text-[#8b97a6]')}>
                  {t(r.navKey)}
                </div>
              </>
            )}
          </NavLink>
        )
      })}

      <div className="flex-1" />

      <button
        type="button"
        id="rail-theme-toggle"
        onClick={toggleTheme}
        title={toDark ? t('themeToDark') : t('themeToLight')}
        aria-label={toDark ? t('themeToDark') : t('themeToLight')}
        aria-pressed={theme === 'dark'}
        className={cn(railItemClass, 'cursor-pointer')}
      >
        <ThemeIcon size="1.25rem" color="#8b97a6" />
        <div className={cn(railLabelClass, 'text-[#8b97a6]')}>
          {toDark ? t('themeDarkLabel') : t('themeLightLabel')}
        </div>
      </button>

      <button
        type="button"
        onClick={toggleLanguage}
        title={i18n.language.startsWith('en') ? '切换为中文' : 'Switch to English'}
        className={cn(railItemClass, 'cursor-pointer')}
      >
        <Languages size="1.25rem" color="#8b97a6" />
        <div className={cn(railLabelClass, 'text-[#8b97a6]')}>
          {i18n.language.startsWith('en') ? 'EN' : '中文'}
        </div>
      </button>
    </div>
  )
}
