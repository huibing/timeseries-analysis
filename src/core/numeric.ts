/** 数值工具：鲁棒统计、分位数、字符串相似度。 */

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function toNumberArray(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

export function meanOf(values: ArrayLike<number>): number {
  if (values.length === 0) return NaN;
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return sum / values.length;
}

/** 分位数（线性插值），输入必须已升序排序。 */
export function quantileSorted(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const w = pos - lo;
  return sorted[lo]! * (1 - w) + sorted[hi]! * w;
}

export function median(values: ArrayLike<number>): number {
  if (values.length === 0) return NaN;
  const sorted = Float64Array.from(values).sort();
  return quantileSorted(sorted, 0.5);
}

/**
 * 鲁棒标准差：1.4826 * MAD。
 * 相比普通 std，单个尖峰不会把阈值抬高，因此适合做异常检测的尺度估计。
 */
export function madSigma(values: ArrayLike<number>): number {
  if (values.length < 2) return 0;
  const med = median(values);
  if (!Number.isFinite(med)) return 0;
  const deviations = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) deviations[i] = Math.abs(values[i]! - med);
  return 1.4826 * median(deviations);
}

export function stdOf(values: ArrayLike<number>): number {
  const n = values.length;
  if (n < 2) return 0;
  const mean = meanOf(values);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i]! - mean;
    acc += d * d;
  }
  return Math.sqrt(acc / (n - 1));
}

/** 编辑距离，用于“你是不是想找 X”的候选排序。 */
export function levenshtein(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;
  let prev = new Array<number>(t.length + 1);
  let curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[t.length]!;
}

/** 从候选集中挑出与输入最接近的若干个（大小写不敏感）。 */
export function closestMatches(input: string, candidates: Iterable<string>, limit = 5): string[] {
  const scored: Array<{ value: string; distance: number }> = [];
  for (const value of candidates) {
    scored.push({ value, distance: levenshtein(input, value) });
  }
  scored.sort((a, b) => a.distance - b.distance || a.value.localeCompare(b.value));
  return scored.slice(0, limit).map((s) => s.value);
}

/** 把数值限制在 [min, max]。 */
export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** 浮点比较用的容差，按信号量级缩放。 */
export function epsilonFor(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1e-12;
  return Math.max(1e-12, scale * 1e-9);
}