import catalogJson from '../../../daemon/src/litearm_studio_daemon/tuning/catalog_data.json'
import validationRulesJson from '../../../daemon/src/litearm_studio_daemon/tuning/validation_rules.json'
import type {
  TuningCatalog,
  TuningGlobalParam,
  TuningJointParam,
  TuningSnapshot,
  TuningValidationRules,
} from '@/lib/arm'

export const MOTION_PARAMS: TuningCatalog['motion'] = [
  {
    key: 'speed_limit', unit: 'rad/s', lo: 0.01, hi: 20.944, decimals: 3,
    hiByJoint: [6.283, 6.283, 5.864, 5.864, 20.944, 20.944, 20.944],
    label: { zh: 'speed_limit 命令速度上限', en: 'speed_limit command speed cap' },
    hint: { zh: '命令速度上限，须 ≤ vel_max。', en: 'Command speed cap; must be ≤ vel_max.' },
  },
  {
    key: 'vel_max', unit: 'rad/s', lo: 0.01, hi: 20.944, decimals: 3,
    hiByJoint: [6.283, 6.283, 5.864, 5.864, 20.944, 20.944, 20.944],
    label: { zh: 'vel_max 安全速度包络', en: 'vel_max safety speed envelope' },
    hint: { zh: '安全速度包络。', en: 'Safety speed envelope.' },
  },
  {
    key: 'acc_max', unit: 'rad/s²', lo: 0.1, hi: 1000, decimals: 2, hiByJoint: null,
    label: { zh: 'acc_max 加速度上限', en: 'acc_max acceleration cap' },
    hint: { zh: '加速度上限。', en: 'Acceleration cap.' },
  },
  {
    key: 'jerk', unit: 'rad/s³', lo: 0.1, hi: 10000, decimals: 1, hiByJoint: null,
    label: { zh: 'jerk 加加速度上限', en: 'jerk jerk cap' },
    hint: { zh: '加加速度上限。', en: 'Jerk cap.' },
  },
]

export function makeCatalog(): TuningCatalog {
  const raw = catalogJson as unknown as Omit<TuningCatalog, 'motion' | 'validation'>
  // Mirror catalog_wire(): tau_max carries the effective per-joint caps.
  const joints = raw.joints.map((p) =>
    p.key === 'tau_max' ? { ...p, hiByJoint: raw.tauHardMax.slice() } : p,
  )
  return {
    ...raw,
    joints,
    motion: MOTION_PARAMS,
    validation: validationRulesJson as unknown as TuningValidationRules,
  }
}

const JOINT_DEFAULTS: Record<string, number> = {
  kp: 50, kd: 2, tau_max: 10, q_min: -3, q_max: 3,
  friction: 0, ki: 10, i_max: 3, wall_stiff: 50, wall_damp: 2, wall_tau_max: 1,
  gravity_scale: 1, inertia_scale: 1, friction_v: 0.05, friction_fc0: 0.1,
  friction_fc1: -0.1, kd_extra: 0, drag_gain: 0.6, temp_warning_c: 100,
  temp_warning_cycles: 5, fb_stable_frames: 8, pos_margin_rad: 0.05,
  pos_recover_band_rad: 0.3, overspeed_factor: 1.5, pos_debounce_cycles: 5,
  overspeed_debounce_cycles: 5, follow_debounce_cycles: 5,
  motor_err_debounce_cycles: 20, hold_kp_scale: 0.6, hold_kd_scale: 1,
  zg_drag_kd: 0.1, following_error: 2, jf_vel_max: 5,
}

export function makeSnapshot(overrides: Partial<TuningSnapshot> = {}): TuningSnapshot {
  const catalog = makeCatalog()
  const joints = Array.from({ length: 7 }, (_, j) => {
    const row: Record<string, number | null> = {}
    for (const p of catalog.joints) row[p.key] = JOINT_DEFAULTS[p.key] ?? 1
    if (j === 0) row.kp = 50
    return row
  })
  return {
    joints,
    global: {
      fric_db: 0.02,
      wall_margin: 0.02,
      friction_slew: 60,
      friction_model: 1,
      fric_v2_eps: 0.05,
      drag_db: 0,
      wall_fw_kd: 0.8,
      hold_kp_gain: 2,
      watchdog_timeout_s: 0.1,
      fb_stale_s: 0.08,
      status_rate_hz: 100,
      ff_mask: 447,
    },
    supported: {
      vec: catalog.joints.filter((p) => p.kind === 'vec').map((p) => p.item),
      scalar: catalog.globals.map((g) => g.item),
    },
    readableJoints: 7,
    motion: {
      supported: true,
      joints: Array.from({ length: 7 }, (_, idx) => ({
        idx, speed_limit: 4, vel_max: 4, acc_max: 16, jerk: 320,
      })),
    },
    modelSupported: true,
    ...overrides,
  }
}

export function jointParam(catalog: TuningCatalog, key: string): TuningJointParam {
  return catalog.joints.find((p) => p.key === key)!
}

export function globalParam(catalog: TuningCatalog, key: string): TuningGlobalParam {
  return catalog.globals.find((p) => p.key === key)!
}
