#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { initAgentRules, type RulesTarget } from './cli/init-rules.js';
import { createLogger } from './logger.js';
import { createEvoEngramServer } from './mcp/server.js';
import { ServerModeSchema, type ServerMode } from './types.js';

const log = createLogger('cli');

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return raw.version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export const PACKAGE_VERSION = readPackageVersion();

const HELP_TEXT = `evo-engram v${PACKAGE_VERSION}
Local-first universal MCP memory server (Plain Markdown + SQLite FTS5 + SIM/CRSI)

Usage:
  evo-engram [--vault <path>] [--mode <full|general>]
  evo-engram init-rules [--target <agents|claude|cursor|all>] [--mode <full|general>] [--dir <path>]
  evo-engram --help | -h
  evo-engram --version | -v

Options:
  --vault <path>          Markdown vault directory (default: ./.evo-engram or $EVO_ENGRAM_VAULT)
  --mode <full|general>   Toolset mode: "full" (14 tools + SIM/CRSI) or "general" (6 cognitive tools)
  --help, -h              Show this help message and exit
  --version, -v           Print version and exit

Environment Variables:
  EVO_ENGRAM_VAULT        Default vault path when --vault is omitted
  EVO_ENGRAM_MODE         Default mode ("full" or "general") when --mode is omitted
  EVO_ENGRAM_LOG_LEVEL    Stderr pino log level (default: "warn")
`;

export function handleCliMetaFlags(argv: string[] = process.argv): {
  handled: boolean;
  output?: string;
  exitCode?: number;
} {
  const args = argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    return { handled: true, output: `evo-engram v${PACKAGE_VERSION}\n`, exitCode: 0 };
  }
  if (args.includes('--help') || args.includes('-h')) {
    return { handled: true, output: HELP_TEXT, exitCode: 0 };
  }
  return { handled: false };
}

/**
 * Resolve vault path with priority:
 *   1. CLI flag `--vault <path>` or `--vault=<path>`
 *   2. Environment variable `EVO_ENGRAM_VAULT`
 *   3. Default `<cwd>/.evo-engram`
 */
export function resolveVaultPath(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--vault') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--vault requires a path argument');
      }
      return path.resolve(cwd, next);
    }
    if (arg.startsWith('--vault=')) {
      const val = arg.slice('--vault='.length);
      if (!val) throw new Error('--vault= requires a non-empty path argument');
      return path.resolve(cwd, val);
    }
  }

  if (env.EVO_ENGRAM_VAULT && env.EVO_ENGRAM_VAULT.trim().length > 0) {
    return path.resolve(cwd, env.EVO_ENGRAM_VAULT.trim());
  }

  return path.resolve(cwd, '.evo-engram');
}

/**
 * Resolve server toolset mode with priority:
 *   1. CLI flag `--mode <full|general>` or `--mode=<full|general>`
 *   2. Environment variable `EVO_ENGRAM_MODE`
 *   3. Default `'full'`
 */
export function resolveServerMode(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): ServerMode {
  let raw: string | undefined;

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--mode') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--mode requires a value ("full" or "general")');
      }
      raw = next.trim();
      break;
    }
    if (arg.startsWith('--mode=')) {
      raw = arg.slice('--mode='.length).trim();
      break;
    }
  }

  if (raw === undefined && env.EVO_ENGRAM_MODE && env.EVO_ENGRAM_MODE.trim().length > 0) {
    raw = env.EVO_ENGRAM_MODE.trim();
  }

  if (raw === undefined) return 'full';

  const parsed = ServerModeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid mode "${raw}": expected "full" or "general"`);
  }
  return parsed.data;
}

function runInitRulesCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): void {
  const mode = resolveServerMode(argv, env);
  let targetArg = 'agents';
  let dir = cwd;

  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--target' && argv[i + 1]) {
      targetArg = argv[++i]!;
    } else if (arg.startsWith('--target=')) {
      targetArg = arg.slice('--target='.length);
    } else if (arg === '--dir' && argv[i + 1]) {
      dir = path.resolve(cwd, argv[++i]!);
    } else if (arg.startsWith('--dir=')) {
      dir = path.resolve(cwd, arg.slice('--dir='.length));
    }
  }

  const rawTargets =
    targetArg === 'all'
      ? ['agents', 'claude', 'cursor']
      : targetArg
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

  const validTargets: RulesTarget[] = [];
  for (const t of rawTargets) {
    if (t === 'agents' || t === 'claude' || t === 'cursor') {
      validTargets.push(t);
    } else {
      throw new Error(`Invalid --target "${t}": expected agents, claude, cursor, or all`);
    }
  }

  const { updatedFiles } = initAgentRules({
    dir,
    targets: validTargets.length > 0 ? validTargets : ['agents'],
    mode,
  });

  process.stdout.write(
    `[evo-engram] Updated agent rules (${mode} mode):\n${updatedFiles.map((f) => `  - ${f}`).join('\n')}\n`,
  );
}

export async function main(): Promise<void> {
  const meta = handleCliMetaFlags(process.argv);
  if (meta.handled) {
    if (meta.output) process.stdout.write(meta.output);
    return;
  }

  if (process.argv[2] === 'init-rules') {
    runInitRulesCommand(process.argv, process.env, process.cwd());
    return;
  }

  const vaultPath = resolveVaultPath();
  const mode = resolveServerMode();
  const { server, close } = createEvoEngramServer(vaultPath, { mode });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // ignore
    }
    close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', () => {
    close();
  });

  log.info({ vaultPath, mode }, 'Starting evo-engram MCP server on stdio');
  await server.connect(transport);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
    );
  }
}

if (isMainModule()) {
  main().catch((err) => {
    log.fatal({ err }, 'evo-engram server failed');
    process.exit(1);
  });
}
