import fs from 'node:fs';
import path from 'node:path';
import type { StrategyDomain, StrategyRecord } from '../types.js';
import { withVaultLock } from '../vault/lock.js';
import {
  atomicWriteFile,
  parseMarkdownDoc,
  serializeMarkdownDoc,
  shortId,
  slugify,
} from '../vault/markdown.js';
import { VaultSync } from '../vault/sync.js';
import { textSimilarity } from './scoring.js';

const EMA_ALPHA = 0.2;

export interface StrategyRecordInput {
  id?: string;
  pattern?: string;
  evidence?: string;
  domain?: StrategyDomain;
  effective?: boolean;
}

function renderStrategyBody(pattern: string, evidence: string): string {
  return `## Pattern\n${pattern.trim()}\n\n## Evidence\n${evidence.trim() || 'Recorded via MCP.'}`;
}

export class StrategyService {
  constructor(private readonly sync: VaultSync) {}

  async record(input: StrategyRecordInput): Promise<StrategyRecord> {
    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const now = new Date().toISOString();

      // Update existing strategy via EMA
      if (input.id) {
        const existing = this.sync.db.getStrategyById(input.id);
        if (!existing) {
          throw new Error(`Strategy not found: ${input.id}`);
        }

        const parsed = parseMarkdownDoc<Record<string, unknown>>(
          fs.readFileSync(existing.file_path, 'utf8'),
        );

        let effectiveness = existing.effectiveness;
        let usageCount = existing.usage_count;
        if (typeof input.effective === 'boolean') {
          const outcome = input.effective ? 1.0 : 0.0;
          effectiveness = Number(((1 - EMA_ALPHA) * effectiveness + EMA_ALPHA * outcome).toFixed(6));
          usageCount += 1;
        }

        const pattern = input.pattern?.trim() || existing.pattern;
        const evidence = input.evidence?.trim()
          ? `${existing.evidence}\n- ${input.evidence.trim()}`.trim()
          : existing.evidence;

        const frontmatter = {
          ...parsed.frontmatter,
          id: existing.id,
          kind: 'strategy',
          domain: input.domain ?? existing.domain,
          effectiveness,
          usage_count: usageCount,
          created_at: existing.created_at,
          last_validated: now,
        };

        const body = renderStrategyBody(pattern, evidence);
        atomicWriteFile(existing.file_path, serializeMarkdownDoc(frontmatter, body));
        this.sync.ensureSynced();

        return this.sync.db.getStrategyById(existing.id)!;
      }

      // Create new strategy
      const pattern = input.pattern?.trim();
      if (!pattern) {
        throw new Error('pattern is required when creating a new strategy');
      }

      const id = shortId('str');
      const domain: StrategyDomain = input.domain ?? 'general';
      const evidence = input.evidence?.trim() ?? '';
      const filePath = path.join(
        this.sync.vaultPath,
        'strategies',
        `${id}-${slugify(pattern)}.md`,
      );

      const initialEffectiveness =
        typeof input.effective === 'boolean'
          ? Number(((1 - EMA_ALPHA) * 0.5 + EMA_ALPHA * (input.effective ? 1.0 : 0.0)).toFixed(6))
          : 0.5;
      const initialUsageCount = typeof input.effective === 'boolean' ? 1 : 0;

      const frontmatter = {
        id,
        kind: 'strategy',
        domain,
        effectiveness: initialEffectiveness,
        usage_count: initialUsageCount,
        created_at: now,
        last_validated: now,
      };

      atomicWriteFile(filePath, serializeMarkdownDoc(frontmatter, renderStrategyBody(pattern, evidence)));
      this.sync.ensureSynced();

      return this.sync.db.getStrategyById(id)!;
    });
  }

  search(query: string, limit = 5, domain?: string): Array<StrategyRecord & { score: number }> {
    const ftsHits = this.sync.db.searchStrategies(query, limit * 3);
    const all = ftsHits.length > 0 ? ftsHits : this.sync.db.getAllStrategies().map((r) => ({ record: r, bm25: 0 }));

    let maxAbsBm25 = 0;
    for (const entry of all) {
      if (entry.bm25 < 0 && Math.abs(entry.bm25) > maxAbsBm25) {
        maxAbsBm25 = Math.abs(entry.bm25);
      }
    }

    const ranked = all
      .filter((entry) => !domain || entry.record.domain === domain || entry.record.domain === 'general')
      .map((entry) => {
        const bm25Norm =
          entry.bm25 < 0 && maxAbsBm25 > 0 ? Math.abs(entry.bm25) / maxAbsBm25 : 0;
        const sim = textSimilarity(query, `${entry.record.pattern} ${entry.record.evidence}`);
        const textRelevance = bm25Norm > 0 ? 0.7 * bm25Norm + 0.3 * sim : sim;
        const score = 0.6 * textRelevance + 0.4 * entry.record.effectiveness;
        return { ...entry.record, score };
      });

    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, limit);
  }
}
