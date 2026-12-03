# mf4-bridge

把 Rust 的 [`mf4_parse`](https://github.com/huibing/mf4_rust) 包装成 NDJSON 子进程，供 tsa 的
`mdf4-rust` 适配器调用。协议见 [`docs/format-adapters.md`](../../docs/format-adapters.md#43-mdf4-双引擎)。

## 构建

```bash
npm run build:bridge
# 等价于
cargo build --release --manifest-path native/mf4-bridge/Cargo.toml
```

产物：`native/mf4-bridge/target/release/mf4-bridge(.exe)`

## 依赖

`Cargo.toml` 里用的是本地 path 依赖，默认指向与本仓库同级的 `rust/mf4_rust`：

```toml
mf4_parse = { path = "../../../../rust/mf4_rust" }
```

换成远端时改成：

```toml
mf4_parse = { git = "git@github.com:huibing/mf4_rust.git" }
```

`mf4_parse` 目前没有发布到 crates.io，所以只能用 path 或 git 依赖。

## 手动调试

bridge 就是「一行请求、一行响应」，可以直接喂：

```powershell
'{"id":1,"cmd":"open","path":"D:/path/to/run.mf4"}'
'{"id":2,"cmd":"read","dg":0,"cg":0,"cn":0,"start":0,"end":1}'
'{"id":3,"cmd":"close"}' | native/mf4-bridge/target/release/mf4-bridge.exe
```

也可以用环境变量 `TSA_MF4_BRIDGE` 指向任意位置的可执行文件。