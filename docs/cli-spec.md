# tsa CLI 契约

> 版本：schema 1.0 · 对应 `tsa` 0.1.x
> 本文件是**机器可读契约的人类可读版本**。运行时以 `tsa schema` 的输出为准。

---

## 1. 调用形式

```
tsa <command> [file] [options]
tsa --version
tsa --help
tsa <command> --help
```

- 命令名、选项名全小写，长选项用 `--kebab-case`，短选项用单字母。
- 选项可写成 `--signal speed` 或 `--signal=speed`。
- 布尔选项用 `--stats` / `--no-stats` 开关。
- 列表型选项用逗号分隔：`--detectors step,spike`。
- 未知命令/选项一律报 `E_USAGE` 并给出最接近的候选。

## 2. 全局选项

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--format` | `json\|table\|csv\|ndjson` | `json` | 输出格式。`csv` 仅 `read` 支持 |
| `--pretty` | bool | false | JSON 缩进 2 空格 |
| `--out <path>` | string | – | 写入文件而不是 stdout |
| `--quiet` | bool | false | 抑制 stderr 警告 |
| `--absolute` | bool | false | 额外输出 ISO-8601 UTC 绝对时间字段 |
| `--engine` | `js\|rust` | `js` | MDF4 解析引擎；`rust` 需先 `npm run build:bridge`（也可用 `TSA_MF4_ENGINE=rust`） |
| `--time-column <name>` | string | 自动 | CSV：指定时间列（也接受列序号，从 0 开始） |
| `--delimiter <char>` | string | 自动 | CSV：`','` `';'` `'\t'` `'|'` |
| `--no-header` | bool | false | CSV：首行不是表头 |
| `--help` | bool | – | 打印帮助 |
| `--version` | bool | – | 打印版本 |

> 时间参数（`--start`/`--end`）单位统一为**秒**；`--absolute` 时也接受 ISO-8601 字符串。

---

## 3. 命令

### 3.1 `tsa formats`

列出已注册的文件格式及其能力。

```json
{
  "ok": true, "schemaVersion": "1.0", "command": "formats",
  "data": {
    "formats": [
      {
        "id": "mdf4",
        "displayName": "ASAM MDF4",
        "extensions": [".mf4"],
        "capabilities": {
          "units": true, "absoluteTime": true, "multipleTimeAxes": true,
          "lazyRead": true, "compressed": true
        },
        "experimental": false
      }
    ]
  }
}
```

### 3.2 `tsa inspect <file>`

文件级概览。**不读取样本数据**（CSV 例外：需要一遍扫描建立列元数据）。

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--signals` | bool | false | 在结果中包含完整信号名列表（默认最多 50 个） |

输出 `data`：

| 字段 | 说明 |
| --- | --- |
| `file.path` / `file.name` | 绝对路径 / 文件名 |
| `file.format` / `formatName` / `formatVersion` | `mdf4` / `ASAM MDF4` / `4.10` |
| `file.sizeBytes` | 文件字节数 |
| `file.startTime` | 记录起始绝对时间（ISO-8601 UTC），无则 `null` |
| `timeAxis.start` / `end` / `duration` | 秒；多时间轴时取所有组的并集 |
| `timeAxis.samples` | 主时间轴（样本数最多的 channel group）样本数 |
| `timeAxis.tick.nominal` | 标称采样间隔（秒，取中位数） |
| `timeAxis.tick.median` / `mean` / `min` / `max` | 间隔统计 |
| `timeAxis.tick.jitterRatio` | `(p99-p01)/median`，0 表示完全等间隔 |
| `timeAxis.tick.regularity` | `uniform`（<0.01）/ `jittered`（<0.25）/ `irregular` |
| `timeAxis.monotonic` | 时间是否单调不减 |
| `counts.dataGroups` / `channelGroups` / `channels` / `signals` / `timeChannels` | 计数 |
| `counts.samples` | 所有 channel group 样本数之和（多时间轴文件会大于 `timeAxis.samples`） |
| `groups[]` | 每个 channel group：`index`、`name`、`channels`、`samples`、`timeChannel`、`tStart`、`tEnd` |
| `signals` | 信号名数组（最多 50 个，`--signals` 时全量） |
| `signalsTotal` / `signalsTruncated` | 总数 / 是否截断 |

### 3.3 `tsa signals <file>`

信号清单，带基础统计。

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--filter <glob>` | string | – | 名称通配，`*` `?`，大小写不敏感；也可匹配 `path` |
| `--limit <n>` | number | 200 | 返回条数 |
| `--offset <n>` | number | 0 | 跳过条数 |
| `--sort <field>` | `name\|samples\|tstart\|unit` | `name` | 排序字段 |
| `--stats` / `--no-stats` | bool | `--stats` | 是否计算 `min`/`max`/`mean`（需要读数据，大文件可关） |

> `--no-stats` 时 `min` / `max` / `mean` 为 `null`；`--stats` 时对**当前页**的通道计算，不是全文件。

`data.signals[]` 字段：

| 字段 | 说明 |
| --- | --- |
| `name` | 显示名（同组内唯一；跨组重复时仍保持原名，用 `path` 消歧） |
| `path` | `<group>.<name>` 形式的全路径，如 `group0.VehicleSpeed` |
| `unit` | 单位，无则 `null` |
| `dtype` | 粗粒度提示：`float64` `int64` `uint64` `string` `unknown`（底层库只暴露 numberType，不区分 float32/64） |
| `role` | `signal` / `time` |
| `numeric` | 是否可做数值分析 |
| `samples` | 样本数 |
| `tStart` / `tEnd` | 该通道时间范围（秒） |
| `min` / `max` / `mean` | `--no-stats` 时为 `null` |
| `group` | channel group 索引 |
| `timeChannel` | 关联时间通道名 |

`data` 顶层另有 `total` / `returned` / `offset` / `limit`。

### 3.4 `tsa describe <file> --signal <name>`

单信号画像：时间轴质量 + 数值质量 + 基础统计。

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--signal <name>` | string | **必填** | 信号名、`path` 或唯一前缀 |
| `--start` / `--end` | number | – | 时间窗（秒） |
| `--max-points <n>` | number | 0 | >0 时先抽稀再分析（大文件用） |

输出 `data`：

```json
{
  "file": { "...": "..." },
  "signal": { "name": "VehicleSpeed", "path": "group0.VehicleSpeed", "unit": "km/h", "dtype": "float64", "role": "signal", "numeric": true, "samples": 10000, "group": 0, "timeChannel": "time" },
  "range": { "start": 0, "end": 9.999, "duration": 9.999 },
  "timeAxis": {
    "start": 0, "end": 9.999, "duration": 9.999, "samples": 10000, "unit": "s",
    "tick": { "nominal": 0.001, "median": 0.001, "mean": 0.001, "min": 0.001, "max": 0.001, "jitterRatio": 0, "regularity": "uniform" },
    "monotonic": true,
    "duplicateTimestamps": 0,
    "gaps": [ { "tStart": 4.2, "tEnd": 4.5, "duration": 0.3, "missingSamples": 300 } ],
    "gapsTotal": 1,
    "gapsTruncated": false
  },
  "stats": { "count": 10000, "valid": 10000, "nan": 0, "min": 50.0, "max": 87.5, "mean": 55.3, "std": 6.2, "median": 53.1, "p95": 61.0 },
  "quality": {
    "nanRatio": 0,
    "constantRatio": 0.6,
    "longestConstantRun": { "tStart": 0, "tEnd": 6.0, "duration": 6.0, "value": 100 }
  }
}
```

### 3.5 `tsa read <file> --signal <name>`

取数，默认保极值抽稀。

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--signal <name>` | string | **必填** | |
| `--start` / `--end` | number | 全段 | 时间窗（秒） |
| `--max-points <n>` | number | 2000 | 返回上限；`0` 表示不抽稀 |
| `--method` | `minmax\|lttb\|stride\|none` | `minmax` | 抽稀算法 |

`minmax` 保证每个桶内极值点被保留，尖峰不会因抽稀而消失。

输出 `data`：`signal`、`path`、`unit`、`range`、`total`（窗口内样本数）、`returned`、`decimated`、`method`（未抽稀时为 `none`）、`points`（`[[t,y], ...]`）。`--absolute` 时追加 `startIso` / `endIso`。

`--format csv` 输出：

```csv
t,value
0,50.01
0.001,50.02
```

### 3.6 `tsa stats <file> --signal <name>`

| 选项 | 类型 | 默认 |
| --- | --- | --- |
| `--signal` | string | 必填 |
| `--start` / `--end` | number | 全段 |

输出字段：`count`、`valid`、`nan`、`missing`、`min`、`max`、`mean`、`std`、`rms`、`median`、`percentiles{p01,p05,p25,p75,p95,p99}`、`first`、`last`、`slope`（单位/秒）、`integral`（梯形积分）、`zeroCrossings`。

### 3.7 `tsa detect <file> --signal <name>`

突变 / 异常检测。

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--signal` | string | 必填 | |
| `--detectors <list>` | `step,spike,gap,flatline,oscillation` | `step,spike,gap,flatline` | |
| `--sensitivity` | `low\|medium\|high` | `medium` | 对应阈值倍数 10 / 6 / 4 |
| `--threshold <k>` | number | – | 直接指定鲁棒 sigma 倍数，覆盖 `--sensitivity` |
| `--window <n>` | number | 自动（≈样本数/200，奇数，3..1001） | 局部电平估计窗口（样本数） |
| `--min-duration <s>` | number | 自动（`max(0.05, 10×tick)`） | 事件最短持续时间，过滤噪声 |
| `--gap-factor <k>` | number | 5 | 间隔 > k×中位 tick 视为缺口 |
| `--max-events <n>` | number | 200 | 事件上限 |
| `--start` / `--end` | number | 全段 | |

判据（全部基于 MAD 鲁棒标准差，单个尖峰不会抬高阈值）：

- `step`：相邻斜率超过 `threshold × sigma`，且跳变后电平变化满足 `0.5 ≤ Δ/jump ≤ 2.5`。
  下界排除单点尖峰（跳出去又跳回来，Δ≈0），上界排除斜坡拐点（Δ 随窗口放大）。
- `spike`：与前后邻居反向，且偏离两者中点超过阈值。
- `gap`：`dt > gapFactor × median(dt)`。
- `flatline`：连续样本变化 ≤ `max(1e-12, 1e-9×量级)`，且持续 ≥ `min-duration`。
- `oscillation`：相对均值的过零次数、主周期、幅度。

事件字段：

| 类型 | 字段 |
| --- | --- |
| `step` | `type`、`tStart`、`tEnd`、`delta`、`deltaRatio`、`direction`、`score`、`details.before`、`details.after` |
| `spike` | `type`、`tStart`、`tEnd`、`value`、`residual`、`direction`、`score` |
| `gap` | `type`、`tStart`、`tEnd`、`duration`、`missingSamples` |
| `flatline` | `type`、`tStart`、`tEnd`、`duration`、`value`、`samples` |
| `oscillation` | 不产生事件，写入 `oscillation` 汇总 |

`data` 顶层：`params`（解析后的实际阈值）、`events`、`trend{slope,r2,totalChange,direction}`、`oscillation`（未启用时 `null`）、`summary{total,byType}`、`truncated`。
`--absolute` 时追加 `startIso` / `endIso`。

`score` 为鲁棒显著性（`|跳变|/sigma`），噪声为零时上限截断为 `1e6`，保证 JSON 中不出现 `Infinity`。

### 3.8 `tsa schema`

输出全部命令、参数、类型、默认值、枚举、错误码、格式列表。用于 agent 自发现 / 生成 function-calling 定义。

---

## 4. 错误码

| code | exit | 触发条件 | hint 示例 |
| --- | --- | --- | --- |
| `E_USAGE` | 2 | 未知命令/选项、缺必填参数、类型错误 | `did you mean --signal?` |
| `E_FILE_NOT_FOUND` | 3 | 路径不存在 | `check the path or use an absolute path` |
| `E_UNSUPPORTED_FORMAT` | 4 | 无适配器 / 魔数不符 | `supported: .mf4, .csv, .tsv` |
| `E_PARSE` | 4 | 文件损坏、编码错误、CSV 行列不齐 | `line 42 has 5 fields, header has 4` |
| `E_SIGNAL_NOT_FOUND` | 5 | 信号名无匹配 | `did you mean "speed"?`（附 `details.candidates`） |
| `E_SIGNAL_AMBIGUOUS` | 5 | 前缀匹配到多个信号 | `details.candidates` 列出全部 |
| `E_NOT_NUMERIC` | 6 | 对文本通道做数值分析 | `use tsa read --format csv to inspect raw values` |
| `E_EMPTY` | 6 | 时间窗内无样本 | `range is 0..9.999 s` |
| `E_INTERNAL` | 1 | 未预期异常 | – |

错误体：

```json
{
  "ok": false, "schemaVersion": "1.0",
  "error": { "code": "E_SIGNAL_NOT_FOUND", "message": "...", "hint": "...", "details": { "candidates": ["speed"] } }
}
```

---

## 5. Agent 使用建议

```
1. tsa inspect f.mf4                       # 有什么、时间范围、tick
2. tsa signals f.mf4 --filter "*Temp*"     # 找到目标信号
3. tsa describe f.mf4 -s CoolantTemp       # 采样质量如何、有没有缺口
4. tsa detect f.mf4 -s CoolantTemp         # 有没有突变/尖峰/卡死
5. tsa read f.mf4 -s CoolantTemp --start 3 --end 4 --max-points 200   # 看细节
```

- 先 `inspect` 再 `signals`，避免凭猜测传信号名。
- `detect` 返回 `truncated: true` 时，缩小时间窗或提高 `--threshold`。
- 所有时间都是秒；需要绝对时间加 `--absolute`。