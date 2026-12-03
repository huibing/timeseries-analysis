import { epsilonFor, madSigma, median, quantileSorted } from './numeric.js';
import { computeStats } from './stats.js';

export type DetectorType = 'step' | 'spike' | 'gap' | 'flatline' | 'oscillation';
export type Sensitivity = 'low' | 'medium' | 'high';
export type Direction = 'up' | 'down';

export interface DetectOptions {
  detectors: DetectorType[];
  sensitivity: Sensitivity;
  /** 覆盖 sensitivity 的鲁棒 sigma 倍数 */
  threshold?: number;
  /** 局部电平估计窗口（样本数） */
  window?: number;
  /** 事件最短持续时间（秒） */
  minDuration?: number;
  gapFactor?: number;
  maxEvents?: number;
}

export interface StepEvent {
  type: 'step';
  tStart: number;
  tEnd: number;
  delta: number;
  deltaRatio: number;
  direction: Direction;
  score: number;
  details: { before: number; after: number };
}

export interface SpikeEvent {
  type: 'spike';
  tStart: number;
  tEnd: number;
  value: number;
  residual: number;
  direction: Direction;
  score: number;
}

export interface GapEvent {
  type: 'gap';
  tStart: number;
  tEnd: number;
  duration: number;
  missingSamples: number;
  score: number;
}

export interface FlatlineEvent {
  type: 'flatline';
  tStart: number;
  tEnd: number;
  duration: number;
  value: number;
  samples: number;
  score: number;
}

export type DetectEvent = StepEvent | SpikeEvent | GapEvent | FlatlineEvent;

export interface TrendInfo {
  slope: number | null;
  r2: number | null;
  totalChange: number | null;
  direction: Direction | 'flat' | 'unknown';
}

export interface OscillationInfo {
  zeroCrossings: number;
  dominantPeriod: number | null;
  amplitude: number;
}

export interface ResolvedParams {
  detectors: DetectorType[];
  sensitivity: Sensitivity;
  threshold: number;
  window: number;
  minDuration: number;
  gapFactor: number;
  maxEvents: number;
}

export interface DetectResult {
  params: ResolvedParams;
  events: DetectEvent[];
  trend: TrendInfo;
  oscillation: OscillationInfo | null;
  summary: { total: number; byType: Record<string, number> };
  truncated: boolean;
}

const SENSITIVITY_K: Record<Sensitivity, number> = { low: 10, medium: 6, high: 4 };
const MIN_EVENT_DURATION = 0.05;
/** 噪声为零时分数会发散，这里设一个上限，避免 JSON 里出现 Infinity。 */
const MAX_SCORE = 1e6;

export function resolveParams(t: ArrayLike<number>, options: DetectOptions): ResolvedParams {
  const n = t.length;
  const dt = medianDt(t);
  const autoWindow = clampOdd(Math.round(n / 200), 11, 1001);
  const autoMinDuration = dt > 0 ? Math.max(MIN_EVENT_DURATION, dt * 10) : MIN_EVENT_DURATION;

  return {
    detectors: options.detectors.length > 0 ? options.detectors : ['step', 'spike', 'gap', 'flatline'],
    sensitivity: options.sensitivity,
    threshold: options.threshold ?? SENSITIVITY_K[options.sensitivity],
    window: clampOdd(options.window ?? autoWindow, 3, 100001),
    minDuration: options.minDuration ?? autoMinDuration,
    gapFactor: options.gapFactor ?? 5,
    maxEvents: options.maxEvents ?? 200,
  };
}

export function detect(t: Float64Array, y: Float64Array, options: DetectOptions): DetectResult {
  const params = resolveParams(t, options);
  const events: DetectEvent[] = [];
  const n = Math.min(t.length, y.length);

  if (n >= 5) {
    const dt = medianDt(t);
    if (params.detectors.includes('step')) {
      events.push(...detectSteps(t, y, params, dt));
    }
    if (params.detectors.includes('spike')) {
      events.push(...detectSpikes(t, y, params, dt));
    }
    if (params.detectors.includes('gap')) {
      events.push(...detectGaps(t, y, params, dt));
    }
    if (params.detectors.includes('flatline')) {
      events.push(...detectFlatlines(t, y, params, dt));
    }
  }

  events.sort((a, b) => a.tStart - b.tStart || a.type.localeCompare(b.type));

  const byType: Record<string, number> = {};
  for (const e of events) byType[e.type] = (byType[e.type] ?? 0) + 1;

  const truncated = events.length > params.maxEvents;
  const kept = truncated ? events.slice(0, params.maxEvents) : events;

  return {
    params,
    events: kept,
    trend: computeTrend(t, y),
    oscillation: params.detectors.includes('oscillation') ? computeOscillation(t, y) : null,
    summary: { total: events.length, byType },
    truncated,
  };
}

/** 中位采样间隔；无法计算时返回 0。 */
export function medianDt(t: ArrayLike<number>): number {
  const n = t.length;
  if (n < 2) return 0;
  const diffs = new Float64Array(n - 1);
  for (let i = 1; i < n; i++) diffs[i - 1] = t[i]! - t[i - 1]!;
  const med = median(diffs);
  return Number.isFinite(med) && med > 0 ? med : 0;
}

function clampOdd(value: number, min: number, max: number): number {
  let v = Math.max(min, Math.min(max, value));
  if (v % 2 === 0) v += 1;
  return v;
}

function signalScale(y: ArrayLike<number>): number {
  let max = 0;
  for (let i = 0; i < y.length; i++) {
    const v = Math.abs(y[i]!);
    if (Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

function meanOfSlice(y: ArrayLike<number>, start: number, end: number): number {
  let sum = 0;
  let count = 0;
  for (let i = start; i < end; i++) {
    const v = y[i]!;
    if (Number.isFinite(v)) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? sum / count : NaN;
}

function detectSteps(t: Float64Array, y: Float64Array, params: ResolvedParams, dt: number): StepEvent[] {
  const n = Math.min(t.length, y.length);
  if (n < 3) return [];

  const slopes = new Float64Array(n - 1);
  const deltas = new Float64Array(n - 1);
  let count = 0;
  for (let i = 1; i < n; i++) {
    const h = t[i]! - t[i - 1]!;
    const d = y[i]! - y[i - 1]!;
    if (!Number.isFinite(d) || !Number.isFinite(h) || h <= 0) continue;
    slopes[count] = d / h;
    deltas[count] = d;
    count++;
  }
  if (count < 3) return [];

  const sigma = madSigma(slopes.subarray(0, count));
  const scale = signalScale(y);
  const eps = epsilonFor(scale);
  const threshold = Math.max(params.threshold * sigma, eps);
  const minDelta = Math.max(eps, scale * 1e-9);

  const mergeSamples = dt > 0 ? Math.max(1, Math.round(params.minDuration / dt)) : 1;
  const candidates: number[] = [];
  for (let i = 1; i < n; i++) {
    const d = y[i]! - y[i - 1]!;
    const h = t[i]! - t[i - 1]!;
    if (!Number.isFinite(d) || !Number.isFinite(h) || h <= 0) continue;
    if (Math.abs(d / h) > threshold && Math.abs(d) > minDelta) candidates.push(i);
  }

  const events: StepEvent[] = [];
  let groupStart = -1;
  let groupEnd = -1;
  let groupSign = 0;

  const flush = () => {
    if (groupStart < 0) return;
    let bestIdx = groupStart;
    let bestAbs = -1;
    for (let i = groupStart; i <= groupEnd; i++) {
      const a = Math.abs(y[i]! - y[i - 1]!);
      if (a > bestAbs) {
        bestAbs = a;
        bestIdx = i;
      }
    }
    const w = Math.max(3, Math.min(params.window, Math.floor(n / 4) || 3));
    const before = meanOfSlice(y, Math.max(0, bestIdx - w), bestIdx);
    const after = meanOfSlice(y, bestIdx, Math.min(n, bestIdx + w));
    const delta = after - before;
    const jump = y[bestIdx]! - y[bestIdx - 1]!;

    // 阶跃必须“换了电平并保持”：跳变后电平变化应接近跳变幅度。
    // - 单点尖峰会在跳回时抵消，delta ≈ 0；
    // - 斜坡的拐点 delta 会随窗口线性放大（delta >> jump）。
    // 两者都应被过滤，只保留 0.5 <= |delta/jump| <= 2.5 的真实阶跃。
    if (!Number.isFinite(delta) || !Number.isFinite(jump) || jump === 0) {
      groupStart = -1;
      return;
    }
    const ratio = Math.abs(delta / jump);
    if (ratio < 0.5 || ratio > 2.5) {
      groupStart = -1;
      return;
    }
    if (Math.abs(delta) < minDelta) {
      groupStart = -1;
      return;
    }

    const h = t[bestIdx]! - t[bestIdx - 1]!;
    const score = sigma > 0 ? Math.abs(jump / h) / sigma : Math.abs(jump) / eps;
    events.push({
      type: 'step',
      tStart: t[bestIdx]!,
      tEnd: t[bestIdx]!,
      delta,
      deltaRatio: before !== 0 ? delta / Math.abs(before) : Number.POSITIVE_INFINITY,
      direction: delta > 0 ? 'up' : 'down',
      score: Math.min(score, MAX_SCORE),
      details: { before, after },
    });
    groupStart = -1;
  };

  for (const i of candidates) {
    const sign = Math.sign(y[i]! - y[i - 1]!);
    if (groupStart < 0) {
      groupStart = i;
      groupEnd = i;
      groupSign = sign;
    } else if (i - groupEnd <= mergeSamples && sign === groupSign) {
      groupEnd = i;
    } else {
      flush();
      groupStart = i;
      groupEnd = i;
      groupSign = sign;
    }
  }
  flush();

  return events;
}

function detectSpikes(t: Float64Array, y: Float64Array, params: ResolvedParams, _dt: number): SpikeEvent[] {
  const n = Math.min(t.length, y.length);
  if (n < 3) return [];

  const diffs = new Float64Array(n - 1);
  for (let i = 1; i < n; i++) diffs[i - 1] = y[i]! - y[i - 1]!;
  const sigma = madSigma(diffs);
  const scale = signalScale(y);
  const eps = epsilonFor(scale);
  const threshold = Math.max(params.threshold * sigma, eps);

  const events: SpikeEvent[] = [];
  let i = 1;
  while (i < n - 1) {
    const prev = y[i - 1]!;
    const curr = y[i]!;
    const next = y[i + 1]!;
    if (!Number.isFinite(prev) || !Number.isFinite(curr) || !Number.isFinite(next)) {
      i++;
      continue;
    }
    const d1 = curr - prev;
    const d2 = next - curr;
    const baseline = (prev + next) / 2;
    const residual = curr - baseline;

    if (
      Math.abs(d1) > threshold &&
      Math.abs(d2) > threshold &&
      Math.sign(d1) !== 0 &&
      Math.sign(d1) !== Math.sign(d2) &&
      Math.abs(residual) > threshold
    ) {
      let end = i;
      // 连续 2~3 个点构成一个尖峰（例如 2 样本脉冲）
      while (
        end + 1 < n - 1 &&
        Number.isFinite(y[end + 1]!) &&
        Math.abs(y[end + 1]! - baseline) > threshold &&
        Math.sign(y[end + 1]! - y[end]!) === Math.sign(d2)
      ) {
        end++;
      }
      const peakIdx = Math.abs(curr - baseline) >= Math.abs(y[end]! - baseline) ? i : end;
      const peak = y[peakIdx]!;
      const score = sigma > 0 ? Math.min(Math.abs(d1), Math.abs(d2)) / sigma : Math.abs(residual) / eps;
      events.push({
        type: 'spike',
        tStart: t[i]!,
        tEnd: t[end]!,
        value: peak,
        residual: peak - baseline,
        direction: residual > 0 ? 'up' : 'down',
        score: Math.min(score, MAX_SCORE),
      });
      i = end + 2;
    } else {
      i++;
    }
  }
  return events;
}

function detectGaps(t: Float64Array, y: Float64Array, params: ResolvedParams, dt: number): GapEvent[] {
  const n = Math.min(t.length, y.length);
  if (n < 2 || dt <= 0) return [];
  const threshold = dt * params.gapFactor;
  const events: GapEvent[] = [];
  for (let i = 1; i < n; i++) {
    const d = t[i]! - t[i - 1]!;
    if (d > threshold) {
      events.push({
        type: 'gap',
        tStart: t[i - 1]!,
        tEnd: t[i]!,
        duration: d,
        missingSamples: Math.max(0, Math.round(d / dt) - 1),
        score: d / dt,
      });
    }
  }
  return events;
}

function detectFlatlines(t: Float64Array, y: Float64Array, params: ResolvedParams, dt: number): FlatlineEvent[] {
  const n = Math.min(t.length, y.length);
  if (n < 2) return [];
  const scale = signalScale(y);
  const eps = epsilonFor(scale);
  const minSamples = dt > 0 ? Math.max(3, Math.round(params.minDuration / dt)) : 3;

  const events: FlatlineEvent[] = [];
  let runStart = 0;
  for (let i = 1; i <= n; i++) {
    const broke =
      i === n ||
      !Number.isFinite(y[i]!) ||
      !Number.isFinite(y[i - 1]!) ||
      Math.abs(y[i]! - y[i - 1]!) > eps;

    if (broke) {
      const samples = i - runStart;
      if (samples >= minSamples && runStart < i - 1) {
        const value = meanOfSlice(y, runStart, i);
        events.push({
          type: 'flatline',
          tStart: t[runStart]!,
          tEnd: t[i - 1]!,
          duration: t[i - 1]! - t[runStart]!,
          value,
          samples,
          score: samples / minSamples,
        });
      }
      runStart = i;
    }
  }
  return events;
}

function computeTrend(t: Float64Array, y: Float64Array): TrendInfo {
  const stats = computeStats(t, y);
  if (stats.valid < 2 || stats.slope === null) {
    return { slope: null, r2: null, totalChange: null, direction: 'unknown' };
  }

  // 计算 R²
  let sst = 0;
  let sse = 0;
  const mean = stats.mean ?? 0;
  const slope = stats.slope;
  const t0 = t[0]!;
  const y0 = y[0]!;
  let valid = 0;
  for (let i = 0; i < Math.min(t.length, y.length); i++) {
    const yi = y[i]!;
    if (!Number.isFinite(yi)) continue;
    const pred = y0 + slope * (t[i]! - t0);
    sst += (yi - mean) ** 2;
    sse += (yi - pred) ** 2;
    valid++;
  }
  const r2 = valid > 1 && sst > 0 ? 1 - sse / sst : null;
  const totalChange = slope * (t[t.length - 1]! - t[0]!);
  const direction: TrendInfo['direction'] =
    totalChange > 0 ? 'up' : totalChange < 0 ? 'down' : 'flat';

  return { slope, r2, totalChange, direction };
}

function computeOscillation(t: Float64Array, y: Float64Array): OscillationInfo {
  const stats = computeStats(t, y);
  if (stats.valid === 0 || stats.mean === null) {
    return { zeroCrossings: 0, dominantPeriod: null, amplitude: 0 };
  }
  const duration = t[t.length - 1]! - t[0]!;
  const crossings = stats.zeroCrossings;
  const dominantPeriod = crossings > 0 ? (2 * duration) / crossings : null;
  const amplitude = stats.percentiles ? (stats.percentiles.p95 - stats.percentiles.p05) / 2 : 0;
  return { zeroCrossings: crossings, dominantPeriod, amplitude };
}

/** 供测试与调用方使用：从样本估计一个信号的“正常”幅度。 */
export function robustAmplitude(y: ArrayLike<number>): number {
  const valid: number[] = [];
  for (let i = 0; i < y.length; i++) {
    if (Number.isFinite(y[i]!)) valid.push(y[i]!);
  }
  if (valid.length === 0) return 0;
  const sorted = Float64Array.from(valid).sort();
  return quantileSorted(sorted, 0.95) - quantileSorted(sorted, 0.05);
}