/**
 * 更新功能的浏览器侧客户端 —— 状态读取、检查、下载、取消与安装。
 *
 * 状态由 daemon 持有（见 `docs/OTA.md` 与 daemon 的 `updates.py`）；页面只读它。
 * 没有本地程序时（纯浏览器 / dev 服务器）这些请求会失败或拿到一页 HTML —— 那个
 * 时候返回 `null`，界面据此把更新区域整个藏起来，而不是把"连不上"当成更新错误。
 *
 * 所有动作都返回 `{state, error}`：daemon 在拒绝安装时仍会给出完整状态（包括
 * `applyError`），页面因此能一边显示原因，一边保留"重试下载/安装"的入口。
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

/** 下载进度；`percent` 由 daemon 算好，避免页面自己除零。 */
export type UpdateDownload = {
  received: number
  total: number
  percent: number
}

/** 安装前 daemon 重新读取的安全事实；页面用它提前画警告。 */
export type UpdateSafety = {
  motionInFlight: boolean
  firmwareRunning: boolean
  armEnabled: boolean
  gripperEnabled: boolean
  gripperHolding: boolean
  /** open/close/move 正在进行 —— 重启会切断动作, 与 holding 一样需要确认。 */
  gripperMoving: boolean
  targetWritable: boolean | null
}

/** 安装失败：`detail` 是给排障用的原文，`command` 是需要人工执行时的确切命令。 */
export type UpdateApplyError = {
  reason: string
  message: string
  detail: string | null
  command: string | null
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
  /** 只在 `downloading` 时非空。 */
  download: UpdateDownload | null
  /** 已下载并通过校验的产物；`ready` / `applying` 时非空。 */
  install: { path: string } | null
  /** 安装失败的原因；状态仍停在 `ready`，可以重试。 */
  applyError: UpdateApplyError | null
  /** 便携版所在目录可写；`.deb` 为 `null`。 */
  targetWritable: boolean | null
  /** `true` = 这个构建要求清单带有效签名。 */
  signatureRequired: boolean
  safety: UpdateSafety
}

/** 一次动作（下载/取消/安装）的应答：状态 + 顶层短码。 */
export type UpdateActionResult = {
  state: UpdateState | null
  error: string | null
}

/** 错误短码 → i18n 键。键是字面量，缺一个就会在界面上露键名，所以集中在这里。 */
const ERROR_KEYS: Record<string, string> = {
  offline: 'update:error.offline',
  'no-manifest': 'update:error.noManifest',
  'bad-manifest': 'update:error.badManifest',
  'bad-signature': 'update:error.badSignature',
  'signature-missing': 'update:error.signatureMissing',
  http: 'update:error.http',
  'rate-limited': 'update:error.rateLimited',
  tls: 'update:error.tls',
  'insecure-url': 'update:error.insecureUrl',
  'no-asset': 'update:error.noAsset',
  'bad-size': 'update:error.badSize',
  'checksum-mismatch': 'update:error.checksumMismatch',
  'not-ready': 'update:error.notReady',
  'not-writable': 'update:error.notWritable',
  'bad-download': 'update:error.badDownload',
  'bad-package': 'update:error.badPackage',
  'arm-busy': 'update:error.armBusy',
  'firmware-busy': 'update:error.firmwareBusy',
  'needs-confirmation': 'update:error.needsConfirmation',
  'auth-cancelled': 'update:error.authCancelled',
  'needs-privilege': 'update:error.needsPrivilege',
  'pkexec-error': 'update:error.pkexecError',
  'install-failed': 'update:error.installFailed',
  'restart-failed': 'update:error.restartFailed',
  'helper-failed': 'update:error.helperFailed',
  'replace-failed': 'update:error.replaceFailed',
  'bad-helper-config': 'update:error.badHelperConfig',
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

/** 动作应答读取：`ok` 可以是 false —— 我们要的是状态和原因，不是网关语义。 */
async function readAction(response: Response): Promise<UpdateActionResult> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { state: null, error: null }
  }
  if (payload === null || typeof payload !== 'object') {
    return { state: null, error: null }
  }
  const doc = payload as Record<string, unknown>
  return {
    state: typeof doc.status === 'string' ? doc as unknown as UpdateState : null,
    error: typeof doc.error === 'string' ? doc.error : null,
  }
}

async function postAction(path: string, body?: unknown): Promise<UpdateActionResult> {
  try {
    const init: RequestInit = { method: 'POST' }
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    return await readAction(await fetch(path, init))
  } catch {
    return { state: null, error: null }
  }
}

/** 开始下载并校验新版本。 */
export function requestUpdateDownload(): Promise<UpdateActionResult> {
  return postAction('/api/update/download')
}

/** 取消正在进行的下载；daemon 会删掉半成品。 */
export function requestUpdateCancel(): Promise<UpdateActionResult> {
  return postAction('/api/update/cancel')
}

/**
 * 安装并重启。
 *
 * `confirm` 是给 daemon 的**显式同意**：机械臂已使能或夹爪正夹着东西时，没有它
 * 请求会被拒绝（`needs-confirmation`）。页面必须在勾选对应警告后才传 `true`。
 */
export function requestUpdateApply(confirm: boolean): Promise<UpdateActionResult> {
  return postAction('/api/update/apply', { confirm })
}
