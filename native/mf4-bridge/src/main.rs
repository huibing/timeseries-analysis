//! `mf4-bridge`：把 Rust 的 `mf4_parse` 暴露成 NDJSON 服务，供 tsa 的 Node CLI 调用。
//!
//! 协议：stdin 一行一个请求，stdout 一行一个响应（严格一一对应，便于客户端配对）。
//!
//! ```text
//! {"id":1,"cmd":"open","path":"run.mf4"}
//! {"id":2,"cmd":"read","dg":0,"cg":0,"cn":1,"start":0,"end":1.5}
//! {"id":3,"cmd":"close"}
//! ```
//!
//! 样本用 base64 编码的 little-endian f64 传输（比 JSON 数字数组快一个数量级）。

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use mf4_parse::{DataValue, Mf4Wrapper};
use serde_json::{json, Value};

#[derive(Clone, Copy)]
struct ChannelRef {
    dg: usize,
    cg: usize,
    cn: usize,
}

#[derive(Default)]
struct State {
    mf4: Option<Mf4Wrapper>,
    channels: Vec<Value>,
    index: HashMap<String, ChannelRef>,
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut state = State::default();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = handle_line(&mut state, &line);
        if writeln!(out, "{}", response).is_err() || out.flush().is_err() {
            break;
        }
        if response.get("cmd").and_then(Value::as_str) == Some("close") {
            break;
        }
    }
}

fn handle_line(state: &mut State, line: &str) -> Value {
    let request: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => return error(Value::Null, "E_PARSE", &format!("invalid JSON: {err}")),
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let cmd = request.get("cmd").and_then(Value::as_str).unwrap_or("");

    let result = match cmd {
        "ping" => Ok(json!({"pong": true})),
        "open" => cmd_open(state, &request),
        "channels" => cmd_channels(state),
        "read" => cmd_read(state, &request),
        "close" => {
            state.mf4 = None;
            state.channels.clear();
            state.index.clear();
            Ok(json!({"closed": true}))
        }
        other => Err(("E_USAGE", format!("unknown cmd {other:?}"))),
    };

    match result {
        Ok(data) => json!({"id": id, "ok": true, "data": data}),
        Err((code, message)) => error(id, code, &message),
    }
}

fn error(id: Value, code: &str, message: &str) -> Value {
    json!({"id": id, "ok": false, "error": {"code": code, "message": message}})
}

fn cmd_open(state: &mut State, request: &Value) -> Result<Value, (&'static str, String)> {
    let path = request
        .get("path")
        .and_then(Value::as_str)
        .ok_or(("E_USAGE", "open requires \"path\"".to_string()))?;
    let noop: fn(f64) = |_| {};
    let mf4 = Mf4Wrapper::new::<fn(f64)>(PathBuf::from(path), Some(&noop))
        .map_err(|e| ("E_PARSE", format!("cannot open {path}: {e}")))?;

    let mut channels = Vec::new();
    let mut index = HashMap::new();
    let mut groups = Vec::new();
    let mut used_paths: HashMap<String, usize> = HashMap::new();

    for (dg, cg, group) in mf4.get_channel_group_refs() {
        let flat_index = groups.len();
        let master = group.get_master();
        let master_name = master.map(|c| c.get_name().to_string());
        let master_unit = master
            .map(|c| c.get_unit().to_string())
            .filter(|u| !u.is_empty());
        let cycle_count = group.get_cycle_count();
        let name = group.get_acq_name().to_string();

        groups.push(json!({
            "index": flat_index,
            "dataGroup": dg,
            "channelGroup": cg,
            "name": if name.is_empty() { Value::Null } else { Value::String(name) },
            "samples": cycle_count,
            "master": master_name,
            "masterUnit": master_unit,
            "comment": null_if_empty(group.get_comment()),
        }));

        for (cn, channel) in group.get_channels().iter().enumerate() {
            let base = format!("group{flat_index}.{}", channel.get_name());
            let seen = used_paths.entry(base.clone()).or_insert(0);
            let path = if *seen == 0 {
                base
            } else {
                format!("{base}#{seen}")
            };
            *seen += 1;

            let data_type = channel.get_data_type();
            let (dtype, numeric) = dtype_of_raw(data_type);
            let info = json!({
                "path": path,
                "name": channel.get_name(),
                "unit": null_if_empty(channel.get_unit()),
                "comment": null_if_empty(channel.get_comment()),
                "dtype": dtype,
                "numeric": numeric,
                "role": "signal",
                "samples": cycle_count,
                "group": flat_index,
                "dataGroup": dg,
                "channelGroup": cg,
                "channelIndex": cn,
                "bitSize": channel.get_bit_size(),
            });
            index.insert(path.clone(), ChannelRef { dg, cg, cn });
            channels.push(info);
        }
    }

    let start_ns = mf4.get_time_stamp_ns();
    let start_time = if start_ns == 0 {
        Value::Null
    } else {
        json!(start_ns as f64 / 1e9)
    };

    state.channels = channels.clone();
    state.index = index;
    state.mf4 = Some(mf4);

    Ok(json!({
        "format": "mdf4",
        "formatVersion": null,
        "startTime": start_time,
        "groups": groups,
        "channels": channels,
    }))
}

fn cmd_channels(state: &State) -> Result<Value, (&'static str, String)> {
    if state.mf4.is_none() {
        return Err(("E_USAGE", "no file is open".to_string()));
    }
    Ok(json!({"channels": state.channels}))
}

fn cmd_read(state: &State, request: &Value) -> Result<Value, (&'static str, String)> {
    let mf4 = state.mf4.as_ref().ok_or(("E_USAGE", "no file is open".to_string()))?;
    let master_mode = request.get("master").and_then(Value::as_bool).unwrap_or(false);
    let (dg, cg, cn) = if master_mode {
        (
            request.get("dg").and_then(Value::as_u64).unwrap_or(0) as usize,
            request.get("cg").and_then(Value::as_u64).unwrap_or(0) as usize,
            0,
        )
    } else {
        resolve(state, request)?
    };

    let values = if master_mode {
        mf4.get_master_data_at(dg, cg)
            .ok_or(("E_PARSE", format!("cannot decode master channel at ({dg},{cg})")))?
    } else {
        mf4.get_channel_data_at(dg, cg, cn)
            .ok_or(("E_PARSE", format!("cannot decode channel at ({dg},{cg},{cn})")))?
    };

    let master = if master_mode {
        to_f64(&values).unwrap_or_default()
    } else {
        mf4.get_master_data_at(dg, cg)
            .and_then(|v| to_f64(&v))
            .unwrap_or_else(|| (0..values.len()).map(|i| i as f64).collect())
    };

    let start = request.get("start").and_then(Value::as_f64);
    let end = request.get("end").and_then(Value::as_f64);
    let total = values.len();

    let lo = start.map(|s| lower_bound(&master, s)).unwrap_or(0);
    let hi = end.map(|e| upper_bound(&master, e)).unwrap_or(total);
    let hi = hi.min(total);
    let lo = lo.min(hi);

    let (dtype, numeric) = dtype_of_value(&values);
    let mut payload = json!({
        "total": total,
        "dtype": dtype,
        "numeric": numeric,
    });

    if numeric {
        let y = to_f64(&values).unwrap_or_default();
        let n = hi.min(master.len()).min(y.len());
        let lo = lo.min(n);
        payload["returned"] = json!(n - lo);
        payload["range"] = json!({
            "start": master.get(lo).copied(),
            "end": master.get(n.saturating_sub(1)).copied(),
        });
        payload["t"] = json!(encode_f64(&master[lo..n]));
        payload["y"] = json!(encode_f64(&y[lo..n]));
    } else {
        let texts = values.into_text().unwrap_or_default();
        let n = hi.min(texts.len());
        let lo = lo.min(n);
        payload["returned"] = json!(n - lo);
        payload["range"] = json!({
            "start": master.get(lo).copied(),
            "end": master.get(n.saturating_sub(1)).copied(),
        });
        payload["strings"] = json!(texts[lo..n]);
    }

    Ok(payload)
}

fn resolve(state: &State, request: &Value) -> Result<(usize, usize, usize), (&'static str, String)> {
    if let (Some(dg), Some(cg), Some(cn)) = (
        request.get("dg").and_then(Value::as_u64),
        request.get("cg").and_then(Value::as_u64),
        request.get("cn").and_then(Value::as_u64),
    ) {
        return Ok((dg as usize, cg as usize, cn as usize));
    }
    let path = request
        .get("path")
        .and_then(Value::as_str)
        .ok_or(("E_USAGE", "read requires \"path\" or (dg, cg, cn)".to_string()))?;
    let found = state
        .index
        .get(path)
        .ok_or(("E_NOT_FOUND", format!("unknown channel {path:?}")))?;
    Ok((found.dg, found.cg, found.cn))
}

fn dtype_of_raw(data_type: u8) -> (&'static str, bool) {
    match data_type {
        0 | 1 => ("uint64", true),
        2 | 3 => ("int64", true),
        4 | 5 => ("float64", true),
        6..=9 => ("string", false),
        _ => ("unknown", false),
    }
}

fn dtype_of_value(value: &DataValue) -> (&'static str, bool) {
    match value {
        DataValue::REAL(_) | DataValue::SINGLE(_) | DataValue::FLOAT16(_) => ("float64", true),
        DataValue::UINT8(_) | DataValue::UINT16(_) | DataValue::UINT32(_) | DataValue::UINT64(_) => {
            ("uint64", true)
        }
        DataValue::INT8(_) | DataValue::INT16(_) | DataValue::INT32(_) | DataValue::INT64(_) => {
            ("int64", true)
        }
        DataValue::STRINGS(_) | DataValue::CHAR(_) => ("string", false),
        _ => ("unknown", false),
    }
}

fn to_f64(value: &DataValue) -> Option<Vec<f64>> {
    Some(match value {
        DataValue::REAL(v) => v.clone(),
        DataValue::SINGLE(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::FLOAT16(v) => v.iter().map(|x| x.to_f64()).collect(),
        DataValue::UINT64(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::UINT32(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::UINT16(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::UINT8(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::INT64(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::INT32(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::INT16(v) => v.iter().map(|&x| x as f64).collect(),
        DataValue::INT8(v) => v.iter().map(|&x| x as f64).collect(),
        _ => return None,
    })
}

fn encode_f64(values: &[f64]) -> String {
    let mut bytes = Vec::with_capacity(values.len() * 8);
    for value in values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    BASE64.encode(bytes)
}

fn lower_bound(t: &[f64], target: f64) -> usize {
    t.partition_point(|&x| x < target)
}

fn upper_bound(t: &[f64], target: f64) -> usize {
    t.partition_point(|&x| x <= target)
}

fn null_if_empty(text: &str) -> Value {
    if text.is_empty() {
        Value::Null
    } else {
        Value::String(text.to_string())
    }
}