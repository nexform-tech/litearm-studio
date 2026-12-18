import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  CheckCircle2,
  ListVideo,
  Pencil,
  Play,
  Save,
  Square,
  Trash2,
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
import { armClient, isMotionSuperseded } from '@/lib/arm'
import {
  addTrajectory,
  buildReplaySchedule,
  canAddTrajectory,
  downsampleTrajectory,
  formatDuration,
  formatTimestamp,
  loadTrajectories,
  newTrajectoryId,
  RECORD_INTERVAL_MS,
  removeTrajectory,
  renameTrajectory,
  saveTrajectories,
  type Trajectory,
} from './trajectory'

/** How often the schedule wait checks the cancel flag (ms). */
const REPLAY_POLL_MS = 25

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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
  /** Zero-gravity drag teaching is active; recording is only allowed then. */
  zeroGravity: boolean
  enabled: boolean
  connected: boolean
  /** Controller or drive fault: stops recording/replay and blocks starting them. */
  fault: boolean
  simMode: boolean
  /** Global speed percentage, used as the replay cap (capped at 50%). */
  speed: number
}

/**
 * Drag-teach trajectory library: record joint angles while the arm is in zero gravity,
 * save up to ten simplified trajectories, and replay them through the existing movej
 * takeover path. The component owns no arm session of its own; it only subscribes to
 * the shared state stream and calls the shared client.
 *
 * Replay is strictly sequential: the SDK serializes positive motion, so the next point
 * is only sent after the previous movej settles. Taught pacing is preserved with a
 * cancellable wait until each point's scheduled offset.
 */
export function TrajectoryPanel({
  zeroGravity,
  enabled,
  connected,
  fault,
  simMode,
  speed,
}: TrajectoryPanelProps) {
  const { t } = useTranslation('solo')
  const [library, setLibrary] = useState<Trajectory[]>(() => loadTrajectories())
  const [recording, setRecording] = useState(false)
  const [pointCount, setPointCount] = useState(0)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [pending, setPending] = useState<{
    points: number[][]
    durationMs: number
    name: string
  } | null>(null)
  const [replayingId, setReplayingId] = useState<string | null>(null)
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null)
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [replayTarget, setReplayTarget] = useState<Trajectory | null>(null)
  const [renameTarget, setRenameTarget] = useState<{ id: string; draft: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Trajectory | null>(null)

  const samplesRef = useRef<number[][]>([])
  const startedAtRef = useRef(0)
  const lastSampleRef = useRef(0)
  const recordingRef = useRef(false)
  const cancelReplayRef = useRef(false)
  const replayGenerationRef = useRef(0)
  const replayingRef = useRef<string | null>(null)

  // Latest props for async loops and unmount cleanup.
  const connectedRef = useRef(connected)
  connectedRef.current = connected
  const simModeRef = useRef(simMode)
  simModeRef.current = simMode
  const speedRef = useRef(speed)
  speedRef.current = speed

  const cancelReplay = useCallback(() => {
    cancelReplayRef.current = true
    replayGenerationRef.current += 1
    replayingRef.current = null
    setReplayingId(null)
    setProgress(null)
  }, [])

  // 20 Hz sampling off the 50 Hz broadcast. The subscription lives for the panel's
  // lifetime and does nothing unless recording is active.
  useEffect(() => {
    return armClient.subscribeStateFast(() => {
      if (!recordingRef.current) return
      const now = performance.now()
      if (now - lastSampleRef.current < RECORD_INTERVAL_MS - 5) return
      const q = armClient.state?.q
      if (!q || q.length === 0) return
      lastSampleRef.current = now
      samplesRef.current.push([...q])
      setPointCount(samplesRef.current.length)
    })
  }, [])

  // Leaving zero gravity discards the current take instead of silently saving a
  // partial path; entering it cancels any replay (replay is not allowed in zero-g).
  useEffect(() => {
    if (zeroGravity) {
      if (replayingRef.current !== null) cancelReplay()
      return
    }
    if (!recordingRef.current) return
    recordingRef.current = false
    setRecording(false)
    samplesRef.current = []
    setPointCount(0)
    setNotice({ text: t('trajectory.dragEnded'), tone: 'warn' })
  }, [zeroGravity, cancelReplay, t])

  // A fault interrupts both recording and replay, and says so explicitly.
  useEffect(() => {
    if (!fault) return
    const wasRecording = recordingRef.current
    const wasReplaying = replayingRef.current !== null
    if (wasRecording) {
      recordingRef.current = false
      setRecording(false)
      samplesRef.current = []
      setPointCount(0)
    }
    if (wasReplaying) cancelReplay()
    if (wasRecording || wasReplaying) {
      setNotice({ text: t('trajectory.faultStopped'), tone: 'danger' })
    }
  }, [fault, cancelReplay, t])

  // Losing the arm or enabling state must stop both recording and replay.
  useEffect(() => {
    if (enabled && connected && !simMode) return
    if (replayingRef.current !== null) cancelReplay()
    cancelReplayRef.current = true
    if (recordingRef.current) {
      recordingRef.current = false
      setRecording(false)
      samplesRef.current = []
      setPointCount(0)
      setNotice({ text: t('trajectory.recordingAborted'), tone: 'warn' })
    }
  }, [enabled, connected, simMode, cancelReplay, t])

  // Unmounting cancels everything; an in-flight replay is stopped on the arm too.
  useEffect(() => {
    return () => {
      cancelReplayRef.current = true
      replayGenerationRef.current += 1
      recordingRef.current = false
      if (replayingRef.current !== null && connectedRef.current && !simModeRef.current) {
        void armClient.stopJog(speedRef.current / 100).catch((err) => {
          if (!isMotionSuperseded(err)) console.warn('trajectory replay stop failed', err)
        })
      }
      replayingRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!recording) return
    const id = setInterval(() => {
      setElapsedMs(performance.now() - startedAtRef.current)
    }, 200)
    return () => clearInterval(id)
  }, [recording])

  const startRecording = () => {
    if (!zeroGravity) {
      setNotice({ text: t('trajectory.needZeroGravity'), tone: 'warn' })
      return
    }
    if (!enabled || !connected || simMode || fault) {
      setNotice({ text: t('trajectory.needEnabled'), tone: 'warn' })
      return
    }
    if (replayingRef.current !== null) return
    samplesRef.current = []
    lastSampleRef.current = 0
    startedAtRef.current = performance.now()
    recordingRef.current = true
    setRecording(true)
    setPointCount(0)
    setElapsedMs(0)
    setPending(null)
    setNotice(null)
  }

  const stopRecording = () => {
    if (!recordingRef.current) return
    recordingRef.current = false
    setRecording(false)
    const samples = samplesRef.current
    if (samples.length < 2) {
      setNotice({ text: t('trajectory.tooShort'), tone: 'warn' })
      return
    }
    const durationMs = performance.now() - startedAtRef.current
    const points = downsampleTrajectory(samples)
    setPending({
      points,
      durationMs,
      name: t('trajectory.defaultName', { n: library.length + 1 }),
    })
    setNotice(null)
  }

  const savePending = () => {
    if (!pending) return
    if (!canAddTrajectory(library)) {
      setNotice({ text: t('trajectory.libraryFull'), tone: 'warn' })
      return
    }
    const name = pending.name.trim() || t('trajectory.defaultName', { n: library.length + 1 })
    const trajectory: Trajectory = {
      id: newTrajectoryId(),
      name,
      points: pending.points,
      createdAt: Date.now(),
      durationMs: pending.durationMs,
    }
    const next = addTrajectory(library, trajectory)
    if (!saveTrajectories(next)) {
      setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
      return
    }
    setLibrary(next)
    setPending(null)
    setNotice({ text: t('trajectory.saved'), tone: 'ok' })
  }

  const openRename = (trajectory: Trajectory) => {
    if (replayingRef.current !== null) return
    setRenameTarget({ id: trajectory.id, draft: trajectory.name })
  }

  const confirmRename = () => {
    if (!renameTarget) return
    const name = renameTarget.draft.trim()
    if (!name) return
    const next = renameTrajectory(library, renameTarget.id, name)
    if (!saveTrajectories(next)) {
      setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
      setRenameTarget(null)
      return
    }
    setLibrary(next)
    setRenameTarget(null)
    setNotice(null)
  }

  const openDelete = (trajectory: Trajectory) => {
    if (replayingRef.current !== null) return
    setDeleteTarget(trajectory)
  }

  const confirmDelete = () => {
    if (!deleteTarget) return
    const next = removeTrajectory(library, deleteTarget.id)
    if (!saveTrajectories(next)) {
      setNotice({ text: t('trajectory.saveFailed'), tone: 'danger' })
      setDeleteTarget(null)
      return
    }
    setLibrary(next)
    setDeleteTarget(null)
    setNotice(null)
  }

  const stopReplay = () => {
    cancelReplay()
    if (connected && !simMode) {
      void armClient.stopJog(speed / 100).catch((err) => {
        if (!isMotionSuperseded(err)) console.warn('trajectory replay stop failed', err)
      })
    }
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
    if (recording || replayingRef.current !== null) return
    if (trajectory.points.length === 0) return
    setReplayTarget(trajectory)
  }

  /** Cancellable wait until `deadline` (ms since epoch), polled so stop is responsive. */
  const waitUntil = async (deadline: number, gen: number): Promise<boolean> => {
    for (;;) {
      if (cancelReplayRef.current || replayGenerationRef.current !== gen) return false
      const remaining = deadline - Date.now()
      if (remaining <= 0) return true
      await sleep(Math.min(remaining, REPLAY_POLL_MS))
    }
  }

  const startReplay = async (trajectory: Trajectory) => {
    const gen = replayGenerationRef.current + 1
    replayGenerationRef.current = gen
    cancelReplayRef.current = false
    replayingRef.current = trajectory.id
    setReplayingId(trajectory.id)
    setNotice(null)

    const points = trajectory.points
    const total = points.length
    setProgress({ current: 0, total })

    const speedFactor = Math.min(0.5, speed / 100)
    const schedule = buildReplaySchedule(points, trajectory.durationMs)
    const startedAt = Date.now()

    try {
      for (let i = 0; i < total; i++) {
        if (cancelReplayRef.current || replayGenerationRef.current !== gen) return
        if (i > 0) {
          const scheduled = schedule[i] ?? 0
          const ready = await waitUntil(startedAt + scheduled, gen)
          if (!ready) return
        }
        // Strictly sequential: the next point waits for this movej to settle.
        await armClient.movej(points[i], speedFactor, { supersede: true })
        if (cancelReplayRef.current || replayGenerationRef.current !== gen) return
        if (replayGenerationRef.current === gen) {
          setProgress({ current: i + 1, total })
        }
      }
    } catch (err) {
      if (!isMotionSuperseded(err) && replayGenerationRef.current === gen) {
        setNotice({ text: t('trajectory.replayFailed'), tone: 'danger' })
      }
    } finally {
      if (replayGenerationRef.current === gen) {
        replayingRef.current = null
        setReplayingId(null)
        setProgress(null)
        cancelReplayRef.current = false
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
    if (recording || replayingRef.current !== null) return
    void startReplay(trajectory)
  }

  const replayingTrajectory =
    replayingId !== null ? library.find((item) => item.id === replayingId) ?? null : null
  const replayActive = replayingId !== null
  const armReady = enabled && connected && !simMode && !fault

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
                  points: pointCount,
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
              onClick={startRecording}
              disabled={!zeroGravity || !armReady || replayActive}
              title={
                !zeroGravity
                  ? t('trajectory.needZeroGravity')
                  : !armReady
                    ? t('trajectory.needEnabled')
                    : undefined
              }
              className="h-auto cursor-pointer gap-1 px-2 py-1 text-[0.75rem] disabled:cursor-not-allowed"
            >
              <Play className="size-3.5" />
              {t('trajectory.record')}
            </Button>
          )}
        </div>
      </div>

      {replayingId && progress ? (
        <div
          data-testid="trajectory-replay-panel"
          className="flex flex-col gap-1.5 rounded-[0.5625rem] border border-info-line bg-info-soft px-2.5 py-2 text-[0.71875rem] text-[var(--info)]"
        >
          <div className="flex items-center gap-2">
            <span className="relative flex size-2 flex-none">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--info)] opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-[var(--info)]" />
            </span>
            <span className="font-medium">
              {t('trajectory.replaying', {
                current: progress.current,
                total: progress.total,
              })}
            </span>
            {replayingTrajectory ? (
              <span className="min-w-0 truncate font-mono text-[0.6875rem] opacity-80">
                {replayingTrajectory.name}
              </span>
            ) : null}
          </div>
          <div
            role="progressbar"
            data-testid="trajectory-progress"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.current}
            aria-label={t('trajectory.replaying', {
              current: progress.current,
              total: progress.total,
            })}
            className="h-1.5 w-full overflow-hidden rounded-full bg-[color-mix(in_oklch,var(--info),transparent_82%)]"
          >
            <div
              className="h-full rounded-full bg-[var(--info)] transition-[width] duration-150"
              style={{
                width: `${progress.total > 0 ? (progress.current / progress.total) * 100 : 0}%`,
              }}
            />
          </div>
        </div>
      ) : null}

      {pending ? (
        <div
          data-testid="trajectory-pending"
          className="flex flex-wrap items-center gap-2 rounded-[0.5625rem] border border-line-soft bg-muted/20 px-2.5 py-2"
        >
          <span className="text-[0.6875rem] text-muted-foreground">
            {t('trajectory.pending', {
              points: pending.points.length,
              time: formatDuration(pending.durationMs),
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
            const replayDisabled =
              !isReplaying &&
              (zeroGravity || !armReady || recording || replayActive)
            const replayTitle = zeroGravity
              ? t('trajectory.needExitZeroGravity')
              : !armReady
                ? t('trajectory.needEnabled')
                : isReplaying
                  ? t('trajectory.stopReplay')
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
                      points: trajectory.points.length,
                      time: formatDuration(trajectory.durationMs),
                      date: formatTimestamp(trajectory.createdAt),
                    })}
                  </div>
                </div>
                <Button
                  type="button"
                  size="icon-sm"
                  variant={isReplaying ? 'destructive' : 'outline'}
                  aria-label={
                    isReplaying ? t('trajectory.stopReplay') : t('trajectory.replay')
                  }
                  title={replayTitle}
                  onClick={() =>
                    isReplaying ? stopReplay() : requestReplay(trajectory)
                  }
                  disabled={replayDisabled}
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
                  points: replayTarget.points.length,
                  time: formatDuration(replayTarget.durationMs),
                  date: formatTimestamp(replayTarget.createdAt),
                })}
              </div>
            </div>
          ) : null}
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
              if (e.key === 'Enter') confirmRename()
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
              size="sm"
              variant="destructive"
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
