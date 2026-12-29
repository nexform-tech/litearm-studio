"""Parameter tuning: catalog, validation, HYY import, model I/O and RPCs."""
from __future__ import annotations

import copy
import time
from pathlib import Path

import pytest
import yaml

import litearm
from litearm.errors import CommandRejectedError

from litearm_studio_daemon.errors import TuningError
from litearm_studio_daemon.session import COMMANDS, Session
from litearm_studio_daemon.tuning import catalog as C
from litearm_studio_daemon.tuning import hyy as H
from litearm_studio_daemon.tuning import io as PIO
from litearm_studio_daemon.tuning import model as MIO

HYY_FIXTURE = Path(__file__).parent / "data" / "DeviceConfig.yaml"


def _wait(pred, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(0.02)
    return False


@pytest.fixture
def fake_session():
    s = Session(fake=True, poll_period=0.02, state_push_interval=0.05)
    assert s.connect() is True
    assert _wait(lambda: s.connected), f"fake session did not connect: {s.arm_info()}"
    try:
        yield s
    finally:
        s.close()


# ------------------------------------------------------------------ catalog
def test_catalog_is_bilingual_and_matches_reference_rows():
    wire = C.catalog_wire()
    assert len(wire["joints"]) == 33
    assert len(wire["globals"]) == 11
    assert len(wire["motion"]) == 4
    assert len(wire["ffBits"]) == 9
    assert [p["key"] for p in wire["joints"]][:6] == [
        "drag_gain", "kp", "kd", "tau_max", "q_min", "q_max"]
    for p in wire["joints"] + wire["globals"] + wire["motion"]:
        for lang in ("zh", "en"):
            assert p["label"][lang]
        if "role" in p:
            for lang in ("zh", "en"):
                assert p["role"][lang] and p["hint"][lang] and p["detail"][lang]
    assert C.TAU_HARD_MAX == (97.0, 97.0, 40.0, 40.0, 12.5, 12.5, 12.5)
    assert C.SPEED_HW_MAX == (6.283, 6.283, 5.864, 5.864, 20.944, 20.944, 20.944)
    assert C.JOINT_BY_KEY["tau_max"]["safety"] is True
    assert C.JOINT_BY_KEY["q_min"]["safety"] is True
    assert C.GLOBAL_BY_KEY["watchdog_timeout_s"]["safety"] is True
    assert C.GLOBAL_BY_KEY["status_rate_hz"]["choices"] == [100.0, 300.0]
    assert C.JOINT_BY_KEY["temp_warning_cycles"]["integer"] is True
    assert wire["validation"]["modelValues"] == [0, 1, 2]
    assert wire["validation"]["relations"]["limits"]["leftKey"] == "q_min"
    assert wire["validation"]["relations"]["motion"]["rightKey"] == "vel_max"
    tau_wire = next(p for p in wire["joints"] if p["key"] == "tau_max")
    assert tau_wire["hiByJoint"] == list(C.TAU_HARD_MAX)


def test_validation_covers_caps_relations_nan_inf_and_choices():
    tau = C.JOINT_BY_KEY["tau_max"]
    assert C.check_joint(tau, 97.0, 0) is None
    assert C.check_joint(tau, 97.1, 0)["code"] == "range"
    assert C.check_joint(tau, 40.0, 2) is None
    assert C.check_joint(tau, 40.1, 2)["code"] == "range"
    assert C.check_joint(tau, 12.5, 4) is None
    assert C.check_joint(tau, 13.0, 4)["code"] == "range"

    jf = C.JOINT_BY_KEY["jf_vel_max"]
    assert C.check_joint(jf, 6.283, 0) is None
    assert C.check_joint(jf, 6.5, 0)["code"] == "range"
    assert C.check_joint(jf, 20.944, 4) is None

    cycles = C.JOINT_BY_KEY["temp_warning_cycles"]
    assert C.check_joint(cycles, 5, 0) is None
    assert C.check_joint(cycles, 5.5, 0)["code"] == "integer"

    assert C.check_value(0, 1, float("nan"))["code"] == "nan"
    assert C.check_value(0, 1, float("inf"))["code"] == "not_finite"
    assert C.check_value(0, 1, "1")["code"] == "not_number"
    rate = C.GLOBAL_BY_KEY["status_rate_hz"]
    assert C.check_value(rate["lo"], rate["hi"], 300, choices=(100.0, 300.0)) is None
    assert C.check_value(rate["lo"], rate["hi"], 150, choices=(100.0, 300.0))["code"] == "choices"
    assert C.check_value(0, 1, 2, model=True) is None
    assert C.check_value(0, 1, 3, model=True)["code"] == "model"

    assert C.check_motion(0, {"speed_limit": 2, "vel_max": 3, "acc_max": 12, "jerk": 100}) is None
    assert C.check_motion(0, {"speed_limit": 4, "vel_max": 3, "acc_max": 12, "jerk": 100})["code"] == "motion_relation"
    assert C.check_motion(0, {"speed_limit": 2, "vel_max": 20, "acc_max": 12, "jerk": 100})["code"] == "range"
    assert C.check_motion(4, {"speed_limit": 2, "vel_max": 20.944, "acc_max": 12, "jerk": 100}) is None


_JOINT_DEFAULTS = {
    "kp": 50.0, "kd": 2.0, "tau_max": 10.0, "q_min": -1.0, "q_max": 1.0,
    "friction": 0.0, "ki": 10.0, "i_max": 3.0, "wall_stiff": 50.0,
    "wall_damp": 2.0, "wall_tau_max": 1.0, "gravity_scale": 1.0,
    "inertia_scale": 1.0, "friction_v": 0.05, "friction_fc0": 0.1,
    "friction_fc1": -0.1, "kd_extra": 0.0, "drag_gain": 0.6,
    "temp_warning_c": 100.0, "temp_warning_cycles": 5.0,
    "fb_stable_frames": 8.0, "pos_margin_rad": 0.05,
    "pos_recover_band_rad": 0.3, "overspeed_factor": 1.5,
    "pos_debounce_cycles": 5.0, "overspeed_debounce_cycles": 5.0,
    "follow_debounce_cycles": 5.0, "motor_err_debounce_cycles": 20.0,
    "hold_kp_scale": 0.6, "hold_kd_scale": 1.0, "zg_drag_kd": 0.1,
    "following_error": 2.0, "jf_vel_max": 5.0,
}


def _preset_raw():
    joint = dict(_JOINT_DEFAULTS)
    glob = {
        "fric_db": 0.02, "wall_margin": 0.02, "friction_slew": 60.0,
        "friction_model": 1,
        "fric_v2_eps": 0.05, "drag_db": 0.0, "wall_fw_kd": 0.8,
        "hold_kp_gain": 2.0, "watchdog_timeout_s": 0.1, "fb_stale_s": 0.08,
        "status_rate_hz": 100, "ff_mask": 447,
    }
    return {"joints": [{"name": f"J{i + 1}", **joint} for i in range(7)],
            "global": glob}


def test_normalize_diff_merge_and_roundtrip():
    snap = C.normalize_snapshot(_preset_raw())
    assert snap["joints"][0]["kp"] == 50.0
    assert snap["global"]["friction_model"] == 1
    # Missing keys stay None and do not appear in the flat diff.
    partial = C.normalize_snapshot({"joints": [{"name": f"J{i + 1}", "kp": 50.0}
                                               for i in range(7)],
                                    "global": {"ff_mask": 447}})
    assert partial["joints"][0]["kd"] is None
    merged = C.merge_snapshot(snap, partial)
    assert merged["joints"][0]["kd"] == 2.0
    assert merged["global"]["friction_model"] == 1
    assert C.diff_snapshots(snap, merged) == []

    # float64 vs float32 of the same value is not a diff.
    changed = copy.deepcopy(snap)
    changed["joints"][0]["friction_v"] = 0.7516675845629472
    snap2 = copy.deepcopy(snap)
    snap2["joints"][0]["friction_v"] = 0.7516675591468811
    assert C.diff_snapshots(snap2, changed) == []

    changed["joints"][0]["kp"] = 60.0
    diffs = C.diff_snapshots(snap2, changed)
    assert [(d[0], d[2]) for d in diffs] == [("J1.kp", 60.0)]

    # Validation errors are structured.
    bad = _preset_raw()
    bad["joints"][2]["tau_max"] = 50.0
    with pytest.raises(C.SnapshotError) as ei:
        C.normalize_snapshot(bad)
    assert ei.value.code == "validation"
    bad = _preset_raw()
    bad["joints"][0]["name"] = "J2"
    with pytest.raises(C.SnapshotError) as ei:
        C.normalize_snapshot(bad)
    assert ei.value.code == "joint_name_mismatch"
    bad = _preset_raw()
    bad["global"]["status_rate_hz"] = 150
    with pytest.raises(C.SnapshotError):
        C.normalize_snapshot(bad)
    assert "顶层须为对象" in C.snapshot_error_message(C.SnapshotError("top_not_object"), "zh")
    assert "must be an object" in C.snapshot_error_message(C.SnapshotError("top_not_object"), "en")
    err = C.check_value(100.0, 300.0, 150, choices=(100.0, 300.0), label="global.status_rate_hz")
    assert "仅允许" in C.format_validation_error(err, "zh")
    assert "allows only" in C.format_validation_error(err, "en")


# ------------------------------------------------------------------ HYY
def _hyy_baseline():
    joint = dict(_JOINT_DEFAULTS)
    return {
        "joints": [dict(joint) for _ in range(7)],
        "global": {
            "fric_db": 0.02, "wall_margin": 0.02, "friction_slew": 60.0,
            "friction_model": 1,
            "fric_v2_eps": 0.05, "drag_db": 0.0, "wall_fw_kd": 0.8,
            "hold_kp_gain": 2.0, "watchdog_timeout_s": 0.1, "fb_stale_s": 0.08,
            "status_rate_hz": 100, "ff_mask": 447,
        },
    }


def test_hyy_parse_maps_only_identification_output():
    cfg = H.parse_hyy_config(str(HYY_FIXTURE))
    assert cfg.sha256_16 == "b423bf1ff35db041"
    assert cfg.version == "13.0.0"
    assert len(cfg.joints) == 7
    snap, model, notes = H.to_snapshot(cfg, _hyy_baseline())
    # Control-config fields keep the baseline values.
    for i in range(7):
        for k in ("q_min", "q_max", "tau_max", "kp", "kd"):
            assert snap["joints"][i][k] == _hyy_baseline()["joints"][i][k]
    # Model maps body1..7 + jm, body0/body8 stay zero.
    assert model["body"][0] == [0.0] * 10
    assert model["body"][8] == [0.0] * 10
    assert model["body"][1][0] == pytest.approx(cfg.joints[0]["dynamics_parameters"]["m"])
    assert model["jm"][0] == pytest.approx(cfg.joints[0]["dynamics_parameters"]["jm"])
    assert MIO.validate_model(model) == []
    assert notes == []

    unmapped = dict(H.unmapped_report(cfg))
    assert set(unmapped) == set(H.UNMAPPED_REASONS)
    assert unmapped["robot_group.robot[].joint[].axis.smin"] == H.HYY_CTRL_CFG
    assert unmapped["robot_group.robot[].joint[].axis.torque_max"] == H.HYY_CTRL_CFG
    assert unmapped["robot_group.robot[].gravity.z"] == H.HYY_CTRL_CFG
    assert unmapped["robot_group.robot[].joint[].dynamics_parameters.fv2"] == H.NO_PORT
    assert unmapped["robot_group.robot[].joint[].kinematics_parameters.theta"] == H.KINEMATIC
    assert unmapped["robot_group.robot[].joint[].axis.direction"] == H.AXIS_FIXED
    assert not (set(unmapped) & H.MAPPED_KEYS)


def test_hyy_rejects_bad_input_and_bench_baseline(tmp_path):
    raw = yaml.safe_load(HYY_FIXTURE.read_text("utf-8"))

    def write(d):
        p = tmp_path / "DeviceConfig.yaml"
        p.write_text(yaml.safe_dump(d), encoding="utf-8")
        return str(p)

    d = copy.deepcopy(raw)
    d["robot_group"]["robot"][0]["joint"][0]["dynamics_parameters"]["fv"] = "abc"
    with pytest.raises(H.HyyConfigError) as ei:
        H.parse_hyy_config(write(d))
    assert ei.value.code == "not_numeric"
    assert "must be a number" in ei.value.message_en

    d = copy.deepcopy(raw)
    d["robot_group"]["robot"][0]["joint"][0]["axis"]["id"] = 3
    with pytest.raises(H.HyyConfigError) as ei:
        H.parse_hyy_config(write(d))
    assert ei.value.code == "axis_id_mismatch"

    d = copy.deepcopy(raw)
    d["robot_group"]["robot"][0]["gravity"] = {"x": 0, "y": 0, "z": 0}
    with pytest.raises(H.HyyConfigError) as ei:
        H.parse_hyy_config(write(d))
    assert ei.value.code == "zero_gravity"

    cfg = H.parse_hyy_config(str(HYY_FIXTURE))
    d = copy.deepcopy(raw)
    d["robot_group"]["robot"][0]["joint"][0]["dynamics_parameters"]["fv"] = 25.0
    cfg2 = H.parse_hyy_config(write(d))
    with pytest.raises(H.HyyConfigError) as ei:
        H.to_snapshot(cfg2, _hyy_baseline())
    assert ei.value.code == "out_of_range"

    bench = _hyy_baseline()
    for i in range(1, 7):
        bench["joints"][i] = {k: None for k in bench["joints"][i]}
    with pytest.raises(H.HyyConfigError) as ei:
        H.to_snapshot(cfg, bench)
    assert ei.value.code == "bench_baseline"

    with pytest.raises(H.HyyConfigError) as ei:
        H.to_snapshot(cfg, None)
    assert ei.value.code == "baseline_required"


def test_friction_asymmetry_thresholds(tmp_path):
    cfg = H.parse_hyy_config(str(HYY_FIXTURE))
    assert H.suspicious_joints(cfg) == []

    raw = yaml.safe_load(HYY_FIXTURE.read_text("utf-8"))

    def cfg_with(fc0, fc1):
        d = copy.deepcopy(raw)
        dp = d["robot_group"]["robot"][0]["joint"][0]["dynamics_parameters"]
        dp["fc0"], dp["fc1"] = fc0, fc1
        p = tmp_path / "DeviceConfig.yaml"
        p.write_text(yaml.safe_dump(d), encoding="utf-8")
        return H.parse_hyy_config(str(p))

    assert H.suspicious_joints(cfg_with(5.0, -0.1))
    # Ratio > 2 but delta < 0.05 Nm is not flagged.
    assert H.suspicious_joints(cfg_with(0.06, -0.01)) == []
    # Ratio exactly 2 is not flagged.
    assert H.suspicious_joints(cfg_with(0.4, -0.2)) == []
    # One side zero with real magnitude is flagged (ratio is infinite).
    item = H.suspicious_joints(cfg_with(0.2, 0.0))[0]
    assert item.ratio == float("inf")
    assert item.wire()["ratio"] is None and item.wire()["infinite"] is True


# ------------------------------------------------------------------ session RPCs
def test_tuning_catalog_is_session_free():
    s = Session(port_finder=lambda: None)
    try:
        wire = s.execute("tuning_catalog", {})
        assert len(wire["joints"]) == 33
        assert wire["joints"][0]["label"]["zh"]
    finally:
        s.close()


def test_tuning_commands_are_allowlisted():
    for m in ("tuning_catalog", "tuning_snapshot", "get_ff_mask", "set_ff_mask",
              "set_ff_vec", "set_ff_scalar", "ff_preset", "get_joint_motion",
              "set_joint_motion", "tuning_preset_preview", "tuning_apply_snapshot",
              "tuning_export", "tuning_hyy_preview", "tuning_hyy_apply",
              "model_probe", "model_get", "model_set_body", "model_set_jm",
              "model_commit", "model_revert", "model_status"):
        assert m in COMMANDS


def test_tuning_snapshot_reads_supported_items_motion_and_model(fake_session: Session):
    snap = fake_session.execute("tuning_snapshot", {})
    assert snap["readableJoints"] == 7
    assert snap["supported"]["vec"] == list(range(1, 12)) + list(range(15, 32))
    assert 12 not in snap["supported"]["vec"]
    assert snap["supported"]["scalar"] == [1, 2, 3, 4, 5, 6, 7, 8, 11, 17, 18, 32, 33, 34]
    assert snap["joints"][0]["kp"] == pytest.approx(50.0)
    assert snap["joints"][0]["friction_v"] == pytest.approx(0.7516675846)
    assert snap["global"]["ff_mask"] == 0x1BF
    assert snap["global"]["friction_model"] == 1
    assert snap["global"]["status_rate_hz"] == 100.0
    assert snap["motion"]["supported"] is True
    assert snap["motion"]["joints"][0] == {
        "idx": 0, "speed_limit": 4.0, "vel_max": 4.0, "acc_max": 16.0, "jerk": 320.0}
    assert snap["modelSupported"] is True


def test_ff_and_motion_writes_validate_and_roundtrip(fake_session: Session):
    fake_session.execute("set_ff_mask", {"mask": 0x3F})
    assert fake_session.execute("get_ff_mask", {}) == 0x3F

    fake_session.execute("set_ff_scalar", {"item": 1, "sub": 0, "value": 0.03})
    assert fake_session.execute("get_ff_scalar", {"item": 1, "sub": 0}) == pytest.approx(0.03)

    vals = [2.0, 2.0, 1.0, 1.0, 0.5, 0.5, 0.5]
    fake_session.execute("set_ff_vec", {"item": 2, "values": vals})
    assert fake_session.execute("get_ff_vec", {"item": 2}) == pytest.approx(vals)

    with pytest.raises(TuningError) as ei:
        fake_session.execute("set_ff_vec", {"item": 2, "values": [1001.0] + vals[1:]})
    assert ei.value.reason == "validation"
    assert "out of range" in ei.value.message_en
    with pytest.raises(TuningError):
        fake_session.execute("set_ff_scalar", {"item": 34, "sub": 0, "value": 150})
    with pytest.raises(TuningError):
        fake_session.execute("set_ff_mask", {"mask": 0x400})

    fake_session.execute("set_joint_motion", {
        "idx": 0, "speed_limit": 2.0, "vel_max": 3.0, "acc_max": 12.0, "jerk": 100.0})
    assert fake_session.execute("get_joint_motion", {"idx": 0}) == {
        "idx": 0, "speed_limit": 2.0, "vel_max": 3.0, "acc_max": 12.0, "jerk": 100.0}
    with pytest.raises(TuningError) as ei:
        fake_session.execute("set_joint_motion", {
            "idx": 0, "speed_limit": 4.0, "vel_max": 3.0,
            "acc_max": 12.0, "jerk": 100.0})
    assert ei.value.reason == "validation"
    with pytest.raises(TuningError):
        fake_session.execute("set_joint_motion", {
            "idx": 0, "speed_limit": 2.0, "vel_max": 20.0,
            "acc_max": 12.0, "jerk": 100.0})


def test_model_commands_and_disabled_gates(fake_session: Session):
    assert fake_session.execute("model_probe", {}) == {"supported": True}
    got = fake_session.execute("model_get", {})
    assert got["supported"] is True
    assert got["model"]["status"] == {"override": 0, "staged_mask": 0, "dirty": 0}

    body = [2.0, 0.1, 0.2, 0.3, 0.4, 0.0, 0.0, 0.5, 0.0, 0.6]
    for idx in range(1, 8):
        fake_session.execute("model_set_body", {"idx": idx, "values": body})
    fake_session.execute("model_set_jm", {"values": [0.1] * 7})
    assert fake_session.execute("model_status", {})["staged_mask"] == 0x2FE

    with pytest.raises(ValueError):
        fake_session.execute("model_commit", {"mask": 0x3FF})
    with pytest.raises(TuningError):
        fake_session.execute("model_set_body", {"idx": 8, "values": [1.0] + body[1:]})

    fake_session.execute("model_commit", {"mask": 0x2FE})
    got = fake_session.execute("model_get", {})
    assert got["model"]["body"][1] == pytest.approx(body)
    assert got["model"]["status"]["override"] == 1

    fake_session.execute("enable", {})
    with pytest.raises(CommandRejectedError) as ei:
        fake_session.execute("model_revert", {})
    assert ei.value.code == 0x04
    with pytest.raises(CommandRejectedError) as ei:
        fake_session.execute("model_commit", {"mask": 0x2FE})
    assert ei.value.code == 0x04
    fake_session.execute("disable", {})
    fake_session.execute("model_revert", {})
    assert fake_session.execute("model_status", {})["override"] == 0


def test_preset_preview_apply_and_export_roundtrip(fake_session: Session, tmp_path: Path):
    exported = fake_session.execute("tuning_export", {})
    path = tmp_path / "params.yaml"
    path.write_text(exported["yaml"], encoding="utf-8")
    preview = fake_session.execute("tuning_preset_preview", {"path": str(path)})
    assert preview["diffs"] == []

    snap = preview["snapshot"]
    snap["joints"][0]["kp"] = 60.0
    snap["joints"][0]["friction_fc1"] = -0.4
    snap["global"]["fric_db"] = 0.03
    snap["global"]["wall_margin"] = 0.05
    snap["global"]["ff_mask"] = 0x3F
    res = fake_session.execute("tuning_apply_snapshot",
                               {"snapshot": snap, "flashSave": False})
    assert res["joints"]["fail"] == []
    assert {c["key"] for c in res["joints"]["ok"]} == {
        "kp", "kd", "tau_max", "friction_fc1"}
    assert res["global"]["fail"] == {}
    assert res["global"]["mask"]["ok"] is True
    assert res["save"] is None

    readback = fake_session.execute("tuning_snapshot", {})
    assert readback["joints"][0]["kp"] == pytest.approx(60.0)
    assert readback["joints"][0]["friction_fc1"] == pytest.approx(-0.4)
    assert readback["global"]["fric_db"] == pytest.approx(0.03)
    assert readback["global"]["wall_margin"] == pytest.approx(0.05)
    assert readback["global"]["ff_mask"] == 0x3F

    # Limits excluding the current q are refused before any write.
    bad = copy.deepcopy(readback)
    bad["joints"][0]["q_min"] = 0.5
    bad["joints"][0]["q_max"] = 1.0
    with pytest.raises(TuningError) as ei:
        fake_session.execute("tuning_apply_snapshot", {"snapshot": bad})
    assert ei.value.reason == "limits_exclude_q"

    # flashSave is gated on a disabled arm.
    fake_session.execute("enable", {})
    with pytest.raises(CommandRejectedError) as ei:
        fake_session.execute("tuning_apply_snapshot",
                             {"snapshot": readback, "flashSave": True})
    assert ei.value.code == 0x04
    fake_session.execute("disable", {})
    ok = fake_session.execute("tuning_apply_snapshot",
                              {"snapshot": readback, "flashSave": True})
    assert ok["save"] == {"ok": True, "code": None}


def test_tuning_apply_snapshot_refreshes_cached_joint_limits(fake_session: Session):
    fake_session.execute("get_joint_params", {})
    snap = fake_session.execute("tuning_snapshot", {})
    snap["joints"][2]["q_min"] = -0.5
    snap["joints"][2]["q_max"] = 0.75
    res = fake_session.execute("tuning_apply_snapshot", {"snapshot": snap})
    assert {"key": "q_max", "joint": 2, "value": 0.75} in res["joints"]["ok"]
    limits = fake_session.joint_limits()
    assert limits[2] == {"min": pytest.approx(-0.5), "max": pytest.approx(0.75)}


def test_preset_and_hyy_import_accept_inline_content(fake_session: Session):
    exported = fake_session.execute("tuning_export", {})
    preset = fake_session.execute(
        "tuning_preset_preview", {"name": "params.yaml", "content": exported["yaml"]})
    assert preset["name"] == "params.yaml"
    assert preset["path"] == ""
    assert preset["diffs"] == []

    text = HYY_FIXTURE.read_text("utf-8")
    preview = fake_session.execute(
        "tuning_hyy_preview", {"name": "DeviceConfig.yaml", "content": text})
    assert preview["name"] == "DeviceConfig.yaml"
    assert preview["sha256_16"] == "b423bf1ff35db041"
    res = fake_session.execute("tuning_hyy_apply", {
        "name": "DeviceConfig.yaml", "content": text, "flashSave": False})
    assert res["friction"]["fail"] == []
    assert res["model"]["commit"] == {"ok": True, "code": None}
    assert res["readbackDiffs"] == []


def test_hyy_preview_and_apply_on_fake_session(fake_session: Session):
    preview = fake_session.execute("tuning_hyy_preview", {"path": str(HYY_FIXTURE)})
    assert preview["version"] == "13.0.0"
    assert preview["suspicious"] == []
    assert len(preview["modelDiffs"]) > 0
    assert preview["frictionDiffs"] == []  # fake defaults are the template values
    assert len(preview["unmapped"]) > 0

    res = fake_session.execute("tuning_hyy_apply", {
        "path": str(HYY_FIXTURE), "flashSave": True})
    assert res["friction"]["fail"] == []
    assert len(res["friction"]["ok"]) == 21
    assert res["model"]["aborted"] is None
    assert res["model"]["commit"] == {"ok": True, "code": None}
    assert res["readbackDiffs"] == []
    assert res["save"] == {"ok": True, "code": None}
    assert res["modelNow"]["status"]["override"] == 1

    # Enabled arm refuses before sending any model frame.
    fake_session.execute("enable", {})
    with pytest.raises(CommandRejectedError) as ei:
        fake_session.execute("tuning_hyy_apply",
                             {"path": str(HYY_FIXTURE), "flashSave": False})
    assert ei.value.code == 0x04
    fake_session.execute("disable", {})


def test_hyy_apply_requires_asymmetry_confirmation(fake_session: Session, tmp_path: Path):
    raw = yaml.safe_load(HYY_FIXTURE.read_text("utf-8"))
    dp = raw["robot_group"]["robot"][0]["joint"][0]["dynamics_parameters"]
    dp["fc0"], dp["fc1"] = 5.0, -0.1
    path = tmp_path / "DeviceConfig.yaml"
    path.write_text(yaml.safe_dump(raw), encoding="utf-8")

    preview = fake_session.execute("tuning_hyy_preview", {"path": str(path)})
    assert [x["joint"] for x in preview["suspicious"]] == [1]

    with pytest.raises(TuningError) as ei:
        fake_session.execute("tuning_hyy_apply", {"path": str(path)})
    assert ei.value.reason == "asymmetry_unacknowledged"
    res = fake_session.execute("tuning_hyy_apply", {
        "path": str(path), "flashSave": False, "confirmAsymmetry": True})
    assert res["model"]["commit"]["ok"] is True
    assert res["readbackDiffs"] == []
    assert res["save"] is None
