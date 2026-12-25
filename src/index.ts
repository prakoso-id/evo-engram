#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerModeSchema, type ServerMode } from './types.js';

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return raw.version ?? '1.0.2';
  } catch {
    return '1.0.2';
  }
}

export const PACKAGE_VERSION = readPackageVersion();

const HELP_TEXT = `evo-engram v${PACKAGE_VERSION}
Local-first universal MCP memory server (Plain Markdown + SQLite FTS5 + SIM/CRSI)

Usage:
  evo-engram [--vault <path>] [--mode <full|general>]
  evo-engram status [--vault <path>] [--json]
  evo-engram init-rules [--target <agents|claude|cursor|all>] [--mode <full|general>] [--dir <path>]
  evo-engram --help | -h
  evo-engram --version | -v

Options:
  --vault <path>          Markdown vault directory (default: ./.evo-engram or $EVO_ENGRAM_VAULT)
  --mode <full|general>   Toolset mode: "full" (14 tools + SIM/CRSI) or "general" (6 cognitive tools)
  --json                  Print machine-readable JSON (for the \`status\` command)
  --help, -h              Show this help message and exit
  --version, -v           Print version and exit

Environment Variables:
  EVO_ENGRAM_VAULT        Default vault path when --vault is omitted
  EVO_ENGRAM_MODE         Default mode ("full" or "general") when --mode is omitted
  EVO_ENGRAM_LOG_LEVEL    Stderr pino log level (default: "warn")
`;

/**
 * Verify Node.js >= 22.15.0 (first release bundling SQLite FTS5 inside `node:sqlite`)
 * before dynamically loading SQLite modules so users on Node 20 LTS see a clear fix.
 */
export function assertSupportedNodeVersion(version: string = process.versions.node): void {
  const parts = version.replace(/^v/, '').split('.');
  const major = Number.parseInt(parts[0] ?? '0', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);

  if (major > 22 || (major === 22 && minor >= 15)) {
    return;
  }

  throw new Error(
    `evo-engram requires Node.js >= 22.15.0 (v24+ recommended) for built-in SQLite FTS5. ` +
      `Detected Node.js v${version}. Upgrade via: nvm install 24 && nvm use 24`,
  );
}

export function formatInteractiveStdioBanner(vaultPath: string, mode: ServerMode): string {
  return [
    `evo-engram v${PACKAGE_VERSION} MCP server listening on stdio (mode: ${mode}, vault: ${vaultPath})`,
    'This is an MCP stdio server — connect it from Claude Code, OpenCode, Cursor, Antigravity, or Claude Desktop.',
    'Run `npx evo-engram --help` for CLI commands (`init-rules`, `status`), or press Ctrl+C to exit.',
    '',
  ].join('\n');
}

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

async function runInitRulesCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const { initAgentRules } = await import('./cli/init-rules.js');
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

  const validTargets: Array<'agents' | 'claude' | 'cursor'> = [];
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

async function runStatusCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const asJson = argv.includes('--json');

  if (!fs.existsSync(vaultPath)) {
    const payload = { exists: false, vault_path: vaultPath };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(
        `No evo-engram vault found at ${vaultPath} yet.\nConnect an MCP client (or store your first memory) to initialize it.\n`,
      );
    }
    return;
  }

  assertSupportedNodeVersion();
  const [{ VaultSync }, { SimService }] = await Promise.all([
    import('./vault/sync.js'),
    import('./sim/sim-service.js'),
  ]);

  const sync = new VaultSync(vaultPath);
  try {
    const warnings = sync.ensureSynced();
    const sim = new SimService(sync);
    const counts = sync.db.getCounts();
    const pendingAttempts = sim.getPendingAttemptsCount();
    const thrashing = sim.getThrashingProblems();

    const payload = {
      exists: true,
      vault_path: sync.vaultPath,
      counts,
      pending_attempts: pendingAttempts,
      thrashing_problems: thrashing,
      warnings,
    };

    if (asJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      const lines = [
        `evo-engram vault: ${sync.vaultPath}`,
        `  Memories:          ${counts.memories} active (${counts.archived_memories} archived)`,
        `  Strategies:        ${counts.strategies}`,
        `  Conflicts:         ${counts.active_conflicts} active (${counts.conflicts} total)`,
        `  SIM Runs/Problems: ${counts.sim_runs} runs, ${counts.sim_problems} problems (${pendingAttempts} pending)`,
        `  Thrashing Alerts:  ${thrashing.length}`,
        `  Sync Warnings:     ${warnings.length}`,
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
    }
  } finally {
    sync.close();
  }
}

export async function main(): Promise<void> {
  const meta = handleCliMetaFlags(process.argv);
  if (meta.handled) {
    if (meta.output) process.stdout.write(meta.output);
    return;
  }

  if (process.argv[2] === 'init-rules') {
    await runInitRulesCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'status') {
    await runStatusCommand(process.argv, process.env, process.cwd());
    return;
  }

  assertSupportedNodeVersion();

  const [{ StdioServerTransport }, { createLogger }, { createEvoEngramServer }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('./logger.js'),
    import('./mcp/server.js'),
  ]);

  const log = createLogger('cli');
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

  if (process.stdin.isTTY) {
    process.stderr.write(formatInteractiveStdioBanner(vaultPath, mode));
  }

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
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[evo-engram] Error: ${msg}\n`);
    process.exit(1);
  });
}
