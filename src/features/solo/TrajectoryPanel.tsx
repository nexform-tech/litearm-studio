import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import {
  AlertTriangle,
  CheckCircle2,
  ListVideo,
  Pencil,
  Play,
  RefreshCw,
  Save,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  armClient,
  formatArmError,
  type DaemonErrorInfo,
  type TrajectoryReplayProgress,
} from '@/lib/arm'
import { useGripperConnection, useGripperState } from '@/lib/arm/useGripper'
import {
  addTrajectory,
  canAddTrajectory,
  DEFAULT_REPLAY_SPEED,
  estimatedReplayDurationMs,
  formatDuration,
  formatTimestamp,
  GRASP_FORCE_DEFAULT_N,
  GRASP_FORCE_MAX_N,
  GRASP_FORCE_MIN_N,
  loadTrajectories,
  loadTrajectoriesFromDaemon,
  newTrajectoryId,
  removeTrajectory,
  renameTrajectory,
  REPLAY_SPEED_OPTIONS,
  saveTrajectories,
  saveTrajectoriesToDaemon,
  sortTrajectoryEvents,
  trajectoryDurationMs,
  trajectoryEvents,
  type Trajectory,
  type TrajectoryEvent,
  type TrajectorySample,
} from './trajectory'

type NoticeTone = 'warn' | 'danger' | 'ok'

type NoticeState = {
  text: string
  tone: NoticeTone
}

const NOTICE_CLASS: Record<NoticeTone, string> = {
  warn: 'border-warn-line bg-warn-soft text-warn',
  danger: 'border-danger-line bg-danger-soft text-danger',
  ok: 'border-ok-line bg-ok-soft text-ok',
}

export type TrajectoryPanelProps = {
  /** 零重力拖动示教当前是否激活（回放需先退出、退出零重力时丢弃录制）。 */
  zeroGravity: boolean
  enabled: boolean
  connected: boolean
  /** Controller or drive fault: stops recording/replay and blocks starting them. */
  fault: boolean
  simMode: boolean
  /** 录制前若尚未进入零重力，自动进入零重力；成功返回 true，失败/不可用返回 false。 */
  onEnterZeroGravity: () => Promise<boolean>
  /** 回放真正开始/结束时通知父级，用于锁定其它运动入口。 */
  onReplayActiveChange?: (active: boolean) => void
}

/** 从 `CommandError` / daemon 结构化错误里取出 `DaemonErrorInfo`。 */
function extractDaemonInfo(err: unknown): DaemonErrorInfo | null {
  if (!err || typeof err !== 'object') return null
  const nested = (err as { err?: unknown }).err
  if (nested && typeof nested === 'object') return nested as DaemonErrorInfo
  if (typeof (err as { kind?: unknown }).kind === 'string') return err as DaemonErrorInfo
  return null
}

function replayStageLabel(stage: string, t: TFunction): string {
  switch (stage) {
    case 'approach':
      return t('trajectory.replayStage.approach')
    case 'stream':
      return t('trajectory.replayStage.stream')
    case 'gripper':
      return t('trajectory.replayStage.gripper')
    case 'hold':
      return t('trajectory.replayStage.hold')
    case 'precondition':
      return t('trajectory.replayStage.precondition')
    case 'stop':
      return t('trajectory.replayStage.stop')
    default:
      return stage
  }
}

function eventActionText(
  event: Pick<TrajectoryEvent, 'action' | 'forceN'>,
  t: TFunction,
  short = false,
): string {
  if (event.action === 'grasp') {
    const force = typeof event.forceN === 'number' && Number.isFinite(event.forceN)
      ? event.forceN
      : 0
    return short
      ? t('trajectory.eventGraspShort', { force })
      : t('trajectory.eventGrasp', { force })
  }
  return short ? t('trajectory.eventReleaseShort') : t('trajectory.eventRelease')
}

function eventChipText(event: TrajectoryEvent, t: TFunction): string {
  return t('trajectory.eventChip', {
    sample: event.sampleIndex + 1,
    action: eventActionText(event, t),
  })
}

function progressEventText(progress: TrajectoryReplayProgress, t: TFunction): string | null {
  if (progress.phase !== 'gripper' || progress.eventIndex == null || progress.eventTotal == null) {
    return null
  }
  const action = eventActionText(
    {
      action: progress.eventAction === 'grasp' ? 'grasp' : 'release',
      forceN: progress.eventForceN,
    },
    t,
  )
  return t('trajectory.replayEventProgress', {
    index: progress.eventIndex,
    total: progress.eventTotal,
    action,
  })
}

/** 从错误里提取可读文案：优先把结构化成因交给 `formatArmError` 翻译。 */
function errorMessage(err: unknown, info: DaemonErrorInfo | null): string {
  if (
    info &&
    (info.causeKind != null ||
      info.causeMsg != null ||
      info.causeCmd != null ||
      info.causeCode != null)
  ) {
    const causeMsg = info.causeMsg ?? ''
    if (typeof info.causeKind === 'string' && info.causeKind) {
      const formatted = formatArmError({
        kind: info.causeKind,
        msg: causeMsg,
        cmd: info.causeCmd,
        code: info.causeCode,
      }).trim()
      if (formatted && formatted !== '[object Object]') return formatted
    }
    if (causeMsg.trim()) return causeMsg.trim()
    const kind = typeof info.causeKind === 'string' ? info.causeKind.trim() : ''
    if (kind) return kind
  }
  // 外层 TrajectoryReplayError 的通用模板已在界面外层拼过，直接用它的原始消息。
  if (info?.kind === 'TrajectoryReplayError' && info.msg) return info.msg.trim()
  const formatted = formatArmError(err).trim()
  if (formatted) return formatted
  if (info?.msg) return info.msg.trim()
  if (err instanceof Error && err.message) return err.message.trim()
  return String(err ?? '').trim()
}

/** 回放失败 notice：结构化失败给出阶段/失败点序号/总数与成因，普通失败也保留实际消息。 */
function formatReplayFailure(err: unknown, t: TFunction): string {
  const info = extractDaemonInfo(err)
  const baseMessage = errorMessage(err, info) || t('common:transport.commandFailed')
  const message =
    info?.gripperStopped === true
      ? `${baseMessage}${t('trajectory.gripperEstoppedNote')}`
      : baseMessage
  const hasEvent = info != null && info.eventIndex != null && info.eventTotal != null
  const hasStructured =
    info != null &&
    (info.stage != null ||
      info.sampleIndex != null ||
      info.sampleTotal != null ||
      info.eventIndex != null ||
      info.eventTotal != null ||
      info.causeKind != null ||
      info.causeMsg != null ||
      info.causeCmd != null ||
      info.causeCode != null)
  if (!hasStructured || !info) {
    return t('trajectory.replayFailed', { message })
  }
  const stage = info.stage ? replayStageLabel(info.stage, t) : ''
  const hasSample = info.sampleIndex != null && info.sampleTotal != null
  if (hasEvent) {
    const action = eventActionText(
      {
        action: info.eventAction === 'grasp' ? 'grasp' : 'release',
        forceN: info.eventForceN,
      },
      t,
      true,
    )
    const params = {
      index: info.eventIndex as number,
      total: info.eventTotal as number,
      action,
      message,
    }
    if (stage && hasSample) {
      return t('trajectory.replayFailedEventDetailed', {
        ...params,
        stage,
        sample: info.sampleIndex,
        sampleTotal: info.sampleTotal,
      })
    }
    if (hasSample) {
      return t('trajectory.replayFailedEventAtSample', {
        ...params,
        sample: info.sampleIndex,
        sampleTotal: info.sampleTotal,
      })
    }
    if (stage) {
      return t('trajectory.replayFailedEventAtStage', { ...params, stage })
    }
    return t('trajectory.replayFailedEvent', params)
  }
  if (stage && hasSample) {
    return t('trajectory.replayFailedDetailed', {
      stage,
      index: info.sampleIndex,
      total: info.sampleTotal,
      message,
    })
  }
  if (hasSample) {
    return t('trajectory.replayFailedAtSample', {
      index: info.sampleIndex,
      total: info.sampleTotal,
      message,
    })
  }
  if (stage) {
    return t('trajectory.replayFailedAtStage', { stage, message })
  }
  return t('trajectory.replayFailed', { message })
}

/**
 * Drag-teach trajectory library: record joint angles/velocities with real timestamps,
 * entering zero gravity automatically when recording starts, save up to ten
 * trajectories, and stream them back through the daemon's `trajectory_replay` command
 * (100 Hz `joint_follow`).
 *
 * 回放不再逐点等待 `movej` 到位：整条带时间戳的采样一次交给 daemon，进度走
 * `trajectory_progress` 广播帧；停止走独立的 `trajectory_stop` 命令，确认前界面保持
 * 「停止中…」，失败时保留最后进度并把失败点/成因显示出来。
 */
export function TrajectoryPanel({
  zeroGravity,
  enabled,
  connected,
  fault,
  simMode,
  onEnterZeroGravity,
  onReplayActiveChange,
}: TrajectoryPanelProps) {
  const { t } = useTranslation('solo')
  const { available: gripperAvailable, status: gripperStatus } = useGripperConnection()
  const gripperState = useGripperState()
  const [library, setLibrary] = useState<Trajectory[]>(() => loadTrajectories())
  const [recording, setRecording] = useState(false)
  const [enteringZeroGravity, setEnteringZeroGravity] = useState(false)
  const [sampleCount, setSampleCount] = useState(0)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [recordingEvents, setRecordingEventsState] = useState<TrajectoryEvent[]>([])
  const [graspForceText, setGraspForceText] = useState(String(GRASP_FORCE_DEFAULT_N))
  const [pending, setPending] = useState<{
    samples: TrajectorySample[]
    name: string
    events: TrajectoryEvent[]
  } | null>(null)
  const [replayingId, setReplayingId] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const [progress, setProgress] = useState<TrajectoryReplayProgress | null>(null)
  const [replayFailed, setReplayFailed] = useState(false)
  const [progressName, setProgressName] = useState<string | null>(null)
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [replayTarget, setReplayTarget] = useState<Trajectory | null>(null)
  const [replaySpeed, setReplaySpeed] = useState<number>(DEFAULT_REPLAY_SPEED)
  const [renameTarget, setRenameTarget] = useState<{ id: string; draft: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Trajectory | null>(null)

  const recordingRef = useRef(false)
  const recordingEventsRef = useRef<TrajectoryEvent[]>([])
  const recordGenerationRef = useRef(0)
  const replayGenerationRef = useRef(0)
  const replayingRef = useRef<string | null>(null)
  const stoppingRef = useRef(false)
  const replayFailedRef = useRef(false)
  const mountedRef = useRef(true)
  const enteringZeroGravityRef = useRef(false)
  const enterZeroGravityGenRef = useRef(0)
  /** 本地轨迹库的修改代数：迟到的 daemon 首次读取不得覆盖之后发生的保存/改名/删除。 */
  const libraryVersionRef = useRef(0)
  /** 保存/改名/删除的持久化在途标志，防止连点重复提交。 */
  const persistBusyRef = useRef(false)
  const libraryRef = useRef(library)
  libraryRef.current = library

  // Latest props for async paths and unmount cleanup.
  const connectedRef = useRef(connected)
  connectedRef.current = connected
  const simModeRef = useRef(simMode)
  simModeRef.current = simMode
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const faultRef = useRef(fault)
  faultRef.current = fault
  const onReplayActiveChangeRef = useRef(onReplayActiveChange)
  onReplayActiveChangeRef.current = onReplayActiveChange

  const setRecordingEvents = useCallback((next: TrajectoryEvent[]) => {
    recordingEventsRef.current = next
    setRecordingEventsState(next)
  }, [])

  const cancelReplay = useCallback((tryStopArm = false) => {
    const wasActive = replayingRef.current !== null
    replayGenerationRef.current += 1
    replayingRef.current = null
    stoppingRef.current = false
    setReplayingId(null)
    setStopping(false)
    replayFailedRef.current = false
    setReplayFailed(false)
    setProgress(null)
    setProgressName(null)
    if (!wasActive) return
    onReplayActiveChangeRef.current?.(false)
    if (tryStopArm && connectedRef.current && !simModeRef.current) {
      void armClient.trajectoryStop().catch((err) => {
        console.warn('trajectory replay stop failed', err)
      })
    }
  }, [])

  // 首次挂载：先用 localStorage 同步渲染，再向本地 daemon 读权威轨迹库。
  // daemon 为空而本地有有效轨迹时迁移上传，避免旧用户升级后丢库；读不到就继续用本地缓存。
  useEffect(() => {
    const gen = libraryVersionRef.current
    const local = loadTrajectories()
    void (async () => {
      const daemon = await loadTrajectoriesFromDaemon()
      if (!mountedRef.current || libraryVersionRef.current !== gen) return
      if (daemon === null) return
      if (daemon.length === 0 && local.length > 0) {
        const uploaded = await saveTrajectoriesToDaemon(local)
        if (!mountedRef.current || libraryVersionRef.current !== gen) return
        if (uploaded) saveTrajectories(local)
        return
      }
      libraryVersionRef.current += 1
      setLibrary(daemon)
      saveTrajectories(daemon)
    })()
  }, [])

  // 作废在途的「自动进入零重力」：卸载 / 故障 / 断线 / 开始回放时调用，迟到的结果不再录制。
  const cancelEnteringZeroGravity = useCallback(() => {
    if (!enteringZeroGravityRef.current) return
    enteringZeroGravityRef.current = false
    enterZeroGravityGenRef.current += 1
    setEnteringZeroGravity(false)
  }, [])

  // 丢弃本轮录制: 作废在途 `trajectory_record` 应答并 best-effort 通知 daemon 收尾。
  const cancelRecording = useCallback((tryStopArm = true) => {
    const wasRecording = recordingRef.current
    recordGenerationRef.current += 1
    recordingRef.current = false
    setRecording(false)
    setSampleCount(0)
    setElapsedMs(0)
    setRecordingEvents([])
    if (!wasRecording) return false
    if (tryStopArm && connectedRef.current && !simModeRef.current) {
      void armClient.trajectoryRecordStop().catch((err) => {
        console.warn('trajectory record stop failed', err)
      })
    }
    return true
  }, [setRecordingEvents])

  // 录制进度帧来自 daemon (SDK 100Hz 状态帧); 不在录制中时忽略迟到帧。
  useEffect(() => {
    return armClient.onTrajectoryRecordProgress((p) => {
      if (!recordingRef.current) return
      setSampleCount(p.count)
      setElapsedMs(p.elapsedMs)
    })
  }, [])

  // Leaving zero gravity discards the current take instead of silently saving a
  // partial path; entering it cancels any replay (replay is not allowed in zero-g).
  useEffect(() => {
    if (zeroGravity) {
      if (replayingRef.current !== null) cancelReplay(true)
      return
    }
    if (cancelRecording(true)) {
      setNotice({ text: t('trajectory.dragEnded'), tone: 'warn' })
    }
  }, [zeroGravity, cancelReplay, cancelRecording, t])

  // A fault interrupts both recording and replay, and says so explicitly.
  useEffect(() => {
    if (!fault) return
    const wasReplaying = replayingRef.current !== null
    if (enteringZeroGravityRef.current) cancelEnteringZeroGravity()
    const wasRecording = cancelRecording(true)
    if (wasReplaying) cancelReplay(true)
    if (wasRecording || wasReplaying) {
      setNotice({ text: t('trajectory.faultStopped'), tone: 'danger' })
    }
  }, [fault, cancelEnteringZeroGravity, cancelReplay, cancelRecording, t])

  // Losing the arm or enabling state must stop both recording and replay.
  useEffect(() => {
    if (enabled && connected && !simMode) return
    if (enteringZeroGravityRef.current) cancelEnteringZeroGravity()
    if (replayingRef.current !== null) cancelReplay(true)
    if (cancelRecording(true)) {
      setNotice({ text: t('trajectory.recordingAborted'), tone: 'warn' })
    }
  }, [enabled, connected, simMode, cancelEnteringZeroGravity, cancelReplay, cancelRecording, t])

  // 进度帧：只在当前这一轮回放进行中更新；提前结束/自动取消后的迟到帧直接忽略。
  useEffect(() => {
    return armClient.onTrajectoryProgress((p) => {
      if (replayingRef.current === null) return
      setProgress(p)
    })
  }, [])

  // Unmounting cancels everything; in-flight replay/recording are stopped on the arm too.
  // 卸载时不能 setState，只做引用收尾和 best-effort 停止命令。
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const wasReplaying = replayingRef.current !== null
      const wasRecording = recordingRef.current
      replayGenerationRef.current += 1
      replayingRef.current = null
      stoppingRef.current = false
      recordGenerationRef.current += 1
      recordingRef.current = false
      enteringZeroGravityRef.current = false
      enterZeroGravityGenRef.current += 1
      if (wasReplaying && connectedRef.current && !simModeRef.current) {
        void armClient.trajectoryStop().catch((err) => {
          console.warn('trajectory replay stop failed', err)
        })
      }
      if (wasRecording && connectedRef.current && !simModeRef.current) {
        void armClient.trajectoryRecordStop().catch((err) => {
          console.warn('trajectory record stop failed', err)
        })
      }
    }
  }, [])

  const beginRecording = () => {
    if (replayingRef.current !== null) return
    const gen = recordGenerationRef.current + 1
    recordGenerationRef.current = gen
    recordingRef.current = true
    setRecording(true)
    setSampleCount(0)
    setElapsedMs(0)
    setRecordingEvents([])
    setPending(null)
    replayFailedRef.current = false
    setReplayFailed(false)
    setProgress(null)
    setProgressName(null)
    setNotice(null)
    // daemon 侧录制: 100Hz SDK 状态帧 + SDK 帧时间戳, 阻塞到停止后返回全部采样。
    void (async () => {
      try {
        const result = await armClient.trajectoryRecord()
        if (!mountedRef.current || recordGenerationRef.current !== gen) return
        recordingRef.current = false
        setRecording(false)
        if (result.samples.length < 2) {
          setSampleCount(0)
          setElapsedMs(0)
          setRecordingEvents([])
          setNotice({ text: t('trajectory.tooShort'), tone: 'warn' })
          return
        }
        const events = sortTrajectoryEvents(
          recordingEventsRef.current.filter((event) => event.sampleIndex < result.samples.length),
        )
        setSampleCount(result.samples.length)
        setElapsedMs(result.durationMs)
        setPending({
          samples: result.samples,
          name: t('trajectory.defaultName', { n: libraryRef.current.length + 1 }),
          events,
        })
        setRecordingEvents([])
        setNotice(null)
      } catch (err) {
        if (!mountedRef.current || recordGenerationRef.current !== gen) return
        recordingRef.current = false
        setRecording(false)
        setRecordingEvents([])
        const message =
          errorMessage(err, extractDaemonInfo(err)) || t('common:transport.commandFailed')
        setNotice({ text: message, tone: 'danger' })
      }
    })()
  }

  const startRecording = async () => {
    if (!enabled || !connected || simMode || fault) {
      setNotice({ text: t('trajectory.needEnabled'), tone: 'warn' })
      return
    }
    if (
      replayingRef.current !== null ||
      recordingRef.current ||
      enteringZeroGravityRef.current
    )
      return
    if (!zeroGravity) {
      const gen = enterZeroGravityGenRef.current + 1
      enterZeroGravityGenRef.current = gen
      enteringZeroGravityRef.current = true
      setEnteringZeroGravity(true)
      setNotice(null)
      let ok = false
      try {
        ok = await onEnterZeroGravity()
      } catch {
        ok = false
      }
      // 组件已卸载，或等待期间被故障/断线/回放/卸载作废：不开始录制。
      if (!mountedRef.current || enterZeroGravityGenRef.current !== gen) return
      enteringZeroGravityRef.current = false
      setEnteringZeroGravity(false)
      if (!ok) {
        setNotice({ text: t('trajectory.enterZeroGravityFailed'), tone: 'danger' })
        return
      }
      if (
        !enabledRef.current ||
        !connectedRef.current ||
        simModeRef.current ||
        faultRef.current ||
        replayingRef.current !== null
      ) {
        return
      }
    }
    beginRecording()
  }

  const stopRecording = () => {
    if (!recordingRef.current) return
    const gen = recordGenerationRef.current
    recordingRef.current = false
    setRecording(false)
    void armClient.trajectoryRecordStop().catch((err) => {
      if (!mountedRef.current || recordGenerationRef.current !== gen) return
      // 停止失败: daemon 侧录制可能仍在进行, 恢复界面状态并提示。
      recordingRef.current = true
      setRecording(true)
      const message =
        errorMessage(err, extractDaemonInfo(err)) || t('common:transport.commandFailed')
      setNotice({ text: message, tone: 'danger' })
    })
  }

  /** 先写本地 daemon（成功后再 best-effort 缓存 localStorage），失败则回退 localStorage。 */
  const persistTrajectories = async (next: Trajectory[]): Promise<boolean> => {
    libraryVersionRef.current += 1
    const savedToDaemon = await saveTrajectoriesToDaemon(next)
    if (savedToDaemon) {
      saveTrajectories(next)
      return true
    }
    return saveTrajectories(next)
  }

  const savePending = async () => {
    if (!pending || persistBusyRef.current) return
    if (!canAddTrajectory(library)) {
      setNotice({ text: t('trajectory.libraryFull'), tone: 'warn' })
      return
    }
    const name = pending.name.trim() || t('trajectory.defaultName', { n: library.length + 1 })
    const events = sortTrajectoryEvents(pending.events)
    const trajectory: Trajectory = {
      id: newTrajectoryId(),
      name,
      samples: pending.samples,
      createdAt: Date.now(),
      ...(events.length > 0 ? { events } : {}),
    }
    const next = addTrajectory(library, trajectory)
    persistBusyRef.current = true
    try {
      const persisted = await persistTrajectories(next)
      if (!mountedRef.current) return
      if (!persisted) {
        setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
        return
      }
      setLibrary(next)
      setPending(null)
      setNotice({ text: t('trajectory.saved'), tone: 'ok' })
    } finally {
      persistBusyRef.current = false
    }
  }

  const openRename = (trajectory: Trajectory) => {
    if (replayingRef.current !== null) return
    setRenameTarget({ id: trajectory.id, draft: trajectory.name })
  }

  const confirmRename = async () => {
    if (!renameTarget || persistBusyRef.current) return
    const name = renameTarget.draft.trim()
    if (!name) return
    const next = renameTrajectory(library, renameTarget.id, name)
    persistBusyRef.current = true
    try {
      const persisted = await persistTrajectories(next)
      if (!mountedRef.current) return
      if (!persisted) {
        setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
        setRenameTarget(null)
        return
      }
      setLibrary(next)
      setRenameTarget(null)
      setNotice(null)
    } finally {
      persistBusyRef.current = false
    }
  }

  const openDelete = (trajectory: Trajectory) => {
    if (replayingRef.current !== null) return
    setDeleteTarget(trajectory)
  }

  const confirmDelete = async () => {
    if (!deleteTarget || persistBusyRef.current) return
    const next = removeTrajectory(library, deleteTarget.id)
    persistBusyRef.current = true
    try {
      const persisted = await persistTrajectories(next)
      if (!mountedRef.current) return
      if (!persisted) {
        setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
        setDeleteTarget(null)
        return
      }
      setLibrary(next)
      setDeleteTarget(null)
      setNotice(null)
    } finally {
      persistBusyRef.current = false
    }
  }

  const stopReplay = async () => {
    if (replayingRef.current === null || stoppingRef.current) return
    const gen = replayGenerationRef.current
    stoppingRef.current = true
    setStopping(true)
    try {
      const result = await armClient.trajectoryStop()
      if (!mountedRef.current || replayGenerationRef.current !== gen) return
      // 回放已经先一步失败：保留失败进度与失败提示，只收掉停止中的按钮状态。
      if (replayFailedRef.current) {
        stoppingRef.current = false
        setStopping(false)
        return
      }
      // 停止已确认：允许清空界面，并让在途的 trajectoryReplay 应答按过期丢弃。
      replayGenerationRef.current += 1
      const wasActive = replayingRef.current !== null
      replayingRef.current = null
      stoppingRef.current = false
      replayFailedRef.current = false
      setReplayingId(null)
      setStopping(false)
      setProgress(null)
      setReplayFailed(false)
      setProgressName(null)
      setNotice({
        text: result.gripperStopped
          ? t('trajectory.stoppedGripperEstopped')
          : t('trajectory.stopped'),
        tone: 'ok',
      })
      if (wasActive) onReplayActiveChangeRef.current?.(false)
    } catch (err) {
      if (!mountedRef.current || replayGenerationRef.current !== gen) return
      stoppingRef.current = false
      setStopping(false)
      if (replayingRef.current === null) return
      const message =
        errorMessage(err, extractDaemonInfo(err)) || t('common:transport.commandFailed')
      setNotice({
        text: t('trajectory.stopFailed', { message }),
        tone: 'danger',
      })
    }
  }

  const gripperConnected = gripperStatus === 'connected'
  const gripperEnabled = gripperState?.enabled === true
  const gripperEstopped = gripperState?.state === 'stopped'
  const gripperFaulted =
    gripperState?.state === 'fault' ||
    (typeof gripperState?.errorCode === 'number' &&
      gripperState.errorCode !== 0 &&
      gripperState.errorCode !== 1)
  const gripperGate = gripperState?.gate ?? null
  const gripperBaseReady =
    gripperAvailable !== false &&
    gripperConnected &&
    gripperEnabled &&
    !gripperEstopped &&
    !gripperFaulted
  const gripperGateAllowsGrasp = gripperGate === 'READY'
  const gripperGateAllowsOpen = gripperGate === 'READY' || gripperGate === 'TEMPLATE'
  const gripperOpenReady = gripperBaseReady && gripperGateAllowsOpen
  const gripperGraspReady = gripperBaseReady && gripperGateAllowsGrasp
  const gripperEventReason = (() => {
    if (gripperAvailable === false) return t('trajectory.eventsUnsupported')
    if (!gripperConnected) return t('trajectory.eventsGripperDisconnected')
    if (gripperEstopped) return t('trajectory.eventsGripperEstopped')
    if (gripperFaulted) return t('trajectory.eventsGripperFault')
    if (!gripperEnabled) return t('trajectory.eventsGripperDisabled')
    if (!gripperGateAllowsOpen || !gripperGateAllowsGrasp) {
      return t('trajectory.eventsGripperCalibration')
    }
    return ''
  })()
  const parsedGraspForce = (() => {
    const trimmed = graspForceText.trim()
    if (!trimmed) return null
    const value = Number(trimmed)
    return Number.isFinite(value) ? value : null
  })()
  const graspForceValid =
    parsedGraspForce !== null &&
    parsedGraspForce >= GRASP_FORCE_MIN_N &&
    parsedGraspForce <= GRASP_FORCE_MAX_N
  const effectiveGraspForce = graspForceValid ? parsedGraspForce : GRASP_FORCE_DEFAULT_N
  const canMarkGrasp = recording && zeroGravity && gripperGraspReady && graspForceValid
  const canMarkRelease = recording && zeroGravity && gripperOpenReady
  const gripperUnavailable = gripperAvailable === false
  const gripperReasonText =
    gripperEventReason ||
    (!graspForceValid ? t('trajectory.eventsForceInvalid') : '')

  const markRecordingEvent = (action: 'grasp' | 'release') => {
    const sampleIndex = Math.max(0, sampleCount - 1)
    const event: TrajectoryEvent =
      action === 'grasp'
        ? { sampleIndex, action, forceN: effectiveGraspForce }
        : { sampleIndex, action }
    setRecordingEvents(sortTrajectoryEvents([...recordingEventsRef.current, event]))
  }

  const removeRecordingEvent = (index: number) => {
    setRecordingEvents(recordingEventsRef.current.filter((_, i) => i !== index))
  }

  const removePendingEvent = (index: number) => {
    setPending((current) =>
      current ? { ...current, events: current.events.filter((_, i) => i !== index) } : current,
    )
  }

  const requestReplay = (trajectory: Trajectory) => {
    if (zeroGravity) {
      setNotice({ text: t('trajectory.needExitZeroGravity'), tone: 'warn' })
      return
    }
    if (!enabled || !connected || simMode || fault) {
      setNotice({ text: t('trajectory.needEnabled'), tone: 'warn' })
      return
    }
    if (gripperUnavailable && trajectoryEvents(trajectory).length > 0) {
      setNotice({ text: t('trajectory.eventsUnsupported'), tone: 'warn' })
      return
    }
    if (recording || replayingRef.current !== null) return
    if (trajectory.samples.length < 2) return
    cancelEnteringZeroGravity()
    setReplaySpeed(DEFAULT_REPLAY_SPEED)
    setReplayTarget(trajectory)
  }

  const startReplay = async (trajectory: Trajectory, speed: number) => {
    cancelEnteringZeroGravity()
    const gen = replayGenerationRef.current + 1
    replayGenerationRef.current = gen
    replayingRef.current = trajectory.id
    stoppingRef.current = false
    setReplayingId(trajectory.id)
    setStopping(false)
    replayFailedRef.current = false
    setReplayFailed(false)
    setProgressName(trajectory.name)
    setNotice(null)

    const durationMs = trajectoryDurationMs(trajectory)
    setProgress({
      phase: 'approach',
      current: 1,
      total: trajectory.samples.length,
      elapsedMs: 0,
      durationMs,
    })
    onReplayActiveChangeRef.current?.(true)

    let failed = false
    let interrupted = false
    let interruptedGripperStopped = false
    try {
      const result = await armClient.trajectoryReplay(
        trajectory.samples,
        speed,
        trajectory.events,
      )
      if (replayGenerationRef.current !== gen) return
      interrupted = result.interrupted
      interruptedGripperStopped = result.gripperStopped === true
    } catch (err) {
      if (replayGenerationRef.current !== gen) return
      failed = true
      replayFailedRef.current = true
      // 保留最后一次进度，面板继续显示失败时的点数/时间。
      setReplayFailed(true)
      setNotice({ text: formatReplayFailure(err, t), tone: 'danger' })
    } finally {
      if (replayGenerationRef.current === gen) {
        replayingRef.current = null
        stoppingRef.current = false
        setReplayingId(null)
        setStopping(false)
        if (!failed) {
          replayFailedRef.current = false
          setProgress(null)
          setReplayFailed(false)
          setProgressName(null)
          if (interrupted) {
            setNotice({
              text: interruptedGripperStopped
                ? t('trajectory.stoppedGripperEstopped')
                : t('trajectory.stopped'),
              tone: 'ok',
            })
          }
        }
        onReplayActiveChangeRef.current?.(false)
      }
    }
  }

  const confirmReplay = () => {
    const trajectory = replayTarget
    setReplayTarget(null)
    if (!trajectory) return
    if (zeroGravity) {
      setNotice({ text: t('trajectory.needExitZeroGravity'), tone: 'warn' })
      return
    }
    if (!enabled || !connected || simMode || fault) {
      setNotice({ text: t('trajectory.needEnabled'), tone: 'warn' })
      return
    }
    if (gripperUnavailable && trajectoryEvents(trajectory).length > 0) {
      setNotice({ text: t('trajectory.eventsUnsupported'), tone: 'warn' })
      return
    }
    if (recording || replayingRef.current !== null) return
    void startReplay(trajectory, replaySpeed)
  }

  const replayingTrajectory =
    replayingId !== null ? library.find((item) => item.id === replayingId) ?? null : null
  const replayActive = replayingId !== null
  const armReady = enabled && connected && !simMode && !fault
  const showProgress = progress !== null && (replayingId !== null || replayFailed)
  const dialogRecordedMs = replayTarget ? trajectoryDurationMs(replayTarget) : 0
  const dialogEstimatedMs = estimatedReplayDurationMs(dialogRecordedMs, replaySpeed)

  return (
    <Card
      data-testid="trajectory-panel"
      className="flex min-h-[9rem] flex-1 flex-col gap-2 rounded-[0.875rem] px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b pb-2">
        <div className="flex items-center gap-1.5 text-[0.90625rem] font-semibold text-foreground">
          <ListVideo className="size-4 text-primary" />
          {t('trajectory.title')}
        </div>
        <span
          data-testid="trajectory-count"
          className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] font-medium text-muted-foreground"
        >
          {t('trajectory.count', { count: library.length })}
        </span>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {recording ? (
            <>
              <span
                data-testid="trajectory-recording-indicator"
                className="flex items-center gap-1.5 rounded-full border border-danger-line bg-danger-soft px-2 py-1 font-mono text-[0.6875rem] text-danger"
              >
                <span className="relative flex size-2 flex-none">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-danger opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-danger" />
                </span>
                {t('trajectory.recording', {
                  points: sampleCount,
                  time: formatDuration(elapsedMs),
                })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="trajectory-stop"
                onClick={stopRecording}
                className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem]"
              >
                <Square className="size-3.5" />
                {t('trajectory.stop')}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              data-testid="trajectory-record"
              onClick={() => void startRecording()}
              disabled={!armReady || replayActive || enteringZeroGravity}
              aria-busy={enteringZeroGravity ? true : undefined}
              title={
                enteringZeroGravity
                  ? t('trajectory.enteringZeroGravity')
                  : replayActive
                    ? t('trajectory.motionLocked')
                    : !armReady
                      ? t('trajectory.needEnabled')
                      : undefined
              }
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
            >
              {enteringZeroGravity ? (
                <RefreshCw className="size-3.5 animate-spin" />
              ) : (
                <Play className="size-3.5" />
              )}
              {enteringZeroGravity
                ? t('trajectory.enteringZeroGravity')
                : t('trajectory.record')}
            </Button>
          )}
        </div>
      </div>

      {recording ? (
        <div
          data-testid="trajectory-event-controls"
          className="flex flex-wrap items-center gap-1.5 rounded-[0.5625rem] border border-line-soft bg-muted/20 px-2.5 py-1.5 text-[0.71875rem]"
        >
          <span className="font-medium text-foreground">{t('trajectory.eventsTitle')}</span>
          <label
            htmlFor="trajectory-grasp-force"
            className="text-muted-foreground"
          >
            {t('trajectory.graspForce')}
          </label>
          <Input
            id="trajectory-grasp-force"
            data-testid="trajectory-grasp-force"
            type="number"
            min={GRASP_FORCE_MIN_N}
            max={GRASP_FORCE_MAX_N}
            step={0.5}
            value={graspForceText}
            disabled={!recording || !zeroGravity || !gripperGraspReady}
            aria-label={t('trajectory.graspForce')}
            onChange={(e) => setGraspForceText(e.target.value)}
            className="h-6 w-16 font-mono text-[0.75rem]"
          />
          <span className="font-mono text-muted-foreground">N</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="trajectory-mark-grasp"
            onClick={() => markRecordingEvent('grasp')}
            disabled={!canMarkGrasp}
            title={
              !canMarkGrasp
                ? !zeroGravity
                  ? t('trajectory.needExitZeroGravity')
                  : gripperEventReason ||
                    (!graspForceValid
                      ? t('trajectory.eventsForceInvalid')
                      : t('trajectory.needEnabled'))
                : undefined
            }
            className="h-auto cursor-pointer px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
          >
            {t('trajectory.markGrasp')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="trajectory-mark-release"
            onClick={() => markRecordingEvent('release')}
            disabled={!canMarkRelease}
            title={
              !canMarkRelease
                ? !zeroGravity
                  ? t('trajectory.needExitZeroGravity')
                  : gripperEventReason || t('trajectory.needEnabled')
                : undefined
            }
            className="h-auto cursor-pointer px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
          >
            {t('trajectory.markRelease')}
          </Button>
          {!gripperGraspReady || !gripperOpenReady || !graspForceValid ? (
            <span
              data-testid="trajectory-gripper-reason"
              className="min-w-0 basis-full text-[0.6875rem] leading-snug text-muted-foreground"
            >
              {gripperReasonText}
            </span>
          ) : null}
          {recordingEvents.length > 0 ? (
            <div
              data-testid="trajectory-recording-events"
              className="flex min-w-0 basis-full flex-wrap items-center gap-1"
            >
              {recordingEvents.map((event, eventIndex) => (
                <span
                  key={`${event.sampleIndex}-${event.action}-${eventIndex}`}
                  data-testid={`trajectory-recording-event-${eventIndex}`}
                  className="flex items-center gap-1 rounded-full border border-line-soft bg-muted/40 px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground"
                >
                  {eventChipText(event, t)}
                  <button
                    type="button"
                    aria-label={t('trajectory.removeEvent')}
                    data-testid={`trajectory-recording-event-remove-${eventIndex}`}
                    onClick={() => removeRecordingEvent(eventIndex)}
                    className="cursor-pointer rounded-full p-0.5 hover:bg-[var(--hover)] hover:text-foreground"
                  >
                    <X className="size-2.5" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {showProgress && progress ? (
        <div
          data-testid="trajectory-replay-panel"
          className={cn(
            'flex flex-col gap-1.5 rounded-[0.5625rem] border px-2.5 py-2 text-[0.71875rem]',
            replayFailed
              ? 'border-danger-line bg-danger-soft text-danger'
              : 'border-info-line bg-info-soft text-[var(--info)]',
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            {replayFailed ? (
              <AlertTriangle className="size-3.5 flex-none" />
            ) : (
              <span className="relative flex size-2 flex-none">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--info)] opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-[var(--info)]" />
              </span>
            )}
            <span className="font-medium">
              {replayFailed
                ? `${t('trajectory.replayFailedLabel')} · ${progress.current}/${progress.total}`
                : t('trajectory.replaying', {
                    current: progress.current,
                    total: progress.total,
                  })}
            </span>
            {stopping && !replayFailed ? (
              <span data-testid="trajectory-stopping" className="font-medium">
                {t('trajectory.stopping')}
              </span>
            ) : null}
            <span
              data-testid="trajectory-replay-phase"
              className="rounded-full border border-current/20 px-1.5 py-0.5 text-[0.625rem] opacity-80"
            >
              {replayStageLabel(progress.phase, t)}
            </span>
            {progressEventText(progress, t) ? (
              <span
                data-testid="trajectory-replay-event"
                className="rounded-full border border-current/20 px-1.5 py-0.5 text-[0.625rem] opacity-80"
              >
                {progressEventText(progress, t)}
              </span>
            ) : null}
            {(replayingTrajectory?.name ?? progressName) ? (
              <span className="min-w-0 truncate font-mono text-[0.6875rem] opacity-80">
                {replayingTrajectory?.name ?? progressName}
              </span>
            ) : null}
            <span
              data-testid="trajectory-replay-time"
              className="ml-auto flex-none font-mono text-[0.6875rem] opacity-80"
            >
              {formatDuration(progress.elapsedMs)} / {formatDuration(progress.durationMs)}
            </span>
          </div>
          <div
            role="progressbar"
            data-testid="trajectory-progress"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.current}
            aria-label={
              replayFailed
                ? t('trajectory.replayFailedLabel')
                : t('trajectory.replaying', {
                    current: progress.current,
                    total: progress.total,
                  })
            }
            className={cn(
              'h-1.5 w-full overflow-hidden rounded-full',
              replayFailed
                ? 'bg-[color-mix(in_oklch,var(--danger),transparent_82%)]'
                : 'bg-[color-mix(in_oklch,var(--info),transparent_82%)]',
            )}
          >
            <div
              className={cn(
                'h-full rounded-full transition-[width] duration-150',
                replayFailed ? 'bg-[var(--danger)]' : 'bg-[var(--info)]',
              )}
              style={{
                width: `${
                  progress.total > 0
                    ? Math.min(100, Math.max(0, (progress.current / progress.total) * 100))
                    : 0
                }%`,
              }}
            />
          </div>
        </div>
      ) : null}

      {pending ? (
        <div
          data-testid="trajectory-pending"
          className="flex flex-col gap-1.5 rounded-[0.5625rem] border border-line-soft bg-muted/20 px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[0.6875rem] text-muted-foreground">
              {t('trajectory.pending', {
                points: pending.samples.length,
                time: formatDuration(trajectoryDurationMs(pending.samples)),
              })}
            </span>
            <Input
              value={pending.name}
              data-testid="trajectory-name"
              aria-label={t('trajectory.name')}
              onChange={(e) => setPending((p) => (p ? { ...p, name: e.target.value } : p))}
              className="h-7 min-w-[8rem] flex-1 font-mono text-[0.75rem]"
            />
            <Button
              type="button"
              size="sm"
              data-testid="trajectory-save"
              onClick={savePending}
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem]"
            >
              <Save className="size-3.5" />
              {t('trajectory.save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setPending(null)}
              className="h-auto cursor-pointer px-2 py-1 text-[0.75rem] text-muted-foreground"
            >
              {t('trajectory.cancel')}
            </Button>
          </div>
          {pending.events.length > 0 ? (
            <div
              data-testid="trajectory-pending-events"
              className="flex flex-wrap items-center gap-1"
            >
              <span className="text-[0.6875rem] text-muted-foreground">
                {t('trajectory.pendingEvents', { count: pending.events.length })}
              </span>
              {pending.events.map((event, eventIndex) => (
                <span
                  key={`${event.sampleIndex}-${event.action}-${eventIndex}`}
                  data-testid={`trajectory-pending-event-${eventIndex}`}
                  className="flex items-center gap-1 rounded-full border border-line-soft bg-muted/40 px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground"
                >
                  {eventChipText(event, t)}
                  <button
                    type="button"
                    aria-label={t('trajectory.removeEvent')}
                    data-testid={`trajectory-pending-event-remove-${eventIndex}`}
                    onClick={() => removePendingEvent(eventIndex)}
                    className="cursor-pointer rounded-full p-0.5 hover:bg-[var(--hover)] hover:text-foreground"
                  >
                    <X className="size-2.5" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          data-testid="trajectory-notice"
          className={cn(
            'flex items-start gap-1.5 rounded-[0.5rem] border px-2 py-1.5 text-[0.71875rem] leading-snug',
            NOTICE_CLASS[notice.tone],
          )}
        >
          {notice.tone === 'ok' ? (
            <CheckCircle2 className="mt-px size-3.5 flex-none" />
          ) : (
            <AlertTriangle className="mt-px size-3.5 flex-none" />
          )}
          <span className="min-w-0 flex-1 break-words">{notice.text}</span>
        </div>
      ) : null}

      {library.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 rounded-[0.5625rem] border border-dashed border-line-soft bg-muted/10 px-3 py-4 text-center">
          <ListVideo className="size-5 text-muted-foreground opacity-60" />
          <div className="text-[0.75rem] font-medium text-muted-foreground">
            {t('trajectory.empty')}
          </div>
          <div className="text-[0.6875rem] leading-snug text-muted-foreground">
            {t('trajectory.emptyHint')}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col divide-y divide-line-soft overflow-y-auto rounded-[0.5625rem] border border-line-soft">
          {library.map((trajectory, index) => {
            const isReplaying = replayingId === trajectory.id
            const events = trajectoryEvents(trajectory)
            const needsMissingGripper = gripperUnavailable && events.length > 0
            const replayDisabled =
              !isReplaying &&
              (zeroGravity || !armReady || recording || replayActive || needsMissingGripper)
            const replayTitle = isReplaying
              ? stopping
                ? t('trajectory.stopping')
                : t('trajectory.stopReplay')
              : needsMissingGripper
                ? t('trajectory.eventsNeedGripperTitle')
                : zeroGravity
                  ? t('trajectory.needExitZeroGravity')
                  : !armReady
                    ? t('trajectory.needEnabled')
                    : t('trajectory.replay')
            return (
              <div
                key={trajectory.id}
                data-testid={`trajectory-row-${trajectory.id}`}
                className={cn(
                  'flex items-center gap-1.5 px-2 py-1.5 transition-colors',
                  isReplaying
                    ? 'bg-info-soft ring-1 ring-inset ring-[color:var(--info-line)]'
                    : 'hover:bg-[var(--hover)]',
                )}
              >
                <span className="w-6 flex-none font-mono text-[0.6875rem] font-semibold text-ink-strong">
                  #{index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate text-[0.78125rem] font-semibold text-ink-strong"
                    title={trajectory.name}
                  >
                    {trajectory.name}
                  </div>
                  <div className="truncate font-mono text-[0.625rem] text-muted-foreground">
                    {t('trajectory.meta', {
                      points: trajectory.samples.length,
                      time: formatDuration(trajectoryDurationMs(trajectory)),
                      date: formatTimestamp(trajectory.createdAt),
                    })}
                  </div>
                  {events.length > 0 ? (
                    <div
                      data-testid={`trajectory-events-${trajectory.id}`}
                      className="mt-0.5 flex flex-wrap gap-1"
                    >
                      {events.map((event, eventIndex) => (
                        <span
                          key={`${event.sampleIndex}-${event.action}-${eventIndex}`}
                          className="rounded-full border border-line-soft bg-muted/40 px-1.5 py-0.5 font-mono text-[0.6rem] text-muted-foreground"
                        >
                          {eventChipText(event, t)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="icon-sm"
                  variant={isReplaying ? 'destructive' : 'outline'}
                  aria-label={
                    isReplaying
                      ? stopping
                        ? t('trajectory.stopping')
                        : t('trajectory.stopReplay')
                      : t('trajectory.replay')
                  }
                  aria-busy={isReplaying && stopping ? true : undefined}
                  title={replayTitle}
                  onClick={() =>
                    isReplaying ? void stopReplay() : requestReplay(trajectory)
                  }
                  disabled={isReplaying ? stopping : replayDisabled}
                  className={cn(
                    'cursor-pointer disabled:cursor-not-allowed',
                    !isReplaying &&
                      'text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground',
                  )}
                >
                  {isReplaying ? (
                    <Square className="size-3.5" />
                  ) : (
                    <Play className="size-3.5" />
                  )}
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('trajectory.rename')}
                  title={t('trajectory.rename')}
                  onClick={() => openRename(trajectory)}
                  disabled={replayActive}
                  className="cursor-pointer border border-transparent text-muted-foreground hover:border-line-soft hover:bg-[var(--hover)] hover:text-foreground disabled:cursor-not-allowed"
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('trajectory.delete')}
                  title={t('trajectory.delete')}
                  onClick={() => openDelete(trajectory)}
                  disabled={replayActive}
                  className="cursor-pointer border border-transparent text-muted-foreground hover:border-line-soft hover:bg-[var(--hover)] hover:text-danger disabled:cursor-not-allowed"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            )
          })}
        </div>
      )}

      <Dialog
        open={replayTarget !== null}
        onOpenChange={(open) => {
          if (!open) setReplayTarget(null)
        }}
      >
        <DialogContent data-testid="trajectory-replay-dialog">
          <DialogHeader>
            <DialogTitle>{t('trajectory.replayConfirmTitle')}</DialogTitle>
            <DialogDescription>{t('trajectory.replayConfirmBody')}</DialogDescription>
          </DialogHeader>
          {replayTarget ? (
            <div className="rounded-[0.5625rem] border border-line-soft bg-muted/20 px-2.5 py-2">
              <div className="truncate text-[0.8125rem] font-semibold text-ink-strong">
                {replayTarget.name}
              </div>
              <div className="font-mono text-[0.6875rem] text-muted-foreground">
                {t('trajectory.meta', {
                  points: replayTarget.samples.length,
                  time: formatDuration(trajectoryDurationMs(replayTarget)),
                  date: formatTimestamp(replayTarget.createdAt),
                })}
              </div>
              {trajectoryEvents(replayTarget).length > 0 ? (
                <div
                  data-testid="trajectory-replay-events"
                  className="mt-1.5 flex flex-col gap-1 border-t border-line-soft pt-1.5"
                >
                  <div className="text-[0.6875rem] text-muted-foreground">
                    {t('trajectory.replayEventsHint', {
                      count: trajectoryEvents(replayTarget).length,
                    })}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {trajectoryEvents(replayTarget).map((event, eventIndex) => (
                      <span
                        key={`${event.sampleIndex}-${event.action}-${eventIndex}`}
                        className="rounded-full border border-line-soft bg-muted/40 px-1.5 py-0.5 font-mono text-[0.6rem] text-muted-foreground"
                      >
                        {eventChipText(event, t)}
                      </span>
                    ))}
                  </div>
                  {gripperUnavailable ? (
                    <div
                      data-testid="trajectory-replay-no-gripper"
                      className="text-[0.6875rem] leading-snug text-danger"
                    >
                      {t('trajectory.eventsUnsupported')}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <div className="text-[0.75rem] font-medium text-foreground">
              {t('trajectory.replaySpeed')}
            </div>
            <div
              data-testid="trajectory-replay-speed"
              role="radiogroup"
              aria-label={t('trajectory.replaySpeed')}
              className="grid grid-cols-4 gap-1.5"
            >
              {REPLAY_SPEED_OPTIONS.map((option) => {
                const selected = replaySpeed === option
                return (
                  <Button
                    key={option}
                    type="button"
                    size="sm"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`${option}×`}
                    data-testid={`trajectory-replay-speed-${option}`}
                    variant={selected ? 'default' : 'outline'}
                    onClick={() => setReplaySpeed(option)}
                    className="h-auto cursor-pointer px-2 py-1 font-mono text-[0.78125rem]"
                  >
                    {option}×
                  </Button>
                )
              })}
            </div>
            <div
              data-testid="trajectory-replay-estimate"
              className="font-mono text-[0.6875rem] text-muted-foreground"
            >
              {t('trajectory.replayEstimatedDuration', {
                time: formatDuration(dialogEstimatedMs),
              })}
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="trajectory-replay-cancel"
              onClick={() => setReplayTarget(null)}
            >
              {t('trajectory.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="trajectory-replay-confirm"
              onClick={confirmReplay}
              disabled={
                replayTarget !== null &&
                gripperUnavailable &&
                trajectoryEvents(replayTarget).length > 0
              }
              title={
                replayTarget !== null &&
                gripperUnavailable &&
                trajectoryEvents(replayTarget).length > 0
                  ? t('trajectory.eventsNeedGripperTitle')
                  : undefined
              }
              className="gap-1.5"
            >
              <Play className="size-3.5" />
              {t('trajectory.replayConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      >
        <DialogContent data-testid="trajectory-rename-dialog">
          <DialogHeader>
            <DialogTitle>{t('trajectory.renameTitle')}</DialogTitle>
            <DialogDescription>{t('trajectory.renamePrompt')}</DialogDescription>
          </DialogHeader>
          <Input
            value={renameTarget?.draft ?? ''}
            data-testid="trajectory-rename-input"
            aria-label={t('trajectory.name')}
            autoFocus
            onChange={(e) =>
              setRenameTarget((r) => (r ? { ...r, draft: e.target.value } : r))
            }
            onKeyDown={(e) => {
              if (e.key === 'Enter') void confirmRename()
            }}
            className="h-8 font-mono text-[0.8125rem]"
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="trajectory-rename-cancel"
              onClick={() => setRenameTarget(null)}
            >
              {t('trajectory.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="trajectory-rename-confirm"
              onClick={confirmRename}
              disabled={!renameTarget?.draft.trim()}
            >
              {t('trajectory.renameConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <DialogContent data-testid="trajectory-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('trajectory.deleteTitle')}</DialogTitle>
            <DialogDescription>
              {t('trajectory.deleteBody', { name: deleteTarget?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="trajectory-delete-cancel"
              onClick={() => setDeleteTarget(null)}
            >
              {t('trajectory.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="trajectory-delete-confirm"
              onClick={confirmDelete}
            >
              {t('trajectory.deleteConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
