/**
 * timeseries-analysis 公共 API。
 *
 * 作为库使用时：
 *   import { registerBuiltinFormats, openFile } from 'timeseries-analysis';
 *   registerBuiltinFormats();
 *   const { file } = await openFile('run.mf4');
 */
export type {
  ChannelInfo,
  ChannelRole,
  ChannelStats,
  DType,
  FormatAdapter,
  FormatCapabilities,
  GroupInfo,
  OpenOptions,
  ReadChannelOptions,
  Regularity,
  SeriesData,
  SeriesFile,
  TickInfo,
  TimeAxisInfo,
} from './formats/types.js';

export { emptyTick } from './formats/types.js';
export { listAdapters, openFile, registerAdapter, supportedExtensions } from './formats/registry.js';
export { registerBuiltinFormats, csvAdapter, mdf4Adapter, mdf4RustAdapter } from './formats/builtin.js';
export { Mf4RustFile } from './formats/mf4-rust/index.js';
export { findBridge as findMf4Bridge, isRustEngineEnabled } from './formats/mf4-rust/bridge.js';

export { computeTimeAxis, findGaps, sliceBounds } from './core/timeAxis.js';
export { computeQuality, computeStats } from './core/stats.js';
export { decimate } from './core/decimate.js';
export { detect, medianDt, resolveParams } from './core/detect.js';
export type {
  DetectEvent,
  DetectOptions,
  DetectResult,
  DetectorType,
  OscillationInfo,
  Sensitivity,
  TrendInfo,
} from './core/detect.js';
export type { Gap, GapScan } from './core/timeAxis.js';
export type { ConstantRun, Percentiles, QualityInfo, SummaryStats } from './core/stats.js';

export { TsaError, ERROR_CODE_TABLE } from './core/errors.js';
export type { ErrorCode, ErrorPayload } from './core/errors.js';

export { TOOL_NAME, TOOL_VERSION } from './version.js';