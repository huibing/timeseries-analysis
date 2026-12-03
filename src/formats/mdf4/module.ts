/**
 * `@voltex-viewer/mdf-reader` 的最小类型面。
 *
 * 运行时从 `dist/vendor/mdf-reader.js`（esbuild 产物）动态加载，
 * 因此这里不静态依赖该包，避免 Node 无法解析其无扩展名的 ESM 导入。
 */

export interface MdfConversionData {
  conversion: { fnBody: string; context: Record<string, unknown> } | null;
  textValues: Array<{ text: string; value?: number }>;
  unit: string | null;
}

export interface MdfChannel {
  readonly name: string;
  readonly channelType: number;
  readonly numberType: number;
  getConversion(): Promise<MdfConversionData>;
  getUnit(): Promise<string | null>;
}

export interface MdfChannelGroup {
  readonly name: string | null;
  readonly channels: MdfChannel[];
  readonly rowCount: number;
}

export interface MdfDataGroup {
  readonly channelGroups: MdfChannelGroup[];
}

export interface MdfFile {
  readonly filename: string;
  readonly version: number;
  readonly startTime?: number | undefined;
  getGroups(): MdfDataGroup[];
  read(
    channels: Array<{ channel: MdfChannel; buffer: { push(value: number | bigint): void } }>,
    options?: { onProgress?: () => void },
  ): Promise<void>;
}

export interface MdfModule {
  openMdfFile(file: unknown, options?: { onProgress?: (signalCount: number) => void }): Promise<MdfFile>;
  ChannelType: { Time: number; Signal: number; VirtualTime: number; Unknown: number };
  deserializeConversion(data: MdfConversionData): ((value: number) => number | string) | undefined;
}

let cached: Promise<MdfModule> | null = null;

export function loadMdfModule(): Promise<MdfModule> {
  if (!cached) {
    const url = new URL('../../../vendor/mdf-reader.js', import.meta.url);
    cached = import(url.href).then(
      (mod) => mod as unknown as MdfModule,
      (err: unknown) => {
        cached = null;
        throw err;
      },
    );
  }
  return cached;
}