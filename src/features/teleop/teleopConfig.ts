/** 同构遥操页的表单配置 —— 持久化在浏览器 localStorage，与其它页面设置同一条路。 */

export type TeleopConfig = {
  leaderPort: string
  followerPort: string
  peer: string
  armId: string
  leaderChannel: string
  followerChannel: string
  gripperPeer: string
  gripId: string
  align: boolean
  torqueLimitNm: number
}

export const TELEOP_CONFIG_KEY = 'litearm_teleop_config'

export const DEFAULT_TELEOP_CONFIG: TeleopConfig = {
  leaderPort: '',
  followerPort: '',
  peer: '127.0.0.1',
  armId: 'armA',
  leaderChannel: '',
  followerChannel: '',
  gripperPeer: '127.0.0.1',
  gripId: 'gripA',
  align: true,
  torqueLimitNm: 0,
}

/** 浏览器里是否已经保存过一份遥操配置（用于判断要不要自动预填主/从端口）。 */
export function hasSavedTeleopConfig(): boolean {
  try {
    return localStorage.getItem(TELEOP_CONFIG_KEY) !== null
  } catch {
    return false
  }
}

export function loadTeleopConfig(): TeleopConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(TELEOP_CONFIG_KEY) ?? 'null') as Partial<TeleopConfig> | null
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_TELEOP_CONFIG }
    const str = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback)
    const torque = Number(raw.torqueLimitNm)
    return {
      leaderPort: str(raw.leaderPort, ''),
      followerPort: str(raw.followerPort, ''),
      peer: str(raw.peer, DEFAULT_TELEOP_CONFIG.peer),
      armId: str(raw.armId, DEFAULT_TELEOP_CONFIG.armId),
      leaderChannel: str(raw.leaderChannel, ''),
      followerChannel: str(raw.followerChannel, ''),
      gripperPeer: str(raw.gripperPeer, DEFAULT_TELEOP_CONFIG.gripperPeer),
      gripId: str(raw.gripId, DEFAULT_TELEOP_CONFIG.gripId),
      align: raw.align !== false,
      torqueLimitNm: Number.isFinite(torque) && torque >= 0 ? torque : 0,
    }
  } catch {
    return { ...DEFAULT_TELEOP_CONFIG }
  }
}

export function saveTeleopConfig(config: TeleopConfig): void {
  try {
    localStorage.setItem(TELEOP_CONFIG_KEY, JSON.stringify(config))
  } catch {
    /* localStorage unavailable or full — keep the in-memory value */
  }
}
