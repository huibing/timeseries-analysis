import { open as fsOpen, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TsaError } from '../core/errors.js';
import type { FormatAdapter, OpenOptions, SeriesFile } from './types.js';

const adapters: FormatAdapter[] = [];

/** 注册（或替换同 id 的）格式适配器。后注册的排在后面，同分时优先级更低。 */
export function registerAdapter(adapter: FormatAdapter): void {
  const index = adapters.findIndex((a) => a.id === adapter.id);
  if (index >= 0) adapters[index] = adapter;
  else adapters.push(adapter);
}

export function listAdapters(): readonly FormatAdapter[] {
  return adapters;
}

export function supportedExtensions(): string[] {
  return [...new Set(adapters.flatMap((a) => a.extensions))].sort();
}

async function readHead(path: string, bytes: number): Promise<Uint8Array> {
  const fh = await fsOpen(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytes);
    const { bytesRead } = await fh.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export interface OpenedFile {
  file: SeriesFile;
  adapter: FormatAdapter;
}

/** 按「魔数 > 扩展名」选择适配器并打开文件。 */
export async function openFile(filePath: string, options?: OpenOptions): Promise<OpenedFile> {
  const absolute = resolve(filePath);
  const info = await stat(absolute).catch(() => null);
  if (!info || !info.isFile()) {
    throw new TsaError('E_FILE_NOT_FOUND', `file not found: ${absolute}`, 'check the path, or pass an absolute path');
  }

  const head = await readHead(absolute, 4096);
  let best: { adapter: FormatAdapter; score: number } | null = null;
  for (const adapter of adapters) {
    let score = 0;
    try {
      score = adapter.sniff(head, { path: absolute, size: info.size });
    } catch {
      score = 0;
    }
    if (!best || score > best.score) best = { adapter, score };
  }

  if (!best || best.score <= 0) {
    throw new TsaError(
      'E_UNSUPPORTED_FORMAT',
      `unsupported file format: ${absolute}`,
      `supported extensions: ${supportedExtensions().join(', ') || '(none registered)'}`,
      { extensions: supportedExtensions() },
    );
  }

  const file = await best.adapter.open(absolute, options);
  return { file, adapter: best.adapter };
}