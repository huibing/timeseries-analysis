# 时间序列分析工具（tsa）需求文档

> 状态：v0.1（M1 最小功能集）
> 最后更新：2026-12-03
> 适用范围：本仓库 `timeseries-analysis`，TypeScript 实现，命令行工具 `tsa`

---

## 1. 背景与目标

工程中积累了大量车辆 / 台架 / 试验测量数据，常见载体是 **ASAM MDF4（`.mf4`）** 和 **CSV**。
人和脚本都能打开它们，但 **AI agent 不行**：agent 只能读文本、看数字，无法"打开一个 200 MB 的 mf4 看一眼波形"。

因此需要一个**面向 AI agent 的时间序列分析 CLI**：

- 输入：一个测量文件（mf4 / csv，后续可扩展）；
- 输出：**结构化、体积可控、可直接进上下文**的 JSON（默认）；
- 能力：先"看清楚文件里有什么"（信号、时间轴、tick、采样质量），再"针对某个信号做判断"（突变、尖峰、缺口、卡死、漂移）。

### 1.1 非目标

- 不做波形绘制 / GUI（由上层可视化负责）。
- 不做数据编辑、写回、格式转换（M1 只读）。
- 不做 DBC / A2L 解析、总线报文解码。
- 不做跨文件对齐与批量回归（M2 再议）。

---

## 2. 使用者与调用方式

| 使用者 | 典型调用 |
| --- | --- |
| AI agent | `tsa inspect file.mf4 --format json`，读 JSON 后决定下一步 |
| 工程师 | `tsa signals file.mf4 --filter "*Temp*"`，人眼读表格 |
| 脚本 / CI | `tsa detect f.mf4 -s speed --sensitivity high --format ndjson`，管道消费 |

设计上以 **agent 为第一优先级**，人类可读表格为第二优先级。

---

## 3. 设计原则

1. **JSON 优先且稳定**：所有命令默认输出 JSON；字段一旦发布不轻易改名；带 `schemaVersion`。
2. **先发现、后分析**：agent 不需要预知文件内容。`inspect` / `signals` 负责发现，`describe` / `stats` / `detect` 负责分析。
3. **输出体积可控**：任何可能返回大量数据的命令都必须有上限参数（`--limit`、`--max-points`、`--max-events`），并在结果里明确告知是否被截断。
4. **错误可自愈**：错误返回结构化 `code` + `message` + `hint` + 候选值（例如"信号名拼错，你是不是要 X？"），agent 能据此重试。
5. **大文件不炸内存**：流式读取、按通道惰性解码、抽稀后再输出；默认内存上限与文件大小解耦。
6. **格式可插拔**：新增一种文件格式 = 新增一个 adapter 文件 + 注册，不改命令层、不改分析层。
7. **只读、幂等、可重复**：相同输入 + 相同参数 = 相同输出（不含时间戳等易变字段，或放在 `meta` 中）。

---

## 4. 文件格式支持与扩展性

### 4.1 M1 必须支持

| 格式 | 扩展名 | 说明 |
| --- | --- | --- |
| MDF4 | `.mf4` | ASAM MDF 4.x，含压缩（DZ/DLDC）、多 data group / channel group、虚拟时间通道、线性/表格转换、单位 |
| CSV | `.csv` `.tsv` `.txt` | 分隔符自动识别（`,` `;` `\t` `|`）、RFC4180 引号、表头识别、时间列识别、单位提取 |

MDF3（`.mdf`）由底层库顺带支持，作为 **experimental** 暴露，不承诺。

### 4.2 扩展性要求（硬性）

- 定义统一的 `FormatAdapter` 接口（见 `docs/format-adapters.md`）。
- 通过 **扩展名 + 文件头魔数** 双重探测选择 adapter；扩展名不符但内容合法时也能打开（例如 `.dat` 实际是 mf4）。
- 未知扩展名 + 无法探测时，给出明确错误并列出已注册格式。
- 新增格式只需：
  1. 在 `src/formats/<id>/index.ts` 实现 `FormatAdapter`；
  2. 在 `src/formats/registry.ts` 注册一行；
  3. 补 fixtures 与测试。
- 命令层（`inspect`/`signals`/`read`/`stats`/`detect`）**不得**出现任何 `if (format === 'mf4')` 分支。

### 4.3 后续候选（M2+）

Parquet、TDMS、MAT v5、HDF5、InfluxDB 导出、`.csv.gz`。

---

## 5. 核心概念（输出中的统一语义）

| 概念 | 定义 |
| --- | --- |
| 信号（signal） | 一个随时间变化的通道；有 `name`、`unit`、`sampleCount`、`role` |
| 时间通道（time channel） | 信号的时间基；一个文件可有多个（MDF 的多个 channel group） |
| 时间轴（timeAxis） | 由某信号的 t 数组推导：`start`/`end`/`duration`/`tick`/`gaps` |
| tick | 采样间隔的统计描述：`nominal`（标称）、`median`、`mean`、`min`、`max`、`jitterRatio`（抖动比）、`regularity`（uniform/jittered/irregular） |
| 时间单位 | 统一用 **秒（float）**；`--absolute` 时同时给出 ISO-8601 UTC 绝对时间 |
| 突变（step） | 信号在极短时间内发生的**持续性**电平跳变（跳变后维持新电平） |
| 尖峰（spike） | 单点或极短窗口的**孤立**偏离，随后回到原电平 |
| 缺口（gap） | 时间轴上相邻样本间隔显著大于正常 tick |
| 卡死（flatline） | 连续长时间数值几乎不变 |
| 漂移（drift） | 全段线性趋势的斜率 / 总变化量 |

> 关键区分：**突变是"换了新电平并保持"，尖峰是"跳一下又回来"**。两者的工程含义完全不同，检测器必须分开。

---

## 6. 最小功能集（M1）

M1 = 8 个命令。少一个都不算完成。

### 6.1 `tsa formats` — 格式能力发现

- 列出已注册格式：`id`、`displayName`、`extensions`、`capabilities`（是否支持单位、绝对时间、多时间轴、惰性读取）。
- 用途：agent 第一次接触工具时自检"你能读什么"。

### 6.2 `tsa inspect <file>` — 文件概览（第一个该跑的命令）

必须回答：

1. 这是什么文件？（格式、格式版本、大小、记录起始绝对时间）
2. 里面有多少东西？（data group 数、channel group 数、通道数、信号数、总样本数）
3. 时间范围是多少？（`start` / `end` / `duration`）
4. **时间 tick 是多少？**（标称步长、抖动、是否等间隔）
5. 信号名有哪些？（默认最多列 50 个 + 总数，完整列表指向 `signals`）

验收标准：

- 对一个 1 GB 的 mf4，`inspect` 不读取全部样本数据，耗时 < 3 s（只读元数据）。
- 输出包含 `timeAxis.tick.nominal` 与 `regularity`。
- 文件损坏 / 格式不支持时返回可读错误，而不是堆栈。

### 6.3 `tsa signals <file>` — 信号清单

- 每个信号返回：`name`、`path`（组内路径，用于消歧）、`unit`、`dtype`、`role`（signal/time）、`sampleCount`、`tStart`、`tEnd`、`min`、`max`、`group`。
- 支持 `--filter <glob>`（`*Temp*`、`Engine?Speed`，大小写不敏感）、`--limit`、`--offset`、`--sort name|samples|tstart`。
- 同名信号（MDF 多 channel group 常见）必须用 `path` 消歧，且 `name` 保持可读。
- `min`/`max`/`mean` 需要读数据；提供 `--no-stats` 跳过（大文件只取元数据）。
- 输出 `total` / `returned` / `offset`，agent 可翻页。

### 6.4 `tsa describe <file> --signal <name>` — 单信号画像

在 `signals` 的单行信息之外，额外回答：

1. 时间轴质量：tick 统计、抖动比、是否单调递增、重复时间戳数量；
2. 缺口清单（最多 20 条）：`tStart`、`tEnd`、`duration`、估算缺失样本数；
3. 数值质量：NaN 数量/占比、恒定值占比、最长恒定段；
4. 基础统计：min/max/mean/std/median/p95；
5. 该信号关联的时间通道名。

### 6.5 `tsa read <file> --signal <name>` — 取数

- 参数：`--start`、`--end`（秒，相对或 `--absolute`）、`--max-points`（默认 2000）、`--method minmax|lttb|stride|none`。
- 默认 `minmax`：保极值抽稀，**不会漏掉尖峰**（这是 agent 判断突变的前提）。
- 返回 `points: [[t, y], ...]`（紧凑二元组），附 `returned` / `total` / `decimated` / `method`。
- `--format csv` 时输出两列 CSV，便于管道处理。

### 6.6 `tsa stats <file> --signal <name>` — 统计

- 计数：`count`、`valid`、`nan`、`missing`；
- 位置/离散：`min`、`max`、`mean`、`std`、`rms`、`median`；
- 分位：`p01`、`p05`、`p25`、`p75`、`p95`、`p99`；
- 形态：`first`、`last`、`slope`（最小二乘，单位/秒）、`integral`（梯形积分，单位·秒）、`zeroCrossings`；
- 支持 `--start` / `--end` 时间窗。

### 6.7 `tsa detect <file> --signal <name>` — 突变 / 异常检测（核心）

**必须实现的检测器**：

| 检测器 | 输出事件字段 | 默认开关 |
| --- | --- | --- |
| `step` 突变 | `tStart`、`delta`、`deltaRatio`、`direction`、`score` | ✅ |
| `spike` 尖峰 | `t`、`value`、`residual`、`score`、`direction` | ✅ |
| `gap` 缺口 | `tStart`、`tEnd`、`duration`、`missingSamples` | ✅ |
| `flatline` 卡死 | `tStart`、`tEnd`、`duration`、`value` | ✅ |
| `drift` 漂移 | 不作为事件，输出 `trend` 汇总（`slope`、`r2`、`totalChange`） | ✅ |
| `oscillation` 振荡 | 汇总：`zeroCrossings`、`dominantPeriod`、`amplitude` | 按需 |

- 阈值策略：基于 **MAD 鲁棒标准差**（抗野点），不用普通 std。
- 提供 `--sensitivity low|medium|high` 预设（对应 sigma 倍数 10/6/4），同时允许 `--threshold <k>` 直接指定。
- `--min-duration`（秒）过滤瞬时噪声；`--window` 控制局部基线窗口。
- 输出必须包含 `summary.byType` 计数，事件数组有 `--max-events`（默认 200）上限并标记 `truncated`。
- **验收样例**：对一段人为注入"3.0 s 处 +10 阶跃、5.0 s 处单点尖峰、7.0 s 起 1 s 恒定"的信号，三类事件都能被检出，时间误差 < 2 个 tick，且不把阶跃误报为尖峰。

### 6.8 `tsa schema` — 机器可读自描述

- 输出命令、参数、类型、默认值、枚举、输出 schema 版本、错误码表。
- 用途：agent 无需读文档即可构造正确调用；也便于上层生成工具定义（function calling schema）。

---

## 7. 输出契约

### 7.1 成功

```json
{
  "ok": true,
  "schemaVersion": "1.0",
  "command": "signals",
  "data": { },
  "meta": { "elapsedMs": 12, "file": "a.mf4", "format": "mdf4" }
}
```

- 所有数值型时间单位为 **秒**；`--absolute` 时增加 `*Iso` 字段，不替换原字段。
- 数值保留：JSON 输出不做四舍五入（保留 double 原值）；表格输出做可读格式化。

### 7.2 失败

```json
{
  "ok": false,
  "schemaVersion": "1.0",
  "error": {
    "code": "E_SIGNAL_NOT_FOUND",
    "message": "signal \"sped\" not found in a.mf4",
    "hint": "did you mean \"speed\"?",
    "details": { "candidates": ["speed", "speed_raw"] }
  }
}
```

### 7.3 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 内部错误 |
| 2 | 参数错误（`E_USAGE`） |
| 3 | 文件不存在 / 不可读（`E_FILE_NOT_FOUND`） |
| 4 | 格式不支持 / 解析失败（`E_UNSUPPORTED_FORMAT`、`E_PARSE`） |
| 5 | 信号不存在（`E_SIGNAL_NOT_FOUND`） |
| 6 | 信号不可分析（非数值、样本为空） |

### 7.4 输出格式

`--format json`（默认）｜`table`（人类可读）｜`csv`（`read` 专用）｜`ndjson`（事件流式消费）。
`--pretty` 缩进 JSON；`--out <file>` 写文件；`--quiet` 抑制 stderr 提示。

---

## 8. 非功能需求

| 项 | 要求 |
| --- | --- |
| 运行环境 | Node.js ≥ 20.11（Windows / Linux / macOS），无原生编译依赖 |
| 依赖 | 运行时依赖 ≤ 2 个，优先纯 JS |
| 启动开销 | `tsa --version` < 150 ms |
| 内存 | 默认不随文件大小线性增长；单通道全量分析允许 O(n)，n 为样本数（1e7 样本 ≈ 160 MB，需在文档标注） |
| 确定性 | 同一输入同一参数输出逐字节一致（`meta.elapsedMs` 除外） |
| 日志 | stdout 只放结果，提示/警告走 stderr；第三方库的 `console.log` 必须被拦截 |
| 编码 | UTF-8；CSV 支持 BOM；中文信号名不截断 |
| 安全 | 只读打开文件；不执行文件内任何脚本 |

---

## 9. 交付物清单

| 交付物 | 位置 |
| --- | --- |
| 需求文档（本文） | `docs/requirements.md` |
| CLI 契约（命令/参数/输出） | `docs/cli-spec.md` |
| 格式适配器扩展指南 | `docs/format-adapters.md` |
| 使用说明 | `README.md` |
| 实现 | `src/` |
| 测试 + fixtures | `test/` |

---

## 10. 验收清单（Definition of Done）

- [ ] `npm run build` 零错误，`npm test` 全绿。
- [ ] 8 个命令全部可用，`--help` 与 `tsa schema` 一致。
- [ ] 用真实 mf4 文件跑通 `inspect → signals → describe → stats → detect` 全链路。
- [ ] 用含引号、分号分隔、时间列为 ISO 时间的 CSV 跑通同一链路。
- [ ] 错误路径：文件不存在、扩展名错误、信号名拼错、非数值信号，均返回结构化错误且退出码正确。
- [ ] 新增一个假格式 adapter（测试用）不需要修改命令层代码。
- [ ] 抽稀后尖峰仍可见（`minmax` 保极值）。
- [ ] 阶跃不被误报为尖峰（见 6.7 验收样例）。

---

## 11. 里程碑

| 里程碑 | 内容 |
| --- | --- |
| **M1（本次）** | 上述 8 命令 + mf4/csv 双格式 + 测试 |
| M2 | 多信号批量检测、跨文件对齐、`compare` 命令、Parquet/TDMS、`.csv.gz` |
| M3 | 频谱分析（FFT）、阶次分析、报告生成（Markdown/HTML） |