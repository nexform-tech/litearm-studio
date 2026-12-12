import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Circle,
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
import { armClient, isMotionSuperseded } from '@/lib/arm'
import {
  addTrajectory,
  downsampleTrajectory,
  formatDuration,
  loadTrajectories,
  newTrajectoryId,
  RECORD_INTERVAL_MS,
  removeTrajectory,
  renameTrajectory,
  saveTrajectories,
  type Trajectory,
} from './trajectory'

const REPLAY_STEP_MS = 100

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export type TrajectoryPanelProps = {
  /** Zero-gravity drag teaching is active; recording is only allowed then. */
  zeroGravity: boolean
  enabled: boolean
  connected: boolean
  simMode: boolean
  /** Global speed percentage, used as the replay cap (capped at 50%). */
  speed: number
}

/**
 * Drag-teach trajectory library: record joint angles while the arm is in zero gravity,
 * save up to ten simplified trajectories, and replay them through the existing movej
 * takeover path. The component owns no arm session of its own; it only subscribes to
 * the shared state stream and calls the shared client.
 */
export function TrajectoryPanel({
  zeroGravity,
  enabled,
  connected,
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
  const [notice, setNotice] = useState<string | null>(null)

  const samplesRef = useRef<number[][]>([])
  const startedAtRef = useRef(0)
  const lastSampleRef = useRef(0)
  const recordingRef = useRef(false)
  const cancelReplayRef = useRef(false)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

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

  // Recording is only meaningful while the arm is in zero gravity; leaving the mode
  // discards the current take instead of silently saving a partial path.
  useEffect(() => {
    if (!recordingRef.current || zeroGravity) return
    recordingRef.current = false
    setRecording(false)
    samplesRef.current = []
    setPointCount(0)
    setNotice(t('trajectory.dragEnded'))
  }, [zeroGravity, t])

  // Losing the arm or enabling state must stop both recording and replay.
  useEffect(() => {
    if (enabled && connected && !simMode) return
    cancelReplayRef.current = true
    if (recordingRef.current) {
      recordingRef.current = false
      setRecording(false)
      samplesRef.current = []
      setPointCount(0)
    }
  }, [enabled, connected, simMode])

  useEffect(() => {
    if (!recording) return
    const id = setInterval(() => {
      setElapsedMs(performance.now() - startedAtRef.current)
    }, 200)
    return () => clearInterval(id)
  }, [recording])

  const startRecording = () => {
    if (!zeroGravity) {
      setNotice(t('trajectory.needZeroGravity'))
      return
    }
    if (!enabled || !connected || simMode) {
      setNotice(t('trajectory.needEnabled'))
      return
    }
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
      setNotice(t('trajectory.tooShort'))
      return
    }
    const durationMs = performance.now() - startedAtRef.current
    const points = downsampleTrajectory(samples)
    setPending({
      points,
      durationMs,
      name: t('trajectory.defaultName', { n: library.length + 1 }),
    })
  }

  const savePending = () => {
    if (!pending) return
    const name = pending.name.trim() || t('trajectory.defaultName', { n: library.length + 1 })
    const trajectory: Trajectory = {
      id: newTrajectoryId(),
      name,
      points: pending.points,
      createdAt: Date.now(),
      durationMs: pending.durationMs,
    }
    const next = addTrajectory(library, trajectory)
    setLibrary(next)
    saveTrajectories(next)
    setPending(null)
    setNotice(t('trajectory.saved'))
  }

  const deleteTrajectory = (id: string) => {
    const next = removeTrajectory(library, id)
    setLibrary(next)
    saveTrajectories(next)
  }

  const rename = (trajectory: Trajectory) => {
    const name = window.prompt(t('trajectory.renamePrompt'), trajectory.name)
    if (name == null) return
    const next = renameTrajectory(library, trajectory.id, name)
    setLibrary(next)
    saveTrajectories(next)
  }

  const stopReplay = () => {
    cancelReplayRef.current = true
    if (connected && !simMode) {
      void armClient.stopJog(speed / 100).catch((err) => {
        if (!isMotionSuperseded(err)) console.warn('trajectory replay stop failed', err)
      })
    }
  }

  const replay = async (trajectory: Trajectory) => {
    if (replayingId) return
    if (!enabled || !connected || simMode) {
      setNotice(t('trajectory.needEnabled'))
      return
    }
    if (trajectory.points.length === 0) return
    cancelReplayRef.current = false
    setReplayingId(trajectory.id)
    setNotice(null)
    const speedFactor = Math.min(0.5, speed / 100)
    const points = trajectory.points
    try {
      for (let i = 0; i < points.length - 1; i++) {
        if (cancelReplayRef.current || !enabledRef.current) break
        void armClient.movej(points[i], speedFactor, { supersede: true }).catch((err) => {
          if (!isMotionSuperseded(err)) console.warn('trajectory replay segment failed', err)
        })
        await sleep(REPLAY_STEP_MS)
      }
      if (!cancelReplayRef.current && enabledRef.current) {
        await armClient.movej(points[points.length - 1], speedFactor, { supersede: true })
      }
    } catch (err) {
      if (!isMotionSuperseded(err)) setNotice(t('trajectory.replayFailed'))
    } finally {
      setReplayingId(null)
      cancelReplayRef.current = false
    }
  }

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
        <span className="font-mono text-[0.6875rem] text-muted-foreground">
          {t('trajectory.count', { count: library.length })}
        </span>

        <div className="ml-auto flex items-center gap-1.5">
          {recording ? (
            <>
              <span className="flex items-center gap-1 font-mono text-[0.6875rem] text-danger">
                <Circle className="size-2 fill-current" />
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
                className="h-auto gap-1 px-2 py-1 text-[0.75rem]"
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
              disabled={!zeroGravity || !enabled || !connected || simMode}
              title={!zeroGravity ? t('trajectory.needZeroGravity') : undefined}
              className="h-auto gap-1 px-2 py-1 text-[0.75rem]"
            >
              <Play className="size-3.5" />
              {t('trajectory.record')}
            </Button>
          )}
        </div>
      </div>

      <div className="text-[0.6875rem] leading-tight text-muted-foreground">
        {t('trajectory.hint')}
      </div>

      {pending ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[0.5625rem] border border-line-soft bg-muted/20 p-1.5">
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
            className="h-auto gap-1 px-2 py-1 text-[0.75rem]"
          >
            <Save className="size-3.5" />
            {t('trajectory.save')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setPending(null)}
            className="h-auto px-2 py-1 text-[0.75rem] text-muted-foreground"
          >
            {t('trajectory.cancel')}
          </Button>
        </div>
      ) : null}

      {notice ? (
        <div className="rounded-[0.5rem] bg-warn-soft px-2 py-1 text-[0.6875rem] text-warn">
          {notice}
        </div>
      ) : null}

      {library.length === 0 ? (
        <div className="flex flex-1 items-center justify-center rounded-[0.5625rem] border border-dashed px-3 py-3 text-center text-[0.75rem] text-muted-foreground">
          {t('trajectory.empty')}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col divide-y overflow-y-auto rounded-[0.5625rem] border border-line-soft">
          {library.map((trajectory) => (
            <div key={trajectory.id} className="flex items-center gap-1 px-1.5 py-1">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[0.75rem] font-semibold text-ink-strong">
                  {trajectory.name}
                </div>
                <div className="font-mono text-[0.625rem] text-muted-foreground">
                  {t('trajectory.meta', {
                    points: trajectory.points.length,
                    time: formatDuration(trajectory.durationMs),
                  })}
                </div>
              </div>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('trajectory.replay')}
                title={t('trajectory.replay')}
                onClick={() => (replayingId === trajectory.id ? stopReplay() : void replay(trajectory))}
                disabled={(!enabled || !connected || simMode) && replayingId !== trajectory.id}
                className="size-6 text-muted-foreground"
              >
                {replayingId === trajectory.id ? (
                  <Square className="size-3.5" />
                ) : (
                  <Play className="size-3.5" />
                )}
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('trajectory.rename')}
                title={t('trajectory.rename')}
                onClick={() => rename(trajectory)}
                className="size-6 text-muted-foreground"
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('trajectory.delete')}
                title={t('trajectory.delete')}
                onClick={() => deleteTrajectory(trajectory.id)}
                disabled={replayingId === trajectory.id}
                className="size-6 text-muted-foreground hover:text-danger"
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
