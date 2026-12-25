import type { StrategyDomain } from '../types.js';
import { SimService } from '../sim/sim-service.js';
import { VaultSync } from '../vault/sync.js';
import { MemoryService } from './memory-service.js';
import { hasCriticalTokenConflict, textSimilarity } from './scoring.js';
import { StrategyService } from './strategy-service.js';

export interface ConsolidationOptions {
  apply?: boolean;
  max_age_days?: number;
  min_importance?: number;
  promote_sim?: boolean;
  link_similar?: boolean;
  nowMs?: number;
}

export interface ArchiveCandidate {
  id: string;
  category: string;
  age_days: number;
  importance: number;
  reason: string;
  preview: string;
}

export interface LinkSuggestion {
  from_id: string;
  to_id: string;
  similarity: number;
}

export interface SimPromotionCandidate {
  run_id: string;
  problem_id: string;
  problem_name: string;
  domain: StrategyDomain;
  pattern: string;
  evidence: string;
}

export interface ConsolidationReport {
  dry_run: boolean;
  archive_candidates: ArchiveCandidate[];
  archived_ids: string[];
  link_suggestions: LinkSuggestion[];
  linked_pairs: Array<[string, string]>;
  sim_promotions: SimPromotionCandidate[];
  promoted_strategy_ids: string[];
}

function mapSimDomainToStrategyDomain(domain: string): StrategyDomain {
  const lower = domain.toLowerCase();
  if (lower.includes('debug')) return 'debugging';
  if (lower.includes('plan')) return 'planning';
  if (lower.includes('prompt')) return 'prompting';
  if (lower.includes('cod') || lower.includes('eng') || lower.includes('swe')) return 'coding';
  return 'general';
}

export class ConsolidationService {
  constructor(
    private readonly sync: VaultSync,
    private readonly memories: MemoryService,
    private readonly strategies: StrategyService,
    private readonly sim: SimService,
  ) {}

  async run(options: ConsolidationOptions = {}): Promise<ConsolidationReport> {
    this.sync.ensureLayout();
    this.sync.ensureSynced();

    const apply = options.apply ?? false;
    const maxAgeDays = options.max_age_days ?? 90;
    const minImportance = options.min_importance ?? 0.55;
    const promoteSim = options.promote_sim !== false;
    const linkSimilar = options.link_similar !== false;
    const nowMs = options.nowMs ?? Date.now();

    const activeMemories = this.sync.db.getAllMemories({ includeArchived: false });
    const runtimeStats = this.sync.db.getAllMemoryRuntimeStats();

    // 1. Stale low-value memory archive sweep
    const archiveCandidates: ArchiveCandidate[] = [];
    for (const m of activeMemories) {
      const rt = runtimeStats.get(m.id);
      const effectiveLastAccessed =
        rt?.last_accessed && rt.last_accessed > m.last_accessed ? rt.last_accessed : m.last_accessed;
      const effectiveHelpful = m.helpful_count + (rt?.helpful_delta ?? 0);
      const effectiveUnhelpful = m.unhelpful_count + (rt?.unhelpful_delta ?? 0);

      const accessedMs = new Date(effectiveLastAccessed).getTime();
      const ageDays = Math.max(
        0,
        (nowMs - (Number.isFinite(accessedMs) ? accessedMs : nowMs)) / 86_400_000,
      );

      const staleLowImportance =
        ageDays >= maxAgeDays && m.importance < minImportance && effectiveHelpful === 0;
      const netUnhelpful =
        effectiveUnhelpful >= 3 && effectiveUnhelpful > effectiveHelpful * 2;

      if (staleLowImportance || netUnhelpful) {
        archiveCandidates.push({
          id: m.id,
          category: m.category,
          age_days: Math.round(ageDays),
          importance: m.importance,
          reason: netUnhelpful
            ? `net_unhelpful (${effectiveUnhelpful} unhelpful vs ${effectiveHelpful} helpful)`
            : `stale_low_importance (${Math.round(ageDays)}d old, importance=${m.importance})`,
          preview: m.content.replace(/\s+/g, ' ').slice(0, 90),
        });
      }
    }

    const archivedIds: string[] = [];
    if (apply) {
      for (const c of archiveCandidates) {
        await this.memories.store({ archive_id: c.id, archived: true });
        archivedIds.push(c.id);
      }
    }

    // 2. Discover unlinked conceptually similar memories in the same category (1-hop enrichment)
    const remaining = activeMemories.filter((m) => !archivedIds.includes(m.id));
    const linkSuggestions: LinkSuggestion[] = [];
    const linkedPairs: Array<[string, string]> = [];

    if (linkSimilar) {
      const seenPairs = new Set<string>();
      // Build an O(N) inverted index over tags + distinctive content tokens so
      // Sleep Cycle scales linearly even on 3,000+ memory vaults without FTS5 OR blowups.
      const buckets = new Map<string, typeof remaining>();
      const tokenizeForIndex = (m: (typeof remaining)[number]): string[] => {
        const tokens = new Set<string>();
        for (const t of m.tags) {
          const clean = t.trim().toLowerCase();
          if (clean.length >= 2) tokens.add(`tag:${clean}`);
        }
        const words = m.content.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [];
        for (const w of words.slice(0, 12)) {
          tokens.add(`w:${w}`);
        }
        return Array.from(tokens);
      };

      const tokensById = new Map<string, string[]>();
      for (const m of remaining) {
        const toks = tokenizeForIndex(m);
        tokensById.set(m.id, toks);
        for (const tok of toks) {
          const list = buckets.get(tok);
          if (list) list.push(m);
          else buckets.set(tok, [m]);
        }
      }

      const maxBucketSize = Math.max(40, Math.floor(remaining.length * 0.15));
      for (const a of remaining) {
        if (linkSuggestions.length >= 200) break;
        const toks = tokensById.get(a.id) ?? [];
        const overlapCounts = new Map<string, { rec: (typeof remaining)[number]; hits: number }>();

        for (const tok of toks) {
          const list = buckets.get(tok);
          if (!list || list.length <= 1 || list.length > maxBucketSize) continue;
          for (const b of list) {
            if (b.id === a.id || b.category !== a.category) continue;
            const prev = overlapCounts.get(b.id);
            if (prev) prev.hits++;
            else overlapCounts.set(b.id, { rec: b, hits: 1 });
          }
        }

        // Only evaluate top-8 highest token-overlap neighbors per memory
        const topNeighbors = Array.from(overlapCounts.values())
          .sort((x, y) => y.hits - x.hits)
          .slice(0, 8);

        for (const { rec: b } of topNeighbors) {
          if (a.related_ids.includes(b.id) || b.related_ids.includes(a.id)) continue;

          const pairKey = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
          if (seenPairs.has(pairKey)) continue;

          const simScore = textSimilarity(
            `${a.content} ${a.tags.join(' ')}`,
            `${b.content} ${b.tags.join(' ')}`,
          );
          if (simScore >= 0.45 && simScore < 0.85 && !hasCriticalTokenConflict(a.content, b.content)) {
            seenPairs.add(pairKey);
            linkSuggestions.push({
              from_id: a.id,
              to_id: b.id,
              similarity: Number(simScore.toFixed(3)),
            });
          }
        }
      }

      if (apply) {
        for (const s of linkSuggestions.slice(0, 25)) {
          const recA = this.sync.db.getMemoryById(s.from_id);
          const recB = this.sync.db.getMemoryById(s.to_id);
          if (!recA || !recB) continue;
          await this.memories.store({
            id: recA.id,
            related_ids: Array.from(new Set([...recA.related_ids, recB.id])),
          });
          await this.memories.store({
            id: recB.id,
            related_ids: Array.from(new Set([...recB.related_ids, recA.id])),
          });
          linkedPairs.push([recA.id, recB.id]);
        }
      }
    }

    // 3. Promote proven SIM accepted fixes into durable Strategies
    const simPromotions: SimPromotionCandidate[] = [];
    const promotedStrategyIds: string[] = [];

    if (promoteSim) {
      const existingStrategies = this.sync.db.getAllStrategies();
      const runs = this.sim.listRuns();
      const seenPatterns: string[] = existingStrategies.map((s) => s.pattern);

      for (const run of runs) {
        const problems = this.sync.db.getSimProblems(run.id, false);
        for (const prob of problems) {
          const acceptedClean = prob.attempts.filter(
            (a) =>
              a.status === 'completed' &&
              a.accepted &&
              (a.regressed?.length ?? 0) === 0 &&
              (a.fixed.length > 0 || a.passed > 0),
          );
          if (acceptedClean.length === 0) continue;

          // Promote if problem is resolved OR has >= 2 clean accepted wins
          if (prob.status !== 'resolved' && acceptedClean.length < 2) continue;

          const best = acceptedClean[acceptedClean.length - 1]!;
          const pattern = `When encountering "${prob.name}": ${best.what}`;
          const alreadyExists = seenPatterns.some((p) => textSimilarity(p, pattern) >= 0.8);
          if (alreadyExists) continue;

          seenPatterns.push(pattern);
          const candidate: SimPromotionCandidate = {
            run_id: run.id,
            problem_id: prob.id,
            problem_name: prob.name,
            domain: mapSimDomainToStrategyDomain(run.domain),
            pattern,
            evidence: `Promoted from SIM ${run.id}:${prob.id} (${run.policy_model}, passed ${best.passed}/${best.total}, fixed: ${best.fixed.join(', ') || 'verified'})`,
          };
          simPromotions.push(candidate);

          if (apply) {
            const strat = await this.strategies.record({
              pattern: candidate.pattern,
              evidence: candidate.evidence,
              domain: candidate.domain,
              effective: true,
            });
            promotedStrategyIds.push(strat.id);
          }
        }
      }
    }

    return {
      dry_run: !apply,
      archive_candidates: archiveCandidates,
      archived_ids: archivedIds,
      link_suggestions: linkSuggestions,
      linked_pairs: linkedPairs,
      sim_promotions: simPromotions,
      promoted_strategy_ids: promotedStrategyIds,
    };
  }
}

export function formatConsolidationReport(report: ConsolidationReport): string {
  const lines = [
    `evo-engram sleep (${report.dry_run ? 'dry-run preview — pass --apply to commit' : 'APPLIED'}):`,
    `  Archive candidates: ${report.archive_candidates.length} (archived: ${report.archived_ids.length})`,
    `  Concept graph links: ${report.link_suggestions.length} suggested (linked: ${report.linked_pairs.length})`,
    `  SIM -> Strategy promotions: ${report.sim_promotions.length} found (promoted: ${report.promoted_strategy_ids.length})`,
  ];
  for (const c of report.archive_candidates.slice(0, 5)) {
    lines.push(`    [archive] ${c.id} (${c.reason}): ${c.preview}`);
  }
  for (const p of report.sim_promotions.slice(0, 5)) {
    lines.push(`    [promote] ${p.run_id}:${p.problem_id} -> ${p.pattern}`);
  }
  return `${lines.join('\n')}\n`;
}
