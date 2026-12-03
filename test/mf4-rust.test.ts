import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Mdf4File } from '../src/formats/mdf4/index.js';
import { findBridge, isRustEngineEnabled } from '../src/formats/mf4-rust/bridge.js';
import { Mf4RustFile } from '../src/formats/mf4-rust/index.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const bridgePath = findBridge();
const skip = bridgePath ? false : 'mf4-bridge not built (run `npm run build:bridge`)';

function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; json: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      let json: unknown = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = null;
      }
      resolve({ code: code ?? -1, json });
    });
  });
}

describe('mf4 rust engine', { skip }, () => {
  it('decodes the same samples as the JS reader', async () => {
    const js = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    const rust = await Mf4RustFile.open(join(FIXTURES, 'uniform.mf4'));
    try {
      const expected = await js.readChannel('group0.VehicleSpeed');
      const actual = await rust.readChannel('group0.VehicleSpeed');
      assert.equal(actual.t.length, expected.t.length);
      assert.equal(actual.unit, expected.unit);
      for (const index of [0, 1, 3000, 5000, 9999]) {
        assert.ok(
          Math.abs(expected.y[index]! - actual.y[index]!) < 1e-12,
          `sample ${index}: js=${expected.y[index]} rust=${actual.y[index]}`,
        );
      }
      assert.equal(rust.startTime, js.startTime);
      assert.equal(rust.sizeBytes, js.sizeBytes);
    } finally {
      await js.close();
      await rust.close();
    }
  });

  it('exposes the same channel set including synthesized time channels', async () => {
    const js = await Mdf4File.open(join(FIXTURES, 'uniform.mf4'));
    const rust = await Mf4RustFile.open(join(FIXTURES, 'uniform.mf4'));
    try {
      const jsPaths = js.listChannels().map((c) => c.path).sort();
      const rustPaths = rust.listChannels().map((c) => c.path).sort();
      assert.deepEqual(rustPaths, jsPaths);
      assert.equal(rust.listChannels().filter((c) => c.role === 'time').length, 1);
    } finally {
      await js.close();
      await rust.close();
    }
  });

  it('keeps separate time axes per channel group', async () => {
    const rust = await Mf4RustFile.open(join(FIXTURES, 'multigroup.mf4'));
    try {
      await rust.ensureTimeAxes();
      assert.equal(rust.groups.length, 2);
      assert.equal(rust.groups[0]!.time?.samples, 5000);
      assert.equal(rust.groups[1]!.time?.samples, 50);
      const paths = rust.listChannels().map((c) => c.path);
      assert.ok(paths.includes('group0.time'));
      assert.ok(paths.includes('group1.time'));
      assert.ok(paths.includes('group0.fast'));
      assert.ok(paths.includes('group1.slow'));
      const slow = await rust.readChannel('group1.slow');
      assert.equal(slow.t.length, 50);
    } finally {
      await rust.close();
    }
  });

  it('decodes compressed blocks identically to the JS reader', async () => {
    const js = await Mdf4File.open(join(FIXTURES, 'compressed.mf4'));
    const rust = await Mf4RustFile.open(join(FIXTURES, 'compressed.mf4'));
    try {
      const expected = await js.readChannel('group0.VehicleSpeed');
      const actual = await rust.readChannel('group0.VehicleSpeed');
      assert.equal(actual.t.length, expected.t.length);
      for (const index of [0, 3000, 5000, 9999]) {
        assert.ok(Math.abs(expected.y[index]! - actual.y[index]!) < 1e-12);
      }
    } finally {
      await js.close();
      await rust.close();
    }
  });

  it('applies the time window', async () => {
    const rust = await Mf4RustFile.open(join(FIXTURES, 'uniform.mf4'));
    try {
      const data = await rust.readChannel('group0.CoolantTemp', { start: 1, end: 2 });
      assert.ok(data.t.length >= 1000 && data.t.length <= 1001);
      assert.ok(data.t[0]! >= 1 && data.t[0]! <= 1.001);
      assert.ok(data.t[data.t.length - 1]! <= 2);
      assert.equal(data.totalSamples, 10000);
    } finally {
      await rust.close();
    }
  });

  it('produces the same detection result through the CLI', async () => {
    const args = ['detect', join(FIXTURES, 'uniform.mf4'), '-s', 'VehicleSpeed'];
    const js = await runCli(args);
    const rust = await runCli([...args, '--engine', 'rust']);
    assert.equal(rust.code, 0);
    assert.equal(rust.json.data.events.length, js.json.data.events.length);
    for (let i = 0; i < js.json.data.events.length; i++) {
      const a = js.json.data.events[i];
      const b = rust.json.data.events[i];
      assert.equal(b.type, a.type);
      assert.ok(Math.abs(b.tStart - a.tStart) < 1e-9);
      assert.ok(Math.abs(b.score - a.score) < 1e-6);
    }
  });

  it('falls back to the JS engine when the env var is unset', () => {
    assert.equal(isRustEngineEnabled(), false);
  });
});