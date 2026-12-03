import { open, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { Float64Builder } from '../../core/arrays.js';
import { TsaError, parseError } from '../../core/errors.js';
import { quantileSorted } from '../../core/numeric.js';
import { sliceBounds } from '../../core/timeAxis.js';
import {
  emptyTick,
  type ChannelInfo,
  type ChannelStats,
  type DType,
  type FormatAdapter,
  type GroupInfo,
  type OpenOptions,
  type ReadChannelOptions,
  type SeriesData,
  type SeriesFile,
  type TickInfo,
} from '../types.js';
import { isBlankRow, parseCsvText, streamCsvRows } from './parser.js';

const DELIMITERS = [',', ';', '\t', '|'] as const;
const HEAD_BYTES = 64 * 1024;
const MISSING_VALUES = new Set(['', 'nan', 'n/a', 'na', 'null', 'none', '-', 'inf', '-inf', 'infinity', '-infinity']);

const TIME_HINTS = new Set([
  'time',
  't',
  'timestamp',
  'ts',
  'datetime',
  'date',
  'zeit',
  'seconds',
  'sec',
  's',
  'elapsed',
  'elapsedtime',
  'absolutetime',
  '时间',
  '时间戳',
  '时刻',
  '绝对时间',
]);

const ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const CLOCK_RE = /^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/;

type TimeMode = 'number' | 'iso' | 'clock' | 'index';

interface ColumnAccumulator {
  nonEmpty: number;
  numeric: number;
  min: number;
  max: number;
  sum: number;
  sumSq: number;
  integers: boolean;
}

function newAccumulator(): ColumnAccumulator {
  return { nonEmpty: 0, numeric: 0, min: Infinity, max: -Infinity, sum: 0, sumSq: 0, integers: true };
}

/** `Engine Speed [rpm]` / `Coolant Temp (degC)` -> 名称 + 单位。 */
export function splitUnit(label: string): { name: string; unit: string | null } {
  const match = /^(.*?)\s*[[(]\s*([^\]()]*?)\s*[\])]\s*$/.exec(label);
  if (match && match[1] && match[2]) {
    return { name: match[1].trim(), unit: match[2].trim() || null };
  }
  return { name: label.trim(), unit: null };
}

function normalizeHeader(label: string): string {
  return label
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, '')
    .replace(/[\s_.\-/]+/g, '');
}

function looksNumeric(value: string): boolean {
  const t = value.trim();
  if (t === '') return false;
  return Number.isFinite(Number(t));
}

function parseCell(raw: string | undefined): number {
  if (raw === undefined) return NaN;
  const t = raw.trim();
  if (MISSING_VALUES.has(t.toLowerCase())) return NaN;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

function parseClock(value: string): number {
  const parts = value.split(':').map((p) => Number(p));
  if (parts.length < 2 || parts.some((p) => !Number.isFinite(p))) return NaN;
  const [h, m, s = 0] = parts as [number, number, number?];
  return h * 3600 + m * 60 + s;
}

function detectDelimiter(text: string): string {
  let best = ',';
  let bestScore = -1;
  for (const delimiter of DELIMITERS) {
    const rows = parseCsvText(text, delimiter).slice(0, 8).filter((r) => r.length > 1);
    if (rows.length < 2) continue;
    const counts = rows.map((r) => r.length);
    const consistent = counts.every((c) => c === counts[0]);
    const score = (consistent ? 1000 : 0) + Math.min(counts[0]!, 50);
    if (score > bestScore) {
      bestScore = score;
      best = delimiter;
    }
  }
  return best;
}

function detectHeader(rows: string[][]): boolean {
  const first = rows[0];
  if (!first) return true;
  if (rows.length < 2) return first.some((cell) => !looksNumeric(cell));
  const second = rows[1]!;
  const firstNumeric = first.filter(looksNumeric).length;
  const secondNumeric = second.filter(looksNumeric).length;
  if (firstNumeric === 0) return true;
  if (firstNumeric === first.length) return false;
  return secondNumeric > firstNumeric;
}

function detectTimeColumn(
  header: string[] | null,
  dataRows: string[][],
  explicit: string | undefined,
): number {
  if (explicit !== undefined && explicit !== '') {
    if (/^\d+$/.test(explicit)) {
      const idx = Number(explicit);
      if (idx >= 0) return idx;
    }
    if (header) {
      const target = normalizeHeader(explicit);
      const idx = header.findIndex((h) => normalizeHeader(h) === target);
      if (idx >= 0) return idx;
    }
    throw new TsaError(
      'E_USAGE',
      `time column "${explicit}" not found`,
      'pass a column name as written in the header, or a 0-based column index',
    );
  }

  if (header) {
    for (let i = 0; i < header.length; i++) {
      if (TIME_HINTS.has(normalizeHeader(header[i]!))) return i;
    }
  }

  // 退化：首列数值且严格递增 -> 视为时间
  if (dataRows.length >= 2) {
    let prev = NaN;
    let monotonic = true;
    for (const row of dataRows.slice(0, 10)) {
      const value = parseCell(row[0]);
      if (!Number.isFinite(value)) {
        monotonic = false;
        break;
      }
      if (Number.isFinite(prev) && value <= prev) monotonic = false;
      prev = value;
    }
    if (monotonic) return 0;
  }

  return -1;
}

function detectTimeMode(sample: string | undefined): TimeMode {
  if (sample === undefined) return 'number';
  const value = sample.trim();
  if (ISO_RE.test(value)) return 'iso';
  if (CLOCK_RE.test(value)) return 'clock';
  return 'number';
}

const TIME_UNIT_SCALE: Record<string, number> = {
  s: 1,
  sec: 1,
  second: 1,
  seconds: 1,
  ms: 1e-3,
  msec: 1e-3,
  us: 1e-6,
  'µs': 1e-6,
  ns: 1e-9,
  min: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hours: 3600,
};

function scaleForTimeUnit(unit: string | null): number | null {
  if (!unit) return null;
  return TIME_UNIT_SCALE[unit.trim().toLowerCase()] ?? null;
}

function scaleForTimeMagnitude(maxAbs: number): number {
  if (maxAbs >= 1e17) return 1e-9; // ns
  if (maxAbs >= 1e14) return 1e-6; // us
  if (maxAbs >= 1e11) return 1e-3; // ms
  return 1;
}

function tickFromDiffs(diffs: Float64Array, scale: number): TickInfo {
  const n = diffs.length;
  if (n === 0) return emptyTick();
  const sorted = Float64Array.from(diffs).sort();
  const median = quantileSorted(sorted, 0.5) * scale;
  const p01 = quantileSorted(sorted, 0.01) * scale;
  const p99 = quantileSorted(sorted, 0.99) * scale;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += diffs[i]!;
  const jitterRatio = median > 0 ? (p99 - p01) / median : 0;
  return {
    nominal: median,
    median,
    mean: (sum / n) * scale,
    min: sorted[0]! * scale,
    max: sorted[n - 1]! * scale,
    jitterRatio,
    regularity: n < 2 ? 'unknown' : jitterRatio < 0.01 ? 'uniform' : jitterRatio < 0.25 ? 'jittered' : 'irregular',
  };
}

async function readHead(filePath: string, bytes: number): Promise<Buffer> {
  const fh = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytes);
    const { bytesRead } = await fh.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export class CsvFile implements SeriesFile {
  readonly formatId = 'csv';
  readonly formatVersion: string | null = null;

  private readonly colByPath = new Map<string, number>();

  private constructor(
    readonly path: string,
    readonly sizeBytes: number,
    readonly startTime: number | null,
    readonly groups: GroupInfo[],
    private readonly channels: ChannelInfo[],
    private readonly delimiter: string,
    private readonly hasHeader: boolean,
    private readonly width: number,
    private readonly timeColumn: number,
    private readonly timeMode: TimeMode,
    private readonly timeScale: number,
    private readonly timeOffset: number,
    private readonly rowCount: number,
    private readonly monotonicTime: boolean,
    private readonly columnStats: Map<number, ChannelStats>,
  ) {}

  static async open(filePath: string, options?: OpenOptions): Promise<CsvFile> {
    const info = await stat(filePath);
    const extension = extname(filePath).toLowerCase();
    const formatOptions = options?.formatOptions ?? {};

    const headBuffer = await readHead(filePath, HEAD_BYTES);
    const headText = headBuffer.toString('utf8');
    if (headText.trim() === '') {
      throw new TsaError('E_EMPTY', `file "${filePath}" is empty`);
    }

    const explicitDelimiterRaw = typeof formatOptions.delimiter === 'string' ? formatOptions.delimiter : undefined;
    const explicitDelimiter =
      explicitDelimiterRaw === undefined
        ? undefined
        : explicitDelimiterRaw === '\\t' || explicitDelimiterRaw.toLowerCase() === 'tab'
          ? '\t'
          : explicitDelimiterRaw;
    const delimiter =
      explicitDelimiter ??
      (extension === '.tsv' ? '\t' : detectDelimiter(headText));

    const headRows = parseCsvText(headText, delimiter).filter((row) => !isBlankRow(row));
    if (headRows.length === 0) {
      throw new TsaError('E_EMPTY', `file "${filePath}" contains no rows`);
    }

    const explicitHasHeader = formatOptions.hasHeader;
    const hasHeader = typeof explicitHasHeader === 'boolean' ? explicitHasHeader : detectHeader(headRows);
    const header = hasHeader ? headRows[0]! : null;
    const width = Math.max(...headRows.map((r) => r.length));
    if (width === 0) throw new TsaError('E_EMPTY', `file "${filePath}" contains no columns`);

    const sampleRows = headRows.slice(hasHeader ? 1 : 0, hasHeader ? 20 : 19);
    const timeColumn = detectTimeColumn(header, sampleRows, typeof formatOptions.timeColumn === 'string' ? formatOptions.timeColumn : undefined);
    if (timeColumn >= width) {
      throw new TsaError('E_USAGE', `time column index ${timeColumn} is out of range (file has ${width} columns)`);
    }

    let timeMode: TimeMode = 'index';
    if (timeColumn >= 0) {
      const sample = sampleRows.map((r) => r[timeColumn]).find((v) => v !== undefined && v.trim() !== '');
      timeMode = detectTimeMode(sample);
    }

    const accumulators: ColumnAccumulator[] = Array.from({ length: width }, newAccumulator);
    const dtBuilder = new Float64Builder();
    let rowCount = 0;
    let tFirst = NaN;
    let tLast = NaN;
    let tMin = Infinity;
    let tMax = -Infinity;
    let monotonic = true;
    let sawHeader = !hasHeader;
    let lineNumber = 0;

    for await (const rawRow of streamCsvRows(filePath, delimiter)) {
      lineNumber++;
      if (isBlankRow(rawRow)) continue;
      if (!sawHeader) {
        sawHeader = true;
        continue;
      }

      const row = rawRow.length >= width ? rawRow : [...rawRow, ...new Array(width - rawRow.length).fill('')];
      if (row.length > width) {
        throw parseError(
          `line ${lineNumber} has ${row.length} fields, header has ${width}`,
          'check the delimiter or quote escaping (--delimiter)',
        );
      }

      for (let j = 0; j < width; j++) {
        const raw = row[j];
        const acc = accumulators[j]!;
        if (raw === undefined || raw.trim() === '') continue;
        acc.nonEmpty++;
        const value = parseCell(raw);
        if (Number.isFinite(value)) {
          acc.numeric++;
          acc.sum += value;
          acc.sumSq += value * value;
          if (value < acc.min) acc.min = value;
          if (value > acc.max) acc.max = value;
          if (!Number.isInteger(value)) acc.integers = false;
        }
      }

      let t: number;
      if (timeMode === 'index') {
        t = rowCount;
      } else {
        const raw = row[timeColumn];
        t = raw === undefined ? NaN : timeMode === 'number' ? Number(raw.trim()) : timeMode === 'iso' ? Date.parse(raw) / 1000 : parseClock(raw.trim());
      }

      if (Number.isFinite(t)) {
        if (rowCount === 0) tFirst = t;
        if (Number.isFinite(tLast)) {
          const d = t - tLast;
          dtBuilder.push(d);
          if (d < 0) monotonic = false;
        }
        tLast = t;
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
      }

      rowCount++;
    }

    if (rowCount === 0) {
      throw new TsaError('E_EMPTY', `file "${filePath}" has a header but no data rows`);
    }

    const maxAbs = Math.max(Math.abs(tMin), Math.abs(tMax));
    const declaredUnit = timeColumn >= 0 && header ? splitUnit(header[timeColumn] ?? '').unit : null;
    const declaredScale = scaleForTimeUnit(declaredUnit);
    const timeScale =
      timeMode === 'number' ? (declaredScale ?? scaleForTimeMagnitude(maxAbs)) : 1;
    const absolute = timeMode === 'iso' || (timeMode === 'number' && maxAbs * timeScale >= 1e9);
    const timeOffset = absolute ? tFirst * timeScale : 0;
    const startTime = absolute ? tFirst * timeScale : null;

    const axisStart = tMin * timeScale - timeOffset;
    const axisEnd = tMax * timeScale - timeOffset;
    const tick = tickFromDiffs(dtBuilder.view(), timeScale);

    const groupName = 'group0';
    const timeChannelName = timeMode === 'index' ? 'time' : header?.[timeColumn]?.trim() || `col${timeColumn}`;
    const usedNames = new Map<string, number>();

    const makePath = (name: string): string => {
      const count = usedNames.get(name) ?? 0;
      usedNames.set(name, count + 1);
      return count === 0 ? `${groupName}.${name}` : `${groupName}.${name}#${count + 1}`;
    };

    const channels: ChannelInfo[] = [];
    const colByPath = new Map<string, number>();

    for (let j = 0; j < width; j++) {
      const rawLabel = header?.[j] ?? (timeMode === 'index' && j === 0 ? 'time' : `col${j}`);
      const { name: label, unit } = splitUnit(rawLabel);
      const name = label || `col${j}`;
      const acc = accumulators[j]!;
      const isTime = j === timeColumn;
      const numeric = isTime || (acc.nonEmpty > 0 && acc.numeric >= acc.nonEmpty * 0.9);
      const dtype: DType = isTime
        ? 'float64'
        : numeric
          ? acc.integers && acc.nonEmpty > 0
            ? 'int64'
            : 'float64'
          : acc.nonEmpty === 0
            ? 'unknown'
            : 'string';
      const path = makePath(name);
      const info: ChannelInfo = {
        name,
        path,
        unit: isTime ? 's' : unit,
        dtype,
        role: isTime ? 'time' : 'signal',
        numeric,
        samples: rowCount,
        tStart: axisStart,
        tEnd: axisEnd,
        group: 0,
        timeChannel: timeChannelName,
        comment: isTime && timeMode === 'index' ? 'synthetic row index' : null,
      };
      channels.push(info);
      colByPath.set(path, j);
    }

    if (timeMode === 'index') {
      const path = makePath('time');
      channels.unshift({
        name: 'time',
        path,
        unit: 's',
        dtype: 'float64',
        role: 'time',
        numeric: true,
        samples: rowCount,
        tStart: axisStart,
        tEnd: axisEnd,
        group: 0,
        timeChannel: 'time',
        comment: 'synthetic row index',
      });
      colByPath.set(path, -1);
    }

    const groups: GroupInfo[] = [
      {
        index: 0,
        dataGroup: 0,
        name: null,
        channels: channels.length,
        samples: rowCount,
        timeChannel: timeChannelName,
        time: {
          start: axisStart,
          end: axisEnd,
          duration: axisEnd - axisStart,
          samples: rowCount,
          unit: 's',
          tick,
          monotonic,
        },
      },
    ];

    const columnStats = new Map<number, ChannelStats>();
    for (let j = 0; j < width; j++) {
      const acc = accumulators[j]!;
      columnStats.set(j, {
        count: acc.numeric,
        min: acc.numeric > 0 ? acc.min : null,
        max: acc.numeric > 0 ? acc.max : null,
        mean: acc.numeric > 0 ? acc.sum / acc.numeric : null,
      });
    }

    const file = new CsvFile(
      filePath,
      info.size,
      startTime,
      groups,
      channels,
      delimiter,
      hasHeader,
      width,
      timeColumn,
      timeMode,
      timeScale,
      timeOffset,
      rowCount,
      monotonic,
      columnStats,
    );
    for (const [path, col] of colByPath) file.colByPath.set(path, col);
    return file;
  }

  listChannels(): ChannelInfo[] {
    return this.channels;
  }

  async readChannel(name: string, options?: ReadChannelOptions): Promise<SeriesData> {
    const channel = this.channels.find((c) => c.path === name || c.name === name);
    if (!channel) {
      throw new TsaError('E_SIGNAL_NOT_FOUND', `channel "${name}" not found`);
    }
    if (!channel.numeric) {
      throw new TsaError('E_NOT_NUMERIC', `channel "${channel.name}" is not numeric`, 'use tsa read --format csv to inspect raw values');
    }

    const column = this.colByPath.get(channel.path) ?? -1;
    const tBuilder = new Float64Builder(Math.max(1024, this.rowCount));
    const yBuilder = new Float64Builder(Math.max(1024, this.rowCount));

    let dataIndex = 0;
    let sawHeader = !this.hasHeader;
    const end = options?.end;

    for await (const rawRow of streamCsvRows(this.path, this.delimiter)) {
      if (isBlankRow(rawRow)) continue;
      if (!sawHeader) {
        sawHeader = true;
        continue;
      }
      const row = rawRow.length >= this.width ? rawRow : [...rawRow, ...new Array(this.width - rawRow.length).fill('')];

      const t = this.timeAt(row, dataIndex);
      dataIndex++;
      if (!Number.isFinite(t)) continue;
      if (end !== undefined && this.monotonicTime && t > end) break;

      tBuilder.push(t);
      yBuilder.push(column < 0 ? t : parseCell(row[column]));
    }

    const tAll = tBuilder.view();
    const yAll = yBuilder.view();
    const { lo, hi } = sliceBounds(tAll, options?.start, options?.end);

    return {
      t: tAll.subarray(lo, hi),
      y: yAll.subarray(lo, hi),
      unit: channel.unit,
      totalSamples: this.rowCount,
    };
  }

  async computeStats(channelNames: string[]): Promise<Map<string, ChannelStats>> {
    const result = new Map<string, ChannelStats>();
    const wanted = new Map<number, { name: string; min: number; max: number; sum: number; count: number }>();

    for (const name of channelNames) {
      const channel = this.channels.find((c) => c.path === name || c.name === name);
      if (!channel) continue;
      if (channel.role === 'time') {
        result.set(name, {
          count: channel.samples,
          min: channel.tStart,
          max: channel.tEnd,
          mean: null,
        });
        continue;
      }
      const column = this.colByPath.get(channel.path);
      if (column === undefined || column < 0 || !channel.numeric) {
        result.set(name, { count: 0, min: null, max: null, mean: null });
        continue;
      }
      const cached = this.columnStats.get(column);
      if (cached) {
        result.set(name, cached);
        continue;
      }
      wanted.set(column, { name, min: Infinity, max: -Infinity, sum: 0, count: 0 });
    }

    if (wanted.size > 0) {
      let sawHeader = !this.hasHeader;
      for await (const rawRow of streamCsvRows(this.path, this.delimiter)) {
        if (isBlankRow(rawRow)) continue;
        if (!sawHeader) {
          sawHeader = true;
          continue;
        }
        for (const [column, acc] of wanted) {
          const value = parseCell(rawRow[column]);
          if (!Number.isFinite(value)) continue;
          acc.count++;
          acc.sum += value;
          if (value < acc.min) acc.min = value;
          if (value > acc.max) acc.max = value;
        }
      }
      for (const acc of wanted.values()) {
        result.set(acc.name, {
          count: acc.count,
          min: acc.count > 0 ? acc.min : null,
          max: acc.count > 0 ? acc.max : null,
          mean: acc.count > 0 ? acc.sum / acc.count : null,
        });
      }
    }

    return result;
  }

  async close(): Promise<void> {
    // 每次读取都独立打开文件流，无需释放句柄
  }

  private timeAt(row: string[], dataIndex: number): number {
    if (this.timeMode === 'index') return dataIndex;
    const raw = row[this.timeColumn];
    if (raw === undefined) return NaN;
    const value =
      this.timeMode === 'number'
        ? Number(raw.trim())
        : this.timeMode === 'iso'
          ? Date.parse(raw) / 1000
          : parseClock(raw.trim());
    if (!Number.isFinite(value)) return NaN;
    return value * this.timeScale - this.timeOffset;
  }
}

export const csvAdapter: FormatAdapter = {
  id: 'csv',
  displayName: 'CSV / delimited text',
  extensions: ['.csv', '.tsv', '.txt'],
  capabilities: {
    units: true,
    absoluteTime: true,
    multipleTimeAxes: false,
    lazyRead: false,
    compressed: false,
  },
  sniff(head, ctx) {
    const extension = extname(ctx.path).toLowerCase();
    if (extension === '.csv' || extension === '.tsv' || extension === '.txt') return 0.9;
    if (head.length === 0) return 0;
    let printable = 0;
    let separators = 0;
    for (const byte of head) {
      if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127) || byte >= 0x80) printable++;
      if (byte === 44 || byte === 59 || byte === 124 || byte === 9) separators++;
    }
    return printable / head.length > 0.95 && separators > 5 ? 0.5 : 0;
  },
  async open(filePath, options) {
    return CsvFile.open(filePath, options);
  },
};