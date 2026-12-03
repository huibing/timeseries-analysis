import { TsaError } from '../core/errors.js';
import { closestMatches } from '../core/numeric.js';
import type { ChannelInfo, SeriesFile } from '../formats/types.js';

/** 解析 `--signal`：支持全路径、精确名、大小写不敏感、唯一前缀。 */
export function resolveChannel(file: SeriesFile, query: string): ChannelInfo {
  const channels = file.listChannels();

  const byPath = channels.find((c) => c.path === query);
  if (byPath) return byPath;

  const exact = channels.filter((c) => c.name === query);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    throw new TsaError(
      'E_SIGNAL_AMBIGUOUS',
      `signal name "${query}" matches ${exact.length} channels`,
      'pass the full path to disambiguate',
      { candidates: exact.map((c) => c.path) },
    );
  }

  const lower = query.toLowerCase();
  const ci = channels.filter((c) => c.name.toLowerCase() === lower || c.path.toLowerCase() === lower);
  if (ci.length === 1) return ci[0]!;
  if (ci.length > 1) {
    throw new TsaError('E_SIGNAL_AMBIGUOUS', `signal name "${query}" matches ${ci.length} channels`, 'pass the full path', {
      candidates: ci.map((c) => c.path),
    });
  }

  const prefix = channels.filter(
    (c) => c.name.toLowerCase().startsWith(lower) || c.path.toLowerCase().startsWith(lower),
  );
  if (prefix.length === 1) return prefix[0]!;
  if (prefix.length > 1) {
    throw new TsaError(
      'E_SIGNAL_AMBIGUOUS',
      `signal prefix "${query}" matches ${prefix.length} channels`,
      'pass a longer prefix or the full path',
      { candidates: prefix.map((c) => c.path) },
    );
  }

  const candidates = closestMatches(
    query,
    channels.map((c) => c.name),
    5,
  );
  throw new TsaError('E_SIGNAL_NOT_FOUND', `signal "${query}" not found`, candidates.length > 0 ? `did you mean "${candidates[0]}"?` : 'run `tsa signals <file>` to list channels', {
    candidates,
  });
}

/** 解析时间参数：数字=秒；字符串=秒或 ISO-8601（按文件起始时间换算成相对秒）。 */
export function parseTimeOption(raw: unknown, file: SeriesFile, flag: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') return raw;
  const text = String(raw).trim();
  if (text === '') return undefined;

  const numeric = Number(text);
  if (Number.isFinite(numeric)) return numeric;

  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) {
    if (file.startTime === null) {
      throw new TsaError('E_USAGE', `"${flag}" got an absolute timestamp, but this file has no start time`, 'use relative seconds instead');
    }
    return parsed / 1000 - file.startTime;
  }

  throw new TsaError('E_USAGE', `invalid time value for "${flag}": ${text}`, 'use seconds (e.g. 1.5) or an ISO-8601 timestamp');
}

/** glob -> 正则（`*` 任意串，`?` 单字符），大小写不敏感。 */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}