import { useSyncExternalStore } from 'react'

/**
 * 控制台级、跨页面共享的运行时提示状态。
 *
 * 为什么不在 `useSoloState` 里用 `useState`：操作失败与「轨迹回放中」都要显示在顶栏的
 * 报警区里，而顶栏挂在 `AppShell` 上、不随控制页卸载。状态放模块级 store，顶栏和控制页
 * 订阅同一份快照，切到日志/设置页时报警也不会丢。
 */
export type OpError = {
  /** 词条名（`solo:controlBar.enable` / `solo:ops.*`），不是翻好的句子 —— 语言切换时现翻。 */
  opKey: string
  opVars?: Record<string, unknown>
  msg: string
  /** 可选的恢复入口；目前只有「未激活拒使能」会给出「去激活」。 */
  action?: 'activate'
}

export type MotionLockKind = 'replay' | 'recording'
export type MotionLock = MotionLockKind | null

let opError: OpError | null = null
let replayActive = false
let recordingActive = false
const listeners = new Set<() => void>()

function emit() {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getOpError(): OpError | null {
  return opError
}

export function setOpError(next: OpError | null | ((prev: OpError | null) => OpError | null)) {
  const value = typeof next === 'function' ? next(opError) : next
  if (value === opError) return
  opError = value
  emit()
}

export function useOpError(): OpError | null {
  return useSyncExternalStore(subscribe, getOpError)
}

export function getReplayActive(): boolean {
  return replayActive
}

export function setReplayActive(active: boolean) {
  if (replayActive === active) return
  replayActive = active
  emit()
}

export function useReplayActive(): boolean {
  return useSyncExternalStore(subscribe, getReplayActive)
}

export function setRecordingActive(active: boolean) {
  if (recordingActive === active) return
  recordingActive = active
  emit()
}

function getMotionLock(): MotionLock {
  if (recordingActive) return 'recording'
  if (replayActive) return 'replay'
  return null
}

export function useMotionLock(): MotionLock {
  return useSyncExternalStore(subscribe, getMotionLock)
}

/** 测试用：清空模块级状态，避免用例之间互相串味。 */
export function resetConsoleStatus() {
  opError = null
  replayActive = false
  recordingActive = false
  emit()
}
