import { TOOL_VERSION } from '../version.js';
import { GLOBAL_OPTIONS, type CommandSpec, type OptionSpec } from './args.js';
import { COMMANDS } from './commands.js';

function optionLine(option: OptionSpec): string {
  const flag = option.alias ? `-${option.alias}, --${option.name}` : `    --${option.name}`;
  const type =
    option.type === 'enum' ? `<${option.values?.join('|')}>` : option.type === 'boolean' ? '' : `<${option.type}>`;
  const def = option.default !== undefined ? ` (default: ${option.default})` : '';
  return `  ${`${flag} ${type}`.trim().padEnd(34)}${option.description}${def}`;
}

export function globalHelp(): string {
  const lines: string[] = [
    `tsa ${TOOL_VERSION} — 时间序列分析 CLI（面向 AI agent）`,
    '',
    'USAGE',
    '  tsa <command> [file] [options]',
    '',
    'COMMANDS',
  ];
  for (const command of COMMANDS) {
    lines.push(`  ${command.name.padEnd(10)}${command.summary}`);
  }
  lines.push('', 'GLOBAL OPTIONS');
  for (const option of GLOBAL_OPTIONS) {
    if (option.name === 'help' || option.name === 'version') continue;
    lines.push(optionLine(option));
  }
  lines.push(
    '',
    'EXAMPLES',
    '  tsa inspect run.mf4',
    '  tsa signals run.mf4 --filter "*Temp*"',
    '  tsa detect run.mf4 -s VehicleSpeed --sensitivity high',
    '  tsa schema                       # machine-readable command spec',
  );
  return `${lines.join('\n')}\n`;
}

export function commandHelp(command: CommandSpec): string {
  const lines: string[] = [`tsa ${command.usage}`, '', command.summary, ''];
  if (command.args.length > 0) {
    lines.push('ARGUMENTS');
    for (const arg of command.args) {
      lines.push(`  ${arg.name.padEnd(12)}${arg.description}${arg.required ? ' (required)' : ''}`);
    }
    lines.push('');
  }
  const options = [...command.options, ...GLOBAL_OPTIONS.filter((g) => g.name !== 'help')];
  lines.push('OPTIONS');
  for (const option of options) lines.push(optionLine(option));
  if (command.examples.length > 0) {
    lines.push('', 'EXAMPLES');
    for (const example of command.examples) lines.push(`  ${example}`);
  }
  return `${lines.join('\n')}\n`;
}