import { exitCodeOf, toErrorPayload, usage } from '../core/errors.js';
import { registerBuiltinFormats } from '../formats/builtin.js';
import { TOOL_VERSION } from '../version.js';
import { parseArgs } from './args.js';
import { COMMANDS, findCommand } from './commands.js';
import { commandHelp, globalHelp } from './help.js';
import {
  envelope,
  errorEnvelope,
  writeEnvelope,
  type OutputFormat,
  type OutputOptions,
} from './output.js';

/** CLI 入口：返回进程退出码。 */
export async function main(argv: string[]): Promise<number> {
  registerBuiltinFormats();
  const started = Date.now();

  let output: OutputOptions = { format: 'json', pretty: false, quiet: false };

  try {
    const parsed = parseArgs(argv, COMMANDS);

    output = {
      format: (parsed.options.format as OutputFormat) ?? 'json',
      pretty: parsed.options.pretty === true,
      out: typeof parsed.options.out === 'string' ? parsed.options.out : undefined,
      quiet: parsed.options.quiet === true,
    };

    if (parsed.version) {
      process.stdout.write(`${TOOL_VERSION}\n`);
      return 0;
    }

    if (parsed.command === null) {
      process.stdout.write(globalHelp());
      return 0;
    }

    const command = findCommand(parsed.command);
    if (!command) throw usage(`unknown command "${parsed.command}"`);

    if (parsed.help) {
      process.stdout.write(commandHelp(command));
      return 0;
    }

    if (output.format === 'csv' && command.name !== 'read') {
      throw usage('--format csv is only supported by "read"', 'use --format json or --format table');
    }

    applyEngineOption(parsed.options.engine);

    const result = await command.run({
      command: command.name,
      positionals: parsed.positionals,
      options: parsed.options,
    });

    const meta = { ...result.meta, elapsedMs: Date.now() - started };
    await writeEnvelope(envelope(command.name, result.data, meta), output);
    return 0;
  } catch (err) {
    const payload = toErrorPayload(err);
    // 错误始终输出 JSON，保证调用方可以稳定解析
    await writeEnvelope(errorEnvelope(payload), { ...output, format: 'json' }).catch(() => {});
    if (output.format !== 'json' && !output.quiet) {
      process.stderr.write(`${payload.code}: ${payload.message}${payload.hint ? `\n  hint: ${payload.hint}` : ''}\n`);
    }
    return exitCodeOf(err);
  }
}

/** `--engine` 只影响 MDF4：rust 走 mf4-bridge 子进程，js 走内置读取器。 */
function applyEngineOption(value: unknown): void {
  if (value === undefined) return;
  if (value === 'rust') {
    process.env.TSA_MF4_ENGINE = 'rust';
    return;
  }
  if (value === 'js') {
    delete process.env.TSA_MF4_ENGINE;
    return;
  }
  throw usage(`invalid --engine "${String(value)}"`, 'expected "js" or "rust"');
}