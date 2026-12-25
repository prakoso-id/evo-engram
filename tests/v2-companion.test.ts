import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatCliSearch, runCliSearch, runDoctor, runSimReportCli } from '../src/cli/companion.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { SimService } from '../src/sim/sim-service.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 4: CLI Human Companion (`search`, `doctor`, `sim-report`)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('searches across project + global vaults and formats readable CLI output', async () => {
    const vault = makeTmp('comp-proj');
    const globalVault = makeTmp('comp-glob');
    const syncP = new VaultSync(vault);
    const syncG = new VaultSync(globalVault);

    try {
      const memP = new MemoryService(syncP, new StrategyService(syncP), new ConflictService(syncP));
      const memG = new MemoryService(syncG, new StrategyService(syncG), new ConflictService(syncG));

      await memP.store({
        content: 'Use OAuth PKCE with short-lived access tokens for mobile clients',
        category: 'technical',
        tags: ['oauth', 'auth'],
        aliases: ['login'],
      });
      await memG.store({
        content: 'Prefer concise login error messages without leaking account existence',
        category: 'preferences',
        tags: ['auth'],
      });
    } finally {
      syncP.close();
      syncG.close();
    }

    const res = await runCliSearch({ vaultPath: vault, globalVaultPath: globalVault, query: 'login' });
    expect(res.memories.length).toBe(2);
    const text = formatCliSearch('login', res);
    expect(text).toContain('[project/technical]');
    expect(text).toContain('[global/preferences]');
  });

  it('detects stale lock, missing .gitignore, dangling related_ids and fixes safe issues with --fix', async () => {
    const vault = makeTmp('comp-doc');
    const sync = new VaultSync(vault);
    try {
      const mem = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));
      await mem.store({
        content: 'Memory referencing missing neighbor',
        category: 'facts',
        related_ids: ['mem_deadbeef'],
      });
    } finally {
      sync.close();
    }

    // Corrupt .gitignore and inject a stale lock owned by a non-existent PID
    fs.rmSync(path.join(vault, '.gitignore'), { force: true });
    fs.writeFileSync(path.join(vault, '.index', '.lock'), '9999999:stale');

    const before = runDoctor({ vaultPath: vault, fix: false });
    expect(before.healthy).toBe(true); // warnings don't fail fatal checks
    expect(before.checks.find((c) => c.name === 'gitignore')?.status).toBe('warn');
    expect(before.checks.find((c) => c.name === 'vault_lock')?.status).toBe('warn');
    expect(before.checks.find((c) => c.name === 'concept_graph')?.status).toBe('warn');

    const after = runDoctor({ vaultPath: vault, fix: true });
    expect(after.checks.find((c) => c.name === 'gitignore')?.status).toBe('ok');
    expect(after.checks.find((c) => c.name === 'vault_lock')?.status).toBe('ok');
    expect(fs.existsSync(path.join(vault, '.index', '.lock'))).toBe(false);
  });

  it('renders and optionally writes EVOLUTION.md via `sim-report` CLI', async () => {
    const vault = makeTmp('comp-sim');
    const sync = new VaultSync(vault);
    try {
      const sim = new SimService(sync);
      await sim.initRun({
        run_id: 'r1',
        domain: 'coding',
        benchmark: 'swe-lite',
        policy_model: 'claude-4',
      });
      const pred = await sim.recordPrediction({
        run_id: 'r1',
        round: 1,
        root_cause: 'Timeout in parser',
        what: 'Increase parser lookahead cap',
        files: ['parser.ts'],
        predicted: ['t1'],
      });
      await sim.recordOutcome({
        run_id: 'r1',
        problem_id: pred.problem_id,
        attempt_id: pred.attempt_id,
        fixed: ['t1'],
        missed: [],
        passed: 8,
        total: 10,
        accepted: true,
      });
    } finally {
      sync.close();
    }

    const report = await runSimReportCli({ vaultPath: vault, write: true });
    expect(report.runs).toBe(1);
    expect(report.problems).toBe(1);
    expect(report.writtenPath).toBe(path.join(vault, 'EVOLUTION.md'));
    expect(fs.existsSync(report.writtenPath!)).toBe(true);

    // Smoke test built CLI subcommands
    const docOut = execFileSync(
      process.execPath,
      [path.resolve('dist/index.js'), 'doctor', '--vault', vault, '--json'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(docOut).healthy).toBe(true);
  });
});
