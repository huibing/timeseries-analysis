/**
 * 格式适配器契约。
 *
 * 命令层与分析层只依赖这里的类型；任何格式细节都必须封装在 `SeriesFile` 之后。
 * 新增格式见 docs/format-adapters.md。
 */

export type DType = 'float64' | 'float32' | 'int64' | 'uint64' | 'int' | 'uint' | 'bool' | 'string' | 'unknown';
export type ChannelRole = 'signal' | 'time';
export type Regularity = 'uniform' | 'jittered' | 'irregular' | 'unknown';

export interface TickInfo {
  /** 标称采样间隔（秒），取中位数 */
  nominal: number | null;
  median: number | null;
  mean: number | null;
  min: number | null;
  max: number | null;
  /** (p99 - p01) / median，0 表示完全等间隔 */
  jitterRatio: number;
  regularity: Regularity;
}

export function emptyTick(): TickInfo {
  return { nominal: null, median: null, mean: null, min: null, max: null, jitterRatio: 0, regularity: 'unknown' };
}

export interface TimeAxisInfo {
  start: number;
  end: number;
  duration: number;
  samples: number;
  unit: 's';
  tick: TickInfo;
  monotonic: boolean;
}

export interface GroupInfo {
  index: number;
  /** 所属 data group 索引（MDF4 一个 data group 可含多个 channel group） */
  dataGroup: number;
  name: string | null;
  channels: number;
  samples: number;
  timeChannel: string | null;
  /** 未调用 ensureTimeAxes() 前可能为 null */
  time: TimeAxisInfo | null;
}

export interface ChannelInfo {
  name: string;
  /** `<group>.<name>`，文件内唯一，用于消歧 */
  path: string;
  unit: string | null;
  dtype: DType;
  role: ChannelRole;
  numeric: boolean;
  samples: number;
  tStart: number | null;
  tEnd: number | null;
  group: number;
  timeChannel: string | null;
  comment: string | null;
}

export interface ReadChannelOptions {
  /** 起始时间（秒，相对该通道首个样本） */
  start?: number;
  /** 结束时间（秒，含边界） */
  end?: number;
}

export interface SeriesData {
  t: Float64Array;
  y: Float64Array;
  unit: string | null;
  /** 裁剪前的样本总数 */
  totalSamples: number;
}

export interface ChannelStats {
  count: number;
  min: number | null;
  max: number | null;
  mean: number | null;
}

export interface SeriesFile {
  readonly path: string;
  readonly formatId: string;
  readonly formatVersion: string | null;
  readonly sizeBytes: number;
  /** 记录起始绝对时间（Unix 秒），无则 null */
  readonly startTime: number | null;
  readonly groups: GroupInfo[];

  listChannels(): ChannelInfo[];

  /**
   * 读取一个通道。返回的 `t` 与 `y` 等长，`t` 为秒且单调不减。
   * 缺失值以 NaN 表示。实现可以读取全量后按 start/end 裁剪。
   */
  readChannel(name: string, options?: ReadChannelOptions): Promise<SeriesData>;

  /** 可选：批量统计，允许实现做单遍优化 */
  computeStats?(channelNames: string[]): Promise<Map<string, ChannelStats>>;

  /** 可选：补全 groups[].time（可能触发一次时间通道扫描） */
  ensureTimeAxes?(): Promise<void>;

  close(): Promise<void>;
}

export interface FormatCapabilities {
  units: boolean;
  absoluteTime: boolean;
  multipleTimeAxes: boolean;
  lazyRead: boolean;
  compressed: boolean;
}

export interface OpenOptions {
  /** 进度回调，仅用于 stderr 提示 */
  onProgress?: (message: string) => void;
  /** 格式专属选项（如 CSV 的 delimiter / timeColumn），由适配器自行解释 */
  formatOptions?: Record<string, unknown>;
}

export interface FormatAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly extensions: string[];
  readonly capabilities: FormatCapabilities;
  readonly experimental?: boolean;

  /**
   * 内容探测。`head` 为文件前 4 KiB。
   * 1 = 魔数完全匹配；0 = 明确不是；0.5 = 扩展名匹配但内容未验证。
   */
  sniff(head: Uint8Array, ctx: { path: string; size: number }): number;

  open(path: string, options?: OpenOptions): Promise<SeriesFile>;
}