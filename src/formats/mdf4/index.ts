import { open as fsOpen, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { Float64Builder } from '../../core/arrays.js';
import { TsaError } from '../../core/errors.js';
import { computeTimeAxis, sliceBounds } from '../../core/timeAxis.js';
import { withSilencedConsole } from '../../util/console.js';
import {
  type ChannelInfo,
  type ChannelStats,
  type DType,
  type FormatAdapter,
  type GroupInfo,
  type OpenOptions,
  type ReadChannelOptions,
  type SeriesData,
  type SeriesFile,
} from '../types.js';
import { loadMdfModule, type MdfChannel, type MdfFile, type MdfModule } from './module.js';

const TIME_CACHE_LIMIT = 5_000_000;

/** 把 `FileHandle` 包装成 MDF 读取器需要的 File 形状（只需 name/size/slice）。 */
class FileSource {
  constructor(
    private readonly fh: FileHandle,
    readonly name: string,
    readonly size: number,
  ) {}

  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    const from = Math.max(0, Math.min(start, this.size));
    const to = Math.max(from, Math.min(end, this.size));
    return {
      arrayBuffer: async (): Promise<ArrayBuffer> => {
        const length = to - from;
        if (length === 0) return new ArrayBuffer(0);
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await this.fh.read(buffer, offset, length - offset, from + offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + offset);
      },
    };
  }
}

interface ChannelRecord {
  info: ChannelInfo;
  channel: MdfChannel;
  groupIndex: number;
  convert: ((value: number) => number | string) | undefined;
}

interface GroupState {
  info: GroupInfo;
  timeRecord: ChannelRecord | null;
  timeConvert: ((value: number) => number | string) | undefined;
  records: ChannelRecord[];
}

function dtypeOf(channel: MdfChannel): DType {
  if (channel.numberType === 1) return 'int64';
  if (channel.numberType === 2) return 'uint64';
  return 'float64';
}

function applyConversion(
  values: Float64Array,
  convert: ((value: number) => number | string) | undefined,
): Float64Array {
  if (!convert) return values;
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const result = convert(values[i]!);
    out[i] = typeof result === 'number' ? result : NaN;
  }
  return out;
}

function formatVersion(version: number): string {
  const major = Math.floor(version / 100);
  const minor = version % 100;
  return `${major}.${String(minor).padStart(2, '0')}`;
}

export class Mdf4File implements SeriesFile {
  readonly formatId = 'mdf4';
  readonly formatVersion: string;
  readonly startTime: number | null;

  private readonly timeCache = new Map<number, Float64Array>();

  private constructor(
    readonly path: string,
    readonly sizeBytes: number,
    private readonly fh: FileHandle,
    private readonly module: MdfModule,
    private readonly mdf: MdfFile,
    readonly groups: GroupInfo[],
    private readonly states: GroupState[],
    private readonly records: ChannelRecord[],
  ) {
    this.formatVersion = formatVersion(mdf.version);
    this.startTime = mdf.startTime !== undefined && mdf.startTime > 0 ? mdf.startTime : null;
  }

  static async open(filePath: string, options?: OpenOptions): Promise<Mdf4File> {
    const info = await stat(filePath);
    const fh = await fsOpen(filePath, 'r');
    try {
      const module = await loadMdfModule();
      const source = new FileSource(fh, basename(filePath), info.size);
      const mdf = await withSilencedConsole(() =>
        module.openMdfFile(source, {
          onProgress: (count) => options?.onProgress?.(`indexed ${count} channels`),
        }),
      );

      const groups: GroupInfo[] = [];
      const states: GroupState[] = [];
      const records: ChannelRecord[] = [];
      const usedPaths = new Map<string, number>();

      const dataGroups = mdf.getGroups();
      for (let dataGroupIndex = 0; dataGroupIndex < dataGroups.length; dataGroupIndex++) {
        const dataGroup = dataGroups[dataGroupIndex]!;
        for (const channelGroup of dataGroup.channelGroups) {
          const groupIndex = groups.length;
          const groupName = channelGroup.name?.trim() || `group${groupIndex}`;
          const timeChannel =
            channelGroup.channels.find(
              (ch) => ch.channelType === module.ChannelType.Time || ch.channelType === module.ChannelType.VirtualTime,
            ) ?? null;

          const groupRecords: ChannelRecord[] = [];
          let timeRecord: ChannelRecord | null = null;
          let timeConvert: ((value: number) => number | string) | undefined;

          for (let j = 0; j < channelGroup.channels.length; j++) {
            const channel = channelGroup.channels[j]!;
            const rawName = channel.name?.trim() || `ch${j}`;
            const count = usedPaths.get(`${groupName}.${rawName}`) ?? 0;
            usedPaths.set(`${groupName}.${rawName}`, count + 1);
            const path = count === 0 ? `${groupName}.${rawName}` : `${groupName}.${rawName}#${count + 1}`;

            const unit = await channel.getUnit();
            const conversion = await channel.getConversion();
            const isTime = channel === timeChannel;
            const numeric = conversion.textValues.length === 0;
            const convert =
              conversion.conversion !== null ? module.deserializeConversion(conversion) : undefined;

            const record: ChannelRecord = {
              groupIndex,
              channel,
              convert,
              info: {
                name: rawName,
                path,
                unit: unit ?? conversion.unit,
                dtype: dtypeOf(channel),
                role: isTime ? 'time' : 'signal',
                numeric,
                samples: channelGroup.rowCount,
                tStart: null,
                tEnd: null,
                group: groupIndex,
                timeChannel: timeChannel ? timeChannel.name?.trim() || 'time' : null,
                comment: null,
              },
            };
            groupRecords.push(record);
            records.push(record);
            if (isTime) {
              timeRecord = record;
              timeConvert = convert;
            }
          }

          states.push({
            info: {
              index: groupIndex,
              dataGroup: dataGroupIndex,
              name: channelGroup.name?.trim() || null,
              channels: channelGroup.channels.length,
              samples: channelGroup.rowCount,
              timeChannel: timeRecord?.info.name ?? null,
              time: null,
            },
            timeRecord,
            timeConvert,
            records: groupRecords,
          });
          groups.push(states[states.length - 1]!.info);
        }
      }

      return new Mdf4File(filePath, info.size, fh, module, mdf, groups, states, records);
    } catch (err) {
      await fh.close();
      if (err instanceof TsaError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new TsaError(
        'E_PARSE',
        `failed to open MDF file: ${message}`,
        'the file may be corrupt, or use an unsupported compression/feature',
      );
    }
  }

  listChannels(): ChannelInfo[] {
    return this.records.map((r) => r.info);
  }

  async ensureTimeAxes(): Promise<void> {
    for (const state of this.states) {
      if (state.info.time !== null) continue;
      const record = state.timeRecord;
      if (!record) continue;
      const [raw] = await this.readValues([record]);
      const t = applyConversion(raw, state.timeConvert);
      const axis = computeTimeAxis(t);
      state.info.time = axis;
      for (const r of state.records) {
        r.info.tStart = axis.start;
        r.info.tEnd = axis.end;
      }
      if (t.length <= TIME_CACHE_LIMIT) this.timeCache.set(state.info.index, t);
    }
  }

  async readChannel(name: string, options?: ReadChannelOptions): Promise<SeriesData> {
    const record = this.records.find((r) => r.info.path === name || r.info.name === name);
    if (!record) throw new TsaError('E_SIGNAL_NOT_FOUND', `channel "${name}" not found`);
    if (!record.info.numeric) {
      throw new TsaError(
        'E_NOT_NUMERIC',
        `channel "${record.info.name}" is a text/enum channel and cannot be analysed numerically`,
      );
    }

    const state = this.states[record.groupIndex];
    if (!state) throw new TsaError('E_INTERNAL', `missing group state for channel "${name}"`);

    let t = this.timeCache.get(record.groupIndex);
    let y: Float64Array;

    if (t) {
      const [raw] = await this.readValues([record]);
      y = applyConversion(raw, record.convert);
    } else {
      if (!state.timeRecord) {
        throw new TsaError('E_PARSE', `channel "${record.info.name}" has no time channel`);
      }
      const [rawT, rawY] = await this.readValues([state.timeRecord, record]);
      t = applyConversion(rawT, state.timeConvert);
      y = applyConversion(rawY, record.convert);
      if (t.length <= TIME_CACHE_LIMIT) this.timeCache.set(record.groupIndex, t);
    }

    const totalSamples = Math.min(t.length, y.length);
    const { lo, hi } = sliceBounds(t, options?.start, options?.end);

    return {
      t: t.subarray(lo, hi),
      y: y.subarray(lo, hi),
      unit: record.info.unit,
      totalSamples,
    };
  }

  async computeStats(channelNames: string[]): Promise<Map<string, ChannelStats>> {
    const result = new Map<string, ChannelStats>();
    const byGroup = new Map<number, ChannelRecord[]>();

    for (const name of channelNames) {
      const record = this.records.find((r) => r.info.path === name || r.info.name === name);
      if (!record) continue;
      if (record.info.role === 'time') {
        await this.ensureTimeAxes();
        const axis = this.states[record.groupIndex]?.info.time;
        result.set(name, {
          count: record.info.samples,
          min: axis?.start ?? null,
          max: axis?.end ?? null,
          mean: null,
        });
        continue;
      }
      if (!record.info.numeric) {
        result.set(name, { count: 0, min: null, max: null, mean: null });
        continue;
      }
      const list = byGroup.get(record.groupIndex) ?? [];
      list.push(record);
      byGroup.set(record.groupIndex, list);
    }

    for (const list of byGroup.values()) {
      const arrays = await this.readValues(list);
      for (let i = 0; i < list.length; i++) {
        const record = list[i]!;
        const values = applyConversion(arrays[i]!, record.convert);
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        let count = 0;
        for (let k = 0; k < values.length; k++) {
          const v = values[k]!;
          if (!Number.isFinite(v)) continue;
          count++;
          sum += v;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        result.set(record.info.path, {
          count,
          min: count > 0 ? min : null,
          max: count > 0 ? max : null,
          mean: count > 0 ? sum / count : null,
        });
      }
    }

    return result;
  }

  async close(): Promise<void> {
    this.timeCache.clear();
    await this.fh.close();
  }

  private async readValues(records: ChannelRecord[]): Promise<Float64Array[]> {
    const builders = records.map(() => new Float64Builder(4096));
    const requests = records.map((record, index) => ({
      channel: record.channel,
      buffer: {
        push: (value: number | bigint) => {
          builders[index]!.push(typeof value === 'bigint' ? Number(value) : value);
        },
      },
    }));

    try {
      await withSilencedConsole(() => this.mdf.read(requests));
    } catch (err) {
      if (err instanceof TsaError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new TsaError('E_PARSE', `failed to decode MDF channel data: ${message}`);
    }

    return builders.map((builder) => builder.toArray());
  }
}

export const mdf4Adapter: FormatAdapter = {
  id: 'mdf4',
  displayName: 'ASAM MDF4',
  extensions: ['.mf4', '.mdf'],
  capabilities: {
    units: true,
    absoluteTime: true,
    multipleTimeAxes: true,
    lazyRead: true,
    compressed: true,
  },
  sniff(head, ctx) {
    if (head.length >= 8) {
      const header = Buffer.from(head.subarray(0, 8)).toString('latin1');
      if (header === 'MDF     ' || header === 'UnFinMF ') return 1;
    }
    const extension = extname(ctx.path).toLowerCase();
    return extension === '.mf4' || extension === '.mdf' ? 0.8 : 0;
  },
  async open(filePath, options) {
    return Mdf4File.open(filePath, options);
  },
};