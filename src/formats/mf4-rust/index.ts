/**
 * MDF4 适配器（Rust 引擎）。
 *
 * 与 `src/formats/mdf4` 实现同一个 `SeriesFile` 契约，差别只在底层解析器：
 * 这里把 `mf4_parse`（Rust）编译成 `mf4-bridge` 子进程，通过 NDJSON 通信。
 *
 * 默认不启用。开启方式：
 *   tsa inspect run.mf4 --engine rust
 *   TSA_MF4_ENGINE=rust tsa inspect run.mf4
 */
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { TsaError } from '../../core/errors.js';
import { computeStats as computeCoreStats } from '../../core/stats.js';
import { computeTimeAxis } from '../../core/timeAxis.js';
import type {
  ChannelInfo,
  ChannelStats,
  DType,
  FormatAdapter,
  GroupInfo,
  OpenOptions,
  ReadChannelOptions,
  SeriesData,
  SeriesFile,
} from '../types.js';
import { BridgeClient, decodeFloat64, isRustEngineEnabled } from './bridge.js';

interface BridgeChannel {
  path: string;
  name: string;
  unit: string | null;
  comment: string | null;
  dtype: DType;
  numeric: boolean;
  samples: number;
  group: number;
  dataGroup: number;
  channelGroup: number;
  channelIndex: number;
}

interface BridgeGroup {
  index: number;
  dataGroup: number;
  channelGroup: number;
  name: string | null;
  samples: number;
  master: string | null;
  masterUnit: string | null;
  comment: string | null;
}

interface OpenResult {
  format: string;
  formatVersion: string | null;
  startTime: number | null;
  groups: BridgeGroup[];
  channels: BridgeChannel[];
}

interface ReadResult {
  total: number;
  returned: number;
  dtype: DType;
  numeric: boolean;
  t?: string;
  y?: string;
  strings?: string[];
  range: { start: number | null; end: number | null };
}

interface ChannelRef {
  dg: number;
  cg: number;
  cn: number;
  master: boolean;
}

export class Mf4RustFile implements SeriesFile {
  readonly formatId = 'mdf4';

  private constructor(
    readonly path: string,
    readonly sizeBytes: number,
    readonly startTime: number | null,
    readonly formatVersion: string | null,
    readonly groups: GroupInfo[],
    private readonly channels: ChannelInfo[],
    private readonly refs: Map<string, ChannelRef>,
    private readonly timePaths: Map<number, string>,
    private readonly client: BridgeClient,
  ) {}

  static async open(filePath: string, _options?: OpenOptions): Promise<Mf4RustFile> {
    const info = await stat(filePath);
    const client = BridgeClient.start();
    try {
      const opened = await client.request<OpenResult>({ cmd: 'open', path: filePath });
      const groups: GroupInfo[] = [];
      const channels: ChannelInfo[] = [];
      const refs = new Map<string, ChannelRef>();
      const timePaths = new Map<number, string>();

      for (const group of opened.groups) {
        let channelCount = 0;
        if (group.master) {
          const timePath = `group${group.index}.${group.master}`;
          channels.push({
            name: group.master,
            path: timePath,
            unit: group.masterUnit ?? 's',
            dtype: 'float64',
            role: 'time',
            numeric: true,
            samples: group.samples,
            tStart: null,
            tEnd: null,
            group: group.index,
            timeChannel: group.master,
            comment: null,
          });
          refs.set(timePath, { dg: group.dataGroup, cg: group.channelGroup, cn: 0, master: true });
          timePaths.set(group.index, timePath);
          channelCount += 1;
        }
        for (const channel of opened.channels.filter((item) => item.group === group.index)) {
          channels.push({
            name: channel.name,
            path: channel.path,
            unit: channel.unit,
            dtype: channel.dtype,
            role: 'signal',
            numeric: channel.numeric,
            samples: channel.samples,
            tStart: null,
            tEnd: null,
            group: group.index,
            timeChannel: group.master,
            comment: channel.comment,
          });
          refs.set(channel.path, {
            dg: channel.dataGroup,
            cg: channel.channelGroup,
            cn: channel.channelIndex,
            master: false,
          });
          channelCount += 1;
        }

        groups.push({
          index: group.index,
          dataGroup: group.dataGroup,
          name: group.name,
          channels: channelCount,
          samples: group.samples,
          timeChannel: group.master,
          time: null,
        });
      }

      return new Mf4RustFile(
        filePath,
        info.size,
        opened.startTime,
        opened.formatVersion,
        groups,
        channels,
        refs,
        timePaths,
        client,
      );
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  listChannels(): ChannelInfo[] {
    return this.channels;
  }

  async ensureTimeAxes(): Promise<void> {
    for (const group of this.groups) {
      if (group.time) continue;
      const timePath = this.timePaths.get(group.index);
      const ref = timePath ? this.refs.get(timePath) : undefined;
      if (!ref) continue;
      const result = await this.client.request<ReadResult>({
        cmd: 'read',
        dg: ref.dg,
        cg: ref.cg,
        master: true,
      });
      const axis = computeTimeAxis(decodeFloat64(result.t ?? ''));
      group.time = axis;
      for (const channel of this.channels) {
        if (channel.group !== group.index) continue;
        channel.tStart = axis.start;
        channel.tEnd = axis.end;
      }
    }
  }

  async readChannel(path: string, options?: ReadChannelOptions): Promise<SeriesData> {
    const ref = this.refs.get(path);
    const channel = this.channels.find((item) => item.path === path);
    if (!ref || !channel) {
      throw new TsaError('E_SIGNAL_NOT_FOUND', `signal "${path}" not found`);
    }
    if (!channel.numeric) {
      throw new TsaError(
        'E_NOT_NUMERIC',
        `signal "${channel.name}" is not numeric`,
        'use `tsa read --format csv` to inspect raw values',
      );
    }

    const result = await this.client.request<ReadResult>({
      cmd: 'read',
      dg: ref.dg,
      cg: ref.cg,
      cn: ref.cn,
      master: ref.master || undefined,
      start: options?.start,
      end: options?.end,
    });

    const t = decodeFloat64(result.t ?? '');
    const y = decodeFloat64(result.y ?? '');
    return { t, y, unit: channel.unit, totalSamples: result.total };
  }

  async computeStats(channelPaths: string[]): Promise<Map<string, ChannelStats>> {
    const result = new Map<string, ChannelStats>();
    for (const path of channelPaths) {
      try {
        const data = await this.readChannel(path);
        const stats = computeCoreStats(data.t, data.y);
        result.set(path, {
          count: stats.valid,
          min: stats.min,
          max: stats.max,
          mean: stats.mean,
        });
      } catch {
        result.set(path, { count: 0, min: null, max: null, mean: null });
      }
    }
    return result;
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export const mdf4RustAdapter: FormatAdapter = {
  id: 'mdf4-rust',
  displayName: 'ASAM MDF4 (Rust)',
  extensions: ['.mf4', '.mdf'],
  experimental: true,
  capabilities: {
    units: true,
    absoluteTime: true,
    multipleTimeAxes: true,
    lazyRead: true,
    compressed: true,
  },
  sniff(head, ctx) {
    if (!isRustEngineEnabled()) return 0;
    if (head.length >= 8) {
      const header = Buffer.from(head.subarray(0, 8)).toString('latin1');
      if (header === 'MDF     ' || header === 'UnFinMF ') return 1.5;
    }
    const extension = extname(ctx.path).toLowerCase();
    return extension === '.mf4' || extension === '.mdf' ? 0.85 : 0;
  },
  async open(filePath, options) {
    return Mf4RustFile.open(filePath, options);
  },
};