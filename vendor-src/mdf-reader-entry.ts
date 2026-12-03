/**
 * Bundling entry for @voltex-viewer/mdf-reader.
 *
 * The published package ships ESM with extensionless relative imports, which
 * Node cannot resolve natively. esbuild rewrites them into a single, loadable
 * ESM bundle (`dist/vendor/mdf-reader.js`). This file is intentionally outside
 * `src/` so `tsc` never emits it; only esbuild consumes it.
 */
export {
  openMdfFile,
  ChannelType,
  NumberType,
  deserializeConversion,
} from '@voltex-viewer/mdf-reader';
export type {
  MdfFile,
  MdfChannel,
  MdfChannelGroup,
  MdfDataGroup,
  MdfSource,
  SerializableConversionData,
  TextValue,
} from '@voltex-viewer/mdf-reader';