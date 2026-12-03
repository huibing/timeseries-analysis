import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decimate } from '../src/core/decimate.js';
import { detect, medianDt } from '../src/core/detect.js';
import { closestMatches, madSigma, median, quantileSorted } from '../src/core/numeric.js';
import { computeQuality, computeStats } from '../src/core/stats.js';
import { computeTimeAxis, findGaps, sliceBounds } from '../src/core/timeAxis.js';

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 1 kHz 合成信号：3 s 阶跃 +10、5 s 单点尖峰 +25、7~8 s 恒定、6 s 处 0.2 s 缺口。 */
function synthetic(): { t: Float64Array; y: Float64Array } {
  const random = mulberry32(7);
  const t: number[] = [];
  const y: number[] = [];
  for (let i = 0; i < 10000; i++) {
    const time = i * 0.001;
    if (time > 6.0 && time < 6.2) continue; // 缺口
    let value = 50 + 0.5 * time + (random() - 0.5) * 0.2;
    if (time >= 3.0) value += 10;
    if (i === 5000) value += 25;
    if (time >= 7.0 && time <= 8.0) value = 100;
    t.push(time);
    y.push(value);
  }
  return { t: Float64Array.from(t), y: Float64Array.from(y) };
}

describe('numeric', () => {
  it('computes quantiles with linear interpolation', () => {
    const sorted = Float64Array.from([1, 2, 3, 4]);
    assert.equal(quantileSorted(sorted, 0.5), 2.5);
    assert.equal(quantileSorted(sorted, 0), 1);
    assert.equal(quantileSorted(sorted, 1), 4);
  });

  it('median and MAD are robust against a single spike', () => {
    const values = Float64Array.from([1, 1, 1, 1, 1, 1, 1, 1, 1, 1000]);
    assert.equal(median(values), 1);
    assert.equal(madSigma(values), 0);
  });

  it('suggests the closest match', () => {
    assert.deepEqual(closestMatches('sped', ['speed', 'temp', 'rpm'], 1), ['speed']);
  });
});

describe('timeAxis', () => {
  it('reports a uniform tick', () => {
    const t = Float64Array.from({ length: 1001 }, (_, i) => i * 0.001);
    const axis = computeTimeAxis(t);
    assert.equal(axis.start, 0);
    assert.ok(Math.abs(axis.end - 1) < 1e-9);
    assert.ok(Math.abs((axis.tick.nominal ?? 0) - 0.001) < 1e-12);
    assert.equal(axis.tick.regularity, 'uniform');
    assert.equal(axis.monotonic, true);
  });

  it('finds gaps larger than the factor threshold', () => {
    const t = Float64Array.from([0, 0.001, 0.002, 0.202, 0.203]);
    const scan = findGaps(t, 0.001, 5, 10);
    assert.equal(scan.total, 1);
    assert.ok(Math.abs(scan.gaps[0]!.duration - 0.2) < 1e-9);
    assert.equal(scan.gaps[0]!.missingSamples, 199);
  });

  it('slices by time window inclusively', () => {
    const t = Float64Array.from([0, 1, 2, 3, 4]);
    assert.deepEqual(sliceBounds(t, 1, 3), { lo: 1, hi: 4 });
    assert.deepEqual(sliceBounds(t, 1.5, 2.5), { lo: 2, hi: 3 });
  });
});

describe('stats', () => {
  it('computes basic statistics', () => {
    const t = Float64Array.from([0, 1, 2, 3]);
    const y = Float64Array.from([1, 2, 3, 4]);
    const stats = computeStats(t, y);
    assert.equal(stats.min, 1);
    assert.equal(stats.max, 4);
    assert.equal(stats.mean, 2.5);
    assert.equal(stats.median, 2.5);
    assert.ok(Math.abs((stats.slope ?? 0) - 1) < 1e-12);
    assert.ok(Math.abs((stats.integral ?? 0) - 7.5) < 1e-12);
    assert.equal(stats.nan, 0);
  });

  it('ignores NaN samples', () => {
    const t = Float64Array.from([0, 1, 2, 3]);
    const y = Float64Array.from([1, NaN, 3, 4]);
    const stats = computeStats(t, y);
    assert.equal(stats.valid, 3);
    assert.equal(stats.nan, 1);
    assert.equal(stats.max, 4);
  });

  it('detects the longest constant run', () => {
    const t = Float64Array.from([0, 1, 2, 3, 4, 5]);
    const y = Float64Array.from([1, 2, 2, 2, 2, 3]);
    const quality = computeQuality(t, y);
    assert.ok(quality.constantRatio > 0.5);
    assert.equal(quality.longestConstantRun?.samples, 4);
  });
});

describe('decimate', () => {
  it('keeps extremes so spikes survive minmax', () => {
    const n = 10000;
    const t = Float64Array.from({ length: n }, (_, i) => i * 0.001);
    const y = new Float64Array(n).fill(1);
    y[5000] = 99;
    const reduced = decimate(t, y, 100, 'minmax');
    assert.ok(reduced.t.length <= 100);
    assert.ok(Array.from(reduced.y).includes(99), 'spike must be preserved');
  });

  it('stride sampling respects the limit', () => {
    const n = 1000;
    const t = Float64Array.from({ length: n }, (_, i) => i);
    const y = Float64Array.from({ length: n }, (_, i) => i);
    const reduced = decimate(t, y, 50, 'stride');
    assert.ok(reduced.t.length <= 51);
  });
});

describe('detect', () => {
  it('separates step, spike, gap and flatline', () => {
    const { t, y } = synthetic();
    const result = detect(t, y, { detectors: ['step', 'spike', 'gap', 'flatline'], sensitivity: 'medium' });

    const steps = result.events.filter((e) => e.type === 'step');
    const spikes = result.events.filter((e) => e.type === 'spike');
    const gaps = result.events.filter((e) => e.type === 'gap');
    const flats = result.events.filter((e) => e.type === 'flatline');

    const step = steps.find((e) => Math.abs(e.tStart - 3.0) < 0.01);
    assert.ok(step, 'step at 3.0 s must be found');
    assert.equal(step.type === 'step' && step.direction, 'up');
    assert.ok(step.type === 'step' && Math.abs(step.delta - 10) < 0.5);

    const spike = spikes.find((e) => Math.abs(e.tStart - 5.0) < 0.01);
    assert.ok(spike, 'spike at 5.0 s must be found');
    assert.ok(spike.type === 'spike' && Math.abs(spike.value - 87.5) < 1);

    assert.equal(gaps.length, 1);
    assert.ok(Math.abs(gaps[0]!.duration - 0.2) < 1e-6);

    const flat = flats.find((e) => e.type === 'flatline' && Math.abs(e.tStart - 7.0) < 0.05);
    assert.ok(flat, 'flatline from 7.0 s must be found');

    // 阶跃不能被误报为尖峰，尖峰也不能被误报为阶跃
    assert.equal(
      spikes.filter((e) => Math.abs(e.tStart - 3.0) < 0.01).length,
      0,
      'step must not be reported as a spike',
    );
    assert.equal(
      steps.filter((e) => Math.abs(e.tStart - 5.0) < 0.01).length,
      0,
      'spike must not be reported as a step',
    );
  });

  it('does not flag a ramp kink as a step', () => {
    const n = 5000;
    const t = Float64Array.from({ length: n }, (_, i) => i * 0.001);
    const y = Float64Array.from(t, (time) => (time < 2.5 ? 0 : (time - 2.5) * 10));
    const result = detect(t, y, { detectors: ['step'], sensitivity: 'high' });
    assert.equal(result.events.length, 0);
  });

  it('respects sensitivity thresholds', () => {
    const { t, y } = synthetic();
    const low = detect(t, y, { detectors: ['spike'], sensitivity: 'low' });
    const high = detect(t, y, { detectors: ['spike'], sensitivity: 'high' });
    assert.ok(high.events.length >= low.events.length);
  });

  it('reports the median sample interval', () => {
    const t = Float64Array.from({ length: 11 }, (_, i) => i * 0.5);
    assert.equal(medianDt(t), 0.5);
  });
});