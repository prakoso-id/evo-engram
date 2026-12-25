import type { SimAttemptRecord, SimProblemRecord, SimRunRecord } from '../types.js';
import { estimateTokens } from '../memory/scoring.js';
import { formatGuidanceBlock } from './guidance.js';
import { SimService } from './sim-service.js';

export type SimContextMode = 'full' | 'problem_only' | 'none';

export interface SimContextInput {
  run_id: string;
  mode?: SimContextMode;
  max_tokens?: number;
  include_rejected?: boolean;
}

export interface SimContextResult {
  context: string;
  mode: SimContextMode;
  estimated_tokens: number;
  compressed: boolean;
  problem_count: number;
  thrashing_problems: string[];
}

function getReverseAliases(aliases: Record<string, string>): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [alias, target] of Object.entries(aliases)) {
    const list = map.get(target) ?? [];
    list.push(alias);
    map.set(target, list);
  }
  return map;
}

function priorityScore(problem: SimProblemRecord, run: SimRunRecord): number {
  let score = 0;
  if (problem.status === 'thrashing') score += 100;
  else if (problem.status === 'active') score += 50;

  const completed = problem.attempts.filter((a) => a.status === 'completed');
  const latest = completed[completed.length - 1];
  if (latest) {
    if (latest.policy_model === run.policy_model && latest.benchmark === run.benchmark) {
      score += 30;
    } else if (latest.domain === run.domain) {
      score += 15;
    }
    score += Math.min(20, latest.round);
  } else {
    score += Math.min(20, problem.opened_round);
  }
  return score;
}

function formatAttemptFull(a: SimAttemptRecord): string {
  const tag = a.accepted ? '[accepted]' : '[rejected]';
  const files = a.files.length > 0 ? a.files.join(', ') : 'none';
  const predicted = a.predicted.length > 0 ? a.predicted.join(', ') : 'none';
  const fixed = a.fixed.length > 0 ? a.fixed.join(', ') : 'none';
  const missed = a.missed.length > 0 ? a.missed.join(', ') : 'none';
  const regressed = a.regressed.length > 0 ? ` | regressed: ${a.regressed.join(', ')}` : '';
  return `  - Round ${a.round} ${tag} (${a.domain}/${a.benchmark}/${a.policy_model}): ${a.what}\n    files: ${files} | predicted: [${predicted}] | fixed: [${fixed}] | missed: [${missed}]${regressed} | score: ${a.passed}/${a.total}`;
}

function formatAttemptCompact(a: SimAttemptRecord): string {
  const shortWhat = a.what.length > 75 ? `${a.what.slice(0, 72)}...` : a.what;
  return `  - R${a.round} (${a.policy_model}): ${shortWhat} [fixed:${a.fixed.length} missed:${a.missed.length} score:${a.passed}/${a.total}]`;
}

function renderProblemBlock(
  problem: SimProblemRecord,
  aliases: string[],
  mode: 'full' | 'compact' | 'problem_only',
  includeRejected: boolean,
): string {
  const aliasStr = aliases.length > 0 ? ` (aliases: ${aliases.join(', ')})` : '';
  const header = `### ${problem.id}: ${problem.name}${aliasStr} [${problem.status}, opened round ${problem.opened_round}]`;
  const lines: string[] = [header];

  if (problem.status === 'thrashing') {
    lines.push(
      '> **ANTI-THRASHING WARNING:** 3+ recent attempts in the current setting failed to improve without misses/regressions. Re-examine the root cause or choose a fundamentally different direction.',
    );
  }

  if (mode === 'problem_only') {
    return lines.join('\n');
  }

  const completed = problem.attempts.filter((a) => a.status === 'completed');
  const accepted = completed.filter((a) => a.accepted);
  const rejected = completed.filter((a) => !a.accepted);
  const visible = includeRejected ? completed : accepted;

  if (visible.length === 0) {
    lines.push(
      includeRejected ? '  - _No completed attempts yet._' : '  - _No completed accepted attempts yet._',
    );
  } else if (mode === 'full') {
    for (const a of visible) {
      lines.push(formatAttemptFull(a));
    }
  } else {
    const latestTwo = visible.slice(-2);
    if (visible.length > 2) {
      lines.push(`  - _(${visible.length - 2} earlier attempt(s) summarized)_`);
    }
    for (const a of latestTwo) {
      lines.push(formatAttemptCompact(a));
    }
  }

  if (!includeRejected && rejected.length > 0) {
    const briefDirs = rejected
      .slice(-2)
      .map((r) => `R${r.round}: "${r.what.replace(/\s+/g, ' ').trim().slice(0, 120)}"`)
      .join('; ');
    lines.push(`  - _Note: ${rejected.length} rejected direction(s) already tried (${briefDirs})._`);
  }

  return lines.join('\n');
}

function clampTextToMaxTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const maxChars = Math.max(16, maxTokens * 4);
  if (text.length <= maxChars) return text;
  const suffix = '\n...(truncated)';
  return `${text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`;
}

function selectPreamble(run: SimRunRecord, fullPreamble: string, maxTokens: number): { text: string; compact: boolean } {
  if (estimateTokens(fullPreamble) <= Math.floor(maxTokens * 0.7)) {
    return { text: fullPreamble, compact: false };
  }
  const compact = [
    `# SIM Context — Run \`${run.id}\` (${run.domain}/${run.benchmark}/${run.policy_model})`,
    '_Guidance: Apply Appendix D.2 SIM rules; check provenance & avoid thrashing._',
    '## Recorded Harness Problems',
  ].join('\n');
  return { text: compact, compact: true };
}

export function buildSimContext(sim: SimService, input: SimContextInput): SimContextResult {
  const mode: SimContextMode = input.mode ?? 'full';
  const maxTokens = input.max_tokens ?? 8000;
  const includeRejected = input.include_rejected ?? false;

  const { run, problems } = sim.getRun(input.run_id);
  const thrashingProblems = problems.filter((p) => p.status === 'thrashing').map((p) => p.id);

  const runHeaderLines: string[] = [
    `# SIM Context — Run \`${run.id}\``,
    `- **Setting:** domain=\`${run.domain}\`, benchmark=\`${run.benchmark}\`, policy_model=\`${run.policy_model}\``,
  ];
  if (run.carried_from) {
    runHeaderLines.push(
      `- **Carried From:** \`${run.carried_from.arm}\` (domain=\`${run.carried_from.domain}\`, benchmark=\`${run.carried_from.benchmark ?? 'unknown'}\`, model=\`${run.carried_from.policy_model ?? 'unknown'}\`)`,
    );
  }
  const runHeader = runHeaderLines.join('\n');

  if (mode === 'none') {
    const context = clampTextToMaxTokens(`${runHeader}\n\n_SIM disabled (mode: none)._`, maxTokens);
    return {
      context,
      mode,
      estimated_tokens: estimateTokens(context),
      compressed: false,
      problem_count: 0,
      thrashing_problems: [],
    };
  }

  const guidance = formatGuidanceBlock();
  const fullPreamble = `${runHeader}\n\n${guidance}\n\n## Recorded Harness Problems`;

  if (problems.length === 0) {
    const chosen = selectPreamble(run, fullPreamble, maxTokens);
    const context = clampTextToMaxTokens(
      `${chosen.text}\n\n_No problems recorded in this run yet._`,
      maxTokens,
    );
    return {
      context,
      mode,
      estimated_tokens: estimateTokens(context),
      compressed: chosen.compact,
      problem_count: 0,
      thrashing_problems: [],
    };
  }

  const reverseAliases = getReverseAliases(run.aliases);
  const chosenPreamble = selectPreamble(run, fullPreamble, maxTokens);
  let preamble = chosenPreamble.text;
  let compressed = chosenPreamble.compact;

  const initialRenderMode = mode === 'problem_only' ? 'problem_only' : 'full';
  const blocks = problems.map((p) => ({
    problem: p,
    priority: priorityScore(p, run),
    omitted: false,
    rendered: renderProblemBlock(
      p,
      reverseAliases.get(p.id) ?? [],
      initialRenderMode,
      mode === 'problem_only' ? false : includeRejected,
    ),
  }));

  const assemble = () => {
    const activeBlocks = blocks.filter((b) => !b.omitted).map((b) => b.rendered);
    const omittedCount = blocks.length - activeBlocks.length;
    const parts = [preamble];
    if (activeBlocks.length > 0) {
      parts.push(activeBlocks.join('\n\n'));
    }
    if (omittedCount > 0) {
      parts.push(`_(+${omittedCount} lower-priority problem(s) omitted to fit max_tokens=${maxTokens})_`);
    }
    return parts.join('\n\n');
  };

  let assembled = assemble();
  let tokens = estimateTokens(assembled);

  if (tokens > maxTokens) {
    const orderByLowestPriority = [...blocks].sort((a, b) => a.priority - b.priority);

    if (mode === 'full') {
      // Pass 1: downgrade full -> compact
      for (const item of orderByLowestPriority) {
        if (tokens <= maxTokens) break;
        const compactText = renderProblemBlock(
          item.problem,
          reverseAliases.get(item.problem.id) ?? [],
          'compact',
          includeRejected,
        );
        if (compactText.length < item.rendered.length) {
          item.rendered = compactText;
          compressed = true;
          assembled = assemble();
          tokens = estimateTokens(assembled);
        }
      }

      // Pass 2: downgrade compact -> problem_only (non-thrashing first, then thrashing if still needed)
      for (const allowThrashing of [false, true]) {
        for (const item of orderByLowestPriority) {
          if (tokens <= maxTokens) break;
          if (!allowThrashing && item.problem.status === 'thrashing') continue;
          const minText = renderProblemBlock(
            item.problem,
            reverseAliases.get(item.problem.id) ?? [],
            'problem_only',
            false,
          );
          if (minText.length < item.rendered.length) {
            item.rendered = minText;
            compressed = true;
            assembled = assemble();
            tokens = estimateTokens(assembled);
          }
        }
      }
    }

    // Pass 3: switch to compact preamble if needed, then omit lowest-priority blocks until under budget
    if (tokens > maxTokens && !chosenPreamble.compact) {
      preamble = selectPreamble(run, fullPreamble, Math.floor(maxTokens * 0.5)).text;
      compressed = true;
      assembled = assemble();
      tokens = estimateTokens(assembled);
    }

    for (const item of orderByLowestPriority) {
      if (tokens <= maxTokens) break;
      item.omitted = true;
      compressed = true;
      assembled = assemble();
      tokens = estimateTokens(assembled);
    }

    if (tokens > maxTokens) {
      assembled = clampTextToMaxTokens(assembled, maxTokens);
      tokens = estimateTokens(assembled);
      compressed = true;
    }
  }

  return {
    context: assembled,
    mode,
    estimated_tokens: tokens,
    compressed,
    problem_count: problems.length,
    thrashing_problems: thrashingProblems,
  };
}
