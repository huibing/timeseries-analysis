#!/usr/bin/env node
/**
 * 生成 CSV 测试夹具（不依赖 Python）。
 * MF4 夹具见 generate-mf4.py（需要 `pip install asammdf`）。
 *
 * 用法：node test/fixtures/generate-csv.mjs
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));

function csvEscape(value, delimiter) {
  const text = String(value);
  if (text.includes(delimiter) || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function writeCsv(name, rows, delimiter, bom = false) {
  const body = rows.map((row) => row.map((cell) => csvEscape(cell, delimiter)).join(delimiter)).join('\r\n');
  writeFileSync(join(dir, name), `${bom ? '\uFEFF' : ''}${body}\r\n`, 'utf8');
  console.log(`wrote ${name} (${rows.length} rows)`);
}

// 1) 分号分隔 + BOM + ISO 时间 + 表头带单位 + 引号内特殊字符
const quoted = [['timestamp', 'Engine Speed [rpm]', 'Note', 'Coolant Temp (degC)']];
for (let i = 0; i < 200; i++) {
  const ts = `2026-01-02T03:04:${String(Math.floor(i / 10)).padStart(2, '0')}.${i % 10}00Z`;
  quoted.push([
    ts,
    (800 + i * 10).toFixed(1),
    i % 7 === 0 ? `note; ${i}, "x"` : '',
    (90 + i * 0.01).toFixed(3),
  ]);
}
writeCsv('quoted.csv', quoted, ';', true);

// 2) 无表头 + 逗号 + 相对秒 + 缺失值
const noheader = [];
for (let i = 0; i < 100; i++) {
  noheader.push([(i * 0.01).toFixed(3), Math.sin(i * 0.1).toFixed(6), i === 50 ? '' : (i * 0.5).toFixed(3)]);
}
writeCsv('noheader.csv', noheader, ',');

// 3) 时间缺口：1.0 s 之后直接跳到 1.2 s（缺 200 个样本）
const gap = [['time', 'value']];
for (let i = 0; i < 2000; i++) {
  const t = i * 0.001;
  if (t > 1.0 && t < 1.2) continue;
  gap.push([t.toFixed(3), Math.sin(2 * Math.PI * 2 * t).toFixed(6)]);
}
writeCsv('gap.csv', gap, ',');

// 4) 毫秒单位表头：验证单位驱动的量纲换算
const millis = [['Time [ms]', 'signal']];
for (let i = 0; i < 100; i++) millis.push([String(i * 10), String(i)]);
writeCsv('millis.csv', millis, ',');