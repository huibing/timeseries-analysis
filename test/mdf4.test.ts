import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Mdf4File } from '../src/formats/mdf4/index.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));

describe('Mdf4File', () => {
  it('reads channel metadata, units and start time', async () => {
    const file = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    try {
      assert.equal(file.formatVersion, '4.10');
      assert.equal(file.startTime, Date.UTC(2026, 0, 2, 3, 4, 5) / 1000);

      const channels = file.listChannels();
      assert.equal(channels.length, 5);
      assert.equal(channels.filter((c) => c.role === 'signal').length, 4);

      const speed = channels.find((c) => c.name === 'VehicleSpeed')!;
      assert.equal(speed.unit, 'km/h');
      assert.equal(speed.samples, 10000);
      assert.equal(speed.numeric, true);

      const time = channels.find((c) => c.role === 'time')!;
      assert.equal(time.unit, 's');
    } finally {
      await file.close();
    }
  });

  it('computes the time axis from the time channel', async () => {
    const file = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    try {
      await file.ensureTimeAxes();
      const axis = file.groups[0]!.time!;
      assert.equal(axis.samples, 10000);
      assert.ok(Math.abs(axis.end - 9.999) < 1e-9);
      assert.ok(Math.abs((axis.tick.nominal ?? 0) - 0.001) < 1e-9);
      assert.equal(axis.tick.regularity, 'uniform');
      assert.equal(axis.monotonic, true);
    } finally {
      await file.close();
    }
  });

  it('decodes samples and applies the time window', async () => {
    const file = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    try {
      await file.ensureTimeAxes();
      const data = await file.readChannel('VehicleSpeed');
      assert.equal(data.t.length, 10000);
      assert.equal(data.unit, 'km/h');

      // 3.0 s 处注入 +10 阶跃
      const step = data.y[3000]! - data.y[2999]!;
      assert.ok(step > 9 && step < 11, `step should be ~10, got ${step}`);

      // 5.0 s 处注入 +25 单点尖峰
      assert.ok(data.y[5000]! > 85 && data.y[5000]! < 90);

      const windowed = await file.readChannel('CoolantTemp', { start: 1, end: 2 });
      assert.ok(windowed.t[0]! >= 1 && windowed.t[0]! <= 1.001);
      assert.ok(windowed.t[windowed.t.length - 1]! <= 2);
      assert.equal(windowed.totalSamples, 10000);
    } finally {
      await file.close();
    }
  });

  it('computes per-channel statistics', async () => {
    const file = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    try {
      const stats = await file.computeStats(['group0.VehicleSpeed', 'group0.Torque']);
      const speed = stats.get('group0.VehicleSpeed')!;
      assert.ok(speed.min! > 49 && speed.min! < 51);
      assert.ok(speed.max! > 87 && speed.max! < 88);
      const torque = stats.get('group0.Torque')!;
      assert.equal(torque.min, 100);
    } finally {
      await file.close();
    }
  });

  it('keeps separate time axes for multiple channel groups', async () => {
    const file = await Mdf4File.open(join(FIXTURES, 'multigroup.mf4'));
    try {
      await file.ensureTimeAxes();
      assert.equal(file.groups.length, 2);
      assert.equal(new Set(file.groups.map((g) => g.dataGroup)).size, 2);

      const paths = file.listChannels().map((c) => c.path);
      assert.ok(paths.includes('group0.fast'));
      assert.ok(paths.includes('group1.slow'));
      assert.ok(paths.includes('group0.time'));
      assert.ok(paths.includes('group1.time'));

      const fast = await file.readChannel('group0.fast');
      const slow = await file.readChannel('group1.slow');
      assert.equal(fast.t.length, 5000);
      assert.equal(slow.t.length, 50);
      assert.ok(Math.abs(file.groups[1]!.time!.end - 4.9) < 1e-9);
    } finally {
      await file.close();
    }
  });

  it('decodes DLDC-compressed data identically', async () => {
    const plain = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    const compressed = await Mdf4File.open(join(FIXTURES, 'compressed.mf4'));
    try {
      const a = await plain.readChannel('VehicleSpeed');
      const b = await compressed.readChannel('VehicleSpeed');
      assert.equal(b.t.length, a.t.length);
      for (const index of [0, 3000, 5000, 9999]) {
        assert.ok(Math.abs(a.y[index]! - b.y[index]!) < 1e-9, `sample ${index} differs`);
      }
    } finally {
      await plain.close();
      await compressed.close();
    }
  });
});