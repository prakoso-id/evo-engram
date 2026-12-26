import fs from 'node:fs';
import path from 'node:path';
import type { ServerMode } from '../types.js';
import { atomicWriteFile } from '../vault/markdown.js';

export type RulesTarget =
  | 'agents'
  | 'claude'
  | 'cursor'
  | 'gemini'
  | 'windsurf'
  | 'copilot'
  | 'cline'
  | 'roo';

export const ALL_RULES_TARGETS: readonly RulesTarget[] = [
  'agents',
  'claude',
  'cursor',
  'gemini',
  'windsurf',
  'copilot',
  'cline',
  'roo',
];

const RULES_START = '<!-- evo-engram:rules-start -->';
const RULES_END = '<!-- evo-engram:rules-end -->';

const TARGET_FILES: Record<RulesTarget, string> = {
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  cursor: '.cursorrules',
  gemini: 'GEMINI.md',
  windsurf: '.windsurfrules',
  copilot: path.join('.github', 'copilot-instructions.md'),
  cline: '.clinerules',
  roo: '.roorules',
};

export function renderAgentRulesBlock(mode: ServerMode): string {
  const lines: string[] = [
    RULES_START,
    mode === 'full'
      ? '## Persistent Memory & Self-Improvement (`evo-engram` MCP — Auto-Save Mode)'
      : '## Persistent Cognitive Memory (`evo-engram` MCP — Auto-Save Mode)',
    '- **Session start:** Always call `memory_query` with 2-4 conceptual keywords/synonyms for the current task (e.g., `"login auth oauth session"`) before proposing changes or answering recurring questions.',
    '- **Proactive Auto-Save (do NOT wait to be asked):** Automatically call `memory_store` (or `strategy_record` for repeatable lessons) whenever the user states a durable preference or style rule, makes an architectural/tooling decision, corrects your behavior, or you solve a non-trivial bug/setup issue. Always attach conceptual `tags`, synonym `aliases`, and `related_ids` to link closely related notes into the 1-hop concept graph.',
    '- **Noise & Security Guardrails:** Do NOT store trivial chitchat or ephemeral one-off scratch notes. **NEVER store API keys, passwords, tokens, private keys, or `.env` secrets** in `evo-engram`.',
    '- **Reinforce & reconcile:** Use `memory_feedback` when retrieved memories help or mislead, `strategy_record` for repeatable workflows, and `conflict_manage` when two stored facts contradict each other.',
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

/**
 * Idempotently create or update an arbitrary Markdown/rules file with the
 * evo-engram auto-save discipline block, preserving all surrounding user text.
 */
export function patchRulesFile(filePath: string, mode: ServerMode): string {
  const resolved = path.resolve(filePath);
  const block = renderAgentRulesBlock(mode);
  const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
  const next = patchRulesSection(existing, block);
  atomicWriteFile(resolved, next);
  return resolved;
}

export function initAgentRules(options: {
  dir: string;
  targets: RulesTarget[];
  mode: ServerMode;
}): { updatedFiles: string[] } {
  const baseDir = path.resolve(options.dir);
  fs.mkdirSync(baseDir, { recursive: true });
  const uniqueTargets = Array.from(new Set(options.targets));
  const updatedFiles: string[] = [];

  for (const target of uniqueTargets) {
    const filePath = path.join(baseDir, TARGET_FILES[target]);
    updatedFiles.push(patchRulesFile(filePath, options.mode));
  }

  return { updatedFiles };
}
