"""Framework-neutral parameter catalog, validation and snapshot helpers.

The table mirrors the firmware clamps (``litearm-stm32`` ``params.c`` /
``flash_store.c``).  The same data is served to the UI via ``tuning_catalog`` so
inline validation and daemon-side validation cannot diverge.

Data lives in ``catalog_data.json`` (generated from ``litearm-tool-stm32``
8c95e95, zh + en metadata) and ``validation_rules.json`` (model values and
relation rules shared with the UI).  This module adds the motion-limit catalog
and the pure validation / normalization functions.
"""
from __future__ import annotations

import json
import math
import struct
from functools import lru_cache
from importlib import resources
from typing import Any, Dict, Iterable, List, Optional, Tuple


@lru_cache(maxsize=1)
def _data() -> Dict[str, Any]:
    raw = resources.files(__package__).joinpath("catalog_data.json").read_text("utf-8")
    return json.loads(raw)


@lru_cache(maxsize=1)
def _validation_rules() -> Dict[str, Any]:
    raw = resources.files(__package__).joinpath("validation_rules.json").read_text("utf-8")
    return json.loads(raw)


DATA: Dict[str, Any] = _data()
VALIDATION_RULES: Dict[str, Any] = _validation_rules()
MODEL_VALUES: Tuple[float, ...] = tuple(
    float(v) for v in VALIDATION_RULES["modelValues"])
LIMITS_RULE: Dict[str, Any] = dict(VALIDATION_RULES["relations"]["limits"])
MOTION_RULE: Dict[str, Any] = dict(VALIDATION_RULES["relations"]["motion"])

NUM_JOINTS: int = int(DATA["numJoints"])
FF_ALL_MASK: int = int(DATA["ffAllMask"])
FF_BITS: List[Dict[str, Any]] = list(DATA["ffBits"])
TAU_HARD_MAX: Tuple[float, ...] = tuple(float(v) for v in DATA["tauHardMax"])
SPEED_HW_MAX: Tuple[float, ...] = tuple(float(v) for v in DATA["speedHwMax"])
JOINT_PARAMS: List[Dict[str, Any]] = list(DATA["joints"])
GLOBAL_PARAMS: List[Dict[str, Any]] = list(DATA["globals"])
JOINT_BY_KEY: Dict[str, Dict[str, Any]] = {p["key"]: p for p in JOINT_PARAMS}
GLOBAL_BY_KEY: Dict[str, Dict[str, Any]] = {p["key"]: p for p in GLOBAL_PARAMS}
MODEL: Dict[str, Any] = dict(DATA["model"])

JOINT_CTRL_KEYS = ("kp", "kd", "tau_max", "q_min", "q_max")
JOINT_VEC_KEYS = [p["key"] for p in JOINT_PARAMS if p["kind"] == "vec"]
JOINT_VEC_ITEM_BY_KEY = {p["key"]: int(p["item"]) for p in JOINT_PARAMS
                         if p["kind"] == "vec"}
JOINT_VEC_KEY_BY_ITEM = {v: k for k, v in JOINT_VEC_ITEM_BY_KEY.items()}

MODEL_BODY_KEYS: Tuple[str, ...] = tuple(MODEL["bodyKeys"])
MODEL_NBODY: int = int(MODEL["nbody"])
MODEL_JM_N: int = int(MODEL["jmN"])
MODEL_BODY_PARAMS: int = len(MODEL_BODY_KEYS)
MODEL_BODY_DECIMALS: int = int(MODEL["bodyDecimals"])
MODEL_ABS_MAX: float = float(MODEL["absMax"])
MODEL_MASK_WRITTEN: int = int(MODEL["maskWritten"])

FF_MASK_SCALAR_ITEM = 9

# ---------------------------------------------------------------------------
# Motion limits (0x0D / 0x0E, RAM-only)
# ---------------------------------------------------------------------------
MOTION_PARAMS: List[Dict[str, Any]] = [
    {
        "key": "speed_limit", "unit": "rad/s", "lo": 0.01, "hi": max(SPEED_HW_MAX),
        "decimals": 3, "hiByJoint": list(SPEED_HW_MAX),
        "label": {"zh": "命令速度上限", "en": "Command speed cap"},
        "hint": {
            "zh": "运动命令的速度上限，不能超过 vel_max。",
            "en": "Maximum commanded speed; must not exceed vel_max.",
        },
    },
    {
        "key": "vel_max", "unit": "rad/s", "lo": 0.01, "hi": max(SPEED_HW_MAX),
        "decimals": 3, "hiByJoint": list(SPEED_HW_MAX),
        "label": {"zh": "安全速度包络", "en": "Safety speed envelope"},
        "hint": {
            "zh": "速度包络和超速判据的基准，上限由关节硬件决定。",
            "en": "Reference for the speed envelope and overspeed check; upper bound is set by the joint hardware.",
        },
    },
    {
        "key": "acc_max", "unit": "rad/s²", "lo": 0.10, "hi": 1000.0,
        "decimals": 2, "hiByJoint": None,
        "label": {"zh": "加速度上限", "en": "Acceleration cap"},
        "hint": {"zh": "运动加速度上限，单位 rad/s²。", "en": "Maximum motion acceleration in rad/s²."},
    },
    {
        "key": "jerk", "unit": "rad/s³", "lo": 0.10, "hi": 10000.0,
        "decimals": 1, "hiByJoint": None,
        "label": {"zh": "加加速度上限", "en": "Jerk cap"},
        "hint": {"zh": "运动加加速度上限，单位 rad/s³。", "en": "Maximum motion jerk in rad/s³."},
    },
]
MOTION_KEYS = tuple(p["key"] for p in MOTION_PARAMS)
MOTION_BY_KEY = {p["key"]: p for p in MOTION_PARAMS}

SCALAR_KEYS = {
    "fric_db", "wall_margin", "friction_slew", "fric_v2_eps",
    "drag_db", "wall_fw_kd", "hold_kp_gain",
    "watchdog_timeout_s", "fb_stale_s", "status_rate_hz",
}
ARRAY_KEYS: set[str] = set()


def _wire_joint(jp: Dict[str, Any]) -> Dict[str, Any]:
    """Per-joint catalog entry with the effective upper caps baked in.

    ``tau_max`` is also capped by :data:`TAU_HARD_MAX`; emitting that cap as
    ``hiByJoint`` lets the UI use the same rule as :func:`check_joint` without
    knowing the parameter by name.
    """
    out = dict(jp)
    if jp["key"] == "tau_max":
        base = jp.get("hiByJoint")
        out["hiByJoint"] = [
            min(float(base[i]) if base and i < len(base) else float(jp["hi"]),
                float(TAU_HARD_MAX[i]))
            for i in range(len(TAU_HARD_MAX))
        ]
    return out


def catalog_wire() -> Dict[str, Any]:
    """The payload served to the UI: the bilingual parameter catalog + rules."""
    return {
        "numJoints": NUM_JOINTS,
        "ffAllMask": FF_ALL_MASK,
        "ffBits": FF_BITS,
        "tauHardMax": list(TAU_HARD_MAX),
        "speedHwMax": list(SPEED_HW_MAX),
        "joints": [_wire_joint(p) for p in JOINT_PARAMS],
        "globals": GLOBAL_PARAMS,
        "motion": MOTION_PARAMS,
        "model": MODEL,
        "validation": VALIDATION_RULES,
    }


# ---------------------------------------------------------------------------
# Number helpers
# ---------------------------------------------------------------------------
def f32(v: Any) -> float:
    """Fold a Python double to the float32 the firmware stores."""
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


def _fmt(v: float) -> str:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    if math.isfinite(f) and f == int(f):
        return str(int(f))
    return repr(f)


def bits_to_mask(bits: Iterable[Any]) -> int:
    m = 0
    for i, on in enumerate(bits):
        if on:
            m |= 1 << i
    return m & FF_ALL_MASK


def mask_to_bits(mask: int) -> List[bool]:
    m = int(mask) & FF_ALL_MASK
    return [bool(m & (1 << i)) for i in range(len(FF_BITS))]


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------
def check_value(lo: float, hi: float, v: Any, *, model: bool = False,
                choices: Tuple[float, ...] = (), integer: bool = False,
                label: str = "") -> Optional[Dict[str, Any]]:
    """Validate one numeric value.  Returns an error dict or ``None``.

    Boundaries compare in float32 because that is what the firmware compares
    against (``float32(20.944)`` is slightly above the decimal value).
    """
    label = label or "value"
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return {"code": "not_number", "label": label, "value": repr(v)}
    raw = float(v)
    if math.isnan(raw):
        return {"code": "nan", "label": label}
    if not math.isfinite(raw):
        return {"code": "not_finite", "label": label, "value": raw}
    f = f32(raw)
    if model:
        if f in tuple(f32(v) for v in MODEL_VALUES):
            return None
        return {"code": "model", "label": label, "value": f}
    if choices:
        if f in tuple(f32(float(c)) for c in choices):
            return None
        return {"code": "choices", "label": label, "value": f,
                "choices": [float(c) for c in choices]}
    if integer and f != float(int(f)):
        return {"code": "integer", "label": label, "value": f}
    if not (f32(lo) <= f <= f32(hi)):
        return {"code": "range", "label": label, "value": f,
                "lo": float(lo), "hi": float(hi)}
    return None


def check_joint(jp: Dict[str, Any], v: Any, joint_idx: int = 0) -> Optional[Dict[str, Any]]:
    label = f"J{joint_idx + 1}.{jp['key']}"
    hi = float(jp["hi"])
    by_joint = jp.get("hiByJoint")
    if by_joint and 0 <= joint_idx < len(by_joint):
        hi = float(by_joint[joint_idx])
    if jp["key"] == "tau_max" and 0 <= joint_idx < len(TAU_HARD_MAX):
        hi = min(hi, TAU_HARD_MAX[joint_idx])
    return check_value(jp["lo"], hi, v, integer=bool(jp.get("integer")),
                       label=label)


def _relation_violated(rule: Dict[str, Any], left: float, right: float) -> bool:
    return left >= right if rule.get("strict") else left > right


def check_joint_limits_relation(joint: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    qmin = joint.get(LIMITS_RULE["leftKey"])
    qmax = joint.get(LIMITS_RULE["rightKey"])
    if (qmin is not None and qmax is not None
            and _relation_violated(LIMITS_RULE, float(qmin), float(qmax))):
        return {"code": "limits_relation", "qmin": float(qmin), "qmax": float(qmax)}
    return None


def check_motion(joint_idx: int, values: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Validate one joint's 0x0D motion limits (all four fields, atomic)."""
    parsed: Dict[str, float] = {}
    for mp in MOTION_PARAMS:
        key = mp["key"]
        if key not in values:
            return {"code": "not_number", "label": f"J{joint_idx + 1}.{key}",
                    "value": repr(None)}
        hi = float(mp["hi"])
        by_joint = mp.get("hiByJoint")
        if by_joint and 0 <= joint_idx < len(by_joint):
            hi = float(by_joint[joint_idx])
        err = check_value(mp["lo"], hi, values[key],
                          label=f"J{joint_idx + 1}.{key}")
        if err:
            return err
        parsed[key] = float(values[key])
    left, right = MOTION_RULE["leftKey"], MOTION_RULE["rightKey"]
    if _relation_violated(MOTION_RULE, parsed[left], parsed[right]):
        return {"code": "motion_relation", "label": f"J{joint_idx + 1}",
                "speed_limit": parsed[left], "vel_max": parsed[right]}
    return None


def format_validation_error(err: Dict[str, Any], lang: str = "zh") -> str:
    """Human-readable text for an error dict from :func:`check_value`."""
    code = err.get("code")
    label = err.get("label", "value")
    value = _fmt(err.get("value")) if "value" in err else ""
    if lang == "en":
        if code == "not_number":
            return f"{label} must be a number"
        if code == "nan":
            return f"{label} is NaN"
        if code == "not_finite":
            return f"{label} must be finite"
        if code == "model":
            return f"{label} friction model allows only 0/1/2"
        if code == "choices":
            return f"{label} allows only {', '.join(_fmt(c) for c in err['choices'])}"
        if code == "integer":
            return f"{label} must be an integer (got {value})"
        if code == "range":
            return f"{label}={value} is out of range [{_fmt(err['lo'])}, {_fmt(err['hi'])}]"
        if code == "limits_relation":
            return f"Invalid limits: q_min({_fmt(err['qmin'])}) ≥ q_max({_fmt(err['qmax'])})"
        if code == "motion_relation":
            return (f"{label}: speed_limit({_fmt(err['speed_limit'])}) must be ≤ "
                    f"vel_max({_fmt(err['vel_max'])})")
    else:
        if code == "not_number":
            return f"{label} 须为数值"
        if code == "nan":
            return f"{label} 为 NaN"
        if code == "not_finite":
            return f"{label} 须为有限数值"
        if code == "model":
            return f"{label} 摩擦模型仅允许 0/1/2"
        if code == "choices":
            return f"{label} 仅允许 {', '.join(_fmt(c) for c in err['choices'])}"
        if code == "integer":
            return f"{label} 必须为整数 (实际 {value})"
        if code == "range":
            return f"{label}={value} 超出范围 [{_fmt(err['lo'])}, {_fmt(err['hi'])}]"
        if code == "limits_relation":
            return f"关节限位非法: q_min({_fmt(err['qmin'])}) ≥ q_max({_fmt(err['qmax'])})"
        if code == "motion_relation":
            return (f"{label}: speed_limit({_fmt(err['speed_limit'])}) 必须 ≤ "
                    f"vel_max({_fmt(err['vel_max'])})")
    return str(err)


class SnapshotError(ValueError):
    """Structure/value error in a preset snapshot (structured, bilingual)."""

    def __init__(self, code: str, **params: Any):
        self.code = code
        self.params = params
        super().__init__(snapshot_error_message(self, "zh"))


def snapshot_error_message(exc: SnapshotError, lang: str = "zh") -> str:
    code, p = exc.code, exc.params
    if code == "validation":
        return format_validation_error(p["err"], lang)
    if lang == "en":
        if code == "top_not_object":
            return "The parameter file's top level must be an object (joints + global)"
        if code == "joints_shape":
            return f"joints must be an array of length {p['n']} (J1..J7 in joint order)"
        if code == "joint_not_object":
            return f"joints[{p['i']}] must be an object"
        if code == "joint_name_mismatch":
            return f"joints[{p['i']}].name should be J{p['axis']}, got {p['name']}"
        if code == "limits_relation":
            return (f"J{p['i'] + 1}: invalid limits: q_min({_fmt(p['qmin'])}) ≥ "
                    f"q_max({_fmt(p['qmax'])})")
        if code == "global_not_object":
            return "global must be an object"
        if code == "array_shape":
            return f"global.{p['key']} must be an array of length {p['n']}"
        if code == "ff_mask_not_int":
            return "global.ff_mask must be an integer"
        if code == "ff_mask_range":
            return (f"global.ff_mask must be an integer in [0, {p['mask']}], "
                    f"got {p['value']}")
    else:
        if code == "top_not_object":
            return "参数文件顶层须为对象 (joints + global)"
        if code == "joints_shape":
            return f"joints 须为长度 {p['n']} 的数组 (J1..J7, 顺序即关节号)"
        if code == "joint_not_object":
            return f"joints[{p['i']}] 须为对象"
        if code == "joint_name_mismatch":
            return f"joints[{p['i']}].name 应为 J{p['axis']}, 实际 {p['name']}"
        if code == "limits_relation":
            return (f"J{p['i'] + 1}: 关节限位非法: q_min({_fmt(p['qmin'])}) ≥ "
                    f"q_max({_fmt(p['qmax'])})")
        if code == "global_not_object":
            return "global 须为对象"
        if code == "array_shape":
            return f"global.{p['key']} 须为长度 {p['n']} 的数组"
        if code == "ff_mask_not_int":
            return "global.ff_mask 须为整数"
        if code == "ff_mask_range":
            return (f"global.ff_mask 须为 [0, {p['mask']}] 的整数, 实际 {p['value']}")
    return str(exc)


# ---------------------------------------------------------------------------
# Snapshot normalization / diff
# ---------------------------------------------------------------------------
def joint_default(j: Dict[str, Any]) -> Dict[str, Any]:
    return {p["key"]: j.get(p["key"]) for p in JOINT_PARAMS}


def normalize_snapshot(raw: Any) -> Dict[str, Any]:
    """Normalize a parsed YAML/JSON preset.  Missing keys stay ``None``."""
    if not isinstance(raw, dict):
        raise SnapshotError("top_not_object")
    joints_raw = raw.get("joints")
    if not isinstance(joints_raw, (list, tuple)) or len(joints_raw) != NUM_JOINTS:
        raise SnapshotError("joints_shape", n=NUM_JOINTS)
    joints: List[Dict[str, Any]] = []
    for i, jr in enumerate(joints_raw):
        if not isinstance(jr, dict):
            raise SnapshotError("joint_not_object", i=i)
        name = jr.get("name")
        if name is not None and str(name) != f"J{i + 1}":
            raise SnapshotError("joint_name_mismatch", i=i, axis=i + 1, name=repr(name))
        jd = joint_default(jr)
        for p in JOINT_PARAMS:
            v = jd[p["key"]]
            if v is None:
                continue
            err = check_joint(p, v, joint_idx=i)
            if err:
                raise SnapshotError("validation", err=err)
        rel = check_joint_limits_relation(jd)
        if rel:
            raise SnapshotError("limits_relation", i=i,
                                qmin=rel["qmin"], qmax=rel["qmax"])
        joints.append(jd)

    gr = raw.get("global")
    if not isinstance(gr, dict):
        raise SnapshotError("global_not_object")
    glob: Dict[str, Any] = {}
    for key in SCALAR_KEYS:
        gp = GLOBAL_BY_KEY[key]
        if key not in gr:
            continue
        err = check_value(gp["lo"], gp["hi"], gr[key],
                          choices=tuple(gp.get("choices") or ()),
                          label=f"global.{key}")
        if err:
            raise SnapshotError("validation", err=err)
        glob[key] = float(gr[key])
    for key in ARRAY_KEYS:
        gp = GLOBAL_BY_KEY[key]
        if key not in gr:
            continue
        arr = gr.get(key)
        if not isinstance(arr, (list, tuple)) or len(arr) != len(gp["subs"]):
            raise SnapshotError("array_shape", key=key, n=len(gp["subs"]))
        vals = []
        for k, v in enumerate(arr):
            err = check_value(gp["lo"], gp["hi"], v, label=f"global.{key}[{k}]")
            if err:
                raise SnapshotError("validation", err=err)
            vals.append(float(v))
        glob[key] = vals
    if "friction_model" in gr:
        err = check_value(0, 1, gr["friction_model"], model=True,
                          label="global.friction_model")
        if err:
            raise SnapshotError("validation", err=err)
        glob["friction_model"] = int(gr["friction_model"])
    if "ff_mask" in gr:
        fm = gr["ff_mask"]
        if isinstance(fm, bool) or not isinstance(fm, (int, float)):
            raise SnapshotError("ff_mask_not_int")
        fmi = int(fm)
        if fmi != float(fm) or not (0 <= fmi <= FF_ALL_MASK):
            raise SnapshotError("ff_mask_range", mask=FF_ALL_MASK, value=fm)
        glob["ff_mask"] = fmi
    return {"joints": joints, "global": glob}


def merge_snapshot(base: Dict[str, Any], overlay: Dict[str, Any]) -> Dict[str, Any]:
    """Fill missing (``None``/absent) overlay keys from the device baseline."""
    joints = []
    for i in range(NUM_JOINTS):
        b = base["joints"][i] if i < len(base["joints"]) else {}
        o = overlay["joints"][i] if i < len(overlay["joints"]) else {}
        row = {}
        for p in JOINT_PARAMS:
            key = p["key"]
            ov = o.get(key)
            row[key] = ov if ov is not None else b.get(key)
        joints.append(row)
    glob = {}
    bg = base.get("global", {})
    og = overlay.get("global", {})
    for gp in GLOBAL_PARAMS:
        key = gp["key"]
        ov = og.get(key)
        if ov is not None:
            glob[key] = list(ov) if isinstance(ov, list) else ov
        elif key in bg:
            glob[key] = list(bg[key]) if isinstance(bg[key], list) else bg[key]
    if og.get("ff_mask") is not None:
        glob["ff_mask"] = int(og["ff_mask"])
    elif bg.get("ff_mask") is not None:
        glob["ff_mask"] = int(bg["ff_mask"])
    return {"joints": joints, "global": glob}


def snapshot_flat(snap: Dict[str, Any]) -> Dict[str, Any]:
    flat: Dict[str, Any] = {}
    for i, jd in enumerate(snap["joints"]):
        for p in JOINT_PARAMS:
            v = jd.get(p["key"])
            if v is not None:
                flat[f"J{i + 1}.{p['key']}"] = float(v)
    g = snap.get("global", {})
    for p in GLOBAL_PARAMS:
        v = g.get(p["key"])
        if v is None:
            continue
        if p["isArray"]:
            for k in range(len(p["subs"])):
                flat[f"global.{p['key']}[{k}]"] = float(v[k])
        else:
            flat[f"global.{p['key']}"] = float(v)
    if g.get("ff_mask") is not None:
        flat["global.ff_mask"] = int(g["ff_mask"])
    return flat


def leaf_decimals(label: str) -> int:
    if label.startswith("B") or label.startswith("jm."):
        return MODEL_BODY_DECIMALS
    if label.startswith("J"):
        key = label.split(".", 1)[1]
        return int(JOINT_BY_KEY[key]["decimals"])
    if label.startswith("global."):
        rest = label[len("global."):]
        if rest == "ff_mask":
            return 0
        key = rest.split("[", 1)[0]
        return int(GLOBAL_BY_KEY[key]["decimals"])
    return 4


def same_leaf(label: str, a: Any, b: Any) -> bool:
    """Compare snapshot leaves at firmware precision (float32; int for ff_mask)."""
    if a is None or b is None:
        return a is b
    if label.endswith("ff_mask"):
        return int(a) == int(b)
    return f32(a) == f32(b)


def diff_snapshots(old: Optional[Dict[str, Any]],
                   new: Dict[str, Any]) -> List[Tuple[str, Any, Any]]:
    if old is None:
        return [(lab, None, v) for lab, v in snapshot_flat(new).items()]
    fo, fn = snapshot_flat(old), snapshot_flat(new)
    out: List[Tuple[str, Any, Any]] = []
    for lab, ov in fo.items():
        nv = fn.get(lab)
        if not same_leaf(lab, ov, nv):
            out.append((lab, ov, nv))
    for lab, nv in fn.items():
        if lab not in fo:
            out.append((lab, None, nv))
    return out


def fmt_value(label: str, v: Any) -> str:
    if v is None:
        return "—"
    if label.endswith("ff_mask"):
        return f"{int(v)} (0x{int(v):X})"
    try:
        return f"{float(v):.{leaf_decimals(label)}f}"
    except (TypeError, ValueError):
        return str(v)


def is_safety_key(key: str) -> bool:
    """Whether a flattened leaf label names a safety field."""
    if key.startswith("J"):
        p = JOINT_BY_KEY.get(key.split(".", 1)[1])
    elif key.startswith("global."):
        p = GLOBAL_BY_KEY.get(key[len("global."):].split("[", 1)[0])
    else:
        p = None
    return bool(p and p.get("safety"))
