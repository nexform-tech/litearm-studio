export {
  armClient,
  conflictingArmDevice,
  isMotionSuperseded,
  manualMayOwnArm,
  MotionSupersededError,
  normalizeLicense,
  OWNERSHIP_HANDSHAKE_WAIT_MS,
} from './client'
export type {
  ActivationContact,
  ActivationRequest,
  ArmCommandError,
  ConnectConflict,
  ConnInfo,
  ConnectionStatus,
  HelloInfo,
  OwnershipDevice,
  OwnershipSnapshot,
  JointParams,
  LicenseRecord,
  LicenseSnapshot,
  MovelResult,
  Pose6,
  RobotState,
  TrajectoryRecordProgress,
  TrajectoryRecordResult,
  TrajectoryReplayPhase,
  TrajectoryReplayProgress,
  TrajectoryReplayResult,
  TrajectoryReplaySample,
} from './client'
export { formatArmError, formatFirmwareReason } from './errors'
export type { DaemonErrorInfo } from './errors'
export {
  FIRMWARE_PHASE_KEYS,
  fileToBase64,
  normalizeFirmwareProgress,
  normalizeFirmwareResult,
  normalizeFirmwareStatus,
} from './firmware'
export type {
  FirmwareImageSummary,
  FirmwareProgress,
  FirmwareResult,
  FirmwareStatus,
} from './firmware'
export { DEFAULT_JOINT_COUNT, MAX_JOINT_COUNT, jointIndexes, resolveJointCount, useJointCount } from './axes'
export {
  EMPTY_ZEROING_STATE,
  ZEROING_AXES_DEFAULT,
  ZEROING_FW_MIN,
  firmwareSupportsZeroing,
  normalizeZeroingState,
  zeroingErrorDetail,
  zeroingErrorReason,
  zeroingResultIsOk,
} from './zeroing'
export type {
  ZeroingAxisResult,
  ZeroingErrorState,
  ZeroingMode,
  ZeroingState,
} from './zeroing'
export { useArmConnection } from './useArmConnection'
export { useArmPorts } from './useArmPorts'
export type { ArmPortsState } from './useArmPorts'
export { useArmState } from './useArmState'
export { useArmConflict, useGripperConflict, useManualMayOwnArm, useOwnership } from './useOwnership'
export { useArmMetrics } from './useArmMetrics'
export type { SeriesSample, MetricSeries, MetricChip, MetricType, ArmMetricsReturn, UseArmMetricsOptions } from './useArmMetrics'
export { GripperClient, gripperClient, normalizeGripperState } from './gripperClient'
export type {
  LocalizedText,
  TuningApplyResult,
  TuningAsymmetry,
  TuningCatalog,
  TuningDiff,
  TuningFfBit,
  TuningFileSource,
  TuningGlobalParam,
  TuningHyyApplyResult,
  TuningHyyPreview,
  TuningJointParam,
  TuningModel,
  TuningModelCatalog,
  TuningModelStatus,
  TuningMotionParam,
  TuningMotionRow,
  TuningPresetPreview,
  TuningRelationRule,
  TuningSnapshot,
  TuningValidationRules,
} from './tuning'
export type {
  CalibrationSource,
  GripperAlert,
  GripperBusy,
  GripperCalibProgress,
  GripperConnInfo,
  GripperState,
  MotionSettings,
} from './gripperClient'
export { DaemonSocket } from './socket'
export type { CommandError, SocketLifecycle } from './socket'
export { gripperFail, useGripperAlerts, useGripperCalibration, useGripperChannels, useGripperConnection, useGripperState } from './useGripper'
