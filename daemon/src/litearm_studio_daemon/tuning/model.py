"""Online dynamics model I/O over ``litearm.Arm.model`` (0x30/0x32/0x33/0x34/0x37/0x38).

Ported from ``litearm-tool-stm32`` ``litetool/model_io.py`` at 8c95e95.
Every function touches the arm and therefore runs on the session's command
executor thread.
"""
from __future__ import annotations

import math
import struct
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import litearm as pa

from ..errors import TuningError
from . import catalog as C

MASK_WRITTEN = C.MODEL_MASK_WRITTEN
NBODY = C.MODEL_NBODY
BODY_PARAMS = C.MODEL_BODY_PARAMS
JM_N = C.MODEL_JM_N

Result = Tuple[bool, Optional[int]]


def err_text(code: Optional[int], lang: str = "zh") -> str:
    if code is None:
        return "timeout / no reply" if lang == "en" else "超时/无应答"
    zh = {
        0x00: "固件无此命令（未实现）",
        0x01: "载荷过短",
        0x02: "数值非法（NaN/超限/零模型），固件已拒绝",
        0x04: "需先失能（模型 commit/回退要求失能态）",
        0x05: "忙（flash 正在擦写）",
        0x07: "掩码不符（本会话漏写或写错了 body）",
    }
    en = {
        0x00: "firmware has no such command (not implemented)",
        0x01: "payload too short",
        0x02: "invalid value (NaN / out of range / zero model), rejected by firmware",
        0x04: "must disable first (model commit/revert requires a disabled arm)",
        0x05: "busy (flash is being erased)",
        0x07: "mask mismatch (a body was missing or wrong in this session)",
    }
    table = en if lang == "en" else zh
    return table.get(code, f"code 0x{code:02X}")


def _call(fn: Callable[[], Any]) -> Result:
    try:
        fn()
        return True, None
    except pa.UnsupportedByFirmwareError:
        return False, 0x00
    except pa.CommandRejectedError as e:
        return False, getattr(e, "code", None)
    except Exception:  # noqa: BLE001 - timeout/link errors all become None
        return False, None


# --------------------------------------------------------------------------
# Capability probe
# --------------------------------------------------------------------------
def probe(arm: Any) -> bool:
    """Whether the firmware supports online model import (probe 0x34)."""
    try:
        arm.model.probe()
        return True
    except Exception:  # noqa: BLE001
        return False


# --------------------------------------------------------------------------
# Readback
# --------------------------------------------------------------------------
def _model_read_failed(what: str, exc: BaseException) -> TuningError:
    return TuningError(
        "model_read_failed",
        f"模型读回失败 ({what}): {exc}",
        message_en=f"Model read failed ({what}): {exc}",
        detail={"what": what},
    )


def status_dict(st: Any) -> Dict[str, int]:
    return {
        "override": int(getattr(st, "override", 0) or 0),
        "staged_mask": int(getattr(st, "staged_mask", 0) or 0),
        "dirty": int(getattr(st, "dirty", 0) or 0),
    }


def read_model(arm: Any) -> Dict[str, Any]:
    """Read the active bank: 9 bodies, jm and model status.  Any failure raises."""
    body: List[List[float]] = []
    for i in range(NBODY):
        try:
            v = arm.model.get_body(i).value
        except Exception as e:  # noqa: BLE001
            raise _model_read_failed(f"body{i}", e) from e
        if len(v) != BODY_PARAMS:
            raise TuningError(
                "model_read_failed",
                f"模型 body{i} 长度 {len(v)} != {BODY_PARAMS}",
                message_en=f"Model body{i} length {len(v)} != {BODY_PARAMS}",
                detail={"what": f"body{i}"},
            )
        body.append([float(x) for x in v])
    try:
        jm = [float(x) for x in arm.model.get_jm().value]
    except Exception as e:  # noqa: BLE001
        raise _model_read_failed("jm", e) from e
    if len(jm) != JM_N:
        raise TuningError(
            "model_read_failed",
            f"模型 jm 长度 {len(jm)} != {JM_N}",
            message_en=f"Model jm length {len(jm)} != {JM_N}",
            detail={"what": "jm"},
        )
    try:
        st = arm.model.status().value
    except Exception as e:  # noqa: BLE001
        raise _model_read_failed("status", e) from e
    return {"body": body, "jm": jm, "status": status_dict(st)}


def read_model_safe(arm: Any) -> Optional[Dict[str, Any]]:
    try:
        return read_model(arm)
    except Exception:  # noqa: BLE001
        return None


# --------------------------------------------------------------------------
# Writes
# --------------------------------------------------------------------------
def send_model(arm: Any, model: Dict[str, Any],
               mask: int = MASK_WRITTEN) -> Dict[str, Any]:
    """Send model frames sequentially, then commit.

    Frames are request/response, never pipelined: the firmware reply FIFO is
    only 4 deep.  Any frame failure aborts without committing.  Returns
    ``{"frames": {(kind, idx): (ok, code)}, "commit": (ok, code),
    "aborted": None | {"stage", "index", "code"}}``.
    """
    frames: Dict[Tuple[str, int], Result] = {}
    body = model.get("body") or []
    jm = model.get("jm") or []

    def abort(stage: str, index: int, code: Optional[int]) -> Dict[str, Any]:
        return {"frames": frames, "commit": (False, None),
                "aborted": {"stage": stage, "index": index, "code": code}}

    for i in range(NBODY):
        if not (mask & (1 << i)):
            continue
        if i >= len(body):
            frames[("body", i)] = (False, None)
            return abort("body", i, None)
        vals = list(body[i])
        if len(vals) != BODY_PARAMS:
            frames[("body", i)] = (False, None)
            return abort("body", i, None)
        r = _call(lambda i=i, vals=vals: arm.model.set_body(i, vals))
        frames[("body", i)] = r
        if not r[0]:
            return abort("body", i, r[1])

    if mask & (1 << 9):
        vals = [float(x) for x in jm]
        if len(vals) != JM_N:
            frames[("jm", 0)] = (False, None)
            return abort("jm", 0, None)
        r = _call(lambda: arm.model.set_jm(vals))
        frames[("jm", 0)] = r
        if not r[0]:
            return abort("jm", 0, r[1])

    commit = _call(lambda: arm.model.commit(mask))
    return {"frames": frames, "commit": commit, "aborted": None}


def revert_model(arm: Any) -> Result:
    return _call(lambda: arm.model.revert())


def get_gravity(arm: Any, q: Sequence[float]) -> List[float]:
    return [float(x) for x in arm.model.get_gravity(list(q)).value]


# --------------------------------------------------------------------------
# Readback compare (gate)
# --------------------------------------------------------------------------
def _f32(v: Any) -> float:
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


def _same(a: float, b: float) -> bool:
    return abs(a - b) <= max(1e-6, 1e-6 * abs(b))


def readback_compare(arm: Any, model: Dict[str, Any],
                     mask: int = MASK_WRITTEN) -> List[Dict[str, Any]]:
    """Compare the active bank against ``model``; returns a list of mismatches."""
    got = read_model(arm)
    diffs: List[Dict[str, Any]] = []
    for i in range(NBODY):
        if not (mask & (1 << i)):
            continue
        for k, key in enumerate(C.MODEL_BODY_KEYS):
            w, g = _f32(model["body"][i][k]), got["body"][i][k]
            if not _same(w, g):
                diffs.append({"label": f"B{i}.{key}", "want": w, "got": g})
    if mask & (1 << 9):
        for k in range(JM_N):
            w, g = _f32(model["jm"][k]), got["jm"][k]
            if not _same(w, g):
                diffs.append({"label": f"jm.J{k + 1}", "want": w, "got": g})
    return diffs


def validate_model(model: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Pre-send validation: finite values within ±1e6 and body8 mass == 0."""
    errs: List[Dict[str, Any]] = []
    body = model.get("body") if isinstance(model, dict) else None
    jm = model.get("jm") if isinstance(model, dict) else None
    if not isinstance(body, (list, tuple)) or len(body) != NBODY:
        errs.append({"code": "body_count", "got": len(body) if isinstance(body, (list, tuple)) else None,
                     "want": NBODY})
        return errs

    def check_num(v: Any) -> bool:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            return False
        f = float(v)
        return math.isfinite(f) and abs(f) <= C.MODEL_ABS_MAX

    for i, b in enumerate(body):
        if not isinstance(b, (list, tuple)) or len(b) != BODY_PARAMS:
            errs.append({"code": "body_shape", "body": i,
                         "got": len(b) if isinstance(b, (list, tuple)) else None,
                         "want": BODY_PARAMS})
            continue
        for k, key in enumerate(C.MODEL_BODY_KEYS):
            v = b[k]
            if not check_num(v):
                errs.append({"code": "body_value", "body": i, "key": key,
                             "value": repr(v), "limit": C.MODEL_ABS_MAX})
        if i == NBODY - 1:
            m = b[0]
            if isinstance(m, bool) or not isinstance(m, (int, float)) or float(m) != 0.0:
                errs.append({"code": "body8_mass", "value": repr(m)})
    if not isinstance(jm, (list, tuple)) or len(jm) != JM_N:
        errs.append({"code": "jm_shape",
                     "got": len(jm) if isinstance(jm, (list, tuple)) else None,
                     "want": JM_N})
    else:
        for k, v in enumerate(jm):
            if not check_num(v):
                errs.append({"code": "jm_value", "joint": k + 1,
                             "value": repr(v), "limit": C.MODEL_ABS_MAX})
    return errs


def format_model_error(err: Dict[str, Any], lang: str = "zh") -> str:
    code = err.get("code")
    if lang == "en":
        if code == "body_count":
            return f"model body must have {err['want']} entries, got {err['got']}"
        if code == "body_shape":
            return f"body{err['body']} must have {err['want']} values, got {err['got']}"
        if code == "body_value":
            return (f"body{err['body']}.{err['key']} = {err['value']} is non-finite "
                    f"or exceeds ±{err['limit']:g}")
        if code == "body8_mass":
            return f"body8 is the fixed end-effector body; its mass must be 0, got {err['value']}"
        if code == "jm_shape":
            return f"jm must have {err['want']} values, got {err['got']}"
        if code == "jm_value":
            return (f"jm.J{err['joint']} = {err['value']} is non-finite "
                    f"or exceeds ±{err['limit']:g}")
        return str(err)
    if code == "body_count":
        return f"模型 body 须为 {err['want']} 个, 实际 {err['got']}"
    if code == "body_shape":
        return f"body{err['body']} 须为 {err['want']} 个, 实际 {err['got']}"
    if code == "body_value":
        return (f"body{err['body']}.{err['key']} = {err['value']} 非有限或超出 "
                f"±{err['limit']:g}")
    if code == "body8_mass":
        return f"body8 是 ee 固定体 (payload 复合位), 质量必须为 0, 实际 {err['value']}"
    if code == "jm_shape":
        return f"jm 须为 {err['want']} 个, 实际 {err['got']}"
    if code == "jm_value":
        return f"jm.J{err['joint']} = {err['value']} 非有限或超出 ±{err['limit']:g}"
    return str(err)


# --------------------------------------------------------------------------
# Diff
# --------------------------------------------------------------------------
def flatten_model(model: Optional[Dict[str, Any]]) -> Dict[str, float]:
    flat: Dict[str, float] = {}
    if not model:
        return flat
    for i, b in enumerate(model.get("body") or []):
        for k, key in enumerate(C.MODEL_BODY_KEYS):
            flat[f"B{i}.{key}"] = float(b[k])
    for k, v in enumerate(model.get("jm") or []):
        flat[f"jm.J{k + 1}"] = float(v)
    return flat


MODEL_DIFF_LABELS: Tuple[str, ...] = tuple(
    [f"B{i}.{k}" for i in range(1, 8) for k in C.MODEL_BODY_KEYS]
    + [f"jm.J{i}" for i in range(1, 8)]
)


def model_diff(old: Optional[Dict[str, Any]], new: Dict[str, Any],
               only: Optional[Sequence[str]] = None) -> List[Dict[str, Any]]:
    """Diff the written set (body1..7 + jm) only — body0/body8 are never sent."""
    labels = tuple(only) if only is not None else MODEL_DIFF_LABELS
    fo = flatten_model(old)
    fn = flatten_model(new)
    out: List[Dict[str, Any]] = []
    for lab in labels:
        if lab not in fn:
            continue
        ov = fo.get(lab)
        if ov is None or not _same(_f32(ov), _f32(fn[lab])):
            out.append({"label": lab, "old": ov, "new": fn[lab]})
    return out
