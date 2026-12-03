#!/usr/bin/env node
/**
 * Build pipeline:
 *   1. bundle the MDF4 reader (its ESM uses extensionless imports) -> dist/vendor
 *   2. compile the TypeScript sources -> dist/src, dist/test
 *
 * Usage: node scripts/build.mjs [--no-tsc]
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
mkdirSync(join(root, 'dist', 'vendor'), { recursive: true });

await build({
  entryPoints: [join(root, 'vendor-src', 'mdf-reader-entry.ts')],
  outfile: join(root, 'dist', 'vendor', 'mdf-reader.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
});
console.log('bundled dist/vendor/mdf-reader.js');

if (!process.argv.includes('--no-tsc')) {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const res = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], {
    stdio: 'inherit',
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}