import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import i18n from '@/i18n'
import {
  armClient,
  formatArmError,
  useArmConnection,
  useArmState,
  type TuningApplyResult,
  type TuningCatalog,
  type TuningHyyApplyResult,
  type TuningHyyPreview,
  type TuningPresetPreview,
  type TuningSnapshot,
} from '@/lib/arm'
import { exportFile, type ExportOutcome } from '@/lib/export'
import {
  formatLeafValue,
  formatNumber,
  sameF32,
  validateGlobalCell,
  validateJointCell,
  validateMotionCell,
  type ValidationError,
} from './validation'

export type CellStatus = 'unchanged' | 'changed' | 'invalid' | 'failed'

export type CellView = {
  raw: string
  value: number | null
  error: ValidationError | null
  status: CellStatus
  failureCode?: number | null
}

export type DiffRowView = {
  label: string
  oldText: string
  newText: string
  safety: boolean
}

export type TuningDiffSet = {
  joints: DiffRowView[]
  globals: DiffRowView[]
  mask: DiffRowView[]
  motion: DiffRowView[]
  total: number
}

const EMPTY_DIFF: TuningDiffSet = { joints: [], globals: [], mask: [], motion: [], total: 0 }

function errorCodeOf(err: unknown): number | null {
  const info = (err as { err?: { code?: unknown } } | null)?.err
  return typeof info?.code === 'number' ? info.code : null
}

export function useTuningState() {
  const { t } = useTranslation(['common', 'tuning'])
  const { status } = useArmConnection()
  const connected = status === 'connected'
  const robot = useArmState()

  const [catalog, setCatalog] = useState<TuningCatalog | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<TuningSnapshot | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [maskEdit, setMaskEdit] = useState<number | null>(null)
  const [failures, setFailures] = useState<Record<string, number | null>>({})
  const [maskFailure, setMaskFailure] = useState<{ code: number | null } | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  const showAlert = useCallback((type: 'success' | 'error' | 'info', text: string) => {
    if (type === 'success') toast.success(text)
    else if (type === 'error') toast.error(text)
    else toast.info(text)
  }, [])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = () => {
      armClient
        .tuningCatalog()
        .then((c) => {
          if (!alive) return
          setCatalog(c)
          setCatalogError(null)
        })
        .catch((err) => {
          if (!alive) return
          setCatalogError(formatArmError(err))
          // The WebSocket may still be opening when the page mounts directly.
          timer = setTimeout(load, 500)
        })
    }
    load()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  const loadSnapshot = useCallback(async (): Promise<TuningSnapshot | null> => {
    if (!connected) return null
    setLoading(true)
    try {
      const snap = await armClient.tuningSnapshot()
      setSnapshot(snap)
      setReadError(null)
      setEdits({})
      setMaskEdit(null)
      setFailures({})
      setMaskFailure(null)
      return snap
    } catch (err) {
      const message = formatArmError(err)
      setReadError(message)
      showAlert('error', i18n.t('tuning:toast.readFailed', { message }))
      return null
    } finally {
      setLoading(false)
    }
  }, [connected, showAlert])

  const refresh = useCallback(async () => {
    await loadSnapshot()
  }, [loadSnapshot])

  useEffect(() => {
    if (connected && catalog) {
      void loadSnapshot()
    } else if (!connected) {
      setSnapshot(null)
      setReadError(null)
      setEdits({})
      setMaskEdit(null)
      setFailures({})
      setMaskFailure(null)
    }
  }, [connected, catalog, loadSnapshot])

  const readableJoints = useMemo(() => {
    if (!catalog || !snapshot) return 0
    return Math.max(0, Math.min(snapshot.readableJoints, catalog.numJoints))
  }, [catalog, snapshot])

  const visibleJointParams = useMemo(() => {
    if (!catalog || !snapshot) return []
    const vec = new Set(snapshot.supported.vec)
    return catalog.joints.filter((p) => p.kind !== 'vec' || vec.has(p.item))
  }, [catalog, snapshot])

  const visibleGlobals = useMemo(() => {
    if (!catalog || !snapshot) return []
    const scalar = new Set(snapshot.supported.scalar)
    return catalog.globals.filter((gp) => scalar.has(gp.item))
  }, [catalog, snapshot])

  const baselineMask = snapshot ? Number(snapshot.global.ff_mask ?? 0) : 0
  const effectiveMask = maskEdit ?? baselineMask
  const maskChanged = snapshot !== null && maskEdit !== null && maskEdit !== baselineMask

  const jointCells = useMemo<Record<string, CellView>>(() => {
    if (!catalog || !snapshot) return {}
    const out: Record<string, CellView> = {}
    for (let j = 0; j < readableJoints; j++) {
      const row = snapshot.joints[j] ?? {}
      const temp: Record<
        string,
        { raw: string; value: number | null; error: ValidationError | null; base: number | null; edited: boolean }
      > = {}
      for (const p of visibleJointParams) {
        const label = `J${j + 1}.${p.key}`
        const baseRaw = row[p.key]
        const base = typeof baseRaw === 'number' ? baseRaw : null
        const edited = Object.prototype.hasOwnProperty.call(edits, label)
        const raw = edited
          ? edits[label]
          : base == null
            ? ''
            : formatNumber(base, p.decimals)
        let value: number | null = base
        let error: ValidationError | null = null
        if (edited) {
          const res = validateJointCell(catalog, p, j, raw)
          if (res.error) {
            value = null
            error = res.error
          } else {
            value = res.value
          }
        }
        temp[p.key] = { raw, value, error, base, edited }
      }
      const qmin = temp.q_min
      const qmax = temp.q_max
      if (qmin && qmax && !qmin.error && !qmax.error && qmin.value != null && qmax.value != null) {
        if (qmin.value >= qmax.value) {
          const err: ValidationError = { kind: 'limitsRelation', qmin: qmin.value, qmax: qmax.value }
          qmin.error = err
          qmax.error = err
        } else if (qmin.edited || qmax.edited) {
          const q = robot?.q?.[j]
          if (typeof q === 'number' && (q < qmin.value || q > qmax.value)) {
            const err: ValidationError = {
              kind: 'limitsExcludeQ',
              q,
              qmin: qmin.value,
              qmax: qmax.value,
            }
            qmin.error = err
            qmax.error = err
          }
        }
      }
      for (const p of visibleJointParams) {
        const label = `J${j + 1}.${p.key}`
        const c = temp[p.key]
        let status: CellStatus = 'unchanged'
        if (c.error) status = 'invalid'
        else if (Object.prototype.hasOwnProperty.call(failures, label)) status = 'failed'
        else if (c.edited && c.value != null && (c.base == null || !sameF32(c.value, c.base))) {
          status = 'changed'
        }
        out[label] = {
          raw: c.raw,
          value: c.value,
          error: c.error,
          status,
          failureCode: failures[label],
        }
      }
    }
    return out
  }, [catalog, snapshot, visibleJointParams, readableJoints, edits, failures, robot?.q])

  const globalCells = useMemo<Record<string, CellView>>(() => {
    if (!catalog || !snapshot) return {}
    const out: Record<string, CellView> = {}
    for (const gp of visibleGlobals) {
      const baseRaw = snapshot.global[gp.key]
      if (gp.isArray) {
        const arr = Array.isArray(baseRaw) ? baseRaw : []
        for (let k = 0; k < gp.subs.length; k++) {
          const label = `global.${gp.key}[${k}]`
          const base = typeof arr[k] === 'number' ? arr[k] : null
          const edited = Object.prototype.hasOwnProperty.call(edits, label)
          const raw = edited
            ? edits[label]
            : base == null
              ? ''
              : formatNumber(base, gp.decimals)
          let value: number | null = base
          let error: ValidationError | null = null
          if (edited) {
            const res = validateGlobalCell(gp, raw)
            if (res.error) {
              value = null
              error = res.error
            } else {
              value = res.value
            }
          }
          let status: CellStatus = 'unchanged'
          if (error) status = 'invalid'
          else if (Object.prototype.hasOwnProperty.call(failures, label)) status = 'failed'
          else if (edited && value != null && (base == null || !sameF32(value, base))) status = 'changed'
          out[label] = { raw, value, error, status, failureCode: failures[label] }
        }
      } else {
        const label = `global.${gp.key}`
        const base = typeof baseRaw === 'number' ? baseRaw : null
        const edited = Object.prototype.hasOwnProperty.call(edits, label)
        const raw = edited
          ? edits[label]
          : base == null
            ? ''
            : gp.model || (gp.choices && gp.choices.length > 0)
              ? String(base)
              : formatNumber(base, gp.decimals)
        let value: number | null = base
        let error: ValidationError | null = null
        if (edited) {
          const res = validateGlobalCell(gp, raw)
          if (res.error) {
            value = null
            error = res.error
          } else {
            value = res.value
          }
        }
        let status: CellStatus = 'unchanged'
        if (error) status = 'invalid'
        else if (Object.prototype.hasOwnProperty.call(failures, label)) status = 'failed'
        else if (edited && value != null && (base == null || !sameF32(value, base))) status = 'changed'
        out[label] = { raw, value, error, status, failureCode: failures[label] }
      }
    }
    return out
  }, [catalog, snapshot, visibleGlobals, edits, failures])

  const motionCells = useMemo<Record<string, CellView>>(() => {
    if (!catalog || !snapshot || !snapshot.motion.supported) return {}
    const out: Record<string, CellView> = {}
    const byIdx = new Map(snapshot.motion.joints.map((r) => [r.idx, r]))
    for (let j = 0; j < readableJoints; j++) {
      const row = byIdx.get(j)
      if (!row) continue
      const temp: Record<
        string,
        { raw: string; value: number | null; error: ValidationError | null; base: number | null; edited: boolean }
      > = {}
      for (const mp of catalog.motion) {
        const label = `motion.J${j + 1}.${mp.key}`
        const base = typeof row[mp.key] === 'number' ? row[mp.key] : null
        const edited = Object.prototype.hasOwnProperty.call(edits, label)
        const raw = edited
          ? edits[label]
          : base == null
            ? ''
            : formatNumber(base, mp.decimals)
        let value: number | null = base
        let error: ValidationError | null = null
        if (edited) {
          const res = validateMotionCell(mp, j, raw)
          if (res.error) {
            value = null
            error = res.error
          } else {
            value = res.value
          }
        }
        temp[mp.key] = { raw, value, error, base, edited }
      }
      const sp = temp.speed_limit
      const vm = temp.vel_max
      if (sp && vm && !sp.error && !vm.error && sp.value != null && vm.value != null && sp.value > vm.value) {
        const err: ValidationError = { kind: 'motionRelation', speed: sp.value, vel: vm.value }
        sp.error = err
        vm.error = err
      }
      for (const mp of catalog.motion) {
        const label = `motion.J${j + 1}.${mp.key}`
        const c = temp[mp.key]
        let status: CellStatus = 'unchanged'
        if (c.error) status = 'invalid'
        else if (Object.prototype.hasOwnProperty.call(failures, label)) status = 'failed'
        else if (c.edited && c.value != null && (c.base == null || !sameF32(c.value, c.base))) {
          status = 'changed'
        }
        out[label] = {
          raw: c.raw,
          value: c.value,
          error: c.error,
          status,
          failureCode: failures[label],
        }
      }
    }
    return out
  }, [catalog, snapshot, edits, failures, readableJoints])

  const diff = useMemo<TuningDiffSet>(() => {
    if (!catalog || !snapshot) return EMPTY_DIFF
    const joints: DiffRowView[] = []
    for (let j = 0; j < readableJoints; j++) {
      for (const p of visibleJointParams) {
        const label = `J${j + 1}.${p.key}`
        const cell = jointCells[label]
        if (cell?.status !== 'changed') continue
        const baseRaw = snapshot.joints[j]?.[p.key]
        const base = typeof baseRaw === 'number' ? baseRaw : null
        joints.push({
          label,
          oldText: formatLeafValue(catalog, label, base),
          newText: formatLeafValue(catalog, label, cell.value),
          safety: p.safety,
        })
      }
    }
    const globals: DiffRowView[] = []
    for (const gp of visibleGlobals) {
      const baseRaw = snapshot.global[gp.key]
      if (gp.isArray) {
        const arr = Array.isArray(baseRaw) ? baseRaw : []
        for (let k = 0; k < gp.subs.length; k++) {
          const label = `global.${gp.key}[${k}]`
          const cell = globalCells[label]
          if (cell?.status !== 'changed') continue
          const base = typeof arr[k] === 'number' ? arr[k] : null
          globals.push({
            label,
            oldText: formatLeafValue(catalog, label, base),
            newText: formatLeafValue(catalog, label, cell.value),
            safety: gp.safety,
          })
        }
      } else {
        const label = `global.${gp.key}`
        const cell = globalCells[label]
        if (cell?.status !== 'changed') continue
        const base = typeof baseRaw === 'number' ? baseRaw : null
        globals.push({
          label,
          oldText: formatLeafValue(catalog, label, base),
          newText: formatLeafValue(catalog, label, cell.value),
          safety: gp.safety,
        })
      }
    }
    const mask: DiffRowView[] = []
    if (maskChanged) {
      mask.push({
        label: 'global.ff_mask',
        oldText: formatLeafValue(catalog, 'global.ff_mask', baselineMask),
        newText: formatLeafValue(catalog, 'global.ff_mask', effectiveMask),
        safety: false,
      })
    }
    const motion: DiffRowView[] = []
    if (snapshot.motion.supported) {
      for (let j = 0; j < readableJoints; j++) {
        for (const mp of catalog.motion) {
          const label = `motion.J${j + 1}.${mp.key}`
          const cell = motionCells[label]
          if (cell?.status !== 'changed') continue
          const row = snapshot.motion.joints.find((r) => r.idx === j)
          const base = row ? row[mp.key] : null
          motion.push({
            label,
            oldText: formatLeafValue(catalog, label, base),
            newText: formatLeafValue(catalog, label, cell.value),
            safety: false,
          })
        }
      }
    }
    return {
      joints,
      globals,
      mask,
      motion,
      total: joints.length + globals.length + mask.length + motion.length,
    }
  }, [
    catalog,
    snapshot,
    readableJoints,
    visibleJointParams,
    visibleGlobals,
    jointCells,
    globalCells,
    motionCells,
    maskChanged,
    baselineMask,
    effectiveMask,
  ])

  const validationErrors = useMemo(() => {
    const list: Array<{ label: string; error: ValidationError }> = []
    for (const [label, cell] of Object.entries(jointCells)) {
      if (cell.error) list.push({ label, error: cell.error })
    }
    for (const [label, cell] of Object.entries(globalCells)) {
      if (cell.error) list.push({ label, error: cell.error })
    }
    for (const [label, cell] of Object.entries(motionCells)) {
      if (cell.error) list.push({ label, error: cell.error })
    }
    return list
  }, [jointCells, globalCells, motionCells])

  const setEdit = useCallback((label: string, raw: string) => {
    setEdits((prev) => ({ ...prev, [label]: raw }))
    setFailures((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, label)) return prev
      const next = { ...prev }
      delete next[label]
      return next
    })
  }, [])

  const clearEdits = useCallback(() => {
    setEdits({})
    setMaskEdit(null)
    setFailures({})
    setMaskFailure(null)
  }, [])

  const toggleFfBit = useCallback(
    (bit: number) => {
      if (!catalog || !snapshot) return
      const current = maskEdit ?? baselineMask
      const next = (current ^ (1 << bit)) & catalog.ffAllMask
      setMaskEdit(next === baselineMask ? null : next)
      setMaskFailure(null)
    },
    [catalog, snapshot, maskEdit, baselineMask],
  )

  const applyChanges = useCallback(async (): Promise<{ ok: number; fail: number } | null> => {
    if (!catalog || !snapshot) return null
    if (validationErrors.length > 0) {
      showAlert('error', t('tuning:toast.fixErrors'))
      return null
    }
    if (diff.total === 0) {
      showAlert('info', t('tuning:toast.noChanges'))
      return null
    }
    setSaving(true)
    const newFailures: Record<string, number | null> = {}
    let okCount = 0
    let failCount = 0
    let maskFail: { code: number | null } | null = null
    const tryCall = async (fn: () => Promise<unknown>, keys: string[]) => {
      try {
        await fn()
        okCount += 1
      } catch (err) {
        failCount += 1
        const code = errorCodeOf(err)
        for (const k of keys) newFailures[k] = code
      }
    }
    try {
      for (let j = 0; j < readableJoints; j++) {
        const ctrlKeys = ['kp', 'kd', 'tau_max'].map((k) => `J${j + 1}.${k}`)
        if (ctrlKeys.some((k) => jointCells[k]?.status === 'changed')) {
          const vals = ctrlKeys.map((k) => jointCells[k]?.value)
          if (vals.every((v): v is number => typeof v === 'number')) {
            await tryCall(() => armClient.setJointParam(j, vals[0], vals[1], vals[2]), ctrlKeys)
          }
        }
        const limKeys = ['q_min', 'q_max'].map((k) => `J${j + 1}.${k}`)
        if (limKeys.some((k) => jointCells[k]?.status === 'changed')) {
          const vals = limKeys.map((k) => jointCells[k]?.value)
          if (vals.every((v): v is number => typeof v === 'number')) {
            await tryCall(() => armClient.setJointLimits(j, vals[0], vals[1]), limKeys)
          }
        }
      }
      for (const p of visibleJointParams) {
        if (p.kind !== 'vec') continue
        const rowKeys = Array.from({ length: readableJoints }, (_, j) => `J${j + 1}.${p.key}`)
        if (!rowKeys.some((k) => jointCells[k]?.status === 'changed')) continue
        const values: number[] = []
        for (let j = 0; j < catalog.numJoints; j++) {
          if (j < readableJoints) {
            const v = jointCells[`J${j + 1}.${p.key}`]?.value
            values.push(typeof v === 'number' ? v : 0)
          } else {
            const base = snapshot.joints[j]?.[p.key]
            values.push(typeof base === 'number' ? base : 0)
          }
        }
        await tryCall(() => armClient.setFfVec(p.item, values), rowKeys)
      }
      for (const gp of visibleGlobals) {
        if (gp.isArray) {
          for (let k = 0; k < gp.subs.length; k++) {
            const label = `global.${gp.key}[${k}]`
            if (globalCells[label]?.status !== 'changed') continue
            const v = globalCells[label]?.value
            if (typeof v === 'number') {
              await tryCall(() => armClient.setFfScalar(gp.item, gp.subs[k], v), [label])
            }
          }
        } else {
          const label = `global.${gp.key}`
          if (globalCells[label]?.status !== 'changed') continue
          const v = globalCells[label]?.value
          if (typeof v === 'number') {
            await tryCall(() => armClient.setFfScalar(gp.item, gp.subs[0], v), [label])
          }
        }
      }
      if (maskChanged) {
        try {
          await armClient.setFfMask(effectiveMask)
          okCount += 1
        } catch (err) {
          failCount += 1
          maskFail = { code: errorCodeOf(err) }
        }
      }
      if (snapshot.motion.supported) {
        for (let j = 0; j < readableJoints; j++) {
          const keys = catalog.motion.map((mp) => `motion.J${j + 1}.${mp.key}`)
          if (!keys.some((k) => motionCells[k]?.status === 'changed')) continue
          const vals = catalog.motion.map((mp) => motionCells[`motion.J${j + 1}.${mp.key}`]?.value)
          if (vals.every((v): v is number => typeof v === 'number')) {
            await tryCall(
              () => armClient.setJointMotion(j, vals[0], vals[1], vals[2], vals[3]),
              keys,
            )
          }
        }
      }
      await loadSnapshot()
      setFailures(newFailures)
      setMaskFailure(maskFail)
      if (failCount === 0) {
        showAlert('success', t('tuning:toast.applied', { count: okCount }))
      } else {
        showAlert('error', t('tuning:toast.applyPartial', { ok: okCount, fail: failCount }))
      }
      return { ok: okCount, fail: failCount }
    } finally {
      setSaving(false)
    }
  }, [
    catalog,
    snapshot,
    validationErrors.length,
    diff.total,
    readableJoints,
    jointCells,
    visibleJointParams,
    visibleGlobals,
    globalCells,
    maskChanged,
    effectiveMask,
    motionCells,
    loadSnapshot,
    showAlert,
    t,
  ])

  const saveFlash = useCallback(async (): Promise<boolean> => {
    if (!connected) {
      showAlert('error', t('common:errors.notConnected'))
      return false
    }
    if (robot?.enabled) {
      showAlert('error', t('tuning:gate.armEnabled'))
      return false
    }
    setSaving(true)
    try {
      await armClient.saveParams()
      showAlert('success', t('tuning:toast.savedFlash'))
      return true
    } catch (err) {
      showAlert('error', t('tuning:toast.saveFailed', { message: formatArmError(err) }))
      return false
    } finally {
      setSaving(false)
    }
  }, [connected, robot?.enabled, showAlert, t])

  const resetFactory = useCallback(async (): Promise<boolean> => {
    if (!connected) {
      showAlert('error', t('common:errors.notConnected'))
      return false
    }
    setSaving(true)
    try {
      await armClient.resetFactoryParams()
      await loadSnapshot()
      showAlert('success', t('tuning:toast.factoryDone'))
      return true
    } catch (err) {
      showAlert('error', t('tuning:toast.factoryFailed', { message: formatArmError(err) }))
      return false
    } finally {
      setSaving(false)
    }
  }, [connected, loadSnapshot, showAlert, t])

  const revertModel = useCallback(async (): Promise<boolean> => {
    if (!connected) {
      showAlert('error', t('common:errors.notConnected'))
      return false
    }
    setSaving(true)
    try {
      await armClient.modelRevert()
      await loadSnapshot()
      showAlert('success', t('tuning:toast.modelReverted'))
      return true
    } catch (err) {
      showAlert('error', t('tuning:toast.modelRevertFailed', { message: formatArmError(err) }))
      return false
    } finally {
      setSaving(false)
    }
  }, [connected, loadSnapshot, showAlert, t])

  const exportPreset = useCallback(async (): Promise<ExportOutcome | null> => {
    if (!connected) {
      showAlert('error', t('common:errors.notConnected'))
      return null
    }
    setSaving(true)
    try {
      const res = await armClient.tuningExport()
      const outcome = await exportFile(new Blob([res.yaml], { type: 'text/yaml' }), res.filename)
      if (outcome.kind === 'saved') showAlert('success', t('tuning:toast.exportSaved', { path: outcome.path }))
      else if (outcome.kind === 'failed') showAlert('error', t('tuning:toast.exportFailed', { message: outcome.detail }))
      else if (outcome.kind === 'browser') showAlert('success', t('tuning:toast.exportBrowser'))
      return outcome
    } catch (err) {
      showAlert('error', t('tuning:toast.exportFailed', { message: formatArmError(err) }))
      return null
    } finally {
      setSaving(false)
    }
  }, [connected, showAlert, t])

  const previewPreset = useCallback(
    async (path: string): Promise<TuningPresetPreview | null> => {
      setSaving(true)
      try {
        return await armClient.tuningPresetPreview(path)
      } catch (err) {
        showAlert('error', t('tuning:toast.previewFailed', { message: formatArmError(err) }))
        return null
      } finally {
        setSaving(false)
      }
    },
    [showAlert, t],
  )

  const applyPreset = useCallback(
    async (preview: TuningPresetPreview, flashSave: boolean): Promise<TuningApplyResult | null> => {
      setSaving(true)
      try {
        const res = await armClient.tuningApplySnapshot(preview.snapshot, flashSave)
        await loadSnapshot()
        const jointFails = res.joints.fail.length
        const globalFails = Object.keys(res.global.fail).length
        const maskFail = res.global.mask != null && !res.global.mask.ok
        const writeOk = jointFails === 0 && globalFails === 0 && !maskFail
        if (!writeOk) {
          const failedLabels = [
            ...res.joints.fail.map((f) => `J${f.joint + 1}.${f.key}`),
            ...Object.keys(res.global.fail).map((k) => `global.${k}`),
            ...(maskFail ? ['global.ff_mask'] : []),
          ]
          showAlert('error', t('tuning:toast.presetPartial', {
            ok: res.joints.ok.length + Object.keys(res.global.ok).length,
            fail: failedLabels.length,
            items: failedLabels.slice(0, 6).join(', '),
          }))
        } else if (flashSave && res.save?.ok === false) {
          showAlert('error', t('tuning:toast.saveFailed', {
            message: t('tuning:firmwareCode', { code: res.save.code ?? 0 }),
          }))
        } else {
          showAlert('success', t('tuning:toast.presetApplied'))
        }
        return res
      } catch (err) {
        showAlert('error', t('tuning:toast.applyFailed', { message: formatArmError(err) }))
        return null
      } finally {
        setSaving(false)
      }
    },
    [loadSnapshot, showAlert, t],
  )

  const previewHyy = useCallback(
    async (path: string): Promise<TuningHyyPreview | null> => {
      setSaving(true)
      try {
        return await armClient.tuningHyyPreview(path)
      } catch (err) {
        showAlert('error', t('tuning:toast.previewFailed', { message: formatArmError(err) }))
        return null
      } finally {
        setSaving(false)
      }
    },
    [showAlert, t],
  )

  const applyHyy = useCallback(
    async (
      preview: TuningHyyPreview,
      flashSave: boolean,
      confirmAsymmetry: boolean,
    ): Promise<TuningHyyApplyResult | null> => {
      setSaving(true)
      try {
        const res = await armClient.tuningHyyApply(preview.path, flashSave, confirmAsymmetry)
        await loadSnapshot()
        return res
      } catch (err) {
        showAlert('error', t('tuning:toast.applyFailed', { message: formatArmError(err) }))
        return null
      } finally {
        setSaving(false)
      }
    },
    [loadSnapshot, showAlert, t],
  )

  const enabled = robot?.enabled === true
  const stateKnown = robot !== null
  const canEdit = connected && snapshot !== null && !saving && !loading

  return {
    catalog,
    catalogError,
    connected,
    enabled,
    stateKnown,
    snapshot,
    readError,
    loading,
    saving,
    canEdit,
    readableJoints,
    visibleJointParams,
    visibleGlobals,
    jointCells,
    globalCells,
    motionCells,
    maskValue: effectiveMask,
    maskChanged,
    maskFailure,
    baselineMask,
    diff,
    validationErrors,
    hasValidationErrors: validationErrors.length > 0,
    changedCount: diff.total,
    edits,
    setEdit,
    toggleFfBit,
    clearEdits,
    refresh,
    applyChanges,
    saveFlash,
    resetFactory,
    revertModel,
    exportPreset,
    previewPreset,
    applyPreset,
    previewHyy,
    applyHyy,
    showAlert,
  }
}

export type TuningState = ReturnType<typeof useTuningState>
