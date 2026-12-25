import path from 'node:path';
import type { ConflictRecord, StrategyRecord, SyncWarning } from '../types.js';
import { ConflictService } from '../memory/conflict-service.js';
import {
  MemoryService,
  type MemoryQueryInput,
  type MemoryQueryResult,
  type MemoryServiceOptions,
  type MemoryStoreInput,
  type MemoryStoreResult,
  type QueryMemoryItem,
} from '../memory/memory-service.js';
import { applyTieredCompression, estimateTokens } from '../memory/scoring.js';
import { StrategyService, type StrategyRecordInput } from '../memory/strategy-service.js';
import { VaultSync } from './sync.js';

export type MemoryScope = 'project' | 'global';
export type QueryScope = 'all' | 'project' | 'global';

export interface ScopedQueryMemoryItem extends QueryMemoryItem {
  scope: MemoryScope;
}

export interface LayeredMemoryQueryResult extends Omit<MemoryQueryResult, 'memories' | 'strategies' | 'conflicts'> {
  memories: ScopedQueryMemoryItem[];
  strategies: Array<StrategyRecord & { score: number; scope: MemoryScope }>;
  conflicts: Array<ConflictRecord & { scope: MemoryScope }>;
}

export class LayeredVaultHub {
  public readonly projectSync: VaultSync;
  public readonly projectStrategies: StrategyService;
  public readonly projectConflicts: ConflictService;
  public readonly projectMemories: MemoryService;

  public readonly globalSync: VaultSync | null;
  public readonly globalStrategies: StrategyService | null;
  public readonly globalConflicts: ConflictService | null;
  public readonly globalMemories: MemoryService | null;

  constructor(
    projectVaultPath: string,
    options?: {
      globalVaultPath?: string;
      memoryOptions?: MemoryServiceOptions;
    },
  ) {
    this.projectSync = new VaultSync(projectVaultPath);
    this.projectSync.ensureLayout();
    this.projectSync.ensureSynced();

    this.projectStrategies = new StrategyService(this.projectSync);
    this.projectConflicts = new ConflictService(this.projectSync);
    this.projectMemories = new MemoryService(
      this.projectSync,
      this.projectStrategies,
      this.projectConflicts,
      options?.memoryOptions,
    );

    const resolvedGlobal = options?.globalVaultPath
      ? path.resolve(options.globalVaultPath)
      : null;

    if (resolvedGlobal && resolvedGlobal !== this.projectSync.vaultPath) {
      this.globalSync = new VaultSync(resolvedGlobal);
      this.globalSync.ensureLayout();
      this.globalSync.ensureSynced();
      this.globalStrategies = new StrategyService(this.globalSync);
      this.globalConflicts = new ConflictService(this.globalSync);
      this.globalMemories = new MemoryService(
        this.globalSync,
        this.globalStrategies,
        this.globalConflicts,
        options?.memoryOptions,
      );
    } else {
      this.globalSync = null;
      this.globalStrategies = null;
      this.globalConflicts = null;
      this.globalMemories = null;
    }
  }

  hasGlobalLayer(): boolean {
    return this.globalSync !== null;
  }

  private resolveWriteScopeForMemory(
    input: MemoryStoreInput & { scope?: MemoryScope },
  ): MemoryScope {
    if (input.scope === 'global') {
      if (!this.globalMemories) {
        throw new Error(
          'Global vault is not configured. Start evo-engram with --global-vault <path> or set EVO_ENGRAM_GLOBAL_VAULT.',
        );
      }
      return 'global';
    }
    if (input.scope === 'project') return 'project';

    // Auto-route updates/archives by locating existing ID across layers
    const targetId = input.id ?? input.archive_id;
    if (targetId && this.globalSync) {
      this.projectSync.ensureSyncedRead();
      if (this.projectSync.db.getMemoryById(targetId)) return 'project';
      this.globalSync.ensureSyncedRead();
      if (this.globalSync.db.getMemoryById(targetId)) return 'global';
    }
    return 'project';
  }

  async storeMemory(
    input: MemoryStoreInput & { scope?: MemoryScope },
  ): Promise<MemoryStoreResult & { scope: MemoryScope }> {
    const scope = this.resolveWriteScopeForMemory(input);
    const service = scope === 'global' ? this.globalMemories! : this.projectMemories;
    const res = await service.store(input);
    return { ...res, scope };
  }

  async recordStrategy(
    input: StrategyRecordInput & { scope?: MemoryScope },
  ): Promise<StrategyRecord & { scope: MemoryScope }> {
    let scope: MemoryScope = input.scope ?? 'project';
    if (scope === 'global' && !this.globalStrategies) {
      throw new Error(
        'Global vault is not configured. Start evo-engram with --global-vault <path> or set EVO_ENGRAM_GLOBAL_VAULT.',
      );
    }
    if (!input.scope && input.id && this.globalSync) {
      this.projectSync.ensureSyncedRead();
      if (!this.projectSync.db.getStrategyById(input.id)) {
        this.globalSync.ensureSyncedRead();
        if (this.globalSync.db.getStrategyById(input.id)) {
          scope = 'global';
        }
      }
    }
    const service = scope === 'global' ? this.globalStrategies! : this.projectStrategies;
    const res = await service.record(input);
    return { ...res, scope };
  }

  async recordFeedback(
    items: Array<{ memory_id: string; helpful: boolean }>,
  ): Promise<{ updated: string[]; missing: string[] }> {
    if (!this.globalSync || !this.globalMemories) {
      return this.projectMemories.recordFeedback(items);
    }

    this.projectSync.ensureSyncedRead();
    this.globalSync.ensureSyncedRead();

    const projectItems: Array<{ memory_id: string; helpful: boolean }> = [];
    const globalItems: Array<{ memory_id: string; helpful: boolean }> = [];
    const missing: string[] = [];

    for (const item of items) {
      if (this.projectSync.db.getMemoryById(item.memory_id)) {
        projectItems.push(item);
      } else if (this.globalSync.db.getMemoryById(item.memory_id)) {
        globalItems.push(item);
      } else {
        missing.push(item.memory_id);
      }
    }

    const updated: string[] = [];
    if (projectItems.length > 0) {
      const r = await this.projectMemories.recordFeedback(projectItems);
      updated.push(...r.updated);
      missing.push(...r.missing);
    }
    if (globalItems.length > 0) {
      const r = await this.globalMemories.recordFeedback(globalItems);
      updated.push(...r.updated);
      missing.push(...r.missing);
    }

    return { updated, missing };
  }

  async query(
    input: MemoryQueryInput & { scope?: QueryScope },
  ): Promise<LayeredMemoryQueryResult> {
    const scope: QueryScope = input.scope ?? 'all';
    if (scope === 'global') {
      if (!this.globalMemories) {
        throw new Error(
          'Global vault is not configured. Start evo-engram with --global-vault <path> or set EVO_ENGRAM_GLOBAL_VAULT.',
        );
      }
      const g = await this.globalMemories.query(input);
      return {
        ...g,
        memories: g.memories.map((m) => ({ ...m, scope: 'global' })),
        strategies: g.strategies.map((s) => ({ ...s, scope: 'global' })),
        conflicts: g.conflicts.map((c) => ({ ...c, scope: 'global' })),
      };
    }

    if (scope === 'project' || !this.globalMemories) {
      const p = await this.projectMemories.query(input);
      return {
        ...p,
        memories: p.memories.map((m) => ({ ...m, scope: 'project' })),
        strategies: p.strategies.map((s) => ({ ...s, scope: 'project' })),
        conflicts: p.conflicts.map((c) => ({ ...c, scope: 'project' })),
      };
    }

    // Query both layers with generous inner token budget, then merge & budget-compress once
    const maxTokens = input.max_tokens ?? 2048;
    const limit = input.limit ?? 10;
    const includeStrategies = input.include_strategies !== false;
    const includeConflicts = input.include_conflicts !== false;

    const innerBudget = Math.min(32000, Math.max(maxTokens * 2, 4096));
    const [projRes, globRes] = await Promise.all([
      this.projectMemories.query({ ...input, max_tokens: innerBudget, limit }),
      this.globalMemories.query({ ...input, max_tokens: innerBudget, limit }),
    ]);

    // Merge & boost: project context slightly favored for technical/facts; global favored for preferences
    const seenMem = new Set<string>();
    const combinedMems: Array<
      Omit<ScopedQueryMemoryItem, 'tier' | 'tokens'> & { rawScore: number }
    > = [];

    const pushMem = (item: QueryMemoryItem, itemScope: MemoryScope) => {
      if (seenMem.has(item.id)) return;
      seenMem.add(item.id);
      let boost = 1.0;
      if (itemScope === 'project' && (item.category === 'technical' || item.category === 'facts')) {
        boost = 1.06;
      } else if (itemScope === 'global' && item.category === 'preferences') {
        boost = 1.04;
      }
      const adjustedScore = Number((item.score * boost).toFixed(6));
      combinedMems.push({
        id: item.id,
        category: item.category,
        role: item.role,
        tags: item.tags,
        aliases: item.aliases,
        related_ids: item.related_ids,
        score: adjustedScore,
        confidence: item.confidence,
        content: item.content,
        file_path: item.file_path,
        scope: itemScope,
        rawScore: adjustedScore,
      });
    };

    for (const m of projRes.memories) pushMem(m, 'project');
    for (const m of globRes.memories) pushMem(m, 'global');

    combinedMems.sort((a, b) => b.rawScore - a.rawScore);
    const topMems = combinedMems.slice(0, limit);

    const strategyBudget = includeStrategies ? Math.floor(maxTokens * 0.15) : 0;
    const conflictBudget = includeConflicts ? Math.floor(maxTokens * 0.10) : 0;

    const mergedStrats = [
      ...projRes.strategies.map((s) => ({ ...s, scope: 'project' as MemoryScope })),
      ...globRes.strategies.map((s) => ({ ...s, scope: 'global' as MemoryScope })),
    ].sort((a, b) => b.score - a.score);

    const selectedStrategies: Array<StrategyRecord & { score: number; scope: MemoryScope }> = [];
    let strategyTokens = 0;
    for (const s of mergedStrats) {
      const t = estimateTokens(`${s.pattern} ${s.evidence}`);
      if (strategyTokens + t <= strategyBudget) {
        selectedStrategies.push(s);
        strategyTokens += t;
      }
    }

    const mergedConflicts = [
      ...projRes.conflicts.map((c) => ({ ...c, scope: 'project' as MemoryScope })),
      ...globRes.conflicts.map((c) => ({ ...c, scope: 'global' as MemoryScope })),
    ];
    const selectedConflicts: Array<ConflictRecord & { scope: MemoryScope }> = [];
    let conflictTokens = 0;
    for (const c of mergedConflicts) {
      const t = estimateTokens(`${c.topic}: ${c.perspectives.map((p) => p.stance).join(' vs ')}`);
      if (conflictTokens + t <= conflictBudget) {
        selectedConflicts.push(c);
        conflictTokens += t;
      }
    }

    const memoryBudget = Math.max(0, maxTokens - strategyTokens - conflictTokens);
    const compressed = applyTieredCompression(topMems, memoryBudget);

    return {
      task_type: projRes.task_type,
      memories: compressed.items.map((item) => ({
        id: item.id,
        category: item.category,
        role: item.role,
        tags: item.tags,
        aliases: item.aliases,
        related_ids: item.related_ids,
        score: item.score,
        confidence: item.confidence,
        tier: item.tier,
        content: item.rendered,
        tokens: item.tokens,
        file_path: item.file_path,
        scope: item.scope,
      })),
      strategies: selectedStrategies,
      conflicts: selectedConflicts,
      compression_applied: compressed.compressionApplied,
      total_tokens: compressed.totalTokens + strategyTokens + conflictTokens,
    };
  }

  getGlobalStatus(rebuildIndex = false): {
    vault_path: string;
    counts: ReturnType<VaultSync['db']['getCounts']>;
    warnings: SyncWarning[];
  } | null {
    if (!this.globalSync) return null;
    const warnings = rebuildIndex
      ? this.globalSync.rebuildIndex()
      : this.globalSync.ensureSyncedRead();
    return {
      vault_path: this.globalSync.vaultPath,
      counts: this.globalSync.db.getCounts(),
      warnings,
    };
  }

  close(): void {
    this.projectSync.close();
    this.globalSync?.close();
  }
}
