/**
 * 选一个**控制机上已经存在**的文件 —— 设置页"浏览…"按下之后发生的事。
 *
 * 谁读这个文件: 改标定导入的人, 以及要回答"为什么对话框是本地程序弹的"的人。
 *
 * **为什么不自己铺一个目录浏览器。** 标定文件的主机路径只有本机知道
 * (`gripper.import_calibration` 要的就是这个路径), 而页面跑在 pywebview 的 webview 里,
 * 自己列的目录既不可靠、也给不出一个稳当的选择 —— 与日志/遥测导出当初遇到的问题同源
 * (见 `lib/export.ts` 的说明)。所以这里和导出走同一条路: 把"问操作员"这件事交回本地
 * 程序 (`POST /api/pick-file`), 由它弹**原生打开对话框**, 我们只拿回一个路径。
 *
 * 没有本地程序时 (纯浏览器 / dev 服务器 / 无界面运行) 这条路走不通 —— 那种场景下本来
 * 也给不出主机路径, 于是如实回 `unavailable`, 由调用方去说。
 */

/** 一次选文件的结局。`unavailable` 不是失败, 是"这里没有本地程序能弹对话框"。 */
export type PickOutcome =
  | { kind: 'picked'; path: string }
  | { kind: 'cancelled' }
  | { kind: 'unavailable' }
  | { kind: 'failed'; detail: string }

/** 原生对话框的文件过滤器: 夹爪标定 `json` / HYY 辨识 `yaml` / 调参预设 `data`。 */
export type PickKind = 'json' | 'yaml' | 'data'

/** 调参页一次导入选中的文件: 本地窗口给的路径, 或浏览器读出的文件文本。 */
export type TuningPickOutcome =
  | { kind: 'path'; path: string }
  | { kind: 'content'; name: string; content: string }
  | { kind: 'cancelled' }
  | { kind: 'unavailable' }
  | { kind: 'failed'; detail: string }

const TUNING_ACCEPT: Record<'data' | 'yaml', string> = {
  data: '.yaml,.yml,.json',
  yaml: '.yaml,.yml',
}

/** 轨迹库导入用 JSON 过滤器。 */
const JSON_ACCEPT = '.json,application/json'

/** 浏览器自己的文件选择器 —— 没有本地窗口时的退路。 */
function chooseFileInBrowser(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.style.display = 'none'
    let settled = false
    let focusTimer: number | undefined
    const finish = (file: File | null) => {
      if (settled) return
      settled = true
      if (focusTimer !== undefined) window.clearTimeout(focusTimer)
      window.removeEventListener('focus', onFocus)
      input.remove()
      resolve(file)
    }
    // 个别浏览器取消时不发 `cancel`; 焦点回到页面且仍没有文件就按取消处理。
    const onFocus = () => {
      focusTimer = window.setTimeout(() => finish(input.files?.[0] ?? null), 500)
    }
    input.addEventListener('change', () => finish(input.files?.[0] ?? null))
    input.addEventListener('cancel', () => finish(null))
    window.addEventListener('focus', onFocus, { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

/**
 * 调参页选一份预设或 HYY 配置。
 *
 * 有本地窗口时走原生打开对话框、拿主机路径; 没有本地窗口 (纯浏览器 / `--no-open`)
 * 时退到浏览器自己的文件选择器, 读出文本交给 daemon 解析 —— 与导出在没有本地窗口时
 * 回退到浏览器下载同一条思路。
 */
async function pickWithBrowserFallback(
  kind: PickKind,
  accept: string,
): Promise<TuningPickOutcome> {
  const outcome = await pickFileThroughDaemon(undefined, kind)
  if (outcome.kind === 'picked') return { kind: 'path', path: outcome.path }
  if (outcome.kind === 'cancelled') return { kind: 'cancelled' }
  if (outcome.kind === 'failed') return { kind: 'failed', detail: outcome.detail }
  const file = await chooseFileInBrowser(accept)
  if (!file) return { kind: 'cancelled' }
  try {
    return { kind: 'content', name: file.name, content: await file.text() }
  } catch {
    return { kind: 'unavailable' }
  }
}

export function pickTuningFile(kind: 'data' | 'yaml'): Promise<TuningPickOutcome> {
  return pickWithBrowserFallback(kind, TUNING_ACCEPT[kind])
}

/** 选一份轨迹库导入 JSON —— 有本地窗口走原生对话框并返回主机路径，否则读浏览器选中文件的文本。 */
export function pickTrajectoryImportFile(): Promise<TuningPickOutcome> {
  return pickWithBrowserFallback('json', JSON_ACCEPT)
}

/**
 * 请本地程序弹原生打开对话框, 返回操作员挑中的路径。
 *
 * `initialDir` 是对话框从哪开始 (通常是当前所填路径的上级目录); 缺省由本地程序决定。
 * `kind` 决定对话框的文件过滤器 (缺省 `json`, 即夹爪标定文件)。
 */
export async function pickFileThroughDaemon(
  initialDir?: string,
  kind: PickKind = 'json',
): Promise<PickOutcome> {
  return pickThroughDaemon('/api/pick-file', initialDir, `&kind=${kind}`)
}

/**
 * 请本地程序弹原生"选目录"对话框 —— 手眼标定导入数据集目录时用 (`POST /api/pick-dir`)。
 */
export async function pickDirectoryThroughDaemon(initialDir?: string): Promise<PickOutcome> {
  return pickThroughDaemon('/api/pick-dir', initialDir)
}

async function pickThroughDaemon(
  endpoint: string,
  initialDir?: string,
  extraQuery = '',
): Promise<PickOutcome> {
  let response: Response
  try {
    response = await fetch(
      `${endpoint}?dir=${encodeURIComponent(initialDir ?? '')}${extraQuery}`,
      { method: 'POST' },
    )
  } catch {
    // 连不上本地程序 —— 纯浏览器运行, 不是错误。
    return { kind: 'unavailable' }
  }
  // 不是本地程序在答话 (开发服务器/静态站返回了 HTML) 时 `json()` 会抛, 同样按"没有
  // 本地程序"处理。
  const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!payload) {
    // 非 JSON 的 4xx/5xx 是本地程序出错（例如对话框过滤器抛异常），不能当成"没有
    // 本地程序"静默回退 —— 嵌入式窗口里浏览器文件选择器根本不会弹出来。
    return response.ok ? { kind: 'unavailable' } : { kind: 'failed', detail: `HTTP ${response.status}` }
  }
  if (payload.ok === false && typeof payload.error === 'string') {
    const detail = typeof payload.detail === 'string' && payload.detail ? payload.detail : payload.error
    return { kind: 'failed', detail }
  }
  if (payload.ok !== true) return { kind: 'unavailable' }
  if (payload.picked === true && typeof payload.path === 'string') {
    return { kind: 'picked', path: payload.path }
  }
  // `no-window` (无界面运行) 与"别的形状"一样: 这里没有对话框可弹。
  if (payload.reason === 'no-window') return { kind: 'unavailable' }
  // 剩下的 `cancelled` 与未知 reason 都按"操作员没选"处理: 什么都不做。
  return { kind: 'cancelled' }
}
