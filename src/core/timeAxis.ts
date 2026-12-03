import { emptyTick, type TickInfo, type TimeAxisInfo } from '../formats/types.js';
import { quantileSorted } from './numeric.js';

export interface Gap {
  tStart: number;
  tEnd: number;
  duration: number;
  missingSamples: number;
}

export interface GapScan {
  gaps: Gap[];
  total: number;
  truncated: boolean;
}

const EMPTY_AXIS: TimeAxisInfo = {
  start: 0,
  end: 0,
  duration: 0,
  samples: 0,
  unit: 's',
  tick: emptyTick(),
  monotonic: true,
};

/** 由时间数组推导时间轴信息（tick、抖动、单调性）。 */
export function computeTimeAxis(t: ArrayLike<number>): TimeAxisInfo {
  const n = t.length;
  if (n === 0) return { ...EMPTY_AXIS };
  if (n === 1) {
    const only = t[0]!;
    return {
      start: only,
      end: only,
      duration: 0,
      samples: 1,
      unit: 's',
      tick: emptyTick(),
      monotonic: true,
    };
  }

  const dt = new Float64Array(n - 1);
  let negative = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 1; i < n; i++) {
    const d = t[i]! - t[i - 1]!;
    dt[i - 1] = d;
    sum += d;
    if (d < min) min = d;
    if (d > max) max = d;
    if (d < 0) negative++;
  }

  const sorted = Float64Array.from(dt).sort();
  const median = quantileSorted(sorted, 0.5);
  const p01 = quantileSorted(sorted, 0.01);
  const p99 = quantileSorted(sorted, 0.99);
  const jitterRatio = median > 0 ? (p99 - p01) / median : 0;

  let regularity: TickInfo['regularity'];
  if (n < 3) regularity = 'unknown';
  else if (jitterRatio < 0.01) regularity = 'uniform';
  else if (jitterRatio < 0.25) regularity = 'jittered';
  else regularity = 'irregular';

  return {
    start: t[0]!,
    end: t[n - 1]!,
    duration: t[n - 1]! - t[0]!,
    samples: n,
    unit: 's',
    tick: {
      nominal: median,
      median,
      mean: sum / dt.length,
      min,
      max,
      jitterRatio,
      regularity,
    },
    monotonic: negative === 0,
  };
}

/** 找出相邻样本间隔显著大于正常 tick 的位置。 */
export function findGaps(
  t: ArrayLike<number>,
  medianDt: number,
  gapFactor = 5,
  limit = 20,
): GapScan {
  const n = t.length;
  if (n < 2 || !Number.isFinite(medianDt) || medianDt <= 0) {
    return { gaps: [], total: 0, truncated: false };
  }
  const threshold = medianDt * gapFactor;
  const found: Gap[] = [];
  for (let i = 1; i < n; i++) {
    const d = t[i]! - t[i - 1]!;
    if (d > threshold) {
      found.push({
        tStart: t[i - 1]!,
        tEnd: t[i]!,
        duration: d,
        missingSamples: Math.max(0, Math.round(d / medianDt) - 1),
      });
    }
  }
  found.sort((a, b) => b.duration - a.duration);
  return {
    gaps: found.slice(0, limit),
    total: found.length,
    truncated: found.length > limit,
  };
}

/** 把 `--start` / `--end` 应用到时间数组，返回 [lo, hi) 索引区间。 */
export function sliceBounds(t: ArrayLike<number>, start?: number, end?: number): { lo: number; hi: number } {
  const n = t.length;
  if (n === 0) return { lo: 0, hi: 0 };
  let lo = 0;
  let hi = n;
  if (start !== undefined && Number.isFinite(start)) {
    lo = lowerBound(t, start);
  }
  if (end !== undefined && Number.isFinite(end)) {
    hi = upperBound(t, end);
  }
  if (hi < lo) hi = lo;
  return { lo, hi };
}

function lowerBound(t: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (t[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(t: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (t[mid]! <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}