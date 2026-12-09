import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchUpdateState, requestUpdateCheck, type UpdateState } from './update'

/** 检查在跑时的轮询间隔。检查通常一秒内结束；这个值只在后台等结果时用。 */
export const UPDATE_POLL_MS = 1000

/** 手动"立即检查"最多等多久（轮询次数）。超过就停在当前状态，由用户再点一次。 */
const MANUAL_POLLS = 20

/**
 * 更新检查的状态钩子 —— 挂载时读一次，`checking` 期间轮询到出结果。
 *
 * **为什么轮询而不是 WebSocket**：更新状态不是设备状态，轮询本地 `/api/update`
 * 的开销可以忽略；而且这样不用往 `/ws` 的设备契约里加帧。检查本身在 daemon 的后台
 * 线程里跑，页面刷新不会把它打断。
 *
 * ⚠ **`dismissedVersion` 记住的是版本号，不是一次布尔**：操作员点"稍后"之后，同一
 *   版本不该在这个会话里反复冒出来；但下一次检查发现了**更新**的版本，提示要重新
 *   出现。用布尔就会把新版本也一起吞掉。
 */
export function useUpdateState() {
  const [state, setState] = useState<UpdateState | null>(null)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null)
  /**
   * 挂载代号。异步请求回来时如果代号变了（卸载、或 StrictMode 的第一次挂载被清掉），
   * 这次结果就丢掉 —— 否则会对着已经卸载的组件 setState，或者把上一轮的轮询续下去。
   */
  const generation = useRef(0)

  useEffect(() => {
    const gen = ++generation.current
    let timer: ReturnType<typeof setTimeout> | null = null

    const run = async () => {
      const next = await fetchUpdateState()
      if (generation.current !== gen) return
      setState(next)
      if (next?.status === 'checking') {
        timer = setTimeout(() => void run(), UPDATE_POLL_MS)
      }
    }

    void run()
    return () => {
      if (generation.current === gen) generation.current += 1
      if (timer) clearTimeout(timer)
    }
  }, [])

  const checkNow = useCallback(async () => {
    const gen = generation.current
    const started = await requestUpdateCheck()
    if (generation.current !== gen || started === null) return
    setState(started)
    if (started.status !== 'checking') return

    for (let i = 0; i < MANUAL_POLLS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, UPDATE_POLL_MS))
      if (generation.current !== gen) return
      const next = await fetchUpdateState()
      if (generation.current !== gen || next === null) return
      setState(next)
      if (next.status !== 'checking') return
    }
  }, [])

  const latestVersion = state?.latest?.version ?? null
  const visible = state?.status === 'available' && latestVersion !== null
    && latestVersion !== dismissedVersion

  const dismiss = useCallback(() => {
    setDismissedVersion(state?.latest?.version ?? null)
  }, [state?.latest?.version])

  return {
    state,
    checking: state?.status === 'checking',
    visible,
    dismiss,
    checkNow,
  }
}
