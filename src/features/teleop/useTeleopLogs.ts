import { useEffect, useState } from 'react'
import { logStore } from '@/lib/log/logStore'
import type { LogEntry } from '@/lib/log/schema'

/** 取最近 `limit` 条 `kind === 'teleop'` 的记录，最新在前。`entries` 是时间正序。 */
function selectTeleopLogs(entries: LogEntry[], limit: number): LogEntry[] {
  const out: LogEntry[] = []
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    if (entries[i].kind === 'teleop') out.push(entries[i])
  }
  return out
}

/** 条目没变时返回旧引用，避免 logStore 的状态帧通知触发无意义的重渲染。 */
function sameLogs(a: LogEntry[], b: LogEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 同构遥操页的最近日志：与日志页 (`/log`) 看的是同一份守护进程结构化日志，
 * 只筛出 `kind === 'teleop'`，按最新在前的顺序返回最近 `limit` 条。
 */
export function useTeleopLogs(limit = 50): LogEntry[] {
  const [logs, setLogs] = useState<LogEntry[]>(() =>
    selectTeleopLogs(logStore.getEntries(), limit),
  )

  useEffect(() => {
    let active = true
    const sync = () => {
      if (!active) return
      const next = selectTeleopLogs(logStore.getEntries(), limit)
      setLogs((prev) => (sameLogs(prev, next) ? prev : next))
    }
    sync()
    const unsubscribe = logStore.subscribe(sync)
    return () => {
      active = false
      unsubscribe()
    }
  }, [limit])

  // 实时流还没来记录时，用 IndexedDB 缓存先把历史补进来。
  useEffect(() => {
    void logStore.hydrate()
  }, [])

  return logs
}
