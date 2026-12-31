# LiteArm Studio

[English](README.md) | **简体中文**

**LiteArm Studio** 是 LiteArm 七自由度协作机械臂的操作上位机。它是「本地 Python 程序 + 浏览器界面」：**只有本地程序碰硬件**，界面通过 `127.0.0.1` 上的 WebSocket 与它通信。

---

## 架构

```
浏览器窗口 (React UI)
   │  HTTP  → 静态资源、/api/health
   │  WS    → 状态推送(下行) / 命令(上行)
   ▼
litearm-studio-daemon  (Python, 只监听本机, `daemon/`)
   ▼
litearm-python  ──USB CDC (1d50:606f)──>  STM32  ──CAN──>  电机
```

- **本地程序独占机械臂**：自动发现 USB CDC 设备（或 `--port` 指定），以 50 Hz 从 SDK 的缓存帧推送归一化状态；所有 SDK 调用跑在同一条单线程执行器上。急停与失能走**另一条**通道，运动在途时依然可达。
- **本地程序同时拥有窗口**：提供静态资源，并用**嵌入式窗口**（`pywebview`）显示。所以只有一个进程，也不需要机器上装任何浏览器。**关掉窗口就是退出程序**——串口释放，但**不主动失能**：机械臂保持退出时的状态，要掉力矩请在关窗前按「失能」或「STOP」；刷新页面则不会退出。
- **只监听 `127.0.0.1`**：换地址只能改代码 —— 把一个能驱动机械臂的接口暴露到局域网是安全事故，不是配置项。

---

## 核心特性

- **单臂运动控制**
  - 基于真实 URDF 模型的 3D 数字孪生与坐标系可视化；
  - J1–J7 关节滑条，量程取自控制器自己的软限位（`get_joint_params`），支持实时下发与批量暂存下发；
  - 笛卡尔空间点动（基座/工具坐标系）与目标位姿直线运动（`movel`）；
  - 就绪姿态、固件低速度回零、零重力拖动示教、使能/失能、清除故障；
  - 高优先级 **STOP**（急停），运动过程中依然可达。
- **日志**（`/log` 页）
  - 守护进程的每一个判断都留下结构化记录：连接、重连、每条命令的调用与参数与结果、激活、固件升级各相位、夹爪提示；
  - 每台守护进程一份 JSONL 文件，按体积轮转，字段名照 OpenTelemetry —— `jq` / Loki / Fluent Bit / OTel Collector 都能直接读，不需要转换层；它**不随浏览器 origin 走**，所以换端口也不会丢（见 [issue #80](https://github.com/nexform-tech/litearm-studio/issues/80)）；
  - 页面上是实时视图（级别 / 类别 / 文本过滤、展开原始字段与异常栈、导出 JSONL），历史经 `/api/logs` 从 daemon 的文件回读 —— 刷新页面之后更早的记录仍在。
- **遥测**
  - 20 Hz 全轴采样（角度、角速度、力矩、驱动温度、驱动错误码），记录在浏览器侧，保留上限可配并支持导出 CSV；
  - 守护进程侧同时按 1 Hz 把状态写成 `kind: "sample"` 记录，于是某次会话的数值与它的事件在同一份文件里。
- **VR 遥操**（`/vr` 页）—— 镜像整条 VR 链路（头显 → `litearm-vr-bridge` → IK 遥操 → 跟随服务 → 机械臂），按列区分职责：左列是状态（VR 链路概要与「链路详情」弹窗，以及一张合在一起的关节状态卡：每个电机一行显示关节角、当前力矩与本次峰值，温度悬停可看），中列只有 3D 预览，右列是操作（通栏急停、开始 / 停止、夹爪卡片与臂映射）；顶栏显示整体 VR 状态、当前控制方与链路配置入口。守护进程经 zenoh 与桥通信，启动时拉起已安装的桥、退出时只停本次自己拉起的那一份；`--no-vr` 关掉 VR 通道，`--no-bridge` 不管桥，`--keep-bridge` 退出时保留桥。桥可用时机械臂串口与桥上报的夹爪 CAN 口归桥：手动「连接」会被拒并显示当前持有者，需要操作员显式点「接管」（先停止 VR 遥操并释放桥的进程）；桥不可用时回退到普通 USB 自动发现。配置了夹爪时，桥把 `gripper_server` 与 follow / teleop 一起托管：随开始遥操拉起，并确认夹爪真的使能（未使能时补投一次张开目标）；VR 页的夹爪卡片显示服务状态并提供重试，交棒回手动夹爪时由桥的 `process.stop` 一并停掉再释放 CAN 租约。夹爪开合仍由头显扳机经 `effector` → `gripper_server` 控制，手动夹爪操作留在「夹爪」页并受同一套租约约束。
- **同构主从遥操**（`/teleop` 页）—— 把参考实现 `litearm-teleop-isomorphic` 的主/从 worker 作为受管子进程运行。页面按列区分：左列是状态（紧凑的主从链路卡、把主/从臂与主/从夹爪合在一起的设备状态卡——带派生健康告警：故障、从端未匹配、帧龄过高、watchdog 超时、rejects、夹爪 watchdog 持位/限力保持/不匹配——与健康/告警徽标，空闲或断开侧折叠为紧凑行——以及底部的最近日志卡：显示与日志页同一份结构化日志中类别 `teleop` 的最近记录，最新在前，标题栏的「查看更多」链接跳转到 `/log?kind=teleop`），中列只有实时 3D 机械臂预览（复用控制页单臂预览，可切换主臂/从臂，默认从臂，姿态取自 `teleop_state` 的 `q`，带数据源徽标）并占满整列，右列是操作（顶部通栏急停，其下**机械臂遥操**卡片含主/从臂串口选择与刷新、对端地址、链路 ID、启动/停止与冲突时的「接管」；**夹爪遥操**卡片含主/从夹爪 CAN 通道、对端地址、夹爪 ID、从端力矩上限、启动时对齐、启动/停止；模拟下操作卡只留一行紧凑提示）；顶栏显示整体状态、当前控制方（遥操 / 其它持有者 / 空闲）与时钟。启动时申请所选设备的独占租约；显式「接管」只从当前持有者有序交棒、不启动 worker（卡片显示「已接管 · 未启动」，启动由「启动」显式触发，停止会释放租约）；首次打开且恰好检测到两台臂、尚无保存配置时会自动预填主/从端口。**停止** 用 `movej` 持位；统一**急停**会停止机械臂与夹爪遥操、使所有轴失能、结束会话并释放租约，遥操持有机械臂或夹爪时 Studio 全局 STOP 也走同构急停。`--fake` 下可跑离线的回环主从会话（模拟机械臂与夹爪）。参考实现与它私有的 SDK 副本 vendored 在 `daemon/src/litearm_studio_daemon/teleop/`（见 `VENDORED.md`），升级时按该文档更新提交并复制同一批文件。
- **LiteGrip 夹爪**（仅 Linux）—— 使能、张开、闭合、夹取与释放，实时显示位置、夹持力、力矩与温度，并在「夹爪」页提供标定检查。Windows 版的该面板保持原位并置灰标注；其 SDK 依赖 Linux SocketCAN。
- **设置与激活** —— 末端负载、安装方向（正装 / 倒装 / 侧装 ±x / ±y，落成基座系重力向量下发固件）、逐关节增益与软限位、固件自检、USB DFU 固件升级，以及一次性的机械臂激活。
- **国际化** —— 简体中文 / English。
- **应用内更新** —— 启动时（以及设置 → 关于与更新）读取发布清单；有新版本时下载、校验 SHA-256 并重启进入新版本。便携版通过 helper 进程自我替换，新进程在报告健康前退出时会自动回滚；`.deb` 通过 `pkexec apt-get` 安装。机械臂使能或夹爪夹着物体时，顶栏与设置页都会先要求确认；发布可以强制最低版本。清单签名（RSA/SHA-256，注入发布公钥后启用）已实现；Authenticode 与自建镜像仍依赖外部资源（见 [docs/OTA.zh-CN.md](docs/OTA.zh-CN.md) §5）。

### 本版不做

轨迹拖拽示教与回放、灵巧手面板、逐关节阻抗与保持模式（见 [docs/REFACTOR_PLAN.md](docs/REFACTOR_PLAN.md) §5–6）。「设置」页暴露的内容（负载、增益、限位、自检、夹爪总线、授权激活、固件升级、应用内更新）**都已接线**到本地程序。清单签名与便携版自动回滚已实现；Authenticode 与自建镜像仍属外部工作。见 [docs/OTA.zh-CN.md](docs/OTA.zh-CN.md) §5。

---

## 快速开始

### 1. 环境准备

- **Node.js** `v20.0.0`+ 与 **pnpm**（`corepack enable` 或 `npm install -g pnpm`）。
  `corepack` 是随 Node 一起装的，所以先装 Node 本身 —— 用
  [nvm](https://github.com/nvm-sh/nvm) 或 NodeSource 的仓库装，装完 `node -v` 打出 `v20.`
  以上再执行 `corepack enable`。
- **Python** 3.10+（运行本地程序）
- **首次构建需要网络**。机器人模型（URDF + 网格，上游约 60 MiB）不在本仓：`pnpm dev` /
  `pnpm build` / `pnpm test` 会先从
  [litearm-description](https://github.com/nexform-tech/litearm-description) 取到
  `.cache/description/`，再派生出约 6 MiB 的减面预览写入 `public/description/`，
  之后两者都复用。钉版本的方式与离线办法见
  [机器人模型](#机器人模型)。
- **SDK 与工具库**（`litearm-python`、`litegrip-python`、`litearm-tool-trajectory`、
  `litearm-auto-zero`、`litearm-hand-eye-calibration`）
  ——**不在 PyPI 上**：它们以 git submodule 的形式随本仓（`sdk/`）发布，版本由 tag 钉住。
  `make sdk` 一次取回并安装，不需要手工 clone。`litearm-tool-trajectory` 是守护进程的
  示教轨迹引擎（录制、回放与轨迹模型）；`litearm-hand-eye-calibration` 提供离线手眼
  标定流程。

- **`litegrip`（LiteGrip 夹爪 SDK）—— 仅 Linux**，就是上面那些 submodule 里的
  `sdk/litegrip-python`，所以 `make sdk` 一次装完就够了 —— 装的正是钉住的那个版本
  （`git submodule status` 打印它），也是守护进程与设置页对着写的那一版。运行本身不强制
  要它：Linux 上没装，守护进程照常启动，只是不提供夹爪。但**测试要** —— 不装它，文末
  「常用命令」表里的 `python -m pytest daemon/tests -q` 会在收集阶段直接中断
  （`ModuleNotFoundError: No module named 'litegrip'`），一个用例都跑不了。细节见
  [本地程序说明](daemon/README.md)。

**别和同名的旧产品搞混**：`dpkg -l` 里若有 `lite-arm-studio`（描述里写着「Tauri 桌面端」），
那是旧产品，界面与行为都跟本程序无关。本程序是「本地 Python 程序 + 浏览器界面」，
命令行入口是 `litearm-studio-daemon`。

### 2. 跑起完整应用

```bash
cd litearm-studio
make sdk                           # 取回并安装钉住版本的 SDK submodule
pip install -e "daemon[test]"     # 装 fastapi/uvicorn，并提供 litearm-studio-daemon 入口
pnpm install && pnpm build         # 构建本地程序要托管的界面

litearm-studio-daemon --fake       # 离线：用 SDK 的假传输跑完整会话，不碰硬件
# litearm-studio-daemon --fake --fake-unactivated   # 不碰硬件，而且这台假设备**未激活**：
#                                                   # 「设置 → 授权激活」会显示注册表单
# litearm-studio-daemon            # 真机：自动发现 USB CDC 设备
# litearm-studio-daemon --port /dev/ttyACM1 --http-port 9000 --no-open
# litearm-studio-daemon --no-vr    # 不起 VR 通道、不管 VR 桥（合并前的行为）
```

VR 遥操需要本机已安装 `litearm-vr-bridge`（systemd 用户级单元 `litearm-vr-bridge`，
也可用 `--bridge-cmd` 指定启动命令）。

假设备默认是**已激活**的，所以授权面板只显示状态、不出表单。加上 `--fake-unactivated`
就能把未激活那条路整条走一遍：注册表单、激活注册信息同意书，以及按
「使能」时固件回的那句 `ERR{0x10,0x08}`。

启动后会打印实际监听的地址（默认 `http://127.0.0.1:49321/`，被占用会自动换端口）并打开窗口。

升级 SDK：切到 `sdk/<repo>` 里新版本的 tag，然后提交更新后的 submodule 指针即可 ——
`.gitmodules` 加这个指针是这些版本号唯一的落点，开发、CI、`.deb`、Windows 四条构建路径
都跟着它走。（机器人模型是另一个外部输入，钉法**不是** submodule，见下。）

### 机器人模型

3D 视口用的模型是别人仓库里的一个包：
[`nexform-tech/litearm-description`](https://github.com/nexform-tech/litearm-description)
(`SE/litearm_description`)。它**不入本仓**，从上游到实际出图的 3D 面板分两步：

1. `scripts/fetch-description.mjs` 把那十个文件取到 `.cache/description/` —— 上游原始字节，
   锁文件钉住并逐文件核对的就是这一份；
2. `scripts/build-description.mjs` 对网格做减面，把预览写进 `public/description/`
   （约 6.5 MiB / 137k 三角面，原始为 63 MiB / 1.31M）。URDF 与所有文件名保持不变，所以
   urdf-loader 和守护进程都不需要特殊处理。

每次 `pnpm dev` / `pnpm build` / `pnpm test` 之前两步都会跑；守护进程托管的 `dist/` 就是
从派生出的这份预览构建的。三种模式，谁在构建决定拿到哪种：

| | 取哪个版本 | 用在哪 |
| :--- | :--- | :--- |
| **track**（默认） | 上游最新的 tag；它一动就改写 `description.lock.json` | 本地开发、`pnpm test` —— 上游换了模型，下次构建就能看见 |
| **locked**（`LITEARM_DESCRIPTION_MODE=locked`） | 恰好是 `description.lock.json` 钉住的 ref，逐个核对哈希 | `make deb`、发布工作流、CI —— 同一棵树，同一个包 |
| **check**（`--check`、`make description-check`） | 只比较锁文件的 ref 与上游最新 tag；不下载、不写文件 | 每日巡检与发布前拦截 —— 锁落后时发不了版 |

`description.lock.json` 钉的是每个文件的 sha256 而不只是 tag，所以上游挪了 tag 也不会
悄悄换掉发布产物里的字节。track 模式把它改动之后，**记得提交这个文件** —— 发布构建装哪份
模型，只由它决定。每日巡检会在锁落后时自动开 issue；发布工作流在打 tag 之前跑同一个检查，
所以旧模型发不出去。这补上了 #226 留下的缺口：拉取模型是自动的，但锁文件仍要人提交，
必须有东西发现"没人提交"。

每次构建都会拿这些哈希核对缓存里的副本，约 1.5 秒。减面步骤也有缓存：第一次约 2.5 秒，
之后不到 0.1 秒。track 模式还会向上游要一次 tag 列表（一个小请求），没更新就不下载任何
东西；locked 模式在文件齐全时一条请求都不发。从没取过的机器首次要下约 60 MiB —— 十个
文件并行，国内网络约 30 秒。连不上 GitHub 时，把 `LITEARM_DESCRIPTION_BASE_URL`（文件）
与 `LITEARM_DESCRIPTION_GIT_URL`（tag 列表）指向镜像，或者在能连的地方跑一次
`make description` 再把 `.cache/description/` 拷过来。

```bash
make description                # 现在就去取最新 tag，更新锁文件，并派生预览
make description-locked         # 严格按锁文件取，核对哈希，并派生预览
make description-check          # 锁文件落后于上游最新 tag 时失败（不下载）
```

⚠ `public/description/` 在 track 与 locked 两种模式下都是派生出来的构建产物，不入 git（`.gitignore`），所以
别在里面手动"修"模型：下次构建就覆盖，而 `src/description.model.test.ts` 会在它与锁文件
对不上、与视口要驱动的 link / joint 名对不上，或者超出预览的三角面预算时判失败。钉住的
上游原始字节在 `.cache/description/`，同样不入 git。

**连接机械臂是由前端触发的**，本地程序自己不发起连接 —— 界面加载后经 WebSocket 发一帧
`{"t":"connect"}` 才去连。所以在 `pnpm build` 之前启动，它看起来一切正常，实际谁也没去连臂：

- `GET /` 是 **404**；
- `/api/health` 里 `"ui": null`、`"connected": false`；
- **不会**去连机械臂（不是超时，是根本没发起）；
- 日志里只有一行中文 INFO「没有静态目录 (前端未构建?) —— 只提供 /api/health 与 /ws」。

要单独起本地程序调试，先 `pnpm build`，或改用 §3 的前端开发服务器。

### 3. 只调前端

```bash
pnpm install
pnpm dev        # http://localhost:5173 —— 把 /ws 与 /api 代理到 127.0.0.1:49321
```

另开一个终端跑 `litearm-studio-daemon --fake --no-open` 即可。

### 4. 预打包产物

每个 release 都会附带 Linux（x86-64 与 arm64）的 `.deb` 安装包与单文件可执行程序、Windows 的
单文件可执行程序，以及一份列出全部校验和的 `SHA256SUMS`。它们把本地程序、`litearm` SDK 与构建好的
界面都打在里面，**目标机器不需要装 Python、不需要 pnpm、也不需要克隆仓库**。

Ubuntu 22.04+ / Debian 12+ 直接装 `.deb`：执行权限、串口访问与桌面图标都由它一次办好。arm64
机器（例如运行 JetPack 6 / Ubuntu 22.04 或更新版本的 Jetson Orin）请使用 `_arm64.deb`：把下面命令中的
`amd64` 换成 `arm64`。arm64 版的最低系统要求与 x86-64 版相同，同为 glibc 2.35；Ubuntu 20.04
（JetPack 5）版本过低。

```bash
cd ~/Downloads
# 换成你要装的 release 的 tag（去掉 v 前缀）。下面以 v0.17.4 为例，
# 最新 tag 见 https://github.com/nexform-tech/litearm-studio/releases
version=0.17.4
base="https://github.com/nexform-tech/litearm-studio/releases/download/v${version}"
curl -LO "$base/litearm-studio_${version}_amd64.deb"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS   # 输出 ...: OK
sudo apt install "./litearm-studio_${version}_amd64.deb"
litearm-studio --fake     # 离线，不碰硬件
```

`version` 是个**会过期的数字**：照抄一个旧值不会报错，`curl` 照样下得到那份旧构建，
装完才发现比最新版少了好几个版本的功能。装之前扫一眼 releases 页。

每个 release 的五种附件命名固定为 `litearm-studio_<版本>_amd64.deb`、
`litearm-studio_<版本>_arm64.deb`、`litearm-studio-<版本>-linux-amd64`、
`litearm-studio-<版本>-linux-arm64`、`litearm-studio-<版本>-windows-amd64.exe`，全部列在
`SHA256SUMS` 里。

其他发行版与 Windows 用单文件可执行程序：它下载后**没有执行权限**，先 `chmod +x`；Linux 版需要
glibc 2.35 及以上。arm64 机器请把下面命令中的 `linux-amd64` 换成 `linux-arm64`。

```bash
mkdir -p ~/Applications && cd ~/Applications
# $base 与 $version 沿用上面的赋值
curl -LO "$base/litearm-studio-${version}-linux-amd64"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS   # 输出 ...: OK
chmod +x "litearm-studio-${version}-linux-amd64"
./"litearm-studio-${version}-linux-amd64" --fake     # 离线，不碰硬件
./"litearm-studio-${version}-linux-amd64"            # 真机，自动发现 USB 设备
```

完整的环境要求、串口权限与首次激活步骤见 [docs/INSTALL_ZH.md](docs/INSTALL_ZH.md)。

发布附件由 `.github/workflows/release.yml` 的 `package` 与 `publish` job 产出；自己构建则先 `pnpm build`
再执行 `python packaging/build.py`。

Windows 可执行文件使用 `assets/litearm.ico` 作为图标。该文件已入库，正常构建不需要重新生成；
只有在品牌标识变化时才需要重建，并且始终以 `assets/icon-source.svg` 为准：

```bash
pnpm icon     # 重新渲染 assets/icon-png/*.png 并重写 assets/litearm.ico
```

不要把 `--icon` 指向仓库之外的文件：发布流程检出的是干净的工作区，未入库的图标会让
PyInstaller 悄悄退回它自带的默认图标。

---

## 文档

- **[安装说明](docs/INSTALL_ZH.md)** —— 发布附件分别是什么，以及在 Ubuntu / Windows 上怎么装。
- **[用户操作手册 (简体中文)](docs/USER_MANUAL_ZH.md)** —— 操作、设置、安全与故障排查。其中轨迹与末端执行器两节仍在描述已下线的 server 版，正在重写。
- **[User Manual (English)](docs/USER_MANUAL.md)** —— 同样情况。
- **[快速开始](docs/QUICKSTART_ZH.md)** / **[Quickstart](docs/QUICKSTART.md)**
- **[激活接口约定](docs/ACTIVATION_ZH.md)** / **[Activation contract](docs/ACTIVATION.md)** —— 激活功能在固件、本地程序与厂商签发工具之间的约定，改其中任何一个之前先读它。
- **[日志格式](docs/LOGS.md)** —— 记录 schema、文件位置、怎么读、以及**永远不会写进文件**的东西。回答"刚才到底发生了什么"时先看它。
- **[重构计划](docs/REFACTOR_PLAN.md)** —— 架构、接口契约与范围决策。
- **[OTA 方案](docs/OTA.zh-CN.md)** —— 更新清单、各平台安装路径与已实现的应用内更新流程。给维护者和评审者。
- **[本地程序说明](daemon/README.md)**

### 在文档中心

每个发布里的安装包也会同步到飞书上的 NEXFORM 文档中心，所以站点上的下载链接
始终指向最新一版。发版不需要额外的上传步骤：

1. 发布 release 时触发 `.github/workflows/notify-docs.yml`；它用
   `nexform-docs-dispatch` 这个 GitHub App 换取短期令牌，向
   [nexform-guide](https://github.com/nexform-tech/nexform-guide) 发送
   `docs-updated` 事件。
2. 那个仓库的 `files.yaml` 按文件名通配指向本仓库的 release 附件——
   `litearm-studio-*-windows-amd64.exe` 与 `litearm-studio_*_amd64.deb`——
   它的同步把最新的匹配项复制进 `files/`，只有字节变化时才提交。
3. 它的 `Publish` 流程比对飞书文件块与本地副本的 SHA-256，不同才重传，然后
   回读文档校验。

每天 03:00 UTC 还会跑一遍第 2 步，补上漏掉的事件。附件名就是契约：每次发版
保持上面的后缀，站点就会自动跟随；改了名字，`nexform-guide` 里的清单也要跟着改。

---

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `pnpm dev` | 启动 Vite 开发服务器（代理到本机 daemon） |
| `pnpm build` | 前端生产构建（输出 `dist/`，即 daemon 托管的内容） |
| `pnpm preview` | 本地预览生产构建产物 |
| `pnpm test` | 运行 Vitest 单元测试 |
| `pnpm lint` | 执行 oxlint 静态检查 |
| `pnpm exec tsc -b` | TypeScript 类型检查 |
| `make description` | 按上游最新 tag 取回机器人模型，并更新 `description.lock.json` |
| `make description-locked` | 严格按锁文件取回模型，并核对哈希 |
| `python -m pytest daemon/tests -q` | 本地程序单元测试（不需要硬件） |

**本机装了 ROS 2 时 `pytest` 会在收集阶段崩掉，与本仓库无关**：pytest 按 entry point
自动加载 `/opt/ros/...` 里的插件，其中 `launch` 需要未安装的 `lark`
（`ModuleNotFoundError: No module named 'lark'`）。venv 拦不住它 —— `PYTHONPATH` 的优先级
高于 venv 的 `site-packages`。加下面任一个即可：

```bash
PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -m pytest daemon/tests -q
env -u PYTHONPATH python -m pytest daemon/tests -q
```

`-p no:launch_testing` **不够**：`launch_ros` 那个入口照样会被加载。
