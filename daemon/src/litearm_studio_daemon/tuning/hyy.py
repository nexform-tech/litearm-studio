"""HYY/SE1 ``DeviceConfig.yaml`` parsing and mapping.

Ported from ``litearm-tool-stm32`` ``litetool/hyy_config.py`` at 8c95e95.

Only the identification output (``dynamics_parameters``) is mapped:

* ``joint[i].dynamics_parameters.fv/fc0/fc1`` → ``joints[i].friction_v/fc0/fc1``
  (0x26 items 9/10/11, catalog range-checked because the firmware clamps
  silently);
* ``joint[i].dynamics_parameters.{m,cm*,ix*}`` → model ``body[i+1]`` (0x30);
* ``joint[i].dynamics_parameters.jm`` → ``0x33``;
* commit via 0x32 with ``expected_mask = 0x2FE`` (body1..7 + jm).

Deliberately **not** mapped (and listed in the unmapped report with reasons):
``axis.smin/smax``, ``axis.torque_max``, ``robot_group.robot[0].gravity`` and
everything else that is not identification output.
"""
from __future__ import annotations

import hashlib
import math
import struct
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

import yaml

from . import catalog as C

MODEL_BODY_KEYS: Tuple[str, ...] = C.MODEL_BODY_KEYS
MODEL_ABS_MAX: float = C.MODEL_ABS_MAX

# Unmapped reason codes (the UI localizes them).
NO_PORT = "no_port"
KINEMATIC = "kinematic"
NON_RUNTIME = "non_runtime"
AXIS_FIXED = "axis_fixed"
HYY_CTRL_CFG = "hyy_ctrl_cfg"
UNREGISTERED = "unregistered"

#: Friction asymmetry sentinel: ratio > 2.0 **and** delta ≥ 0.05 Nm.
FC_ASYM_RATIO = 2.0
FC_ASYM_MIN_DELTA = 0.05


class HyyConfigError(ValueError):
    """Invalid DeviceConfig.yaml structure/value (structured, bilingual)."""

    def __init__(self, code: str, message: str, *, message_en: Optional[str] = None,
                 detail: Optional[Dict[str, Any]] = None):
        self.code = code
        self.params = dict(detail or {})
        self.message_en = message_en or message
        super().__init__(message)


def _fail(code: str, zh: str, en: str, **params: Any) -> HyyConfigError:
    return HyyConfigError(code, zh, message_en=en, detail=params)


@dataclass(frozen=True)
class HyyConfig:
    path: str
    sha256_16: str
    version: str
    serial: str
    description: str
    joints: List[dict]
    gravity: Tuple[float, float, float]
    raw_keys: Tuple[str, ...]


# ---------------------------------------------------------------------------
# Parse
# ---------------------------------------------------------------------------
def _req(d: Any, key: str, where: str) -> Any:
    if not isinstance(d, dict) or key not in d:
        raise _fail("missing_field",
                    f"{where} 缺字段 `{key}`",
                    f"{where} is missing field `{key}`",
                    where=where, key=key)
    return d[key]


def _num(d: Any, key: str, where: str) -> float:
    v = _req(d, key, where)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise _fail("not_numeric",
                    f"{where}.{key} 须为数值, 实际 {v!r}",
                    f"{where}.{key} must be a number, got {v!r}",
                    where=where, key=key, value=repr(v))
    f = float(v)
    if not math.isfinite(f):
        raise _fail("non_finite",
                    f"{where}.{key} 非有限 ({f})",
                    f"{where}.{key} is not finite ({f})",
                    where=where, key=key)
    return f


def _f32(v: Any) -> float:
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


def _walk_keys(obj: Any, prefix: str, out: List[str]) -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            _walk_keys(v, f"{prefix}.{k}" if prefix else str(k), out)
    elif isinstance(obj, list):
        if obj:
            _walk_keys(obj[0], f"{prefix}[]", out)
        else:
            out.append(f"{prefix}[]")
    else:
        out.append(prefix)


def parse_hyy_text(text: str, path: str = "") -> HyyConfig:
    try:
        raw = yaml.safe_load(text)
    except HyyConfigError:
        raise
    except Exception as e:  # noqa: BLE001
        raise _fail("parse_error",
                    f"读取/解析 yaml 失败: {e}",
                    f"Failed to read/parse YAML: {e}", error=str(e)) from e

    if not isinstance(raw, dict):
        raise _fail("top_not_object", "yaml 顶层须为对象", "The YAML top level must be an object")

    sha = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]

    ver = raw.get("version") or {}
    version = (".".join(str(ver.get(k, 0)) for k in ("major", "minor", "build"))
               if isinstance(ver, dict) else str(ver))

    rob = _req(_req(raw, "robot_group", "顶层"), "robot", "robot_group")
    if not isinstance(rob, list) or not rob:
        raise _fail("robot_list_empty",
                    "robot_group.robot 须为非空数组",
                    "robot_group.robot must be a non-empty array")
    r0 = rob[0]

    joints = _req(r0, "joint", "robot[0]")
    if not isinstance(joints, list) or len(joints) != C.NUM_JOINTS:
        got = len(joints) if isinstance(joints, list) else type(joints).__name__
        raise _fail("joint_count",
                    f"robot[0].joint 须为长度 {C.NUM_JOINTS} 的数组 (J1..J7, 顺序即关节号), 实际 {got}",
                    f"robot[0].joint must be an array of length {C.NUM_JOINTS} "
                    f"(J1..J7 in joint order), got {got}",
                    got=got, want=C.NUM_JOINTS)

    for i, j in enumerate(joints):
        where = f"joint[{i}] (J{i + 1})"
        if not isinstance(j, dict):
            raise _fail("joint_not_object", f"{where} 须为对象", f"{where} must be an object",
                        where=where)
        ax = _req(j, "axis", where)
        jid = ax.get("id") if isinstance(ax, dict) else None
        if jid is not None:
            try:
                jid_i = int(jid)
            except (TypeError, ValueError):
                raise _fail("not_numeric",
                            f"{where}: axis.id 须为整数, 实际 {jid!r}",
                            f"{where}: axis.id must be an integer, got {jid!r}",
                            where=where, key="axis.id", value=repr(jid)) from None
            if jid_i != i:
                raise _fail("axis_id_mismatch",
                            f"{where}: axis.id={jid_i} 与数组下标 {i} 不一致 —— "
                            "顺序即关节号, 拒绝导入",
                            f"{where}: axis.id={jid_i} does not match array index {i} — "
                            "array order defines the joint number, import refused",
                            where=where, jid=jid_i, index=i)
        d = _req(j, "dynamics_parameters", where)
        for k in MODEL_BODY_KEYS + ("fv", "fc0", "fc1", "jm"):
            _num(d, k, f"{where}.dynamics_parameters")
        lo = _num(ax, "smin", f"{where}.axis")
        hi = _num(ax, "smax", f"{where}.axis")
        if not lo < hi:
            raise _fail("smin_ge_smax",
                        f"{where}.axis: smin({lo}) 须 < smax({hi})",
                        f"{where}.axis: smin({lo}) must be < smax({hi})",
                        where=where, lo=lo, hi=hi)
        _num(ax, "torque_max", f"{where}.axis")
        _req(j, "kinematics_parameters", where)

    g = _req(r0, "gravity", "robot[0]")
    grav = tuple(_num(g, k, "robot[0].gravity") for k in ("x", "y", "z"))
    mag = math.sqrt(sum(v * v for v in grav))
    if mag < 1.0:
        raise _fail("zero_gravity",
                    f"robot[0].gravity 模长 {mag:.3f} < 1.0 m/s² —— 非法",
                    f"robot[0].gravity magnitude {mag:.3f} < 1.0 m/s² — invalid",
                    mag=mag)

    keys: List[str] = []
    _walk_keys(raw, "", keys)
    return HyyConfig(path=path, sha256_16=sha, version=version,
                     serial=str(raw.get("serial", "")),
                     description=str(raw.get("description", "")),
                     joints=list(joints), gravity=grav,  # type: ignore[arg-type]
                     raw_keys=tuple(sorted(set(keys))))


def parse_hyy_config(path: str) -> HyyConfig:
    try:
        # `newline=""` keeps the bytes as-is so the content hash matches the file.
        with open(path, "r", encoding="utf-8", newline="") as f:
            text = f.read()
    except HyyConfigError:
        raise
    except Exception as e:  # noqa: BLE001
        raise _fail("parse_error",
                    f"读取/解析 yaml 失败: {e}",
                    f"Failed to read/parse YAML: {e}", error=str(e)) from e
    return parse_hyy_text(text, path=path)


# ---------------------------------------------------------------------------
# Mapping
# ---------------------------------------------------------------------------
def _check_range(key: str, v: float, where: str) -> None:
    p = C.JOINT_BY_KEY.get(key) or C.GLOBAL_BY_KEY.get(key)
    if p is None:
        raise _fail("unknown_key",
                    f"{where}.{key} 不在参数目录中 (既非关节项也非全局项)",
                    f"{where}.{key} is not in the parameter catalog "
                    "(neither a joint nor a global parameter)",
                    where=where, key=key)
    err = C.check_value(p["lo"], p["hi"], v, label=f"{where}.{key}")
    if err:
        raise HyyConfigError(
            "out_of_range",
            C.format_validation_error(err, "zh"),
            message_en=C.format_validation_error(err, "en"),
            detail={"where": where, "key": key, "error": err},
        )


def to_snapshot(cfg: HyyConfig, baseline: Optional[dict]) -> Tuple[dict, dict, List[str]]:
    """Map the YAML onto a complete snapshot + model, using the device baseline."""
    if baseline is None:
        raise _fail("baseline_required",
                    "尚无设备基线 —— 请先刷新当前参数再导入 (导入需要基线补齐未映射字段)",
                    "No device baseline — refresh the current parameters first "
                    "(the import needs a baseline to fill unmapped fields)")
    if not isinstance(baseline, dict) or "joints" not in baseline or "global" not in baseline:
        raise _fail("baseline_required",
                    "尚无设备基线 —— 请先刷新当前参数再导入",
                    "No device baseline — refresh the current parameters first")

    joints: List[Dict[str, Any]] = []
    model_body: List[List[float]] = [[0.0] * len(MODEL_BODY_KEYS)
                                     for _ in range(C.NUM_JOINTS + 2)]
    model_jm: List[float] = [0.0] * C.NUM_JOINTS

    for i, j in enumerate(cfg.joints):
        where = f"J{i + 1}"
        d = j["dynamics_parameters"]
        fv, fc0, fc1 = _num(d, "fv", where), _num(d, "fc0", where), _num(d, "fc1", where)
        _check_range("friction_v", fv, where)
        _check_range("friction_fc0", fc0, where)
        _check_range("friction_fc1", fc1, where)

        base = dict(baseline["joints"][i])
        for k in C.JOINT_CTRL_KEYS:
            if base.get(k) is None:
                raise _fail("bench_baseline",
                            f"{where}.{k} 在设备基线上为空 —— 台架上 J2..J7 无读回值。"
                            "导入需要整臂基线",
                            f"{where}.{k} is empty in the device baseline — a bench has no "
                            "readback for J2..J7. The import needs a full-arm baseline",
                            where=where, key=k)
        base["friction_v"], base["friction_fc0"], base["friction_fc1"] = (
            _f32(fv), _f32(fc0), _f32(fc1))
        joints.append(base)
        model_body[i + 1] = [_f32(d[k]) for k in MODEL_BODY_KEYS]
        model_jm[i] = _f32(d["jm"])

    glob = {k: (list(v) if isinstance(v, list) else v)
            for k, v in baseline["global"].items()}
    snap = {"joints": joints, "global": glob}
    try:
        C.normalize_snapshot(snap)
    except C.SnapshotError as e:
        raise HyyConfigError(
            "validation",
            C.snapshot_error_message(e, "zh"),
            message_en=C.snapshot_error_message(e, "en"),
            detail={"error": e.code},
        ) from e
    model = {"body": model_body, "jm": model_jm}
    return snap, model, []


# ---------------------------------------------------------------------------
# Friction asymmetry sentinel
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class FrictionAsymmetry:
    joint: int
    fc0: float
    fc1: float

    @property
    def a(self) -> float:
        return abs(self.fc0)

    @property
    def b(self) -> float:
        return abs(self.fc1)

    @property
    def delta(self) -> float:
        return abs(self.a - self.b)

    @property
    def ratio(self) -> float:
        lo, hi = sorted((self.a, self.b))
        return math.inf if lo <= 0.0 else hi / lo

    @property
    def suspicious(self) -> bool:
        return self.ratio > FC_ASYM_RATIO and self.delta >= FC_ASYM_MIN_DELTA

    def wire(self) -> Dict[str, Any]:
        r = self.ratio
        return {
            "joint": self.joint,
            "fc0": self.fc0,
            "fc1": self.fc1,
            "a": self.a,
            "b": self.b,
            "delta": self.delta,
            "ratio": None if math.isinf(r) else r,
            "infinite": math.isinf(r),
            "suspicious": self.suspicious,
        }


def friction_asymmetry(cfg: HyyConfig) -> List[FrictionAsymmetry]:
    out: List[FrictionAsymmetry] = []
    for i, j in enumerate(cfg.joints):
        where = f"J{i + 1}"
        d = j["dynamics_parameters"]
        out.append(FrictionAsymmetry(joint=i + 1,
                                     fc0=_num(d, "fc0", where),
                                     fc1=_num(d, "fc1", where)))
    return out


def suspicious_joints(cfg: HyyConfig) -> List[FrictionAsymmetry]:
    return [x for x in friction_asymmetry(cfg) if x.suspicious]


# ---------------------------------------------------------------------------
# Unmapped report
# ---------------------------------------------------------------------------
MAPPED_KEYS = {
    "robot_group.robot[].joint[].dynamics_parameters.fv",
    "robot_group.robot[].joint[].dynamics_parameters.fc0",
    "robot_group.robot[].joint[].dynamics_parameters.fc1",
} | {f"robot_group.robot[].joint[].dynamics_parameters.{k}" for k in MODEL_BODY_KEYS} \
  | {"robot_group.robot[].joint[].dynamics_parameters.jm"}

UNMAPPED_REASONS: Dict[str, str] = {
    "version.major": NON_RUNTIME, "version.minor": NON_RUNTIME,
    "version.build": NON_RUNTIME,
    "serial": NON_RUNTIME, "description": NON_RUNTIME,
    "robot_group.robot[].model_solve": NON_RUNTIME,
    "robot_group.robot[].use_feedforward": NON_RUNTIME,
    "robot_group.robot[].use_jointsensor": NON_RUNTIME,
    "robot_group.robot[].encoder_mode": NON_RUNTIME,
    "robot_group.robot[].tool.x": KINEMATIC, "robot_group.robot[].tool.y": KINEMATIC,
    "robot_group.robot[].tool.z": KINEMATIC,
    "robot_group.robot[].tool.k": KINEMATIC, "robot_group.robot[].tool.p": KINEMATIC,
    "robot_group.robot[].tool.s": KINEMATIC,
    "robot_group.robot[].base.x": NON_RUNTIME, "robot_group.robot[].base.y": NON_RUNTIME,
    "robot_group.robot[].base.z": NON_RUNTIME,
    "robot_group.robot[].base.k": NON_RUNTIME, "robot_group.robot[].base.p": NON_RUNTIME,
    "robot_group.robot[].base.s": NON_RUNTIME,
    "robot_group.robot[].endlimit.tran_velocity_max": NON_RUNTIME,
    "robot_group.robot[].endlimit.tran_acceleration_max": NON_RUNTIME,
    "robot_group.robot[].endlimit.tran_jerk_max": NON_RUNTIME,
    "robot_group.robot[].endlimit.rot_velocity_max": NON_RUNTIME,
    "robot_group.robot[].endlimit.rot_acceleration_max": NON_RUNTIME,
    "robot_group.robot[].endlimit.rot_jerk_max": NON_RUNTIME,
}
for _k in ("theta", "d", "a", "alpha", "offset", "mdh", "flip"):
    UNMAPPED_REASONS[f"robot_group.robot[].joint[].kinematics_parameters.{_k}"] = KINEMATIC
for _k in ("id", "initial_offset", "initial_offset2", "sensor_offset", "sensor_offset2",
           "sigma", "direction", "direction2", "vmin", "vmax", "amin", "amax",
           "jmin", "jmax", "current_coeff", "torque_coeff", "sensor_coeff",
           "sensor_coeff2", "encoder_ruler", "encoder_ruler2", "gear_ratio"):
    UNMAPPED_REASONS[f"robot_group.robot[].joint[].axis.{_k}"] = AXIS_FIXED
for _k in ("fv2", "fv3"):
    UNMAPPED_REASONS[f"robot_group.robot[].joint[].dynamics_parameters.{_k}"] = NO_PORT
UNMAPPED_REASONS["robot_group.robot[].joint[].axis.smin"] = HYY_CTRL_CFG
UNMAPPED_REASONS["robot_group.robot[].joint[].axis.smax"] = HYY_CTRL_CFG
UNMAPPED_REASONS["robot_group.robot[].joint[].axis.torque_max"] = HYY_CTRL_CFG
UNMAPPED_REASONS["robot_group.robot[].gravity.x"] = HYY_CTRL_CFG
UNMAPPED_REASONS["robot_group.robot[].gravity.y"] = HYY_CTRL_CFG
UNMAPPED_REASONS["robot_group.robot[].gravity.z"] = HYY_CTRL_CFG


def unmapped_report(cfg: HyyConfig) -> List[Tuple[str, str]]:
    out: List[Tuple[str, str]] = []
    for k in cfg.raw_keys:
        if k in MAPPED_KEYS:
            continue
        out.append((k, UNMAPPED_REASONS.get(k, UNREGISTERED)))
    return out
