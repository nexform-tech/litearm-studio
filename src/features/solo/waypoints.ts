/**
 * 笛卡尔路点列表的存储。
 *
 * 当前工作列表（最多 32 个 `Pose6`）由本地 daemon 持久化到 `waypoints.json`
 * （与页面端口/origin 无关），浏览器 localStorage 只作后备与缓存 —— 与示教轨迹库
 * 同一套做法。
 */
import type { Pose6 } from '@/lib/arm'
import { DAEMON_STORE_TIMEOUT_MS, daemonStoreRequest } from '@/lib/daemonStore'

export const WAYPOINT_STORAGE_KEY = 'litearm_waypoints_v1'
/** 与固件 `CART_MAX_GOAL` 同口径。 */
export const MAX_WAYPOINTS = 32
export const WAYPOINT_STORE_URL = '/api/waypoints'
export const WAYPOINT_STORE_TIMEOUT_MS = DAEMON_STORE_TIMEOUT_MS

/** 六个值必须都是有限数：空串、NaN、Infinity 都不能进入运动指令。 */
export function isFinitePose(pose: unknown): pose is Pose6 {
  return (
    Array.isArray(pose) &&
    pose.length === 6 &&
    pose.every((v) => typeof v === 'number' && Number.isFinite(v))
  )
}

/** 校验并过滤任意来源（localStorage / daemon 应答）的路点列表，最多 32 个。 */
export function normalizeWaypointList(value: unknown): Pose6[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(isFinitePose)
    .slice(0, MAX_WAYPOINTS)
    .map((pose) => [...pose] as Pose6)
}

export function loadWaypoints(
  storage: Storage | undefined = globalThis.localStorage,
): Pose6[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(WAYPOINT_STORAGE_KEY)
    if (!raw) return []
    return normalizeWaypointList(JSON.parse(raw))
  } catch {
    return []
  }
}

export function saveWaypoints(
  waypoints: Pose6[],
  storage: Storage | undefined = globalThis.localStorage,
): boolean {
  if (!storage) return false
  try {
    storage.setItem(
      WAYPOINT_STORAGE_KEY,
      JSON.stringify(waypoints.slice(0, MAX_WAYPOINTS)),
    )
    return true
  } catch {
    return false
  }
}

/** 从本地 daemon 读取路点列表；不可用、非 2xx、坏应答或超时返回 `null`。 */
export function loadWaypointsFromDaemon(): Promise<Pose6[] | null> {
  return daemonStoreRequest(
    WAYPOINT_STORE_URL,
    { method: 'GET' },
    null,
    (body) => {
      if (!body || typeof body !== 'object') return null
      const r = body as Record<string, unknown>
      if (r.ok !== true || !Array.isArray(r.poses)) return null
      return normalizeWaypointList(r.poses)
    },
    WAYPOINT_STORE_TIMEOUT_MS,
  )
}

/** 把路点列表写入本地 daemon；仅当 HTTP 成功且应答 `ok === true` 时返回 true。 */
export function saveWaypointsToDaemon(waypoints: Pose6[]): Promise<boolean> {
  return daemonStoreRequest(
    WAYPOINT_STORE_URL,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poses: waypoints }),
    },
    false,
    (body) =>
      !!body && typeof body === 'object' && (body as Record<string, unknown>).ok === true,
    WAYPOINT_STORE_TIMEOUT_MS,
  )
}
