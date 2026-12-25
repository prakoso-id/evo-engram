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
  hasCriticalTokenConflict,
  inferTaskType,
  passesImportanceFilter,
  textSimilarity,
} from './scoring.js';
import {
  computeRrfScores,
  searchMemoriesSemantic,
  type EmbeddingProvider,
} from './semantic.js';
import { StrategyService } from './strategy-service.js';

export interface MemoryStoreInput {
  id?: string;
  content?: string;
  category?: MemoryCategory;
  importance?: number;
  source?: MemorySource;
  role?: AgentRole;
  tags?: string[];
  aliases?: string[];
  related_ids?: string[];
  archive_id?: string;
  archived?: boolean;
}

export interface MemoryStoreResult {
  stored: boolean;
  id?: string;
  updated?: boolean;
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
  aliases: string[];
  related_ids: string[];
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

export interface MemoryServiceOptions {
  gitFriendly?: boolean;
  semanticProvider?: EmbeddingProvider | null;
}

export class MemoryService {
  private readonly gitFriendly: boolean;
  private readonly semanticProvider: EmbeddingProvider | null;

  constructor(
    private readonly sync: VaultSync,
    private readonly strategies: StrategyService,
    private readonly conflicts: ConflictService,
    options?: MemoryServiceOptions,
  ) {
    this.gitFriendly = options?.gitFriendly ?? false;
    this.semanticProvider = options?.semanticProvider ?? null;
  }

  async store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const now = new Date().toISOString();

      // Explicit in-place update of an existing memory
      if (input.id) {
        const existing = this.sync.db.getMemoryById(input.id);
        if (!existing) {
          throw new Error(`Memory not found: ${input.id}`);
        }
        const raw = fs.readFileSync(existing.file_path, 'utf8');
        const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);

        const nextContent = input.content?.trim() || existing.content;
        const nextCategory: MemoryCategory = input.category ?? existing.category;
        const nextImportance = input.importance ?? existing.importance;
        const nextSource: MemorySource = input.source ?? existing.source;
        const nextRole: AgentRole = input.role ?? existing.role;
        const nextTags =
          input.tags !== undefined
            ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)))
            : existing.tags;
        const nextAliases =
          input.aliases !== undefined
            ? Array.from(new Set(input.aliases.map((a) => a.trim()).filter(Boolean)))
            : (existing.aliases ?? []);
        const nextRelated =
          input.related_ids !== undefined
            ? Array.from(
                new Set(
                  input.related_ids
                    .map((r) => r.trim())
                    .filter((r) => Boolean(r) && r !== existing.id),
                ),
              )
            : (existing.related_ids ?? []);
        const nextArchived = input.archived ?? existing.archived;

        const updatedFm: Record<string, unknown> = {
          ...parsed.frontmatter,
          id: existing.id,
          kind: 'memory',
          category: nextCategory,
          importance: nextImportance,
          source: nextSource,
          role: nextRole,
          tags: nextTags,
          archived: nextArchived,
          last_accessed: now,
        };
        if (nextAliases.length > 0) {
          updatedFm.aliases = nextAliases;
        } else {
          delete updatedFm.aliases;
        }
        if (nextRelated.length > 0) {
          updatedFm.related_ids = nextRelated;
        } else {
          delete updatedFm.related_ids;
        }

        const targetPath =
          nextCategory === existing.category
            ? existing.file_path
            : path.join(
                this.sync.vaultPath,
                'memories',
                nextCategory,
                `${existing.id}-${slugify(nextContent)}.md`,
              );

        atomicWriteFile(targetPath, serializeMarkdownDoc(updatedFm, nextContent));
        if (targetPath !== existing.file_path && fs.existsSync(existing.file_path)) {
          fs.rmSync(existing.file_path, { force: true });
        }
        this.sync.ensureSynced();
        return { stored: true, id: existing.id, updated: true, archived: nextArchived };
      }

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
      const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
      const aliases = Array.from(new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean)));
      const relatedIds = Array.from(
        new Set((input.related_ids ?? []).map((r) => r.trim()).filter(Boolean)),
      );

      // Novelty dedup against FTS5 candidates (and fallback scan in same category)
      const ftsCandidates = this.sync.db
        .searchMemories(content, 10, { category, includeArchived: false })
        .map((r) => r.record);
      const candidates =
        ftsCandidates.length > 0
          ? ftsCandidates
          : this.sync.db.getAllMemories({ category, includeArchived: false }).slice(0, 25);

      for (const candidate of candidates) {
        if (
          textSimilarity(content, candidate.content) >= NOVELTY_THRESHOLD &&
          !hasCriticalTokenConflict(content, candidate.content)
        ) {
          const mergedTags = Array.from(new Set([...candidate.tags, ...tags]));
          const mergedAliases = Array.from(new Set([...(candidate.aliases ?? []), ...aliases]));
          const mergedRelated = Array.from(
            new Set([...(candidate.related_ids ?? []), ...relatedIds].filter((rid) => rid !== candidate.id)),
          );
          const metadataChanged =
            mergedTags.length !== candidate.tags.length ||
            mergedAliases.length !== (candidate.aliases ?? []).length ||
            mergedRelated.length !== (candidate.related_ids ?? []).length;

          if (this.gitFriendly && !metadataChanged) {
            this.sync.db.bumpMemoryRuntimeStats({
              memoryId: candidate.id,
              usageDelta: 1,
              lastAccessed: now,
            });
          } else {
            const raw = fs.readFileSync(candidate.file_path, 'utf8');
            const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);
            const updatedFm: Record<string, unknown> = {
              ...parsed.frontmatter,
              usage_count: this.gitFriendly ? candidate.usage_count : candidate.usage_count + 1,
              last_accessed: this.gitFriendly ? candidate.last_accessed : now,
              tags: mergedTags,
            };
            if (mergedAliases.length > 0) updatedFm.aliases = mergedAliases;
            if (mergedRelated.length > 0) updatedFm.related_ids = mergedRelated;

            atomicWriteFile(candidate.file_path, serializeMarkdownDoc(updatedFm, parsed.body));
            if (this.gitFriendly) {
              this.sync.db.bumpMemoryRuntimeStats({
                memoryId: candidate.id,
                usageDelta: 1,
                lastAccessed: now,
              });
            }
            this.sync.ensureSynced();
          }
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

      const frontmatter: Record<string, unknown> = {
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
      if (aliases.length > 0) frontmatter.aliases = aliases;
      if (relatedIds.length > 0) frontmatter.related_ids = relatedIds.filter((rid) => rid !== id);

      atomicWriteFile(filePath, serializeMarkdownDoc(frontmatter, content));
      this.sync.ensureSynced();

      return { stored: true, id };
    });
  }

  /**
   * Pure read: never modifies Markdown files on disk.
   */
  async query(input: MemoryQueryInput): Promise<MemoryQueryResult> {
    this.sync.ensureSyncedRead();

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

    // SQLite FTS5 bm25() returns negative scores where more negative = stronger match.
    // Normalize monotonically relative to the strongest hit in this query.
    let maxAbsBm25 = 0;
    for (const val of bm25ById.values()) {
      if (val < 0 && Math.abs(val) > maxAbsBm25) {
        maxAbsBm25 = Math.abs(val);
      }
    }

    const directRelById = new Map<string, number>();
    for (const hit of ftsHits) {
      const m = hit.record;
      const bm25Norm = hit.bm25 < 0 && maxAbsBm25 > 0 ? Math.abs(hit.bm25) / maxAbsBm25 : 0;
      const sim = textSimilarity(
        input.query,
        `${m.content} ${m.tags.join(' ')} ${(m.aliases ?? []).join(' ')}`,
      );
      directRelById.set(m.id, Math.min(1, bm25Norm > 0 ? 0.7 * bm25Norm + 0.3 * sim : sim));
    }

    // Optional local semantic search (opt-in, default OFF) fused via RRF
    const semanticCosById = new Map<string, number>();
    let rrfById = new Map<string, number>();
    let semanticHits: Array<{ record: MemoryRecord; cosine: number }> = [];
    if (this.semanticProvider) {
      const allActive = this.sync.db.getAllMemories({ includeArchived });
      semanticHits = await searchMemoriesSemantic(
        this.sync.db,
        this.semanticProvider,
        input.query,
        allActive,
        Math.max(limit * 4, 30),
      );
      for (const sh of semanticHits) {
        semanticCosById.set(sh.record.id, sh.cosine);
      }
      if (semanticHits.length > 0) {
        rrfById = computeRrfScores(
          ftsHits.map((h) => h.record.id),
          semanticHits.map((h) => h.record.id),
        );
      }
    }

    // 1-hop concept graph expansion via related_ids (forward + reverse links)
    const graphRelById = new Map<string, number>();
    const poolById = new Map<string, MemoryRecord>();
    const seedIds: string[] = [];
    if (ftsHits.length > 0 || semanticHits.length > 0) {
      for (const hit of ftsHits) {
        poolById.set(hit.record.id, hit.record);
        seedIds.push(hit.record.id);
      }
      for (const sh of semanticHits) {
        if (!poolById.has(sh.record.id)) {
          poolById.set(sh.record.id, sh.record);
          seedIds.push(sh.record.id);
        }
      }
      const neighbors = this.sync.db.getOneHopRelatedMemories(seedIds, { includeArchived });
      for (const { record: neighbor, viaId } of neighbors) {
        if (poolById.has(neighbor.id)) continue;
        const parentRel =
          directRelById.get(viaId) ?? semanticCosById.get(viaId) ?? 0.5;
        const damped = Number((0.55 * parentRel).toFixed(6));
        const prev = graphRelById.get(neighbor.id) ?? 0;
        if (damped > prev) {
          graphRelById.set(neighbor.id, damped);
        }
        poolById.set(neighbor.id, neighbor);
      }
    } else {
      for (const m of this.sync.db.getAllMemories({ includeArchived }).slice(0, 50)) {
        poolById.set(m.id, m);
      }
    }

    const pool: MemoryRecord[] = Array.from(poolById.values());

    // Role filtering
    const roleFiltered = pool.filter((m) => {
      if (!input.agent_role) return true;
      if (input.include_other_roles) return true;
      return m.role === input.agent_role || m.role === 'general';
    });

    const conflictCounts = this.conflicts.getActiveConflictCounts(roleFiltered.map((m) => m.id));
    const runtimeStats = this.sync.db.getAllMemoryRuntimeStats();
    const nowMs = Date.now();

    const scored = roleFiltered.map((m) => {
      const rt = runtimeStats.get(m.id);
      const effectiveUsage = m.usage_count + (rt?.usage_delta ?? 0);
      const effectiveHelpful = m.helpful_count + (rt?.helpful_delta ?? 0);
      const effectiveUnhelpful = m.unhelpful_count + (rt?.unhelpful_delta ?? 0);
      const effectiveLastAccessed =
        rt?.last_accessed && rt.last_accessed > m.last_accessed ? rt.last_accessed : m.last_accessed;

      const directRel = directRelById.get(m.id);
      const semCos = semanticCosById.get(m.id);
      const rrfScore = rrfById.get(m.id);
      const graphRel = graphRelById.get(m.id) ?? 0;
      const fallbackSim =
        directRel === undefined && semCos === undefined
          ? textSimilarity(
              input.query,
              `${m.content} ${m.tags.join(' ')} ${(m.aliases ?? []).join(' ')}`,
            )
          : 0;
      let textRelevance: number;
      if (rrfScore !== undefined) {
        const directOrSem = Math.max(directRel ?? 0, semCos ?? 0);
        textRelevance = Math.min(1, 0.55 * rrfScore + 0.45 * directOrSem);
      } else {
        textRelevance = Math.min(
          1,
          directRel !== undefined ? directRel : Math.max(graphRel, fallbackSim),
        );
      }

      const confidence = computeConfidence({
        usageCount: effectiveUsage,
        activeConflictCount: conflictCounts.get(m.id) ?? 0,
        source: m.source,
        createdAt: m.created_at,
        nowMs,
      });

      const score = computeCompositeScore({
        textRelevance,
        lastAccessed: effectiveLastAccessed,
        importance: m.importance,
        tags: m.tags,
        taskType,
        usageCount: effectiveUsage,
        helpfulCount: effectiveHelpful,
        unhelpfulCount: effectiveUnhelpful,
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
        aliases: c.record.aliases ?? [],
        related_ids: c.record.related_ids ?? [],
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
      aliases: item.aliases,
      related_ids: item.related_ids,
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

        if (this.gitFriendly) {
          this.sync.db.bumpMemoryRuntimeStats({
            memoryId: existing.id,
            usageDelta: 1,
            helpfulDelta: item.helpful ? 1 : 0,
            unhelpfulDelta: item.helpful ? 0 : 1,
            lastAccessed: now,
          });
          updated.push(existing.id);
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

      if (updated.length > 0 && !this.gitFriendly) {
        this.sync.ensureSynced();
      }
      return { updated, missing };
    });
  }
}
