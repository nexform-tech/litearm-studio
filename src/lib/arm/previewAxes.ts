/**
 * 3D 预览坐标系显示方式（基座 / 关节 / 关闭）的跨刷新记忆。
 *
 * 与 {@link ./metricsVisibility}、{@link ./metricSelection} 同一种 localStorage 约定；
 * 单独成文件是为了能直接测（含 localStorage 不可用的场景）。
 */
export type PreviewAxesView = 'base' | 'joint' | 'off'

export const PREVIEW_AXES_STORAGE_KEY = 'litearm-studio:preview-axes'

/** 没有存过或存的值不合法时默认显示基座坐标系。 */
export const DEFAULT_PREVIEW_AXES: PreviewAxesView = 'base'

const PREVIEW_AXES_VALUES: readonly PreviewAxesView[] = ['base', 'joint', 'off']

export function isPreviewAxesView(value: unknown): value is PreviewAxesView {
  return typeof value === 'string' && (PREVIEW_AXES_VALUES as readonly string[]).includes(value)
}

/** 读回上次的坐标系显示方式；没存过、值不合法或读不到 localStorage 时都是默认值。 */
export function readStoredPreviewAxes(): PreviewAxesView {
  try {
    const raw = window.localStorage.getItem(PREVIEW_AXES_STORAGE_KEY)
    return isPreviewAxesView(raw) ? raw : DEFAULT_PREVIEW_AXES
  } catch {
    return DEFAULT_PREVIEW_AXES
  }
}

export function storePreviewAxes(view: PreviewAxesView): void {
  if (!isPreviewAxesView(view)) return
  try {
    window.localStorage.setItem(PREVIEW_AXES_STORAGE_KEY, view)
  } catch {
    // 忽略写入失败（隐私模式/配额不足），仅本次生效
  }
}
