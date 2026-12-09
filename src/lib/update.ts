/**
 * 更新检查的浏览器侧客户端 —— `GET /api/update` 与 `POST /api/update/check`。
 *
 * 状态由 daemon 持有（见 `docs/OTA.md` 与 daemon 的 `updates.py`）；页面只读它。
 * 没有本地程序时（纯浏览器 / dev 服务器）这两个请求会失败或拿到一页 HTML —— 那个
 * 时候返回 `null`，界面据此把更新区域整个藏起来，而不是把"连不上"当成更新错误。
 *
 * 本阶段（P1）只有检查和提示：返回的状态里**没有**下载/安装动作，页面也不该画一个
 * 按下去只会失败的按钮。
 */

/** daemon 的状态机。P1 只会出现前五个；后四个是文档里为 P2/P3 预留的名字。 */
export type UpdateStatus =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'applying'
  | 'error'

/** 清单里最新版本的摘要；`notesUrl` 可能为空。 */
export type UpdateLatest = {
  version: string
  notesUrl: string | null
  size: number
  kind: string
  required: boolean
}

/** `/api/update` 的负载（去掉传输层的 `ok`）。 */
export type UpdateState = {
  enabled: boolean
  /** 禁用原因：`disabled` / `no-base-url` / `source` / `unsupported-version` /
   *  `unsupported-platform`；启用时为 `null`。 */
  reason: string | null
  current: string
  distribution: string
  platform: string | null
  status: UpdateStatus
  lastCheckedAt: string | null
  latest: UpdateLatest | null
  required: boolean
  error: { reason: string; message: string } | null
}

/** 错误短码 → i18n 键。键是字面量，缺一个就会在界面上露键名，所以集中在这里。 */
const ERROR_KEYS: Record<string, string> = {
  offline: 'update:error.offline',
  'no-manifest': 'update:error.noManifest',
  'bad-manifest': 'update:error.badManifest',
  http: 'update:error.http',
  'rate-limited': 'update:error.rateLimited',
  tls: 'update:error.tls',
  'insecure-url': 'update:error.insecureUrl',
  internal: 'update:error.internal',
}

/** 禁用原因 → i18n 键。 */
const DISABLED_KEYS: Record<string, string> = {
  disabled: 'update:disabledByFlag',
  'no-base-url': 'update:disabledNoBase',
  source: 'update:disabledSource',
  'unsupported-version': 'update:disabledVersion',
  'unsupported-platform': 'update:disabledPlatform',
}

export function updateErrorKey(reason: string): string {
  return ERROR_KEYS[reason] ?? 'update:error.unknown'
}

export function updateDisabledKey(reason: string | null): string {
  return DISABLED_KEYS[reason ?? ''] ?? 'update:disabled'
}

/** `21897752` → `20.9 MB`；不认识的值给一个破折号，不编数字。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 把一个应答读成状态；不是本地程序的应答（HTML / 缺 `ok`）返回 `null`。 */
async function readState(response: Response): Promise<UpdateState | null> {
  if (!response.ok) return null
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return null
  }
  if (payload === null || typeof payload !== 'object') return null
  const doc = payload as Record<string, unknown>
  if (doc.ok !== true || typeof doc.status !== 'string') return null
  return doc as unknown as UpdateState
}

/** 读一次当前状态。任何失败都返回 `null` —— 更新检查不该让页面报错。 */
export async function fetchUpdateState(): Promise<UpdateState | null> {
  try {
    return await readState(await fetch('/api/update', { cache: 'no-store' }))
  } catch {
    return null
  }
}

/** 请 daemon 立即检查一次。返回发起后的状态（通常是 `checking`）。 */
export async function requestUpdateCheck(): Promise<UpdateState | null> {
  try {
    return await readState(await fetch('/api/update/check', { method: 'POST' }))
  } catch {
    return null
  }
}
