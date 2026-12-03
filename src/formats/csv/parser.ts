import { createReadStream } from 'node:fs';

/**
 * 增量 RFC4180 解析器。
 * 支持：引号字段、字段内换行、`""` 转义、CRLF / LF / CR。
 */
export class CsvRowParser {
  private field = '';
  private row: string[] = [];
  private inQuotes = false;
  private pendingCR = false;
  private started = false;

  constructor(private readonly delimiter: string) {}

  /** 喂入一段文本，返回已经完整的行。 */
  push(chunk: string): string[][] {
    const rows: string[][] = [];
    let text = chunk;
    if (!this.started) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }

    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;

      if (this.inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') {
            this.field += '"';
            i++;
          } else {
            this.inQuotes = false;
          }
        } else {
          this.field += c;
        }
        continue;
      }

      if (this.pendingCR) {
        this.pendingCR = false;
        if (c === '\n') continue;
      }

      if (c === '"' && this.field.length === 0) {
        this.inQuotes = true;
      } else if (c === this.delimiter) {
        this.row.push(this.field);
        this.field = '';
      } else if (c === '\n') {
        this.row.push(this.field);
        rows.push(this.row);
        this.row = [];
        this.field = '';
      } else if (c === '\r') {
        this.row.push(this.field);
        rows.push(this.row);
        this.row = [];
        this.field = '';
        this.pendingCR = true;
      } else {
        this.field += c;
      }
    }
    return rows;
  }

  /** 结束输入，返回最后一行（如果有）。 */
  end(): string[][] {
    if (this.field.length === 0 && this.row.length === 0) return [];
    const row = [...this.row, this.field];
    this.row = [];
    this.field = '';
    return [row];
  }
}

export function parseCsvText(text: string, delimiter: string): string[][] {
  const parser = new CsvRowParser(delimiter);
  const rows = parser.push(text);
  rows.push(...parser.end());
  return rows;
}

/** 流式逐行读取 CSV，内存占用与文件大小无关。 */
export async function* streamCsvRows(filePath: string, delimiter: string): AsyncGenerator<string[]> {
  const stream = createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1 << 20 });
  const parser = new CsvRowParser(delimiter);
  for await (const chunk of stream) {
    const rows = parser.push(chunk as string);
    for (const row of rows) yield row;
  }
  for (const row of parser.end()) yield row;
}

export function isBlankRow(row: string[]): boolean {
  if (row.length === 0) return true;
  for (const cell of row) {
    if (cell.trim() !== '') return false;
  }
  return true;
}