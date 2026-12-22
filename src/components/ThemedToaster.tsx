import { Toaster } from 'sonner'
import { useTheme } from '@/lib/theme'

/**
 * 应用级通知条：跟随当前主题，深色下不再是刺眼的白底卡片。
 *
 * 位置放右下角：右上角现在是顶栏的常驻状态/报警区，瞬时 toast 不该盖住它。
 */
export function ThemedToaster() {
  const { theme } = useTheme()
  return <Toaster richColors closeButton position="bottom-right" offset={16} theme={theme} />
}
