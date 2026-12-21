import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchUpdateState,
  requestUpdateApply,
  requestUpdateCancel,
  requestUpdateCheck,
  requestUpdateDownload,
  type UpdateActionResult,
  type UpdateState,
} from './update'

/** 检查 / 下载 / 安装都在跑时的轮询间隔。 */
export const UPDATE_POLL_MS = 1000

/** 这些状态会自己往前走，页面必须继续问；其余状态等用户动作。 */
const ACTIVE_STATUSES = new Set(['checking', 'downloading', 'applying'])

/**
 * 更新功能的状态钩子 —— 挂载时读一次，处于活动状态时轮询到停下为止。
 *
 * **为什么轮询而不是 WebSocket**：更新状态不是设备状态，轮询本地 `/api/update`
 * 的开销可以忽略；而且这样不用往 `/ws` 的设备契约里加帧。检查、下载与安装本身都在
 * daemon 的后台线程里跑，页面刷新不会把它们打断。
 *
 * ⚠ **`dismissedVersion` 记住的是版本号，不是一次布尔**：操作员点"稍后"之后，同一
 *   版本不该在这个会话里反复冒出来；但下一次检查发现了**更新**的版本，提示要重新
 *   出现。用布尔就会把新版本也一起吞掉。
 *
 * ⚠ 动作（下载/取消/安装）的应答里已经带着最新状态，所以这里先落一次，再由轮询
 *   接着跟。失败时 `state.applyError` 由 daemon 写好；页面用它显示原因与重试入口。
 */
export function useUpdateState() {
  const [state, setState] = useState<UpdateState | null>(null)
  /**
   * 首次读取 `/api/update` 是否还在路上。
   *
   * ⚠ `state === null` 同时表示"还没读到"与"读失败（daemon 不可达）"；没有这个标志，
   *   页面会在挂载/切回页签时把 `null` 直接画成"连不上本地程序"（issue #313）。
   */
  const [loading, setLoading] = useState(true)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null)
  /**
   * 挂载代号。异步请求回来时如果代号变了（卸载、或 StrictMode 的第一次挂载被清掉），
   * 这次结果就丢掉 —— 否则会对着已经卸载的组件 setState。
   */
  const generation = useRef(0)

  useEffect(() => {
    const gen = ++generation.current
    let cancelled = false
    const settle = (next: UpdateState | null) => {
      if (cancelled || generation.current !== gen) return
      setState(next)
      setLoading(false)
    }
    void fetchUpdateState()
      .then(settle)
      // `fetchUpdateState` 自己吞掉失败并返回 `null`；这里再兜一层，保证异常也不会让
      // `loading` 永远停在 true。
      .catch(() => settle(null))
    return () => {
      cancelled = true
      if (generation.current === gen) generation.current += 1
    }
  }, [])

  // 活动状态每秒问一次；状态一离开活动集合，effect 就拆掉计时器。
  useEffect(() => {
    const status = state?.status
    if (!status || !ACTIVE_STATUSES.has(status)) return
    const gen = generation.current
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      timer = null
      const next = await fetchUpdateState()
      if (cancelled || generation.current !== gen) return
      if (next === null) {
        // daemon 暂时不可达（例如安装后正在重启）: 保留最后一次状态，继续等。
        timer = setTimeout(() => void tick(), UPDATE_POLL_MS)
        return
      }
      setState(next)
      if (ACTIVE_STATUSES.has(next.status)) {
        timer = setTimeout(() => void tick(), UPDATE_POLL_MS)
      }
    }

    timer = setTimeout(() => void tick(), UPDATE_POLL_MS)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [state?.status])

  const runAction = useCallback(
    async (action: () => Promise<UpdateActionResult>) => {
      const gen = generation.current
      const result = await action()
      if (generation.current !== gen) return result
      if (result.state !== null) setState(result.state)
      return result
    },
    [],
  )

  const checkNow = useCallback(async () => {
    const gen = generation.current
    const next = await requestUpdateCheck()
    if (generation.current === gen && next !== null) setState(next)
  }, [])

  const download = useCallback(async () => {
    const result = await runAction(requestUpdateDownload)
    return result.state !== null && result.error === null
  }, [runAction])

  const cancel = useCallback(async () => {
    const result = await runAction(requestUpdateCancel)
    return result.state !== null
  }, [runAction])

  /** 返回动作层短码（可能为 `null`）；状态里另有 `applyError` 供轮询读取。 */
  const apply = useCallback(async (confirm: boolean) => {
    const result = await runAction(() => requestUpdateApply(confirm))
    return result.error
  }, [runAction])

  const latestVersion = state?.latest?.version ?? null
  const visible = state?.status === 'available' && latestVersion !== null
    && latestVersion !== dismissedVersion
  const checking = state?.status === 'checking'
  const busy = checking || state?.status === 'downloading' || state?.status === 'applying'

  const dismiss = useCallback(() => {
    setDismissedVersion(state?.latest?.version ?? null)
  }, [state?.latest?.version])

  return {
    state,
    loading,
    checking,
    busy,
    visible,
    dismiss,
    checkNow,
    download,
    cancel,
    apply,
  }
}
