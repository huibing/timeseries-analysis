import { closestMatches } from '../core/numeric.js';
import { usage } from '../core/errors.js';

export type OptionType = 'string' | 'number' | 'boolean' | 'enum';

export interface OptionSpec {
  /** 长选项名，不带 `--` */
  name: string;
  /** 单字母短选项，不带 `-` */
  alias?: string;
  type: OptionType;
  values?: readonly string[];
  default?: string | number | boolean;
  description: string;
}

export interface ArgSpec {
  name: string;
  required?: boolean;
  description: string;
}

export interface RunContext {
  command: string;
  positionals: string[];
  options: Record<string, unknown>;
}

export interface CommandResult {
  data: unknown;
  meta?: Record<string, unknown>;
}

export interface CommandSpec {
  name: string;
  summary: string;
  usage: string;
  args: ArgSpec[];
  options: OptionSpec[];
  examples: string[];
  run: (ctx: RunContext) => Promise<CommandResult>;
}

/** 所有命令共用的选项。 */
export const GLOBAL_OPTIONS: OptionSpec[] = [
  {
    name: 'format',
    type: 'enum',
    values: ['json', 'table', 'csv', 'ndjson'],
    default: 'json',
    description: '输出格式（csv 仅 read 支持）',
  },
  { name: 'pretty', type: 'boolean', default: false, description: 'JSON 缩进输出' },
  { name: 'out', type: 'string', description: '写入文件而不是 stdout' },
  { name: 'quiet', type: 'boolean', default: false, description: '抑制 stderr 提示' },
  { name: 'absolute', type: 'boolean', default: false, description: '额外输出 ISO-8601 绝对时间' },
  { name: 'time-column', type: 'string', description: 'CSV 时间列（列名或 0 基序号）' },
  { name: 'delimiter', type: 'string', description: 'CSV 分隔符，如 "," ";" "\\t"' },
  { name: 'header', type: 'boolean', default: true, description: 'CSV 首行是否为表头（--no-header 关闭）' },
  { name: 'engine', type: 'string', description: 'MDF4 解析引擎：js（默认）或 rust（需先 npm run build:bridge）' },
  { name: 'help', type: 'boolean', default: false, description: '打印帮助' },
  { name: 'version', type: 'boolean', default: false, description: '打印版本' },
];

export interface ParsedArgs {
  command: string | null;
  positionals: string[];
  options: Record<string, unknown>;
  help: boolean;
  version: boolean;
}

function buildIndex(commands: CommandSpec[]): Map<string, OptionSpec> {
  const index = new Map<string, OptionSpec>();
  for (const option of GLOBAL_OPTIONS) index.set(option.name, option);
  for (const command of commands) {
    for (const option of command.options) index.set(option.name, option);
  }
  return index;
}

export function parseArgs(argv: string[], commands: CommandSpec[]): ParsedArgs {
  const commandNames = commands.map((c) => c.name);
  const command = argv.find((token) => !token.startsWith('-')) ?? null;

  if (command !== null && !commandNames.includes(command)) {
    throw usage(
      `unknown command "${command}"`,
      `did you mean "${closestMatches(command, commandNames, 1)[0] ?? commands[0]?.name}"? run "tsa --help" for the command list`,
    );
  }

  const spec = commands.find((c) => c.name === command);
  const options = new Map<string, OptionSpec>();
  for (const option of GLOBAL_OPTIONS) options.set(option.name, option);
  if (spec) for (const option of spec.options) options.set(option.name, option);

  const aliasToName = new Map<string, string>();
  for (const option of options.values()) {
    if (option.alias) aliasToName.set(option.alias, option.name);
  }

  const result: Record<string, unknown> = {};
  for (const option of options.values()) {
    if (option.default !== undefined) result[option.name] = option.default;
  }

  const positionals: string[] = [];
  let help = false;
  let version = false;
  let onlyPositionals = false;

  const commandIndex = argv.findIndex((token) => !token.startsWith('-'));
  const tokens =
    commandIndex >= 0 ? [...argv.slice(0, commandIndex), ...argv.slice(commandIndex + 1)] : argv;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (onlyPositionals) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      onlyPositionals = true;
      continue;
    }
    if (token === '-h') {
      help = true;
      continue;
    }
    if (token === '-v') {
      version = true;
      continue;
    }

    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      let name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;

      let negated = false;
      if (!options.has(name) && name.startsWith('no-')) {
        const positive = name.slice(3);
        const candidate = options.get(positive);
        if (candidate && candidate.type === 'boolean') {
          name = positive;
          negated = true;
        }
      }

      const option = options.get(name);
      if (!option) {
        throw usage(
          `unknown option "--${name}"`,
          `did you mean "--${closestMatches(name, options.keys(), 1)[0]}"?`,
        );
      }
      if (name === 'help') {
        help = true;
        continue;
      }
      if (name === 'version') {
        version = true;
        continue;
      }

      if (option.type === 'boolean') {
        if (inlineValue !== undefined) {
          result[name] = inlineValue !== 'false' && inlineValue !== '0';
        } else {
          result[name] = !negated;
        }
        continue;
      }

      const value = inlineValue ?? tokens[++i];
      if (value === undefined) {
        throw usage(`option "--${name}" requires a value`);
      }
      result[name] = coerce(option, value);
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      const alias = token.slice(1);
      const name = aliasToName.get(alias);
      if (!name) {
        throw usage(`unknown option "-${alias}"`, `run "tsa ${command ?? ''} --help" for supported options`);
      }
      const option = options.get(name)!;
      if (option.type === 'boolean') {
        result[name] = true;
      } else {
        const value = tokens[++i];
        if (value === undefined) throw usage(`option "-${alias}" requires a value`);
        result[name] = coerce(option, value);
      }
      continue;
    }

    positionals.push(token);
  }

  if (spec) {
    const required = spec.args.filter((a) => a.required).length;
    if (!help && positionals.length < required) {
      throw usage(
        `missing required argument "${spec.args[positionals.length]?.name}"`,
        `usage: tsa ${spec.usage}`,
      );
    }
    const max = spec.args.length;
    if (positionals.length > max) {
      throw usage(`too many arguments: ${positionals.slice(max).join(' ')}`, `usage: tsa ${spec.usage}`);
    }
  }

  return { command, positionals, options: result, help, version };
}

function coerce(option: OptionSpec, value: string): unknown {
  if (option.type === 'number') {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw usage(`option "--${option.name}" expects a number, got "${value}"`);
    }
    return num;
  }
  if (option.type === 'enum') {
    if (!option.values?.includes(value)) {
      throw usage(
        `invalid value "${value}" for "--${option.name}"`,
        `allowed: ${option.values?.join(', ')}`,
      );
    }
    return value;
  }
  return value;
}

export function optionSchema(spec: OptionSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { name: spec.name, type: spec.type };
  if (spec.alias) out.alias = spec.alias;
  if (spec.default !== undefined) out.default = spec.default;
  if (spec.values) out.values = spec.values;
  out.description = spec.description;
  return out;
}