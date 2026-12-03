import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { TsaError } from '../src/core/errors.js';
import { registerBuiltinFormats } from '../src/formats/builtin.js';
import { listAdapters, openFile, registerAdapter } from '../src/formats/registry.js';
import type { FormatAdapter, SeriesFile } from '../src/formats/types.js';

registerBuiltinFormats();

class FakeFile implements SeriesFile {
  readonly formatId = 'fake';
  readonly formatVersion = '1';
  readonly startTime = null;
  readonly groups = [];
  constructor(readonly path: string) {
    this.sizeBytes = 0;
  }
  readonly sizeBytes: number;
  listChannels() {
    return [];
  }
  async readChannel(): Promise<never> {
    throw new Error('not implemented');
  }
  async close(): Promise<void> {}
}

const fakeAdapter: FormatAdapter = {
  id: 'fake',
  displayName: 'Fake format',
  extensions: ['.fake'],
  capabilities: {
    units: false,
    absoluteTime: false,
    multipleTimeAxes: false,
    lazyRead: true,
    compressed: false,
  },
  sniff(head) {
    return head.length >= 2 && head[0] === 0x46 && head[1] === 0x4b ? 1 : 0;
  },
  async open(path) {
    return new FakeFile(path);
  },
};

describe('format registry', () => {
  it('registers builtin formats', () => {
    const ids = listAdapters().map((a) => a.id);
    assert.ok(ids.includes('mdf4'));
    assert.ok(ids.includes('csv'));
  });

  it('selects an adapter by magic bytes even when the extension lies', async () => {
    registerAdapter(fakeAdapter);
    const dir = await mkdtemp(join(tmpdir(), 'tsa-registry-'));
    const file = join(dir, 'data.csv');
    await writeFile(file, Buffer.from('FK fake payload'));
    try {
      const { file: opened, adapter } = await openFile(file);
      assert.equal(adapter.id, 'fake');
      assert.equal(opened.formatId, 'fake');
      await opened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports unsupported formats with the supported extension list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tsa-registry-'));
    const file = join(dir, 'notes.bin');
    await writeFile(file, Buffer.from([0x00, 0x01, 0x02, 0x03]));
    try {
      await assert.rejects(
        () => openFile(file),
        (err: unknown) => err instanceof TsaError && err.code === 'E_UNSUPPORTED_FORMAT',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports missing files', async () => {
    await assert.rejects(
      () => openFile(join(tmpdir(), 'definitely-not-here-12345.mf4')),
      (err: unknown) => err instanceof TsaError && err.code === 'E_FILE_NOT_FOUND',
    );
  });
});