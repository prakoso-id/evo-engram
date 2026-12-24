import fs from 'node:fs';
import path from 'node:path';
import type { ServerMode } from '../types.js';
import { atomicWriteFile } from '../vault/markdown.js';

export type RulesTarget = 'agents' | 'claude' | 'cursor';

const RULES_START = '<!-- evo-engram:rules-start -->';
const RULES_END = '<!-- evo-engram:rules-end -->';

const TARGET_FILES: Record<RulesTarget, string> = {
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  cursor: '.cursorrules',
};

export function renderAgentRulesBlock(mode: ServerMode): string {
  const lines: string[] = [
    RULES_START,
    mode === 'full'
      ? '## Persistent Memory & Self-Improvement (`evo-engram` MCP)'
      : '## Persistent Cognitive Memory (`evo-engram` MCP)',
    '- **Session start:** Call `memory_query` with 2-4 conceptual keywords/synonyms for the current task (e.g., `"login auth oauth session"`) before proposing changes or answering recurring questions.',
    '- **When storing memories (`memory_store`):** Always include conceptual `tags` and `aliases` (synonyms or alternate terms a future search might use), and pass `related_ids` to link closely related notes into the 1-hop concept graph.',
    '- **Reinforce & reconcile:** Use `memory_feedback` when retrieved memories help or mislead, `strategy_record` for repeatable lessons, and `conflict_manage` when two stored facts contradict each other.',
  ];

  if (mode === 'full') {
    lines.push(
      '- **When debugging or iterating on a codebase/workflow (SIM / CRSI):**',
      '  1. Call `sim_get_context` for any active SIM run before editing.',
      '  2. Call `sim_record_prediction` *before* running tests/evals (cite an existing `problem_id` or open a new `root_cause`; merge if `similar_problems` flags a near-duplicate).',
      '  3. Run verification/tests, then call `sim_record_outcome` with observed `fixed`, `missed`, `regressed`, `passed/total`, and `accepted`.',
      '  4. Never repeat a direction flagged with `ANTI-THRASHING WARNING` without fundamentally revising the root cause.',
      '  5. Refresh `EVOLUTION.md` via `sim_report` after SIM milestones or cross-agent handoffs (`sim_carry_over`).',
    );
  }

  lines.push(RULES_END);
  return lines.join('\n');
}

function patchRulesSection(existing: string, block: string): string {
  const startIdx = existing.indexOf(RULES_START);
  const endIdx = startIdx !== -1 ? existing.indexOf(RULES_END, startIdx + RULES_START.length) : -1;

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + RULES_END.length).trimStart();
    const parts = [before, block, after].filter((p) => p.length > 0);
    return `${parts.join('\n\n')}\n`;
  }

  const trimmed = existing.trimEnd();
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function initAgentRules(options: {
  dir: string;
  targets: RulesTarget[];
  mode: ServerMode;
}): { updatedFiles: string[] } {
  const baseDir = path.resolve(options.dir);
  fs.mkdirSync(baseDir, { recursive: true });
  const block = renderAgentRulesBlock(options.mode);
  const uniqueTargets = Array.from(new Set(options.targets));
  const updatedFiles: string[] = [];

  for (const target of uniqueTargets) {
    const filePath = path.join(baseDir, TARGET_FILES[target]);
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const next = patchRulesSection(existing, block);
    atomicWriteFile(filePath, next);
    updatedFiles.push(filePath);
  }

  return { updatedFiles };
}
