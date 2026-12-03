# 格式适配器扩展指南

`tsa` 的所有文件格式能力都收敛在 `FormatAdapter` 一个接口后面。命令层与分析层只认
`SeriesFile` / `SeriesData`，**不允许出现任何格式分支**。

新增一种格式 = 实现一个 adapter + 注册一行 + 补测试。

---

## 1. 数据模型

```ts
// src/formats/types.ts（节选）

export interface FormatAdapter {
  /** 唯一 id，小写，如 'csv' | 'mdf4' | 'parquet' */
  readonly id: string;
  readonly displayName: string;
  /** 候选扩展名，含点，小写 */
  readonly extensions: string[];
  readonly capabilities: FormatCapabilities;
  /** 仍在实验阶段的格式 */
  readonly experimental?: boolean;

  /**
   * 内容探测：只给文件头（前 4 KiB）和路径，返回 0..1 的置信度。
   * 1 = 魔数完全匹配；0 = 明确不是；0.5 = 扩展名匹配但内容未验证。
   * 同一文件取所有 adapter 的最高分；同分时按注册顺序。
   */
  sniff(head: Uint8Array, ctx: { path: string; size: number }): number;

  /** 打开文件并建立元数据索引（不读取全部样本） */
  open(path: string, options: OpenOptions): Promise<SeriesFile>;
}

export interface SeriesFile {
  readonly path: string;
  readonly formatId: string;
  readonly formatVersion: string | null;
  readonly sizeBytes: number;
  /** 记录起始绝对时间，Unix 秒；无则 null */
  readonly startTime: number | null;
  readonly groups: GroupInfo[];

  listChannels(): ChannelInfo[];
  readChannel(name: string, options?: ReadChannelOptions): Promise<SeriesData>;

  /** 可选：一次性为一组通道算 min/max/mean，允许实现做单遍优化 */
  computeStats?(channelNames: string[]): Promise<Map<string, ChannelStats>>;

  /** 可选：补全 groups[].time（MDF4 会在首次调用时扫描时间通道） */
  ensureTimeAxes?(): Promise<void>;

  close(): Promise<void>;
}
```

`open()` 的第二个参数：

```ts
export interface OpenOptions {
  onProgress?: (message: string) => void;
  /** 格式专属选项，由适配器自行解释（CSV: timeColumn / delimiter / hasHeader） */
  formatOptions?: Record<string, unknown>;
}
```

关键约定：

1. **`listChannels()` 是纯元数据操作**，不得读取样本（CSV 可在 open 阶段做一遍扫描，但必须在
   `capabilities.lazyRead = false` 时说明）。
2. **`readChannel()` 返回相对时间**（秒，从该通道首个样本算起），由 adapter 保证；
   绝对时间通过 `SeriesFile.startTime` 表达，命令层负责拼接。
3. `t` 必须与 `y` 等长；缺失值用 `NaN`；`y` 为 `Float64Array`。
4. 通道名在文件内可能重复（MDF 的多个 channel group 常如此），adapter 必须提供稳定的
   `path`（`<group>.<name>`），并保证 `listChannels()` 中 `path` 唯一。
5. `readChannel()` 接受 `start`/`end`（秒），实现可以「先全读再切片」，但大文件应尽量
   利用格式自身的索引；`totalSamples` 必须返回**裁剪前**的样本数。
6. `groups[]` 中的 `dataGroup` 表示所属 data group（MDF4 一个 data group 可含多个 channel
   group），`index` 是 channel group 的扁平索引。

---

## 2. 能力声明

```ts
export interface FormatCapabilities {
  units: boolean;            // 能给出工程单位
  absoluteTime: boolean;     // 能给出记录起始绝对时间
  multipleTimeAxes: boolean; // 一个文件内存在多条独立时间轴
  lazyRead: boolean;         // listChannels 不需要遍历数据
  compressed: boolean;       // 支持压缩数据块
}
```

能力会原样出现在 `tsa formats` 输出里，agent 据此决定要不要用 `--absolute` 等选项。

---

## 3. 实现一个新格式（以 Parquet 为例）

### 3.1 建目录

```
src/formats/parquet/
├── index.ts        # adapter 实现
└── reader.ts       # 可选的底层解析
```

### 3.2 实现 adapter

```ts
// src/formats/parquet/index.ts
import type { FormatAdapter, SeriesFile, SeriesData, ChannelInfo } from '../types.js';

export const parquetAdapter: FormatAdapter = {
  id: 'parquet',
  displayName: 'Apache Parquet',
  extensions: ['.parquet'],
  capabilities: {
    units: false,
    absoluteTime: true,
    multipleTimeAxes: false,
    lazyRead: true,
    compressed: true,
  },
  sniff(head) {
    // "PAR1" 魔数在文件头与文件尾
    return head.length >= 4 && String.fromCharCode(...head.subarray(0, 4)) === 'PAR1' ? 1 : 0;
  },
  async open(path) {
    // 读取 schema / row group 元数据
    return new ParquetFile(path /* ... */);
  },
};

class ParquetFile implements SeriesFile {
  // ... 实现 SeriesFile 的 6 个成员
}
```

### 3.3 注册

```ts
// src/formats/registry.ts
import { parquetAdapter } from './parquet/index.js';

registerAdapter(parquetAdapter);   // 一行
```

注册顺序决定「同分时的优先级」：越具体、越可靠的格式放越前。

### 3.4 测试

在 `test/formats/parquet.test.ts` 里至少覆盖：

- `sniff` 正/负样例；
- `listChannels` 的 `path` 唯一性；
- `readChannel` 的长度一致、时间单调、NaN 处理；
- 时间窗裁剪的边界（`start` 恰好落在样本上、`end` 超出范围）；
- 一个真实 fixture（小于 200 KB，放 `test/fixtures/`）。

### 3.5 检查清单

- [ ] 命令层没有任何 `if (format === ...)`；
- [ ] `tsa formats` 能看到新格式；
- [ ] `tsa inspect` / `signals` / `describe` / `stats` / `detect` / `read` 全部跑通；
- [ ] 错误路径返回 `E_PARSE` 而不是抛原始异常；
- [ ] `docs/requirements.md` 的格式表已更新。

---

## 4. 已知实现要点

### 4.1 MDF4

- 底层使用 `@voltex-viewer/mdf-reader`（MDF3/MDF4 解析）。
- 该包发布物是「bundler 专用」的 ESM（相对导入无扩展名），因此构建时用 esbuild 打成
  `dist/vendor/mdf-reader.js`，运行时**动态 import**，见 `scripts/build.mjs`。
- 该库会向 stdout 打日志（`Cache stats...`、`Total Rows...`），adapter 在调用期间临时接管
  `console.log`，保证 CLI 的 stdout 只有 JSON。
- 物理值 = 原始值经 `##CC` 转换；adapter 调用 `deserializeConversion()` 得到转换函数并逐点应用。
- 虚拟时间通道（`channelType = VirtualTime`）的原始值是记录序号，必须应用转换才得到秒。
- `dtype` 只能取 `float64` / `int64` / `uint64`：底层库只暴露 numberType，不区分 float32/float64。
- 64 位整数通道会被转成 JS number，超过 2^53 会丢精度（M1 不做 BigInt 分析）。

### 4.2 CSV

- 分隔符自动探测：对 `,` `;` `\t` `|` 各解析前 5 行，取「字段数一致且 > 1」的候选。
- 表头判定：首行存在非数值字段且第二行同列多为数值 → 有表头；否则按 `col0..colN` 命名。
- 时间列：先按名称匹配（`time`、`t`、`timestamp`、`时间`、`seconds`…），
  再退化为「首列数值且单调递增」；都没有时用行号合成时间轴并给出 warning。
- 时间值：支持数值秒、epoch（s/ms/µs/ns 按量级识别）、ISO-8601、`HH:MM:SS.mmm`。
- 单位：从表头 `Name [unit]` 或 `Name (unit)` 提取。
- 缺失值：空串、`NaN`、`N/A`、`NA`、`null`、`-` → `NaN`。
- 流式解析（RFC4180，支持引号内换行），内存只保留元数据；`readChannel` 再走一遍取目标列。

### 4.3 MDF4 双引擎

`mdf4` 与 `mdf4-rust` 是两个 adapter，实现同一个 `SeriesFile` 契约，因此命令层完全无感：

| | `mdf4` | `mdf4-rust` |
| --- | --- | --- |
| 解析器 | `@voltex-viewer/mdf-reader`（JS） | `mf4_parse`（Rust） |
| 进程模型 | 进程内 | `mf4-bridge` 子进程 + NDJSON |
| 默认 | 是 | 否（`experimental: true`） |
| 启用 | – | `--engine rust` 或 `TSA_MF4_ENGINE=rust` |

**为什么是子进程而不是 napi 插件**：`tsa` 本身一次调用一个进程，多一个子进程的启动成本（约 5–20 ms）
可以忽略；而 napi 需要为每个平台预编译 `.node`、处理 `Send`/`Sync`（`Mf4Wrapper` 内含 `RefCell`），
收益只有「少一次进程启动」。等出现「一个进程里读几千次」的场景再换。

**协议**（`native/mf4-bridge/src/main.rs`）：

```text
{"id":1,"cmd":"open","path":"run.mf4"}
{"id":2,"cmd":"read","dg":0,"cg":0,"cn":1,"start":0,"end":1.5}
{"id":3,"cmd":"read","dg":0,"cg":0,"master":true}
{"id":4,"cmd":"close"}
```

- 请求/响应严格一一对应（靠 `id` 配对），stdout 只有响应行。
- 样本用 base64 编码的 little-endian f64 传输，避免 JSON 数字数组的开销。
- 通道用 `(dg, cg, cn)` 索引寻址：通道名在文件内可能重复（多个 group 都有 `speed`），
  按名字查会互相覆盖。`mf4_parse` 为此新增了 `get_channel_group_refs` / `get_channel_data_at` 等 API。
- 时间通道由 TS 侧根据 `groups[].master` 合成，保证与 JS 引擎的 `listChannels()` 一致。

**已知差异**：`formatVersion` 暂为 `null`；整数通道 `dtype` 更精确（`uint64`）；
Rust 侧 ≤ 2 GB 整体读入内存（> 2 GB mmap），JS 侧按需切片。