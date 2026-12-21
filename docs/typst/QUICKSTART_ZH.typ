// LiteArm 快速上手指南 —— Typst 排版版本
// 源文档: docs/QUICKSTART_ZH.md
//
// 编译命令（在 docs/typst 目录下执行）:
//   typst compile --root ../.. QUICKSTART_ZH.typ ../dist/LiteArm_Quickstart_ZH_typst.pdf
//
// 参考字体: Lato / Noto Serif CJK SC / Noto Sans CJK SC / JetBrains Mono

#set document(
  title: "LiteArm 快速上手指南",
  author: "NEXFORM ROBOTICS",
)

// ---------- 基础排版 ----------

#set page(
  paper: "a4",
  margin: (top: 2.4cm, bottom: 2.2cm, x: 2.2cm),
  numbering: "I",
  header: align(center)[
    #text(size: 9pt, fill: rgb("#8A8F98"))[LiteArm 快速上手指南]
    #line(length: 100%, stroke: 0.5pt + rgb("#E2E8F0"))
    #v(0.35cm)
  ],
  footer: context {
    align(center)[
      #v(0.25cm)
      #text(size: 9pt)[#counter(page).display()]
    ]
  },
)

#set text(
  font: ("Lato", "Noto Serif CJK SC", "DejaVu Sans"),
  lang: "zh",
  region: "cn",
  size: 10.5pt,
)
#set par(justify: true, leading: 0.56em, spacing: 0.75em)
#show heading: set text(font: ("Lato", "Noto Sans CJK SC"), weight: 700)
#show heading: set block(above: 1.1em, below: 0.55em)
#show heading.where(level: 1): set text(size: 17pt)
#show heading.where(level: 2): set text(size: 13.5pt)
#show heading.where(level: 3): set text(size: 11.5pt)
#show heading.where(level: 4): set text(size: 10.8pt)

#let chapter-number(..nums) = {
  let arr = nums.pos()
  if arr.len() == 1 {
    str(arr.at(0)) + "."
  } else {
    arr.map(str).join(".")
  }
}
#set heading(numbering: chapter-number)

// 一级标题居中
#show heading.where(level: 1): it => align(center, it)

// ---------- 表格与代码块样式 ----------

#set table(
  inset: 8pt,
  stroke: 0.6pt + rgb("#DADEE5"),
  fill: (x, y) => if y == 0 { rgb("#F2F4F8") } else { none },
)
#show raw: set text(
  font: ("JetBrains Mono", "Noto Sans CJK SC"),
  size: 0.85em,
)
#show raw.where(block: false): box.with(
  fill: rgb("#F1F5F9"),
  inset: (x: 3pt, y: 1pt),
  outset: (y: 1pt),
  radius: 3pt,
)
#show raw.where(block: true): block.with(
  fill: rgb("#F8FAFC"),
  stroke: 0.6pt + rgb("#E2E8F0"),
  inset: (x: 10pt, y: 8pt),
  radius: 4pt,
  breakable: true,
)

// ---------- 提示框 ----------

#let callout(title, color, body) = block(
  fill: color.lighten(86%),
  stroke: (
    left: (paint: color, thickness: 3.5pt),
    top: (paint: color.lighten(45%), thickness: 0.6pt),
    right: (paint: color.lighten(45%), thickness: 0.6pt),
    bottom: (paint: color.lighten(45%), thickness: 0.6pt),
  ),
  radius: 4pt,
  inset: (x: 12pt, y: 9pt),
  above: 0.85em,
  below: 0.85em,
)[
  #text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 10pt,
    weight: "bold",
    fill: color,
  )[#title]
  #v(3pt)
  #body
]

#let note-box(body) = callout("注意", rgb("#2563EB"), body)
#let warning-box(body) = callout("警告", rgb("#D97706"), body)

#let quote-box(color, body) = block(
  fill: color.lighten(90%),
  stroke: (left: (paint: color, thickness: 3pt)),
  radius: 3pt,
  inset: (x: 12pt, y: 8pt),
  above: 0.6em,
  below: 0.6em,
)[#body]

// ============================================================
// 封面
// ============================================================

#page(header: none, footer: none, numbering: none)[

#align(center, image("../pdf-config/logo.png", height: 1.4cm))
#v(0.4cm)
#align(
  center,
  text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 13pt,
    weight: "bold",
  )[NEXFORM ROBOTICS],
)

#v(1.1cm)

#align(
  center,
  text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 26pt,
    weight: "bold",
  )[LiteArm],
)
#v(0.4cm)
#align(
  center,
  text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 20pt,
    weight: "bold",
  )[快速上手指南],
)

#v(0.7cm)

#align(center, image("../images/litearm.png", height: 10.2cm))

#v(1fr)

#align(
  center,
  text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 13pt,
    weight: "bold",
  )[NEXFORM ROBOTICS],
)
#v(0.3cm)
#align(
  center,
  text(
    font: ("Lato", "Noto Sans CJK SC"),
    size: 10.5pt,
  )[版本：V1.0 #h(1.2em) 日期：2026 年 9 月],
)
] 

// ============================================================
// 版本修订记录
// ============================================================

#heading(level: 1, numbering: none, outlined: false)[版本修订记录]

#table(
  columns: (1fr, 1.3fr, 3.5fr),
  align: (center, center, start),
  [*版本号*], [*变更日期*], [*变更说明*],
  [V1.0], [2026.09.07], [LiteArm 快速上手指南初版发布],
)

// ============================================================
// 目录
// ============================================================

#pagebreak()

#outline(title: [目录], depth: 3)

// 正文阿拉伯页码从 1 开始
#set page(numbering: "1")
#counter(page).update(1)
#pagebreak()

// ============================================================
// 安全须知
// ============================================================

#heading(level: 1, numbering: none)[安全须知]

在安装、配置或使用 LiteArm 机械臂之前，请务必仔细阅读本手册及相关配套文档。为保障人员人身安全及设备正常运行，请严格遵守以下安全准则：

+ *电气与供电规范*：请确保机械臂使用原装配备的电源适配器与通信调试线缆。工作输入电压为直流 *24V \~ 48V*，请勿使用破损的电源线、插头或松脱的电源插座。
+ *结构安装与环境*：机械臂底座必须通过高强度螺栓牢固固定在平整刚性基座或台架上。安装表面需能承受机械臂全速运动时的倾覆力矩。
+ *运动防撞与安全区域*：机械臂工作半径范围内严禁站立人员或堆放障碍物。在进行任何通电动作测试前，请务必确认运动包络空间净空。
+ *温升与过热保护*：长时间大负载或高速往复运行可能导致电机模组温度升高。若电机温度异常，内置热保护会自动降额或停机，此时应停止运行并静置冷却。
+ *专业操作与严禁私拆*：本设备仅限经过机器人安全操作培训的工程人员使用。机械臂内部集成了精密谐波减速机构、编码器与驱动电路，严禁私自拆解外壳或关节，私拆将失去质保权益。
+ *紧急停止响应*：调试与运行期间，操作人员需随时保持在上位机图形界面「STOP」软急停按钮或物理急停开关可触达范围，出现轨迹异常时应第一时间切断使能。

#pagebreak()

// ============================================================
// 1. 产品介绍
// ============================================================

= 产品介绍

LiteArm 是由 *NEXFORM ROBOTICS* 针对具身智能、工业自动化、医疗协作及科研教学场景研发的高性能 *7 自由度轻量化仿生协作机械臂*。整机采用高度集成化的驱控一体伺服关节与轻质高刚性连杆设计，在保证高负载自重比的同时具备人臂般的灵巧避障与操作能力。

== 核心特性

+ *7 自由度冗余构型*：拥有超越常规 6 轴机械臂的零空间运动冗余，可在末端位姿保持不变的前提下灵活避让机身障碍物，极度适合狭窄空间作业。
+ *驱控一体伺服模组*：自研轻量化电机模组，内置高精度双绝对值编码器，实现高速高精度的力位闭环伺服控制。
+ *全开放多层软件生态*：配套提供跨平台图形化控制软件 *LiteArm Studio*、高性能 *Python SDK* 及 *ROS / ROS2* 开源驱动包。
+ *数字孪生实时反馈*：原生支持 3D 机械臂数字孪生渲染；固件 100 Hz 状态流，上位机以 50 Hz 推送到界面。

== 产品外观与结构

#align(center, image("../images/litearm.png", height: 6cm))

== 核心规格参数

#table(
  columns: (1.15fr, 1fr, 1.5fr),
  align: (start, center, start),
  [*性能指标*], [*参数规格*], [*备注说明*],
  [*产品型号*], [LiteArm-7D], [7 自由度协作型机械臂],
  [*自由度 (DOF)*], [7 自由度], [拟人化构型 (J1 \~ J7)],
  [*额定有效负载*], [1.5 kg], [峰值最大负载 3.0 kg],
  [*整机自重*], [约 2.8 kg], [高负载自重比轻量化设计],
  [*工作半径 (臂展)*], [650 mm], [末端法兰最大触及距离],
  [*重复定位精度*], [±0.15 mm], [经过精密标定补偿],
  [*工作电压*], [DC 24V \~ 48V], [推荐标准 24V / 10A 稳压供电],
  [*整机额定功率*], [150 W], [待机功耗约 15 W],
  [*通信接口*], [USB CDC (1d50:606f) / WebSocket], [USB 直连上位机；关节电机走臂内 CAN 总线],
  [*状态遥测频率*], [100 Hz（固件）/ 50 Hz（上位机）], [底层电机驱动环达 1 kHz],
  [*末端安装接口*], [标准快换机械法兰], [兼容各主流电动夹爪与快换夹具],
)

== 系统架构与通信拓扑

LiteArm Studio 是「本地程序 + 浏览器界面」：`litearm-studio-daemon` 独占到机械臂的 USB 串口，界面由它托管，两者通过本机回环上的 WebSocket 通信。**没有后端服务器，也没有需要填写的 IP。**

```text
浏览器窗口（React 界面，由本地程序托管）
   │ HTTP → 静态资源、/api/health
   │ WS   → 状态推送 / 命令
   ▼
litearm-studio-daemon（Python，只监听 127.0.0.1）
   ▼
litearm-python ──USB CDC（1d50:606f @921600）──> STM32 ──CAN──> 电机
```

#note-box[
  本地程序**只监听 `127.0.0.1`**，没有对外网或局域网开放的开关。
]

#line(length: 100%, stroke: 0.7pt + rgb("#DADEE5"))

// ============================================================
// 2. 安装与准备
// ============================================================

= 安装与准备

== 配件清单

在进行机械臂安装前，请仔细核对包装箱内的配件清单是否齐全：

#table(
  columns: (0.55fr, 1.9fr, 0.6fr, 1.8fr),
  align: (center, start, center, start),
  [*序号*], [*配件名称*], [*数量*], [*规格说明*],
  [1], [LiteArm 7自由度机械臂本体], [1 台], [出厂经过标定与全行程检验],
  [2], [USB 转 CAN 调试适配线], [1 根], [工业级隔离芯片，预制专用接插件],
  [3], [24V 工业电源适配器], [1 个], [输出 24V / 10A，带过流过压保护],
  [4], [AC 交流输入电源线], [1 根], [标准三脚国标插头],
  [5], [底座固定螺栓包], [1 套], [4 颗 M5 高强度内六角螺栓及垫片],
)

== 机械与电气安装

#heading(level: 3, numbering: none, outlined: false)[机械安装说明]

+ 将机械臂垂直放置于厚度不小于 10 mm 的平整金属台面或专用实验台上。
+ 对准底座安装法兰上的 4 个直径 5.5 mm 固定孔，使用配件包中的 M5 螺钉均匀对角拧紧，推荐锁紧力矩为 4.5 N·m。

#heading(level: 3, numbering: none, outlined: false)[电气接线与线序说明]

机械臂基座侧配备快速接插航空端子，引脚线序定义如下：

#table(
  columns: (0.9fr, 0.9fr, 0.8fr, 1.7fr),
  align: (center, center, center, start),
  [*线序 / 针脚*], [*信号名称*], [*线缆颜色*], [*功能说明*],
  [*1*], [CAN-H], [白色], [CAN 总线高差分信号 (1 Mbps)],
  [*2*], [CAN-L], [绿色], [CAN 总线低差分信号 (1 Mbps)],
  [*3*], [GND], [黑色], [直流供电负极 / 系统参考地],
  [*4*], [VCC], [红色], [直流供电正极输入 (DC 24V \~ 48V)],
)

#note-box[
  请务必在断电状态下插拔电源与 CAN 线缆，严禁带电热插拔主电源接口！
]

== 启动本地程序 (litearm-studio-daemon)

#heading(level: 3, numbering: none, outlined: false)[1. 启动]

```bash
# 离线：用 SDK 的假传输跑完整会话，不需要任何硬件
litearm-studio-daemon --fake

# 真机：自动发现 USB CDC 设备
litearm-studio-daemon

# 指定串口 / 端口 / 不自动开窗口
litearm-studio-daemon --port /dev/ttyACM1 --http-port 9000 --no-open
```

#quote-box(rgb("#2563EB"))[
  启动后会打印实际监听的地址（默认 `http://127.0.0.1:8765/`；被占用会自动往后找并打印新端口），并在检测到 Chromium 系浏览器时以应用窗口打开，否则退回普通标签页。请以打印出的地址为准。
]

#heading(level: 3, numbering: none, outlined: false)[2. 监听地址]

- *控制台*：`http://127.0.0.1:<端口>/`
- *WebSocket*：`ws://127.0.0.1:<端口>/ws`
- *健康检查*：`http://127.0.0.1:<端口>/api/health`

== 上位机安装 (LiteArm Studio)

#heading(level: 3, numbering: none, outlined: false)[Windows 系统]

+ 从发布页下载 `litearm-studio-<版本号>-windows-amd64.exe`，双击运行即可，没有安装向导。
+ 程序未做代码签名，首次运行 Windows 会提示"Windows 已保护你的电脑"，选择"更多信息"→"仍要运行"。
+ 校验下载：`certutil -hashfile litearm-studio-<版本号>-windows-amd64.exe SHA256`，与同目录的 `.sha256` 比对。

#heading(level: 3, numbering: none, outlined: false)[Linux / Ubuntu 系统]

```bash
# arm64 设备（如 Jetson Orin）把文件名里的 amd64 换成 arm64 即可
# 方式一：Ubuntu / Debian 安装包（推荐；需要 Ubuntu 22.04+ / Debian 12+）
mkdir -p ~/Downloads && cd ~/Downloads
version=0.12.0
base="https://github.com/nexform-tech/litearm-studio/releases/download/v${version}"
curl -LO "$base/litearm-studio_${version}_amd64.deb"
curl -LO "$base/litearm-studio_${version}_amd64.deb.sha256"
sha256sum -c "litearm-studio_${version}_amd64.deb.sha256"   # 应输出 OK
sudo apt install "./litearm-studio_${version}_amd64.deb"
litearm-studio

# 方式二：其他发行版用单文件可执行程序（下载后没有执行权限，需要 glibc 2.35+）
mkdir -p ~/Applications && cd ~/Applications
curl -LO "$base/litearm-studio-${version}-linux-amd64"
curl -LO "$base/litearm-studio-${version}-linux-amd64.sha256"
sha256sum -c "litearm-studio-${version}-linux-amd64.sha256"
chmod +x "litearm-studio-${version}-linux-amd64"
./"litearm-studio-${version}-linux-amd64"
```

#quote-box(rgb("#2563EB"))[
  `.deb` 会把执行权限、桌面图标和串口访问规则（udev `uaccess`，不必加 `dialout` 组）一次装好；
  单文件方式这三件事都得手动做。完整的环境要求与首次激活步骤见仓库的 docs/INSTALL.md。
]

// ============================================================
// 3. 首次联调与测试
// ============================================================

= 首次联调与测试

#heading(level: 3, numbering: none)[步骤 1：启动并连接]

+ 运行 `litearm-studio-daemon`，程序会自行开窗；若没有可用浏览器，就打开终端打印出的地址。
+ 本地程序**自动查找**机械臂的 USB CDC 设备（VID:PID `1d50:606f`），**不需要填写任何 IP 或端口**。
+ 顶栏徽标显示 `已连接` 与本次解析到的 **端口名 · 固件版本**；若会话没有建立，点击顶栏的「连接」。
+ 全新机械臂必须先激活，否则「使能」无效：进入「设置 → 授权激活」，填写注册信息并提交（见用户手册 §1.4）。

#quote-box(rgb("#2563EB"))[
  *连接成功标志*：顶栏徽标变为绿色圆点并显示 `已连接`，右侧显示使能与运行状态；关节读数应持续刷新。
]

#heading(level: 3, numbering: none)[步骤 2：检查 3D 模型与关节读数]

切换到「单臂控制」页面，确认左侧 3D 视图中机械臂数字孪生模型正常加载，且右侧 J1 \~ J7 关节角度显示有效浮点数值，无掉线或通信中断报警。

#heading(level: 3, numbering: none)[步骤 3：动作验证与慢速点动]

#warning-box[
  实机运行测试前，请再次确认机械臂活动范围内没有任何障碍物，手部随时准备点击右上角红色「STOP」急停按键。
]

+ *使能机械臂*：点击控制区上方的「使能」开关，此时机械臂各关节进入伺服锁轴就绪状态。
+ *点动测试*：在关节控制区选择 *J1 轴*，将运动速度滑块调整为安全低速（*10% \~ 20%*），点击 `+` 按键让 J1 轴微动 1° \~ 2°，观察 3D 模型与物理机械臂动作是否平滑跟随。
+ *回零测试*：点击「一键回零位」按钮，机械臂将平稳过渡并停靠至标准待命零位姿态。

// ============================================================
// 4. 常见问题排查 (FAQ)
// ============================================================

= 常见问题排查 (FAQ)

#heading(level: 3, numbering: none)[Q1：顶栏一直显示「连接失败」，或界面能打开但一直没有状态？]

+ 检查 USB 线缆与控制器供电，确认设备以 VID:PID `1d50:606f` 枚举（Linux 用 `lsusb`，Windows 在设备管理器里应出现 COM 口）。
+ Linux 下确认当前用户能打开串口设备（`dialout` 组）；用 `.deb` 安装时 udev 规则已经装好。
+ 若设备出现在非默认路径，显式指定：`litearm-studio-daemon --port /dev/ttyACM1`。
+ 访问 `http://127.0.0.1:<端口>/api/health`，`connected` 必须为 `true`；`conn.status` 是 `error` 时，`conn.error` 字段就是原因（设备不存在、固件不匹配、链路故障）。
+ 默认端口 8765 被占用时，程序会自动往后找并打印，请以打印出的地址为准。

#heading(level: 3, numbering: none)[Q2：启动时报找不到 `litearm` 模块？]

- `litearm-python` 不在 PyPI 上，它是本仓的 submodule：跑 `make sdk`（或 `git submodule update --init --recursive && pip install ./sdk/litearm-python`）。
- *机械臂供电异常时*：检查 24V 开关电源指示灯是否正常亮起，测量端子输入电压是否在 24V \~ 48V 正常区间。

#heading(level: 3, numbering: none)[Q3：3D 视口显示黑屏或提示 WebGL 初始化失败？]

- 确认系统显卡驱动正常且支持硬件加速。
- 若在虚拟机（VMware / VirtualBox）或远程桌面中使用，请在虚拟机设置中开启「3D 图形加速 (Accelerate 3D Graphics)」。

// ============================================================
// 5. 售后服务与附录
// ============================================================

= 售后服务与附录

== 售后与服务须知

+ *保修期限*：LiteArm 系列产品自购买交付之日起，享受官方 *12 个月的有限保修服务*。
+ *保修服务*：在保修期内，凡因制造工艺、设计或原材料缺陷导致的设备硬件故障，NEXFORM ROBOTICS 将提供免费的检测、维修或零部件更换服务。
+ *免责与非保修范围*：
  - 因未按产品手册要求安装、接线、供电导致的电气击穿或机械损坏；
  - 撞机、跌落、不可抗力或私自拆卸关节模组导致的损坏；
  - 正常使用过程中的机械外观磨损与自然老化。
+ *报修与技术支持流程*：若设备发生不可自愈故障，请及时记录现场报错日志并联系官方售后支持，请勿强行通电或自行拆解。

== 软件开发包 (SDK) 开源生态

开发者可自由获取 LiteArm 原生支持的多语言 SDK 开源项目：

- *Python SDK*：#link("https://github.com/nexform-tech/litearm-python")[https://github.com/nexform-tech/litearm-python]
- *ROS / ROS2 驱动包*：#link("https://github.com/nexform-tech/litearm-ros2")[https://github.com/nexform-tech/litearm-ros2]
- *URDF / 机械臂仿真模型库*：#link("https://github.com/nexform-tech/litearm-description")[https://github.com/nexform-tech/litearm-description] —— 上位机的 3D 预览用的就是它：构建时自动取回最新 tag，并把版本钉在 `description.lock.json` 里。

== 官方联系方式

*NEXFORM ROBOTICS*

- *技术支持邮箱*：support\@nexform.cn
- *商务合作邮箱*：business\@nexform.cn
- *官方网站*：#link("https://www.nexform.cn")[https://www.nexform.cn]
- *公司地址*：北京市海淀区中关村前沿机器人产业创新中心
