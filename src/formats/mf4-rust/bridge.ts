/**
 * `mf4-bridge` 客户端：把 Rust 侧当作子进程，用 NDJSON 通信。
 *
 * 为什么不是 napi 插件：tsa 本身就是「一次调用一个进程」的 CLI，多一个子进程
 * 的代价可以忽略，而 ABI 风险、跨平台预编译产物都省掉了。
 * 详见 docs/format-adapters.md 的「MDF4 双引擎」。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TsaError } from '../../core/errors.js';

const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const REQUEST_TIMEOUT_MS = 120_000;

/** 按优先级返回候选的 bridge 可执行文件路径。 */
export function candidateBridgePaths(): string[] {
  // dist/src/formats/mf4-rust/bridge.js → 仓库根目录
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..', '..', '..', '..');
  const candidates: Array<string | undefined> = [
    process.env.TSA_MF4_BRIDGE,
    join(repoRoot, 'native', 'mf4-bridge', 'target', 'release', `mf4-bridge${EXE_SUFFIX}`),
    join(repoRoot, 'native', 'bin', `mf4-bridge${EXE_SUFFIX}`),
  ];
  return candidates.filter((value): value is string => typeof value === 'string' && value.length > 0);
}

export function findBridge(): string | null {
  return candidateBridgePaths().find((candidate) => existsSync(candidate)) ?? null;
}

export function isRustEngineEnabled(): boolean {
  return process.env.TSA_MF4_ENGINE === 'rust';
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface BridgeErrorPayload {
  code?: string;
  message?: string;
}

function mapErrorCode(code: string | undefined): 'E_USAGE' | 'E_PARSE' | 'E_SIGNAL_NOT_FOUND' | 'E_INTERNAL' {
  switch (code) {
    case 'E_USAGE':
      return 'E_USAGE';
    case 'E_PARSE':
      return 'E_PARSE';
    case 'E_NOT_FOUND':
      return 'E_SIGNAL_NOT_FOUND';
    default:
      return 'E_INTERNAL';
  }
}

export class BridgeClient {
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = '';
  private nextId = 1;
  private disposed = false;
  private stderrTail = '';

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    readonly binary: string,
  ) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on('error', (error) => this.failAll(error));
    child.on('exit', (code, signal) => {
      if (this.disposed) return;
      const detail = this.stderrTail.trim();
      this.failAll(
        new TsaError(
          'E_INTERNAL',
          `mf4-bridge exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          detail ? detail : 'rebuild it with `npm run build:bridge`',
        ),
      );
    });
  }

  static start(): BridgeClient {
    const binary = findBridge();
    if (!binary) {
      throw new TsaError(
        'E_UNSUPPORTED_FORMAT',
        'rust mf4 bridge is not available',
        'run `npm run build:bridge`, or set TSA_MF4_BRIDGE to the mf4-bridge executable',
      );
    }
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return new BridgeClient(child, binary);
  }

  request<T = unknown>(payload: Record<string, unknown>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new TsaError('E_INTERNAL', 'mf4-bridge client is closed'));
    }
    const id = this.nextId++;
    const line = `${JSON.stringify({ id, ...payload })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TsaError('E_INTERNAL', `mf4-bridge request timed out after ${REQUEST_TIMEOUT_MS} ms`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      this.child.stdin.write(line, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new TsaError('E_INTERNAL', `cannot write to mf4-bridge: ${error.message}`));
      });
    });
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.request({ cmd: 'close' });
    } catch {
      // 关闭失败不影响主流程
    }
    this.disposed = true;
    this.failAll(new TsaError('E_INTERNAL', 'mf4-bridge closed'));
    this.child.stdin.end();
    this.child.kill();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let message: { id?: number; ok?: boolean; data?: unknown; error?: BridgeErrorPayload };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    const id = message.id;
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.ok) {
      pending.resolve(message.data);
    } else {
      const payload = message.error ?? {};
      pending.reject(
        new TsaError(
          mapErrorCode(payload.code),
          payload.message ?? 'mf4-bridge reported an error',
          payload.code ? `bridge error code: ${payload.code}` : undefined,
        ),
      );
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}

/** 把 base64 编码的 little-endian f64 数组解成 Float64Array。 */
export function decodeFloat64(base64: string): Float64Array {
  const buffer = Buffer.from(base64, 'base64');
  const count = Math.floor(buffer.length / 8);
  const out = new Float64Array(count);
  Buffer.from(out.buffer, out.byteOffset, count * 8).set(buffer.subarray(0, count * 8));
  return out;
}