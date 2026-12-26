#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerModeSchema, type ServerMode } from './types.js';

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return raw.version ?? '1.2.0';
  } catch {
    return '1.2.0';
  }
}

export const PACKAGE_VERSION = readPackageVersion();

const HELP_TEXT = `evo-engram v${PACKAGE_VERSION}
Local-first universal MCP memory server (Plain Markdown + SQLite FTS5 + SIM/CRSI)

Usage:
  evo-engram [--vault <path>] [--global-vault <path>] [--mode <full|general>] [--git-friendly] [--semantic <off|local-hash|ollama:model|openai:url|model>]
  evo-engram setup [--client <auto|all|claude-code|claude-desktop|cursor|opencode|antigravity|windsurf|gemini-cli|codex|vscode|cline|roo|zed>] [--global] [--dir <path>] [--vault <path>] [--global-vault <path>] [--command <bin>] [--mode <full|general>] [--with-rules] [--with-hooks] [--dry-run]
  evo-engram status [--vault <path>] [--json]
  evo-engram search <query> [--vault <path>] [--global-vault <path>] [--limit <n>] [--json]
  evo-engram doctor [--vault <path>] [--fix] [--json]
  evo-engram sleep [--vault <path>] [--apply] [--max-age-days <n>] [--json]
  evo-engram inspect [--vault <path>] [--global-vault <path>] [--port <n>]
  evo-engram sim-report [--vault <path>] [--write] [--json]
  evo-engram diff [--vault <path>] [--ref <git-ref>] [--json]
  evo-engram init-rules [--target <agents|claude|cursor|gemini|windsurf|copilot|cline|roo|all>] [--mode <full|general>] [--dir <path>]
  evo-engram init-hooks [--target <claude|cursor|opencode|all>] [--global] [--dir <path>] [--vault <path>]
  evo-engram hook-capture --event <post-tool|stop> [--vault <path>]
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
  const { ALL_RULES_TARGETS, initAgentRules } = await import('./cli/init-rules.js');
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
      ? [...ALL_RULES_TARGETS]
      : targetArg
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

  const validTargets: Array<(typeof ALL_RULES_TARGETS)[number]> = [];
  for (const t of rawTargets) {
    if ((ALL_RULES_TARGETS as readonly string[]).includes(t)) {
      validTargets.push(t as (typeof ALL_RULES_TARGETS)[number]);
    } else {
      throw new Error(
        `Invalid --target "${t}": expected all or one of ${ALL_RULES_TARGETS.join(', ')}`,
      );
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

async function runSetupCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const { ALL_SETUP_CLIENTS, runSetupWizard } = await import('./cli/setup.js');
  const mode = resolveServerMode(argv, env);
  let clientArg = 'auto';
  let dir = cwd;
  let explicitVault: string | undefined;
  let explicitGlobalVault: string | undefined;
  let commandBin: string | undefined;
  const globalScope = argv.includes('--global');
  const withRules = argv.includes('--with-rules');
  const withHooks = argv.includes('--with-hooks');
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');

  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--client' && argv[i + 1]) {
      clientArg = argv[++i]!;
    } else if (arg.startsWith('--client=')) {
      clientArg = arg.slice('--client='.length);
    } else if (arg === '--dir' && argv[i + 1]) {
      dir = path.resolve(cwd, argv[++i]!);
    } else if (arg.startsWith('--dir=')) {
      dir = path.resolve(cwd, arg.slice('--dir='.length));
    } else if (arg === '--vault' && argv[i + 1]) {
      explicitVault = argv[++i]!;
    } else if (arg.startsWith('--vault=')) {
      explicitVault = arg.slice('--vault='.length);
    } else if (arg === '--global-vault' && argv[i + 1]) {
      explicitGlobalVault = argv[++i]!;
    } else if (arg.startsWith('--global-vault=')) {
      explicitGlobalVault = arg.slice('--global-vault='.length);
    } else if (arg === '--command' && argv[i + 1]) {
      commandBin = argv[++i]!;
    } else if (arg.startsWith('--command=')) {
      commandBin = arg.slice('--command='.length);
    }
  }

  let clients: Array<(typeof ALL_SETUP_CLIENTS)[number]> | 'auto';
  if (clientArg === 'auto') {
    clients = 'auto';
  } else if (clientArg === 'all') {
    clients = [...ALL_SETUP_CLIENTS];
  } else {
    const raw = clientArg
      .split(',')
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    const valid: Array<(typeof ALL_SETUP_CLIENTS)[number]> = [];
    for (const c of raw) {
      if ((ALL_SETUP_CLIENTS as readonly string[]).includes(c)) {
        valid.push(c as (typeof ALL_SETUP_CLIENTS)[number]);
      } else {
        throw new Error(
          `Invalid --client "${c}": expected auto, all, or one of ${ALL_SETUP_CLIENTS.join(', ')}`,
        );
      }
    }
    clients = valid;
  }

  const summary = runSetupWizard({
    clients,
    dir,
    vaultPath: explicitVault,
    globalVaultPath: explicitGlobalVault,
    global: globalScope,
    commandBin,
    mode,
    withRules,
    withHooks,
    dryRun,
  });

  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  const lines = [
    `[evo-engram] Setup ${dryRun ? '(dry-run) ' : ''}complete:`,
    ...summary.actions.map(
      (a) =>
        `  - ${a.client}: ${a.status} -> ${a.configPath}${a.backupPath ? ` (backup: ${a.backupPath})` : ''}`,
    ),
  ];
  if (summary.rulesUpdated.length > 0) {
    lines.push('  Rules updated:');
    for (const f of summary.rulesUpdated) lines.push(`    - ${f}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function resolveGlobalVaultPath(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--global-vault') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--global-vault requires a path argument');
      }
      return path.resolve(cwd, next);
    }
    if (arg.startsWith('--global-vault=')) {
      const val = arg.slice('--global-vault='.length);
      if (!val) throw new Error('--global-vault= requires a non-empty path argument');
      return path.resolve(cwd, val);
    }
  }

  if (env.EVO_ENGRAM_GLOBAL_VAULT && env.EVO_ENGRAM_GLOBAL_VAULT.trim().length > 0) {
    return path.resolve(cwd, env.EVO_ENGRAM_GLOBAL_VAULT.trim());
  }

  return undefined;
}

export function resolveSemanticSpec(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--semantic') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--semantic requires a provider spec (off, local-hash, ollama:<model>, openai:<url>|<model>)');
      }
      return next.trim();
    }
    if (arg.startsWith('--semantic=')) {
      return arg.slice('--semantic='.length).trim();
    }
  }
  return env.EVO_ENGRAM_SEMANTIC?.trim() || undefined;
}

export function resolveGitFriendly(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes('--git-friendly')) return true;
  const val = (env.EVO_ENGRAM_GIT_FRIENDLY ?? '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes';
}

async function runDiffCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const { computeVaultDiff, formatVaultDiff } = await import('./cli/diff.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const asJson = argv.includes('--json');
  let ref: string | undefined;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--ref' && argv[i + 1]) {
      ref = argv[++i]!;
    } else if (arg.startsWith('--ref=')) {
      ref = arg.slice('--ref='.length);
    }
  }
  const report = computeVaultDiff({ vaultPath, ref });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatVaultDiff(report));
  }
}

async function runSearchCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const { runCliSearch, formatCliSearch } = await import('./cli/companion.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const globalVaultPath = resolveGlobalVaultPath(argv, env, cwd);
  const asJson = argv.includes('--json');

  let limit = 8;
  const queryParts: string[] = [];
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--vault' || arg === '--global-vault') {
      i++;
    } else if (arg === '--limit' && argv[i + 1]) {
      limit = Number.parseInt(argv[++i]!, 10) || 8;
    } else if (arg.startsWith('--limit=')) {
      limit = Number.parseInt(arg.slice('--limit='.length), 10) || 8;
    } else if (arg.startsWith('--')) {
      continue;
    } else {
      queryParts.push(arg);
    }
  }

  const query = queryParts.join(' ').trim();
  if (!query) {
    throw new Error('search requires a query argument: evo-engram search "<query>"');
  }

  const res = await runCliSearch({ vaultPath, globalVaultPath, query, limit });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(formatCliSearch(query, res));
  }
}

async function runDoctorCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const { runDoctor, formatDoctorReport } = await import('./cli/companion.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const fix = argv.includes('--fix');
  const asJson = argv.includes('--json');

  const report = runDoctor({ vaultPath, fix });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatDoctorReport(report));
  }
}

async function runSimReportCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const { runSimReportCli } = await import('./cli/companion.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const write = argv.includes('--write');
  const asJson = argv.includes('--json');

  const res = await runSimReportCli({ vaultPath, write });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${res.markdown}\n`);
    if (res.writtenPath) {
      process.stdout.write(`\n[evo-engram] Wrote ${res.writtenPath}\n`);
    }
  }
}

async function runInitHooksCommand(argv: string[], _env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const { initAgentHooks } = await import('./cli/hooks.js');
  let targetArg = 'all';
  let dir = cwd;
  let explicitVault: string | undefined;
  const globalScope = argv.includes('--global');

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
    } else if (arg === '--vault' && argv[i + 1]) {
      explicitVault = argv[++i]!;
    } else if (arg.startsWith('--vault=')) {
      explicitVault = arg.slice('--vault='.length);
    }
  }

  const rawTargets =
    targetArg === 'all'
      ? ['claude', 'cursor', 'opencode']
      : targetArg
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

  const validTargets: Array<'claude' | 'cursor' | 'opencode'> = [];
  for (const t of rawTargets) {
    if (t === 'claude' || t === 'cursor' || t === 'opencode') {
      validTargets.push(t);
    } else {
      throw new Error(`Invalid --target "${t}": expected claude, cursor, opencode, or all`);
    }
  }

  const { updatedFiles } = initAgentHooks({
    dir,
    targets: validTargets.length > 0 ? validTargets : ['claude', 'cursor', 'opencode'],
    vaultPath: explicitVault,
    global: globalScope,
  });

  process.stdout.write(
    `[evo-engram] Installed auto-capture hooks:\n${updatedFiles.map((f) => `  - ${f}`).join('\n')}\n`,
  );
}

async function runHookCaptureCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const { processHookCapture } = await import('./cli/hooks.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  let event: 'post-tool' | 'stop' = 'post-tool';
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--event' && argv[i + 1]) {
      const val = argv[++i]!;
      if (val === 'post-tool' || val === 'stop') event = val;
    } else if (arg.startsWith('--event=')) {
      const val = arg.slice('--event='.length);
      if (val === 'post-tool' || val === 'stop') event = val;
    }
  }

  // Read optional JSON payload from stdin without hanging if TTY
  let rawStdin = '';
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    rawStdin = Buffer.concat(chunks).toString('utf8').trim();
  }

  let payload: Record<string, unknown> = {};
  if (rawStdin) {
    try {
      const parsed: unknown = JSON.parse(rawStdin);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Gracefully ignore malformed stdin so host agent never breaks
    }
  }

  const result = await processHookCapture({ vaultPath, event, payload });
  if (result.systemMessage) {
    process.stdout.write(`${JSON.stringify({ systemMessage: result.systemMessage })}\n`);
  }
}

async function runSleepCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const [
    { VaultSync },
    { StrategyService },
    { ConflictService },
    { MemoryService },
    { SimService },
    { ConsolidationService, formatConsolidationReport },
  ] = await Promise.all([
    import('./vault/sync.js'),
    import('./memory/strategy-service.js'),
    import('./memory/conflict-service.js'),
    import('./memory/memory-service.js'),
    import('./sim/sim-service.js'),
    import('./memory/consolidation-service.js'),
  ]);

  const vaultPath = resolveVaultPath(argv, env, cwd);
  const apply = argv.includes('--apply');
  const asJson = argv.includes('--json');
  let maxAgeDays = 90;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--max-age-days' && argv[i + 1]) {
      maxAgeDays = Number.parseInt(argv[++i]!, 10) || 90;
    } else if (arg.startsWith('--max-age-days=')) {
      maxAgeDays = Number.parseInt(arg.slice('--max-age-days='.length), 10) || 90;
    }
  }

  const sync = new VaultSync(vaultPath);
  try {
    const strategies = new StrategyService(sync);
    const conflicts = new ConflictService(sync);
    const memories = new MemoryService(sync, strategies, conflicts);
    const sim = new SimService(sync);
    const consolidator = new ConsolidationService(sync, memories, strategies, sim);
    const report = await consolidator.run({ apply, max_age_days: maxAgeDays });

    if (asJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatConsolidationReport(report));
    }
  } finally {
    sync.close();
  }
}

async function runInspectCommand(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  assertSupportedNodeVersion();
  const { createInspectServer } = await import('./cli/inspect.js');
  const vaultPath = resolveVaultPath(argv, env, cwd);
  const globalVaultPath = resolveGlobalVaultPath(argv, env, cwd);

  let port = 4789;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i]!, 10) || 4789;
    } else if (arg.startsWith('--port=')) {
      port = Number.parseInt(arg.slice('--port='.length), 10) || 4789;
    }
  }

  const srv = createInspectServer({ vaultPath, globalVaultPath });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  process.stdout.write(
    `[evo-engram] Read-only Local Explorer running at http://127.0.0.1:${actualPort}/\n` +
      `  Vault: ${vaultPath}${globalVaultPath ? ` (global: ${globalVaultPath})` : ''}\n` +
      `  Press Ctrl+C to stop.\n`,
  );

  const stop = () => {
    srv.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

export async function main(): Promise<void> {
  const meta = handleCliMetaFlags(process.argv);
  if (meta.handled) {
    if (meta.output) process.stdout.write(meta.output);
    return;
  }

  if (process.argv[2] === 'setup') {
    await runSetupCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'init-hooks') {
    await runInitHooksCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'hook-capture') {
    await runHookCaptureCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'search') {
    await runSearchCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'doctor') {
    await runDoctorCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'sleep') {
    await runSleepCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'inspect') {
    await runInspectCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'sim-report') {
    await runSimReportCommand(process.argv, process.env, process.cwd());
    return;
  }

  if (process.argv[2] === 'diff') {
    await runDiffCommand(process.argv, process.env, process.cwd());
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
  const globalVaultPath = resolveGlobalVaultPath();
  const mode = resolveServerMode();
  const gitFriendly = resolveGitFriendly();
  const semantic = resolveSemanticSpec();
  const { server, close } = createEvoEngramServer(vaultPath, {
    mode,
    gitFriendly,
    globalVaultPath,
    semantic,
  });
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
