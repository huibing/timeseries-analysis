import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { computeTimeAxis, findGaps } from '../src/core/timeAxis.js';
import { CsvFile, splitUnit } from '../src/formats/csv/index.js';
import { parseCsvText } from '../src/formats/csv/parser.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));

describe('csv parser', () => {
  it('parses quoted fields, embedded delimiters and CRLF', () => {
    const rows = parseCsvText('a,b\r\n"x,y",2\r\n', ',');
    assert.deepEqual(rows, [
      ['a', 'b'],
      ['x,y', '2'],
    ]);
  });

  it('parses escaped quotes and embedded newlines', () => {
    const rows = parseCsvText('"he said ""hi""",1\n"line1\nline2",2\n', ',');
    assert.deepEqual(rows, [
      ['he said "hi"', '1'],
      ['line1\nline2', '2'],
    ]);
  });

  it('keeps trailing empty fields', () => {
    assert.deepEqual(parseCsvText('a,b,\n1,2,\n', ','), [
      ['a', 'b', ''],
      ['1', '2', ''],
    ]);
  });
});

describe('splitUnit', () => {
  it('extracts bracketed and parenthesised units', () => {
    assert.deepEqual(splitUnit('Engine Speed [rpm]'), { name: 'Engine Speed', unit: 'rpm' });
    assert.deepEqual(splitUnit('Coolant Temp (degC)'), { name: 'Coolant Temp', unit: 'degC' });
    assert.deepEqual(splitUnit('Torque'), { name: 'Torque', unit: null });
  });
});

describe('CsvFile', () => {
  it('opens a semicolon CSV with BOM, ISO timestamps and units', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'quoted.csv'));
    try {
      const channels = file.listChannels();
      assert.equal(channels.length, 4);

      const time = channels.find((c) => c.role === 'time')!;
      assert.equal(time.unit, 's');
      assert.ok(file.startTime !== null && Math.abs(file.startTime - Date.UTC(2026, 0, 2, 3, 4, 0) / 1000) < 1);

      const speed = channels.find((c) => c.name === 'Engine Speed')!;
      assert.equal(speed.unit, 'rpm');
      assert.equal(speed.numeric, true);
      assert.equal(speed.samples, 200);

      const note = channels.find((c) => c.name === 'Note')!;
      assert.equal(note.numeric, false);

      const axis = file.groups[0]!.time!;
      assert.ok(Math.abs(axis.end - 19.9) < 0.05);
      assert.equal(axis.tick.regularity, 'uniform');
    } finally {
      await file.close();
    }
  });

  it('reads a column and windows it', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'quoted.csv'));
    try {
      const data = await file.readChannel('Engine Speed');
      assert.equal(data.t.length, 200);
      assert.equal(data.y[0], 800);
      assert.equal(data.unit, 'rpm');

      const windowed = await file.readChannel('Engine Speed', { start: 1, end: 2 });
      assert.ok(windowed.t.length >= 10 && windowed.t.length <= 11);
      assert.ok(windowed.t[0]! >= 1 && windowed.t[0]! <= 1.1);
    } finally {
      await file.close();
    }
  });

  it('handles a headerless file and NaN cells', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'noheader.csv'));
    try {
      const channels = file.listChannels();
      assert.deepEqual(
        channels.map((c) => c.name),
        ['col0', 'col1', 'col2'],
      );
      const data = await file.readChannel('col2');
      assert.equal(data.y.length, 100);
      assert.ok(Number.isNaN(data.y[50]!));
      assert.ok(!Number.isNaN(data.y[49]!));
    } finally {
      await file.close();
    }
  });

  it('honours the time unit declared in the header', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'millis.csv'));
    try {
      const axis = file.groups[0]!.time!;
      assert.ok(Math.abs((axis.tick.nominal ?? 0) - 0.01) < 1e-9);
      assert.ok(Math.abs(axis.end - 0.99) < 1e-9);
    } finally {
      await file.close();
    }
  });

  it('exposes gaps in the time axis', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'gap.csv'));
    try {
      const data = await file.readChannel('value');
      const axis = computeTimeAxis(data.t);
      const gaps = findGaps(data.t, axis.tick.median ?? 0, 5, 10);
      assert.equal(gaps.total, 1);
      assert.ok(Math.abs(gaps.gaps[0]!.duration - 0.2) < 1e-6);
    } finally {
      await file.close();
    }
  });

  it('returns cached column statistics', async () => {
    const file = await CsvFile.open(join(FIXTURES, 'quoted.csv'));
    try {
      const stats = await file.computeStats(['group0.Engine Speed']);
      const entry = stats.get('group0.Engine Speed')!;
      assert.equal(entry.min, 800);
      assert.equal(entry.max, 2790);
    } finally {
      await file.close();
    }
  });
});