import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  json: any;
}

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: process.cwd() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      let json: unknown = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = null;
      }
      resolve({ code: code ?? -1, stdout, stderr, json });
    });
  });
}

describe('cli', () => {
  it('prints the version', async () => {
    const result = await run(['--version']);
    assert.equal(result.code, 0);
    assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });

  it('prints help without arguments', async () => {
    const result = await run([]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /USAGE/);
    assert.match(result.stdout, /inspect/);
  });

  it('lists formats', async () => {
    const result = await run(['formats']);
    assert.equal(result.code, 0);
    assert.equal(result.json.ok, true);
    const ids = result.json.data.formats.map((f: { id: string }) => f.id);
    assert.deepEqual(ids.sort(), ['csv', 'mdf4', 'mdf4-rust']);
  });

  it('inspects an mf4 file', async () => {
    const result = await run(['inspect', join(FIXTURES, 'uniform.mf4')]);
    assert.equal(result.code, 0);
    assert.equal(result.json.command, 'inspect');
    assert.equal(result.json.data.counts.signals, 4);
    assert.ok(Math.abs(result.json.data.timeAxis.tick.nominal - 0.001) < 1e-9);
    assert.equal(result.json.data.timeAxis.tick.regularity, 'uniform');
    assert.equal(result.json.data.file.startTime, '2026-01-02T03:04:05.000Z');
  });

  it('filters signals by glob', async () => {
    const result = await run(['signals', join(FIXTURES, 'uniform.mf4'), '--filter', '*Speed*']);
    assert.equal(result.code, 0);
    assert.equal(result.json.data.total, 1);
    assert.equal(result.json.data.signals[0].name, 'VehicleSpeed');
    assert.equal(result.json.data.signals[0].unit, 'km/h');
  });

  it('detects a step and a spike', async () => {
    const result = await run(['detect', join(FIXTURES, 'uniform.mf4'), '-s', 'VehicleSpeed']);
    assert.equal(result.code, 0);
    const events = result.json.data.events as Array<{ type: string; tStart: number }>;
    assert.ok(events.some((e) => e.type === 'step' && Math.abs(e.tStart - 3) < 0.01));
    assert.ok(events.some((e) => e.type === 'spike' && Math.abs(e.tStart - 5) < 0.01));
  });

  it('outputs CSV points for read', async () => {
    const result = await run([
      'read',
      join(FIXTURES, 'uniform.mf4'),
      '-s',
      'VehicleSpeed',
      '--start',
      '3',
      '--end',
      '3.005',
      '--max-points',
      '10',
      '--format',
      'csv',
    ]);
    assert.equal(result.code, 0);
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines[0], 't,value');
    assert.ok(lines.length > 2);
  });

  it('describes a CSV signal and reports gaps', async () => {
    const result = await run(['describe', join(FIXTURES, 'gap.csv'), '-s', 'value']);
    assert.equal(result.code, 0);
    assert.equal(result.json.data.timeAxis.gaps.length, 1);
    assert.ok(Math.abs(result.json.data.timeAxis.gaps[0].duration - 0.2) < 1e-6);
  });

  it('exposes a machine-readable schema', async () => {
    const result = await run(['schema']);
    assert.equal(result.code, 0);
    const names = result.json.data.commands.map((c: { name: string }) => c.name).sort();
    assert.deepEqual(names, [
      'describe',
      'detect',
      'formats',
      'inspect',
      'read',
      'schema',
      'signals',
      'stats',
    ]);
    assert.ok(result.json.data.errorCodes.length >= 8);
  });

  it('returns structured errors with correct exit codes', async () => {
    const missing = await run(['inspect', join(FIXTURES, 'nope.mf4')]);
    assert.equal(missing.code, 3);
    assert.equal(missing.json.error.code, 'E_FILE_NOT_FOUND');

    const badSignal = await run(['stats', join(FIXTURES, 'uniform.mf4'), '-s', 'VehicleSped']);
    assert.equal(badSignal.code, 5);
    assert.equal(badSignal.json.error.code, 'E_SIGNAL_NOT_FOUND');
    assert.ok(badSignal.json.error.hint.includes('VehicleSpeed'));

    const badOption = await run(['signals', join(FIXTURES, 'uniform.mf4'), '--limt', '5']);
    assert.equal(badOption.code, 2);
    assert.equal(badOption.json.error.code, 'E_USAGE');

    const nonNumeric = await run(['stats', join(FIXTURES, 'quoted.csv'), '-s', 'Note']);
    assert.equal(nonNumeric.code, 6);
    assert.equal(nonNumeric.json.error.code, 'E_NOT_NUMERIC');
  });
});