import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useArmConnection } from '@/lib/arm/useArmConnection'
import { exportFile } from '@/lib/export'
import { telemetryDb, type TelemetrySample, type TelemetrySession } from './telemetryDb'
import { telemetryRecorder } from './telemetryRecorder'
import { EMPTY_CSV_WIDTHS, mergeCsvWidths, telemetryCsvHeader, telemetryCsvRow } from './csv'
import { RETENTION_MAX_MB, RETENTION_MIN_MB } from './retentionSettings'
import { useTimeDisplay } from '@/lib/timeDisplay'

const SAMPLES_LIMIT = 200
const MAX_LIVE_SAMPLES = 500
const MAX_VIEW_SAMPLES = 2000
const AUTO_REFRESH_MS = 3000
const EXPORT_PAGE_SIZE = 5000

export function useTelemetryState() {
  const { t } = useTranslation(['logs'])
  const timeDisplay = useTimeDisplay().settings
  const { status: armStatus, conn } = useArmConnection()
  const [sessions, setSessions] = useState<TelemetrySession[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [session, setSession] = useState<TelemetrySession | null>(null)
  const [samples, setSamples] = useState<TelemetrySample[]>([])
  const [loading, setLoading] = useState(true)
  const [samplesLoading, setSamplesLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [pagedBack, setPagedBack] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [exporting, setExporting] = useState<number | null>(null)
  const [recorderStatus, setRecorderStatus] = useState(telemetryRecorder.getStatus())
  const [totalSamples, setTotalSamples] = useState(0)
  const [totalSessions, setTotalSessions] = useState(0)
  const [followLatest, setFollowLatest] = useState(true)
  const followLatestRef = useRef(true)
  const sessionsRef = useRef<TelemetrySession[]>([])
  const samplesRef = useRef<TelemetrySample[]>([])
  const newestTsRef = useRef<number | null>(null)

  useEffect(() => {
    sessionsRef.current = sessions
  }, [sessions])

  useEffect(() => {
    samplesRef.current = samples
  }, [samples])

  // 记录器开/停会话时立即刷新状态（否则等下一个 3s 周期）
  useEffect(
    () => telemetryRecorder.subscribe(() => setRecorderStatus(telemetryRecorder.getStatus())),
    [],
  )

  // 会话列表 + 累计统计：停留本页时每 3s 刷新
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    Promise.all([telemetryDb.listSessions(100), telemetryDb.totalSamples(), telemetryDb.totalSessions()])
      .then(([sess, totalS, totalN]) => {
        if (cancelled) return
        setSessions(sess)
        setTotalSamples(totalS)
        setTotalSessions(totalN)
        setRecorderStatus(telemetryRecorder.getStatus())
        // 默认选中最新会话；新会话出现时自动跟随（未手动选旧会话时）
        if (sess.length > 0) {
          const latestId = sess[0].id
          setSelectedId((prev) => {
            if (prev === null || prev === undefined) return latestId
            if (followLatestRef.current && latestId !== prev) return latestId
            return prev
          })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshTick])

  useEffect(() => {
    const timer = setInterval(() => setRefreshTick((n) => n + 1), AUTO_REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  // 切换会话时重置采样视图（清掉历史浏览状态、旧采样与最新时间戳）
  const prevSelectedRef = useRef<number | null>(null)
  useEffect(() => {
    if (selectedId !== prevSelectedRef.current) {
      prevSelectedRef.current = selectedId
      if (selectedId !== null) {
        setPagedBack(false)
        newestTsRef.current = null
        setSamples([])
        setSession(null)
        setHasMore(false)
      }
    }
  }, [selectedId])

  // 选中会话的采样：每 3s 刷新一次。
  // - 还没有任何采样（新会话刚建立/记录器刚启动）：整页重取最新 200 条，直到有数据；
  // - 已有采样：增量拉取比当前最新更新的数据拼到顶部；
  // - 翻到历史后暂停自动刷新，避免打扰浏览。
  useEffect(() => {
    if (selectedId === null || pagedBack) return
    const newest = newestTsRef.current
    let cancelled = false
    if (newest === null) {
      setSamplesLoading(true)
      Promise.all([telemetryDb.getSession(selectedId), telemetryDb.getSamples(selectedId, { limit: SAMPLES_LIMIT })])
        .then(([sess, items]) => {
          if (cancelled) return
          setSession(sess)
          setSamples(items)
          newestTsRef.current = items.length > 0 ? items[0].ts : null
          setHasMore(items.length >= SAMPLES_LIMIT)
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (!cancelled) setSamplesLoading(false)
        })
    } else {
      telemetryDb
        .getSamples(selectedId, { afterTs: newest, limit: 500 })
        .then((fresh) => {
          if (cancelled) return
          const existing = new Set(samplesRef.current.map((s) => s.id))
          const newItems = fresh.filter((s) => s.id !== undefined && !existing.has(s.id))
          if (newItems.length > 0) {
            setSamples((prev) => [...newItems, ...prev].slice(0, MAX_LIVE_SAMPLES))
            newestTsRef.current = Math.max(newestTsRef.current ?? 0, newItems[0].ts)
          }
        })
        .catch(() => {
          // 轮询失败静默跳过，下个周期重试
        })
    }
    return () => {
      cancelled = true
    }
  }, [refreshTick, selectedId, pagedBack])

  const selectSession = useCallback((id: number) => {
    setSelectedId(id)
    setPagedBack(false)
    setFollowLatest(id === sessionsRef.current[0]?.id)
  }, [])

  useEffect(() => {
    followLatestRef.current = followLatest
  }, [followLatest])

  const loadOlder = useCallback(() => {
    if (selectedId === null || samples.length === 0) return
    const oldest = samples[samples.length - 1].ts
    setSamplesLoading(true)
    telemetryDb
      .getSamples(selectedId, { limit: SAMPLES_LIMIT, beforeTs: oldest })
      .then((older) => {
        setSamples((prev) => {
          const merged = [...prev, ...older]
          // 数组顺序为「最新在前」：翻页浏览历史时保留已加载的最旧窗口，
          // 超过视图上限从头部（最新）裁掉，保证「加载更早数据」能持续前进。
          return merged.length > MAX_VIEW_SAMPLES ? merged.slice(-MAX_VIEW_SAMPLES) : merged
        })
        setHasMore(older.length >= SAMPLES_LIMIT)
        setPagedBack(true)
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSamplesLoading(false))
  }, [selectedId, samples])

  const refresh = useCallback(() => setRefreshTick((n) => n + 1), [])

  const exportSession = useCallback(async (id: number) => {
    setExporting(id)
    try {
      const sess = await telemetryDb.getSession(id)
      if (!sess) throw new Error(t('common:storage.sessionMissing'))
      // 分页流式读写：每页只保留一页对象与已序列化字符串，
      // 避免大会话一次性载入内存导致 WebView 卡死
      const step = (after?: { ts: number; id: number }) =>
        telemetryDb.getSamplesAsc(id, { limit: EXPORT_PAGE_SIZE, after })

      // ---- 第一遍：只量列宽，不写行 ------------------------------------------
      // ⚠ 表头要先写出去，而它的宽度得由**整段会话**说了算：断线 30s 内重连会延续同一个
      // 会话（见 telemetryRecorder），其间换过台架（7J → 1J）时，"按第一帧定宽"的表头
      // 会再次与后面的行错位 —— 那正是这次要修的东西。两遍都按页读，第一遍只记长度。
      let widths = EMPTY_CSV_WIDTHS
      let cursor: { ts: number; id: number } | undefined
      let last: { ts: number; id: number } | undefined
      for (;;) {
        const page = await step(cursor)
        if (page.length === 0) break
        for (const s of page) widths = mergeCsvWidths(widths, s)
        const tail = page[page.length - 1]
        cursor = { ts: tail.ts, id: tail.id as number }
        last = cursor
        if (page.length < EXPORT_PAGE_SIZE) break
      }

      // ---- 第二遍：写行 ------------------------------------------------------
      const parts: BlobPart[] = []
      if (last) {
        parts.push(`${telemetryCsvHeader(widths).join(',')}\n`)
        cursor = undefined
        for (;;) {
          const page = await step(cursor)
          if (page.length === 0) break
          parts.push(`${page.map((s) => telemetryCsvRow(s, widths, timeDisplay).join(',')).join('\n')}\n`)
          const tail = page[page.length - 1]
          cursor = { ts: tail.ts, id: tail.id as number }
          // 写到第一遍看到的最后一条为止：录制可能还在继续，没参与定宽的新样本
          // 不掺进来（掺进来就可能比表头宽）。
          if (cursor.ts === last.ts && cursor.id === last.id) break
          if (page.length < EXPORT_PAGE_SIZE) break
        }
      }
      const blob = new Blob(parts, { type: 'text/csv;charset=utf-8' })
      const outcome = await exportFile(blob, `telemetry-session-${id}.csv`)
      // 与日志页同一套说法: 存好了就说清路径 (桌面版的保存对话框不会替我们说),
      // 失败照实说, 取消则什么都不说。
      if (outcome.kind === 'saved') toast.success(t('logs:savedTo', { path: outcome.path }))
      else if (outcome.kind === 'failed') toast.error(t('logs:exportFailed', { message: outcome.detail }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(null)
    }
  }, [t, timeDisplay])

  const connected = armStatus === 'connected'

  return {
    connected,
    recording: recorderStatus.recording,
    port: recorderStatus.port || conn?.port || '',
    sampleHz: recorderStatus.sampleHz,
    retentionMb: recorderStatus.maxBytes / 1048576,
    retentionMinMb: RETENTION_MIN_MB,
    retentionMaxMb: RETENTION_MAX_MB,
    setRetentionMb: telemetryRecorder.setRetentionMb,
    sessionSamples: recorderStatus.samplesRecorded,
    lastSampleAt: recorderStatus.lastSampleAt,
    totalSamples,
    totalSessions,
    sessions,
    selectedId,
    session,
    samples,
    samplesLoading,
    loading,
    error,
    hasMore,
    exporting,
    selectSession,
    loadOlder,
    refresh,
    exportSession,
  }
}
