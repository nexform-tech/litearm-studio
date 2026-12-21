/**
 * 实时曲线面板的显隐（折叠/展开）。
 *
 * 操作员把曲线收起后，刷新或重启窗口不该又弹回来占掉左列高度；选择跨刷新记住，
 * 与 {@link ./metricSelection} 同一种 localStorage 约定。单独成文件是为了能直接测
 * （含 localStorage 不可用的场景）。
 */
export const METRICS_VISIBLE_STORAGE_KEY = 'litearm-studio:live-curve-visible'

/** 没有存过或存的值不合法时默认展开。 */
export const DEFAULT_METRICS_VISIBLE = true

/** 读回上次的显隐选择；没存过、值不合法或读不到 localStorage 时都是默认值。 */
export function readStoredMetricsVisible(): boolean {
  try {
    const raw = window.localStorage.getItem(METRICS_VISIBLE_STORAGE_KEY)
    if (raw === '1') return true
    if (raw === '0') return false
    return DEFAULT_METRICS_VISIBLE
  } catch {
    return DEFAULT_METRICS_VISIBLE
  }
}

export function storeMetricsVisible(visible: boolean): void {
  try {
    window.localStorage.setItem(METRICS_VISIBLE_STORAGE_KEY, visible ? '1' : '0')
  } catch {
    // 忽略写入失败（隐私模式/配额不足），仅本次生效
  }
}
