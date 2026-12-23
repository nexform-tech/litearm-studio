"""Parameter read/write wrappers over ``litearm.Arm``.

Shape layer: the UI wants one ``(ok, code)`` per write port so a failure can be
marked on the exact cell; the SDK raises instead.  Everything here runs on the
session's command executor thread (the only thread that touches the arm).

Ported from ``litearm-tool-stm32`` ``litetool/params_io.py`` at 8c95e95, with
bilingual errors.
"""
from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional, Tuple

import yaml

import litearm as pa

from ..errors import TuningError
from . import catalog as C

Result = Tuple[bool, Optional[int]]

#: Probe upper bound: firmware 1.14.3 has vec 1..31 and scalar 1..34.  An
#: unsupported item answers immediately with ``ERR{cmd,0x02}`` (not a timeout),
#: so probing a few extra items is a cheap round trip.
PROBE_MAX_ITEM = 34


def err_text(code: Optional[int], lang: str = "zh") -> str:
    if code is None:
        return "timeout / no reply" if lang == "en" else "超时/无应答"
    table_zh = {
        0x00: "固件无此命令（未实现）",
        0x01: "载荷过短（参数校验不通过，未执行）",
        0x02: "数值非法（NaN/超限），固件已拒绝",
        0x03: "未就绪/未使能（反馈未齐可重试；运动命令需先 enable）",
        0x04: "需先 disable（先失磁再做此操作）",
        0x05: "忙（上一条命令/IK 求解仍在执行）",
        0x06: "锁存中，须先 reset 复位（EMERGENCY/单轴故障，重试无效）",
        0x07: "掩码不符（本会话漏写或写错了 body）",
    }
    table_en = {
        0x00: "firmware has no such command (not implemented)",
        0x01: "payload too short (parameter check failed, not executed)",
        0x02: "invalid value (NaN/out of range), rejected by firmware",
        0x03: "not ready / not enabled (retry once feedback is complete; motion needs enable)",
        0x04: "must disable first (drop torque before this operation)",
        0x05: "busy (previous command / IK still running)",
        0x06: "latched, reset first (EMERGENCY / axis fault; retrying does nothing)",
        0x07: "mask mismatch (a body was missing or wrong in this session)",
    }
    if lang == "en":
        return table_en.get(code, f"code 0x{code:02X}")
    return table_zh.get(code, f"code 0x{code:02X}")


def _call(fn: Callable[[], Any]) -> Result:
    try:
        fn()
        return True, None
    except pa.CommandRejectedError as e:
        return False, getattr(e, "code", None)
    except Exception:  # noqa: BLE001 - timeout/link errors all become None
        return False, None


# --------------------------------------------------------------------------
# Single write ports
# --------------------------------------------------------------------------
def set_joint_param(arm: Any, idx: int, kp: float, kd: float, tau_max: float) -> Result:
    return _call(lambda: arm.params.set_joint_param(idx, kp, kd, tau_max))


def set_joint_limits(arm: Any, idx: int, q_min: float, q_max: float) -> Result:
    return _call(lambda: arm.params.set_joint_limits(idx, q_min, q_max))


def set_joint_motion(arm: Any, idx: int, speed_limit: float, vel_max: float,
                     acc_max: float, jerk: float) -> Result:
    return _call(lambda: arm.params.set_joint_motion(
        idx, speed_limit, vel_max, acc_max, jerk))


def set_ff_vec(arm: Any, item: int, values: List[float]) -> Result:
    return _call(lambda: arm.set_ff_vec(item, values))


def set_ff_scalar(arm: Any, item: int, sub: int, value: float) -> Result:
    return _call(lambda: arm.set_ff_scalar(item, sub, value))


def set_ff_mask(arm: Any, mask: int) -> Result:
    return _call(lambda: arm.set_ff_mask(mask))


def ff_preset(arm: Any, preset: int) -> Result:
    return _call(lambda: arm.ff_preset(preset))


def save_params(arm: Any, timeout: float = 6.0) -> Result:
    return _call(lambda: arm.save_params())


def reset_factory(arm: Any) -> Result:
    return _call(lambda: arm.params.reset_factory())


# --------------------------------------------------------------------------
# Readback
# --------------------------------------------------------------------------
def n_readable(arm: Any) -> int:
    """How many joints this bench actually has (clamped to the 7-column table)."""
    return max(0, min(C.NUM_JOINTS, int(getattr(arm, "n", 0) or 0)))


def _all_joint_keys() -> List[str]:
    return list(C.JOINT_CTRL_KEYS) + list(C.JOINT_VEC_KEYS)


def _is_unsupported(e: BaseException) -> bool:
    """``ERR{cmd,0x00}`` (no command) or ``ERR{cmd,0x02}`` (no such item)."""
    code = getattr(e, "code", -1)
    return isinstance(code, int) and not isinstance(code, bool) and code in (0x00, 0x02)


def _read_failed(what: str, exc: BaseException) -> TuningError:
    return TuningError(
        "read_failed",
        f"参数读回失败 ({what}): {exc}",
        message_en=f"Parameter read failed ({what}): {exc}",
        detail={"what": what},
    )


def _probe_vec(arm: Any) -> Dict[int, List[float]]:
    try:
        first = arm.get_ff_vec(1, timeout=0.5).value
    except pa.CommandRejectedError as e:
        if _is_unsupported(e):
            raise TuningError(
                "readback_unsupported",
                "固件不支持参数读回 (0x2B) —— 需更新固件",
                message_en="This firmware does not support parameter readback (0x2B) — update the firmware",
            ) from e
        raise _read_failed("get_ff_vec item 1", e) from e
    except Exception as e:  # noqa: BLE001
        raise _read_failed("get_ff_vec item 1", e) from e
    out: Dict[int, List[float]] = {1: [float(x) for x in first]}
    for item in range(2, PROBE_MAX_ITEM + 1):
        try:
            out[item] = [float(x) for x in arm.get_ff_vec(item, timeout=0.5).value]
        except pa.CommandRejectedError as e:
            if _is_unsupported(e):
                continue
            raise _read_failed(f"get_ff_vec item {item}", e) from e
        except Exception as e:  # noqa: BLE001
            raise _read_failed(f"get_ff_vec item {item}", e) from e
    return out


def _probe_scalar(arm: Any) -> Dict[int, float]:
    try:
        first = arm.get_ff_scalar(1, 0, timeout=0.5).value
    except pa.CommandRejectedError as e:
        if _is_unsupported(e):
            raise TuningError(
                "readback_unsupported",
                "固件不支持参数读回 (0x2C) —— 需更新固件",
                message_en="This firmware does not support parameter readback (0x2C) — update the firmware",
            ) from e
        raise _read_failed("get_ff_scalar item 1", e) from e
    except Exception as e:  # noqa: BLE001
        raise _read_failed("get_ff_scalar item 1", e) from e
    out: Dict[int, float] = {1: float(first)}
    for item in range(2, PROBE_MAX_ITEM + 1):
        if item == C.FF_MASK_SCALAR_ITEM:
            continue
        try:
            out[item] = float(arm.get_ff_scalar(item, 0, timeout=0.5).value)
        except pa.CommandRejectedError as e:
            if _is_unsupported(e):
                continue
            raise _read_failed(f"get_ff_scalar item {item}", e) from e
        except Exception as e:  # noqa: BLE001
            raise _read_failed(f"get_ff_scalar item {item}", e) from e
    return out


def read_snapshot(arm: Any) -> Dict[str, Any]:
    """Read every parameter the board actually supports, and report its capability set."""
    n = n_readable(arm)
    joints: List[Dict[str, Any]] = [dict.fromkeys(_all_joint_keys())
                                    for _ in range(C.NUM_JOINTS)]
    for j in range(n):
        try:
            jp = arm.params.get_joint_param(j).value
        except Exception as e:  # noqa: BLE001
            raise _read_failed(f"get_joint_param J{j + 1}", e) from e
        joints[j].update(kp=jp.kp, kd=jp.kd, tau_max=jp.tau_max,
                         q_min=jp.q_min, q_max=jp.q_max)

    vec = _probe_vec(arm)
    for p in C.JOINT_PARAMS:
        if p["kind"] != "vec" or p["item"] not in vec:
            continue
        vals = vec[p["item"]]
        for j in range(min(len(vals), n)):
            joints[j][p["key"]] = vals[j]

    scalar = _probe_scalar(arm)
    glob: Dict[str, Any] = {}
    for gp in C.GLOBAL_PARAMS:
        if gp["item"] not in scalar:
            continue
        if gp["isArray"]:
            try:
                glob[gp["key"]] = [
                    float(arm.get_ff_scalar(gp["item"], sub, timeout=0.5).value)
                    for sub in gp["subs"]
                ]
            except Exception as e:  # noqa: BLE001
                raise _read_failed(f"get_ff_scalar {gp['key']}", e) from e
        else:
            v = scalar[gp["item"]]
            glob[gp["key"]] = int(round(v)) if gp["model"] else float(v)
    try:
        glob["ff_mask"] = int(arm.get_ff_mask(timeout=0.5)) & C.FF_ALL_MASK
    except Exception as e:  # noqa: BLE001
        raise _read_failed("get_ff_mask", e) from e
    return {
        "joints": joints,
        "global": glob,
        "supported": {"vec": sorted(vec), "scalar": sorted(scalar)},
    }


def read_motion(arm: Any) -> Dict[str, Any]:
    """Read the per-joint RAM motion limits (0x0E).  Unsupported firmware → ``supported: false``."""
    n = n_readable(arm)
    rows: List[Dict[str, Any]] = []
    for j in range(n):
        try:
            m = arm.params.get_joint_motion(j).value
        except pa.CommandRejectedError as e:
            if j == 0 and _is_unsupported(e):
                return {"supported": False, "joints": []}
            if _is_unsupported(e):
                return {"supported": False, "joints": []}
            raise _read_failed(f"get_joint_motion J{j + 1}", e) from e
        except Exception as e:  # noqa: BLE001
            raise _read_failed(f"get_joint_motion J{j + 1}", e) from e
        rows.append({
            "idx": j,
            "speed_limit": float(m.speed_limit),
            "vel_max": float(m.vel_max),
            "acc_max": float(m.acc_max),
            "jerk": float(m.jerk),
        })
    return {"supported": True, "joints": rows}


# --------------------------------------------------------------------------
# Batch helpers
# --------------------------------------------------------------------------
def run_ops(arm: Any, ops: List[dict]) -> Dict[str, dict]:
    """Run ops sequentially, recording per-cell success/failure codes."""
    okc: Dict[Tuple[str, int], float] = {}
    failc: Dict[Tuple[str, int], Optional[int]] = {}
    for op in ops:
        try:
            r = op["run"](arm)
            ok, code = (bool(r[0]), r[1]) if isinstance(r, tuple) else (bool(r), None)
        except Exception:  # noqa: BLE001
            ok, code = False, None
        for (rk, j, val) in op["cells"]:
            if ok:
                okc[(rk, j)] = val
            else:
                failc[(rk, j)] = code
    return {"ok": okc, "fail": failc}


def send_global(arm: Any, g: Dict[str, Any]) -> Dict[str, Any]:
    """Write only the keys present in ``g``.  Returns per-leaf results.

    ``ok`` / ``fail`` are keyed by leaf label (``gravity[0]``, ``fric_db``,
    ``friction_model``) so a failed sub-component can be marked precisely.
    """
    ok: Dict[str, Any] = {}
    fail: Dict[str, Optional[int]] = {}
    for gp in C.GLOBAL_PARAMS:
        key = gp["key"]
        if gp["model"] or key not in g:
            continue
        v = g[key]
        if gp["isArray"]:
            for k, sub in enumerate(gp["subs"]):
                label = f"{key}[{k}]"
                good, code = set_ff_scalar(arm, gp["item"], sub, float(v[k]))
                if good:
                    ok[label] = float(v[k])
                else:
                    fail[label] = code
        else:
            good, code = set_ff_scalar(arm, gp["item"], gp["subs"][0], float(v))
            if good:
                ok[key] = v
            else:
                fail[key] = code
    if "friction_model" in g:
        good, code = set_ff_scalar(arm, C.GLOBAL_BY_KEY["friction_model"]["item"],
                                   0, float(g["friction_model"]))
        if good:
            ok["friction_model"] = int(g["friction_model"])
        else:
            fail["friction_model"] = code
    mask_result: Optional[Dict[str, Any]] = None
    if "ff_mask" in g:
        good, code = set_ff_mask(arm, int(g["ff_mask"]))
        mask_result = {"ok": good, "code": code, "value": int(g["ff_mask"])}
    return {"ok": ok, "fail": fail, "mask": mask_result}


def load_preset_text(text: str) -> Dict[str, Any]:
    """Parse and normalize a YAML/JSON preset from text."""
    try:
        raw = yaml.safe_load(text)
    except Exception as e:  # noqa: BLE001
        raise TuningError(
            "parse_error",
            f"读取/解析参数文件失败: {e}",
            message_en=f"Failed to read/parse the parameter file: {e}",
        ) from e
    try:
        return C.normalize_snapshot(raw)
    except C.SnapshotError as e:
        raise TuningError(
            "preset_invalid",
            C.snapshot_error_message(e, "zh"),
            message_en=C.snapshot_error_message(e, "en"),
            detail={"error": e.code},
        ) from e


def load_preset(path: str) -> Dict[str, Any]:
    """Parse and normalize a YAML/JSON preset file."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except Exception as e:  # noqa: BLE001
        raise TuningError(
            "parse_error",
            f"读取/解析参数文件失败: {e}",
            message_en=f"Failed to read/parse the parameter file: {e}",
        ) from e
    return load_preset_text(text)


def dump_snapshot(snap: Dict[str, Any]) -> str:
    """Serialize a snapshot as the template-compatible YAML preset (params only)."""
    doc = {
        "joints": [
            {"name": f"J{i + 1}",
             **{k: v for k, v in jd.items() if v is not None}}
            for i, jd in enumerate(snap["joints"])
        ],
        "global": {k: (list(v) if isinstance(v, list) else v)
                   for k, v in snap["global"].items()},
    }
    return yaml.safe_dump(doc, allow_unicode=True, sort_keys=False,
                          default_flow_style=False)
