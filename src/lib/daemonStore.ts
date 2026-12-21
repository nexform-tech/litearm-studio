/**
 * 本地 daemon 的 JSON 存储接口（`/api/trajectories`、`/api/waypoints`）的公共请求逻辑。
 *
 * 纯浏览器 dev 环境没有这些接口，daemon 不可用、非 2xx、应答形状不对或超时都返回
 * 调用方给的 fallback，由调用方保留本地缓存。
 */

/** daemon 存储接口的兜底超时（毫秒）。 */
export const DAEMON_STORE_TIMEOUT_MS = 3_000

export function responseOk(res: Response): boolean {
  if (typeof res.ok === 'boolean') return res.ok
  return typeof res.status === 'number' && res.status >= 200 && res.status < 300
}

export async function daemonStoreRequest<T>(
  url: string,
  init: RequestInit,
  fallback: T,
  parse: (body: unknown) => T,
  timeoutMs: number = DAEMON_STORE_TIMEOUT_MS,
): Promise<T> {
  const doFetch = typeof fetch === 'function' ? fetch : null
  if (!doFetch) return fallback
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(fallback)
    }, timeoutMs)
  })
  const request = (async (): Promise<T> => {
    try {
      const res = await doFetch(url, {
        ...init,
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!responseOk(res)) return fallback
      return parse(await res.json())
    } catch {
      return fallback
    }
  })()
  try {
    return await Promise.race([request, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
