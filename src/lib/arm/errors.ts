import i18n from '@/i18n'

/** daemon `res` 帧里 `err` 字段的形状（计划 3.1）。 */
export type DaemonErrorInfo = {
  kind?: string
  msg?: string
  /** English copy for daemon TuningError messages (when present). */
  msgEn?: string
  method?: string
  cmd?: number
  code?: number
  /** 激活那条路的短码（`activation.py` 的 `ActivationError.reason` / `LicenseFileError.reason`）。 */
  reason?: string
  /** 轨迹回放失败的结构化字段（`TrajectoryReplayError`：阶段、失败采样序号与底层成因）。 */
  stage?: string
  sampleIndex?: number
  sampleTotal?: number
  elapsedMs?: number
  causeKind?: string
  causeMsg?: string
  causeCmd?: number
  causeCode?: number
  /** 设备所有权冲突（`OwnershipConflict`）：设备与当前持有者的结构化信息。 */
  device?: { id?: string; kind?: string; label?: string; address?: string }
  holder?: {
    owner?: string | null
    label?: string | null
    mode?: string | null
    since?: number | null
    abnormal?: { reason?: string; message?: string; at?: number } | null
  }
}

/** daemon 回传的 `err.kind` → i18n key（common:errors.*）。 */
const KIND_KEYS: Record<string, string> = {
  NotConnectedCommandError: 'notConnected',
  NotConnectedError: 'notConnected',
  UnknownCommandError: 'unknownCommand',
  MotionBusyError: 'motionBusy',
  UpdateRequiredError: 'updateRequired',
  UpdateInProgressError: 'updateInProgress',
  CommandTimeoutError: 'commandTimeout',
  TransportError: 'transportError',
  FirmwareMismatchError: 'firmwareMismatch',
  MotorFaultError: 'motorFault',
  CommandRejectedError: 'commandRejected',
  MotionTimeoutError: 'motionTimeout',
  BadMessage: 'badMessage',
  // 设备选择：已连着时指了另一个口，daemon 拒了这次 connect 的 `res`（不是 `conn` 帧）。
  PortChangeWhileConnectedError: 'portChangeWhileConnected',
  // 设备所有权冲突（issue #334）：设备正被其它操作占用或上次异常释放。
  OwnershipConflict: 'ownershipConflict',
  // 夹爪 (§4.3)。daemon 的类名与这里的键一一对应。
  GripperNotConnectedError: 'gripperNotConnected',
  GripperLinkError: 'gripperLinkError',
  GripperFaultActiveError: 'gripperFaultActive',
  GripperCalibrationError: 'gripperCalibration',
  GripperEstoppedError: 'gripperEstopped',
  GripperBusyError: 'gripperBusy',
  // 激活（凭据/注册）。具体原因看 `err.reason`（见下面的 REASON_KEYS）。
  ActivationError: 'activationFailed',
  LicenseFileError: 'licenseUnreadable',
  // 固件升级。具体原因同样看 `err.reason`（短码表在下面，与激活共用一张）。
  UpgradeBusyError: 'upgradeBusy',
  FirmwareUpgradeError: 'firmwareUpgradeRefused',
  ImageError: 'firmwareImageRejected',
  UpgradeError: 'firmwareUpgradeFailed',
  // 笛卡尔规划与固件命令门禁（SDK 异常类名，见 sdk/litearm-python/src/litearm/errors.py）。
  CartesianPlanError: 'cartesianPlanFailed',
  IKError: 'ikFailed',
  CartReplyLostError: 'cartReplyLost',
  InvalidCommandError: 'invalidCommand',
  CartInFlightError: 'cartInFlight',
  ZeroGActiveError: 'zeroGActive',
  MotionSupersededError: 'motionSuperseded',
  UnsupportedByFirmwareError: 'unsupportedByFirmware',
  // 示教轨迹流式回放失败（结构化字段见 DaemonErrorInfo 的 stage/sampleIndex/cause*）。
  TrajectoryReplayError: 'trajectoryReplayFailed',
  JointJogError: 'jointJogFailed',
  ZeroingError: 'zeroingFailed',
}

/**
 * `err.reason` → i18n key（激活那条路的短码，契约见 `docs/ACTIVATION.md`）。
 *
 * ⚠ 为什么不能拿 `err.msg` 当文案：那是**本地程序**写的中文，英文界面上必须换一句话。
 * 所以判据只能是短码，不能是那句话本身。
 */
const REASON_KEYS: Record<string, string> = {
  // 服务这一侧
  unconfigured: 'activationUnconfigured',
  unreachable: 'activationUnreachable',
  not_found: 'activationNotFound',
  rate_limited: 'activationRateLimited',
  maintenance: 'activationMaintenance',
  bad_response: 'activationBadResponse',
  // ⚠ `server` 是**兜底码**：服务端回了我们没登记的 error code 时，daemon 一律折成它
  //   （见 `activation._service_error` 的 `known` 集合）。最容易撞上的是服务端的
  //   `invalid_request`（它那边表单判据与本地漂了）—— 不单列的话用户只会看到
  //   "激活失败"，看不出该改哪个框。`code_required` 是服务端预留、今天不发的码。
  server: 'activationServerError',
  code_required: 'activationCodeRequired',
  // ⚠ 服务端说"这个请求本身不成立"（体积过大 / JSON 坏 / 注册信息不合规）。它与
  //   `server` 的区别就是下一步动作：这条要改注册信息，那条只能等或找供应商。
  invalid_request: 'activationInvalidRequest',
  invalid_uid: 'activationInvalidUid',
  // 这次提交本身不成立。注册信息逐项分开，是为了让操作员知道该改哪个框，
  // 而不是收到一句笼统的"格式不对"。判据与激活网站的表单同表（`activation._CONTACT_RULES`）。
  consent_required: 'activationConsentRequired',
  missing_contact: 'activationMissingContact',
  bad_name: 'activationBadName',
  bad_phone: 'activationBadPhone',
  bad_email: 'activationBadEmail',
  contact_too_long: 'activationContactTooLong',
  // 本机读到的 UID 不该非法（界面直接填设备回读的 UID）；这条给直连 WS 的客户端兜底。
  bad_uid: 'activationInvalidUid',
  uid_mismatch: 'licenseUidMismatch',
  // ⚠ 这两条是 daemon 在**出网之前**停下的两种情形：读不到授权记录（凭据没法绑到本机）
  //   与固件根本没有授权功能。前者要用户查链路，后者要用户升级固件 —— 合成一句
  //   "激活失败"等于把两个不同的下一步动作说成同一个。
  device_uid_unavailable: 'activationDeviceUidUnavailable',
  firmware_unsupported: 'activationFirmwareUnsupported',
  // 凭据文件读不出来。缺字段 / 字段不对 / 不是 JSON 归成同一句：用户能做的动作是同一个
  // —— 换一份文件。只有"格式版本认不出"要单独说（那是要升级上位机，不是换文件）。
  not_json: 'licenseUnreadable',
  missing_field: 'licenseUnreadable',
  bad_field: 'licenseUnreadable',
  unsupported_format: 'licenseUnsupportedFormat',
  // ---- 固件升级（`daemon/dfu/job.py` 的 REASON_*） ----
  // ⚠ 前四条是**选文件**的时候就会撞上的：镜像判据在 `image.inspect` 里，早于任何
  //   硬件动作 —— 操作员的下一步动作是"换一份镜像"，不是"重试"。
  image_unreadable: 'firmwareImageUnreadable',
  image_not_at_app_base: 'firmwareImageNotAtBase',
  image_too_large: 'firmwareImageTooLarge',
  image_covers_protected: 'firmwareImageCoversProtected',
  // 开跑之前就被拒。
  confirm_required: 'firmwareConfirmRequired',
  engine_unavailable: 'firmwareEngineUnavailable',
  // ---- "没有应用态会话"的两种情形（`daemon/errors.py` 的 NOT_CONNECTED_*） ----
  // ⚠ 两条的下一步动作相反，所以不许合成一句：一种是去查线/点「连接」，另一种是
  //   **别去点「连接」**（板子停在 bootloader 里，根本没有应用态可连，去烧录或断电）。
  dfu_present: 'notConnectedDfu',
  // 流水线内部的失败。
  arm_enabled: 'firmwareArmEnabled',
  not_connected: 'notConnected',
  dfu_not_entered: 'firmwareDfuNotEntered',
  dfu_device_absent: 'firmwareDfuAbsent',
  // ⚠ 这一条要**单独说**：设备明明在 bootloader 里，只是当前用户打不开它。操作员的
  //   下一步是加 udev 规则，而不是"重试"或"检查 USB 线"。
  dfu_permission_denied: 'firmwareDfuPermission',
  flash_failed: 'firmwareFlashFailed',
  reconnect_failed: 'firmwareReconnectFailed',
  cancelled: 'firmwareCancelled',
}

/**
 * 固件拒绝码 → i18n key（键是 `命令码:错误码`，**两个都要**）。
 *
 * 错误码是**逐命令定义**的，同一个数字在不同命令下意思完全不同 —— 只按 `code` 查表
 * 必然张冠李戴（`0x10` 的 `0x08` 是"未激活"，`0x3F` 的 `0x02` 是激活的聚合档）。
 *
 * ⚠ 这张表**只收"用户必须看到、且必须知道下一步做什么"的码**，不是错误码全集的镜像：
 * 全集的权威文本在 SDK 的 `errors.ERR_TEXT` 里（且它刻意不在包级公开面上），这里抄的是
 * 面向操作员的那一句。没登记的码照旧落到通用文案 + 原始码（见 `formatArmError`）。
 */
const REJECTED_KEYS: Record<string, string> = {
  // ---- 0x10 ENABLE：固件 `ctrl_enable()` 只回这五个码（真源见 SDK `errors.ERR_TEXT`）----
  // ERR{0x10,0x00}：固件没有这条命令 —— 版本过旧（`usb_cmd.c` 的 default 分支）。
  '16:0': 'enableUnsupportedFirmware',
  // ERR{0x10,0x03}：**可重试档**（反馈未齐 / CMODE 首写）。SDK 在抛出前已经自动重试
  // 12 次（3.3 s），所以文案要让操作员先查供电/通信，而不是盲目再按一次。
  '16:3': 'enableFeedbackNotReady',
  // ERR{0x10,0x06}：EMERGENCY / joint_fault 锁存 —— 重发无用，须先「复位」。
  '16:6': 'enableFaultLatched',
  // ERR{0x10,0x07}：CMODE 补写预算耗尽 —— 重发无用，须现场排查。
  '16:7': 'enableControlModeFailed',
  // ERR{0x10,0x08} ENABLE：`ctrl_enable()` 的第一条判据就是"没激活"，重发无用、无旁路。
  '16:8': 'notActivated',
  // ERR{0x3F,0x04} ACTIVATE：固件只在**失能**时接受写授权记录（与 save_params 同语义：
  // 写 flash 期间电机不能在无监督下保持使能）。操作员的动作是"先失能"。
  '63:4': 'activationMustDisable',
  // ERR{0x3F,0x02} ACTIVATE：**聚合档** —— 已存在 / MAC 不符 / 密钥非法 / 写失败全折成
  // 这一个码。⚠ docs/ACTIVATION.md §7 明写**不许**把它说成"凭据错误"：SDK 抛之前已经
  // 回读过 `0x2F`，只有设备确实 `state == 0` 才会走到这里。所以文案只说"没写进去"这个
  // 事实，并把操作员推去回读状态、核对 UID —— 不替他断言凭据是假的。
  '63:2': 'activationWriteRejected',
  // Tuning: flash save (0x25), model commit (0x32), factory reset (0x36),
  // model revert (0x37) all require a disabled arm (ERR{cmd,0x04}).
  '37:4': 'mustDisableFirst',
  '50:4': 'mustDisableFirst',
  '54:4': 'mustDisableFirst',
  '55:4': 'mustDisableFirst',
}

/** i18n 缺失时的内置中文兜底（不依赖 i18n 初始化）。 */
const FALLBACK_ZH: Record<string, string> = {
  notConnected: '机械臂未连接：请先连接本地程序，并在顶栏连接机械臂',
  notConnectedDfu:
    '检测到一块停在 bootloader (DFU) 里的控制器：它没有应用态可连，所以「连接」不会成功。请到「设置 → 固件升级」直接烧录，或断电重新上电',
  unknownCommand: '本地程序不支持该命令（不在命令白名单里）',
  motionBusy: '机械臂当前正处于运动中，请等待当前动作完成或急停后再试',
  updateRequired: '当前版本必须更新后才能操作机械臂。请到「设置 → 关于与更新」安装更新。',
  updateInProgress:
    '更新正在安装，程序即将重启；请等新版本启动完成后再操作机械臂。',
  commandTimeout: '指令执行超时：本地程序未在规定时间内返回响应，请检查机械臂状态',
  transportError: '与机械臂的通信失败，请检查 USB 连接、设备供电与本地程序状态',
  firmwareMismatch: '固件版本与本地程序不匹配，请升级控制器固件或本地程序',
  motorFault: '电机故障：{{message}}，请检查供电或执行清除故障',
  commandRejected: '控制器拒绝了该命令{{code}}',
  /** `commandRejected` 的 `{{code}}` 后缀。单独一条是为了让它也有译文 —— 拼接的中文
   *  后缀会让英文界面出现「The controller rejected the command（错误码 9）」。 */
  codeSuffix: '（错误码 {{code}}）',
  motionTimeout: '运动超时：控制器未在预期时间内完成动作，请检查机械臂状态',
  badMessage: '与本地程序的通信协议错误：{{message}}',
  portChangeWhileConnected:
    '机械臂已连接在另一个串口上：换口请先按「断开」，再选新口连接',
  ownershipConflict: '设备当前不可用：{{message}}',
  gripperNotConnected: '夹爪未连接：请先在夹爪页连接',
  gripperLinkError: '夹爪的 CAN 接口不可用：{{message}}',
  gripperFaultActive: '夹爪驱动报故障：{{message}}，请排除原因后清除故障',
  gripperCalibration: '夹爪标定不允许这个动作：{{message}}',
  gripperEstopped: '夹爪急停已锁存：请排除原因后按「解除急停」',
  gripperBusy: '夹爪正在执行另一项长操作（标定），请等它结束',
  notActivated:
    '这台机械臂尚未激活，固件拒绝使能。请到「设置 → 授权激活」填写注册信息并提交激活',
  enableUnsupportedFirmware: '控制器固件版本过旧，不支持使能命令，请升级固件',
  enableFeedbackNotReady: '电机反馈未就绪（反馈未收齐或控制模式切换未完成），请检查驱动器供电与通信后重试',
  enableFaultLatched: '急停或关节故障锁存，请按「复位」清除后重新使能',
  enableControlModeFailed: '部分驱动器的控制模式切换失败，请检查驱动器供电与通信，仍失败请联系供应商',
  activationMustDisable: '固件只在失能状态下接受写入授权记录：请先按「失能」，再重新提交',
  mustDisableFirst: '该操作要求机械臂处于失能状态：请先按「失能」，再重试',
  activationWriteRejected:
    '固件拒绝了这次写入（已激活过 / 凭据与本机不符 / 写入失败共用一个错误码，无法从码上区分）：请点「刷新」看授权状态；仍未激活就核对设备 UID 后重新申请凭据',
  activationFailed: '激活失败：请稍后重试',
  activationUnconfigured:
    '本地程序没有配置激活服务地址：请用 --activation-url 启动',
  activationUnreachable:
    '连不上激活服务：请检查这台机器的网络',
  activationNotFound:
    '激活服务上没有这台机器的凭据：请把设备 UID 发给供应商核对补录，然后重新提交',
  activationRateLimited: '激活服务暂时拒绝了本次请求（请求过于频繁）：请过一会儿再试',
  activationMaintenance: '激活服务正在维护：请稍后重试',
  activationServerError: '激活服务出错了：请稍后重试；一直失败请联系供应商',
  activationInvalidRequest:
    '激活服务拒绝了这份注册信息：请核对带 * 的字段后重新提交（若反复出现，说明网站的字段规则已更新）',
  activationCodeRequired: '激活服务要求提供订单号 / 激活码：请升级上位机，或联系供应商',
  activationInvalidUid: '设备 UID 不是合法的 24 位十六进制：请重新连接机械臂后重试',
  activationConsentRequired: '请先勾选同意发送注册信息',
  activationMissingContact: '注册信息没填完：带 * 的字段都要填',
  activationBadName: '姓名不符合要求：只能是文字，2–32 个字，不能含数字',
  activationBadPhone: '手机号不符合要求：需为 11 位手机号',
  activationBadEmail: '邮箱不符合要求：格式不正确',
  activationContactTooLong:
    '注册信息有一项过长：请核对姓名、手机号、单位、邮箱、微信号、地区、行业与用途说明的长度',
  activationBadResponse: '激活服务的应答不可用：请稍后重试',
  licenseUnreadable: '凭据文件不可用：请确认是供应商签发的 lic.json',
  licenseUnsupportedFormat:
    '凭据文件的格式版本比当前上位机新：请升级上位机，或换一份与它匹配的凭据',
  licenseUidMismatch: '这份凭据不是当前这台机器的：请用发给本机 UID 的那一份',
  activationDeviceUidUnavailable:
    '读不到设备的授权记录：无法确认这台机器，已停止发送。请检查 USB 链路后重试',
  activationFirmwareUnsupported: '这台固件没有授权功能（需要 1.8.0 及以上）：请升级固件',
  // ---- 固件升级 ----
  upgradeBusy: '固件升级正在进行：设备已交给 bootloader，请等它结束（或取消）后再操作',
  firmwareUpgradeRefused: '升级没有开始：{{message}}',
  firmwareImageRejected: '这份固件镜像不能用：{{message}}',
  firmwareUpgradeFailed: '固件升级失败：{{message}}',
  firmwareImageUnreadable:
    '读不出这份镜像：它既不是合法的 Intel HEX，也不是 .bin。请向供应商索取官方的 .hex',
  firmwareImageNotAtBase:
    '镜像的起始地址不是 0x08000000：应用只能烧到那里。请确认选的是固件而不是别的固件段',
  firmwareImageTooLarge: '镜像超出控制器 1 MB 的 Flash：请确认选对了文件',
  firmwareImageCoversProtected:
    '镜像覆盖了许可证与出厂标定所在的扇区（擦掉不可恢复）：这份镜像不能用，请向供应商索取正确的固件',
  firmwareConfirmRequired: '缺少确认：升级会先失能，机械臂失去支撑会下垂，需要先确认',
  firmwareEngineUnavailable:
    '这台机器上没有可用的 USB 烧录引擎：{{message}}（需要 pyusb 与 libusb；Windows 上还要装 ST 的 WinUSB 驱动）',
  firmwareArmEnabled: '机械臂没有失能，已中止：带着使能进 bootloader 会让电机松开、臂下垂',
  firmwareDfuNotEntered:
    '控制器没有接受进入 bootloader 的请求（登记被撤销或未执行）：机械臂原样可用，确认已失能后重试',
  firmwareDfuAbsent:
    '进入 bootloader 后没有找到 DFU 设备（0483:DF11）：请检查 USB 线；Windows 上需要 ST 的 WinUSB 驱动',
  firmwareDfuPermission:
    '打不开 DFU 设备（权限不足）：板子已经在 bootloader 里，但当前用户没有权限访问它。Linux 上需要一条 udev 规则：SUBSYSTEM=="usb", ATTR{idVendor}=="0483", ATTR{idProduct}=="df11", MODE="0666"',
  firmwareFlashFailed:
    '烧录失败：{{message}}。设备已被尽量擦回空白，可以直接重试；若反复失败需要 SWD 探针救机',
  firmwareReconnectFailed:
    '固件已经写入并通过读回校验，但没能重新连上控制器：{{message}}',
  firmwareCancelled: '升级已取消（若已进入烧录相位，取消不再生效）',
  // ---- 笛卡尔规划与固件命令门禁 ----
  cartesianPlanFailed:
    '笛卡尔路径规划失败：路点不可达、越限位或轨迹不成立，机械臂未移动。请调整路点后重试',
  ikFailed: '逆运动学无解：目标位姿不可达，或相邻路点关节解跳变过大。请调整位姿后重试',
  cartReplyLost:
    '笛卡尔运动应答丢失，结局未知：机械臂可能已经移动。请先回读当前位姿确认，不要直接重发',
  invalidCommand: '命令参数非法：请检查目标值、路点数量与速度范围',
  cartInFlight: '已有一条笛卡尔运动在途：请等待它结束或先停止，再发起新的运动',
  zeroGActive: '零重力模式进行中，该运动被拒绝：请先退出零重力再操作',
  motionSuperseded: '这条运动已被新的运动指令接管（不是故障）',
  unsupportedByFirmware: '当前固件不支持这条命令：请升级控制器固件',
  trajectoryReplayFailed: '轨迹回放失败：{{message}}',
  jointJogFailed: '关节点动失败：{{message}}',
  unknownError: '操作失败：{{message}}',
}

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '')
}

function extractInfo(err: unknown): DaemonErrorInfo | null {
  if (!err || typeof err !== 'object') return null
  // ArmCommandError：错误对象挂在 `err` 字段上
  const direct = (err as { err?: unknown }).err
  if (direct && typeof direct === 'object') return direct as DaemonErrorInfo
  const maybeKind = (err as { kind?: unknown }).kind
  if (typeof maybeKind === 'string') return err as DaemonErrorInfo
  return null
}

/**
 * 这次失败是否就是「机械臂未激活，固件拒绝使能」（ERR{0x10,0x08}）。
 * 顶栏报警据此给出「去激活」入口 —— 只认这一条码，不靠文案反推。
 */
export function isActivationRequiredError(err: unknown): boolean {
  const info = extractInfo(err)
  return info?.cmd === 16 && info?.code === 8
}

/**
 * 把 daemon 回传的结构化错误（`err.kind` / `err.msg` / `err.code`）转换为
 * 操作员友好的多语言提示。传入普通 Error / 字符串时原样返回其消息。
 */
export function formatArmError(err: unknown): string {
  if (err == null) return ''
  const info = extractInfo(err)
  const rawMsg =
    info?.msg ??
    (typeof err === 'string' ? err : err instanceof Error ? err.message : String(err))
  const rawMsgTrimmed = (rawMsg ?? '').trim()
  const msg =
    i18n && typeof i18n.language === 'string' && i18n.language.startsWith('en') && info?.msgEn
      ? info.msgEn.trim()
      : rawMsgTrimmed

  const t = (key: string, options?: Record<string, unknown>) => {
    if (i18n && typeof i18n.t === 'function') {
      return i18n.t(`common:errors.${key}`, options)
    }
    return ''
  }

  const kind = info?.kind
  if (!msg && !kind) return ''
  // 判据优先级: 固件拒绝码 > 激活的短码 > 异常类名。
  // 拒绝码只说"被拒了"的通用情况由类名兜底，短码才说清激活失败在哪一步。
  const key =
    REJECTED_KEYS[`${info?.cmd}:${info?.code}`] ??
    (info?.reason ? REASON_KEYS[info.reason] : undefined) ??
    (kind ? KIND_KEYS[kind] : undefined)
  if (key) {
    // CommandRejectedError：固件逐命令错误码（存在时带上）。这句后缀也要跟语言走 —— 主句
    // 翻成了英文而后缀仍是「（错误码 9）」，操作员看到的就是一句话里两种语言。
    const translatedSuffix =
      info?.code == null ? '' : t('codeSuffix', { code: info.code })
    const vars: Record<string, string> = {
      message: msg,
      code:
        translatedSuffix && !translatedSuffix.startsWith('common:errors.')
          ? translatedSuffix
          : '',
    }
    const translated = t(key, vars)
    // i18next 找不到 key 时会原样返回 key，据此回退到内置中文。
    if (translated && !translated.startsWith('common:errors.')) return translated
    // 兜底的中文整句自带中文后缀（`FALLBACK_ZH.codeSuffix`）。
    return interpolate(FALLBACK_ZH[key] ?? FALLBACK_ZH.unknownError, {
      message: msg,
      code: info?.code != null ? interpolate(FALLBACK_ZH.codeSuffix, { code: String(info.code) }) : '',
    })
  }

  if (msg) return msg
  const fallback = t('unknownError', { message: kind ?? '' }) || ''
  return fallback.startsWith('common:errors.') ? '' : fallback
}

/**
 * 升级**终局帧**里的短码 → 可读文案。
 *
 * 为什么单独一个入口：`firmware_result` 是**广播帧**（不是 `res` 的 `err` 对象），
 * 所以它没有 `kind`/`cmd`/`code`，只有 `reason` + `msg`。复用同一张 `REASON_KEYS`
 * 是刻意的 —— 一个短码在两条路上必须是**同一句话**，否则操作员会看到自相矛盾的解释。
 *
 * 认不出的短码退回 `fallback`（守护进程写的那句中文），不吞掉。
 */
export function formatFirmwareReason(reason: string | null | undefined,
                                      fallback: string): string {
  if (!reason) return fallback
  const key = REASON_KEYS[reason]
  if (!key) return fallback || reason
  const translated = i18n && typeof i18n.t === 'function'
    ? i18n.t(`common:errors.${key}`)
    : ''
  if (translated && !String(translated).startsWith('common:errors.')) {
    return String(translated)
  }
  return FALLBACK_ZH[key] ?? fallback
}
