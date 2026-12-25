import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { withVaultLock } from '../src/vault/lock.js';
import { atomicWriteFile, serializeMarkdownDoc } from '../src/vault/markdown.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { SimService } from '../src/sim/sim-service.js';
import { buildSimContext } from '../src/sim/sim-context.js';
import {
  assertSupportedNodeVersion,
  formatInteractiveStdioBanner,
  handleCliMetaFlags,
} from '../src/index.js';

const tempDirs: string[] = [];
function makeVault(): string {
  const dir = createTempVault();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) cleanupTempVault(tempDirs.pop()!);
});

describe('Production Readiness v1.0 Fixes', () => {
  it('#1a: dedup never silently swallows memories when numbers/versions or negations change', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    const pg15 = await memories.store({
      content: 'Our production database server runs on PostgreSQL 15 port 5432',
      category: 'technical',
      importance: 0.9,
    });
    const pg16 = await memories.store({
      content: 'Our production database server runs on PostgreSQL 16 port 5432',
      category: 'technical',
      importance: 0.9,
    });
    expect(pg15.stored).toBe(true);
    expect(pg16.stored).toBe(true);
    expect(pg16.id).not.toBe(pg15.id);

    const pos = await memories.store({
      content: 'Always enable strict TLS certificate verification on internal webhooks in staging',
      category: 'technical',
      importance: 0.9,
    });
    const neg = await memories.store({
      content: 'Do not enable strict TLS certificate verification on internal webhooks in staging',
      category: 'technical',
      importance: 0.9,
    });
    expect(pos.stored).toBe(true);
    expect(neg.stored).toBe(true);
    expect(neg.id).not.toBe(pos.id);

    sync.close();
  });

  it('#1b: memory_store supports explicit id for in-place content/category/metadata updates', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    const created = await memories.store({
      content: 'Primary API listens on port 3000',
      category: 'facts',
      importance: 0.8,
      tags: ['api'],
    });
    expect(created.stored).toBe(true);
    const oldPath = sync.db.getMemoryById(created.id!)!.file_path;
    expect(fs.existsSync(oldPath)).toBe(true);

    const updated = await memories.store({
      id: created.id,
      content: 'Primary API listens on port 8080 behind Caddy',
      category: 'technical',
      aliases: ['backend-port'],
    });
    expect(updated.stored).toBe(true);
    expect(updated.updated).toBe(true);
    expect(updated.id).toBe(created.id);

    const rec = sync.db.getMemoryById(created.id!)!;
    expect(rec.content).toBe('Primary API listens on port 8080 behind Caddy');
    expect(rec.category).toBe('technical');
    expect(rec.aliases).toEqual(['backend-port']);
    expect(rec.tags).toEqual(['api']);
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(fs.existsSync(rec.file_path)).toBe(true);

    sync.close();
  });

  it('#2: --help/-h and --version/-v return clean output and exit code 0 without starting stdio server', () => {
    const ver = handleCliMetaFlags(['node', 'evo-engram', '--version']);
    expect(ver.handled).toBe(true);
    expect(ver.exitCode).toBe(0);
    expect(ver.output).toMatch(/evo-engram v\d+\.\d+\.\d+/);

    const shortVer = handleCliMetaFlags(['node', 'evo-engram', '-v']);
    expect(shortVer.handled).toBe(true);

    const help = handleCliMetaFlags(['node', 'evo-engram', '--help']);
    expect(help.handled).toBe(true);
    expect(help.exitCode).toBe(0);
    expect(help.output).toContain('--vault');
    expect(help.output).toContain('--mode');
    expect(help.output).toContain('init-rules');

    const normal = handleCliMetaFlags(['node', 'evo-engram', '--vault', './.evo-engram']);
    expect(normal.handled).toBe(false);

    // Regression test: invoking via a symlink (as npx / node_modules/.bin/evo-engram does) MUST trigger main()!
    if (process.platform !== 'win32') {
      const dir = makeVault();
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const symlinkBin = path.join(dir, 'evo-engram-bin');
      fs.symlinkSync(path.join(repoRoot, 'dist', 'index.js'), symlinkBin);
      const res = spawnSync(process.execPath, [symlinkBin, '--version'], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toMatch(/^evo-engram v\d+\.\d+\.\d+$/);
    }
  });

  it('#3a: sim_get_context strictly enforces max_tokens in full, problem_only, and 128-token floor', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    const sim = new SimService(sync);
    await sim.initRun({ run_id: 'r_budget', domain: 'coding', benchmark: 'tb4', policy_model: 'qwen4' });

    for (let i = 1; i <= 25; i++) {
      const rounds = i <= 4 ? 3 : 1; // Make P1..P4 thrashing problems!
      let pid: string | undefined;
      for (let r = 1; r <= rounds; r++) {
        const pred = await sim.recordPrediction({
          run_id: 'r_budget',
          round: r,
          problem_id: pid,
          root_cause: pid ? undefined : `Root cause diagnosis number ${i} involving parser edge cases and timeout recovery_${i}`,
          what: `Attempt ${r} on issue ${i} modifying retry state machine and parser recovery buffers`,
          files: [`src/module_${i}.ts`, `tests/module_${i}.test.ts`],
          predicted: [`task_${i}_a`, `task_${i}_b`],
        });
        pid = pred.problem_id;
        await sim.recordOutcome({
          run_id: 'r_budget',
          problem_id: pid,
          attempt_id: pred.attempt_id,
          fixed: [],
          missed: [`task_${i}_a`],
          passed: 1,
          total: 10,
          accepted: false,
        });
      }
    }

    const fullTight = buildSimContext(sim, { run_id: 'r_budget', mode: 'full', max_tokens: 450 });
    expect(fullTight.compressed).toBe(true);
    expect(fullTight.estimated_tokens).toBeLessThanOrEqual(450);
    expect(fullTight.context).toContain('omitted');

    const probOnlyTight = buildSimContext(sim, { run_id: 'r_budget', mode: 'problem_only', max_tokens: 350 });
    expect(probOnlyTight.compressed).toBe(true);
    expect(probOnlyTight.estimated_tokens).toBeLessThanOrEqual(350);

    const floorTight = buildSimContext(sim, { run_id: 'r_budget', mode: 'full', max_tokens: 128 });
    expect(floorTight.estimated_tokens).toBeLessThanOrEqual(128);

    sync.close();
  });

  it('#3b: getThrashingProblems excludes ancestor thrashing problems once resolved in a descendant carry-over run', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    const sim = new SimService(sync);
    await sim.initRun({ run_id: 'run_stage1', domain: 'coding', benchmark: 'tb', policy_model: 'model_a' });

    let pid: string | undefined;
    for (let r = 1; r <= 3; r++) {
      const pred = await sim.recordPrediction({
        run_id: 'run_stage1',
        round: r,
        problem_id: pid,
        root_cause: pid ? undefined : 'Stuck state machine deadlock',
        what: `Try ${r}`,
        files: ['a.ts'],
        predicted: ['t1'],
      });
      pid = pred.problem_id;
      await sim.recordOutcome({
        run_id: 'run_stage1',
        problem_id: pid,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['t1'],
        passed: 0,
        total: 1,
        accepted: false,
      });
    }

    expect(sim.getThrashingProblems()).toHaveLength(1);

    await sim.carryOver({
      source_run_id: 'run_stage1',
      target_run_id: 'run_stage2',
      domain: 'coding',
      benchmark: 'tb',
      policy_model: 'model_b',
    });

    const winning = await sim.recordPrediction({
      run_id: 'run_stage2',
      round: 4,
      problem_id: pid,
      what: 'Proper lock ordering fix',
      files: ['a.ts'],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'run_stage2',
      problem_id: pid!,
      attempt_id: winning.attempt_id,
      fixed: ['t1'],
      missed: [],
      passed: 1,
      total: 1,
      accepted: true,
    });

    expect(sim.getThrashingProblems()).toEqual([]);
    sync.close();
  });

  it('#4: ensureSyncedRead skips per-file stat within cooldown when dirs unchanged, yet catches atomicWriteFile immediately', () => {
    const dir = makeVault();
    const sync = new VaultSync(dir, { readCooldownMs: 5_000 });
    sync.ensureLayout();

    const file1 = path.join(dir, 'memories', 'facts', 'mem_11111111-one.md');
    atomicWriteFile(
      file1,
      serializeMarkdownDoc(
        {
          id: 'mem_11111111',
          kind: 'memory',
          category: 'facts',
          importance: 0.8,
          usage_count: 0,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'general',
          tags: [],
          archived: false,
          created_at: '2026-12-25T00:00:00.000Z',
          last_accessed: '2026-12-25T00:00:00.000Z',
        },
        'Fact one',
      ),
    );

    sync.ensureSyncedRead();
    expect(sync.db.getMemoryById('mem_11111111')?.content).toBe('Fact one');

    const statSpy = vi.spyOn(fs, 'statSync');
    sync.ensureSyncedRead();
    // Should only stat leaf directories (~8 dirs), NOT re-read file contents or walk every file unnecessarily
    const calledPaths = statSpy.mock.calls.map((c) => String(c[0]));
    expect(calledPaths).not.toContain(file1);
    statSpy.mockRestore();

    // Writing a new file via atomicWriteFile bumps directory mtime -> caught immediately even within 5s cooldown!
    const file2 = path.join(dir, 'memories', 'facts', 'mem_22222222-two.md');
    atomicWriteFile(
      file2,
      serializeMarkdownDoc(
        {
          id: 'mem_22222222',
          kind: 'memory',
          category: 'facts',
          importance: 0.8,
          usage_count: 0,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'general',
          tags: [],
          archived: false,
          created_at: '2026-12-25T00:00:00.000Z',
          last_accessed: '2026-12-25T00:00:00.000Z',
        },
        'Fact two',
      ),
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(path.dirname(file2), future, future);

    sync.ensureSyncedRead();
    expect(sync.db.getMemoryById('mem_22222222')?.content).toBe('Fact two');
    sync.close();
  });

  it('#5: withVaultLock reclaims dead owner PID immediately without waiting 60s, while protecting alive owner PID', async () => {
    const dir = makeVault();
    const lockDir = path.join(dir, '.index');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, 'vault.lock');

    // 1. Dead PID (2147483646 does not exist) written 100ms ago -> reclaimed immediately even with default 60s staleMs!
    fs.writeFileSync(lockPath, '2147483646:deadbeef1234\n', 'utf8');
    const recent = new Date(Date.now() - 100);
    fs.utimesSync(lockPath, recent, recent);

    const start = Date.now();
    const res = await withVaultLock(dir, () => 'reclaimed-dead-pid', { timeoutMs: 1_000 });
    expect(res).toBe('reclaimed-dead-pid');
    expect(Date.now() - start).toBeLessThan(500);

    // 2. Alive PID (current process.pid) written 100ms ago -> NOT stolen within 150ms!
    fs.writeFileSync(lockPath, `${process.pid}:aliveholder9999\n`, 'utf8');
    fs.utimesSync(lockPath, recent, recent);

    await expect(
      withVaultLock(dir, () => 'should-not-steal', { timeoutMs: 150 }),
    ).rejects.toThrow(/Timed out/i);

    fs.rmSync(lockPath, { force: true });
  });

  it('#6a: assertSupportedNodeVersion accepts >=22.15 and 24.x, and gives friendly error for Node 20 / 22.13', () => {
    expect(() => assertSupportedNodeVersion('24.16.0')).not.toThrow();
    expect(() => assertSupportedNodeVersion('22.15.0')).not.toThrow();
    expect(() => assertSupportedNodeVersion('23.0.0')).not.toThrow();
    expect(() => assertSupportedNodeVersion('20.18.0')).toThrow(/Node\.js >= 22\.15/i);
    expect(() => assertSupportedNodeVersion('22.13.1')).toThrow(/Node\.js >= 22\.15/i);
  });

  it('#6b: formatInteractiveStdioBanner guides humans running npx evo-engram directly in a TTY', () => {
    const banner = formatInteractiveStdioBanner('/tmp/demo/.evo-engram', 'full');
    expect(banner).toContain('MCP server');
    expect(banner).toContain('--help');
    expect(banner).toContain('/tmp/demo/.evo-engram');
  });

  it('#6c: CLI status command inspects missing and populated vaults without creating empty folders', async () => {
    const dir = makeVault();
    const missingVault = path.join(dir, 'nonexistent-vault');
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const binPath = path.join(repoRoot, 'dist', 'index.js');

    const missingRes = spawnSync(process.execPath, [binPath, 'status', '--vault', missingVault], {
      encoding: 'utf8',
    });
    expect(missingRes.status).toBe(0);
    expect(missingRes.stdout).toMatch(/No evo-engram vault found/i);
    expect(fs.existsSync(missingVault)).toBe(false);

    // Populate vault and run `status --json`
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));
    await memories.store({ content: 'CLI status smoke test memory item', importance: 0.8 });
    sync.close();

    const jsonRes = spawnSync(process.execPath, [binPath, 'status', '--vault', dir, '--json'], {
      encoding: 'utf8',
    });
    expect(jsonRes.status).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { exists: boolean; counts: { memories: number } };
    expect(parsed.exists).toBe(true);
    expect(parsed.counts.memories).toBe(1);
  });
});
