import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ConflictService } from '../src/memory/conflict-service.js';
import { ConsolidationService } from '../src/memory/consolidation-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { SimService } from '../src/sim/sim-service.js';
import { parseMarkdownDoc, serializeMarkdownDoc } from '../src/vault/markdown.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 6: Memory Consolidation / Sleep Cycle (`evo-engram sleep`)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('previews and applies stale memory archiving, concept linking, and idempotent SIM->Strategy promotion', async () => {
    const vault = makeTmp('sleep-cycle');
    const sync = new VaultSync(vault);
    const strategies = new StrategyService(sync);
    const conflicts = new ConflictService(sync);
    const memories = new MemoryService(sync, strategies, conflicts);
    const sim = new SimService(sync);
    const consolidator = new ConsolidationService(sync, memories, strategies, sim);

    try {
      // 1. Old low-importance memory (120 days old)
      const oldMem = await memories.store({
        content: 'Temporary staging port was 8081 during quick smoke check',
        category: 'facts',
        importance: 0.3,
        tags: ['staging'],
      });
      const oldRec = sync.db.getMemoryById(oldMem.id!)!;
      const oldParsed = parseMarkdownDoc<Record<string, unknown>>(
        fs.readFileSync(oldRec.file_path, 'utf8'),
      );
      const pastIso = new Date(Date.now() - 120 * 86_400_000).toISOString();
      fs.writeFileSync(
        oldRec.file_path,
        serializeMarkdownDoc({ ...oldParsed.frontmatter, last_accessed: pastIso }, oldParsed.body),
      );

      // 2. Two closely related technical memories in same category not yet linked
      const mA = await memories.store({
        content: 'Use OAuth PKCE code verifier for browser login flow security',
        category: 'technical',
        importance: 0.9,
        tags: ['oauth', 'auth', 'security'],
      });
      const mB = await memories.store({
        content: 'Store OAuth PKCE code verifier in session storage during browser login flow',
        category: 'technical',
        importance: 0.85,
        tags: ['oauth', 'auth', 'security'],
      });

      // 3. Resolved SIM problem ready for promotion into a durable Strategy
      await sim.initRun({
        run_id: 'sleep-sim',
        domain: 'debugging',
        benchmark: 'ci-matrix',
        policy_model: 'claude-4',
      });
      const pred = await sim.recordPrediction({
        run_id: 'sleep-sim',
        round: 1,
        root_cause: 'Windows SQLite WAL lock contention',
        what: 'Configure PRAGMA busy_timeout before enabling WAL mode',
        files: ['src/vault/index-db.ts'],
        predicted: ['concurrency.test.ts'],
      });
      await sim.recordOutcome({
        run_id: 'sleep-sim',
        problem_id: pred.problem_id,
        attempt_id: pred.attempt_id,
        fixed: ['concurrency.test.ts'],
        missed: [],
        passed: 72,
        total: 72,
        accepted: true,
        mark_resolved: true,
      });

      // Dry-run preview changes nothing
      const dry = await consolidator.run({ apply: false, max_age_days: 90 });
      expect(dry.dry_run).toBe(true);
      expect(dry.archive_candidates.map((c) => c.id)).toContain(oldMem.id);
      expect(dry.link_suggestions.length).toBeGreaterThanOrEqual(1);
      expect(dry.sim_promotions).toHaveLength(1);
      expect(dry.archived_ids).toHaveLength(0);
      expect(dry.promoted_strategy_ids).toHaveLength(0);

      // Apply sleep cycle
      const applied = await consolidator.run({ apply: true, max_age_days: 90 });
      expect(applied.dry_run).toBe(false);
      expect(applied.archived_ids).toContain(oldMem.id);
      expect(applied.linked_pairs.length).toBeGreaterThanOrEqual(1);
      expect(applied.promoted_strategy_ids).toHaveLength(1);

      // Verify state persisted
      expect(sync.db.getMemoryById(oldMem.id!)?.archived).toBe(true);
      expect(sync.db.getMemoryById(mA.id!)?.related_ids).toContain(mB.id);
      expect(sync.db.getAllStrategies().length).toBe(1);

      // Second sleep pass is idempotent (no duplicate promotion)
      const second = await consolidator.run({ apply: true, max_age_days: 90 });
      expect(second.promoted_strategy_ids).toHaveLength(0);
      expect(sync.db.getAllStrategies().length).toBe(1);
    } finally {
      sync.close();
    }
  });
});
