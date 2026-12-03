/** 结构化错误：CLI 的唯一失败出口。 */
export type ErrorCode =
  | 'E_USAGE'
  | 'E_FILE_NOT_FOUND'
  | 'E_UNSUPPORTED_FORMAT'
  | 'E_PARSE'
  | 'E_SIGNAL_NOT_FOUND'
  | 'E_SIGNAL_AMBIGUOUS'
  | 'E_NOT_NUMERIC'
  | 'E_EMPTY'
  | 'E_INTERNAL';

const EXIT_CODES: Record<ErrorCode, number> = {
  E_USAGE: 2,
  E_FILE_NOT_FOUND: 3,
  E_UNSUPPORTED_FORMAT: 4,
  E_PARSE: 4,
  E_SIGNAL_NOT_FOUND: 5,
  E_SIGNAL_AMBIGUOUS: 5,
  E_NOT_NUMERIC: 6,
  E_EMPTY: 6,
  E_INTERNAL: 1,
};

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export class TsaError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, hint?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'TsaError';
    this.code = code;
    this.hint = hint;
    this.details = details;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }

  toPayload(): ErrorPayload {
    const payload: ErrorPayload = { code: this.code, message: this.message };
    if (this.hint) payload.hint = this.hint;
    if (this.details) payload.details = this.details;
    return payload;
  }
}

export function usage(message: string, hint?: string): TsaError {
  return new TsaError('E_USAGE', message, hint);
}

export function parseError(message: string, hint?: string, details?: Record<string, unknown>): TsaError {
  return new TsaError('E_PARSE', message, hint, details);
}

export function toErrorPayload(err: unknown): ErrorPayload {
  if (err instanceof TsaError) return err.toPayload();
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'E_INTERNAL', message };
}

export function exitCodeOf(err: unknown): number {
  return err instanceof TsaError ? err.exitCode : EXIT_CODES.E_INTERNAL;
}

/** 错误码表，供 `tsa schema` 自描述使用。 */
export const ERROR_CODE_TABLE: ReadonlyArray<{ code: ErrorCode; exitCode: number; description: string }> = [
  { code: 'E_USAGE', exitCode: 2, description: '未知命令/选项、缺少必填参数、参数类型或枚举值非法' },
  { code: 'E_FILE_NOT_FOUND', exitCode: 3, description: '文件不存在或不可读' },
  { code: 'E_UNSUPPORTED_FORMAT', exitCode: 4, description: '没有匹配的文件格式适配器' },
  { code: 'E_PARSE', exitCode: 4, description: '文件损坏、编码错误或行列不齐' },
  { code: 'E_SIGNAL_NOT_FOUND', exitCode: 5, description: '信号名无匹配' },
  { code: 'E_SIGNAL_AMBIGUOUS', exitCode: 5, description: '信号名前缀匹配到多个通道' },
  { code: 'E_NOT_NUMERIC', exitCode: 6, description: '对非数值通道做数值分析' },
  { code: 'E_EMPTY', exitCode: 6, description: '时间窗内没有样本' },
  { code: 'E_INTERNAL', exitCode: 1, description: '未预期异常' },
];