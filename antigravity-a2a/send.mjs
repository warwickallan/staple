#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sendA2AMessage } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export function defaultConfigPath(baseDir = HERE) {
  const local = join(baseDir, 'directory.json');
  return existsSync(local) ? local : join(baseDir, 'directory.example.json');
}

export function parseArgs(argv) {
  const opts = {
    from: undefined,
    to: undefined,
    text: undefined,
    config: undefined,
    state: undefined,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--from' || arg === '--to' || arg === '--text' || arg === '--message' || arg === '--config' || arg === '--state') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--from') opts.from = next;
      else if (arg === '--to') opts.to = next;
      else if (arg === '--text' || arg === '--message') opts.text = next;
      else if (arg === '--config') opts.config = next;
      else if (arg === '--state') opts.state = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export function formatCliResult(result) {
  const lines = [
    result.dryRun ? '[DRY-RUN] Antigravity A2A send' : '[SENT] Antigravity A2A send',
    `Config: ${result.configPath}`,
    `State file: ${result.stateFile}${result.dryRun ? ' (not written in --dry-run)' : ''}`,
    `Sender: ${result.sender.name} (${result.sender.conversationId}, source=${result.sender.source})`,
    `Receiver: ${result.receiver.name} (${result.receiver.conversationId})`,
    `Guard: ${result.guard.reason} (${result.guard.key}: ${result.guard.count10m}/${result.guard.limit10m} in 10m, ${result.guard.count24h}/${result.guard.limit24h} in 24h)`,
    `Env cleared: ${result.envSummary.cleared.join(', ') || 'none'}`,
    `Env sender: ANTIGRAVITY_CONVERSATION_ID=${result.envSummary.ANTIGRAVITY_CONVERSATION_ID}`,
    `Env inherited: ${Object.entries(result.envSummary.inherited).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    'Formatted message:',
    result.formattedMessage,
  ];
  return lines.join('\n');
}

export function usageText() {
  return [
    'Usage: node send.mjs --to <agent> --text <message> [options]',
    '',
    'Options:',
    '  --from <agent>     Sender agent name (optional when ANTIGRAVITY_CONVERSATION_ID is set)',
    '  --to <agent>       Target agent name in directory (required)',
    '  --text <message>   Message body to send (required)',
    '  --config <path>    Directory JSON path (defaults to directory.json or directory.example.json)',
    '  --state <path>     Override loop-guard state JSON path',
    '  --dry-run          Print resolved target, sanitized env keys, guard check, and message without sending',
    '  --json             Print result as JSON',
    '  -h, --help         Show this help',
  ].join('\n');
}

export async function runCli(argv, deps = {}) {
  const stdout = deps.stdout || ((s) => process.stdout.write(s + '\n'));
  const opts = parseArgs(argv);
  if (opts.help) {
    stdout(usageText());
    return { help: true };
  }
  if (!opts.to) throw new Error('Missing required option: --to <agent>');
  if (opts.text === undefined) throw new Error('Missing required option: --text <message>');

  const configPath = opts.config ? resolve(opts.config) : defaultConfigPath();
  const result = await sendA2AMessage({
    configPath,
    statePath: opts.state,
    from: opts.from,
    to: opts.to,
    text: opts.text,
    dryRun: opts.dryRun,
    now: deps.now,
    env: deps.env,
    home: deps.home,
    execFileFn: deps.execFileFn,
  });

  stdout(opts.json ? JSON.stringify(result, null, 2) : formatCliResult(result));
  return result;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  });
}
