"""FastAPI 应用 —— HTTP (静态资源 + 健康检查) 与 WebSocket (`/ws`)。

契约见 REFACTOR_PLAN 3.1 节「消息格式」。本模块**只做传输**: 所有会话逻辑
(连接/命令/运动互斥) 都在 `session.py` 里, 这里只把两边对接起来:

```
浏览器 ──WS 上行──> handle_ws ──> Session.execute() ──> litearm
浏览器 <──WS 下行── broadcast <── Session 监听器 (conn/state)
```

两条纪律:

* **客户端断开不杀会话** —— 计划 2 节原则 4「安全在本地程序里」。`/ws` 的 finally 里
  只摘掉自己的队列与监听器, `session.disconnect()` **不**在那里被调。
* **只监听 127.0.0.1** —— 越线暴露一个能驱动机械臂的接口是安全事故, 不是配置项。
  该判据由 `run()` 强制 (它只管启动; 应用本身不知道该绑哪儿)。
* **`/ws` 只接受同源握手** —— 浏览器对 WebSocket **不做同源限制**, 所以任何网页都能连
  `ws://127.0.0.1:8765/ws` 并驱动机械臂。判据在 `handle_ws` 的第一行 (见
  `origin_allowed`): 没有 Origin 头 = 非浏览器客户端, 放行; 有 Origin 就必须同源,
  且 Host 必须是 loopback (后者挡 DNS rebinding)。
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import math
import os
import socket
import sys
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException
from starlette.responses import Response
from starlette.types import Scope

from . import (__version__, device_locks, display_settings_store, logread,
               netports, obs, ownership, ports, ready_pose_store,
               trajectory_export, trajectory_store, ui_language, updates,
               waypoint_store, window)
from .errors import (OwnershipConflict, UnknownCommandError,
                     UpdateInProgressError, UpdateRequiredError,
                     VrBridgeUnreachableError, VrReleaseBlockedError,
                     error_to_dict)
from .statemap import jsonable
from .session import (ENERGY_DOWN_COMMANDS, READ_COMMANDS,
                      READBACK_COMMANDS, SESSION_FREE_COMMANDS,
                      TAKEOVER_COMMANDS, Session, is_gripper_command,
                      joint_move_timeout_s)
from .teleop.session import TeleopError, TeleopSession
from .trajectory_replay import (TRAJECTORY_MAX_SPEED, TRAJECTORY_MIN_SPEED,
                                TRAJECTORY_RECORD_TIMEOUT_S,
                                TRAJECTORY_TIMEOUT_HEADROOM_S)
from .vr.session import SNAPSHOT_STALE_S

log = logging.getLogger("litearm_studio_daemon.server")

#: `run()` 允许绑定的地址白名单 —— 只监听本机 (计划 2 节架构: "Studio 本地程序,
#: 仅监听 127.0.0.1")。想开给局域网没有开关, 只能改代码 (刻意的)。
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

#: 开发期前端 (vite) 的源。生产形态下页面由本进程自己伺服, 于是 Origin 与 Host 必然
#: 相同, 不需要这条; 只有 dev 时页面在 vite 的端口上、而 `/ws` 被代理到本进程, 两者才
#: 可能不同 (是否改写 Host 取决于代理实现) ⇒ 显式放行, 免得把开发环境挡在门外。
DEV_ORIGINS = frozenset({"http://localhost:5173", "http://127.0.0.1:5173"})

#: 单条命令的等待上限 (秒) —— 兜底, 防止某条 SDK 调用在**命令执行器**上永久卡住
#: (那样后续所有命令都会陪等)。取 60s: `home`/`movej` 在真机上最坏十几秒
#: (`move_timeout` 默认 15s), `enable` 的重试上界约 3.3s。
#: ⚠ `move_path` 不套这个值: daemon 为它把 SDK 等待预算抬到 120s 以上, 见
#: `MOVE_PATH_COMMAND_TIMEOUT_S` 与 `command_timeout_s`。
COMMAND_TIMEOUT_S = 60.0

#: `joint_jog_start` 是按住才返回的长 RPC: 最慢 1% 速度跨最高轴量程 (~5.6 rad)
#: 约 320s, 留出余量取 600s; 到达软限位会自动结束, 所以等待有上界。
JOINT_JOG_COMMAND_TIMEOUT_S = 600.0

#: `move_path` 的等待上限 (秒) —— 与 daemon 的 `MOVE_PATH_TIMEOUT_MIN_S` (120s)
#: 配套: 32 个路点 + 每帧 BEGIN/ADD 的 ACK 窗口 + 停稳等待都可能超过 60s。
#: ⚠ 传输层超时**不会取消**工作线程里的 SDK 调用 (只会先回一条超时应答), 所以
#: 这里的预算必须大于 SDK 侧的等待上限, 留出规划/收尾余量。
MOVE_PATH_COMMAND_TIMEOUT_S = 180.0
#: 传输层比 daemon 给 SDK 的等待预算多留的余量 (秒): daemon 的 `movej`/`movej_sync`
#: 预算按行程与倍率计算 (低速就绪姿态/回零可以远超 60s), 传输层必须先等到那条
#: 预算结束, 否则界面会先收到 `CommandTimeoutError` 而机械臂还在正常运动。
COMMAND_TIMEOUT_HEADROOM_S = 15.0

#: 会**改变串口归属**的 VR 动作：`teleop_start` 把臂交给桥那边的 follow，`stop`/`estop`
#: 把它还回来。
VR_LINK_METHODS = frozenset({"vr.teleop_start", "vr.teleop_stop", "vr.estop"})

#: `vr.*` 动作的应答上限。**跟着桥走**：桥的 `ZENOH_REPLY_TIMEOUT_S` 默认 20s
#: （冷启动 `teleop.start` 要等端口 + 等上游，十几秒），这边别比它小。
VR_ACTION_TIMEOUT_S = 32.0

#: 多久重播一次 `vr_conn`（VR 通道的连接态 + 认到几条臂）。
VR_CONN_INTERVAL_S = 2.0


def command_timeout_s(method: str, params: Optional[dict] = None,
                      state: Optional[dict] = None) -> float:
    """单条命令在传输层的兜底等待上限。

    * `move_path` 固定用 180s（与 daemon 的 `MOVE_PATH_TIMEOUT_MIN_S` 配套）；
    * `movej`/`movej_sync` 按目标行程与倍率估算，与 daemon 的
      `joint_move_timeout_s` 同口径，再留出传输余量；
    * `trajectory_replay` 按记录时长 / 回放倍率加 60s 余量估算（100Hz 流式回放
      可能长达数分钟）；
    * `trajectory_record` 是阻塞到操作员停止的长命令（最多 60000 点 @100Hz），
      用固定 660s 上限；
    * 其余命令套 `COMMAND_TIMEOUT_S` 兜底。
    """
    if method == "move_path":
        return MOVE_PATH_COMMAND_TIMEOUT_S
    if method == "trajectory_record":
        return TRAJECTORY_RECORD_TIMEOUT_S
    if method == "joint_jog_start":
        return JOINT_JOG_COMMAND_TIMEOUT_S
    if method in ("movej", "movej_sync") and isinstance(params, dict):
        q = params.get("q")
        if isinstance(q, (list, tuple)) and q:
            speed = params.get("speed")
            current_q = state.get("q") if isinstance(state, dict) else None
            budget = joint_move_timeout_s(
                0.0, q, current_q, 1.0 if speed is None else speed)
            return max(COMMAND_TIMEOUT_S, budget + COMMAND_TIMEOUT_HEADROOM_S)
    if method == "trajectory_replay" and isinstance(params, dict):
        samples = params.get("samples")
        speed = params.get("speed")
        if speed is None:
            speed = 1.0
        duration_s: Optional[float] = None
        if (isinstance(samples, (list, tuple)) and len(samples) >= 2
                and isinstance(samples[0], dict)
                and isinstance(samples[-1], dict)):
            t0 = samples[0].get("t")
            t1 = samples[-1].get("t")
            if (isinstance(t0, (int, float)) and not isinstance(t0, bool)
                    and isinstance(t1, (int, float)) and not isinstance(t1, bool)
                    and math.isfinite(t0) and math.isfinite(t1)
                    and t1 >= t0):
                duration_s = float(t1) - float(t0)
        if (duration_s is not None
                and isinstance(speed, (int, float))
                and not isinstance(speed, bool)
                and math.isfinite(speed)
                and TRAJECTORY_MIN_SPEED <= float(speed) <= TRAJECTORY_MAX_SPEED):
            return max(COMMAND_TIMEOUT_S,
                       duration_s / float(speed)
                       + TRAJECTORY_TIMEOUT_HEADROOM_S)
    return COMMAND_TIMEOUT_S

#: 每个客户端**上行**队列的上限, 与下行队列的 256 同一条纪律 (见 `_enqueue_uplink`)。
UPLINK_QUEUE_MAX = 256

#: 多久广播一次日志流的位置 (`log_meta`: 序号 + 丢帧数)。取 2s 的理由: 丢帧与断流都是
#: 页面**自己发现不了**的事, 而 2s 短到"操作员还没开始困惑", 又长到不占可观的带宽
#: (一条几十字节)。它只在有客户端时发。
LOG_META_INTERVAL_S = 2.0

#: 等 uvicorn 真的开始监听的上限 (秒)。窗口要在那之后才指得过去, 所以这条等待是必须的;
#: 给上限是为了"端口被占/后端起不来"时如实报错, 而不是永远挂在启动路径上。
STARTUP_TIMEOUT_S = 15.0

#: `POST /api/export` 收得下的上限 (字节)。导出的 JSONL / CSV 是几个 MB 的量级, 遥测
#: 大会话到几十 MB; 128 MB 留足余量, 同时让"某个页面把整个内存灌进来"有一个明确的
#: 拒绝点 —— 这份字节在写盘前是要整个待在内存里的。
MAX_EXPORT_BYTES = 128 * 1024 * 1024

@dataclass
class _Client:
    """一个 WS 客户端 —— 自己的发送队列 + 自己的发送锁。

    ⚠ 队列是**必须**的: 状态广播可能来自会话的轮询线程, 而 `WebSocket.send_json`
    是 async 的。队列让广播变成 `put_nowait` (线程安全、非阻塞), 真正的 `await send`
    只发生在该客户端自己的 `_pump` 任务里 —— 慢客户端丢帧而不是拖住广播。
    """
    q: asyncio.Queue
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    #: 因队列满而被丢掉的 log 帧数。页面据此知道"这段空白是丢帧, 不是没发生"。
    dropped_logs: int = 0
    #: 因上行队列满而被挤掉的命令帧数。与 `dropped_logs` 成对: 前者是"页面少看了什么",
    #: 这个是"守护进程少做了什么" —— 断开时一并结账进日志。
    dropped_uplink: int = 0
    #: 这个客户端已经收到的最后一条 log 帧序号 (由 `_pump` 更新)。序号是页面判断
    #: "我漏了东西没有"的唯一证据 —— 空白与"什么都没发生"长得一模一样。
    last_log_seq: int = 0


def _is_loopback(host: str) -> bool:
    return host in LOOPBACK_HOSTS


def _hostname_of(netloc: str) -> str:
    """`localhost:8765` / `[::1]:8765` → `localhost` / `::1`。"""
    text = (netloc or "").strip().lower()
    if text.startswith("["):
        return text[1:].split("]", 1)[0]
    return text.rsplit(":", 1)[0] if ":" in text else text


def _encode_frame(message: dict) -> Optional[str]:
    """帧 → 线上 JSON; **不抛**, 编不出来就丢这一条。

    `allow_nan=False` 是刻意的 (NaN/Inf 不是合法 JSON, 前端 `JSON.parse` 也接不住),
    但异常**不许冒到调用它的那条任务里**: 那是客户端的推送泵或命令 worker, 死了以后
    socket 照开、界面照显示已连接, 而这边一条帧也发不出去 (issue #134)。`_r6` 与
    `jsonable` 已经把非有限浮点折成 0.0, 这里是最后一道兜底 (认不出的怪值)。
    """
    try:
        return json.dumps(message, ensure_ascii=False, allow_nan=False, default=str)
    except (TypeError, ValueError) as e:
        log.warning("丢弃一条无法序列化的 %s 帧: %s", message.get("t"), e)
        return None


def origin_allowed(origin: str, host: str, extra: Iterable[str] = ()) -> bool:
    """跨源 WebSocket 的准入判据 —— 浏览器不做同源限制, 所以判据只能在这里。

    两条一起才够, 少一条都是假修:

    * **同源** (Origin 的 netloc == Host) 挡的是"别的站点直接连本机端口";
    * **Host 必须是 loopback** 挡的是 **DNS rebinding** —— 那种攻击下 Origin 与 Host
      都是攻击者的域名, 同源判据会**通过**, 只有 Host 白名单能拦下。

    `extra` 是显式放行的源 (开发期的 vite)。判据只对**带 Origin 的握手**生效: 没有
    Origin 头说明是非浏览器客户端 (脚本 / 原生工具) —— 浏览器一定会发, 所以放行它不
    扩大威胁面 (本地进程本来就能直接开串口)。
    """
    if origin in DEV_ORIGINS or origin in extra:
        return True
    try:
        parts = urlsplit(origin)
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return False
    if parts.netloc.lower() != (host or "").strip().lower():
        return False
    return _hostname_of(host) in LOOPBACK_HOSTS


def _is_energy_down_frame(raw: str) -> bool:
    """这条上行帧是不是降能量方向的安全命令 (要绕开有序队列, 立刻处理)。

    ⚠ 解析失败 / 形状不对一律当**普通帧** —— 交给 `_on_upstream` 回 BadMessage,
    坏 JSON 没必要走旁路。这里只偷看 `t`/`m` 两个字段, 真正的校验仍在 `_on_upstream`。

    ⚠ 夹爪的 `gripper.stop` 也在这条旁路上 (§4.2): 它同样"永远可达" —— 排在一条
    3 秒的闭合命令后面就不是急停了。夹爪的 `gripper.disable` **不走**旁路: 文档
    明确要求它是普通排队命令。
    """
    try:
        msg = json.loads(raw)
    except (ValueError, TypeError):
        return False
    if not isinstance(msg, dict) or msg.get("t") != "cmd":
        return False
    method = msg.get("m")
    # `zero_stop` 是标零页的「停止并失能」: 与急停同一条纪律, 不能排在
    # `zero_manual_write` 之类的长命令后面。
    return (method in ENERGY_DOWN_COMMANDS or method == "gripper.stop"
            or method == "zero_stop")


def _is_parallel_frame(raw: str) -> bool:
    """这条上行帧是不是必须绕开有序队列 (`get_tcp` / `stop_jog`)。

    两类:

    * `get_tcp` —— 只读, 但会被**同一条**有序 worker 挡住: 一条 `movej` 在途时,
      worker 正 `await` 它, 后面排队的 `get_tcp` 直到运动结束才被取出来 —— 这正是
      UI 上 X/Y/Z 在运动期间冻结的原因。
    * `stop_jog` —— 松手停止必须能在续段 `movel` 在途时立刻执行; 排在后面就等于
      "松手后继续走完 16×步长"。它在固件侧是受控接管, 不改变机器状态以外的语义。
    * `trajectory_stop` —— 轨迹回放可能在 `_executor` 上流式跑几分钟, 停止请求
      必须绕开有序队列走接管通道 (它本身不碰 SDK)。
    * `READBACK_COMMANDS` 与 `SESSION_FREE_COMMANDS` —— 只读参数快照和纯静态/
      会话无关命令同样不占臂的有序通道, 不该被在途运动挡住。

    真正的 SDK 串行/同名命令配对由 `Session` 的只读通道、读回通道、`_tcp_gate`、
    `_param_gate` 与 `_takeover_executor` 负责。

    ⚠ 仍然只认 `t == "cmd"`; 坏 JSON / 别的帧交给 `_on_upstream` 回 BadMessage。
    """
    try:
        msg = json.loads(raw)
    except (ValueError, TypeError):
        return False
    if not isinstance(msg, dict) or msg.get("t") != "cmd":
        return False
    method = msg.get("m")
    return (method in READ_COMMANDS or method in READBACK_COMMANDS
            or method in TAKEOVER_COMMANDS
            or method in SESSION_FREE_COMMANDS)


def _is_supersede_frame(raw: str) -> bool:
    """显式标记为受控接管的 `movej` / `movej_sync` —— 它必须绕开有序队列。

    否则一条 15s 的 `movej` 正被 worker `await` 时, 后面的接管帧根本取不出来,
    "允许接管"就只剩 daemon 里的准入判定, 传输层仍然把它排在旧命令后面。
    """
    try:
        msg = json.loads(raw)
    except (ValueError, TypeError):
        return False
    if not isinstance(msg, dict) or msg.get("t") != "cmd":
        return False
    if msg.get("m") not in ("movej", "movej_sync"):
        return False
    params = msg.get("p")
    return isinstance(params, dict) and params.get("supersede") is True


def ownership_frame(snapshot: Optional[dict] = None) -> dict:
    """把注册表快照包成 `ownership` 帧 —— 握手时与每次变更各发一次。"""
    body = snapshot if snapshot is not None else {"devices": [], "revision": 0}
    return {"t": "ownership", **body}


def _serial_claimable(device: str) -> bool:
    """串口现在能不能被独占打开 (桥的进程是否已经放开它)。"""
    if os.name != "posix":
        return True
    try:
        import fcntl
    except ImportError:                                  # pragma: no cover
        return True
    path = os.path.realpath(device)
    try:
        fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    except FileNotFoundError:
        return True
    except OSError:
        return True
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def _vr_refusal_message(value: Any) -> str:
    """桥拒绝/失败时给人看的一句话（桥的回执里已经有 `error.message` 就用它）。"""
    if isinstance(value, dict):
        error = value.get("error")
        if isinstance(error, dict) and error.get("message"):
            return str(error["message"])
        if value.get("code"):
            return f"桥拒绝了这次动作（{value['code']}）"
    return "桥没有接受这次动作"


def _teleop_estop_error(value: Any) -> str:
    """遥操急停失败时给人看的一句话（`error` 优先，否则拼接各 worker 的错误）。"""
    if isinstance(value, dict):
        error = value.get("error")
        if isinstance(error, str) and error:
            return error
        errors = value.get("errors")
        if isinstance(errors, dict) and errors:
            return "; ".join(f"{name}: {err}" for name, err in errors.items())
        if errors:
            return str(errors)
    return str(value)


def _teleop_list_arms() -> List[Dict[str, str]]:
    """候选 CDC 臂口 (带 USB 序列号 —— 同型号两条臂必须按序列号区分)。"""
    out: List[Dict[str, str]] = []
    seen = set()
    for device in ports.list_serial_ports():
        serial = ports.serial_for_port(device) or ""
        label = f"{device} · S/N {serial}" if serial else device
        if device in seen:
            continue
        seen.add(device)
        out.append({"device": device, "serial": serial, "label": label})
    return out


def _is_gripper_frame(raw: str) -> bool:
    """这条上行帧是不是夹爪命令 —— 走夹爪自己的有序队列，不等臂运动。

    ⚠ 只认 `t == "cmd"` 且 `m` 以 `gripper.` 开头；`gripper.stop` 会先被
    `_is_energy_down_frame` 接走 (旁路), 不落到这里。
    """
    try:
        msg = json.loads(raw)
    except (ValueError, TypeError):
        return False
    if not isinstance(msg, dict) or msg.get("t") != "cmd":
        return False
    method = msg.get("m")
    return isinstance(method, str) and is_gripper_command(method)


#: `pick_free_http_port` 从 `start` 起最多试几个端口。多实例并存时后启动的实例
#: 会在这里往后找一个空闲端口。
HTTP_PORT_TRIES = netports.HTTP_PORT_TRIES


def pick_free_http_port(host: str = "127.0.0.1", start: int = netports.DEFAULT_HTTP_PORT,
                        tries: int = HTTP_PORT_TRIES) -> int:
    """从 `start` 起找一个能绑的端口 —— 被占用就 +1, 逐个试。找不到抛 `OSError`。

    ⚠ 这里是**先探测再交给 uvicorn**, 中间有一个极小的竞态窗口 (探到空 → 别人抢走)。
    可接受: 真撞上时 uvicorn 会自己报 `address already in use`, 而我们相对于"直接在
    端口冲突时崩掉"已经好了一大截 (计划要求: 被占用就自动换一个并打印实际端口)。

    默认起点来自 `netports.DEFAULT_HTTP_PORT` (49321) —— **不再是 8765**, 那是 VR
    bridge 的默认 WebSocket 端口 (issue #334)。
    """
    return netports.pick_free_port(host, start, tries)


def resolve_ui_dir(ui_dir: Optional[str], *,
                   repo_dist: Optional[Path] = None) -> Optional[Path]:
    """静态目录: 显式 `--ui-dir` 优先, 其次**冻结包里的界面**, 否则退回仓库 `dist/`。
    **不存在就返回 None**。

    计划要求「默认找仓库的 `dist/`, 不存在就跳过, 不要报错」—— 于是这里**不抛异常**,
    也**不创建**目录 (前端还没构建时, 守护进程照样要能起来, `/api/health` 照样能用)。

    ⚠ 冻结 (PyInstaller onefile) 后 `__file__` 指向解包目录, 仓库相对路径
    (`parents[3]/dist`) 必然不存在 —— 打包时界面放在 `_MEIPASS/dist`
    (见 `packaging/build.py` 的 `--add-data`), 所以这里要先认它。
    """
    if ui_dir:
        p = Path(ui_dir).expanduser()
        return p if p.is_dir() else None
    bundled = _bundled_ui_dir()
    if bundled is not None:
        return bundled
    base = repo_dist if repo_dist is not None else Path(__file__).resolve().parents[3] / "dist"
    return base if base.is_dir() else None


def _bundled_ui_dir() -> Optional[Path]:
    """冻结包里内嵌的界面目录 (`_MEIPASS/dist`); 非冻结或不存在时 `None`。"""
    base = getattr(sys, "_MEIPASS", None)
    if not base:
        return None
    p = Path(base) / "dist"
    return p if p.is_dir() else None


def _window_entry_url(url: str, ui_path: Optional[Path]) -> str:
    """给窗口的入口 URL 挂一个随前端构建变化的查询串。

    ⚠ **不挂的话, 窗口会一直渲染上一版界面。** 窗口用持久化的 webview 存储
    (`private_mode=False` + `storage_path`, 见 `window.run_window`) —— 那是为了留住
    操作员的设置 (localStorage/IndexedDB), 可 WebKit 顺手把整包前端也缓存到了磁盘。
    于是**重建或升级之后**, 磁盘上明明是新文件, 窗口却连一条静态请求都不发 (实测访问
    日志里只剩 `/api/logs` 这类不可缓存的接口), 界面停在旧版。

    入口文档是唯一一个 URL 不随内容变化的缓存文件 (各 chunk 都带内容哈希), 所以把它的 URL
    键在入口文件的 mtime 上就够: 构建没变 → 同一个 URL → 照常命中缓存; 构建变了 → 新 URL
    → 重新取, 而它引用的 chunk 名也随内容变了, 于是整包都换成新的。
    """
    if ui_path is None:
        return url
    try:
        token = (ui_path / "index.html").stat().st_mtime_ns
    except OSError:
        return url
    return f"{url}?v={token}"


class Daemon:
    """会话 + 客户端集合 —— 一个进程一个实例 (`create_app` 把它封进 FastAPI)。

    单独成类是为了让 HTTP/WS 之外的东西 (广播、批量发送) 能被单测直接调, 不必起服务。
    """

    def __init__(self, session: Session, *, gripper: Optional[Any] = None,
                 version: str = __version__,
                 ui_dir: Optional[Path] = None,
                 allow_origins: Iterable[str] = (),
                 ui_languages: Iterable[str] = (),
                 updater: Optional[Any] = None,
                 http_port: Optional[int] = None,
                 bridge_port: Optional[int] = None,
                 teleop_arm_port: Optional[int] = None,
                 teleop_gripper_port: Optional[int] = None,
                 vr: Optional[Any] = None,
                 bridge_status: Optional[dict] = None,
                 vr_owns_serial: bool = False) -> None:
        self.session = session
        #: 网络端口登记表 (issue #334): HTTP 在这里登记, bridge 8765 与遥操
        #: zenoh 17447/17448 在 `PortRegistry.default()` 里登记 (可显式覆盖)。
        self.net_ports = netports.PortRegistry.default(
            bridge_port=bridge_port, teleop_arm_port=teleop_arm_port,
            teleop_gripper_port=teleop_gripper_port)
        self.net_ports.register(
            netports.ROLE_HTTP,
            netports.DEFAULT_HTTP_PORT if http_port is None else int(http_port))
        #: 设备所有权注册表 (issue #334) —— 设备身份、独占租约与有序交棒。
        #: 真机设备另占跨进程文件锁, 两个 Studio 实例不能同时持有同一台设备。
        fake = (bool(getattr(session, "fake", False))
                or bool(getattr(gripper, "fake", False)))
        self.ownership = ownership.DeviceRegistry(
            guard=None if fake else device_locks.DeviceLocks())
        self.manual_owner = ownership.ManualOwner(session, gripper)
        self.upgrade_owner = ownership.UpgradeOwner(session)
        #: 手动连接申请租约时认定的设备 —— 连上后与实际链路身份对账 (自动发现可能
        #: 先试上次的口再换到另一台)。
        self._manual_arm_device: Optional[ownership.Device] = None
        self._manual_arm_lease: Optional[ownership.Lease] = None
        #: 一次 connect 已发起但还没落到 connected —— 异步握手失败 (`conn status=error`)
        #: 时据此释放这次失败连接占的租约 (已连上后的链路故障不算)。
        self._arm_connect_pending = False
        self._manual_gripper_device: Optional[ownership.Device] = None
        self._manual_gripper_lease: Optional[ownership.Lease] = None
        self._gripper_connect_pending = False
        #: 事件循环引用 —— 必须在任何监听器注册之前赋好：所有权 / 会话事件的
        #: 监听器可能在本对象构造期间就出发，`broadcast_threadsafe` 要读它。
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        #: VR 通道 —— 桥是**另一台进程**, 这条会话只订它的快照、发它的动作。
        #: `None` = 本进程不带 VR（`--no-vr`, 或没有 zenoh）。
        self.vr = vr
        #: 本进程启动 VR 桥的结局（`BridgeStatus.as_dict()`）。
        self.bridge_status = bridge_status
        #: 本进程最后一次**下达成功**的 VR 链路动作（`"start"` / `"stop"` / `None`）。
        self._vr_link_cmd: Optional[str] = None
        self._vr_started_at = 0.0
        self._vr_frame_times: dict[str, tuple[int, float]] = {}
        #: VR 当前持有的设备租约（daemon 代表桥持有）。
        self._vr_lease: Optional[ownership.Lease] = None
        #: 桥可用且没被手动接管时, 机械臂串口归桥 —— 手动连接必须先显式接管。
        self._vr_reserved = bool(vr_owns_serial)
        #: 正在执行一次显式「释放串口」，期间快照同步不再补登记 VR 租约。
        self._vr_releasing = False
        #: 操作员显式释放过串口：桥重启等非显式动作不自动把它收回 VR。
        self._vr_released = False
        self._vr_released_pids: dict[str, Optional[int]] = {}
        self._vr_connected = False
        #: zenoh 线程按快照补登记夹爪，与命令线程的 takeover 共用这把锁。
        self._vr_claim_lock = threading.Lock()
        #: 开始遥操与释放串口都跨阻塞的桥回调，必须全程互斥 (不能靠 `_vr_claim_lock` 短临界区)。
        self._vr_handoff_lock = threading.Lock()
        #: 启动时本机枚举到的机械臂 —— 桥快照还没到的时候先按它预占。
        self._vr_discovered_arms: List[ownership.Device] = []
        #: VR 连接态的重播任务 (见 `_vr_conn_loop`) —— 只有起了 VR 通道才起。
        self.vr_conn_task: Optional[asyncio.Task] = None
        if vr is not None:
            self.vr_owner = ownership.VrOwner(
                stop_teleop=self._vr_stop_teleop,
                release_devices=self._vr_release_devices,
                status=self._vr_owner_status)
            self.ownership.register_adapter(self.vr_owner)
        self.ownership.register_adapter(self.manual_owner)
        self.ownership.register_adapter(self.upgrade_owner)
        set_ownership = getattr(session, "set_ownership", None)
        if callable(set_ownership):
            set_ownership(self.ownership)
        self.ownership.add_listener(self._on_ownership_event)
        if vr is not None:
            vr.add_listener(self._on_vr_event)
            if self._vr_reserved and not bool(getattr(session, "fake", False)):
                self._preclaim_vr_devices()
        #: 同构主从遥操 (#294) —— 受管子进程 + 租约 + 状态帧。
        self.teleop = TeleopSession(
            registry=self.ownership, net_ports=self.net_ports,
            fake=bool(getattr(session, "fake", False)),
            on_event=self._on_teleop_event, on_obs=self._on_teleop_obs)
        #: 桌面自己的语言列表 (`ui_language.desktop_languages`), 由
        #: `/api/ui-language.js` 交给页面, 也在 `/api/health` 里如实显示。
        #: 空 = 认不出来 (非 Linux, 或环境里没有可用的 locale), 页面退回 navigator。
        self.ui_languages = list(ui_languages)
        #: 夹爪会话 (§3) —— 与臂会话并列, 各推各的帧、各走各的命令白名单。
        #: `None` = 本进程没有夹爪 (非 Linux, 或 `--no-gripper`)。
        self.gripper = gripper
        #: 应用更新 (检查、下载、安装)。永远是对象, 禁用时状态是 `disabled` ——
        #: `/api/update` 无论什么形态都要能答话。
        self.updater = updater
        self.version = version
        self.ui_dir = ui_dir
        #: **额外**放行的跨源源 (命令行 `--allow-origin`)。`DEV_ORIGINS` 由
        #: `origin_allowed` 自己认, 不在这里重复。
        self.allow_origins = frozenset(allow_origins)
        self.clients: List[_Client] = []
        #: 已广播的结构化记录条数 (单调递增, 也是 `log` 帧的 `seq`)。
        self._log_seq = 0
        #: 因某个客户端队列满而丢掉的 log 帧数 (全局累计)。
        self._log_dropped = 0
        #: 夹爪看门狗的心跳任务 (见 `_gripper_heartbeat_loop`)。
        self.heartbeat_task: Optional[asyncio.Task] = None
        #: 日志流位置的播报任务 (见 `_log_meta_loop`) —— 与夹爪无关, 总是起。
        self.log_meta_task: Optional[asyncio.Task] = None
        # 命令准入的最后一瞥: 服务层在收请求时查过 `update_applying()`, 但一条
        # 已通过检查、还在 `to_thread` 里排队的命令可能赶在安装占位之前进入执行器。
        # 把同一个闸门放进两个会话的准入临界区, 两个方向就都封住了。
        session.set_command_gate(self._command_blocked_by_apply)
        # 会话事件 (可能来自轮询线程/执行器线程) → 事件循环的桥
        session.add_listener(self._on_session_event)
        if gripper is not None:
            set_gate = getattr(gripper, "set_command_gate", None)
            if set_gate is not None:
                set_gate(self._command_blocked_by_apply)
            gripper.add_listener(self._on_gripper_event)
        # 结构化记录 → `log` 帧 (issue #79 第 2 点)。文件仍是权威历史, 这一路只让页面
        # 实时跟上; 没有客户端时 `_on_log_record` 立刻返回, 不排任何东西。
        obs.set_sink(self._on_log_record)

    # ------------------------------------------------------------ 更新状态的聚合
    def _update_safety(self, state: Optional[dict] = None) -> dict:
        """安装前要看的几条事实 —— 与更新状态一起交给页面。

        这是**提示**, 不是闸门: 真正的拒绝发生在 `/api/update/apply` 与 helper 里
        (见 `docs/OTA.md` §3.3 的 "Safety gates")。页面拿它来提前画警告, daemon 仍会
        在请求到达时重新读一遍。
        """
        def ask(obj: Any, name: str) -> bool:
            fn = getattr(obj, name, None)
            if fn is None:
                return False
            try:
                return bool(fn())
            except Exception:  # noqa: BLE001 - 一条提示读不到不该让状态接口失败
                log.warning("读取更新安全信息 %s 失败", name, exc_info=True)
                return False

        gripper = self.gripper
        return {
            "motionInFlight": ask(self.session, "motion_in_flight"),
            "firmwareRunning": ask(self.session, "firmware_running"),
            "armEnabled": ask(self.session, "arm_enabled"),
            "gripperEnabled": ask(gripper, "enabled") if gripper is not None else False,
            "gripperHolding": ask(gripper, "holding") if gripper is not None else False,
            # open/close/move 正在进行: 重启会把动作切断。与 holding 一样走确认闸门。
            "gripperMoving": ask(gripper, "moving") if gripper is not None else False,
            "targetWritable": None if state is None else state.get("targetWritable"),
        }

    def update_state(self) -> dict:
        """`GET /api/update` 的完整负载: 更新器的状态 + 本进程的安全事实。"""
        state = dict(self.updater.state())
        state["safety"] = self._update_safety(state)
        return state

    def update_required(self) -> bool:
        """强制更新是否生效 —— 命令准入要问它, 每一条命令都问一次。"""
        try:
            return bool(self.updater.required())
        except AttributeError:  # 测试用的假更新器可能只有 state()
            return bool(self.updater.state().get("required"))

    def update_applying(self) -> bool:
        """安装是否已开始 —— 命令准入要问它, 免得运动被重启切断。"""
        try:
            return bool(self.updater.applying())
        except AttributeError:  # 测试用的假更新器可能只有 state()
            return self.updater.state().get("status") == "applying"

    def _command_blocked_by_apply(self, method: str) -> bool:
        """`Session` / `GripperSession` 准入临界区里的最终闸门。"""
        return (updates.command_blocked_by_update_apply(method)
                and self.update_applying())

    # ------------------------------------------------------------ 设备所有权 → WS
    def _on_ownership_event(self, snapshot: dict) -> None:
        """所有权变更监听器 —— 可能来自任何线程, 只做线程安全的投递。"""
        self.broadcast_threadsafe(ownership_frame(snapshot))

    # ------------------------------------------------------------ VR 持有者与租约
    def _desired_vr_devices(self) -> List[ownership.Device]:
        """VR 应持有的设备：桥快照里的臂/夹爪 + 启动时本机枚举到的机械臂。"""
        devices = self._vr_devices_from_snapshots()
        seen = {dev.id for dev in devices}
        for dev in self._vr_discovered_arms:
            if dev.id not in seen:
                seen.add(dev.id)
                devices.append(dev)
        return devices

    def _preclaim_vr_devices(self) -> None:
        """桥可用: 把本机枚举到的机械臂以及桥快照里认到的夹爪登记为 VR 持有。"""
        self._vr_discovered_arms = self._discovered_arm_devices()
        devices = self._desired_vr_devices()
        if not devices:
            return
        try:
            with self._vr_claim_lock:
                self._vr_lease = self.ownership.claim(
                    ownership.VR, ownership.EXCLUSIVE, devices)
        except Exception:  # noqa: BLE001 - 已被别处占用就保持现状
            log.warning("启动时登记 VR 设备租约失败", exc_info=True)

    def _sync_vr_devices_from_snapshot(self, arm: str, snap: dict, received: float) -> None:
        """收到桥快照后把新认到的设备（尤其是夹爪 CAN 口）补进 VR 租约。

        启动时 `_preclaim_vr_devices` 可能早于桥的首个快照，只能先占本机枚举到的
        机械臂；夹爪 CAN 口只在桥快照的 `arm.gripper` 里。预占它才能让手动夹爪页在
        遥操前就看到 VR 占用 —— CAN 没有内核级独占，不预占两边会静默抢同一只夹爪。
        """
        if self.vr is None or bool(getattr(self.session, "fake", False)):
            return
        with self._vr_claim_lock:
            # Order frames on the bridge clock, measure age only on our monotonic clock.
            ts = snap.get("ts")
            if isinstance(ts, int):
                previous = self._vr_frame_times.get(arm)
                if previous and ts <= previous[0]:
                    return
                self._vr_frame_times[arm] = (ts, received)
            if self._vr_releasing:
                return
            if self._vr_released:
                if not isinstance(ts, int):
                    return
                if not self._vr_snapshot_active(snap):
                    if snap.get("owner") == "none" and self._vr_follow_stopped(snap):
                        self._vr_released_pids.pop(arm, None)
                    return
                # A newer frame can still be in flight from before release.
                # Until we see idle, only a changed follow PID proves a restart.
                if arm in self._vr_released_pids:
                    old_pid = self._vr_released_pids[arm]
                    pid = self._vr_follow_pid(arm, snap)
                    if old_pid is None or pid is None or pid == old_pid:
                        return
            elif not self._vr_reserved and self._vr_lease is None:
                link = snap.get("link")
                if not (isinstance(link, dict) and link.get("forward_enabled")
                        or self._vr_snapshot_active(snap)):
                    return
            devices = self._desired_vr_devices()
            if not devices:
                return
            desired = {dev.id for dev in devices}
            if self._vr_lease is not None and set(self._vr_lease.devices) == desired:
                return
            try:
                lease = self.ownership.claim(
                    ownership.VR, ownership.EXCLUSIVE, devices)
            except Exception as exc:  # noqa: BLE001 - 冲突由所有权帧呈现
                log.debug("补登记 VR 设备租约失败: %s", exc)
                return
            old, self._vr_lease = self._vr_lease, lease
            if old is not None and old.id != lease.id:
                self.ownership.release(old)
            self._vr_reserved = True
            self._vr_released = False

    def _discovered_arm_devices(self) -> List[ownership.Device]:
        found: List[ownership.Device] = []
        seen = set()
        try:
            candidates = ports.list_serial_ports()
        except Exception:  # noqa: BLE001 - 枚举失败就当没有
            candidates = []
        for path in candidates:
            try:
                if ports.serial_for_port(path) is None:
                    continue
            except Exception:  # noqa: BLE001
                continue
            dev = ownership.resolve_arm_device(path)
            if dev.id not in seen:
                seen.add(dev.id)
                found.append(dev)
        return found

    def _vr_devices_from_snapshots(self) -> List[ownership.Device]:
        devices: List[ownership.Device] = []
        seen = set()
        if self.vr is not None:
            for snap in self.vr.snapshots().values():
                arm = snap.get("arm") if isinstance(snap, dict) else None
                if not isinstance(arm, dict):
                    continue
                raw_device = arm.get("device")
                if isinstance(raw_device, str) and raw_device.strip():
                    dev = ownership.resolve_arm_device(raw_device.strip())
                    if dev.id not in seen:
                        seen.add(dev.id)
                        devices.append(dev)
                raw_grip = arm.get("gripper")
                if isinstance(raw_grip, str) and raw_grip.strip():
                    dev = ownership.gripper_device(raw_grip.strip(), 0x08)
                    if dev.id not in seen:
                        seen.add(dev.id)
                        devices.append(dev)
        return devices

    def _vr_claim_devices(
            self, *, takeover: bool,
            check_deadline: Optional[Callable[[], None]] = None) -> Optional[ownership.Lease]:
        """为 VR 申请设备租约 (fake 会话用 `arm:fake` 走同一套所有权)。"""
        if self.vr is None:
            return None
        if bool(getattr(self.session, "fake", False)):
            devices = [ownership.arm_device("fake", "fake")]
        else:
            if not self._vr_discovered_arms:
                self._vr_discovered_arms = self._discovered_arm_devices()
            devices = self._desired_vr_devices()
        if not devices:
            return None
        with self._vr_claim_lock:
            lease = self.ownership.claim(
                ownership.VR, ownership.EXCLUSIVE, devices, takeover=takeover,
                check_deadline=check_deadline)
            old, self._vr_lease = self._vr_lease, lease
            if old is not None and old.id != lease.id:
                self.ownership.release(old)
            self._vr_reserved = True
            self._vr_released = False
        return lease

    def _vr_snapshot_active(self, snap: dict) -> bool:
        """桥快照是否表明跟随服务正占着机械臂（在跟随或在跑 follow 进程）。"""
        if snap.get("owner") == "vr":
            return True
        procs = snap.get("processes")
        if isinstance(procs, dict):
            for name, state in procs.items():
                if (isinstance(name, str) and state == "running"
                        and name.startswith("follow_server")):
                    return True
        link = snap.get("link")
        if isinstance(link, dict) and link.get("state") == "following":
            return True
        return False

    @staticmethod
    def _vr_follow_pid(arm: str, snap: dict) -> Optional[int]:
        details = snap.get("processes_detail")
        if not isinstance(details, dict):
            return None
        follow = details.get(f"follow_server_{arm}") or details.get("follow_server")
        pid = follow.get("pid") if isinstance(follow, dict) else None
        return pid if isinstance(pid, int) and pid > 0 else None

    @staticmethod
    def _vr_follow_stopped(snap: dict) -> bool:
        procs = snap.get("processes")
        if not isinstance(procs, dict):
            return False
        follow = [state for name, state in procs.items()
                  if isinstance(name, str) and name.startswith("follow_server")]
        return bool(follow) and all(state == "stopped" for state in follow)

    def _vr_teleop_stopped_confirmed(self) -> bool:
        """正向证据：快照明确报了状态且都表明遥操没在跟随/跟随进程没在跑。"""
        if self.vr is None:
            return False
        snapshots = self.vr.snapshots()
        now = time.monotonic()
        for arm, snap in snapshots.items():
            if not isinstance(snap, dict) or snap.get("owner") != "none":
                return False
            latest = self._vr_frame_times.get(arm)
            if (not latest or snap.get("ts") != latest[0] or latest[1] <= self._vr_started_at
                    or now - latest[1] > SNAPSHOT_STALE_S):
                return False
            link = snap.get("link")
            if (not isinstance(link, dict) or link.get("state") not in ("idle", "latched")
                    or not self._vr_follow_stopped(snap)):
                return False
        return bool(snapshots)

    def _vr_stop_teleop(self) -> None:
        """交棒时让桥停止转发并 latch 持位; 无法确认已停且持位则拒绝释放。"""
        if self.vr is None:
            return
        try:
            receipt = self.vr.execute("vr.teleop_stop", {})
        except VrBridgeUnreachableError as exc:
            if self._vr_teleop_stopped_confirmed():
                log.info("交棒时 VR 桥不可达但快照确认遥操未在运行 (视为已停)")
                self._vr_link_cmd = "stop"
                return
            raise VrReleaseBlockedError(
                "vr_bridge_unreachable",
                f"无法确认遥操已停止：VR 桥不可达（{exc}）",
                message_en=(
                    "Cannot confirm teleoperation stopped: "
                    f"the VR bridge is unreachable ({exc})"),
            ) from exc
        if isinstance(receipt, dict) and receipt.get("ok") is True:
            self._vr_link_cmd = "stop"
            return
        if self._vr_teleop_stopped_confirmed():
            # 快照确认跟随服务本来就没在跑/没在跟随：没有需要持位的运动，串口可以放。
            self._vr_link_cmd = "stop"
            return
        code = receipt.get("code") if isinstance(receipt, dict) else None
        detail = _vr_refusal_message(receipt)
        raise VrReleaseBlockedError(
            "vr_stop_unconfirmed",
            f"无法确认遥操已停止并持位：{detail}",
            message_en=(
                "Cannot confirm teleoperation stopped and the arm is holding: "
                "the follow server refused the stop or was unreachable"
                + (f" ({code})" if isinstance(code, str) and code else "")
            ),
            detail={"receipt": receipt} if isinstance(receipt, dict) else {},
        )

    def _vr_release_port(self) -> dict:
        """显式释放 VR 持有的机械臂串口：复用交棒顺序，成功后不自动回收。"""
        with self._vr_handoff_lock:
            with self._vr_claim_lock:
                lease = self._vr_lease
                if lease is None:
                    return {"released": False, "devices": []}
                # A manual takeover can supersede part or all of the cached lease.
                devices = [d for d in lease.devices if self.ownership.lease_for(d) is lease]
                if not any(d.startswith(f"{ownership.ARM}:") for d in devices):
                    return {"released": False, "devices": []}
                follow_pids = {
                    arm: self._vr_follow_pid(arm, snap)
                    for arm, snap in self.vr.snapshots().items() if isinstance(snap, dict)
                }
                self._vr_releasing = True
            try:
                try:
                    self.vr_owner.release(devices)
                except VrReleaseBlockedError:
                    raise
                except Exception as exc:  # noqa: BLE001 - 交棒失败/超时统一成结构化原因
                    raise VrReleaseBlockedError(
                        "vr_release_failed",
                        f"释放串口失败：串口仍被占用或等待超时（{exc}）",
                        message_en=(
                            "Release failed: the serial port is still busy or "
                            f"release timed out ({exc})"),
                        detail={"devices": devices},
                    ) from exc
                with self._vr_claim_lock:
                    if self._vr_lease is not lease or not self.ownership.release(lease):
                        return {"released": False, "devices": []}
                    self._vr_lease = None
                    self._vr_reserved = False
                    self._vr_released = True
                    self._vr_released_pids = follow_pids
                    self._vr_link_cmd = "stop"
            finally:
                with self._vr_claim_lock:
                    self._vr_releasing = False
            return {"released": True, "devices": devices}

    def _vr_start_teleop(self, payload: dict, *, takeover: bool,
                         deadline: Optional[float] = None) -> dict:
        """开始遥操的全程（claim → 桥执行 → 成功/回滚）与释放串口互斥。"""
        # wait_for cannot cancel a worker blocked on the handoff lock or claim.
        def check_deadline() -> None:
            if deadline is not None and time.monotonic() >= deadline:
                raise asyncio.TimeoutError

        with self._vr_handoff_lock:
            with self._vr_claim_lock:
                previous_lease = self._vr_lease
                previous_reserved = self._vr_reserved
                previous_released = self._vr_released
            check_deadline()
            claimed = self._vr_claim_devices(takeover=takeover, check_deadline=check_deadline)
            handover = ({"released": True, "takeover": takeover,
                         "devices": list(claimed.devices)}
                        if claimed is not None else {})

            def rollback() -> None:
                if claimed is None:
                    return
                with self._vr_claim_lock:
                    lease = self._vr_lease
                    if lease is claimed and lease is not previous_lease:
                        self._vr_lease = previous_lease
                        self._vr_reserved = previous_reserved
                        self._vr_released = previous_released
                        self.ownership.release(lease)

            try:
                check_deadline()
                value = self.vr.execute("vr.teleop_start", payload)
            except Exception:
                rollback()
                raise
            ok = bool(isinstance(value, dict) and value.get("ok"))
            if ok:
                self._vr_started_at = time.monotonic()
                self._vr_link_cmd = "start"
            else:
                rollback()
            return {"ok": ok, "value": value, "handover": handover}

    def _vr_owner_status(self) -> dict:
        status: dict = {"link": self._vr_link_cmd}
        if self.vr is not None:
            status["channel"] = self.vr.status
        if self.bridge_status is not None:
            status["bridge"] = self.bridge_status.get("state")
        return status

    def _vr_bridge_processes_stopped(self) -> bool:
        """桥快照里的受管进程是否都已停下。

        CAN raw socket 没有内核级独占（多个进程可以同时 bind），释放夹爪 CAN 时
        不能像串口那样靠 flock 探测；以桥托管的进程（follow / gripper_server /
        effector / teleop / status_aggregator）都退出为准，避免交接后桥的末端
        节点或夹爪服务还在往总线上发帧。
        """
        if self.vr is None:
            return True
        for snap in self.vr.snapshots().values():
            if not isinstance(snap, dict):
                continue
            processes = snap.get("processes")
            if isinstance(processes, dict) and any(
                    isinstance(state, str) and state == "running"
                    for state in processes.values()):
                return False
            effector = snap.get("effector")
            if isinstance(effector, dict) and effector.get("status") == "running":
                return False
        return True

    def _vr_bridge_process_state_known(self) -> bool:
        """快照里有没有受管的进程状态（旧桥或还没收到快照时没有）。"""
        if self.vr is None:
            return False
        for snap in self.vr.snapshots().values():
            if isinstance(snap, dict) and isinstance(snap.get("processes"), dict) \
                    and snap["processes"]:
                return True
        return False

    def _vr_gripper_service_endpoints(self) -> List[Tuple[str, int]]:
        """夹爪服务（gripper_server）可能监听的 host:port；没写地址时用桥主机的默认 9003。

        桥在别的机器时，快照里的 127.0.0.1 指的是桥那台主机，所以用 `vr.endpoint`
        的主机名顶替。
        """
        if self.vr is None:
            return []
        bridge_host = ""
        _, slash, hostport = str(getattr(self.vr, "endpoint", "") or "").partition("/")
        if slash:
            vhost = hostport.rpartition(":")[0].strip("[]")
            if vhost and vhost not in ("127.0.0.1", "localhost", "::1"):
                bridge_host = vhost
        endpoints: List[Tuple[str, int]] = []
        for snap in self.vr.snapshots().values():
            effector = snap.get("effector") if isinstance(snap, dict) else None
            if not isinstance(effector, dict):
                continue
            kind = str(effector.get("kind") or "")
            if kind and kind != "gripper":
                continue
            host, port = bridge_host or "127.0.0.1", 9003
            remote = effector.get("remote")
            if isinstance(remote, str) and remote.strip():
                rhost, sep, port_text = remote.strip().rpartition(":")
                if sep and port_text.isdigit():
                    host = rhost.strip().strip("[]") or "127.0.0.1"
                    if host in ("127.0.0.1", "localhost", "::1") and bridge_host:
                        host = bridge_host
                    port = int(port_text)
            if (host, port) not in endpoints:
                endpoints.append((host, port))
        return endpoints or [(bridge_host or "127.0.0.1", 9003)]

    def _vr_gripper_service_reachable(self) -> bool:
        """夹爪服务是否还在监听 —— 在监听就说明它可能仍占着夹爪 CAN。

        桥不可达时拿不到它托管的进程状态，CAN raw socket 又没有内核级独占、探不到
        占用，只能按端点探活：9003 还在应答就说明 `gripper_server` 还活着，不能放。
        """
        for endpoint in self._vr_gripper_service_endpoints():
            try:
                with socket.create_connection(endpoint, timeout=0.25):
                    return True
            except OSError:
                continue
        return False

    def _vr_release_devices(self, devices: Sequence[str]) -> bool:
        """停掉桥托管的进程并等它们真正放下串口 / CAN; 返回设备是否已释放。"""
        bridge_unreachable = False
        if self.vr is not None:
            names: List[str] = []
            for snap in self.vr.snapshots().values():
                procs = snap.get("processes") if isinstance(snap, dict) else None
                if isinstance(procs, dict):
                    for name in procs:
                        if isinstance(name, str) and name not in names:
                            names.append(name)
            if names:
                try:
                    self.vr.execute("vr.stop_processes", {"processes": names})
                except VrBridgeUnreachableError:
                    bridge_unreachable = True
                    log.info("释放 VR 设备时桥不可达 (按夹爪服务探活判断 CAN 是否已释放)")
                except Exception:  # noqa: BLE001 - 停进程失败仍以设备可开为准
                    log.warning("停止 VR 桥托管的进程失败", exc_info=True)
        addresses: List[str] = []
        needs_can = False
        for entry in self.ownership.snapshot().get("devices", []):
            if entry.get("id") not in devices:
                continue
            kind = entry.get("kind")
            if kind == ownership.ARM:
                addr = entry.get("address")
                if isinstance(addr, str) and addr:
                    addresses.append(addr)
            elif kind == ownership.GRIPPER:
                needs_can = True
        if not addresses and not needs_can:
            self._vr_reserved = False
            return True
        deadline = time.monotonic() + ownership.CLOSE_TIMEOUT_S
        while time.monotonic() < deadline:
            serial_ready = all(_serial_claimable(addr) for addr in addresses)
            if not needs_can:
                can_ready = True
            elif bridge_unreachable or not self._vr_bridge_process_state_known():
                # 桥不可达时不能假设它托管的 gripper_server 也停了: 桥崩溃后子进程
                # 可能还活在自己进程组里占着 CAN，探到服务还在监听就继续等。
                can_ready = not self._vr_gripper_service_reachable()
            else:
                can_ready = self._vr_bridge_processes_stopped()
            if serial_ready and can_ready:
                self._vr_reserved = False
                return True
            time.sleep(0.1)
        return False

    def _on_vr_event(self, event: dict) -> None:
        """VR 通道监听器 —— 回调来自 **zenoh 的线程**, 只做线程安全的投递。"""
        kind = event.get("t")
        if kind == "vr_conn":
            status = event.get("status")
            if status == "connected":
                self._vr_connected = True
            else:
                was_connected, self._vr_connected = self._vr_connected, False
                if was_connected and self._vr_lease is not None:
                    with self._vr_claim_lock:
                        lease, self._vr_lease = self._vr_lease, None
                        self.ownership.release(
                            lease, abnormal=("crash", "VR 桥连接中断, 设备状态未知"))
                    self._vr_link_cmd = None
        elif kind == "vr_state":
            # 快照到得比预占晚时补登记夹爪 CAN；桥在别处被打开 (例如命令行 `--ctl up`)
            # 时同样在这里补登记 VR 租约。
            snap = event.get("state")
            snap = snap if isinstance(snap, dict) else {}
            arm = str(event.get("arm") or snap.get("arm_id") or "armA")
            self._sync_vr_devices_from_snapshot(arm, snap, event.get("stamp") or time.monotonic())
        self.broadcast_threadsafe(event)

    # ------------------------------------------------------------ 同构遥操 (#294)
    def _on_teleop_event(self, frame: dict) -> None:
        self.broadcast_threadsafe(frame)

    def _on_teleop_obs(self, event: str, body: str, level: Optional[str],
                       worker: Optional[str], fields: dict) -> None:
        obs.log(level or "INFO", event, body=body, fields=fields)

    # ------------------------------------------------------------ 会话事件 → WS
    def _on_session_event(self, event: dict) -> None:
        """会话监听器 —— **可能在任何线程上被调用**, 故只做线程安全的投递。"""
        if event.get("t") == "conn":
            status = event.get("status")
            if status == "connected":
                self._arm_connect_pending = False
                self._reconcile_manual_arm_lease()
            elif status == "error" and self._arm_connect_pending:
                self._release_failed_arm_claim()
        self.broadcast_threadsafe(event)

    def _release_failed_arm_claim(self) -> None:
        """异步握手/打开失败 ⇒ 释放这次连接申请的手动租约 (设备并未被打开)。"""
        lease, self._manual_arm_lease = self._manual_arm_lease, None
        self._manual_arm_device = None
        self._arm_connect_pending = False
        if lease is not None and not self.session.connected:
            log.info("连接失败, 释放手动机械臂租约: %s", lease.devices)
            self.ownership.release(lease)

    def _reconcile_manual_arm_lease(self) -> None:
        """连上之后把租约对齐到**实际**连上的那台臂 (按序列号识别)。

        自动发现会按"上次的口 → 发现"依次试; 两条同型号的臂换过 `ttyACM` 编号时,
        先认定的设备可能不是最后打开的那台。对不上就把租约挪到实际设备; 若那台正归
        别的持有者, 断开这次连接而不是让它继续占着别人的设备。
        """
        actual = getattr(self.session, "current_arm_device", lambda: None)()
        claimed = self._manual_arm_device
        if actual is None or claimed is None or actual.id == claimed.id:
            return
        owner = self.ownership.owner_of(actual.id)
        if owner not in (None, ownership.MANUAL):
            log.warning("自动连接连上的 %s 正由 %s 持有, 断开这次手动会话",
                        actual.id, owner)
            threading.Thread(target=self._disconnect_manual_arm,
                             name="litearm-ownership-reconcile",
                             daemon=True).start()
            return
        old_lease = self._manual_arm_lease
        if old_lease is not None:
            self.ownership.release(old_lease)
        else:
            self.ownership.release_owner(ownership.MANUAL, kind=ownership.ARM)
        try:
            self._manual_arm_lease = self.ownership.claim(
                ownership.MANUAL, ownership.EXCLUSIVE, [actual])
            self._manual_arm_device = actual
        except Exception:  # noqa: BLE001 - 对账失败不能留着无租约的连接
            log.warning("把机械臂租约对齐到 %s 失败, 断开这次连接", actual.id,
                        exc_info=True)
            threading.Thread(target=self._disconnect_manual_arm,
                             name="litearm-ownership-reconcile",
                             daemon=True).start()

    def _on_gripper_event(self, event: dict) -> None:
        """夹爪会话监听器 —— 同样只做线程安全的投递。"""
        if event.get("t") == "gripper_conn":
            status = event.get("status")
            if status == "connected":
                self._gripper_connect_pending = False
            elif status == "error" and self._gripper_connect_pending:
                # 异步握手失败 ⇒ 只释放**这次**申请的那台夹爪的租约。
                lease = self._manual_gripper_lease
                self._manual_gripper_lease = None
                self._manual_gripper_device = None
                self._gripper_connect_pending = False
                if lease is not None:
                    log.info("夹爪连接失败, 释放手动租约: %s", lease.devices)
                    self.ownership.release(lease)
        self.broadcast_threadsafe(event)

    # ------------------------------------------------------------ 手动控制的设备租约
    def _arm_device_for(self, port: Optional[str]) -> ownership.Device:
        target = self.session.connect_target(port)
        return ownership.resolve_arm_device(
            target, fake=bool(getattr(self.session, "fake", False)))

    def _acquire_manual_arm_lease(
            self, device: ownership.Device, *,
            takeover: bool) -> tuple[ownership.Lease, bool]:
        created_vr: Optional[ownership.Lease] = None
        if (self._vr_reserved and self.vr is not None
                and not bool(getattr(self.session, "fake", False))
                and self.ownership.owner_of(device.id) is None):
            # 桥可用时串口归桥: 先以 VR 名义登记, 手动连接必须显式接管。
            try:
                created_vr = self.ownership.claim(
                    ownership.VR, ownership.EXCLUSIVE, [device])
                self._vr_lease = created_vr
            except Exception:  # noqa: BLE001 - 冲突照常交给下面的 claim
                log.debug("登记 VR 机械臂租约失败", exc_info=True)
        already = self.ownership.owner_of(device.id) == ownership.MANUAL
        try:
            lease = self.ownership.claim(
                ownership.MANUAL, ownership.EXCLUSIVE, [device], takeover=takeover)
        except OwnershipConflict as exc:
            if (created_vr is not None
                    and exc.holder.get("owner") == ownership.EXTERNAL):
                self.ownership.release(created_vr)
                if self._vr_lease is created_vr:
                    self._vr_lease = None
            raise
        return lease, already

    def _start_manual_arm_connect(
            self, device: ownership.Device, lease: ownership.Lease,
            already: bool, port: Optional[str],
            trace_id: Optional[str]) -> bool:
        previous = (self._manual_arm_device, self._manual_arm_lease,
                    self._arm_connect_pending)
        self._manual_arm_device = device
        self._manual_arm_lease = lease
        try:
            started = self.session.connect(port, trace=trace_id)
        except Exception:
            (self._manual_arm_device, self._manual_arm_lease,
             self._arm_connect_pending) = previous
            if not already:
                self.ownership.release(lease)
            raise
        self._arm_connect_pending = not bool(self.session.connected)
        return started

    def _claim_and_connect_arm(self, raw_port: Optional[str], *, takeover: bool,
                               trace_id: Optional[str]) -> bool:
        """申请手动控制对这台机械臂的租约, 再发起连接。

        租约先于打开串口 (冲突时直接拒绝, 不碰设备); 连接请求本身被同步拒绝
        (例如已连着时换口) 时, 把这次新申请的租约退回去 —— 原有的不动。
        异步握手/打开失败由 `_on_session_event` 的 `conn status=error` 收尾。
        自动连接时若首选臂被另一个 Studio 实例占用, 改选另一台空闲的臂。
        """
        port = (raw_port or "").strip() or None
        if (port is not None
                or bool(getattr(self.session, "fake", False))
                or getattr(self.session, "fixed_port", None)):
            device = self._arm_device_for(port)
            lease, already = self._acquire_manual_arm_lease(
                device, takeover=takeover)
            return self._start_manual_arm_connect(
                device, lease, already, port, trace_id)

        target = self.session.connect_target(None)
        primary = (ownership.resolve_arm_device(target, fake=False)
                   if target is not None else None)
        lister = getattr(self.session, "enumerated_ports", None)
        listed = [str(p or "").strip() for p in
                  (lister() if callable(lister) else [])]
        listed = [p for p in listed if p]
        listed_paths = {p if not p.startswith("/") else os.path.realpath(p)
                        for p in listed}
        target_path = (target if target is None or not target.startswith("/")
                       else os.path.realpath(target))
        first_conflict: Optional[OwnershipConflict] = None
        # A port-name-only id that is no longer listed is a stale last port:
        # locking it would not guard the arm `connect(None)` falls back to.
        stale = (primary is not None
                 and primary.id.startswith(ownership.ARM_PORT_ID_PREFIX)
                 and target_path not in listed_paths)
        if primary is not None and not stale:
            try:
                lease, already = self._acquire_manual_arm_lease(
                    primary, takeover=takeover)
            except OwnershipConflict as exc:
                if exc.holder.get("owner") != ownership.EXTERNAL:
                    raise
                first_conflict = exc
            else:
                return self._start_manual_arm_connect(
                    primary, lease, already, None, trace_id)

        for candidate in listed:
            other = ownership.resolve_arm_device(candidate, fake=False)
            if primary is not None and other.id == primary.id:
                continue
            if other.id.startswith(ownership.ARM_PORT_ID_PREFIX):
                continue  # no USB serial: not a stably lockable arm
            try:
                lease, already = self._acquire_manual_arm_lease(
                    other, takeover=takeover)
            except OwnershipConflict as exc:
                if exc.holder.get("owner") != ownership.EXTERNAL:
                    raise
                first_conflict = first_conflict or exc
                continue
            return self._start_manual_arm_connect(
                other, lease, already, candidate, trace_id)
        if first_conflict is not None:
            raise first_conflict
        placeholder = self._arm_device_for(None)
        lease, already = self._acquire_manual_arm_lease(
            placeholder, takeover=takeover)
        return self._start_manual_arm_connect(
            placeholder, lease, already, None, trace_id)

    def _disconnect_manual_arm(self) -> bool:
        """断开会话 → 等串口真正关闭 → 释放租约 (顺序不能反)。"""
        stopped = self.session.disconnect()
        wait = getattr(self.session, "wait_link_closed", None)
        if callable(wait) and not wait(ownership.CLOSE_TIMEOUT_S):
            # 没确认关闭就保留租约 —— 否则下一个持有者会撞上仍被旧 fd/flock 占着的口。
            raise RuntimeError(
                f"断开失败: 串口未在 {ownership.CLOSE_TIMEOUT_S:.0f}s 内关闭, 设备租约保留")
        lease = self._manual_arm_lease
        if lease is not None:
            self.ownership.release(lease)
        else:
            self.ownership.release_owner(ownership.MANUAL, kind=ownership.ARM)
        self._manual_arm_device = None
        self._manual_arm_lease = None
        self._arm_connect_pending = False
        return stopped

    def _gripper_device_for(self, params: dict) -> Optional[ownership.Device]:
        gripper = self.gripper
        if gripper is None:
            return None
        config = getattr(gripper, "config", None)
        channel = params.get("channel")
        can_id = params.get("canId")
        if config is not None:
            if not isinstance(channel, str) or not channel.strip():
                channel = getattr(config, "channel", None)
            if isinstance(can_id, bool) or not isinstance(can_id, int):
                can_id = getattr(config, "can_id", None)
        if not isinstance(channel, str) or not channel.strip():
            return None
        if isinstance(can_id, bool) or not isinstance(can_id, int):
            return None
        return ownership.gripper_device(channel.strip(), can_id)

    def _disconnect_gripper_owned(self, params: dict) -> Any:
        value = self.gripper.execute("gripper.disconnect", params)
        wait = getattr(self.gripper, "wait_disconnected", None)
        if callable(wait) and not wait(ownership.CLOSE_TIMEOUT_S):
            raise RuntimeError(
                f"夹爪未在 {ownership.CLOSE_TIMEOUT_S:.0f}s 内断开, 设备租约保留")
        lease = self._manual_gripper_lease
        if lease is not None:
            self.ownership.release(lease)
        else:
            self.ownership.release_owner(ownership.MANUAL, kind=ownership.GRIPPER)
        self._manual_gripper_device = None
        self._manual_gripper_lease = None
        self._gripper_connect_pending = False
        return value

    # ------------------------------------------------------------ 夹爪心跳
    def stamp_gripper_heartbeat(self) -> None:
        """告诉夹爪会话"还有客户端在"。"""
        if self.gripper is not None:
            self.gripper.heartbeat()

    async def _gripper_heartbeat_loop(self,
                                      interval: float = 0.5) -> None:  # pragma: no cover
        """只要有客户端连着就一直喂心跳。

        ⚠ 这正是"关掉的标签页不能继续夹着东西"在守护进程侧的落点: 浏览器与守护进程
        之间没有别的心跳通道, 而**连接本身**就是"操作员还在"的证据。客户端全走光之后
        夹爪会在 `GUI_WATCHDOG_S` 内降能量, 但它**不会**因此结束会话 —— 刷新页面回来
        还能继续用 (臂那边"客户端断开不杀会话"是同一条纪律)。
        """
        while True:
            await asyncio.sleep(interval)
            if self.clients:
                self.stamp_gripper_heartbeat()

    async def _log_meta_loop(self,
                             interval: float = LOG_META_INTERVAL_S) -> None:  # pragma: no cover
        """定期播报日志流的位置 (序号与丢帧数)。

        ⚠ 与夹爪的心跳**分开**: 那段心跳只在有夹爪会话时才起, 而日志流在**每个**
        平台上都有 (非 Linux、`--no-gripper` 都没有夹爪)。把播报挂在它身上, 等于在
        一半的部署里根本不报 —— 页面于是永远分不清"断了一段"与"什么都没发生"。

        ⚠ 也**不能只在接入时报一条**: 队列满导致的丢帧发生在连接**之后**。
        """
        while True:
            await asyncio.sleep(interval)
            if self.clients:
                self.broadcast({"t": "log_meta", **self._log_meta()})

    # ------------------------------------------------------------ 结构化记录 → WS
    async def _vr_conn_loop(self,
                            interval: float = VR_CONN_INTERVAL_S) -> None:  # pragma: no cover
        """定期重播 VR 通道的连接态 —— 与 `log_meta` 同一条纪律。"""
        while True:
            await asyncio.sleep(interval)
            if self.clients and self.vr is not None:
                self.broadcast(self._vr_conn_payload())

    def _vr_conn_payload(self) -> dict:
        """`vr_conn` 的唯一构造点：连接态 + 本进程启动桥的结局。"""
        return {"t": "vr_conn", **self.vr.conn_info(),
                "bridge": self.bridge_status}

    def _on_log_record(self, record: dict) -> None:
        """一条结构化记录 → 每个客户端的 `log` 帧。

        ⚠ **可能在任何线程上被调用** (状态轮询 / 命令执行器 / DFU 线程), 所以这里只做
        线程安全的投递, 与 `_on_session_event` 同形。没有客户端时立刻返回: 记录已经进
        文件了, 没人看的时候不必为它排队。
        """
        if not self.clients:
            return
        self._log_seq += 1
        self.broadcast_threadsafe({"t": "log", "seq": self._log_seq, "record": record})

    def _log_meta(self) -> dict:
        """流的位置 —— 页面据此知道"我漏了没有、漏了多少"。

        `seq` 是**最后一条已广播**的序号; `dropped` 是全局累计的丢帧数; `clients` 是
        "这条元信息会送到几个客户端" —— 握手时它还没有把自己算进去 (注册在后), 于是
        那一条如实报 0。页面重新连上时拿 `seq` 比对本地最大值, 就能发现自己缺了一段。
        """
        return {"t": "log_meta", "seq": self._log_seq,
                "dropped": self._log_dropped, "clients": len(self.clients)}

    def broadcast_threadsafe(self, message: dict) -> None:
        loop = self.loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self.broadcast, message)
        except RuntimeError:  # 事件循环已停 —— 没有收件人, 丢掉即可
            log.debug("事件循环已关闭, 丢弃一条 %s", message.get("t"))

    def broadcast(self, message: dict) -> None:
        """给**每个**客户端入队一条帧 (在事件循环线程上调用)。"""
        for c in list(self.clients):
            self._enqueue(c, message)

    def _enqueue(self, client: _Client, message: dict) -> bool:
        """入队一条帧; 队列满时按帧的类型让路。返回是否入队成功。"""
        kind = message.get("t")
        try:
            client.q.put_nowait(message)
            return True
        except asyncio.QueueFull:
            pass

        # 慢客户端丢**状态**帧就好 (下一拍就有新的)。`ownership` 是低频的
        # 权威状态 (变化才推), 与 `conn` 同级: 宁可挤掉一条旧的 state。
        if kind not in ("conn", "res", "log", "ownership"):
            return False

        if kind == "log":
            # ⚠ 日志帧丢了**要留下痕迹**: 文件里那条记录仍然在, 但页面上会出现一段
            # 空白, 而"空白"与"什么都没发生"长得一模一样。计数同时落在客户端与全局上,
            # 由 `log_meta` 如实上报。
            #
            # ⚠ **不许在这里 emit 一条记录**: 队列满时再发一条会走同一条路, 于是自己
            # 把自己再丢一次, 变成死循环。
            self._count_dropped_log(client)
            return False

        # conn / res 丢了会让前端一直转圈 (应答那头在等一个永远不来的 promise), 所以
        # 这两类宁可挤掉队列里最旧的一条**非 res** 帧 —— 它可能是 logs/state, 也可能
        # 是另一条 res, 后者不许动 (见 `_evict_one`)。
        dropped = self._evict_one(client)
        if dropped is None:
            # 256 条全是应答: 让路无处可让。丢新的这条 (客户端那条命令由自己的超时兜底,
            # 见 `src/lib/arm/socket.ts`), 但要留下痕迹。
            log.warning("客户端队列已被应答帧占满, 丢弃一条 %s 帧", kind)
            return False
        if dropped.get("t") == "log":
            # 让路挤掉的是一条日志帧 ⇒ 与上面丢日志同一条口径地计数, 否则页面上的
            # 空白会被当成"什么都没发生"。
            self._count_dropped_log(client)
        try:
            client.q.put_nowait(message)
            return True
        except asyncio.QueueFull:      # 不在事件循环线程上时可能又满了
            log.warning("让路后仍放不下一条 %s 帧", kind)
            return False

    def _count_dropped_log(self, client: _Client) -> None:
        client.dropped_logs += 1
        self._log_dropped += 1

    @staticmethod
    def _enqueue_uplink(queue: "asyncio.Queue[str]", client: _Client, raw: str,
                        trace_id: Optional[str] = None) -> None:
        """把一条普通上行帧排进这个客户端的队列, 满了就挤掉**最旧**的一条。

        ⚠ 队列**必须有界**, 与下行队列同一条纪律: 命令的执行上限是
          `COMMAND_TIMEOUT_S`(60 s), 而 `_drain` 一次只取一条, 所以没有上限时任何本机
          进程都能让守护进程把帧无限攒在内存里 —— `/ws` 对不带 Origin 的本机客户端是
          放行的, 这不是网络暴露, 但确实是"没有背压"。
        ⚠ 也**不能**改成 `await queue.put(raw)` 让它阻塞: 那会把 `receive_text` 一起挡住,
          旁路的安全帧(急停)就进不来了。队列有界的代价不许落在"急停永远可达"上。
        ⚠ 挤掉的是**最旧**的一条(与 `_evict_one` 同一取舍): 被挤掉的命令由客户端自己的
          超时兜底(见 `src/lib/arm/socket.ts`), 这里计数、留下痕迹, 断开时结账。
        """
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:                             # pragma: no cover
                pass
            else:
                client.dropped_uplink += 1
                log.warning("上行队列已满(%d), 挤掉一条最旧的帧 —— 该客户端已挤掉 %d 条",
                            UPLINK_QUEUE_MAX, client.dropped_uplink)
        try:
            queue.put_nowait(raw)
        except asyncio.QueueFull:                                  # pragma: no cover
            # 单生产者/单消费者下取不到这里; 真到了这里说明上面那次 `get_nowait` 没腾出
            # 位置, 那就丢掉这一条新的, 但要说出来。
            client.dropped_uplink += 1
            log.warning("上行队列仍然满, 丢弃一条新帧", extra={"trace_id": trace_id})

    @staticmethod
    def _evict_one(client: _Client) -> Optional[dict]:
        """从满队列里挤出**一条**帧的位置, 返回被挤掉的那条; 没得挤返回 `None`。

        只挤非 `res` 的帧, 最旧的 `state` 优先 (`state` 下一拍就有新的; `log` 有记录的
        代价, 由调用方计数)。

        ⚠ **`res` 不许挤**: `sendRequest` 只在收到同 id 的应答或 socket 关闭时才落地,
        被挤掉的那条 promise 永远不 settle —— 组件从此停在忙碌态, 而 daemon 已经答过了
        (issue #135)。

        `asyncio.Queue` 没有"按条件删一条"的接口, 所以整队倒出来再按原顺序放回去: 上限
        256, 只在满时做一次, 且倒出与放回之间**没有 await** (原子的) —— 队列满也意味着
        `_pump` 此刻没有待取的帧。
        """
        held: List[dict] = []
        while True:
            try:
                held.append(client.q.get_nowait())
            except asyncio.QueueEmpty:
                break
        index = next((i for i, f in enumerate(held) if f.get("t") == "state"), None)
        if index is None:
            index = next((i for i, f in enumerate(held) if f.get("t") != "res"), None)
        dropped = None if index is None else held.pop(index)
        for frame in held:
            client.q.put_nowait(frame)
        return dropped

    # ------------------------------------------------------------ WS 单客户端
    async def handle_ws(self, ws: WebSocket) -> None:
        # ⚠ **先判准入再 accept**: 未 accept 就 close ⇒ Starlette 直接回 403, 不建连接。
        #   没有 Origin 头 = 非浏览器客户端 (脚本 / 原生工具), 放行 —— 见 `origin_allowed`。
        origin = ws.headers.get("origin")
        if origin is not None and not origin_allowed(
                origin, ws.headers.get("host", ""), self.allow_origins):
            log.warning("拒绝跨源 WebSocket: origin=%r host=%r",
                        origin, ws.headers.get("host"))
            obs.warning(obs.WS_REJECTED, body=f"拒绝跨源 WebSocket: {origin}",
                        fields={"origin": origin, "host": ws.headers.get("host", "")})
            await ws.close(code=1008)          # 1008 = policy violation
            return
        await ws.accept()
        #: 一条 WS 连接 = 一条 trace (见 `obs.trace`), 于是"点连接 → 握手 → 命令 →
        #: 断链"在日志里能按同一次操作串起来。⚠ 它必须是**这个连接自己的局部量** ——
        #: 存到 `self` 上会被第二个客户端覆盖, 于是两条连接的记录互相串线。
        trace_id = obs.new_trace_id()
        #: 会话命令的入口, 已带上这条连接的 trace。
        #:
        #: ⚠ 刻意**不**给 `Session.execute` 加一个 `trace=` 参数: `execute` 是命令的
        #: 唯一漏斗, 而测试会给它塞一个签名固定的假件 (见
        #: `test_ws_estop_does_not_wait_for_a_command_in_flight`) —— 多一个调用参数
        #: 会让那种注入静默失效, 变成一条看不到的回归。包一层的效果一样, 且只影响
        #: "从浏览器来的命令", 正是 trace 想描述的那批。
        execute = self._traced_execute(trace_id)
        obs.debug(obs.WS_CONNECTED, body="浏览器客户端已接入",
                  fields={"origin": origin or "", "clients": len(self.clients) + 1},
                  trace_id=trace_id)
        client = _Client(q=asyncio.Queue(maxsize=256))
        #: 普通上行帧的**有序**队列 —— 单条 worker 顺序消费, 保证「先发的先执行」
        #: (前端有依赖顺序的连招: set_speed 之后再 movej)。**有界**, 见
        #: `_enqueue_uplink`。
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=UPLINK_QUEUE_MAX)
        #: 夹爪命令自己的有序队列 —— **不能和臂共用一条**: 一条 15s 的 `movej`
        #: 会把 `gripper.open`/`close` 一起挡在后面 (issue #250)。夹爪命令之间仍需
        #: 保序 (enable → move → stop), 所以是一条独立队列 + 独立 worker, 而不是
        #: 每帧起一个任务。
        gripper_queue: asyncio.Queue[str] = asyncio.Queue(maxsize=UPLINK_QUEUE_MAX)
        #: **不进有序队列**的帧 —— 直接起任务, 于是不必等在途运动结束。两类:
        #: * 降能量方向的安全帧: 「急停永远可达」在传输层的另一半 (另一半是
        #:   `Session` 的专用执行器); 原来的 `await self._on_upstream(...)` 会把
        #:   `receive_text` 也一起挡住, 连急停帧都读不出来。
        #: * 只读查询 (`get_tcp`)、受控停止 (`stop_jog`) 与显式接管的 `movej`:
        #:   它们在一条 `movej`/`movel` 后面排队, 就是运动期间 UI 位姿冻结 /
        #:   松手后继续走完续段 / 新目标改不动的原因。
        bypass: set[asyncio.Task] = set()
        pump: Optional[asyncio.Task] = None
        worker: Optional[asyncio.Task] = None
        gripper_worker: Optional[asyncio.Task] = None
        registered = False

        def _bypass_done(task: asyncio.Task) -> None:
            bypass.discard(task)
            if not task.cancelled() and task.exception() is not None:
                # 客户端可能已经走了 ⇒ 回帧失败很正常, 记 debug 即可, 不许炸事件循环。
                log.debug("旁路帧处理异常", exc_info=task.exception())

        try:
            # ⚠ **先把两条握手帧写完, 再把客户端注册进 `self.clients`**: 一旦注册,
            # 50Hz 的状态广播就能经 `_pump` 插进 `hello`/`conn` 之间, 握手顺序
            # (计划 3.1) 就不再保证。代价只是握手这几毫秒里的广播不进这个队列 ——
            # 下一拍 (20ms) 就有新的, 新窗口不会因此空一下。
            # `gripper` is a **capability**, not a connection state: it says whether
            # this process has a gripper session at all.  A build without one
            # (Windows, or `--no-gripper`) never sends `gripper_conn`, so without
            # this bit the page cannot tell "not connected yet" from "this build
            # does not have a gripper" — and would keep showing a connection fault
            # for a limitation the operator cannot fix.
            await self._send_direct(ws, client, {
                "t": "hello", "daemon": self.version, "sdk": self.session.sdk_version,
                "gripper": self.gripper is not None,
            })
            await self._send_direct(ws, client, {"t": "conn", **self.session.arm_info()})
            # ⚠ 流的元信息必须**在握手这一段**发出去 (客户端注册与 `_pump` 启动之前):
            # 一旦注册, 50Hz 状态与日志就会插进来, 于是"一接入就知道流走到哪儿"这件事
            # 变成"可能先收到一条日志、再收到 meta"。页面记下 `seq` 之后才能判断
            # "中间丢过帧没有" —— 所以它必须是最早的信息之一。
            await self._send_direct(ws, client, {"t": "log_meta", **self._log_meta()})
            if self.gripper is not None:
                # 夹爪的握手帧与臂同构: `gripper_conn` 是它连接态的唯一真相 (§4.1)。
                await self._send_direct(ws, client, {
                    "t": "gripper_conn", **self.gripper.conn_info(),
                })
                # 有人连上了 ⇒ 夹爪看门狗不该在这个窗口里把电放掉。
                self.stamp_gripper_heartbeat()
            if self.session.connected:
                # 已连接时补一条当前状态 —— 新开的窗口不该等到下一拍才画出 3D。
                st = self.session.state()
                if st is not None:
                    await self._send_direct(ws, client, {
                        "t": "state", "stamp": 0.0, "state": st,
                    })
            if self.gripper is not None:
                # 同理: 已连接的夹爪补一条状态, 否则新窗口要等 20ms 才画出读数。
                gs = self.gripper.state()
                if self.gripper.connected() and gs is not None:
                    await self._send_direct(ws, client, {
                        "t": "gripper_state", "stamp": 0.0, "state": gs,
                    })
            if self.vr is not None:
                # VR 的握手帧与夹爪同构: `vr_conn` 是这条通道连接态的唯一真相。
                await self._send_direct(ws, client, self._vr_conn_payload())
                for arm_id, snap in sorted(self.vr.snapshots().items()):
                    await self._send_direct(ws, client, {
                        "t": "vr_state", "stamp": 0.0, "arm": arm_id, "state": snap,
                    })
            # 同构遥操快照 (含当前 worker 状态与最近事件) —— 新接入的页面立刻有得看。
            await self._send_direct(ws, client, self.teleop.status())
            # 所有权快照 (issue #334): 页面据此决定自动连接能不能发、哪些动作要禁用。
            await self._send_direct(ws, client, ownership_frame(self.ownership.snapshot()))
            # 标零作业快照 (issue #273): 页面刷新/重连后靠它恢复进行中的进度。
            zeroing_status = getattr(self.session, "zeroing_status", None)
            if callable(zeroing_status):
                await self._send_direct(ws, client, {
                    "t": "zero_state", **zeroing_status(),
                })
            self.clients.append(client)
            registered = True
            pump = asyncio.create_task(self._pump(ws, client))
            worker = asyncio.create_task(
                self._drain(ws, client, queue, trace_id, execute))
            gripper_worker = asyncio.create_task(
                self._drain(ws, client, gripper_queue, trace_id, execute))
            while True:
                raw = await ws.receive_text()
                # 上行帧是最强的"操作员还在"证据, 连上之后立刻补一次 (连接本身也算)。
                self.stamp_gripper_heartbeat()
                if (_is_energy_down_frame(raw) or _is_parallel_frame(raw)
                        or _is_supersede_frame(raw)):
                    task = asyncio.create_task(
                        self._on_upstream(ws, client, raw, trace_id, execute))
                    bypass.add(task)
                    task.add_done_callback(_bypass_done)
                elif _is_gripper_frame(raw):
                    self._enqueue_uplink(gripper_queue, client, raw, trace_id)
                else:
                    self._enqueue_uplink(queue, client, raw, trace_id)
        except WebSocketDisconnect:
            pass
        except Exception:  # noqa: BLE001 - 一个客户端坏了不该影响别人
            log.debug("WS 客户端异常结束", exc_info=True)
        finally:
            # ⚠ **只**摘掉这个客户端自己 —— 不碰会话 (计划 2 节原则 4)。
            if registered:
                try:
                    self.clients.remove(client)
                except ValueError:
                    pass
                obs.debug(obs.WS_DISCONNECTED, body="浏览器客户端已离开",
                          fields={"clients": len(self.clients),
                                  "dropped_logs": client.dropped_logs,
                                  "dropped_uplink": client.dropped_uplink},
                          trace_id=trace_id)
                if client.dropped_uplink:
                    # 与 `dropped_logs` 相对的另一半: 那一条记的是"页面少看了什么", 这一条
                    # 记的是"守护进程少做了什么" —— 一次挤掉几十条命令, 事后必须查得出原因。
                    obs.warning(obs.UPLINK_DROPPED,
                                body=f"上行队列满导致 {client.dropped_uplink} 条命令帧被挤掉",
                                fields={"dropped": client.dropped_uplink},
                                trace_id=trace_id)
                if client.dropped_logs:
                    # 队列满时丢掉的 log 帧在这里结账: 页面会看到一条明确的
                    # "丢了 N 条", 而不是一段无法解释的空白。
                    obs.warning(obs.LOG_DROPPED,
                                body=f"慢客户端导致 {client.dropped_logs} 条日志帧被丢弃",
                                fields={"dropped": client.dropped_logs},
                                trace_id=trace_id)
            for task in bypass:
                task.cancel()
            if worker is not None:
                worker.cancel()
            if gripper_worker is not None:
                gripper_worker.cancel()
            if pump is not None:
                pump.cancel()

    def _traced_execute(self, trace_id: Optional[str]) -> Callable[..., Any]:
        """`session.execute`, with this connection's trace bound around the call.

        A context var rather than a parameter: `execute` is injected by tests with a
        fixed signature, and threading a new argument through it would turn a
        legitimate injection into a TypeError that only shows up as "the command
        failed". See the note at the call site.

        ⚠ 快照必须在**这里**取, 不能指望 `asyncio.to_thread` 帮忙: `to_thread`
        复制的是 `to_thread` 被调用的那一刻的上下文, 而那时我们还没进这段包装
        (包装是在工作线程里才被调用的) ⇒ 复制到的是"没有 trace"的那一份。这里显式
        `copy_context()` 再在包装内 `run`, trace 才真的跟着命令走到执行器线程上。
        """
        snapshot = contextvars.copy_context()

        def run(method: str, params: Optional[dict] = None, *,
                on_event: Optional[Callable[[dict], Any]] = None) -> Any:
            def call() -> Any:
                return self.session.execute(method, params, on_event=on_event,
                                            trace=trace_id)
            return snapshot.copy().run(call)
        return run

    async def _drain(self, ws: WebSocket, client: _Client,
                     queue: "asyncio.Queue[str]",
                     trace_id: Optional[str] = None,
                     execute: Optional[Callable[..., Any]] = None) -> None:
        """顺序消费普通上行帧 (单条 worker ⇒ 保序)。"""
        while True:
            raw = await queue.get()
            try:
                await self._on_upstream(ws, client, raw, trace_id, execute)
            except asyncio.CancelledError:
                raise
            except Exception as e:                                 # noqa: BLE001
                # ⚠ 一条帧的意外异常不许带走整条 worker: 它一死, 这条连接就再也执行不了
                #   任何命令, 而客户端只会等到自己的超时 —— 一次**看不见的哑掉**。
                #   `_on_upstream` 自己已经兜住了绝大多数情况(回 `res` 错误而不是抛), 这里是
                #   对"没兜住的那一类"的兜底。
                # ⚠⚠ 「继续消费下一条」**不等于**兜底做完了 (issue #213): 只记日志、不回那
                #   条 `res`, 客户端就只剩它自己的 75 s 超时 —— 那正是这条兜底存在的理由
                #   所说的"看不见的哑掉"。所以这里必须把异常变成一条**给操作员看的应答**。
                log.warning("处理上行帧时异常, 已回一条失败应答", exc_info=True,
                            extra={"trace_id": trace_id})
                await self._answer_rescued_frame(ws, client, raw, e)

    async def _answer_rescued_frame(self, ws: WebSocket, client: _Client, raw: str,
                                    exc: BaseException) -> None:
        """`_drain` 从异常里救下的那条帧, 回一条最小失败 `res`。

        客户端结算一条命令的**唯一**依据是同一个数字 `id` 的 `res`
        (`src/lib/arm/socket.ts` 的 `_resolvePending`), 所以"回一条应答"是这里唯一
        有意义的动作 —— 与 `_send_direct` 对编不出来的 `res` 的处理同一条思路: 那边
        兜住了"值编不出来", 这边兜住"整条帧处理都炸了"。

        `id` / `m` 只能从**原始帧**里重新取: 异常完全可能发生在 `_on_upstream` 把它们
        解析出来之前 (`json.loads` 本身、或 `_run_command` 里回不去的那一步)。取不到
        `id` 就原样留 `None` —— 那一头没有在等这条应答 (帧连 id 都没有), 而编造一个
        数字会去结算另一条无关的在途命令。

        错误形状复用 `error_to_dict` (与 `_run_command` 的 `except` 同一个来源):
        `kind` 因此是 `RuntimeError` / `ValueError` 这类 Python 类名 —— 它是**守护进程
        自己的**内部故障, 不是设备故障, 而这一点正是操作员要知道的。
        """
        mid: Any = None
        method: Optional[str] = None
        try:
            msg = json.loads(raw)
        except (ValueError, TypeError):
            msg = None
        if isinstance(msg, dict):
            mid = msg.get("id")
            raw_method = msg.get("m")
            if isinstance(raw_method, str):
                method = raw_method
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": False,
            "err": error_to_dict(exc, method=method),
        })

    async def _send_direct(self, ws: WebSocket, client: _Client, message: dict) -> None:
        payload = _encode_frame(message)
        if payload is None:
            if message.get("t") == "res":
                # 应答请求是**唯一**不能静默丢的帧: 那一头正等着它落地, 兜底超时
                # (75s, 见 `src/lib/arm/socket.ts`) 太慢也太难解释。回一条最小的
                # 失败应答, 让"编不出来"变成操作员看得见的一条错误。
                payload = _encode_frame({
                    "t": "res", "id": message.get("id"), "ok": False,
                    "err": {"kind": "BadMessage", "msg": "应答里有无法序列化的值"},
                })
            if payload is None:
                return
        async with client.lock:
            try:
                await ws.send_text(payload)
            except Exception as e:  # noqa: BLE001
                # 客户端在这两条帧之间断了。这里不抛: 抛出去会带走在跑它的那条任务
                # (命令 worker / 握手), 而这一条帧本来也没人收了。
                log.debug("直发 %s 帧失败 (客户端可能已断开): %s", message.get("t"), e)

    async def _pump(self, ws: WebSocket, client: _Client) -> None:
        while True:
            message = await client.q.get()
            if message.get("t") == "log":
                seq = message.get("seq")
                if isinstance(seq, int):
                    client.last_log_seq = seq
            payload = _encode_frame(message)
            if payload is None:
                continue       # 坏帧只丢它自己, 这个客户端下一拍照收 (issue #134)
            try:
                async with client.lock:
                    await ws.send_text(payload)
            except Exception as e:  # noqa: BLE001
                # 客户端断了 ⇒ 这条推送泵到此为止, 不再空转; 队列与监听器的摘除由
                # `handle_ws` 的 finally 负责 (断开不杀会话)。
                log.debug("推送 %s 帧失败, 停止该客户端的推送: %s", message.get("t"), e)
                return

    async def _on_upstream(self, ws: WebSocket, client: _Client, raw: str,
                           trace_id: Optional[str] = None,
                           execute: Optional[Callable[..., Any]] = None) -> None:
        """上行帧分发 —— 格式不对就回一条 `res` 错误, 不静默吞。"""
        try:
            msg = json.loads(raw)
        except (ValueError, TypeError):
            obs.warning(obs.UPSTREAM_INVALID, body="上行帧不是合法 JSON",
                        fields={"reason": "invalid_json", "bytes": len(raw)},
                        trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": None, "ok": False,
                "err": {"kind": "BadMessage", "msg": "不是合法 JSON"},
            })
            return
        if not isinstance(msg, dict):
            obs.warning(obs.UPSTREAM_INVALID, body="上行帧顶层不是 JSON 对象",
                        fields={"reason": "not_an_object",
                                "type": type(msg).__name__},
                        trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": None, "ok": False,
                "err": {"kind": "BadMessage", "msg": "顶层需是 JSON 对象"},
            })
            return
        kind = msg.get("t")
        if kind == "connect":
            # `port` (可选) = 顶栏下拉里选的那个口。缺省/空串 ⇒ 交给会话自己解析
            # (`--port` → 上次连上的口 → 自动发现, 见 `Session._connect_candidates`)。
            # ⚠ 只在这一帧上生效, 落地成"这次连接的目标", 不改 `--port`。
            raw_port = msg.get("port")
            if raw_port is not None and not isinstance(raw_port, str):
                await self._send_direct(ws, client, {
                    "t": "res", "id": msg.get("id"), "ok": False,
                    "err": {"kind": "BadMessage", "msg": "connect 的 port 需是字符串"},
                })
                return
            # `takeover` (可选, 默认 false) = 操作员显式点了「接管」: 冲突时先走
            # 有序交棒 (原持有者的安全动作 → 关闭设备), 再申请租约。
            raw_takeover = msg.get("takeover", False)
            if not isinstance(raw_takeover, bool):
                await self._send_direct(ws, client, {
                    "t": "res", "id": msg.get("id"), "ok": False,
                    "err": {"kind": "BadMessage", "msg": "connect 的 takeover 需是布尔值"},
                })
                return
            # 幂等, 且**立刻**回: 握手在命令执行器上跑, 进度由 `conn` 帧报。
            # ⚠ 已连着时指一个**不同**的口 ⇒ `Session.connect` 抛
            #   `PortChangeWhileConnectedError`; 这里必须把它变成 `ok:false` 的应答,
            #   否则帧发出去就没人接 (静默丢弃正是这个功能要修的缺陷)。用与
            #   `_run_command` 同一条 `error_to_dict` 通道, 不另造错误形状。
            # 交棒 (takeover) 会阻塞到原持有者失能并关闭设备, 必须放到线程里。
            try:
                if raw_takeover:
                    started = await asyncio.to_thread(
                        self._claim_and_connect_arm, raw_port,
                        takeover=True, trace_id=trace_id)
                else:
                    started = self._claim_and_connect_arm(
                        raw_port, takeover=False, trace_id=trace_id)
            except Exception as e:  # noqa: BLE001 - 任何失败都回一条结构化 err
                obs.warning(obs.UPSTREAM_INVALID,
                            body=f"connect 被拒: {type(e).__name__}: {e}",
                            fields={"reason": "connect_refused",
                                    "port": raw_port or "",
                                    "error_kind": type(e).__name__},
                            trace_id=trace_id)
                await self._send_direct(ws, client, {
                    "t": "res", "id": msg.get("id"), "ok": False,
                    "err": error_to_dict(e),
                })
                return
            await self._send_direct(ws, client, {
                "t": "res", "id": msg.get("id"), "ok": True, "v": {"started": started},
            })
            return
        if kind == "disconnect":
            # 等串口真正关闭 (最长几秒) 再释放租约, 不占事件循环。
            try:
                stopped = await asyncio.to_thread(self._disconnect_manual_arm)
            except Exception as e:  # noqa: BLE001 - 没确认关闭要如实拒绝
                await self._send_direct(ws, client, {
                    "t": "res", "id": msg.get("id"), "ok": False,
                    "err": error_to_dict(e),
                })
                return
            await self._send_direct(ws, client, {
                "t": "res", "id": msg.get("id"), "ok": True, "v": {"stopped": stopped},
            })
            return
        if kind != "cmd":
            obs.warning(obs.UPSTREAM_INVALID, body=f"未知上行消息类型 {kind!r}",
                        fields={"reason": "unknown_type", "t": str(kind)},
                        trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": msg.get("id"), "ok": False,
                "err": {"kind": "BadMessage", "msg": f"未知消息类型 {kind!r}"},
            })
            return
        await self._run_command(ws, client, msg, trace_id, execute)

    async def _run_command(self, ws: WebSocket, client: _Client, msg: dict,
                           trace_id: Optional[str] = None,
                           execute: Optional[Callable[..., Any]] = None) -> None:
        """`{"t":"cmd","id":1,"m":"enable","p":{}}` → `res` 帧 (计划 3.1)。"""
        mid = msg.get("id")
        method = msg.get("m")
        params = msg.get("p") or {}
        if not isinstance(method, str) or not method:
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "BadMessage", "msg": "cmd 需要 m 字段"},
            })
            return
        if not isinstance(params, dict):
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "BadMessage", "msg": "p 需是对象"},
            })
            return

        # 安装已提交: 程序马上要重启。运动/升能量与被重启掐断的写命令一律拒绝 ——
        # `.deb` 的 pkexec/apt-get 可能开着几分钟, 这期间不能让新的运动起飞。
        if self.update_applying() and updates.command_blocked_by_update_apply(method):
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(UpdateInProgressError(method), method=method),
            })
            return

        # 强制更新: 只挡升能量/运动命令, 安全动作与只读仍然可达。
        if self.update_required() and updates.command_blocked_by_required_update(method):
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(UpdateRequiredError(method), method=method),
            })
            return

        # 同构遥操 (#294): `teleop.` 前缀落在 daemon 监督的 worker 子进程。
        if method.startswith("teleop."):
            await self._run_teleop_command(ws, client, mid, method, params, trace_id)
            return

        # 同构遥操占着机械臂或夹爪时, 全局 STOP/estop 走遥操的急停旁路 ——
        # 它和手动会话不是同一个进程, 不能落到「未连接」上。
        # 但它可能和手动臂同时存在 (例: 手动臂 + 夹爪遥操) ⇒ 两边都要停。
        if method == "estop" and (self.teleop.arm_running()
                                  or self.teleop.gripper_running()):
            await self._run_global_estop(ws, client, mid, method, params,
                                         trace_id, execute)
            return

        # 夹爪与臂共用同一个命令 id 空间, 但**不共用**命令表 (§4.2): `gripper.`
        # 前缀是唯一的分流判据, 于是臂的白名单一个字节没变。
        if is_gripper_command(method):
            await self._run_gripper_command(ws, client, mid, method, params, trace_id)
            return

        # VR 通道走同一条分流规矩: `vr.` 前缀是唯一判据。
        if method.startswith("vr."):
            await self._run_vr_command(ws, client, mid, method, params, trace_id)
            return

        # `Session.execute` 是**阻塞**的 (它在单线程执行器上等 SDK 调用), 所以这里
        # 必须丢到线程里, 否则整个事件循环 (含状态推送/急停) 会被一条 movej 憋住。
        # `Session.execute` 内部先做准入判定 (白名单/运动互斥/连接态), 那几步在提交
        # 之前完成 —— 于是"在途时第二条运动命令"是**立刻**被拒, 不是排队后被拒。
        run = execute if execute is not None else self.session.execute
        timeout = command_timeout_s(method, params, self.session.state())
        try:
            value = await asyncio.wait_for(
                asyncio.to_thread(run, method, params,
                                  on_event=self.broadcast_threadsafe),
                timeout=timeout)
        except asyncio.TimeoutError:
            obs.error(obs.COMMAND_TIMEOUT,
                      body=f"{method} 超过 {timeout:.0f}s 未返回",
                      fields={"method": method, "timeout_s": timeout,
                              "scope": "arm"},
                      trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "CommandTimeoutError",
                        "msg": f"{method} 超过 {timeout:.0f}s 未返回",
                        "method": method},
            })
            return
        except Exception as e:  # noqa: BLE001 - 任何失败都回一条结构化 err
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(e, method=method),
            })
            return
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": True, "v": jsonable(value),
        })

    async def _run_global_estop(self, ws: WebSocket, client: _Client, mid: Any,
                                method: str, params: dict,
                                trace_id: Optional[str] = None,
                                execute: Optional[Callable[..., Any]] = None) -> None:
        """全局 `estop`：停掉所有活跃持有者（同构遥操 + 手动臂），错误合并上报。

        同构遥操与手动臂可能同时存在（例：手动臂 + 夹爪遥操）；只停一边就早退会留下
        另一边的设备仍在运动。若检查“遥操在跑”之后遥操恰好自行结束（返回
        `同构遥操未启动`），不算失败：有手动臂时继续走手动急停路径。
        """
        teleop_error: Optional[str] = None
        if self.teleop.arm_running() or self.teleop.gripper_running():
            try:
                value = await asyncio.wait_for(
                    asyncio.to_thread(self.teleop.emergency_stop), timeout=30.0)
            except asyncio.TimeoutError:
                obs.error(obs.COMMAND_TIMEOUT,
                          body=f"{method} 超过 30s 未返回（同构遥操）",
                          fields={"method": method, "timeout_s": 30.0,
                                  "scope": "teleop"},
                          trace_id=trace_id)
                teleop_error = "同构遥操急停在 30s 内未返回"
            except Exception as exc:  # noqa: BLE001 - 失败也继续停手动臂
                teleop_error = str(exc) or type(exc).__name__
            else:
                if isinstance(value, dict) and value.get("ok") is False:
                    err = _teleop_estop_error(value)
                    # 检查-执行竞态：遥操已自行停止 ⇒ 不算失败。
                    if err != "同构遥操未启动":
                        teleop_error = err

        manual_connected = bool(getattr(self.session, "connected", False))
        if not manual_connected:
            if teleop_error is not None:
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": {"kind": "TeleopEstopFailed",
                            "msg": f"急停失败: {teleop_error}",
                            "method": method},
                })
            else:
                # 遥操已停（含竞态下它自己刚停完）⇒ 急停目标已达成。
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": True, "v": {"ok": True},
                })
            return

        # 手动臂也在连着 ⇒ 同一条急停继续下发到普通手动会话。
        run = execute if execute is not None else self.session.execute
        timeout = command_timeout_s(method, params, self.session.state())
        manual_error: Optional[dict] = None
        try:
            await asyncio.wait_for(
                asyncio.to_thread(run, method, params,
                                  on_event=self.broadcast_threadsafe),
                timeout=timeout)
        except asyncio.TimeoutError:
            obs.error(obs.COMMAND_TIMEOUT,
                      body=f"{method} 超过 {timeout:.0f}s 未返回",
                      fields={"method": method, "timeout_s": timeout,
                              "scope": "arm"},
                      trace_id=trace_id)
            manual_error = {"kind": "CommandTimeoutError",
                            "msg": f"{method} 超过 {timeout:.0f}s 未返回",
                            "method": method}
        except Exception as exc:  # noqa: BLE001 - 合并到最终错误里上报
            manual_error = error_to_dict(exc, method=method)

        if manual_error is None:
            if teleop_error is not None:
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": {"kind": "TeleopEstopFailed",
                            "msg": f"急停失败: {teleop_error}",
                            "method": method},
                })
            else:
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": True, "v": {"ok": True},
                })
            return
        if teleop_error is None:
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False, "err": manual_error,
            })
            return
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": False,
            "err": {"kind": "EstopFailed",
                    "msg": (f"急停失败: 同构遥操: {teleop_error}; "
                            f"手动臂: {manual_error.get('msg', '')}"),
                    "method": method},
        })

    async def _run_vr_command(self, ws: WebSocket, client: _Client, mid: Any,
                              method: str, params: dict,
                              trace_id: Optional[str] = None) -> None:
        """`vr.*` → 桥的 `vr_rpc` → `res` 帧。

        `vr.teleop_start` 之前先通过设备租约把机械臂交给 VR（`takeover: true` 才走
        有序交棒）；桥拒绝时回 `ok: false`，`ok` 取自桥的回执。
        """
        if self.vr is None:
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "VrNotAvailableError",
                        "msg": "本进程没有 VR 通道（--no-vr，或没装 zenoh）",
                        "method": method},
            })
            return

        if method == "vr.release_port":
            try:
                value = await asyncio.to_thread(self._vr_release_port)
            except Exception as e:  # noqa: BLE001 - 拦住/失败都回结构化原因
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": error_to_dict(e, method=method),
                })
                return
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": True, "v": value,
            })
            return

        if method == "vr.teleop_start":
            payload = dict(params)
            takeover = payload.pop("takeover", False) is True
            try:
                outcome = await asyncio.wait_for(
                    asyncio.to_thread(self._vr_start_teleop, payload, takeover=takeover,
                                      deadline=time.monotonic() + VR_ACTION_TIMEOUT_S),
                    timeout=VR_ACTION_TIMEOUT_S)
            except asyncio.TimeoutError:
                obs.error(obs.COMMAND_TIMEOUT,
                          body=f"{method} 超过 {VR_ACTION_TIMEOUT_S:.0f}s 未返回",
                          fields={"method": method, "timeout_s": VR_ACTION_TIMEOUT_S,
                                  "scope": "vr"},
                          trace_id=trace_id)
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": {"kind": "CommandTimeoutError",
                            "msg": f"{method} 超过 {VR_ACTION_TIMEOUT_S:.0f}s 未返回",
                            "method": method},
                })
                return
            except Exception as e:  # noqa: BLE001 - 冲突/桥失败按结构化错误应答
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": error_to_dict(e, method=method),
                })
                return
            value = outcome["value"]
            handover = outcome["handover"]
            if not outcome["ok"]:
                detail = value if isinstance(value, dict) else {"raw": value}
                await self._send_direct(ws, client, {
                    "t": "res", "id": mid, "ok": False,
                    "err": {
                        "kind": "VrActionRefused" if isinstance(value, dict)
                                else "VrActionFailed",
                        "msg": _vr_refusal_message(value),
                        "method": method,
                        "receipt": detail,
                        "handover": handover,
                    },
                })
                return
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": True,
                "v": {"receipt": value, "handover": handover},
            })
            return

        payload = dict(params)
        payload.pop("takeover", False)
        try:
            value = await asyncio.wait_for(
                asyncio.to_thread(self.vr.execute, method, payload),
                timeout=VR_ACTION_TIMEOUT_S)
        except asyncio.TimeoutError:
            obs.error(obs.COMMAND_TIMEOUT,
                      body=f"{method} 超过 {VR_ACTION_TIMEOUT_S:.0f}s 未返回",
                      fields={"method": method, "timeout_s": VR_ACTION_TIMEOUT_S,
                              "scope": "vr"},
                      trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "CommandTimeoutError",
                        "msg": f"{method} 超过 {VR_ACTION_TIMEOUT_S:.0f}s 未返回",
                        "method": method},
            })
            return
        except Exception as e:  # noqa: BLE001 - 任何失败都回一条结构化 err
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(e, method=method),
            })
            return

        ok = bool(isinstance(value, dict) and value.get("ok"))
        if method in VR_LINK_METHODS:
            self._vr_link_cmd = "stop"
        if not ok:
            detail = value if isinstance(value, dict) else {"raw": value}
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {
                    "kind": "VrActionRefused" if isinstance(value, dict)
                            else "VrActionFailed",
                    "msg": _vr_refusal_message(value),
                    "method": method,
                    "receipt": detail,
                    "handover": {},
                },
            })
            return
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": True,
            "v": {"receipt": value, "handover": {}},
        })

    async def _run_teleop_command(self, ws: WebSocket, client: _Client, mid: Any,
                                  method: str, params: dict,
                                  trace_id: Optional[str] = None) -> None:
        """`teleop.*` → `TeleopSession` → `res` 帧。"""
        async def run(fn: Callable[..., Any], *args: Any, timeout: float = 90.0) -> Any:
            try:
                return await asyncio.wait_for(asyncio.to_thread(fn, *args), timeout=timeout)
            except asyncio.TimeoutError:
                obs.error(obs.COMMAND_TIMEOUT,
                          body=f"{method} 超过 {timeout:.0f}s 未返回",
                          fields={"method": method, "timeout_s": timeout,
                                  "scope": "teleop"},
                          trace_id=trace_id)
                raise

        try:
            if method == "teleop.takeover_arm":
                value = await run(self.teleop.takeover_arm, dict(params))
            elif method == "teleop.takeover_gripper":
                value = await run(self.teleop.takeover_gripper, dict(params))
            elif method == "teleop.start_arm":
                value = await run(self.teleop.start_arm, dict(params))
            elif method == "teleop.stop_arm":
                value = await run(self.teleop.stop_arm, timeout=90.0)
            elif method == "teleop.start_gripper":
                value = await run(self.teleop.start_gripper, dict(params))
            elif method == "teleop.stop_gripper":
                value = await run(self.teleop.stop_gripper, timeout=60.0)
            elif method == "teleop.estop":
                value = await run(self.teleop.emergency_stop, timeout=30.0)
                if isinstance(value, dict) and value.get("ok") is False:
                    await self._send_direct(ws, client, {
                        "t": "res", "id": mid, "ok": False,
                        "err": {"kind": "TeleopEstopFailed",
                                "msg": f"急停失败: {_teleop_estop_error(value)}",
                                "method": method},
                    })
                    return
            elif method == "teleop.arm_action":
                action = str(params.get("action") or "")
                if action not in ("enable", "clear_faults", "reset_arm", "go_home"):
                    raise TeleopError(f"未知的臂维护动作 {action!r}")
                side = str(params.get("side") or "both")
                value = await run(self.teleop.arm_action, action, side, timeout=15.0)
            elif method == "teleop.set_payload":
                value = await run(
                    self.teleop.set_payload, float(params.get("mass", 0.0)),
                    list(params.get("com") or [0.0, 0.0, 0.0]),
                    str(params.get("side") or "master"), timeout=15.0)
            elif method == "teleop.list_arms":
                value = await run(_teleop_list_arms, timeout=10.0)
            else:
                raise UnknownCommandError(method, [
                    "teleop.takeover_arm", "teleop.takeover_gripper",
                    "teleop.start_arm", "teleop.stop_arm",
                    "teleop.start_gripper", "teleop.stop_gripper",
                    "teleop.estop", "teleop.arm_action", "teleop.set_payload",
                    "teleop.list_arms",
                ])
        except asyncio.TimeoutError:
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "CommandTimeoutError",
                        "msg": f"{method} 超时未返回", "method": method},
            })
            return
        except Exception as e:  # noqa: BLE001 - 任何失败都回一条结构化 err
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(e, method=method),
            })
            return
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": True, "v": jsonable(value),
        })

    async def _run_gripper_command(self, ws: WebSocket, client: _Client, mid: Any,
                                   method: str, params: dict,
                                   trace_id: Optional[str] = None) -> None:
        """`gripper.*` → `GripperSession.execute` → `res` 帧。

        ⚠ 与臂那条路的区别是**超时**: 夹爪命令不阻塞 (它们入队就返回), 少数几条
        (`gripper.write_zero` 等) 会在命令线程上等 tick 回结果, 但都在秒级;
        其余一律套 :data:`COMMAND_TIMEOUT_S` 那条兜底。
        """
        if self.gripper is None:
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "GripperNotConnectedError",
                        "msg": "本进程没有夹爪会话 (非 Linux 平台或 --no-gripper)",
                        "method": method},
            })
            return
        # 夹爪也有独占租约 (CAN 没有系统级独占, 两个进程同时打开不会报错):
        # `gripper.connect` 先申请 `channel + CAN id` 的租约, `gripper.disconnect`
        # 等 worker 真正关总线后才释放。
        claimed_lease: Optional[ownership.Lease] = None
        previous_gripper = (
            self._manual_gripper_device, self._manual_gripper_lease,
            self._gripper_connect_pending)
        connecting = method == "gripper.connect"
        if connecting:
            device = self._gripper_device_for(params)
            if device is not None:
                already = self.ownership.owner_of(device.id) == ownership.MANUAL
                try:
                    if params.get("takeover") is True:
                        lease = await asyncio.to_thread(
                            self.ownership.claim, ownership.MANUAL,
                            ownership.EXCLUSIVE, [device], takeover=True)
                    else:
                        lease = self.ownership.claim(
                            ownership.MANUAL, ownership.EXCLUSIVE, [device])
                except Exception as e:  # noqa: BLE001 - 冲突按普通拒绝应答
                    await self._send_direct(ws, client, {
                        "t": "res", "id": mid, "ok": False,
                        "err": error_to_dict(e, method=method),
                    })
                    return
                if not already:
                    claimed_lease = lease
                self._manual_gripper_device = device
                self._manual_gripper_lease = lease

        def _rollback_connect_claim() -> None:
            """这次连接失败 ⇒ 只退**本次**申请的租约, 并恢复之前的租约记录。"""
            if claimed_lease is not None:
                self.ownership.release(claimed_lease)
            (self._manual_gripper_device, self._manual_gripper_lease,
             self._gripper_connect_pending) = previous_gripper

        timeout = COMMAND_TIMEOUT_S
        runner: Callable[[], Any]
        if method == "gripper.disconnect":
            runner = lambda: self._disconnect_gripper_owned(params)  # noqa: E731
        else:
            runner = lambda: self.gripper.execute(method, params)     # noqa: E731
        try:
            value = await asyncio.wait_for(
                asyncio.to_thread(runner),
                timeout=timeout)
        except asyncio.TimeoutError:
            if connecting:
                _rollback_connect_claim()
            obs.error(obs.COMMAND_TIMEOUT,
                      body=f"{method} 超过 {timeout:.0f}s 未返回",
                      fields={"method": method, "timeout_s": timeout,
                              "scope": "gripper"},
                      trace_id=trace_id)
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": {"kind": "CommandTimeoutError",
                        "msg": f"{method} 超过 {timeout:.0f}s 未返回",
                        "method": method},
            })
            return
        except Exception as e:  # noqa: BLE001 - 任何失败都回一条结构化 err
            if connecting:
                _rollback_connect_claim()
            await self._send_direct(ws, client, {
                "t": "res", "id": mid, "ok": False,
                "err": error_to_dict(e, method=method),
            })
            return
        if connecting:
            started = isinstance(value, dict) and value.get("started") is True
            if started:
                self._gripper_connect_pending = True
            elif self.gripper.status == "connected":
                self._gripper_connect_pending = False
        await self._send_direct(ws, client, {
            "t": "res", "id": mid, "ok": True, "v": jsonable(value),
        })


def _reserved_path(path: str) -> bool:
    """`path` 是**相对挂载点**的路径 (即 `StaticFiles.get_path` 的产物), 见下。"""
    parts = path.split(os.sep)
    if parts[0] in ("api", "ws"):
        return True
    # 末段带扩展名 ⇒ 它是资源不是前端路由 (路由都是 `/control` 这种光杆)。
    return "." in parts[-1]


#: 唯一一类"URL 里就带着内容"的静态文件: Vite 把每个 chunk/样式表写成
#: `assets/<名字>-<内容哈希>.<扩展名>` (`build.assetsDir`, 默认 `assets`, 本仓没有
#: 覆盖它)。同名必同字节, 所以这些 URL 一直留在缓存里是安全的。
_CONTENT_ADDRESSED_DIR = "assets"


def _is_content_addressed(full_path: str, root: str) -> bool:
    """这个文件在不在 `assets/` 下 —— 即它的 URL 是否已经由文件名编码了内容。"""
    rel = os.path.relpath(str(full_path), str(root))
    return rel.split(os.sep, 1)[0] == _CONTENT_ADDRESSED_DIR


class _SpaStaticFiles(StaticFiles):
    """静态目录挂载 + SPA 兜底: 磁盘上不存在的前端路由回落到 `index.html`。

    前端用 `BrowserRouter` (history API), `/control` `/log` `/settings` 在磁盘上
    没有对应文件。`StaticFiles(html=True)` 只把**目录**请求补成 `index.html`, 所以
    只有 `/` 是好的, 其余路径直接 404 —— 在任一页面按 F5 会白屏成 FastAPI 的
    JSON 错误 (issue #30)。这里在 404 时改回 `index.html`, 交给前端路由。

    两类路径**不**兜底, 保持原本的 404:

    * `/api/*` 与 `/ws` —— 接口路径打错字不能变成 200 的 HTML, 否则调用方拿到一个
      "看起来成功"的响应, 比干脆断掉更难查。
    * 末段带扩展名的路径 (`.js` / `.css` / `.svg` / 字体 …) —— 那是资源。不排除的话,
      陈旧缓存里的 `index.html` 去要一个已被清掉的 `assets/index-<旧 hash>.js` 会拿到
      200 的 HTML, 浏览器只报一句含糊的 MIME 错; 留着 404 才能一眼看出是资源没了。
    """

    async def get_response(self, path: str, scope: Scope) -> Response:
        try:
            return await super().get_response(path, scope)
        except HTTPException as exc:
            if exc.status_code != 404 or _reserved_path(path):
                raise
            return await super().get_response("index.html", scope)

    def file_response(self, full_path: str, stat_result: os.stat_result,
                      scope: Scope, status_code: int = 200) -> Response:
        """`FileResponse` 的钩子 —— 给"名字固定、内容会变"的 URL 挂上 `no-cache`。

        ⚠ **除 `assets/` 外的一切静态文件都必须在每次加载时重新验证, 一个都不能漏。**
        窗口用持久化的 webview 存储 (`window.run_window` 的 `private_mode=False` +
        `storage_path`), WebKit 顺手把整包界面也写进磁盘缓存。
        `/description/urdf/litearm_description.urdf` 与 `/description/meshes/*.stl`、
        `/favicon.svg` 这些 URL **不随内容变** —— 没有
        `Cache-Control` 时它按启发式新鲜度 (距取回时长的 10%) 直接复用旧字节, 连一条
        请求都不发。于是升级后 3D 预览拿到的还是上一版的 URDF: `package://` 的名字一
        对不上, 网格一个都挂不上, 画面只剩地面和底座坐标轴 (issue #150)。

        带上 `no-cache` 后每次加载都会带 `If-None-Match` / `If-Modified-Since` 回来问
        一次: 没变就是 304 (12 KB 的 URDF 与 60 MB 的网格一个字节都不重传), 变了就是
        新字节 —— 网格越大这一条越值钱。
        入口文档另外还有 `_window_entry_url` 的构建令牌 —— 令牌管"上一版的入口 URL 不再
        命中", 这里管"**同一个** URL 也必须回来问一遍", 两道缺一不可。

        ⚠ **必须挂在这个方法上, 不能等 `get_response` 返回后再加。** 条件请求的 304 是
        Starlette 在 `file_response` 内部由 200 的头裁出来的 (`NotModifiedResponse` 只
        保留 `etag` / `cache-control` 这几个), 在外面加的话 304 上就没有 `cache-control`
        —— 而 304 恰恰是"缓存里已经躺着旧字节"的客户端唯一一次回来的机会; 那一次不告诉
        它以后要重新验证, 它就继续按启发式新鲜度拿旧的。
        """
        response = super().file_response(full_path, stat_result, scope, status_code)
        if not _is_content_addressed(full_path, self.directory or ""):
            response.headers.setdefault("cache-control", "no-cache")
        return response


def export_filename(suggested: str) -> str:
    """把页面给的**建议**文件名收成一个安全的纯文件名; 收不出来就返回空串。

    ⚠ 存到哪由操作员在对话框里定, 这个名字只进对话框的预填框 —— 但它仍然要过一遍:
    页面是本地 HTTP 上的一个客户端, 一个带路径分隔符或 `..` 的名字不该有机会参与
    路径拼接 (`/api/export` 的判据是 400, 不是"照单全收")。
    """
    name = Path(suggested.replace("\\", "/")).name.strip()
    if name in ("", ".", ".."):
        return ""
    # 控制字符会让对话框与文件系统各自理解出不同的名字。
    name = "".join(ch for ch in name if ch.isprintable())
    return name[:120]


def _export_saver(handles: List[Any], *, window: bool
                  ) -> Optional[Callable[[str], Optional[str]]]:
    """`/api/export` 的落点询问; 没有窗口的进程返回 `None` (接口回 `no-window`)。

    ⚠ **"没有窗口" 与 "操作员按了取消" 是两种回答, 不能都用一个恒返回 `None` 的闭包
    表示。** 无界面运行 (`--no-open`)、或者在纯浏览器里用这个 daemon 时, 页面收到
    `no-window` 才会回退到浏览器下载; 收到 `cancelled` 就什么都不做 —— 而那正是
    "按了导出没反应" 的另一种写法。
    """
    if not window:
        return None

    def _save_path(name: str) -> Optional[str]:
        if not handles:            # 窗口还没建好, 或已经关掉了
            return None
        return handles[0].ask_save_path(name)

    return _save_path


def _open_picker(handles: List[Any], *, window: bool
                 ) -> Optional[Callable[[Optional[str], str], Optional[str]]]:
    """`/api/pick-file` 的"弹原生打开对话框"动作; 没有窗口的进程返回 `None` (接口回 `no-window`)。

    与 `_export_saver` 同构, 差别只在语义: 这里要的是控制机上**已经存在**的一份文件
    (标定 `*.json`、HYY `*.yaml` 或调参预设), 所以弹的是打开对话框、回的是操作员挑中的
    那个路径。`kind` 决定文件过滤器 (见 `window.PICK_FILTERS`)。
    `None` 钩子仍然表示"没有窗口", 闭包返回 `None` 才表示"操作员按了取消" —— 两者在页面
    那里是两种不同的结局 (前者回退/告知, 后者什么都不做)。
    """
    if not window:
        return None

    def _pick(initial_dir: Optional[str], kind: str = "json") -> Optional[str]:
        if not handles:            # 窗口还没建好, 或已经关掉了
            return None
        return handles[0].ask_open_path(initial_dir, kind)

    return _pick


def create_app(session: Session, *, gripper: Optional[Any] = None,
               version: str = __version__,
               ui_dir: Optional[str] = None,
               repo_dist: Optional[Path] = None,
               allow_origins: Iterable[str] = (),
               focus: Optional[Callable[[], bool]] = None,
               save_path: Optional[Callable[[str], Optional[str]]] = None,
               pick_path: Optional[Callable[[Optional[str], str], Optional[str]]] = None,
               system_languages: Optional[Sequence[str]] = None,
               updater: Optional[Any] = None,
               request_exit: Optional[Callable[[], None]] = None,
               display_settings: Optional[display_settings_store.DisplaySettingsStore] = None,
               trajectories: Optional[trajectory_store.TrajectoryStore] = None,
               waypoints: Optional[waypoint_store.WaypointStore] = None,
               ready_pose: Optional[ready_pose_store.ReadyPoseStore] = None,
               http_port: Optional[int] = None,
               bridge_port: Optional[int] = None,
               teleop_arm_port: Optional[int] = None,
               teleop_gripper_port: Optional[int] = None,
               vr: Optional[Any] = None,
               bridge_status: Optional[dict] = None,
               vr_owns_serial: bool = False) -> FastAPI:
    """建 FastAPI 应用 (不含绑定/启动 —— 那是 `run()` 的事)。

    `/api/health` 返回版本与连接状态; 给了静态目录就把它挂在 `/` 上
    (没有就跳过, 不报错)。`allow_origins` 是**额外**放行的跨源, 见 `origin_allowed`。
    `focus` 是"把本进程的窗口抬到前面"的动作, 由 `serve` 注入 —— 无界面运行时没有窗口,
    它返回假, `/api/focus` 如实转告调用者。
    `save_path` 是"弹保存对话框并回答操作员选了哪里"的动作 (`WindowHandle.ask_save_path`),
    同样由 `serve` 注入; 无界面运行时它是 `None`, `/api/export` 如实回 `no-window`。
    `pick_path` 是"弹打开对话框并回答操作员挑了哪个文件"的动作
    (`WindowHandle.ask_open_path`), 参数是从哪个目录开始 (`None` = 平台默认) 与文件
    类型 `kind` (`json` / `yaml` / `data`, 缺省 `json`);
    无界面运行时它是 `None`, `/api/pick-file` 如实回 `no-window`。
    `system_languages` 是桌面自己的语言列表 (见 `ui_language`), 页面第一次打开时用它
    而不是 `navigator.language`; `None` = 按本进程环境算 (只有 Linux 需要, 见下)。
    `display_settings` 是界面时间显示设置的存取对象; `None` = 按默认配置目录新建
    (构造时不碰磁盘, 只在请求 `/api/display-settings` 时读/写)。
    `trajectories` 是示教轨迹库的存取对象; `None` = 按默认配置目录新建 (构造时不碰
    磁盘, 只在请求 `/api/trajectories` 时读/写)。`waypoints` 同理; `ready_pose` 是
    就绪/折叠姿态的存取对象 (只在请求 `/api/ready-pose` 时读/写)。
    """
    settings_store = (
        display_settings
        if display_settings is not None
        else display_settings_store.DisplaySettingsStore()
    )
    store = trajectories if trajectories is not None else trajectory_store.TrajectoryStore()
    waypoint_store_obj = (waypoints if waypoints is not None
                          else waypoint_store.WaypointStore())
    ready_pose_store_obj = (ready_pose if ready_pose is not None
                            else ready_pose_store.ReadyPoseStore())
    if system_languages is None:
        # ⚠ 只在 Linux 上算: Windows 的 WebView2 与 macOS 的 WKWebView 本来就跟随
        # 系统的显示语言, 反过来用 shell 里偶然存在的 LANG 覆盖它只会更糟。
        system_languages = (ui_language.desktop_languages()
                            if sys.platform.startswith("linux") else ())
    resolved = resolve_ui_dir(ui_dir, repo_dist=repo_dist)
    if updater is None:
        # 测试与嵌入场景没有注入更新器: 给一个禁用对象, 让 `/api/update` 仍能答话。
        updater = updates.disabled_updater(version=version)
    daemon = Daemon(session, gripper=gripper, version=version, ui_dir=resolved,
                    allow_origins=allow_origins, ui_languages=system_languages,
                    updater=updater, http_port=http_port, bridge_port=bridge_port,
                    teleop_arm_port=teleop_arm_port,
                    teleop_gripper_port=teleop_gripper_port, vr=vr,
                    bridge_status=bridge_status, vr_owns_serial=vr_owns_serial)

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):     # pragma: no cover - 由 TestClient 覆盖
        """启动/收尾 —— 两件事都在这里, 顺序与语义与旧的两个 on_event 钩子逐条相同。

        启动: 记下事件循环 (`broadcast_threadsafe` 要从别的线程投递), 再拉起日志元信息
        与夹爪看门狗两个后台任务。收尾: 取消这两个任务并清空引用。
        """
        daemon.loop = asyncio.get_running_loop()
        daemon.log_meta_task = asyncio.create_task(daemon._log_meta_loop())
        if daemon.gripper is not None:
            daemon.heartbeat_task = asyncio.create_task(daemon._gripper_heartbeat_loop())
        if daemon.vr is not None:
            daemon.vr_conn_task = asyncio.create_task(daemon._vr_conn_loop())
        if daemon.updater is not None:
            # 更新检查在后台线程里跑, 不占这个事件循环; 启动路径只发起, 不等结果。
            daemon.updater.start()
        try:
            yield
        finally:
            if daemon.updater is not None:
                daemon.updater.stop()
            for name in ("heartbeat_task", "log_meta_task", "vr_conn_task"):
                task = getattr(daemon, name)
                if task is not None:
                    task.cancel()
                    setattr(daemon, name, None)
            try:
                await asyncio.to_thread(daemon.teleop.close)
            except Exception:  # noqa: BLE001 - 收尾失败不该盖住真正的退出原因
                log.warning("关闭同构遥操会话时出错 (已忽略)", exc_info=True)

    app = FastAPI(title="LiteArm Studio Daemon", version=version, docs_url=None,
                  redoc_url=None, openapi_url=None, lifespan=_lifespan)
    # 让 `handle_ws` 拿得到事件循环 (会话事件要从别的线程投递进来)。
    app.state.daemon = daemon

    app.add_api_route("/api/health", lambda: JSONResponse(_health(daemon)),
                      methods=["GET"])

    # ── 应用更新 ────────────────────────────────────────────────────────────
    #
    # 状态由 daemon 持有, 页面轮询; 不往设备的 WebSocket 协议里加帧。检查、下载与
    # 安装都在后台线程里跑, 这些端点只读快照或投一次请求, 不会阻塞。
    #
    # ⚠ 所有 POST 都有副作用 (出网 / 写磁盘 / 替换可执行文件), 所以与
    #    `/api/focus`、`/api/export` 同一套同源判据。
    def _update_exit() -> None:
        """安装线程请求退出时, 把关闭动作投回事件循环。

        `apply_async` 的回调跑在它自己的线程上; 直接在这里关窗会让
        pywebview/uvicorn 在错误的线程上做事。`call_soon_threadsafe` 把顺序理清:
        先让 HTTP 应答有机会发出去, 再关窗口。
        """
        if request_exit is None:
            return
        loop = daemon.loop

        def _later() -> None:
            loop.call_later(0.3, request_exit)

        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(_later)
        else:  # pragma: no cover - 只会在事件循环已停时发生
            request_exit()

    def _origin_ok(request: Request) -> bool:
        origin = request.headers.get("origin")
        return origin is None or origin_allowed(
            origin, request.headers.get("host", ""), allow_origins)

    def _refuse_apply(reason: str, message: str) -> JSONResponse:
        refuse = getattr(daemon.updater, "refuse_apply", None)
        if refuse is not None:
            refuse(reason, message)
        # ⚠ `error` 必须放在 `state` 之后: 更新状态自己也有一把 `error` (检查/下载
        #   错误), 反过来展开会把这里的拒绝码盖成 `None`。
        return JSONResponse({"ok": False, **daemon.update_state(), "error": reason},
                            status_code=409)

    @app.api_route("/api/update", methods=["GET"])
    async def _update_state() -> JSONResponse:
        return JSONResponse({"ok": True, **daemon.update_state()})

    @app.api_route("/api/update/check", methods=["POST"])
    async def _update_check(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        daemon.updater.check_async()
        return JSONResponse({"ok": True, **daemon.update_state()})

    @app.api_route("/api/update/download", methods=["POST"])
    async def _update_download(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        started = bool(daemon.updater.download_async())
        return JSONResponse({"ok": started, **daemon.update_state()},
                            status_code=200 if started else 409)

    @app.api_route("/api/update/cancel", methods=["POST"])
    async def _update_cancel(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        cancelled = bool(daemon.updater.cancel_download())
        return JSONResponse({"ok": cancelled, **daemon.update_state()},
                            status_code=200 if cancelled else 409)

    @app.api_route("/api/update/apply", methods=["POST"])
    async def _update_apply(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        confirm = False
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001 - 空体/坏 JSON 等于"没有确认"
            body = None
        if isinstance(body, dict):
            confirm = body.get("confirm") is True

        def _refusal() -> Optional[Tuple[str, str]]:
            safety = daemon.update_state()["safety"]
            # 硬闸门: 重跑一次也不该越过这两条。
            if safety["motionInFlight"]:
                return ("arm-busy", "机械臂正在运动, 不能现在重启")
            if safety["firmwareRunning"]:
                return ("firmware-busy", "固件升级正在进行, 不能现在重启")
            # 需要操作员明确同意的几条: 使能会在重启后保留, 夹爪会被失能并掉件,
            # 正在执行的夹爪动作会被重启切断。
            if (safety["armEnabled"] or safety["gripperHolding"]
                    or safety["gripperMoving"]) and not confirm:
                return ("needs-confirmation",
                        "机械臂仍处于使能状态, 夹爪正在运动或夹着物体; 需要操作员确认")
            return None

        # 先快速失败一次, 明显不满足时不必先占住安装状态。真正的检查在
        # `apply_async` 里: 它先占住 `_applying`, 再调用同一个 `_refusal`。这个顺序
        # 与 `Session` 的命令准入闸门一起, 关掉"命令已通过服务层检查、还没计入
        # 在飞运动"的窗口 —— 安装与运动不可能同时被接受。
        refusal = _refusal()
        if refusal is not None:
            return _refuse_apply(*refusal)

        result = daemon.updater.apply_async(on_exit=_update_exit,
                                            precondition=_refusal)
        payload = {"ok": bool(result["ok"]), **daemon.update_state()}
        if not result["ok"]:
            payload["error"] = result.get("error")
        return JSONResponse(payload, status_code=202 if result["ok"] else 409)

    # ── 首屏语言: 桌面自己说的那种 ───────────────────────────────────────────
    #
    # `index.html` 在 i18n 初始化之前加载这个文件, 页面把它排在 navigator 前面用。
    # 为什么不直接用 navigator: Linux 的 WebKitGTK 只从进程的 POSIX locale 推它,
    # 中文桌面常见的 `LANG=en_US.UTF-8` + `LANGUAGE=zh_CN:zh` 会让它报 en-US ——
    # 完整的原因见 `ui_language`。
    #
    # ⚠ `no-store`: 值在进程启动时定下, 但升级/换桌面后重启的进程必须让页面拿到新值。
    # 文件只有一行, 不值得让任何一层缓存替我们做决定。
    @app.api_route("/api/ui-language.js", methods=["GET"])
    async def _ui_language_js() -> Response:
        return Response(ui_language.script(daemon.ui_languages),
                        media_type="application/javascript; charset=utf-8",
                        headers={"cache-control": "no-store"})

    # ── 把本进程的窗口抬到前面 ──────────────────────────────────────────────
    #
    # 抬不起来 (无界面运行) 就如实说 `focused: false`。
    #
    # ⚠ 与 `/ws`、`/api/export`、`/api/pick-file` 同一套同源判据。别的网页
    # `fetch(..., {mode:"no-cors"})` 就能反复把窗口抬到操作员脸上: 这是不发预检的简单
    # 请求, 响应虽然不透明, 副作用已经落地。抬窗口本身还是针对一张握着机械臂控制的
    # 窗口的 UI-redress 原语。
    # ⚠ 判据只在**带 Origin 时**生效: 本机工具 (如 urllib) 不带这个头。
    @app.api_route("/api/focus", methods=["POST"])
    async def _focus_window(request: Request) -> JSONResponse:
        origin = request.headers.get("origin")
        if origin is not None and not origin_allowed(
                origin, request.headers.get("host", ""), allow_origins):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        return JSONResponse({"ok": True,
                             "focused": bool(focus is not None and focus())})

    # ── 导出落点: 页面把字节交回来, 由**本进程**弹对话框并写文件 (#104 / #100) ──
    #
    # 为什么不让页面自己"下载": 页面跑在 webview 里, 够不到宿主窗口, 能做的只有
    # `Blob` + `<a download>` —— 而这一下在 pywebview 宿主里的落点由后端各自决定
    # (GTK 静默写进下载目录、WebView2 直接取消), 页面既选不了地方, 也问不到结果。
    # 保存对话框与写文件都放在持有窗口的这一侧, 于是"存到哪"和"存没存成"都有了答案。
    #
    # 同源判据与 `/ws` 同一套 (`origin_allowed`): 别的网页不该能把我们的保存对话框
    # 弹到操作员脸上。写文件是**同步**的磁盘 I/O, 与 `focus` 一样丢进线程池, 不占事件
    # 循环; 对话框本身可能开着很久, 那期间 WebSocket 与其它接口照常工作。
    @app.api_route("/api/export", methods=["POST"])
    async def _export(request: Request, name: str = "") -> JSONResponse:
        origin = request.headers.get("origin")
        if origin is not None and not origin_allowed(
                origin, request.headers.get("host", ""), allow_origins):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        filename = export_filename(name)
        if not filename:
            return JSONResponse({"ok": False, "error": "bad-name"}, status_code=400)
        if save_path is None:
            # 无界面运行 (`--no-open`): 没有窗口可以弹对话框。页面据此回退到浏览器
            # 自己的下载 —— 那是台架/服务端场景下唯一能用的落点。
            return JSONResponse({"ok": True, "saved": False, "reason": "no-window"})
        # 先看声明再读体: 一份声称 2 GB 的请求不该先把我们自己的内存吃掉再拒绝。
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > MAX_EXPORT_BYTES:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        data = await request.body()
        if len(data) > MAX_EXPORT_BYTES:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        chosen = await asyncio.to_thread(save_path, filename)
        if not chosen:
            return JSONResponse({"ok": True, "saved": False, "reason": "cancelled"})
        try:
            await asyncio.to_thread(Path(chosen).write_bytes, data)
        except OSError as exc:
            # 磁盘满 / 没有写权限: 如实回错误, 页面照实说 —— 不假装存好了。
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)})
        return JSONResponse({"ok": True, "saved": True, "path": str(chosen)})

    # ── 选标定文件: 页面够不到控制机的文件系统, 由**本进程**弹原生打开对话框 ──────
    #
    # 与 `/api/export` 同一套路, 只是换了个方向。标定文件是控制机上**已经存在**的一份
    # `*.json`: `gripper.import_calibration` 要的是它的**主机路径** (daemon 把它 pin 住、
    # 重连时按路径重新解析), 而页面跑在 webview 里 —— 它自己那个目录浏览器在打包后的
    # 宿主里并不可靠, 也给不出一个稳当的选择。所以路径由持有窗口的这一侧去问, 页面只拿回
    # 一个路径填进输入框, 导入流程一行不改。
    #
    # 同源判据与 `/api/export`、`/ws` 同一套: 别的网页不该能把我们的对话框弹到操作员脸上。
    # 对话框本身可能开着很久, 那期间 WebSocket 与其它接口照常工作。
    @app.api_route("/api/pick-file", methods=["POST"])
    async def _pick_file(request: Request, dir: str = "", kind: str = "json") -> JSONResponse:
        origin = request.headers.get("origin")
        if origin is not None and not origin_allowed(
                origin, request.headers.get("host", ""), allow_origins):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        if kind not in window.PICK_FILTERS:
            return JSONResponse({"ok": False, "error": "bad-kind"}, status_code=400)
        if pick_path is None:
            # 无界面运行 (`--no-open`): 没有窗口可以弹对话框。页面据此如实告知操作员
            # 这里选不了文件 (而不是静默)—— 纯浏览器/服务端场景本就给不出主机路径。
            return JSONResponse({"ok": True, "picked": False, "reason": "no-window"})
        chosen = await asyncio.to_thread(pick_path, dir or None, kind)
        if not chosen:
            return JSONResponse({"ok": True, "picked": False, "reason": "cancelled"})
        return JSONResponse({"ok": True, "picked": True, "path": str(chosen)})

    # ── 界面时间显示设置: 权威副本放在 daemon 这一侧 (PR #306 review) ────────
    #
    # `localStorage` 按源 (scheme+host+port) 隔离, 而 daemon 在 8765 被占用时会退到
    # 8766 / 8767 —— 页面源一变, 之前选的时区和 12/24 小时制就丢了。落到与端口无关的
    # 配置目录之后, 换端口或重启 daemon 都还认得; 页面那份 `localStorage` 降级为离线
    # 兜底。同源判据与 `/ws`、`/api/export` 同一套: 别的网页不该读写本机的设置。
    @app.api_route("/api/display-settings", methods=["GET"])
    async def _display_settings_get(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        settings = await asyncio.to_thread(settings_store.load)
        # 不要缓存: 页面刚 PUT 完再 GET 不能读到旧值。
        return JSONResponse({"ok": True, "settings": settings},
                            headers={"cache-control": "no-store"})

    @app.api_route("/api/display-settings", methods=["PUT"])
    async def _display_settings_save(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        limit = display_settings_store.MAX_BODY_BYTES
        # 先看声明再读体: 一份声称巨大的请求不该先把我们自己的内存吃掉再拒绝。
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        data = await request.body()
        if len(data) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        try:
            payload = json.loads(data)
        except (ValueError, UnicodeDecodeError):
            return JSONResponse({"ok": False, "error": "bad-json"}, status_code=400)
        try:
            settings = await asyncio.to_thread(settings_store.save, payload)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            # 磁盘满 / 没有写权限: 如实回错误, 页面据此保留本地副本。
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True, "settings": settings})

    # ── 示教轨迹库: 权威副本放在 daemon 这一侧 (PR #292 review 第 14 条) ──────
    #
    # 为什么不再只靠页面的 `localStorage`: 它按**源** (scheme+host+port) 隔离, 而
    # daemon 在 8765 被占用时会退到 8766 / 8767 —— 页面源一变, 之前录的轨迹就"消失"
    # 了。落盘位置由 `trajectory_store.default_store_path()` 决定, 与 HTTP 端口无关,
    # 换端口或重启 daemon 都还在; 页面那份 `localStorage` 降级成离线兜底。
    #
    # 列表只回元数据, 采样点按条读取/保存: 条数上限固定为 MAX_TRAJECTORIES
    # (daemon 侧强制执行), 库再大也不用整库传输或整库重写。
    #
    # 同源判据与 `/ws`、`/api/export` 同一套: 别的网页不该读写本机的轨迹库。这些
    # 路由与机械臂是否连接、有没有窗口都无关, 无界面 (`--no-open`) 下照常工作。

    _MAX_RENAME_BODY_BYTES = 4096
    _MAX_EXPORT_REQUEST_BYTES = 128 * 1024

    async def _read_limited_json(request: Request, limit: int):
        # 先看声明再读体: 一份声称巨大的请求不该先把我们自己的内存吃掉再拒绝。
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > limit:
            return None, JSONResponse({"ok": False, "error": "too-large"},
                                      status_code=413)
        data = await request.body()
        if len(data) > limit:
            return None, JSONResponse({"ok": False, "error": "too-large"},
                                      status_code=413)
        try:
            return json.loads(data), None
        except (ValueError, UnicodeDecodeError):
            return None, JSONResponse({"ok": False, "error": "bad-json"},
                                      status_code=400)

    @app.api_route("/api/trajectories", methods=["GET"])
    async def _trajectories_list(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        items = await asyncio.to_thread(store.list_trajectories)
        # 不要缓存: 页面刚写/改名/删除完再 GET 不能读到旧数据。
        return JSONResponse({"ok": True, "trajectories": items,
                             "maxTrajectories": trajectory_store.MAX_TRAJECTORIES},
                            headers={"cache-control": "no-store"})

    @app.api_route("/api/trajectories/import", methods=["POST"])
    async def _trajectories_import(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        payload, error = await _read_limited_json(
            request, trajectory_store.MAX_IMPORT_BYTES)
        if error is not None:
            return error
        if not isinstance(payload, dict):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体必须是对象"}, status_code=400)
        source_path = payload.get("path")
        content = payload.get("content")
        if isinstance(source_path, str) and source_path.strip():
            def _read_file() -> str:
                file_path = Path(source_path).expanduser()
                if file_path.stat().st_size > trajectory_store.MAX_IMPORT_BYTES:
                    raise ValueError("导入文件超过大小上限")
                return file_path.read_text(encoding="utf-8")
            try:
                text = await asyncio.to_thread(_read_file)
            except (OSError, UnicodeDecodeError, ValueError) as exc:
                return JSONResponse({"ok": False, "error": "bad-import",
                                     "detail": f"读取导入文件失败: {exc}"},
                                    status_code=400)
        elif isinstance(content, str):
            if len(content.encode("utf-8")) > trajectory_store.MAX_IMPORT_BYTES:
                return JSONResponse({"ok": False, "error": "too-large"},
                                    status_code=413)
            text = content
        else:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体需要 path 或 content"},
                                status_code=400)
        try:
            parsed = json.loads(text)
        except ValueError:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "导入文件不是合法 JSON"},
                                status_code=400)
        try:
            raw_items = trajectory_store.parse_import_payload(parsed)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        try:
            imported = await asyncio.to_thread(
                store.import_trajectories, raw_items)
        except trajectory_store.LibraryFullError as exc:
            return JSONResponse({"ok": False, "error": "library-full",
                                 "detail": str(exc)}, status_code=409)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True, "imported": imported})

    @app.api_route("/api/trajectories/export", methods=["POST"])
    async def _trajectories_export(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        payload, error = await _read_limited_json(request, _MAX_EXPORT_REQUEST_BYTES)
        if error is not None:
            return error
        if not isinstance(payload, dict):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体必须是对象"}, status_code=400)
        raw_ids = payload.get("ids")
        fmt = payload.get("format", "json")
        if (not isinstance(raw_ids, list) or not raw_ids
                or not all(isinstance(item, str) and item for item in raw_ids)):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "ids 必须是非空字符串数组"},
                                status_code=400)
        ids = list(dict.fromkeys(raw_ids))
        if len(ids) > trajectory_store.MAX_TRAJECTORIES:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "导出条数超过上限"}, status_code=400)
        if fmt != "json":
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "导出仅支持 json"},
                                status_code=400)
        metas = await asyncio.to_thread(store.list_trajectories)
        by_id = {meta["id"]: meta for meta in metas}
        if any(traj_id not in by_id for traj_id in ids):
            return JSONResponse({"ok": False, "error": "not-found",
                                 "detail": "部分轨迹已不存在"}, status_code=404)
        if len(ids) == 1:
            base = by_id[ids[0]]["name"].strip() or "trajectory"
            suggested = f"{base}.json"
        else:
            suggested = "litearm-trajectories.json"
        filename = export_filename(suggested) or "trajectory.json"
        if save_path is None:
            return JSONResponse({"ok": True, "saved": False, "reason": "no-window"})
        chosen = await asyncio.to_thread(save_path, filename)
        if not chosen:
            return JSONResponse({"ok": True, "saved": False, "reason": "cancelled"})
        try:
            written = await asyncio.to_thread(
                trajectory_export.export_to_file, store, ids, Path(chosen))
        except trajectory_export.TrajectoryExportError as exc:
            return JSONResponse({"ok": False, "error": "not-found",
                                 "detail": str(exc)}, status_code=404)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True, "saved": True, "path": str(chosen),
                             "exported": written})

    @app.api_route("/api/trajectories/{traj_id}", methods=["GET"])
    async def _trajectory_get(request: Request, traj_id: str) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        item = await asyncio.to_thread(store.get_trajectory, traj_id)
        if item is None:
            return JSONResponse({"ok": False, "error": "not-found"},
                                status_code=404)
        return JSONResponse({"ok": True, "trajectory": item},
                            headers={"cache-control": "no-store"})

    @app.api_route("/api/trajectories/{traj_id}", methods=["PUT"])
    async def _trajectory_save(request: Request, traj_id: str) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        payload, error = await _read_limited_json(
            request, trajectory_store.MAX_TRAJECTORY_BYTES)
        if error is not None:
            return error
        if (not isinstance(payload, dict)
                or not isinstance(payload.get("trajectory"), dict)):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体需为 {trajectory: {...}}"},
                                status_code=400)
        raw = payload["trajectory"]
        if raw.get("id") != traj_id:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "轨迹 id 与请求路径不一致"},
                                status_code=400)
        try:
            meta = await asyncio.to_thread(store.save_trajectory, raw)
        except trajectory_store.LibraryFullError as exc:
            return JSONResponse({"ok": False, "error": "library-full",
                                 "detail": str(exc)}, status_code=409)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            # 磁盘满 / 没有写权限: 如实回错误, 页面据此保留本地副本并提示。
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True, "trajectory": meta})

    @app.api_route("/api/trajectories/{traj_id}", methods=["PATCH"])
    async def _trajectory_rename(request: Request, traj_id: str) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        payload, error = await _read_limited_json(
            request, _MAX_RENAME_BODY_BYTES)
        if error is not None:
            return error
        if not isinstance(payload, dict) or not isinstance(payload.get("name"), str):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": '请求体需为 {name: "..."}'},
                                status_code=400)
        try:
            meta = await asyncio.to_thread(
                store.rename_trajectory, traj_id, payload["name"])
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        if meta is None:
            return JSONResponse({"ok": False, "error": "not-found"},
                                status_code=404)
        return JSONResponse({"ok": True, "trajectory": meta})

    @app.api_route("/api/trajectories/{traj_id}", methods=["DELETE"])
    async def _trajectory_delete(request: Request, traj_id: str) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        try:
            deleted = await asyncio.to_thread(store.delete_trajectory, traj_id)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True, "deleted": deleted})

    # ── 笛卡尔路点列表: 与示教轨迹库同一套同源/落盘规则 ─────────────────────
    @app.api_route("/api/waypoints", methods=["GET"])
    async def _waypoints_list(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        poses = await asyncio.to_thread(waypoint_store_obj.load)
        return JSONResponse({"ok": True, "poses": poses},
                            headers={"cache-control": "no-store"})

    @app.api_route("/api/waypoints", methods=["PUT"])
    async def _waypoints_save(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        limit = waypoint_store.MAX_POSES_BYTES
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        data = await request.body()
        if len(data) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        try:
            payload = json.loads(data)
        except (ValueError, UnicodeDecodeError):
            return JSONResponse({"ok": False, "error": "bad-json"}, status_code=400)
        if not isinstance(payload, dict) or not isinstance(payload.get("poses"), list):
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体需为 {poses: [[x,y,z,rx,ry,rz], …]}"},
                                status_code=400)
        try:
            poses = waypoint_store.validate_poses(payload["poses"])
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        try:
            await asyncio.to_thread(waypoint_store_obj.save, poses)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True})

    # ── 就绪/折叠姿态: 与示教轨迹库/路点同一套同源/落盘规则 (PR #318 review) ──
    @app.api_route("/api/ready-pose", methods=["GET"])
    async def _ready_pose_get(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        pose = await asyncio.to_thread(ready_pose_store_obj.load)
        return JSONResponse({"ok": True, "pose": pose},
                            headers={"cache-control": "no-store"})

    @app.api_route("/api/ready-pose", methods=["PUT"])
    async def _ready_pose_save(request: Request) -> JSONResponse:
        if not _origin_ok(request):
            return JSONResponse({"ok": False, "error": "cross-origin"}, status_code=403)
        limit = ready_pose_store.MAX_BODY_BYTES
        declared = request.headers.get("content-length", "")
        if declared.isdigit() and int(declared) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        data = await request.body()
        if len(data) > limit:
            return JSONResponse({"ok": False, "error": "too-large"}, status_code=413)
        try:
            payload = json.loads(data)
        except (ValueError, UnicodeDecodeError):
            return JSONResponse({"ok": False, "error": "bad-json"}, status_code=400)
        if not isinstance(payload, dict) or "pose" not in payload:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": "请求体需为 {pose: {...}}"}, status_code=400)
        try:
            await asyncio.to_thread(ready_pose_store_obj.save, payload["pose"])
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": "bad-request",
                                 "detail": str(exc)}, status_code=400)
        except OSError as exc:
            return JSONResponse({"ok": False, "error": "write-failed",
                                 "detail": str(exc)}, status_code=500)
        return JSONResponse({"ok": True})

    # ── 日志历史回读 (issue #79 第 5 点 / #80) ──────────────────────────────
    #
    # ⚠ 这两条路由服务的才是**权威历史**: daemon 的 JSONL 文件。页面自己那份 IndexedDB
    # 缓存会随 origin 漂移 (issue #80), 而这里的路径由 `--log-dir` 决定, 与端口无关。
    # 倒读与游标在 `logread.py` 里。
    reader = logread.LogReader()

    @app.api_route("/api/logs", methods=["GET"])
    async def _logs(limit: int = logread.DEFAULT_LIMIT,
                    before: Optional[str] = None,
                    level: Optional[str] = None,
                    kind: Optional[str] = None,
                    event: Optional[str] = None,
                    q: Optional[str] = None) -> JSONResponse:
        result = await asyncio.to_thread(
            reader.history,
            limit=limit,
            before=logread.Cursor.parse(before),
            keep=logread.combine(
                logread.severity_filter(level),
                logread.kind_filter(kind),
                logread.event_filter(event),
                logread.query_filter(q),
            ),
        )
        return JSONResponse({
            "records": result["records"],
            "cursor": result["cursor"],
            "more": result["more"],
            "fileCount": result["fileCount"],
            "dir": str(reader.directory) if reader.directory is not None else None,
        })

    @app.api_route("/api/logs/events", methods=["GET"])
    async def _log_events() -> JSONResponse:
        """事件目录 + 实际出现过的条数 —— 页面拿它做标签与筛选, 不自己维护一份名单."""
        return JSONResponse(await asyncio.to_thread(reader.events))

    @app.websocket("/ws")
    async def _ws(ws: WebSocket) -> None:      # pragma: no cover - 由 TestClient 覆盖
        await daemon.handle_ws(ws)

    if resolved is not None:
        # ⚠ 挂在**最后**: 路由 (含 `/ws`) 优先于静态目录的兜底匹配。
        app.mount("/", _SpaStaticFiles(directory=str(resolved), html=True), name="ui")
        log.info("静态目录: %s", resolved)
    else:
        log.info("没有静态目录 (前端未构建?) —— 只提供 /api/health 与 /ws")
    return app


def _health(daemon: Daemon) -> dict:
    """`/api/health` —— 版本、连接状态, 以及**设备侧的两种身份**。

    ⚠ `dfu` 这一段回答的是"有没有一块板子停在 ROM bootloader 里" —— 它与 `connected`
      是**两个独立的问题**: 板子在 DFU 里时 `connected` 必然是 `False`, 而只看
      `connected` 分不出"没插线"与"板子等着被烧"(处置相反: 前者查线, 后者烧录或
      断电重上电)。见 `Session.dfu_status`。
    """
    info = daemon.session.arm_info()
    out = {
        "ok": True,
        "daemon": daemon.version,
        "sdk": daemon.session.sdk_version,
        #: 本次会话是不是假传输 —— 排障与多实例识别都靠它。
        "fake": daemon.session.fake,
        "connected": daemon.session.connected,
        "motionBusy": daemon.session.motion_in_flight(),
        "clients": len(daemon.clients),
        "ui": (str(daemon.ui_dir) if daemon.ui_dir is not None else None),
        #: 首屏语言的来源 —— 与 `/api/ui-language.js` 同一个值。排障时问这一条就够了:
        #: 它是 daemon 从桌面环境里读到的语言, 不是 webview 的 navigator。
        "uiLanguage": list(daemon.ui_languages),
        # 连接细节 (与 `conn` 帧同源, 前端不必为"看端口"单开一条 WS)
        "conn": info,
        # DFU 侧的事实 (与 `firmware_status` 同源, 见 `Session.dfu_status`)。
        "dfu": daemon.session.dfu_status(),
        # 设备所有权快照与网络端口登记 (issue #334) —— 与 `ownership` 帧、端口表同源。
        "ownership": daemon.ownership.snapshot(),
        "ports": daemon.net_ports.snapshot(),
    }
    if daemon.vr is not None:
        out["vr"] = {**daemon.vr.conn_info(), "bridge": daemon.bridge_status}
    else:
        out["vr"] = None
    # 夹爪与臂并列上报, 判据是"本进程有没有夹爪会话" —— 没有就如实说没有,
    # 而不是编一个 disconnected 出来 (那会让前端以为接上就能用)。
    if daemon.gripper is not None:
        out["gripper"] = daemon.gripper.conn_info()
    else:
        out["gripper"] = None
    return out


def _teardown(gripper: Optional[Any], session: Session,
              vr: Optional[Any] = None) -> None:
    """进程退出前的收尾 —— **唯一一处**, 两条启动路径都走它。

    ⚠ 臂**不主动失能**: 退出只是关会话、释放串口, 驱动状态留在固件里 (见
    `Session.close()`)。夹爪则**总是**失能退出: 一个还夹着东西的夹爪不该留在原地。
    """
    if vr is not None:
        try:
            vr.close()
        except Exception:  # noqa: BLE001 - 收尾失败不该盖住真正的退出原因
            log.warning("关闭 VR 通道时出错 (已忽略)", exc_info=True)
    if gripper is not None:
        try:
            gripper.close()
        except Exception:  # noqa: BLE001 - 收尾失败不该盖住真正的退出原因
            log.warning("关闭夹爪会话时出错 (已忽略)", exc_info=True)
    session.close()


def _start_server_thread(server: Any) -> threading.Thread:
    """在后台线程里跑 uvicorn。

    ⚠ GUI 必须独占主线程 (GTK 与 Qt 的硬要求), 所以有了窗口之后, 服务只能退到后台
    线程上。线程是 daemon: 即便它没能干净停下, 也不该把进程拖住。
    """
    def _target() -> None:
        try:
            asyncio.run(server.serve())
        except Exception:  # noqa: BLE001 - 线程里的异常没人接, 记下来就够了
            log.exception("HTTP 服务异常结束")

    thread = threading.Thread(target=_target, name="litearm-http", daemon=True)
    thread.start()
    return thread


async def _wait_until_serving(server: Any,
                              timeout: float = STARTUP_TIMEOUT_S) -> None:
    """等 uvicorn 真的开始监听 —— 窗口要在那之后才指得过去。"""
    deadline = time.monotonic() + timeout
    while not server.started:
        if time.monotonic() > deadline:
            raise RuntimeError(f"HTTP 服务在 {timeout:.0f}s 内没有开始监听")
        await asyncio.sleep(0.05)


def _stop_server(server: Any, thread: threading.Thread,
                 timeout: float = 10.0) -> None:
    """让 uvicorn 收尾并等它停下。窗口关掉之后走这里。"""
    server.should_exit = True
    thread.join(timeout)
    if thread.is_alive():  # pragma: no cover - 只有在服务卡死时
        log.warning("HTTP 线程在 %.0fs 内没有停下", timeout)


async def serve(session: Session, *, gripper: Optional[Any] = None,
                host: str = "127.0.0.1", http_port: int = netports.DEFAULT_HTTP_PORT,
                ui_dir: Optional[str] = None, open_browser: bool = True,
                version: str = __version__,
                allow_origins: Iterable[str] = (),
                update_base_url: Optional[str] = None,
                no_update_check: bool = False,
                update_allow_insecure: bool = False,
                bridge_port: Optional[int] = None,
                teleop_arm_port: Optional[int] = None,
                teleop_gripper_port: Optional[int] = None,
                vr: Optional[Any] = None,
                bridge_status: Optional[dict] = None,
                vr_owns_serial: bool = False,
                window_runner: Optional[Callable[..., None]] = None) -> None:
    """起 uvicorn, 并在需要时**拥有**应用窗口 (前台阻塞到该退出为止)。

    ⚠ **只监听 127.0.0.1** —— 这里强制判据, 越线直接报错退出。

    ⚠ 退出只有两个来源: `open_browser` 时**窗口关闭**, 或进程收到信号 (Ctrl-C /
    SIGTERM)。客户端 WebSocket 断开**不是**退出信号 —— 刷新页面会先断再连, 而窗口
    与进程都没动 (见 `window` 模块)。

    `window_runner` 是注入点: 单测用它替掉真正的 GUI (CI 里没有显示器, 也不装 GUI
    依赖), 生产走 `window.run_window`。
    """
    import uvicorn

    if not _is_loopback(host):
        raise ValueError(
            f"拒绝监听 {host!r}: 本程序只允许绑定本机 (127.0.0.1) —— "
            f"它能把机械臂的使能/运动接口暴露给整个网络。")
    if int(http_port) == 0:
        # ⚠ 端口 0 会让 `pick_free_http_port` 返回 0, 而 uvicorn 把 0 解释成
        # "内核挑一个" —— 于是我们打印的 URL 是 `:0`, 窗口打不开。测试用 0 是为了
        # 拿一个真端口; 这种请求必须由内核来满足, 所以这里不代它挑。
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind((host, 0))
            http_port = int(probe.getsockname()[1])
        log.info("端口 0: 内核挑定 %d", http_port)
    if http_port:
        # 显式指到别的角色预留的端口 (最常见: 又写回 8765) 时响亮拒绝, 而不是
        # 悄悄起不来或抢走 VR bridge 的端口。
        reserved_registry = netports.PortRegistry.default(
            host, bridge_port=bridge_port, teleop_arm_port=teleop_arm_port,
            teleop_gripper_port=teleop_gripper_port)
        for role, reserved in reserved_registry.snapshot().items():
            if reserved == int(http_port):
                raise ValueError(
                    f"拒绝监听 {host}:{http_port}: 该端口保留给 {role} "
                    f"(见 netports); 请用 --http-port 指定别的端口")
    port = pick_free_http_port(host, http_port)
    if port != http_port:
        print(f"[litearm-studio-daemon] 端口 {http_port} 被占用, 改用 {port}")
        # ⚠ 端口漂移是 issue #80 的**触发条件**: 它换掉页面 origin, 于是换掉 IndexedDB
        # 库。记录里留下这一条, 事后才解释得清"历史为什么看起来没了"。
        obs.warning(obs.DAEMON_STARTED,
                    body=f"端口 {http_port} 被占用, 改用 {port} (页面 origin 因此改变)",
                    fields={"requested_port": int(http_port), "port": int(port),
                            "origin_changed": True})

    #: 窗口把手 —— `window_runner` 在 GUI 起来时交回来, `/api/focus`、`/api/export`
    #: 与 `/api/pick-file` 用它抬窗口、弹保存/打开对话框。无界面运行时永远是空。
    handles: List[Any] = []

    def _focus() -> bool:
        if not handles:
            return False
        handles[0].raise_window()
        return True

    #: 更新安装成功后要求本进程退出。有窗口时关窗就是退出 (见 `window.py`);
    #: `--no-open` 时让 uvicorn 停下, `serve` 返回后 `main` 自然结束。
    #: 先放进 dict 是因为 `server` 在 `create_app` 之后才构造, 而闭包在调用时才查它。
    exit_holder: dict = {"server": None}

    def _request_exit() -> None:
        if handles:
            handles[0].close_window()
            return
        running = exit_holder.get("server")
        if running is not None:
            running.should_exit = True

    app = create_app(session, gripper=gripper, version=version, ui_dir=ui_dir,
                     allow_origins=allow_origins, focus=_focus,
                     save_path=_export_saver(handles, window=open_browser),
                     pick_path=_open_picker(handles, window=open_browser),
                     updater=updates.build_updater(
                         version=version, base_url=update_base_url,
                         disabled=no_update_check,
                         allow_insecure=update_allow_insecure),
                     request_exit=_request_exit, http_port=port,
                     bridge_port=bridge_port,
                     teleop_arm_port=teleop_arm_port,
                     teleop_gripper_port=teleop_gripper_port,
                     vr=vr, bridge_status=bridge_status,
                     vr_owns_serial=vr_owns_serial)
    config = uvicorn.Config(app, host=host, port=port, log_level="info",
                            ws_ping_interval=20.0, ws_ping_timeout=20.0)
    server = uvicorn.Server(config)
    exit_holder["server"] = server
    url = f"http://{host}:{port}/"
    print(f"[litearm-studio-daemon] 监听 {url}  (WebSocket: ws://{host}:{port}/ws)")
    # `resolve_ui_dir` 是纯函数 (只看磁盘), 所以再算一次比把路径从 `create_app`
    # 里传出来更省事, 也不会与它给出的答案不一致。
    ui_path = resolve_ui_dir(ui_dir)
    # ⚠ 窗口用这份带构建指纹的 URL, 对外打印/复用的仍是干净的 `url` —— 见
    # `_window_entry_url`: WebKit 的持久缓存会让窗口一直渲染上一版前端。
    entry_url = _window_entry_url(url, ui_path)
    obs.info(obs.DAEMON_STARTED, body=f"守护进程开始监听 {url}",
             fields={"host": host, "port": int(port), "version": version,
                     "ui_dir": str(ui_path) if ui_path is not None else "",
                     "gripper": gripper is not None})
    def _on_window_ready(handle: Any) -> None:
        handles.append(handle)
        # ⚠ 健康标记**不能**在这里直接写: `run_window` 的 on_ready 跑在
        #   `webview.start()` **之前**, 那时窗口对象刚建好, GUI 后端还没初始化 ——
        #   后端起不来 (例如缺 WebKit/CXXABI 不匹配) 的坏版本会先报健康再退出,
        #   helper 就不会回滚。等 backend 真正把窗口显示出来 (`shown` 事件) 再写;
        #   后端失败时事件不会触发, helper 按"新进程在报告健康前退出"回滚。
        handle.on_shown(updates.mark_startup_healthy)

    def _mark_healthy_when_serving() -> None:
        """无界面运行时的健康标记: uvicorn 真的开始监听之后才写。"""
        deadline = time.monotonic() + STARTUP_TIMEOUT_S
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.05)
        if server.started:
            updates.mark_startup_healthy()

    try:
        if not open_browser:
            # 无界面: 阻塞在服务本身, 直到进程收到信号 —— 台架/服务端就是这么用的。
            threading.Thread(target=_mark_healthy_when_serving,
                             name="litearm-update-health", daemon=True).start()
            await server.serve()
            return
        runner = window_runner if window_runner is not None else window.run_window
        thread = _start_server_thread(server)
        try:
            # ⚠ 等待**在 try 里面**: 服务没起来时也要把已经起的那个线程收掉, 否则它会
            # 一直挂到进程退出。
            await _wait_until_serving(server)
            # ⚠ 直接在当前 (主) 线程调用, **不** `to_thread`: GTK/Qt 都要求 GUI 主循环
            # 跑在主线程上。它阻塞到窗口关闭 —— 那一刻就是这个程序该退出的时刻。
            runner(entry_url, on_ready=_on_window_ready)
        finally:
            _stop_server(server, thread)
        obs.info(obs.DAEMON_WINDOW_CLOSED, body="应用窗口已关闭, 程序退出")
    finally:
        _teardown(gripper, session, vr)
