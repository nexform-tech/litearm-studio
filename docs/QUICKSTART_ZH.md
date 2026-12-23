---
title: "LiteArm"
subtitle: "快速上手指南"
title-meta: "LiteArm 快速上手指南"
author: "NEXFORM 新元体"
version: "v2.1"
date: "2026 年 10 月 6 日"
---

# LiteArm 快速上手指南

## 1. 系统架构与环境要求

LiteArm Studio 是「本地 Python 程序 + 浏览器界面」：程序独占到机械臂的 USB 串口，界面由该程序托管，并通过本机回环上的 WebSocket 与它通信。**没有 server，也没有要填的 IP。**

```
浏览器窗口 (React UI，由本地程序托管)
   │  HTTP  → 静态资源、/api/health
   │  WS    → 状态推送(下行) / 命令(上行)
   ▼
litearm-studio-daemon  (Python，只监听 127.0.0.1)
   ▼
litearm-python  ──USB CDC (1d50:606f @921600)──>  STM32  ──CAN──>  电机
```

### 环境要求

- 控制主机：Linux 或 Windows，有一个空闲 USB 口；Python 3.10+
- 可选夹爪：仅 Linux，SDK 依赖 SocketCAN；Windows 版没有夹爪。见 [INSTALL_ZH.md](INSTALL_ZH.md) § 6 与 [USER_MANUAL_ZH.md](USER_MANUAL_ZH.md) §3.7。
- 机械臂控制器已上电并通过 USB 连接（USB CDC，VID:PID `1d50:606f`）
- 只有自己构建界面时才需要 Node.js 20+ 与 pnpm

---

## 2. 安装

有两条路。只想运行发布版，就下载单文件可执行程序并照着 [INSTALL_ZH.md](INSTALL_ZH.md) 做 —— 不需要
Python、不需要 pnpm、也不需要克隆仓库。下面的命令是源码构建，开发时才需要。

两个 SDK 都不在 PyPI 上 —— 它们是本仓 `sdk/` 下的 git submodule，版本由 tag 钉住 ——
所以把 submodule 一起克隆下来，再一条命令装好：

```bash
git clone --recurse-submodules https://github.com/nexform-tech/litearm-studio.git
cd litearm-studio

make sdk                           # 取回并安装钉住版本的 SDK submodule
pip install -e "daemon[test,ui]"
sudo apt install python3-gi gir1.2-webkit2-4.1   # 仅 Linux：窗口的渲染内核
```

`ui` 这个 extra 就是 `pywebview`，窗口本身。Linux 上它还需要一个渲染内核，小的那个是系统的 WebKitGTK（`python3-gi` + `gir1.2-webkit2-4.1`）。**不要**顺手换成 `daemon[ui-qt]`：它自带一个 Chromium，会把 `.deb` 从约 28 MB 撑到约 250 MB。只有当你永远用 `--no-open` 无界面运行时才可以把窗口整个省掉；没有渲染内核时程序会直接报错退出，而不是开一个窗口。

构建本地程序要托管的界面（`dist/` 已存在可跳过）：

```bash
pnpm install && pnpm build
```

首次构建会先从
[litearm-description](https://github.com/nexform-tech/litearm-description) 下载机器人模型
（约 60 MiB、十个文件、国内网络约 30 秒）—— 它不在本仓，`pnpm build` 在编译任何东西之前
先取它，再减面成 3D 面板实际加载的约 6 MiB 预览。之后的构建复用两者，只在检查上游有没有
更新时联网。**这一步失败时坏的是 3D 面板**，见本文末尾的常见问题。

---

## 3. 启动

```bash
# 离线：用 SDK 的假传输跑完整会话，不需要任何硬件
litearm-studio-daemon --fake

# 真机：自动发现 USB CDC 设备
litearm-studio-daemon

# 指定串口 / 端口 / 不自动开窗口
litearm-studio-daemon --port /dev/ttyACM1 --http-port 9000 --no-open
```

启动后会打印实际监听的地址（默认 `http://127.0.0.1:49321/`；被占用会自动换并打印新端口），并打开**自己的嵌入式应用窗口**——机器上不需要装任何浏览器。关掉那个窗口就是退出程序。

| | |
| --- | --- |
| 控制台 | `http://127.0.0.1:<port>/` |
| WebSocket | `ws://127.0.0.1:<port>/ws` |
| 健康检查 | `http://127.0.0.1:<port>/api/health` |

> [!IMPORTANT]
> 本地程序**只监听 `127.0.0.1`**，没有开给局域网的开关 —— 一个能驱动机械臂的接口不该被发布出去。

---

## 4. 首次冒烟验证

### 第 1 步 —— 激活

新机械臂首次使用前必须激活，否则「使能」无效。请确认电脑已联网、机械臂已连接，然后：

1. 进入「设置」页面，点击「授权激活」；页面显示「已激活」即可跳过本步；
2. 页面显示「未激活」时，填写表单。姓名、电话、单位、邮箱、所在地区为必填，其余选填；
3. 勾选《激活注册信息同意书》；
4. 机械臂若处于使能状态，先在控制栏点击「失能」，并扶稳机械臂——失能后它会因自重下垂；
5. 点击「提交并激活」，等待几秒钟。

页面显示「已激活」即成功，此时可以正常使能。提示「没有这台机器的凭据」时，点击「复制」，将机器编号发送给供应商。其他提示见用户手册 §1.4。

### 第 2 步 —— 连接与使能

1. 打开控制台（本地程序会替你打开）。
2. 顶栏显示连接状态；连上后会显示本次解析到的 **端口名 · 固件版本**。若会话未建立，点 **连接**。
3. 确认 3D 模型正常渲染，J1–J7 有实时读数。
4. 点击控制栏上的 **使能** 开关。

### 第 3 步 —— 验证运动

> [!WARNING]
> 使能或下发运动前，请清空机械臂工作范围，确保没有人员与障碍物。**STOP** 会下发急停，且在运动过程中依然可达。

1. **点动**：选中 J1，速度设 10–20 %，用滑条轻微点动，确认动作平滑。
2. **回零**：点击回零位，执行低速同步回零，所有关节同一拍到达。
3. **STOP**：按一次，确认机械臂立刻降能量。

### 第 4 步 —— 遥测

打开「遥测」页：机械臂连接后会自动创建会话、在本机记录采样，**导出 CSV** 可把选中会话写盘。

---

## 5. 常见问题

### 启动报找不到 `litearm` 模块

`litearm-python` 不在 PyPI 上，它是本仓的 submodule：跑 `make sdk`（或
`git submodule update --init --recursive && pip install ./sdk/litearm-python`）即可。

### 提示「未发现 STM32 CDC 设备」

- 检查 USB 线缆与控制器供电。
- 确认设备以 VID:PID `1d50:606f` 枚举。
- 若它出现在别的设备路径下，显式指定：`litearm-studio-daemon --port /dev/ttyACM1`。
- Linux 下确认当前用户有权限打开串口设备（`dialout` 组）。

### 3D 面板只有地面，没有机械臂

模型没取回来。`pnpm build` 会先从 GitHub 下载它（约 60 MiB），再派生出面板实际加载的
约 6 MiB 减面预览，失败时以 `[description] error: …` 中止 —— 所以通常是构建失败，而不是
构建出一个没有臂的界面。仍然看到空面板时：

- 跑一次 `make description` 再重新构建，它会打印取了什么、从哪儿取的；
- 在连不上 GitHub 的代理或内网里，把 `LITEARM_DESCRIPTION_BASE_URL`（文件）与
  `LITEARM_DESCRIPTION_GIT_URL`（tag 列表）指向镜像，或把有网的机器上的
  `.cache/description/` 拷过来；
- `pnpm exec vitest run src/description.model.test.ts` 会指出磁盘上那份模型哪里不对。

面板只画出地面与底座坐标轴、**没有臂**，也正是"模型的 link 名变了"的样子（issue #150）
—— 上面那条守卫测试就是为了在发布之前拦住它。

### 点「使能」没有反应

这台机械臂还没有激活。去「设置 → 授权激活」，按 §4 第 1 步完成激活。在此之前，除了使能，其他操作都不受影响。

### 界面能打开但一直没有状态

- 访问 `http://127.0.0.1:<port>/api/health`，`connected` 必须为 `true`。
- 若 `conn.status` 是 `error`，`conn.error` 字段就是原因（设备不存在、固件不匹配、链路故障）。

### 默认端口被占用

本地程序会自动往后找空闲端口并打印，请以打印出的地址为准，不要假定是默认端口 49321。

### 关掉窗口就是退出程序

这是刻意设计：窗口属于这个程序，关掉它就会结束会话、释放串口。程序**不会**在退出时主动失能——机械臂保持退出时的状态；要掉力矩，请在关窗前按「失能」或「STOP」。**刷新页面不会退出**，只有关窗口才会。

再次启动就是一个干净的会话。如果确实还有实例在跑（旧版本，或者图标被点了两次），再次启动**会把那个实例的窗口抬到前面**，而不是另起第二个程序。

### 窗口说串口打不开，可机械臂明明是连着的

握着机械臂的那个程序还在跑，而你又起了第二个——因为你在启动时点名了某种会话（`--port`、`--fake`、`--can-channel` 等）。用 `http://127.0.0.1:49321/api/health` 确认在跑的那个，关掉第二个窗口，去掉这些选项重新启动即可接上已经在跑的会话。
