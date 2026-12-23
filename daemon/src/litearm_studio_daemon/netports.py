"""网络端口的集中分配 —— 一张表说清「谁监听哪个端口」。

为什么单独一个模块: 合并 VR 遥操与同构遥操之后, 同一台机器上会同时出现
daemon 的 HTTP/WS、VR bridge 的头显 WebSocket、以及遥操的两条 zenoh 链路。
它们各自有默认值, 而其中两个默认值曾经撞在一起 —— daemon 默认 8765,
`litearm-vr-bridge` 默认也监听 8765 (`issue #334`)。谁先起谁占住, 另一个要么
起不来, 要么悄悄换端口 (页面 origin 一变, localStorage 里的东西就"消失"了)。

所以默认端口的**唯一**来源在这里:

* daemon HTTP/WS 默认 :data:`DEFAULT_HTTP_PORT` (49321, 与 VR Studio 同值),
  被占用时向后找空位;
* VR bridge 头显 WebSocket 默认 :data:`BRIDGE_DEFAULT_PORT` (8765) —— 它由桥的
  配置显式给出, daemon 只是**登记**并避开它, 不再拿它做 HTTP 默认;
* 同构遥操 zenoh 端点的默认值 :data:`TELEOP_ARM_PORT` / :data:`TELEOP_GRIPPER_PORT`
  (17447 / 17448, 与 `litearm-teleop-isomorphic` 一致), 用前必须登记并检查可用。

`PortRegistry` 本身不绑定任何端口 (除了 `port_available` 的探测), 只拒绝两件事:
两个角色登记同一个端口, 或明确要求检查时端口已被占用。
"""
from __future__ import annotations

import socket
import threading
from typing import Dict, Optional

#: daemon 的 HTTP/WS 默认端口。⚠ **不能回到 8765**: 那是 VR bridge 的默认端口。
DEFAULT_HTTP_PORT = 49321

#: `pick_free_http_port` 从 `start` 起最多试几个端口。复用探测
#: (`instance.find_running`) **必须扫同一个范围**。
HTTP_PORT_TRIES = 50

#: VR bridge 头显那条 WebSocket 的默认端口 (与 `litearm-vr-bridge` 一致)。
BRIDGE_DEFAULT_PORT = 8765

#: 同构遥操 zenoh 链路的默认端口 (与 `litearm-teleop-isomorphic` 一致)。
TELEOP_ARM_PORT = 17447
TELEOP_GRIPPER_PORT = 17448

ROLE_HTTP = "http"
ROLE_BRIDGE = "bridge"
ROLE_TELEOP_ARM = "teleop.arm"
ROLE_TELEOP_GRIPPER = "teleop.gripper"


class PortConflict(ValueError):
    """两个角色要同一个端口 —— 在任何人 bind 之前就拒绝。"""

    def __init__(self, port: int, role: str, holder: str) -> None:
        super().__init__(f"端口 {port} 已分配给 {holder}, 不能再给 {role}")
        self.port = int(port)
        self.role = role
        self.holder = holder


class PortUnavailable(OSError):
    """端口当前不可用 (已被别的进程监听或无法绑定)。"""

    def __init__(self, host: str, port: int) -> None:
        super().__init__(f"{host}:{port} 不可用")
        self.host = host
        self.port = int(port)


def port_available(host: str, port: int) -> bool:
    """这个 TCP 端口现在能不能绑定 —— 用来检查外部进程是否已经占着它。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind((host, int(port)))
        except OSError:
            return False
        return True


def pick_free_port(host: str = "127.0.0.1", start: int = DEFAULT_HTTP_PORT,
                   tries: int = HTTP_PORT_TRIES) -> int:
    """从 `start` 起找一个能绑的端口 —— 被占用就 +1, 逐个试。找不到抛 `OSError`。

    ⚠ 这里是**先探测再交给 uvicorn**, 中间有一个极小的竞态窗口 (探到空 → 别人抢走)。
    可接受: 真撞上时 uvicorn 会自己报 `address already in use`, 而我们相对于"直接在
    端口冲突时崩掉"已经好了一大截 (计划要求: 被占用就自动换一个并打印实际端口)。
    """
    for port in range(int(start), int(start) + int(tries)):
        if port_available(host, port):
            return port
    raise OSError(f"{host}:{start}..{start + tries - 1} 都不可用")


class PortRegistry:
    """端口登记表 —— 角色名 → 端口号; 同一端口不许登记给两个角色。"""

    def __init__(self, host: str = "127.0.0.1") -> None:
        self.host = host
        self._lock = threading.RLock()
        self._ports: Dict[str, int] = {}

    def register(self, role: str, port: int, *, check: bool = False) -> int:
        """登记 `role` 用 `port`。`check=True` 时顺手确认端口此刻空闲。"""
        value = int(port)
        with self._lock:
            for other, taken in self._ports.items():
                if other != role and taken == value:
                    raise PortConflict(value, role, other)
            if check and not port_available(self.host, value):
                raise PortUnavailable(self.host, value)
            self._ports[role] = value
            return value

    def get(self, role: str) -> Optional[int]:
        with self._lock:
            return self._ports.get(role)

    def available(self, role: str) -> bool:
        port = self.get(role)
        return port is not None and port_available(self.host, port)

    def check(self, role: str) -> int:
        """确认 `role` 登记的端口现在可用, 返回端口号; 不可用抛 `PortUnavailable`。"""
        with self._lock:
            port = self._ports.get(role)
        if port is None:
            raise KeyError(role)
        if not port_available(self.host, port):
            raise PortUnavailable(self.host, port)
        return port

    def snapshot(self) -> Dict[str, int]:
        with self._lock:
            return dict(self._ports)

    @classmethod
    def default(cls, host: str = "127.0.0.1", *,
                bridge_port: Optional[int] = None,
                teleop_arm_port: Optional[int] = None,
                teleop_gripper_port: Optional[int] = None) -> "PortRegistry":
        """带桥与遥操端口的登记表 (HTTP 端口由启动路径登记)。

        三个端口都可以由启动参数**显式**给出 (`--bridge-port` 等); 缺省才落到
        这里的默认值 —— 桥的端口不再依赖"碰巧没人用 8765"。
        """
        registry = cls(host)
        registry.register(ROLE_BRIDGE,
                          BRIDGE_DEFAULT_PORT if bridge_port is None else int(bridge_port))
        registry.register(ROLE_TELEOP_ARM,
                          TELEOP_ARM_PORT if teleop_arm_port is None else int(teleop_arm_port))
        registry.register(ROLE_TELEOP_GRIPPER,
                          TELEOP_GRIPPER_PORT if teleop_gripper_port is None
                          else int(teleop_gripper_port))
        return registry
