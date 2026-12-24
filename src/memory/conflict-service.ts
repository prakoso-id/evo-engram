import fs from 'node:fs';
import path from 'node:path';
import type { ConflictPerspective, ConflictRecord, ConflictStatus } from '../types.js';
import { withVaultLock } from '../vault/lock.js';
import {
  atomicWriteFile,
  parseMarkdownDoc,
  patchAutoSection,
  serializeMarkdownDoc,
  shortId,
  slugify,
} from '../vault/markdown.js';
import { VaultSync } from '../vault/sync.js';

export interface ConflictManageInput {
  action: 'create' | 'add_evidence' | 'resolve';
  conflict_id?: string;
  topic?: string;
  memory_id_a?: string;
  memory_id_b?: string;
  stance_a?: string;
  stance_b?: string;
  perspective_index?: number;
  confidence_boost?: number;
  resolution?: string;
}

function renderConflictAutoSection(
  conflict: { topic: string; status: ConflictStatus; resolution: string | null; perspectives: ConflictPerspective[] },
  conflictFilePath: string,
  sync: VaultSync,
): string {
  const lines: string[] = [
    `# Hypothesis: ${conflict.topic}`,
    '',
    `- **Status:** \`${conflict.status}\``,
  ];
  if (conflict.resolution) {
    lines.push(`- **Resolution:** ${conflict.resolution}`);
  }
  lines.push('');

  conflict.perspectives.forEach((p, idx) => {
    const mem = sync.db.getMemoryById(p.memory_id);
    const link = mem
      ? `[${p.memory_id}](${path.relative(path.dirname(conflictFilePath), mem.file_path).replace(/\\/g, '/')})`
      : `\`${p.memory_id}\``;
    lines.push(
      `- **Perspective ${idx}** (${link}): ${p.stance} (confidence: ${p.confidence.toFixed(2)}, evidence: ${p.evidence_count})`,
    );
  });

  return lines.join('\n');
}

function evaluateStatus(perspectives: ConflictPerspective[]): {
  status: ConflictStatus;
  resolution: string | null;
} {
  const dominant = perspectives.reduce((a, b) => (a.confidence >= b.confidence ? a : b));
  if (dominant.confidence >= 0.8 && dominant.evidence_count >= 3) {
    return {
      status: 'resolved',
      resolution: `Evidence supports: "${dominant.stance.slice(0, 120)}"`,
    };
  }
  if (dominant.confidence >= 0.7) {
    return { status: 'leaning', resolution: null };
  }
  return { status: 'open', resolution: null };
}

export class ConflictService {
  constructor(private readonly sync: VaultSync) {}

  async manage(input: ConflictManageInput): Promise<ConflictRecord> {
    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const now = new Date().toISOString();

      if (input.action === 'create') {
        const topic = input.topic?.trim();
        if (!topic || !input.memory_id_a || !input.memory_id_b) {
          throw new Error('create requires topic, memory_id_a, and memory_id_b');
        }
        if (input.memory_id_a === input.memory_id_b) {
          throw new Error('memory_id_a and memory_id_b must be distinct memories');
        }
        const memA = this.sync.db.getMemoryById(input.memory_id_a);
        const memB = this.sync.db.getMemoryById(input.memory_id_b);
        const stanceA = input.stance_a?.trim() || memA?.content.slice(0, 160) || input.memory_id_a;
        const stanceB = input.stance_b?.trim() || memB?.content.slice(0, 160) || input.memory_id_b;

        const id = shortId('hyp');
        const filePath = path.join(this.sync.vaultPath, 'conflicts', `${id}-${slugify(topic)}.md`);
        const perspectives: ConflictPerspective[] = [
          { memory_id: input.memory_id_a, stance: stanceA, confidence: 0.5, evidence_count: 1 },
          { memory_id: input.memory_id_b, stance: stanceB, confidence: 0.5, evidence_count: 1 },
        ];

        const frontmatter = {
          id,
          kind: 'hypothesis',
          topic,
          status: 'open' as ConflictStatus,
          resolution: null,
          created_at: now,
          updated_at: now,
          perspectives,
        };
        const autoContent = renderConflictAutoSection(frontmatter, filePath, this.sync);
        const body = patchAutoSection(null, autoContent);
        atomicWriteFile(filePath, serializeMarkdownDoc(frontmatter, body));
        this.sync.ensureSynced();

        return this.sync.db.getConflictById(id)!;
      }

      if (!input.conflict_id) {
        throw new Error(`${input.action} requires conflict_id`);
      }

      const existing = this.sync.db.getConflictById(input.conflict_id);
      if (!existing) {
        throw new Error(`Conflict not found: ${input.conflict_id}`);
      }

      const raw = fs.readFileSync(existing.file_path, 'utf8');
      const parsed = parseMarkdownDoc<Record<string, unknown>>(raw);
      const perspectives = existing.perspectives.map((p) => ({ ...p }));
      let status: ConflictStatus = existing.status;
      let resolution: string | null = existing.resolution;

      if (input.action === 'add_evidence') {
        if (existing.status === 'resolved') {
          throw new Error(`Conflict ${existing.id} is already resolved and cannot accept new evidence`);
        }
        const idx = input.perspective_index;
        if (idx === undefined || idx < 0 || idx >= perspectives.length) {
          throw new Error(`Invalid perspective_index: ${idx}`);
        }
        const boost = input.confidence_boost ?? 0.1;
        const target = perspectives[idx]!;
        target.evidence_count += 1;
        target.confidence = Number(Math.max(0, Math.min(1, target.confidence + boost)).toFixed(6));

        const next = evaluateStatus(perspectives);
        status = next.status;
        resolution = next.resolution;
      } else if (input.action === 'resolve') {
        status = 'resolved';
        resolution = input.resolution?.trim() || 'Resolved manually';
      }

      const frontmatter = {
        ...parsed.frontmatter,
        id: existing.id,
        kind: 'hypothesis',
        topic: existing.topic,
        status,
        resolution,
        created_at: existing.created_at,
        updated_at: now,
        perspectives,
      };
      const autoContent = renderConflictAutoSection(frontmatter, existing.file_path, this.sync);
      const body = patchAutoSection(parsed.body, autoContent);
      atomicWriteFile(existing.file_path, serializeMarkdownDoc(frontmatter, body));
      this.sync.ensureSynced();

      return this.sync.db.getConflictById(existing.id)!;
    });
  }

  getActiveConflictCounts(memoryIds: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (memoryIds.length === 0) return counts;

    const targetSet = new Set(memoryIds);
    const active = this.sync.db.getAllConflicts(true);
    for (const conflict of active) {
      for (const p of conflict.perspectives) {
        if (targetSet.has(p.memory_id)) {
          counts.set(p.memory_id, (counts.get(p.memory_id) ?? 0) + 1);
        }
      }
    }
    return counts;
  }

  findRelevantActive(query: string, memoryIds: string[]): ConflictRecord[] {
    const idSet = new Set(memoryIds);
    const matched = new Map<string, ConflictRecord>();

    for (const conflict of this.sync.db.getAllConflicts(true)) {
      if (conflict.perspectives.some((p) => idSet.has(p.memory_id))) {
        matched.set(conflict.id, conflict);
      }
    }
    for (const conflict of this.sync.db.searchConflicts(query, 10, true)) {
      matched.set(conflict.id, conflict);
    }

    return Array.from(matched.values());
  }
}
