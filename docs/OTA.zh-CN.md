[English](OTA.md) | 简体中文

# LiteArm Studio OTA：调研与已实现的方案

本文记录 LiteArm Studio 的 OTA（over-the-air）更新调研、设计与已发布行为。读者是负责发布这项功能的维护者，以及需要判断其信息安全与操作安全取舍的评审者。文中说明为什么更新器必须放在 daemon 里、发布清单与各平台安装路径是什么样，以及第一个带 OTA 的版本如何与现有打包和安全保证共存。

关于当前代码和外部项目的事实都有来源。下面的安装路径已在
`daemon/src/litearm_studio_daemon/updates.py` 实现，并由
`daemon/tests/test_update_install.py` 覆盖；§5 里剩下的加固项仍是建议。

**状态。** P1 —— 清单生成器、启动检查与界面提示 —— P2 —— 便携版自更新、下载、校验、helper 与重启 —— 以及 P3 —— 经 `pkexec apt-get` 的 Debian 包安装 —— 均已实现。

P4 中能由代码完成的部分也已实现：**RSA/SHA-256 清单签名**（daemon 用标准库验签）、**便携版自动回滚**（新进程在报告健康前退出时恢复旧版本），以及经 `minimumVersion` 的**强制更新**（运动命令被拒；急停、失能、只读与固件操作仍然可达）。P4 里另外两项不是代码问题：**Authenticode** 需要采购代码签名证书与 Windows 签名工具；**自建镜像/国内 CDN** 属于部署运维，现有 base URL 与 `--asset-url` 覆盖已经为它留好接口。

## 1. 现状与约束

以下事实来自撰写时的仓库：

| 事实 | 对 OTA 的影响 |
| :--- | :--- |
| 应用是 Python daemon 加 React UI。daemon 通过 pywebview 拥有窗口，并且是唯一接触机械臂的进程。 | 更新器必须运行在 daemon 里。UI 无法替换可执行文件，也无法释放串口。 |
| 当前应用不是 Tauri 应用。旧的 `lite-arm-studio` Tauri 产品是另一个程序。 | Tauri 的更新器不适用；不重写壳层就无法复用。 |
| Windows 发布的是 PyInstaller 单文件可执行程序（v0.26.1 约 21.9 MB），没有安装器。 | 自替换可行，但 Windows 不能覆盖正在运行的可执行文件，需要 helper 进程。 |
| Linux 发布 `.deb`（目录形态的 PyInstaller 构建，约 21.0 MB）和便携单文件（约 23.6 MB）。 | `.deb` 归 dpkg 所有，需要包管理器；便携文件可以自替换。 |
| 版本号在构建期从 git tag 注入 `_build_version.py`；`/api/health` 以 `daemon` 字段报告它。 | 更新检查可以直接把 `__version__` 与清单里的版本比较。 |
| 第二次启动只有在版本和会话类型都相同时才复用已有 daemon（`instance.is_same_instance`）。 | 重启必须等旧进程退出；否则新版本会另起一个 daemon，而旧进程继续占着串口。 |
| 关闭窗口即退出程序。退出会释放串口，不会给机械臂失能，但**总是**会失能夹爪（`server._teardown`）。 | 夹持中重启会掉落物体；运动中重启不安全。 |
| `activation.py` 目前是唯一出网的模块，它的文档也这样写。 | 更新器会新增第二条出网路径，安全与隐私文档必须同步修改。 |
| 发布 workflow 在 `ubuntu-22.04`、`ubuntu-22.04-arm` 和 `windows-latest` 上做 matrix 构建。 | 各构建 leg 把产物交给一个 `publish` job，由它一次写出校验和与更新清单。 |
| Windows 可执行文件没有代码签名；`docs/INSTALL.md` 记录了 SmartScreen 提示。 | 自动更新可能启动一个未签名的可执行文件。代码签名是另一个决策，建议补上。 |
| 仓库与发布都在 GitHub 上，某些客户网络里可能很慢或不可达。 | 默认清单可以放在 GitHub，但更新器必须支持镜像 base URL。 |

0.26.2（最后一个不带更新器的版本）及更早版本都没有更新器。第一个带 OTA 的版本必须手动安装一次；装到机器上之后，后续版本才能自动提示。第一个 OTA 版本的发布说明必须明确写出这一点。

## 2. 方案对比

| 方案 | 结论 | 原因 |
| :--- | :--- | :--- |
| daemon 内自研更新器 | 推荐 | 在一个地方处理便携 exe、`.deb`、单实例重启和运动安全；只需要标准库，符合本仓库打包脚本的风格和较小的依赖面。 |
| PyUpdater | 拒绝 | 最后版本是 2021-04-19 的 4.0。GitHub 仓库已于 2022-09-26 归档，只读。 |
| tufup | 备选 | 它使用 The Update Framework 做签名元数据，这一点很有吸引力；但它仍是 pre-1.0，依赖 `python-tuf` 和 `cryptography`，README 主要面向 Windows 和 macOS，并建议 Linux 应用使用原生打包方案。它不处理 `.deb`。 |
| Tauri updater | 拒绝 | 当前应用不是 Tauri。为了一个更新器重写壳层，等于用可用的 Python + pywebview 栈去换一套 Rust 工具链和另一条打包链路。 |
| APT 仓库或 winget | 补充 | 适合受管机群和已经通过包管理器更新的用户；它本身不提供应用内提示和一键更新。 |
| 只更新 UI | 拒绝 | UI 和 daemon 是同一个版本化产品。只更新静态文件会让协议两端版本错配，比下载完整包更糟。 |
| 增量更新 | 暂缓 | v1 下载 22 MB 完整包可以接受。二进制补丁会引入补丁格式、服务端和回滚方案，应在基本路径验证之后再考虑。 |

## 3. 推荐设计

建议在 daemon 里放一个小的更新器，每次 GitHub 发布附加一份清单，启动时通过 `releases/latest/download` 路由检查，并按平台使用不同的安装器。

### 3.1 更新流程

```
启动
  └─ daemon.updates.Updater（后台线程）
       ├─ 通过 HTTPS GET {base}latest.json，超时 5 秒
       │    （HTTP 404 时：GET {base}latest-<platform>.json）
       ├─ 校验清单并比较版本
       ├─ 状态保存在内存，通过 /api/update 暴露
       └─ 可选：通过 WebSocket 广播一条更新通知帧
UI
  ├─ 挂载时 GET /api/update
  ├─ 有新版本时显示 banner 或对话框，包含版本、大小和 Release Notes 链接
  ├─ POST /api/update/download → daemon 边下载边算 SHA-256，把产物流式写盘
  └─ POST /api/update/apply → daemon 检查安全闸门，启动 helper 或 pkexec，然后退出
```

更新检查不能拖慢窗口、HTTP 服务或串口会话。它在服务启动后由 daemon 线程执行。检查失败要静默：只写一条日志记录，界面上不出现更新提示。

### 3.2 发布清单

每个 release 携带一份覆盖所有平台的清单 `latest.json`：

```json
{
  "schema": 2,
  "channel": "stable",
  "version": "0.27.0",
  "tag": "v0.27.0",
  "notesUrl": "https://github.com/nexform-tech/litearm-studio/releases/tag/v0.27.0",
  "minimumVersion": null,
  "platforms": {
    "windows-amd64": {
      "kind": "exe",
      "asset": {
        "name": "litearm-studio-0.27.0-windows-amd64.exe",
        "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio-0.27.0-windows-amd64.exe",
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "size": 21897752
      }
    },
    "linux-amd64-deb": {
      "kind": "deb",
      "asset": {
        "name": "litearm-studio_0.27.0_amd64.deb",
        "url": "https://github.com/nexform-tech/litearm-studio/releases/download/v0.27.0/litearm-studio_0.27.0_amd64.deb",
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "size": 21897752
      }
    }
  }
}
```

`platforms` 映射每个平台键一个条目：

| 平台键 | 使用方 |
| :--- | :--- |
| `windows-amd64` | Windows 单文件可执行程序 |
| `linux-amd64` | Linux 便携单文件，x86-64 |
| `linux-amd64-deb` | 安装到 `/usr/lib/litearm-studio` 的 Debian 包，x86-64 |
| `linux-arm64` | Linux 便携单文件，arm64 |
| `linux-arm64-deb` | 安装到 `/usr/lib/litearm-studio` 的 Debian 包，arm64 |

客户端从 `sys.platform` 和 `platform.machine()` 推导 `platform`。未知平台，或条目的 `kind` 与当前安装形态不一致时，必须拒绝。

**按平台清单与过渡期。** v0.33.x 及更早的 release 只有 schema 1 清单，每个平台一个文件（`latest-<platform>.json`），`platform`、`kind` 和 `asset` 在顶层。客户端先请求 `latest.json`，只在 HTTP 404 时回退到 `latest-<platform>.json`，因此从旧 release 或尚未同步合并清单的镜像更新仍然可用。过渡期内发布 workflow 两种形态都发；旧客户端升级完之后，新 release 不再发按平台的文件。提前停发它们会让只认 schema 1 的旧客户端断更。

**签名密钥。** 已签名清单带一个可选的 `signature` 对象：

```json
"signature": {
  "schema": 1,
  "algorithm": "rsa-sha256",
  "keyId": "litearm-2026",
  "value": "<base64 RSA 签名>"
}
```

签名覆盖的是去掉 `signature` 字段后的清单规范化 JSON（键排序、无空白、UTF-8）。在安全环境里生成一次密钥：

```bash
python packaging/sign_update_manifest.py \
  --generate-key update-signing-key.pem --key-id litearm-2026
```

私钥内容存成 secret `LITEARM_STUDIO_UPDATE_SIGNING_KEY`，打印出的公钥 JSON 存成仓库变量 `LITEARM_STUDIO_UPDATE_PUBKEY`，key id 存成 `LITEARM_STUDIO_UPDATE_SIGNING_KEY_ID`。secret 存在时，发布 workflow 会签每一份清单。注入了公钥的构建会以 `signature-missing` 拒绝未签名清单；没有注入公钥的构建保持 HTTPS + SHA-256 的旧行为。

**不要用 `api.github.com/repos/.../releases/latest` 做检查。** 未认证 API 每小时每 IP 只允许 60 次请求，而且同一台机器上的所有工具共享这个额度；一个 NAT 后面的机群可以把它耗尽。`https://github.com/<owner>/<repo>/releases/latest/download/<asset>` 路由会解析最新 release 并重定向到产物，不消耗 API 额度；它还会跳过 draft 和 prerelease，这正是稳定通道想要的行为。

`minimumVersion` 驱动强制更新策略。它存在且当前版本更低时，daemon 把这次更新标记为 `required`，并以 `UpdateRequiredError` 拒绝升能量/运动命令；`estop`、`disable`、`stop_jog`、只读与固件命令仍然可达。最后一次成功取到的清单会让闸门跨过失败的检查继续生效。闸门的强度取决于清单是否可达：`--no-update-check` 或离线机器在构造上就会关闭它。`minimumVersion` 不能高于清单自身的 `version`：否则装完清单提供的版本仍然低于最低版本，运动被锁死且没有可装的更新。生成器会拒绝这种清单；daemon 也会忽略无法满足的最低版本，而不是据此锁死运动。

清单必须保持向后兼容。发布分支上的清单生成器可能比客户机器上安装的更新器新。schema 1 继续被接受：只给它增加可选字段；只有在所有受支持的客户端都被强制越过旧 schema 之后，才能删除或重命名必填字段。新的 schema（例如合并清单的 schema 2）是另一份文档；不认识它的客户端在过渡期内拿到的是旧文件。

### 3.3 daemon 改动

新增 `daemon/src/litearm_studio_daemon/updates.py`。这个模块做四件事：

1. 解析并校验清单。拒绝非 HTTPS URL、格式错误的版本、长度不足或非十六进制的 `sha256`、非正的 `size`、未知的 `schema`、平台或 kind 不匹配，以及合并清单里没有本平台条目的情况。
2. 维护状态机：
   `disabled | idle | checking | up-to-date | available | downloading | ready | applying | error`。
3. 带大小上限地下载产物，流式写盘，计算 SHA-256，任何失败都删除临时文件。
4. 通过当前安装形态对应的安装器应用更新。

daemon 新增这些 HTTP 端点：

| 端点 | 作用 |
| :--- | :--- |
| `GET /api/update` | 当前状态、最新版本、进度和错误码 |
| `POST /api/update/check` | 手动检查；启动时的自动检查也会跑 |
| `POST /api/update/download` | 开始下载 |
| `POST /api/update/cancel` | 取消下载并删除临时文件 |
| `POST /api/update/apply` | 安装并重启 |

POST 端点使用与 `/api/export`、`/api/pick-file` 相同的同源校验。`GET /api/update` 是只读的，可以像 `/api/health` 一样不做来源校验。

命令行新增：

| 开关 | 行为 |
| :--- | :--- |
| `--update-base-url URL` | 清单 base。空值表示禁用检查。默认依次取 `LITEARM_STUDIO_UPDATE_BASE_URL`、构建期注入值、生产 GitHub base。 |
| `--no-update-check` | 为气隙机器显式禁用检查。 |
| `--update-allow-insecure` | 只允许本地测试使用 `http://` 清单。生产必须拒绝。 |
| `--apply-update <config>` | 隐藏的 helper 模式。不启动会话，也不开窗口。 |

构建期注入安装形态和可选的镜像 base，方式与注入版本号相同：

| 构建输入 | 生成的模块 | 值 |
| :--- | :--- | :--- |
| `LITEARM_STUDIO_VERSION` | `_build_version.py` | 去掉前导 `v` 的 release tag |
| `LITEARM_STUDIO_DISTRIBUTION` | `_build_distribution.py` | `portable`（默认）或 `deb` |
| `LITEARM_STUDIO_UPDATE_BASE_URL` | `_build_update_base_url.py` | 可选的镜像 base，以 `/` 结尾 |

源码检出报告 `source`，不做更新检查。安装形态标记很重要，因为运行文件的位置决定了安装路径，而 `.deb` 构建是同一个 release job 里的第二次 PyInstaller 构建。

**便携安装器（Windows 和 Linux 单文件）。**

1. 检查 `sys.executable` 所在目录是否可写。不可写时以 `not-writable` 停止，并显示 release URL 和已下载文件的路径。
2. 把产物下载到同目录的 `<target>.new`，让最后的替换是原子的 `os.replace`。下载先写 `<target>.new.part`，尺寸与 SHA-256 都匹配后才改名。
3. 把当前可执行文件复制到临时目录。Windows 上这个副本是**必需的**：运行中的可执行文件已被映射，无法替换；helper 也不能运行在它即将替换的同一个文件上。目录形态的 PyInstaller 构建（`.deb` 的载荷）还要复制 `_internal/`，否则副本启动时找不到自己的运行时。
4. 写一个 JSON helper 配置，包含父进程 PID、目标路径、源路径、期望的 SHA-256 和大小、原始参数以及启动命令。用副本执行 `--apply-update <config>`。
5. 旧进程回复 UI，干净地关闭窗口并退出。
6. helper 等待父 PID 退出，重新校验源文件，把旧目标移到 `<target>.old`，用 `os.replace` 替换目标文件，然后启动目标。它保留旧进程的参数，因此 `--fake` 和其他描述会话形态的开关能跨重启保留。`.old` 文件留在原处，作为手动回滚路径；新进程在报告健康前退出时，helper 还会自动恢复它并重启旧版本（见下面的"自动回滚"）。

在启动 helper 和启动新进程之前，清理 PyInstaller 的私有环境：

- 删除 `_PYI_APPLICATION_HOME_DIR`、`_PYI_ARCHIVE_FILE`、`_PYI_PARENT_PROCESS_LEVEL`、`_PYI_SPLASH_IPC`、`_MEIPASS` 和 `_MEIPASS2`。
- 设置 `PYINSTALLER_RESET_ENVIRONMENT=1`。
- Windows 传 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP`；POSIX 传 `start_new_session=True`。

PyInstaller 6.10 引入了 `PYINSTALLER_RESET_ENVIRONMENT` 和 `_PYI_*` 跟踪变量。没有这个重置时，spawn 出来的 `sys.executable` 会被当成旧应用的 worker 子进程，继承旧的 `_MEI` 目录；旧目录消失后就会报 `Failed to load Python DLL`。

helper 结束时会删掉自己的临时副本目录；`.deb` 安装成功后会连同下载目录一起删掉。helper 日志写在平台 state/log 目录下的 `update-helper.log`，不会随临时目录消失。Windows 删不掉正在运行的映像，因此超过 24 小时的 helper/下载目录会在下一次更新前统一清理。

**不要从父进程直接替换正在运行的可执行文件。** Windows 会锁住映像文件。helper 副本是同时适用于两个平台、且不需要单独编译更新器的便携做法。

**自动回滚（便携版）。** helper 把 `LITEARM_STUDIO_UPDATE_HEALTH_FILE` 传给新进程；无界面模式下 daemon 在 HTTP 服务开始监听后写这个文件，窗口模式则等 GUI 后端报告窗口**真正显示**（`Window.events.shown`）后再写。只建好窗口对象不算：`run_window` 的 `on_ready` 跑在 `webview.start()` 之前，后端初始化失败（例如缺 WebKit 或 `CXXABI` 不匹配）时根本到不了 shown 事件。新进程在写文件之前就退出时（例如缺 glibc 符号、包损坏或窗口打不开），helper 把 `<target>.old` 换回来、重新启动旧版本，并以失败码退出。进程只是**慢**不会触发回滚：超过 `HEALTH_WAIT_S` 后 helper 保留新版本并留下日志。`.deb` 没有自动回滚；重装旧包是手工操作。

**Debian 包安装器。**

1. 把 `.deb` 下载到 `/tmp` 下的临时目录，目录权限 `0755`、文件权限 `0644`，保证 root 与 apt-get 的沙箱用户都能读。
2. 在申请提权**之前**校验清单里的 SHA-256 和大小。
3. 用 `dpkg-deb -f` 读取包元数据，确认 `Package` 是 `litearm-studio`，`Version` 与清单一致。这能拦住清单指向错误产物的情况。
4. 用 `pkexec` 拉起一个 shell：先把文件复制到仅 root 可写的目录，在 root 侧对**副本**重算 SHA-256，校验通过后才 `apt-get install -y <副本>`。用户态校验与认证对话框之间隔着一段任意长的时间；若只在用户态校验，同一用户的进程可以在操作员输入密码时换掉 `.deb`，让 root 安装任意包。校验的是复制后的字节，apt-get 读的也是同一份副本，换文件的窗口因此关闭。`apt-get` 会从已配置的软件源解析任何新增依赖；缺少依赖时 `dpkg -i` 会把包留在损坏状态。
5. 映射退出状态：126 是用户取消了认证对话框，127 是授权失败，125 是 pkexec 错误，43 是 root 侧哈希校验拒绝。分别报告这些原因；不要把取消授权说成下载失败。
6. 旧进程退出后通过 `/usr/bin/litearm-studio` 重启，让安装好的 launcher 设置 `LITEGRIP_FACTORY_CALIB`。

经 pkexec 执行的程序（`pkexec` 本身、`sh`、`sha256sum`、`apt-get`）只从 root 拥有的系统目录解析，且解析后的目标及其父目录必须归 root 所有、不允许 group/other 写。daemon 的 `PATH` 完全不参与：`~/.local/bin` 这类用户可写目录里的同名程序绝不能以 root 运行。

**不要直接覆盖 `/usr/lib/litearm-studio` 下的文件。** 它们归 dpkg 所有；静默替换会让包数据库继续描述旧版本。即使下载成功，也要走包管理器。

如果 `pkexec` 或 polkit agent 不可用，返回 `needs-privilege`，并带上已下载文件的路径和操作员可以直接执行的命令。没有 polkit agent 的无头机器无法弹出认证对话框，静默失败只会让操作员一直等下去。

**安全闸门。**

以下情况 `POST /api/update/apply` 拒绝请求：

| 条件 | 响应 |
| :--- | :--- |
| 有运动在飞（`session.motion_in_flight()`） | `arm-busy` |
| 固件升级正在运行（`session.firmware_running()`） | `firmware-busy` |
| 机械臂已使能 | 只有带显式确认标志时才接受；UI 必须提示重启后机械臂仍保持使能，必须有人支撑 |
| 夹爪正在夹持物体 | 只有带显式确认标志时才接受；UI 必须提示重启会失能夹爪并掉落物体 |
| 夹爪正在动作（`open`/`close`/`move` 在飞） | 只有带显式确认标志时才接受；重启会把这个动作切断 |
| 便携版目标目录不可写 | `not-writable` |
| 下载未完成或哈希未校验 | `not-ready` |

`firmware_running()` 既包含正在跑的升级线程，也包含“已通过准入、还在校验镜像/枚举 USB”的窗口，所以闸门在这个窗口里不会读到 false。

apply 请求到达时 daemon 会再次检查闸门。daemon **先**占住安装状态（`applying`），再做权威的 safety 读取；已经通过服务层检查、还在排队的命令由 `Session`（机械臂）与 `GripperSession`（夹爪）准入临界区里的同一个闸门拦住。UI 的检查只是便利；安全判断归 daemon，和激活、命令闸门同一条纪律。

安装被接受之后，闸门不会停在请求边界：在进程重启之前，daemon 会以 `UpdateInProgressError` 拒绝运动、升能量、会被重启掐断的写操作（`activate`、`firmware_upgrade`、`save_params`、`reset_factory_params`），以及在待重启的臂上改变控制参数的写操作（`set_payload`、`set_gravity_*`、`set_inertia_scale`、`set_joint_param`、`set_joint_limits`）。这在 `.deb` 路径上最要紧：`pkexec`/`apt-get` 可能开着几分钟，这期间发起的运动会在安装完成、窗口关闭时被切断。`estop`、`disable`、`stop_jog` 与只读命令仍然可用。

**强制更新（`minimumVersion`）。** 当前版本低于清单的 `minimumVersion` 时，`/api/update` 报 `required: true`。daemon 随后拒绝 `enable`、`home`、`movej`、`movej_sync`、`movel`、`move_path`、`reset`、`zero_g_start` 以及夹爪的运动/升能量命令，错误类型是 `UpdateRequiredError`。`estop`、`disable`、`stop_jog`、`zero_g_stop`、只读命令和全部固件命令仍然可用，操作员总能先把机器安全收尾再更新。界面会在 banner、对话框和设置页显示强制更新提示。

### 3.4 UI 改动

新增 `useUpdate` hook，挂载时拉 `/api/update`，在 `checking` 或 `downloading` 状态期间轮询。现有 WebSocket 不变；轮询本地端点开销很小，而且能让设备协议不掺入更新帧。

面向用户的界面：

- 有新版本时显示全局 banner 或顶栏徽标。点击打开对话框，显示当前版本、新版本、下载大小、Release Notes 链接，以及两个动作：**下载并安装**、**稍后**。
- 设置页的 **关于与更新** 段显示当前版本、SDK 版本、安装形态（`便携版` 或 `Debian 包`）、上次检查时间和 **立即检查** 按钮。
- 下载期间显示进度；无法安装时显示明确的错误码。

**已实现形态。** 顶栏 banner 打开一个带 Release Notes 与下载动作的对话框；设置页复用同一个动作组件，因此机械臂/夹爪警告在两个入口都不会漏。下载进度与取消在两处都可见。没有单独的"自动检查开关"：只要 daemon 启用更新，启动检查就开启，`--no-update-check` 或空 base URL 关闭整个功能。设置页签是「关于与更新」，展示状态与同一套动作。

**不要在应用窗口内打开 Release Notes URL。** UI 是机械臂的控制界面。使用普通外部链接（激活同意页已经用了 `target="_blank"`），或者把 URL 作为可复制文本显示。

所有新文案都要同时进入 `en` 和 `zh` locale 文件。现有 `src/i18n/__tests__/keys.test.ts` 会在两套键不一致或源码里用到的字面量键缺失时失败。

### 3.5 发布 workflow 改动

`package` job 在三个 leg 的 matrix 上构建产物，每个 leg 通过 workflow artifact 交给同一个 `publish` job。`publish` job 看得到全部产物，所以只写一次发布元数据：

1. `packaging/checksums.py upload` 写出一份 `SHA256SUMS`，每个产物一行 `<hex>  <文件名>`。安装侧用 `sha256sum -c --ignore-missing SHA256SUMS` 校验。早先的 release 在每个产物旁发一个 `.sha256` 旁文件，是因为 matrix 各 leg 抢写同一个聚合文件；合成一个 `publish` job 之后这个竞态就不存在了。
2. `packaging/update_manifest.py` 先把每个平台一份 schema 1 清单写进临时目录，再合并成 schema 2 的 `latest.json`：

```bash
# 工作目录：仓库根目录，所有产物已在 upload/。
python packaging/update_manifest.py \
  --version "$VERSION" \
  --platform windows-amd64 \
  --kind exe \
  --asset "upload/litearm-studio-${VERSION#v}-windows-amd64.exe" \
  --out "$legacy/latest-windows-amd64.json"

python packaging/update_manifest.py --merge "$legacy"/latest-*.json \
  --out upload/latest.json
```

3. `packaging/sign_update_manifest.py --sign` 在签名 secret 存在时签 `upload/latest.json`，过渡期内连同复制进 `upload/` 的按平台清单一起签。
4. `gh release upload "$VERSION" upload/* --clobber` 把产物、`SHA256SUMS` 和清单一起挂到 release。

`package` job 里给 `.deb` 用的第二次构建设置 `LITEARM_STUDIO_DISTRIBUTION: deb`。默认值 `portable` 覆盖 Windows 和 Linux 的单文件构建。清单生成器不能在它要哈希的产物存在之前运行；publish job 在所有 leg 完成后才运行它。

旧客户端还在现场期间，publish job 把五份按平台的清单复制进 `upload/`，让它们一起被签名和发布。删掉那一行 `cp` 之后，每个 release 只剩五个产物、`SHA256SUMS` 和 `latest.json`。

## 4. 安全、隐私与运行安全

更新路径会在一台能驱动机械臂的机器上执行下载来的代码，应该比普通桌面更新器更严格。

- **传输。** 清单、每一次重定向和产物都要求 HTTPS。生产拒绝明文 `http://`；`--update-allow-insecure` 只用于环回测试。
- **完整性。** 下载后校验清单里的 SHA-256 和字节数。helper 替换文件前再校验一次哈希，关掉从下载到替换之间的窗口。
- **禁止降级。** 清单版本低于或等于当前版本时拒绝。唯一例外是将来显式的回滚功能。
- **schema 严格。** 拒绝未知 `schema`、坏哈希、坏大小、平台不匹配，以及不是单个安全文件名的 `asset.name`（不允许 `/`、`..` 或前导标点）。这个名字会被拼进下载目录和 helper 配置，它是路径输入，不只是标签。
- **包身份。** Debian 上，`pkexec` 之前必须用 `dpkg-deb -f` 读到 `Package: litearm-studio` 和清单里的版本。哈希证明字节没变，control 字段证明这些字节属于哪个包。
- **清单签名。** TLS 加清单哈希防的是网络篡改，防不了 GitHub release 被攻陷。发布现在可以用 RSA/SHA-256 签每份清单（`packaging/sign_update_manifest.py`）；注入了 `LITEARM_STUDIO_UPDATE_PUBKEY` 的构建会拒绝未签名或被改动的清单。daemon 用 `pow()` 和固定的 PKCS#1 v1.5/SHA-256 比较验签，产物里不引入编译型的 `cryptography`。私钥是发布 secret，公钥 JSON 是仓库变量。没有注入公钥的构建保持旧行为（只依赖 HTTPS + SHA-256），因此可以分阶段启用。
- **Authenticode。** 给 Windows 可执行文件签名是另一项采购决策，也能改善 SmartScreen 体验。仓库里没有证书，所以发布 workflow 暂不签 Windows 二进制。
- **隐私。** 检查是一次匿名的 `GET`，只取一个小 JSON 文件。发送形如 `litearm-studio/0.26.1 (windows-amd64)` 的 `User-Agent`，不发送设备 UID、许可证、联系人字段、主机名或日志数据。GitHub 或镜像能看到来源 IP，这和任何下载一样。把这件事写在激活隐私文本旁边，并更新 `activation.py` 里“唯一出网模块”的说法。
- **日志。** 用结构化事件记录检查结果、可用版本、下载尝试、安装尝试和结果。不要记录带 token 的完整 URL、不需要的用户路径或任何个人信息。新事件名放进现有 `obs` schema。
- **服务端被攻陷。** 更新器信任清单主机。镜像必须在厂商控制之下；不要接受 UI 传入的任意 URL。base URL 是构建期或管理员设置，不是用户偏好。

## 5. 实施阶段

| 阶段 | 交付物 | 状态 |
| :--- | :--- | :--- |
| P1：清单、检查、提示 | `packaging/update_manifest.py`、release workflow 步骤、`updates.py` 的检查与状态 API、UI banner、设置页段、测试 | 已实现 |
| P2：便携版自更新 | 下载与校验、helper 模式、Windows 与 Linux 替换、重启、安全闸门、进度与取消 | 已实现 |
| P3：Debian 自更新 | `pkexec apt-get`、包身份校验、回退提示 | 已实现；发布 workflow 仍在 Ubuntu 24.04 与 26.04 上做 smoke test |
| P4：加固 | 清单签名、便携版自动回滚、强制更新已实现；Authenticode、自建更新服务/国内镜像仍属外部工作 | 部分实现 |

本仓库的测试标准很高：daemon 单测、packaging 测试、Vitest 组件测试，以及每个 PR 都跑的 release workflow。上面的估算要为测试和评审加 30%–50%。

## 6. 风险与边界情况

- **第一个 OTA 版本需要手动安装。** 它之前的任何版本都没有更新器。要规划公告和支持说明。
- **GitHub 可用性。** 某些客户网络里默认 GitHub 路由可能很慢或被阻断。base URL 覆盖是逃生口；自建清单加国内 CDN 是长期答案。清单可以指向镜像，而清单本身留在厂商域名下。
- **`releases/latest` 与未完整发布的 release。** `latest` 返回最新 release。release 本身在 package 各 leg 完成之前就建好了；`publish` job 只在三个 leg 全部成功后才挂上产物和清单，所以某个 leg 失败时 release 上没有任何产物，而不是只有部分平台的清单。自建清单在所有产物上传完成后再更新，可以消除剩下的窗口。
- **Windows SmartScreen 与杀软。** 可执行文件未签名。Python 写下的下载文件可能不带 Mark of the Web，但杀软仍可能隔离它。替换前重新检查文件存在且哈希匹配，并对替换做短时间重试。
- **PyInstaller 环境继承。** PyInstaller 6.10 及以后会把 spawn 出来的 `sys.executable` 当成 worker，除非设置 `PYINSTALLER_RESET_ENVIRONMENT=1`。没有重置时，新进程可能报 `Failed to load Python DLL`。
- **单实例重启。** helper 必须等旧进程退出。启动新版本太早时，旧进程还占着串口和 HTTP 端口，新版本会另起一个 daemon。
- **只读安装位置。** `Program Files` 或 `/opt` 下的便携版可执行文件，普通用户无法替换。报告 `not-writable` 并把 release URL 给操作员，不要静默失败。
- **`.deb` 权限。** `pkexec` 需要 polkit agent。无头机器或普通 SSH 会话弹不出对话框。返回命令和文件路径。
- **会话期间重启。** 运动在飞或固件升级中是硬性禁止。已使能的机械臂跨重启仍保持使能；夹爪会被退出路径失能并掉落物体。UI 必须把这两件事都说清楚。
- **坏版本。** 便携版会在新进程启动阶段退出时自动回滚到 `<target>.old` 并重新启动旧版本；健康标记在无界面模式下是"HTTP 开始监听"，窗口模式下是"GUI 后端真正显示了窗口"（`shown` 事件，而不是窗口对象刚建好）。启动成功之后才暴露的问题仍需手动恢复 `.old`。`.deb` 没有自动回滚，需要手工重装旧包。
- **Linux 上更高的 glibc 下限。** 新版本可能要求比当前机器更新的 glibc。下载会成功，而新二进制在 Python 启动前就失败。把 `glibc 2.35` 下限留在发布说明和将来的清单 requirements 元数据里。
- **清单 schema 漂移。** 新发布 workflow 生成的清单必须能被旧客户端读取。只增加可选字段。
- **签名密钥轮换。** 一个构建只内置一个公钥 key id。轮换时先发一个内置新公钥、仍由旧私钥签名的版本，再切换发布 secret；否则已安装客户端会拒绝第一份用新密钥签的清单。本版本不支持内置一组公钥。
- **网络失败。** 检查要静默，下载可以让操作员重试。离线机器不要弹启动错误对话框。

## 7. 需要确认的决策

以下是推荐默认值；实施前请确认或修改：

1. **清单托管。** 第一个版本用 GitHub Releases，同时保留 `LITEARM_STUDIO_UPDATE_BASE_URL` 给镜像或企业部署。暂不自建更新服务。
2. **Debian 更新方式。** 接受 `pkexec` 认证对话框；没有 polkit agent 时回退到打印命令。不安装常驻的特权更新 daemon。
3. **更新方式。** 默认**立即下载并重启**，提供**稍后**。不静默安装。运动在飞或固件升级中拒绝；机械臂已使能、夹爪正在夹持或正在动作时强提示。
4. **强制更新。** 已实现：`minimumVersion` 驱动 `required`、界面警告与 daemon 命令闸门。发布 workflow 从仓库变量 `LITEARM_STUDIO_MINIMUM_VERSION` 读取策略。

## 8. 来源

- PyInstaller changelog，包括 6.10 引入的 `PYINSTALLER_RESET_ENVIRONMENT`：
  <https://pyinstaller.org/en/stable/CHANGES.html>
- 一篇 2026 年的 PyInstaller 单文件 Windows 自更新踩坑记录：
  <https://www.cnblogs.com/ztn195/p/23843828>
- PyUpdater on PyPI，最后版本 4.0，2021-04-19：
  <https://pypi.org/project/PyUpdater/>
- PyUpdater on GitHub，2022-09-26 归档：
  <https://github.com/Digital-Sapphire/PyUpdater>
- tufup on GitHub：
  <https://github.com/dennisvang/tufup>
- GitHub 关于未认证请求限流的 changelog：
  <https://github.blog/changelog/2025-05-08-updated-rate-limits-for-unauthenticated-requests/>
- 一篇关于 API 限流与 `releases/latest` 回退的报道：
  <https://dev.to/ashwar_sadh_f7abe6f82c8e9/the-github-api-rate-limit-broke-my-self-updater-for-20-minutes-falling-back-to-the-releaseslatest-42db>
- 某个更新器库对 `latest.json` 清单模式的说明：
  <https://docs.rs/nsh-updater/0.6.1/nsh_updater/>
