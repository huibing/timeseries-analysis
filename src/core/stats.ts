import { epsilonFor, quantileSorted } from './numeric.js';

export interface Percentiles {
  p01: number;
  p05: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  p99: number;
}

export interface SummaryStats {
  count: number;
  valid: number;
  nan: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  std: number | null;
  rms: number | null;
  median: number | null;
  percentiles: Percentiles | null;
  first: number | null;
  last: number | null;
  /** 最小二乘斜率，单位/秒 */
  slope: number | null;
  /** 梯形积分，单位·秒 */
  integral: number | null;
  zeroCrossings: number;
}

export interface ConstantRun {
  tStart: number;
  tEnd: number;
  duration: number;
  value: number;
  samples: number;
}

export interface QualityInfo {
  nanRatio: number;
  /** 相邻样本几乎不变的比例 */
  constantRatio: number;
  longestConstantRun: ConstantRun | null;
}

export function computeStats(t: ArrayLike<number>, y: ArrayLike<number>): SummaryStats {
  const n = Math.min(t.length, y.length);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(y[i]!) && Number.isFinite(t[i]!)) validCount++;
  }
  const nan = n - validCount;

  if (validCount === 0) {
    return {
      count: n,
      valid: 0,
      nan,
      min: null,
      max: null,
      mean: null,
      std: null,
      rms: null,
      median: null,
      percentiles: null,
      first: null,
      last: null,
      slope: null,
      integral: null,
      zeroCrossings: 0,
    };
  }

  const tv = new Float64Array(validCount);
  const yv = new Float64Array(validCount);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const yi = y[i]!;
    const ti = t[i]!;
    if (Number.isFinite(yi) && Number.isFinite(ti)) {
      tv[k] = ti;
      yv[k] = yi;
      k++;
    }
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < validCount; i++) {
    const v = yv[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / validCount;
  const variance = validCount > 1 ? Math.max(0, (sumSq - validCount * mean * mean) / (validCount - 1)) : 0;

  const sorted = Float64Array.from(yv).sort();
  const percentile = (q: number) => quantileSorted(sorted, q);

  // 最小二乘斜率
  let slope: number | null = null;
  if (validCount > 1) {
    const tMean = meanOfRange(tv);
    let cov = 0;
    let varT = 0;
    for (let i = 0; i < validCount; i++) {
      const dt = tv[i]! - tMean;
      cov += dt * (yv[i]! - mean);
      varT += dt * dt;
    }
    slope = varT > 0 ? cov / varT : null;
  }

  // 梯形积分（跳过 NaN 造成的断点）
  let integral: number | null = null;
  if (validCount > 1) {
    let acc = 0;
    for (let i = 1; i < validCount; i++) {
      const dt = tv[i]! - tv[i - 1]!;
      if (dt > 0) acc += ((yv[i]! + yv[i - 1]!) / 2) * dt;
    }
    integral = acc;
  }

  // 过零次数（相对均值）
  let zeroCrossings = 0;
  for (let i = 1; i < validCount; i++) {
    const a = yv[i - 1]! - mean;
    const b = yv[i]! - mean;
    if ((a < 0 && b > 0) || (a > 0 && b < 0)) zeroCrossings++;
  }

  return {
    count: n,
    valid: validCount,
    nan,
    min,
    max,
    mean,
    std: Math.sqrt(variance),
    rms: Math.sqrt(sumSq / validCount),
    median: percentile(0.5),
    percentiles: {
      p01: percentile(0.01),
      p05: percentile(0.05),
      p25: percentile(0.25),
      p50: percentile(0.5),
      p75: percentile(0.75),
      p95: percentile(0.95),
      p99: percentile(0.99),
    },
    first: yv[0]!,
    last: yv[validCount - 1]!,
    slope,
    integral,
    zeroCrossings,
  };
}

function meanOfRange(values: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return sum / values.length;
}

/** 数值质量：NaN 比例、恒定值比例、最长恒定段。 */
export function computeQuality(t: ArrayLike<number>, y: ArrayLike<number>): QualityInfo {
  const n = Math.min(t.length, y.length);
  if (n === 0) return { nanRatio: 0, constantRatio: 0, longestConstantRun: null };

  let valid = 0;
  let constant = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = y[i]!;
    if (!Number.isFinite(v)) continue;
    valid++;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (valid === 0) return { nanRatio: 1, constantRatio: 0, longestConstantRun: null };

  const eps = epsilonFor(Math.max(Math.abs(min), Math.abs(max), max - min));

  let runStart = -1;
  let best: ConstantRun | null = null;
  for (let i = 1; i < n; i++) {
    const a = y[i - 1]!;
    const b = y[i]!;
    const same = Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) <= eps;
    if (same) {
      constant++;
      if (runStart < 0) runStart = i - 1;
      const length = i - runStart;
      if (best === null || length > best.samples) {
        best = {
          tStart: t[runStart]!,
          tEnd: t[i]!,
          duration: t[i]! - t[runStart]!,
          value: b,
          samples: length + 1,
        };
      }
    } else {
      runStart = -1;
    }
  }

  return {
    nanRatio: (n - valid) / n,
    constantRatio: constant / Math.max(1, n - 1),
    longestConstantRun: best,
  };
}