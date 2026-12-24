import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentRole,
  ConflictRecord,
  MemoryCategory,
  MemoryRecord,
  MemorySource,
  StrategyRecord,
  TaskType,
} from '../types.js';
import { withVaultLock } from '../vault/lock.js';
import {
  atomicWriteFile,
  parseMarkdownDoc,
  serializeMarkdownDoc,
  shortId,
  slugify,
} from '../vault/markdown.js';
import { VaultSync } from '../vault/sync.js';
import { ConflictService } from './conflict-service.js';
import {
  NOVELTY_THRESHOLD,
  applyTieredCompression,
  computeCompositeScore,
  computeConfidence,
  estimateTokens,
  inferTaskType,
  passesImportanceFilter,
  textSimilarity,
} from './scoring.js';
import { StrategyService } from './strategy-service.js';

export interface MemoryStoreInput {
  content?: string;
  category?: MemoryCategory;
  importance?: number;
  source?: MemorySource;
  role?: AgentRole;
  tags?: string[];
  archive_id?: string;
  archived?: boolean;
}

export interface MemoryStoreResult {
  stored: boolean;
  id?: string;
  existing_id?: string;
  reason?: string;
  archived?: boolean;
}

export interface MemoryQueryInput {
  query: string;
  task_type?: TaskType;
  agent_role?: AgentRole;
  include_other_roles?: boolean;
  include_archived?: boolean;
  include_strategies?: boolean;
  include_conflicts?: boolean;
  max_tokens?: number;
  limit?: number;
}

export interface QueryMemoryItem {
  id: string;
  category: MemoryCategory;
  role: AgentRole;
  tags: string[];
  score: number;
  confidence: number;
  tier: 'raw' | 'summary' | 'insight';
  content: string;
  tokens: number;
  file_path: string;
}

export interface MemoryQueryResult {
  task_type: TaskType;
  memories: QueryMemoryItem[];
  strategies: Array<StrategyRecord & { score: number }>;
  conflicts: ConflictRecord[];
  compression_applied: boolean;
  total_tokens: number;
}

export class MemoryService {
  constructor(
    private readonly sync: VaultSync,
    private readonly strategies: StrategyService,
    private readonly conflicts: ConflictService,
  ) {}

  async store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const now = new Date().toISOString();

      // Archive / unarchive existing memory
      if (input.archive_id) {
        const existing = this.sync.db.getMemoryById(input.archive_id);
        if (!existing) {
          throw new Error(`Memory not found: ${input.archive_id}`);
        }
        const raw = fs.readFileSync(existing.file_path, 'utf8');
        const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);
        const archived = input.archived ?? true;

        atomicWriteFile(
          existing.file_path,
          serializeMarkdownDoc({ ...parsed.frontmatter, archived }, parsed.body),
        );
        this.sync.ensureSynced();
        return { stored: false, id: existing.id, archived };
      }

      const content = input.content?.trim();
      if (!content) {
        throw new Error('content is required when storing a memory');
      }

      const importance = input.importance ?? 0.7;
      if (!passesImportanceFilter(importance)) {
        return { stored: false, reason: 'below_importance_threshold' };
      }

      const category: MemoryCategory = input.category ?? 'general';
      const source: MemorySource = input.source ?? 'direct';
      const role: AgentRole = input.role ?? 'general';
      const tags = input.tags ?? [];

      // Novelty dedup against FTS5 candidates (and fallback scan in same category)
      const ftsCandidates = this.sync.db
        .searchMemories(content, 10, { category, includeArchived: false })
        .map((r) => r.record);
      const candidates =
        ftsCandidates.length > 0
          ? ftsCandidates
          : this.sync.db.getAllMemories({ category, includeArchived: false }).slice(0, 25);

      for (const candidate of candidates) {
        if (textSimilarity(content, candidate.content) >= NOVELTY_THRESHOLD) {
          const raw = fs.readFileSync(candidate.file_path, 'utf8');
          const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);
          const mergedTags = Array.from(new Set([...candidate.tags, ...tags]));
          atomicWriteFile(
            candidate.file_path,
            serializeMarkdownDoc(
              {
                ...parsed.frontmatter,
                usage_count: candidate.usage_count + 1,
                last_accessed: now,
                tags: mergedTags,
              },
              parsed.body,
            ),
          );
          this.sync.ensureSynced();
          return { stored: false, reason: 'duplicate', existing_id: candidate.id };
        }
      }

      const id = shortId('mem');
      const filePath = path.join(
        this.sync.vaultPath,
        'memories',
        category,
        `${id}-${slugify(content)}.md`,
      );

      const frontmatter = {
        id,
        kind: 'memory',
        category,
        importance,
        usage_count: 0,
        helpful_count: 0,
        unhelpful_count: 0,
        source,
        role,
        tags,
        archived: false,
        created_at: now,
        last_accessed: now,
      };

      atomicWriteFile(filePath, serializeMarkdownDoc(frontmatter, content));
      this.sync.ensureSynced();

      return { stored: true, id };
    });
  }

  /**
   * Pure read: never modifies Markdown files on disk.
   */
  async query(input: MemoryQueryInput): Promise<MemoryQueryResult> {
    this.sync.ensureSynced();

    const taskType: TaskType = input.task_type ?? inferTaskType(input.query);
    const maxTokens = input.max_tokens ?? 2048;
    const limit = input.limit ?? 10;
    const includeArchived = input.include_archived ?? false;
    const includeStrategies = input.include_strategies !== false;
    const includeConflicts = input.include_conflicts !== false;

    const ftsHits = this.sync.db.searchMemories(input.query, Math.max(limit * 4, 30), {
      includeArchived,
    });
    const bm25ById = new Map<string, number>();
    for (const hit of ftsHits) {
      bm25ById.set(hit.record.id, hit.bm25);
    }

    const pool: MemoryRecord[] =
      ftsHits.length > 0
        ? ftsHits.map((h) => h.record)
        : this.sync.db.getAllMemories({ includeArchived }).slice(0, 50);

    // Role filtering
    const roleFiltered = pool.filter((m) => {
      if (!input.agent_role) return true;
      if (input.include_other_roles) return true;
      return m.role === input.agent_role || m.role === 'general';
    });

    const conflictCounts = this.conflicts.getActiveConflictCounts(roleFiltered.map((m) => m.id));
    const nowMs = Date.now();

    // SQLite FTS5 bm25() returns negative scores where more negative = stronger match.
    // Normalize monotonically relative to the strongest hit in this query.
    let maxAbsBm25 = 0;
    for (const val of bm25ById.values()) {
      if (val < 0 && Math.abs(val) > maxAbsBm25) {
        maxAbsBm25 = Math.abs(val);
      }
    }

    const scored = roleFiltered.map((m) => {
      const bm25 = bm25ById.get(m.id);
      const bm25Norm =
        bm25 !== undefined && bm25 < 0 && maxAbsBm25 > 0
          ? Math.abs(bm25) / maxAbsBm25
          : 0;
      const sim = textSimilarity(input.query, `${m.content} ${m.tags.join(' ')}`);
      const textRelevance = Math.min(1, bm25Norm > 0 ? 0.7 * bm25Norm + 0.3 * sim : sim);

      const confidence = computeConfidence({
        usageCount: m.usage_count,
        activeConflictCount: conflictCounts.get(m.id) ?? 0,
        source: m.source,
        createdAt: m.created_at,
        nowMs,
      });

      const score = computeCompositeScore({
        textRelevance,
        lastAccessed: m.last_accessed,
        importance: m.importance,
        tags: m.tags,
        taskType,
        usageCount: m.usage_count,
        helpfulCount: m.helpful_count,
        unhelpfulCount: m.unhelpful_count,
        confidence,
        memoryRole: m.role,
        requestedRole: input.agent_role,
        nowMs,
      });

      return { record: m, score, confidence };
    });

    scored.sort((a, b) => b.score - a.score);
    const topCandidates = scored.slice(0, limit);

    // Budget partitioning: 15% strategies, 10% conflicts, remaining -> memories (75%+)
    const strategyBudget = includeStrategies ? Math.floor(maxTokens * 0.15) : 0;
    const conflictBudget = includeConflicts ? Math.floor(maxTokens * 0.10) : 0;

    // Fit strategies within budget
    const selectedStrategies: Array<StrategyRecord & { score: number }> = [];
    let strategyTokens = 0;
    if (includeStrategies && strategyBudget > 0) {
      const stratCandidates = this.strategies.search(input.query, 5);
      for (const s of stratCandidates) {
        const t = estimateTokens(`${s.pattern} ${s.evidence}`);
        if (strategyTokens + t <= strategyBudget) {
          selectedStrategies.push(s);
          strategyTokens += t;
        }
      }
    }

    // Fit active conflicts within budget
    const selectedConflicts: ConflictRecord[] = [];
    let conflictTokens = 0;
    if (includeConflicts && conflictBudget > 0) {
      const conflictCandidates = this.conflicts.findRelevantActive(
        input.query,
        topCandidates.map((c) => c.record.id),
      );
      for (const c of conflictCandidates) {
        const text = `${c.topic}: ${c.perspectives.map((p) => p.stance).join(' vs ')}`;
        const t = estimateTokens(text);
        if (conflictTokens + t <= conflictBudget) {
          selectedConflicts.push(c);
          conflictTokens += t;
        }
      }
    }

    // Unused budget rolls back into memories
    const memoryBudget = Math.max(0, maxTokens - strategyTokens - conflictTokens);

    const compressed = applyTieredCompression(
      topCandidates.map((c) => ({
        id: c.record.id,
        category: c.record.category,
        role: c.record.role,
        tags: c.record.tags,
        score: Number(c.score.toFixed(6)),
        confidence: Number(c.confidence.toFixed(6)),
        content: c.record.content,
        file_path: c.record.file_path,
      })),
      memoryBudget,
    );

    const memoriesOut: QueryMemoryItem[] = compressed.items.map((item) => ({
      id: item.id,
      category: item.category,
      role: item.role,
      tags: item.tags,
      score: item.score,
      confidence: item.confidence,
      tier: item.tier,
      content: item.rendered,
      tokens: item.tokens,
      file_path: item.file_path,
    }));

    return {
      task_type: taskType,
      memories: memoriesOut,
      strategies: selectedStrategies,
      conflicts: selectedConflicts,
      compression_applied: compressed.compressionApplied,
      total_tokens: compressed.totalTokens + strategyTokens + conflictTokens,
    };
  }

  async recordFeedback(
    items: Array<{ memory_id: string; helpful: boolean }>,
  ): Promise<{ updated: string[]; missing: string[] }> {
    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const now = new Date().toISOString();
      const updated: string[] = [];
      const missing: string[] = [];

      for (const item of items) {
        const existing = this.sync.db.getMemoryById(item.memory_id);
        if (!existing) {
          missing.push(item.memory_id);
          continue;
        }

        const raw = fs.readFileSync(existing.file_path, 'utf8');
        const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);
        const helpfulCount = existing.helpful_count + (item.helpful ? 1 : 0);
        const unhelpfulCount = existing.unhelpful_count + (item.helpful ? 0 : 1);
        const usageCount = existing.usage_count + 1;

        atomicWriteFile(
          existing.file_path,
          serializeMarkdownDoc(
            {
              ...parsed.frontmatter,
              usage_count: usageCount,
              helpful_count: helpfulCount,
              unhelpful_count: unhelpfulCount,
              last_accessed: now,
            },
            parsed.body,
          ),
        );
        updated.push(existing.id);
      }

      if (updated.length > 0) {
        this.sync.ensureSynced();
      }
      return { updated, missing };
    });
  }
}
