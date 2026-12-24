/**
 * Verbatim 8 Self-Improvement Memory (SIM) Guidance Rules from
 * Appendix D.2 of "Self-Improvement Memory Enables Continual Recursive
 * Self-Improvement" (arXiv:2611.18856v2).
 */
export const APPENDIX_D2_RULES: readonly string[] = [
  'Treat entries as prior experience, with flexibility to choose a different edit.',
  'Check the domain, benchmark, and model behind each entry.',
  'Start with an existing diagnosis when it explains the current failure.',
  'Reuse the rationale and reassess the edit after a benchmark or model change.',
  'Revise, replace, or override a harness modification when new evidence warrants it.',
  'Revisit a tested direction only when new evidence justifies it.',
  'Create a new problem entry when existing diagnoses do not explain the failure.',
  'Give task-specific evidence more weight in similar settings and less when both benchmark and model change.',
] as const;

export function formatGuidanceBlock(): string {
  const numbered = APPENDIX_D2_RULES.map((rule, i) => `${i + 1}. ${rule}`).join('\n');
  return `## Self-Improvement Memory (SIM) Guidance Rules\n${numbered}`;
}

export function buildProposerPrompt(contextMarkdown: string, runId: string): string {
  return [
    `You are the **Proposer** in a Continual Recursive Self-Improvement (CRSI) loop for run \`${runId}\`.`,
    '',
    'Follow the SIM guidance rules below to inspect current failures, decide whether they match an existing root cause or require a new one, and propose focused harness/workflow edits.',
    '',
    '**Required Workflow:**',
    '1. Review the SIM history below, checking provenance (domain, benchmark, policy model) and any ANTI-THRASHING warnings.',
    '2. Before running tests/evaluation, call `sim_record_prediction` with your chosen `problem_id` (or new `root_cause`), `what` (edit + rationale), `files`, and `predicted` task IDs expected to be fixed.',
    '3. If `sim_record_prediction` returns `similar_problems`, review whether to merge duplicates via `sim_merge_problems`.',
    '4. Apply the edit and evaluate on the evolve set (never leak held-out evaluation feedback into SIM).',
    '',
    contextMarkdown,
  ].join('\n');
}

export function buildSelectorPrompt(contextMarkdown: string, runId: string): string {
  return [
    `You are the **Selector** in a Continual Recursive Self-Improvement (CRSI) loop for run \`${runId}\`.`,
    '',
    'Screen and evaluate candidate edits by weighing measured score gain, simplicity, provenance transferability, and regression risk against prior SIM evidence.',
    '',
    '**Required Workflow:**',
    '1. Compare each candidate\'s observed `fixed`, `missed`, `regressed`, and `passed/total` against its pre-evaluation `predicted` tasks.',
    '2. Call `sim_record_outcome` for each evaluated attempt (`accepted: true` for the selected edit, `accepted: false` for rejected candidates) so SIM preserves calibration and prevents revisiting dead ends.',
    '3. Keep the current harness unchanged if no candidate improves without unacceptable regression.',
    '',
    contextMarkdown,
  ].join('\n');
}
