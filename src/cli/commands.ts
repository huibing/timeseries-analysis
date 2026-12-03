import { decimate, type DecimateMethod } from '../core/decimate.js';
import { detect, type DetectorType, type Sensitivity } from '../core/detect.js';
import { ERROR_CODE_TABLE, TsaError, usage } from '../core/errors.js';
import { computeQuality, computeStats } from '../core/stats.js';
import { computeTimeAxis, findGaps } from '../core/timeAxis.js';
import { listAdapters, openFile } from '../formats/registry.js';
import { emptyTick, type ChannelInfo, type OpenOptions, type SeriesFile, type TimeAxisInfo } from '../formats/types.js';
import { TOOL_NAME, TOOL_VERSION } from '../version.js';
import { GLOBAL_OPTIONS, optionSchema, type CommandSpec, type RunContext } from './args.js';
import { channelWithStats, fileInfo, formatName, groupSummary, SCHEMA_VERSION, toIso } from './output.js';
import { globToRegExp, parseTimeOption, resolveChannel } from './resolve.js';

function openOptions(ctx: RunContext): OpenOptions {
  const formatOptions: Record<string, unknown> = {};
  if (typeof ctx.options['time-column'] === 'string') formatOptions.timeColumn = ctx.options['time-column'];
  if (typeof ctx.options.delimiter === 'string') formatOptions.delimiter = ctx.options.delimiter;
  if (ctx.options.header === false) formatOptions.hasHeader = false;
  return { formatOptions };
}

async function withFile<T>(ctx: RunContext, fn: (file: SeriesFile) => Promise<T>): Promise<T> {
  const path = ctx.positionals[0];
  if (!path) throw usage('missing file argument');
  const { file } = await openFile(path, openOptions(ctx));
  try {
    return await fn(file);
  } finally {
    await file.close();
  }
}

function emptyAxis(): TimeAxisInfo {
  return { start: 0, end: 0, duration: 0, samples: 0, unit: 's', tick: emptyTick(), monotonic: true };
}

function metaOf(file: SeriesFile): Record<string, unknown> {
  return { file: file.path.split(/[\\/]/).pop(), format: file.formatId };
}

function numericOption(ctx: RunContext, name: string): number | undefined {
  const value = ctx.options[name];
  return typeof value === 'number' ? value : undefined;
}

function addAbsoluteRange(
  ctx: RunContext,
  file: SeriesFile,
  range: { start: number; end: number },
): Record<string, unknown> {
  if (ctx.options.absolute !== true || file.startTime === null) return {};
  return {
    startIso: toIso(file.startTime + range.start),
    endIso: toIso(file.startTime + range.end),
  };
}

const inspectCommand: CommandSpec = {
  name: 'inspect',
  summary: '文件概览：格式、信号数、时间范围、采样 tick',
  usage: 'inspect <file> [--signals]',
  args: [{ name: 'file', required: true, description: '测量文件（.mf4 / .csv）' }],
  options: [{ name: 'signals', type: 'boolean', default: false, description: '输出完整信号名列表（默认最多 50 个）' }],
  examples: ['tsa inspect run.mf4', 'tsa inspect run.mf4 --signals'],
  async run(ctx) {
    return withFile(ctx, async (file) => {
      await file.ensureTimeAxes?.();
      const channels = file.listChannels();
      const groups = file.groups;
      const signals = channels.filter((c) => c.role === 'signal');

      const primary = groups.reduce<typeof groups[number] | undefined>(
        (best, group) => (best === undefined || group.samples > best.samples ? group : best),
        undefined,
      );
      const base = primary?.time ?? emptyAxis();

      const starts = groups
        .map((g) => g.time?.start)
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      const ends = groups
        .map((g) => g.time?.end)
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      const start = starts.length > 0 ? Math.min(...starts) : base.start;
      const end = ends.length > 0 ? Math.max(...ends) : base.end;

      const timeAxis: TimeAxisInfo = {
        ...base,
        start,
        end,
        duration: end - start,
        samples: base.samples,
      };

      const names = signals.map((s) => s.name);
      const includeAll = ctx.options.signals === true;
      const shown = includeAll ? names : names.slice(0, 50);

      return {
        data: {
          file: { ...fileInfo(file), formatName: formatName(file) },
          timeAxis,
          counts: {
            dataGroups: new Set(groups.map((g) => g.dataGroup)).size,
            channelGroups: groups.length,
            channels: channels.length,
            signals: signals.length,
            timeChannels: groups.filter((g) => g.timeChannel !== null).length,
            samples: groups.reduce((sum, g) => sum + g.samples, 0),
          },
          groups: groups.map((g) => ({ ...groupSummary([g])[0], timeAxis: g.time })),
          signals: shown,
          signalsTotal: names.length,
          signalsTruncated: shown.length < names.length,
          hint: 'run `tsa signals <file>` for channel details, `tsa describe <file> --signal <name>` for one signal',
        },
        meta: metaOf(file),
      };
    });
  },
};

const signalsCommand: CommandSpec = {
  name: 'signals',
  summary: '列出信号（名称、单位、样本数、时间范围、min/max）',
  usage: 'signals <file> [--filter <glob>] [--limit N] [--offset N] [--sort field] [--no-stats]',
  args: [{ name: 'file', required: true, description: '测量文件' }],
  options: [
    { name: 'filter', type: 'string', description: '名称通配符，如 "*Temp*"（大小写不敏感）' },
    { name: 'limit', type: 'number', default: 200, description: '返回条数' },
    { name: 'offset', type: 'number', default: 0, description: '跳过条数' },
    { name: 'sort', type: 'enum', values: ['name', 'samples', 'tstart', 'unit'], default: 'name', description: '排序字段' },
    { name: 'stats', type: 'boolean', default: true, description: '是否计算 min/max/mean（大文件可 --no-stats）' },
  ],
  examples: ['tsa signals run.mf4', 'tsa signals run.mf4 --filter "*Temp*" --limit 20'],
  async run(ctx) {
    return withFile(ctx, async (file) => {
      await file.ensureTimeAxes?.();
      const filter = typeof ctx.options.filter === 'string' ? ctx.options.filter : undefined;
      const limit = numericOption(ctx, 'limit') ?? 200;
      const offset = numericOption(ctx, 'offset') ?? 0;
      const sort = String(ctx.options.sort ?? 'name');

      let channels = file.listChannels();
      if (filter) {
        const re = globToRegExp(filter);
        channels = channels.filter((c) => re.test(c.name) || re.test(c.path));
      }

      const sorted = [...channels].sort((a, b) => {
        switch (sort) {
          case 'samples':
            return b.samples - a.samples || a.name.localeCompare(b.name);
          case 'tstart':
            return (a.tStart ?? 0) - (b.tStart ?? 0) || a.name.localeCompare(b.name);
          case 'unit':
            return (a.unit ?? '').localeCompare(b.unit ?? '') || a.name.localeCompare(b.name);
          default:
            return a.name.localeCompare(b.name);
        }
      });

      const page = sorted.slice(offset, offset + limit);
      const stats =
        ctx.options.stats !== false && file.computeStats
          ? await file.computeStats(page.map((c) => c.path))
          : undefined;

      return {
        data: {
          file: fileInfo(file),
          total: channels.length,
          returned: page.length,
          offset,
          limit,
          signals: page.map((c) => channelWithStats(c, stats?.get(c.path))),
        },
        meta: metaOf(file),
      };
    });
  },
};

const describeCommand: CommandSpec = {
  name: 'describe',
  summary: '单信号画像：时间轴质量、缺口、统计、恒定段',
  usage: 'describe <file> --signal <name> [--start s] [--end s] [--max-points N]',
  args: [{ name: 'file', required: true, description: '测量文件' }],
  options: [
    { name: 'signal', alias: 's', type: 'string', description: '信号名 / 全路径 / 唯一前缀' },
    { name: 'start', type: 'string', description: '起始时间（秒或 ISO-8601）' },
    { name: 'end', type: 'string', description: '结束时间（秒或 ISO-8601）' },
    { name: 'max-points', type: 'number', default: 0, description: '>0 时先抽稀再分析' },
  ],
  examples: ['tsa describe run.mf4 -s VehicleSpeed'],
  async run(ctx) {
    const signal = ctx.options.signal;
    if (typeof signal !== 'string' || signal === '') throw usage('missing required option "--signal"');
    return withFile(ctx, async (file) => {
      const channel = resolveChannel(file, signal);
      if (!channel.numeric) {
        throw new TsaError('E_NOT_NUMERIC', `signal "${channel.name}" is not numeric`, 'use `tsa read --format csv` to inspect raw values');
      }

      const start = parseTimeOption(ctx.options.start, file, '--start');
      const end = parseTimeOption(ctx.options.end, file, '--end');
      const maxPoints = numericOption(ctx, 'max-points') ?? 0;

      let data = await file.readChannel(channel.path, { start, end });
      if (data.y.length === 0) {
        throw new TsaError('E_EMPTY', `no samples for "${channel.name}" in the requested time window`);
      }
      if (maxPoints > 0 && data.y.length > maxPoints) {
        const reduced = decimate(data.t, data.y, maxPoints, 'minmax');
        data = { ...data, t: reduced.t, y: reduced.y };
      }

      const axis = computeTimeAxis(data.t);
      const gapScan = findGaps(data.t, axis.tick.median ?? 0, 5, 20);
      const stats = computeStats(data.t, data.y);
      const quality = computeQuality(data.t, data.y);

      let duplicateTimestamps = 0;
      for (let i = 1; i < data.t.length; i++) {
        if (data.t[i] === data.t[i - 1]) duplicateTimestamps++;
      }

      return {
        data: {
          file: fileInfo(file),
          signal: {
            ...channel,
            min: stats.min,
            max: stats.max,
            mean: stats.mean,
          },
          range: { start: axis.start, end: axis.end, duration: axis.duration },
          timeAxis: {
            ...axis,
            duplicateTimestamps,
            gaps: gapScan.gaps,
            gapsTotal: gapScan.total,
            gapsTruncated: gapScan.truncated,
          },
          stats,
          quality,
        },
        meta: metaOf(file),
      };
    });
  },
};

const readCommand: CommandSpec = {
  name: 'read',
  summary: '读取信号样本（默认保极值抽稀）',
  usage: 'read <file> --signal <name> [--start s] [--end s] [--max-points N] [--method minmax|lttb|stride|none]',
  args: [{ name: 'file', required: true, description: '测量文件' }],
  options: [
    { name: 'signal', alias: 's', type: 'string', description: '信号名 / 全路径 / 唯一前缀' },
    { name: 'start', type: 'string', description: '起始时间（秒或 ISO-8601）' },
    { name: 'end', type: 'string', description: '结束时间（秒或 ISO-8601）' },
    { name: 'max-points', type: 'number', default: 2000, description: '返回上限，0 表示不抽稀' },
    {
      name: 'method',
      type: 'enum',
      values: ['minmax', 'lttb', 'stride', 'none'],
      default: 'minmax',
      description: '抽稀算法（minmax 保留极值）',
    },
  ],
  examples: ['tsa read run.mf4 -s VehicleSpeed --start 3 --end 4 --max-points 200', 'tsa read run.csv -s speed --format csv'],
  async run(ctx) {
    const signal = ctx.options.signal;
    if (typeof signal !== 'string' || signal === '') throw usage('missing required option "--signal"');
    return withFile(ctx, async (file) => {
      const channel = resolveChannel(file, signal);
      if (!channel.numeric) {
        throw new TsaError('E_NOT_NUMERIC', `signal "${channel.name}" is not numeric`, 'use `tsa read --format csv` on a numeric column');
      }
      const start = parseTimeOption(ctx.options.start, file, '--start');
      const end = parseTimeOption(ctx.options.end, file, '--end');
      const maxPoints = numericOption(ctx, 'max-points') ?? 2000;
      const method = String(ctx.options.method ?? 'minmax') as DecimateMethod;

      const data = await file.readChannel(channel.path, { start, end });
      if (data.y.length === 0) {
        throw new TsaError('E_EMPTY', `no samples for "${channel.name}" in the requested time window`);
      }

      const reduced = decimate(data.t, data.y, maxPoints, method);
      const points: Array<[number, number]> = new Array(reduced.t.length);
      for (let i = 0; i < reduced.t.length; i++) points[i] = [reduced.t[i]!, reduced.y[i]!];

      return {
        data: {
          file: fileInfo(file),
          signal: channel.name,
          path: channel.path,
          unit: channel.unit,
          range: { start: data.t[0]!, end: data.t[data.t.length - 1]! },
          total: data.t.length,
          returned: points.length,
          decimated: reduced.decimated,
          method: reduced.decimated ? method : 'none',
          points,
          ...addAbsoluteRange(ctx, file, { start: data.t[0]!, end: data.t[data.t.length - 1]! }),
        },
        meta: metaOf(file),
      };
    });
  },
};

const statsCommand: CommandSpec = {
  name: 'stats',
  summary: '统计量：min/max/mean/std/分位数/斜率/积分',
  usage: 'stats <file> --signal <name> [--start s] [--end s]',
  args: [{ name: 'file', required: true, description: '测量文件' }],
  options: [
    { name: 'signal', alias: 's', type: 'string', description: '信号名 / 全路径 / 唯一前缀' },
    { name: 'start', type: 'string', description: '起始时间（秒或 ISO-8601）' },
    { name: 'end', type: 'string', description: '结束时间（秒或 ISO-8601）' },
  ],
  examples: ['tsa stats run.mf4 -s CoolantTemp'],
  async run(ctx) {
    const signal = ctx.options.signal;
    if (typeof signal !== 'string' || signal === '') throw usage('missing required option "--signal"');
    return withFile(ctx, async (file) => {
      const channel = resolveChannel(file, signal);
      if (!channel.numeric) {
        throw new TsaError('E_NOT_NUMERIC', `signal "${channel.name}" is not numeric`);
      }
      const start = parseTimeOption(ctx.options.start, file, '--start');
      const end = parseTimeOption(ctx.options.end, file, '--end');
      const data = await file.readChannel(channel.path, { start, end });
      if (data.y.length === 0) throw new TsaError('E_EMPTY', `no samples for "${channel.name}" in the requested time window`);

      const stats = computeStats(data.t, data.y);
      return {
        data: {
          file: fileInfo(file),
          signal: channel.name,
          path: channel.path,
          unit: channel.unit,
          range: { start: data.t[0]!, end: data.t[data.t.length - 1]! },
          ...stats,
          missing: data.totalSamples - data.t.length,
          ...addAbsoluteRange(ctx, file, { start: data.t[0]!, end: data.t[data.t.length - 1]! }),
        },
        meta: metaOf(file),
      };
    });
  },
};

const DETECTORS: DetectorType[] = ['step', 'spike', 'gap', 'flatline', 'oscillation'];

const detectCommand: CommandSpec = {
  name: 'detect',
  summary: '突变 / 尖峰 / 缺口 / 卡死检测',
  usage: 'detect <file> --signal <name> [--detectors step,spike,...] [--sensitivity low|medium|high] [--threshold k]',
  args: [{ name: 'file', required: true, description: '测量文件' }],
  options: [
    { name: 'signal', alias: 's', type: 'string', description: '信号名 / 全路径 / 唯一前缀' },
    { name: 'detectors', type: 'string', default: 'step,spike,gap,flatline', description: '启用的检测器（逗号分隔）' },
    { name: 'sensitivity', type: 'enum', values: ['low', 'medium', 'high'], default: 'medium', description: '灵敏度预设' },
    { name: 'threshold', type: 'number', description: '鲁棒 sigma 倍数，覆盖 --sensitivity' },
    { name: 'window', type: 'number', description: '局部电平窗口（样本数）' },
    { name: 'min-duration', type: 'number', description: '事件最短持续时间（秒）' },
    { name: 'gap-factor', type: 'number', default: 5, description: '缺口判定倍数（相对中位 tick）' },
    { name: 'max-events', type: 'number', default: 200, description: '事件上限' },
    { name: 'start', type: 'string', description: '起始时间（秒或 ISO-8601）' },
    { name: 'end', type: 'string', description: '结束时间（秒或 ISO-8601）' },
  ],
  examples: ['tsa detect run.mf4 -s VehicleSpeed', 'tsa detect run.mf4 -s VehicleSpeed --sensitivity high --detectors step,spike'],
  async run(ctx) {
    const signal = ctx.options.signal;
    if (typeof signal !== 'string' || signal === '') throw usage('missing required option "--signal"');

    const rawDetectors = String(ctx.options.detectors ?? 'step,spike,gap,flatline')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const invalid = rawDetectors.filter((d) => !DETECTORS.includes(d as DetectorType));
    if (invalid.length > 0) {
      throw usage(`unknown detector(s): ${invalid.join(', ')}`, `allowed: ${DETECTORS.join(', ')}`);
    }

    return withFile(ctx, async (file) => {
      const channel = resolveChannel(file, signal);
      if (!channel.numeric) {
        throw new TsaError('E_NOT_NUMERIC', `signal "${channel.name}" is not numeric`);
      }
      const start = parseTimeOption(ctx.options.start, file, '--start');
      const end = parseTimeOption(ctx.options.end, file, '--end');
      const data = await file.readChannel(channel.path, { start, end });
      if (data.y.length === 0) throw new TsaError('E_EMPTY', `no samples for "${channel.name}" in the requested time window`);

      const result = detect(data.t, data.y, {
        detectors: rawDetectors as DetectorType[],
        sensitivity: String(ctx.options.sensitivity ?? 'medium') as Sensitivity,
        threshold: numericOption(ctx, 'threshold'),
        window: numericOption(ctx, 'window'),
        minDuration: numericOption(ctx, 'min-duration'),
        gapFactor: numericOption(ctx, 'gap-factor'),
        maxEvents: numericOption(ctx, 'max-events'),
      });

      return {
        data: {
          file: fileInfo(file),
          signal: channel.name,
          path: channel.path,
          unit: channel.unit,
          range: { start: data.t[0]!, end: data.t[data.t.length - 1]!, samples: data.t.length },
          params: result.params,
          events: result.events,
          trend: result.trend,
          oscillation: result.oscillation,
          summary: result.summary,
          truncated: result.truncated,
          ...addAbsoluteRange(ctx, file, { start: data.t[0]!, end: data.t[data.t.length - 1]! }),
        },
        meta: metaOf(file),
      };
    });
  },
};

const formatsCommand: CommandSpec = {
  name: 'formats',
  summary: '列出已注册的文件格式及其能力',
  usage: 'formats',
  args: [],
  options: [],
  examples: ['tsa formats'],
  async run() {
    return {
      data: {
        formats: listAdapters().map((adapter) => ({
          id: adapter.id,
          displayName: adapter.displayName,
          extensions: adapter.extensions,
          capabilities: adapter.capabilities,
          experimental: adapter.experimental ?? false,
        })),
      },
    };
  },
};

export const COMMANDS: CommandSpec[] = [
  formatsCommand,
  inspectCommand,
  signalsCommand,
  describeCommand,
  readCommand,
  statsCommand,
  detectCommand,
];

const schemaCommand: CommandSpec = {
  name: 'schema',
  summary: '输出机器可读的命令 / 参数 / 错误码描述',
  usage: 'schema',
  args: [],
  options: [],
  examples: ['tsa schema'],
  async run() {
    return {
      data: {
        schemaVersion: SCHEMA_VERSION,
        tool: { name: TOOL_NAME, version: TOOL_VERSION },
        globalOptions: GLOBAL_OPTIONS.map(optionSchema),
        commands: COMMANDS.map((command) => ({
          name: command.name,
          summary: command.summary,
          usage: command.usage,
          args: command.args,
          options: command.options.map(optionSchema),
          examples: command.examples,
        })),
        errorCodes: ERROR_CODE_TABLE,
        formats: listAdapters().map((adapter) => ({
          id: adapter.id,
          extensions: adapter.extensions,
          capabilities: adapter.capabilities,
        })),
      },
    };
  },
};

COMMANDS.push(schemaCommand);

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find((command) => command.name === name);
}