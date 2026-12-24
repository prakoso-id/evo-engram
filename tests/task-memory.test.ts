import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';

const vaults: string[] = [];
function setup() {
  const dir = createTempVault();
  vaults.push(dir);
  const sync = new VaultSync(dir);
  sync.ensureLayout();
  const strategies = new StrategyService(sync);
  const conflicts = new ConflictService(sync);
  const memories = new MemoryService(sync, strategies, conflicts);
  return { dir, sync, strategies, conflicts, memories };
}

afterEach(() => {
  while (vaults.length > 0) cleanupTempVault(vaults.pop()!);
});

describe('Task 3: Task Memory, Strategy & Conflict Services', () => {
  it('test_memory_store_write_filter_and_dedup', async () => {
    const { sync, memories } = setup();

    const rejected = await memories.store({
      content: 'trivial chitchat noise',
      importance: 0.1,
    });
    expect(rejected).toEqual({ stored: false, reason: 'below_importance_threshold' });

    const first = await memories.store({
      content: 'Prefer native node:sqlite with WAL mode for local indexing',
      category: 'technical',
      importance: 0.9,
      role: 'coder',
      tags: ['sqlite', 'node'],
    });
    expect(first.stored).toBe(true);
    expect(first.id).toMatch(/^mem_/);

    const dup = await memories.store({
      content: 'Prefer native node:sqlite with WAL mode for local indexing!',
      category: 'technical',
      importance: 0.9,
    });
    expect(dup.stored).toBe(false);
    expect(dup.reason).toBe('duplicate');
    expect(dup.existing_id).toBe(first.id);

    sync.ensureSynced();
    const rec = sync.db.getMemoryById(first.id!);
    expect(rec?.usage_count).toBe(1);
    sync.close();
  });

  it('test_memory_query_is_pure_read_and_respects_archive_and_roles', async () => {
    const { sync, memories } = setup();

    const coderMem = await memories.store({
      content: 'Avoid C++ native bindings when node:sqlite is available',
      category: 'technical',
      importance: 0.9,
      role: 'coder',
      tags: ['sqlite', 'c++'],
    });
    const pmMem = await memories.store({
      content: 'Quarterly roadmap prioritizes SQLite zero-docker onboarding',
      category: 'facts',
      importance: 0.85,
      role: 'pm',
      tags: ['roadmap', 'sqlite'],
    });

    const coderPath = sync.db.getMemoryById(coderMem.id!)!.file_path;
    const pmPath = sync.db.getMemoryById(pmMem.id!)!.file_path;
    const beforeCoder = { mtime: fs.statSync(coderPath).mtimeMs, text: fs.readFileSync(coderPath, 'utf8') };
    const beforePm = { mtime: fs.statSync(pmPath).mtimeMs, text: fs.readFileSync(pmPath, 'utf8') };

    const coderOnly = await memories.query({
      query: 'node:sqlite C++',
      agent_role: 'coder',
    });
    expect(coderOnly.memories.map((m) => m.id)).toEqual([coderMem.id]);

    const withOtherRoles = await memories.query({
      query: 'sqlite',
      agent_role: 'coder',
      include_other_roles: true,
    });
    expect(withOtherRoles.memories.length).toBe(2);

    // Pure read: neither file touched on disk
    expect(fs.statSync(coderPath).mtimeMs).toBe(beforeCoder.mtime);
    expect(fs.readFileSync(coderPath, 'utf8')).toBe(beforeCoder.text);
    expect(fs.statSync(pmPath).mtimeMs).toBe(beforePm.mtime);
    expect(fs.readFileSync(pmPath, 'utf8')).toBe(beforePm.text);

    // Archive excludes memory by default
    const archived = await memories.store({ archive_id: coderMem.id!, archived: true });
    expect(archived.archived).toBe(true);
    const afterArchive = await memories.query({ query: 'sqlite', agent_role: 'coder' });
    expect(afterArchive.memories).toHaveLength(0);
    const includeArchived = await memories.query({
      query: 'sqlite',
      agent_role: 'coder',
      include_archived: true,
    });
    expect(includeArchived.memories).toHaveLength(1);
    sync.close();
  });

  it('test_memory_feedback_shifts_ranking', async () => {
    const { sync, memories } = setup();

    const a = await memories.store({
      content: 'TypeScript build guideline alpha for strict mode compilation',
      category: 'technical',
      importance: 0.8,
      tags: ['typescript'],
    });
    const b = await memories.store({
      content: 'TypeScript build guideline beta for strict mode compilation',
      category: 'technical',
      importance: 0.8,
      tags: ['typescript'],
    });

    for (let i = 0; i < 4; i++) {
      await memories.recordFeedback([
        { memory_id: b.id!, helpful: true },
        { memory_id: a.id!, helpful: false },
      ]);
    }

    const res = await memories.query({ query: 'TypeScript strict mode compilation', task_type: 'coding' });
    expect(res.memories[0]!.id).toBe(b.id);
    expect(res.memories[0]!.score).toBeGreaterThan(res.memories[1]!.score);
    expect(sync.db.getMemoryById(b.id!)?.helpful_count).toBe(4);
    expect(sync.db.getMemoryById(b.id!)?.usage_count).toBe(4);
    sync.close();
  });

  it('test_strategy_ema_reinforcement', async () => {
    const { sync, strategies } = setup();

    const created = await strategies.record({
      pattern: 'Run targeted unit test before broad refactor',
      evidence: 'Caught syntax regression early',
      domain: 'coding',
    });
    expect(created.effectiveness).toBeCloseTo(0.5, 5);

    const afterTrue = await strategies.record({ id: created.id, effective: true });
    expect(afterTrue.effectiveness).toBeCloseTo(0.6, 5);
    expect(afterTrue.usage_count).toBe(1);

    const afterFalse = await strategies.record({ id: created.id, effective: false });
    expect(afterFalse.effectiveness).toBeCloseTo(0.48, 5);
    expect(afterFalse.usage_count).toBe(2);

    sync.ensureSynced();
    expect(sync.db.getStrategyById(created.id)?.effectiveness).toBeCloseTo(0.48, 5);
    sync.close();
  });

  it('test_conflict_lifecycle_and_confidence_impact', async () => {
    const { sync, memories, conflicts } = setup();

    const mA = await memories.store({
      content: 'Use native node:sqlite for zero-Docker portability',
      category: 'technical',
      importance: 0.85,
      tags: ['database', 'sqlite'],
    });
    const mB = await memories.store({
      content: 'Use PostgreSQL and Qdrant for enterprise multi-user scale',
      category: 'technical',
      importance: 0.85,
      tags: ['database', 'postgres'],
    });

    const beforeConflict = await memories.query({ query: 'node:sqlite portability' });
    const confBefore = beforeConflict.memories.find((m) => m.id === mA.id)!.confidence;

    const hyp = await conflicts.manage({
      action: 'create',
      topic: 'Default database engine for MCP server',
      memory_id_a: mA.id!,
      memory_id_b: mB.id!,
      stance_a: 'Use native node:sqlite',
      stance_b: 'Use PostgreSQL + Qdrant',
    });
    expect(hyp.status).toBe('open');

    // Inject a human note outside auto-start/auto-end
    const originalRaw = fs.readFileSync(hyp.file_path, 'utf8');
    fs.writeFileSync(hyp.file_path, `${originalRaw}\n## Human Review Note\nKeep evaluating.\n`, 'utf8');

    const duringConflict = await memories.query({ query: 'node:sqlite portability' });
    const confDuring = duringConflict.memories.find((m) => m.id === mA.id)!.confidence;
    expect(confDuring).toBeLessThan(confBefore);

    // Add evidence: 0.5 -> 0.6 -> 0.7 (leaning) -> 0.8 + evidence 4 (resolved)
    await conflicts.manage({ action: 'add_evidence', conflict_id: hyp.id, perspective_index: 0 });
    const leaning = await conflicts.manage({ action: 'add_evidence', conflict_id: hyp.id, perspective_index: 0 });
    expect(leaning.status).toBe('leaning');

    const resolved = await conflicts.manage({ action: 'add_evidence', conflict_id: hyp.id, perspective_index: 0 });
    expect(resolved.status).toBe('resolved');

    // Human note preserved
    expect(fs.readFileSync(hyp.file_path, 'utf8')).toContain('## Human Review Note\nKeep evaluating.');

    // Resolved conflict stops penalizing confidence and neither memory is deleted/archived
    const afterResolve = await memories.query({ query: 'node:sqlite portability' });
    const confAfter = afterResolve.memories.find((m) => m.id === mA.id)!.confidence;
    expect(confAfter).toBeCloseTo(confBefore, 5);
    expect(sync.db.getMemoryById(mB.id!)?.archived).toBe(false);
    sync.close();
  });

  it('test_memory_query_75_15_10_token_budget', async () => {
    const { sync, memories, strategies, conflicts } = setup();

    const m1 = await memories.store({
      content: 'SQLite WAL journaling improves concurrent reader throughput across multiple MCP clients connected to the same local vault directory without blocking.',
      category: 'technical',
      importance: 0.9,
      tags: ['sqlite', 'wal'],
    });
    const m2 = await memories.store({
      content: 'SQLite FTS5 virtual tables rank technical documentation with BM25 scoring while avoiding external vector embedding network latency completely.',
      category: 'technical',
      importance: 0.85,
      tags: ['sqlite', 'fts5'],
    });
    await memories.store({
      content: 'Rollback journal mode in SQLite simplifies single-writer backups when only one isolated background job touches disk periodically.',
      category: 'technical',
      importance: 0.8,
      tags: ['sqlite', 'journal'],
    });

    await strategies.record({
      pattern: 'Always sanitize FTS5 queries before SQLite MATCH',
      evidence: 'Prevents syntax crashes on C++ and punctuation',
      domain: 'coding',
    });

    await conflicts.manage({
      action: 'create',
      topic: 'SQLite WAL vs rollback journal',
      memory_id_a: m1.id!,
      memory_id_b: m2.id!,
      stance_a: 'WAL mode for concurrency',
      stance_b: 'Rollback journal for simplicity',
    });

    const full = await memories.query({ query: 'SQLite FTS5 WAL', max_tokens: 400 });
    expect(full.memories.length).toBeGreaterThan(0);
    expect(full.strategies.length).toBe(1);
    expect(full.conflicts.length).toBe(1);
    expect(full.total_tokens).toBeLessThanOrEqual(400);

    // Unused budget rolls back into memories when strategies/conflicts disabled
    const memOnly = await memories.query({
      query: 'SQLite FTS5 WAL',
      max_tokens: 400,
      include_strategies: false,
      include_conflicts: false,
    });
    expect(memOnly.strategies).toHaveLength(0);
    expect(memOnly.conflicts).toHaveLength(0);
    expect(memOnly.total_tokens).toBeLessThanOrEqual(400);
    sync.close();
  });

  it('test_bm25_normalization_ranks_strong_match_above_weak_match', async () => {
    const { sync, memories, strategies } = setup();

    // Seed background corpus so IDF differentiates terms clearly
    for (let i = 0; i < 6; i++) {
      await memories.store({
        content: `Background filler document ${i} about deployment pipelines and docker containers.`,
        category: 'general',
        importance: 0.7,
        tags: ['ops'],
      });
    }

    const weak = await memories.store({
      content: 'General architecture overview mentioning sqlite once among many unrelated paragraphs about networking routing caching proxies and load balancers.',
      category: 'technical',
      importance: 0.8,
      tags: ['general'],
    });
    const strong = await memories.store({
      content: 'SQLite FTS5 BM25 ranking optimization for sqlite full-text search queries in sqlite.',
      category: 'technical',
      importance: 0.8,
      tags: ['general'],
    });

    const memRes = await memories.query({ query: 'sqlite fts5 bm25' });
    expect(memRes.memories[0]!.id).toBe(strong.id);
    expect(memRes.memories[0]!.score).toBeGreaterThan(
      memRes.memories.find((m) => m.id === weak.id)!.score,
    );

    const weakStrat = await strategies.record({
      pattern: 'General review checklist mentioning benchmark once among unrelated items about formatting style and linting.',
      evidence: 'General note.',
      domain: 'general',
    });
    const strongStrat = await strategies.record({
      pattern: 'Always run benchmark verification before benchmark acceptance on benchmark suites.',
      evidence: 'Benchmark rigor prevents regressions.',
      domain: 'general',
    });

    const stratRes = strategies.search('benchmark verification', 5);
    expect(stratRes[0]!.id).toBe(strongStrat.id);
    expect(stratRes[0]!.score).toBeGreaterThan(
      stratRes.find((s) => s.id === weakStrat.id)!.score,
    );
    sync.close();
  });
});
