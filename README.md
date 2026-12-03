# timeseries-analysis (`tsa`)

面向 AI agent 的时间序列分析 CLI。读 **ASAM MDF4（`.mf4`）** 与 **CSV**，输出结构化 JSON：
先看清文件里有什么（信号、时间轴、tick、采样质量），再判断某个信号有没有**突变 / 尖峰 / 缺口 / 卡死 / 漂移**。

```
$ tsa detect run.mf4 -s VehicleSpeed
type   tStart  tEnd  detail              score
-----  ------  ----  ------------------  -------
step   3       3     delta=10.0237 up    141.07
spike  5       5     value=87.4871 up    349.9
total 2: step=1, spike=1
trend: up slope=1.76006
```

> 状态：M1（8 个命令、双格式、MDF4 双引擎、52 个测试）。设计与契约见 [`docs/`](docs/)。

---

## 为什么是 CLI + JSON

Agent 打不开一个 200 MB 的 mf4，也读不了二进制。它需要的是：

1. **先发现**：这个文件里有哪些信号？时间范围？采样率？
2. **再分析**：某个信号在 3 秒左右是不是跳变了？跳了多少？是阶跃还是尖峰？
3. **结果可控**：一次输出不能把上下文撑爆，必须能分页、抽稀、截断。

`tsa` 把这三点做成稳定契约：默认 JSON、带 `schemaVersion`、错误结构化（`code` + `hint` + 候选值）、
每个可能返回大量数据的命令都有上限参数。

---

## 安装与构建

需要 Node.js ≥ 20.11。

```bash
npm install
npm run build          # 打包 MDF4 读取器 + 编译 TypeScript
npm test               # 52 个测试
node dist/src/cli.js --help
```

也可以直接当命令用：

```bash
npm link               # 之后可直接执行 tsa
tsa formats
```

### 可选的 Rust MDF4 引擎

默认引擎是纯 JS。想用 Rust 解析器（[`mf4_rust`](https://github.com/huibing/mf4_rust)）时：

```bash
npm run build:bridge   # 需要 Rust 工具链，产出 native/mf4-bridge/target/release/mf4-bridge
tsa inspect run.mf4 --engine rust
```

详见下面的「MDF4 双引擎」。

### 关于 MDF4 依赖

MDF4 解析使用 [`@voltex-viewer/mdf-reader`](https://www.npmjs.com/package/@voltex-viewer/mdf-reader)。
它发布的 ESM 使用了无扩展名的相对导入，Node 无法直接加载，因此 `npm run build` 会先用 esbuild
把它打成单文件 `dist/vendor/mdf-reader.js`（见 `scripts/build.mjs`），运行时再动态 `import`。
所以 **必须先 build，再运行**。

---

## 快速开始

```bash
# 1. 这个文件里有什么？
tsa inspect run.mf4

# 2. 找信号
tsa signals run.mf4 --filter "*Temp*" --limit 20

# 3. 看单个信号的采样质量（tick、抖动、缺口、恒定段）
tsa describe run.mf4 -s CoolantTemp

# 4. 有没有突变 / 尖峰 / 卡死？
tsa detect run.mf4 -s CoolantTemp --sensitivity high

# 5. 看细节（保极值抽稀，尖峰不会丢）
tsa read run.mf4 -s CoolantTemp --start 3 --end 4 --max-points 200
```

CSV 同样支持，分隔符、表头、时间列、单位都会自动识别：

```bash
tsa inspect data.csv
tsa signals data.csv --format table
tsa detect data.csv -s "Engine Speed [rpm]"
tsa read data.csv -s torque --format csv | head
```

---

## 命令一览

| 命令 | 作用 | 关键参数 |
| --- | --- | --- |
| `formats` | 列出已注册格式及能力 | – |
| `inspect <file>` | 文件概览：格式、信号数、时间范围、tick | `--signals` |
| `signals <file>` | 信号清单（单位、样本数、min/max） | `--filter` `--limit` `--offset` `--sort` `--no-stats` |
| `describe <file>` | 单信号画像：时间轴质量、缺口、恒定段 | `-s` `--start` `--end` `--max-points` |
| `read <file>` | 取数，默认保极值抽稀 | `-s` `--max-points` `--method minmax\|lttb\|stride\|none` |
| `stats <file>` | min/max/mean/std/分位数/斜率/积分 | `-s` `--start` `--end` |
| `detect <file>` | 突变 / 尖峰 / 缺口 / 卡死 | `-s` `--detectors` `--sensitivity` `--threshold` |
| `schema` | 机器可读的命令/参数/错误码描述 | – |

全局选项：`--format json|table|csv|ndjson`、`--pretty`、`--out <path>`、`--absolute`、`--quiet`、`--engine js|rust`，
以及 CSV 专用的 `--time-column`、`--delimiter`、`--no-header`。

---

## MDF4 双引擎

同一个 `SeriesFile` 契约下有两套 MDF4 实现，输出完全一致：

| 引擎 | 实现 | 启用方式 |
| --- | --- | --- |
| `js`（默认） | `@voltex-viewer/mdf-reader`，esbuild 打包 | 开箱可用 |
| `rust` | [`mf4_rust`](https://github.com/huibing/mf4_rust) + `mf4-bridge` 子进程 | `npm run build:bridge` 后 `--engine rust` |

```bash
npm run build:bridge
tsa detect run.mf4 -s VehicleSpeed --engine rust
TSA_MF4_ENGINE=rust tsa inspect run.mf4      # 环境变量等价
```

实现方式是 NDJSON 子进程而不是 napi 插件：`tsa` 本来就是一次调用一个进程，多一个进程的代价可忽略，
换来的是零 ABI 风险、不需要为每个平台预编译 `.node`。样本用 base64 编码的 f64 传输，
10k 点一次往返约 1 ms。

两者差异（已知且可接受）：

- Rust 引擎暂不返回 `formatVersion`（`inspect` 里显示 `-`）。
- Rust 引擎的整数通道 `dtype` 更精确（`uint64` 而非 `float64`）。
- Rust 侧 ≤ 2 GB 的文件整体读入内存（> 2 GB 走 mmap），JS 侧始终按需切片。
- 没构建 `mf4-bridge` 时 `--engine rust` 会明确报 `E_UNSUPPORTED_FORMAT` 并给出构建提示，不会静默降级。

---

## 输出契约

成功：

```json
{
  "ok": true,
  "schemaVersion": "1.0",
  "command": "signals",
  "data": { },
  "meta": { "file": "run.mf4", "format": "mdf4", "elapsedMs": 12 }
}
```

失败（退出码非 0，stdout 仍是 JSON）：

```json
{
  "ok": false,
  "schemaVersion": "1.0",
  "error": {
    "code": "E_SIGNAL_NOT_FOUND",
    "message": "signal \"VehicleSped\" not found",
    "hint": "did you mean \"VehicleSpeed\"?",
    "details": { "candidates": ["VehicleSpeed", "time"] }
  }
}
```

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 内部错误 |
| 2 | 参数错误 |
| 3 | 文件不存在 |
| 4 | 格式不支持 / 解析失败 |
| 5 | 信号不存在 / 有歧义 |
| 6 | 信号不可分析 / 空窗口 |

时间统一为**秒**；文件带绝对起始时间时，`--absolute` 会额外给出 `startIso` / `endIso`。

---

## 检测器

| 检测器 | 判据 | 事件字段 |
| --- | --- | --- |
| `step` 突变 | 相邻斜率显著超过鲁棒阈值，且跳变后电平**保持**（`0.5 ≤ Δ电平/跳变 ≤ 2.5`） | `tStart` `delta` `deltaRatio` `direction` `score` |
| `spike` 尖峰 | 与前后邻居反向、且偏离局部基线 | `tStart` `value` `residual` `direction` |
| `gap` 缺口 | 相邻样本间隔 > `gapFactor ×` 中位 tick | `tStart` `tEnd` `duration` `missingSamples` |
| `flatline` 卡死 | 连续样本变化小于数值容差且持续足够久 | `tStart` `tEnd` `duration` `value` |
| `drift` 漂移 | 全段最小二乘趋势 | `trend.slope` `r2` `totalChange` |
| `oscillation` 振荡 | 过零次数 / 主周期 / 幅度 | `oscillation` |

阈值用 **MAD 鲁棒标准差**，不会被单个尖峰抬高。`--sensitivity low|medium|high` 对应 10/6/4 倍 sigma。

“阶跃”和“尖峰”必须分开：前者换了电平并保持，后者跳一下又回来。测试里专门断言了两者不互相误报。

---

## 架构

```
src/
├── cli/            # 参数解析、帮助、命令实现、输出渲染
├── core/           # 纯算法：timeAxis / stats / decimate / detect
├── formats/        # 格式适配器
│   ├── types.ts    #   FormatAdapter / SeriesFile 契约
│   ├── registry.ts #   注册 + 魔数/扩展名探测
│   ├── csv/        #   流式 RFC4180 解析
│   ├── mdf4/       #   MDF4（经 esbuild 打包的读取器）
│   └── mf4-rust/   #   MDF4（Rust 子进程，可选）
└── util/

native/mf4-bridge/  # Rust NDJSON 桥，依赖 ../../rust/mf4_rust
```

命令层不包含任何格式分支：新增一种文件格式 = 实现一个 `FormatAdapter` + 注册一行。
详见 [`docs/format-adapters.md`](docs/format-adapters.md)。

---

## 测试

```bash
npm test
```

- `test/core.test.ts` — 数值、时间轴、统计、抽稀、检测器（含阶跃/尖峰互不误报）
- `test/csv.test.ts` — RFC4180、单位提取、无表头、NaN、毫秒单位、缺口
- `test/mdf4.test.ts` — 元数据、时间轴、样本解码、多 channel group、DLDC 压缩
- `test/mf4-rust.test.ts` — Rust 引擎与 JS 引擎逐点对拍（未构建 bridge 时自动跳过）
- `test/registry.test.ts` — 魔数优先于扩展名、不支持格式、缺失文件
- `test/cli.test.ts` — 端到端命令、退出码、错误结构

测试夹具在 `test/fixtures/`：

```bash
npm run fixtures:csv          # 重新生成 CSV 夹具
python test/fixtures/generate-mf4.py   # 重新生成 MF4 夹具（需 pip install asammdf）
```

---

## 限制（M1）

- 只读：不写回、不转换格式。
- MDF3（`.mdf`）由底层库顺带支持，但未做完整验证。
- CSV 假定 UTF-8；不支持 `.csv.gz`、GBK。
- 大通道分析是 O(n) 内存（约 16 B/样本）；`describe`/`detect` 建议先 `--start/--end` 缩窗。
- 不做频谱 / 阶次分析（M3）。

---

## 文档

- [`docs/requirements.md`](docs/requirements.md) — 需求与最小功能集
- [`docs/cli-spec.md`](docs/cli-spec.md) — 命令、参数、输出 schema、错误码
- [`docs/format-adapters.md`](docs/format-adapters.md) — 新增文件格式的步骤

## 仓库说明

本仓库使用 **SHA-256** 对象格式（与远端一致）。克隆、提交、推送都需要支持 sha256 的 Git
（2.42+ 默认可用）。不要用默认的 `git init`（SHA-1）重新初始化后再推送到这个远端，否则会报：

```
fatal: the receiving end does not support this repository's hash algorithm
```

确认当前仓库格式：

```bash
git rev-parse --show-object-format   # 期望输出 sha256
```

## License

MIT