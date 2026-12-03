import { writeFile } from 'node:fs/promises';
import type { ChannelInfo, ChannelStats, GroupInfo, SeriesFile } from '../formats/types.js';
import type { DetectEvent } from '../core/detect.js';
import type { SummaryStats } from '../core/stats.js';
import type { TimeAxisInfo } from '../formats/types.js';

export const SCHEMA_VERSION = '1.0';

export type OutputFormat = 'json' | 'table' | 'csv' | 'ndjson';

export interface OutputOptions {
  format: OutputFormat;
  pretty: boolean;
  out?: string;
  quiet: boolean;
}

export interface Envelope {
  ok: boolean;
  schemaVersion: string;
  command?: string;
  data?: unknown;
  error?: unknown;
  meta?: Record<string, unknown>;
}

export function envelope(command: string, data: unknown, meta?: Record<string, unknown>): Envelope {
  const result: Envelope = { ok: true, schemaVersion: SCHEMA_VERSION, command, data };
  if (meta && Object.keys(meta).length > 0) result.meta = meta;
  return result;
}

export function errorEnvelope(error: unknown): Envelope {
  return { ok: false, schemaVersion: SCHEMA_VERSION, error };
}

export async function writeEnvelope(envelopeValue: Envelope, options: OutputOptions): Promise<void> {
  const text = serialize(envelopeValue, options);
  if (options.out) {
    await writeFile(options.out, text, 'utf8');
    return;
  }
  process.stdout.write(text);
}

function serialize(value: Envelope, options: OutputOptions): string {
  if (options.format === 'json') {
    return `${JSON.stringify(value, null, options.pretty ? 2 : undefined)}\n`;
  }
  if (options.format === 'csv') {
    return renderCsv(value);
  }
  if (options.format === 'ndjson') {
    return renderNdjson(value);
  }
  return `${renderTable(value)}\n`;
}

/** 数值格式化：整数不带小数点，浮点保留 6 位有效数字。 */
export function fmt(value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
    if (Math.abs(value) >= 1e6 || (Math.abs(value) < 1e-4 && value !== 0)) return value.toExponential(3);
    return Number(value.toPrecision(6)).toString();
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function renderNdjson(value: Envelope): string {
  const data = value.data as Record<string, unknown> | undefined;
  const events = data?.events;
  if (Array.isArray(events)) {
    return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  }
  return `${JSON.stringify(value)}\n`;
}

function renderCsv(value: Envelope): string {
  const data = value.data as { points?: Array<[number, number]> } | undefined;
  if (!Array.isArray(data?.points)) {
    return renderTable(value);
  }
  const lines = ['t,value'];
  for (const [t, y] of data.points) {
    lines.push(`${t},${Number.isFinite(y) ? y : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

export function renderTable(value: Envelope): string {
  if (!value.ok) {
    const error = value.error as { code?: string; message?: string; hint?: string } | undefined;
    return [`error ${error?.code ?? 'E_INTERNAL'}: ${error?.message ?? 'unknown error'}`, error?.hint ? `hint: ${error.hint}` : '']
      .filter(Boolean)
      .join('\n');
  }

  const command = value.command ?? '';
  const data = value.data as Record<string, unknown> | undefined;
  if (!data) return JSON.stringify(value, null, 2);

  if (Array.isArray(data.signals) && typeof data.signals[0] === 'object' && data.signals[0] !== null) {
    return renderSignals(data);
  }
  if (Array.isArray(data.events)) return renderEvents(data);
  if (Array.isArray(data.formats)) return renderFormats(data);
  if (Array.isArray(data.points)) return renderPoints(data);
  if (data.signal && data.timeAxis && data.stats) return renderDescribe(data);
  if (data.count !== undefined && data.percentiles) return renderStats(data);
  if (data.file && data.counts) return renderInspect(data);
  return flattenToLines(data);
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

function renderSignals(data: Record<string, unknown>): string {
  const signals = data.signals as Array<ChannelInfo & { min?: number | null; max?: number | null }>;
  const total = data.total ?? signals.length;
  const returned = data.returned ?? signals.length;
  const rows = signals.map((s) => [
    s.name,
    s.unit ?? '',
    s.dtype,
    s.role,
    String(s.samples),
    fmt(s.tStart),
    fmt(s.tEnd),
    fmt(s.min),
    fmt(s.max),
  ]);
  return `${table(['name', 'unit', 'dtype', 'role', 'samples', 'tStart', 'tEnd', 'min', 'max'], rows)}\n\n${returned}/${total} signals`;
}

function renderEvents(data: Record<string, unknown>): string {
  const events = data.events as DetectEvent[];
  const rows = events.map((event) => {
    const detail =
      event.type === 'step'
        ? `delta=${fmt(event.delta)} ${event.direction}`
        : event.type === 'spike'
          ? `value=${fmt(event.value)} ${event.direction}`
          : event.type === 'gap'
            ? `missing=${event.missingSamples}`
            : `value=${fmt(event.value)}`;
    return [event.type, fmt(event.tStart), fmt(event.tEnd), detail, fmt(event.score)];
  });
  const summary = data.summary as { total: number; byType: Record<string, number> } | undefined;
  const header = table(['type', 'tStart', 'tEnd', 'detail', 'score'], rows);
  const summaryLine = summary ? `total ${summary.total}: ${Object.entries(summary.byType).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}` : '';
  const trend = data.trend as { slope: number | null; direction: string } | undefined;
  const trendLine = trend ? `trend: ${trend.direction} slope=${fmt(trend.slope)}` : '';
  return [header, '', summaryLine, trendLine].filter(Boolean).join('\n');
}

function renderFormats(data: Record<string, unknown>): string {
  const formats = data.formats as Array<{
    id: string;
    displayName: string;
    extensions: string[];
    capabilities: Record<string, boolean>;
  }>;
  const rows = formats.map((f) => [
    f.id,
    f.displayName,
    f.extensions.join(' '),
    Object.entries(f.capabilities)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(','),
  ]);
  return table(['id', 'name', 'extensions', 'capabilities'], rows);
}

function renderPoints(data: Record<string, unknown>): string {
  const points = data.points as Array<[number, number]>;
  const rows = points.map(([t, y]) => [fmt(t), fmt(y)]);
  return table(['t', 'value'], rows);
}

function renderInspect(data: Record<string, unknown>): string {
  const file = data.file as Record<string, unknown>;
  const counts = data.counts as Record<string, unknown>;
  const axis = data.timeAxis as TimeAxisInfo;
  const lines = [
    `file      ${file.path}`,
    `format    ${file.formatName} (${file.formatVersion ?? '-'})`,
    `size      ${file.sizeBytes} bytes`,
    `startTime ${file.startTime ?? '-'}`,
    `time      ${fmt(axis.start)} .. ${fmt(axis.end)} s (${fmt(axis.duration)} s, ${axis.samples} samples)`,
    `tick      ${fmt(axis.tick.nominal)} s (${axis.tick.regularity}, jitter ${fmt(axis.tick.jitterRatio)})`,
    `counts    ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ')}`,
  ];
  const signals = data.signals as string[] | undefined;
  if (signals?.length) lines.push(`signals   ${signals.slice(0, 20).join(', ')}${signals.length > 20 ? ', ...' : ''}`);
  return lines.join('\n');
}

function renderDescribe(data: Record<string, unknown>): string {
  const signal = data.signal as ChannelInfo;
  const stats = data.stats as SummaryStats;
  const axis = data.timeAxis as TimeAxisInfo;
  const quality = data.quality as { nanRatio: number; constantRatio: number };
  return [
    `signal    ${signal.name} [${signal.unit ?? '-'}]`,
    `range     ${fmt(axis.start)} .. ${fmt(axis.end)} s (${axis.samples} samples)`,
    `tick      ${fmt(axis.tick.nominal)} s (${axis.tick.regularity}, jitter ${fmt(axis.tick.jitterRatio)})`,
    `stats     min=${fmt(stats.min)} max=${fmt(stats.max)} mean=${fmt(stats.mean)} std=${fmt(stats.std)}`,
    `quality   nan=${fmt(quality.nanRatio)} constant=${fmt(quality.constantRatio)}`,
  ].join('\n');
}

function renderStats(data: Record<string, unknown>): string {
  return flattenToLines(data);
}

function flattenToLines(data: Record<string, unknown>, prefix = ''): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    const label = prefix ? `${prefix}.${key}` : key;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      lines.push(`${label}: ${fmt(value)}`);
    } else {
      lines.push(flattenToLines(value as Record<string, unknown>, label));
    }
  }
  return lines.join('\n');
}

export function groupSummary(groups: GroupInfo[]): Array<Record<string, unknown>> {
  return groups.map((g) => ({
    index: g.index,
    name: g.name,
    channels: g.channels,
    samples: g.samples,
    timeChannel: g.timeChannel,
    tStart: g.time?.start ?? null,
    tEnd: g.time?.end ?? null,
  }));
}

export function channelWithStats(channel: ChannelInfo, stats?: ChannelStats): Record<string, unknown> {
  return {
    ...channel,
    min: stats?.min ?? null,
    max: stats?.max ?? null,
    mean: stats?.mean ?? null,
  };
}

export function toIso(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

export function fileInfo(file: SeriesFile): Record<string, unknown> {
  return {
    path: file.path,
    name: file.path.split(/[\\/]/).pop() ?? file.path,
    format: file.formatId,
    formatVersion: file.formatVersion,
    sizeBytes: file.sizeBytes,
    startTime: toIso(file.startTime),
  };
}

export function formatName(file: SeriesFile): string {
  return file.formatId === 'mdf4' ? 'ASAM MDF4' : file.formatId === 'csv' ? 'CSV' : file.formatId;
}