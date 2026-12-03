import { csvAdapter } from './csv/index.js';
import { mdf4Adapter } from './mdf4/index.js';
import { mdf4RustAdapter } from './mf4-rust/index.js';
import { registerAdapter } from './registry.js';

let registered = false;

/** 注册内置格式。CLI 启动时调用；作为库使用时也可显式调用。 */
export function registerBuiltinFormats(): void {
  if (registered) return;
  registered = true;
  registerAdapter(mdf4Adapter);
  // 默认不参与竞争：只有 TSA_MF4_ENGINE=rust / --engine rust 时 sniff 才返回正分
  registerAdapter(mdf4RustAdapter);
  registerAdapter(csvAdapter);
}

export { csvAdapter, mdf4Adapter, mdf4RustAdapter };