export type DecimateMethod = 'minmax' | 'lttb' | 'stride' | 'none';

export interface DecimateResult {
  t: Float64Array;
  y: Float64Array;
  decimated: boolean;
}

/**
 * 抽稀。默认 `minmax`：每个桶保留最小值和最大值，因此尖峰不会被抽掉。
 */
export function decimate(
  t: Float64Array,
  y: Float64Array,
  maxPoints: number,
  method: DecimateMethod = 'minmax',
): DecimateResult {
  const n = Math.min(t.length, y.length);
  if (method === 'none' || maxPoints <= 0 || n <= maxPoints) {
    return { t: t.subarray(0, n), y: y.subarray(0, n), decimated: false };
  }
  if (method === 'stride') return stride(t, y, n, maxPoints);
  if (method === 'lttb') return lttb(t, y, n, maxPoints);
  return minmax(t, y, n, maxPoints);
}

function stride(t: Float64Array, y: Float64Array, n: number, maxPoints: number): DecimateResult {
  const step = Math.ceil(n / maxPoints);
  const outLen = Math.ceil(n / step);
  const ot = new Float64Array(outLen);
  const oy = new Float64Array(outLen);
  let k = 0;
  for (let i = 0; i < n && k < outLen; i += step, k++) {
    ot[k] = t[i]!;
    oy[k] = y[i]!;
  }
  return { t: ot.subarray(0, k), y: oy.subarray(0, k), decimated: true };
}

function minmax(t: Float64Array, y: Float64Array, n: number, maxPoints: number): DecimateResult {
  const buckets = Math.max(1, Math.floor(maxPoints / 2));
  const bucketSize = n / buckets;
  const indices: number[] = [];

  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * bucketSize);
    const end = b === buckets - 1 ? n : Math.floor((b + 1) * bucketSize);
    if (end <= start) continue;

    let minIdx = start;
    let maxIdx = start;
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let i = start; i < end; i++) {
      const v = y[i]!;
      if (Number.isNaN(v)) continue;
      if (v < minVal) {
        minVal = v;
        minIdx = i;
      }
      if (v > maxVal) {
        maxVal = v;
        maxIdx = i;
      }
    }
    if (minIdx === maxIdx) {
      indices.push(minIdx);
    } else if (minIdx < maxIdx) {
      indices.push(minIdx, maxIdx);
    } else {
      indices.push(maxIdx, minIdx);
    }
  }

  indices.sort((a, b) => a - b);
  const outLen = Math.min(indices.length, maxPoints);
  const ot = new Float64Array(outLen);
  const oy = new Float64Array(outLen);
  let k = 0;
  let last = -1;
  for (let i = 0; i < indices.length && k < outLen; i++) {
    const idx = indices[i]!;
    if (idx === last) continue;
    last = idx;
    ot[k] = t[idx]!;
    oy[k] = y[idx]!;
    k++;
  }
  return { t: ot.subarray(0, k), y: oy.subarray(0, k), decimated: true };
}

function lttb(t: Float64Array, y: Float64Array, n: number, maxPoints: number): DecimateResult {
  if (maxPoints < 3) return stride(t, y, n, maxPoints);

  const ot = new Float64Array(maxPoints);
  const oy = new Float64Array(maxPoints);
  const every = (n - 2) / (maxPoints - 2);

  ot[0] = t[0]!;
  oy[0] = y[0]!;
  let a = 0;
  let k = 1;

  for (let i = 0; i < maxPoints - 2; i++) {
    const avgStart = Math.floor((i + 1) * every) + 1;
    const avgEnd = Math.min(Math.floor((i + 2) * every) + 1, n);
    let avgT = 0;
    let avgY = 0;
    let count = 0;
    for (let j = avgStart; j < avgEnd; j++) {
      avgT += t[j]!;
      avgY += y[j]!;
      count++;
    }
    if (count === 0) {
      avgT = t[n - 1]!;
      avgY = y[n - 1]!;
      count = 1;
    }
    avgT /= count;
    avgY /= count;

    const rangeStart = Math.floor(i * every) + 1;
    const rangeEnd = Math.floor((i + 1) * every) + 1;
    const pointA = { x: t[a]!, y: y[a]! };

    let maxArea = -1;
    let nextA = rangeStart;
    for (let j = rangeStart; j < rangeEnd && j < n; j++) {
      const area = Math.abs(
        (pointA.x - avgT) * (y[j]! - pointA.y) - (pointA.x - t[j]!) * (avgY - pointA.y),
      );
      if (area > maxArea) {
        maxArea = area;
        nextA = j;
      }
    }

    ot[k] = t[nextA]!;
    oy[k] = y[nextA]!;
    k++;
    a = nextA;
  }

  ot[k] = t[n - 1]!;
  oy[k] = y[n - 1]!;
  k++;

  return { t: ot.subarray(0, k), y: oy.subarray(0, k), decimated: true };
}