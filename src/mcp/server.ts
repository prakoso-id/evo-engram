import fs from 'node:fs';
import path from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AgentRoleSchema,
  MemoryCategorySchema,
  MemorySourceSchema,
  type ServerMode,
  StrategyDomainSchema,
  TaskTypeSchema,
  safeIdSchema,
} from '../types.js';
import { VaultSync } from '../vault/sync.js';
import { LayeredVaultHub } from '../vault/layered.js';
import { ConflictService } from '../memory/conflict-service.js';
import { ConsolidationService } from '../memory/consolidation-service.js';
import { createSemanticProvider } from '../memory/semantic.js';
import { SimService } from '../sim/sim-service.js';
import { buildSimContext } from '../sim/sim-context.js';
import { buildProposerPrompt, buildSelectorPrompt } from '../sim/guidance.js';
import {
  exportSimJson,
  generateEvolutionReport,
  importSimJson,
  renderEvolutionReport,
} from '../sim/sim-report.js';

function jsonResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
  };
}

export function createEvoEngramServer(
  vaultPath: string,
  options?: {
    mode?: ServerMode;
    gitFriendly?: boolean;
    globalVaultPath?: string;
    semantic?: string;
  },
): {
  server: McpServer;
  close: () => void;
} {
  const mode: ServerMode = options?.mode ?? 'full';
  const semanticProvider = createSemanticProvider(options?.semantic);
  const hub = new LayeredVaultHub(vaultPath, {
    globalVaultPath: options?.globalVaultPath,
    memoryOptions: {
      gitFriendly: options?.gitFriendly,
      semanticProvider,
    },
  });
  const sync: VaultSync = hub.projectSync;
  const conflicts: ConflictService = hub.projectConflicts;
  const sim = new SimService(sync);
  const consolidator = new ConsolidationService(
    sync,
    hub.projectMemories,
    hub.projectStrategies,
    sim,
  );

  const server = new McpServer({
    name: 'evo-engram',
    version: '1.2.1',
  });

  // =========================================================================
  // TASK MEMORY TOOLS (6) — Always registered in both `general` and `full` modes
  // =========================================================================

  server.tool(
    'memory_store',
    'Create, update, or archive a durable Markdown memory note in the local vault and sync its SQLite FTS5 index. Pass `content` to create a new note (filtered when importance < 0.15 and deduplicated against near-identical notes), `id` to update an existing note in place, or `archive_id` to soft-archive/unarchive without deleting files. Use this for durable facts, user preferences, and technical decisions; use `strategy_record` instead for repeatable lessons and `sim_record_prediction` for iterative debugging attempts. Local disk write only; no external API calls.',
    {
      id: safeIdSchema(
        'Existing memory ID to update in place (mutually exclusive with archive_id; other provided fields overwrite stored metadata)',
      ).optional(),
      content: z
        .string()
        .min(1)
        .describe('Markdown body text to store (required when creating a new memory; optional when updating by id)')
        .optional(),
      category: MemoryCategorySchema.describe(
        'Folder category: preferences, facts, technical, or general (default: general)',
      ).optional(),
      importance: z
        .number()
        .min(0)
        .max(1)
        .describe('Importance score in [0, 1] (default: 0.7; values below 0.15 are rejected by the write filter)')
        .optional(),
      source: MemorySourceSchema.describe(
        'Origin trust tier: direct, agent, reflection, or import (default: direct)',
      ).optional(),
      role: AgentRoleSchema.describe(
        'Target agent role scope: coder, pm, qa, analyst, or general (default: general)',
      ).optional(),
      tags: z
        .array(z.string())
        .describe('Topical tags used for task-relevance scoring (e.g. ["oauth", "security"])')
        .optional(),
      aliases: z
        .array(z.string())
        .describe(
          'Conceptual synonyms or alternate search terms for zero-embedding recall (e.g. ["login", "authentication", "session"])',
        )
        .optional(),
      related_ids: z
        .array(safeIdSchema('Related memory ID to link in the 1-hop concept graph'))
        .describe('Existing memory IDs linked into the bidirectional 1-hop concept graph')
        .optional(),
      archive_id: safeIdSchema(
        'Existing memory ID to soft-archive or unarchive without deleting its Markdown file',
      ).optional(),
      archived: z
        .boolean()
        .describe('Archive flag used with archive_id or id (default: true when archive_id is set)')
        .optional(),
      scope: z
        .enum(['project', 'global'])
        .describe('Target vault layer when --global-vault is configured (default: project; auto-detected for id updates)')
        .optional(),
    },
    {
      title: 'Store, Update, or Archive Memory',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await hub.storeMemory(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'memory_query',
    'Search and rank persistent memories, reusable strategies, and active conflicts within a strict token budget (75% memories, 15% strategies, 10% conflicts). Uses SQLite FTS5 porter stemming, synonym aliases, 1-hop related_ids graph expansion, optional local hybrid RRF, 5-signal reranking, and tiered compression. Pure read: never modifies Markdown files or git status. Use this at session start and for general facts/preferences; use `sim_get_context` instead when retrieving Self-Improvement Memory (SIM) debugging history for a specific run.',
    {
      query: z
        .string()
        .min(1)
        .describe('Search text; supply 2-4 conceptual keywords or synonyms (e.g. "login auth oauth session") for best recall'),
      task_type: TaskTypeSchema.describe(
        'Task context for tag-relevance boosting: coding, planning, analysis, chat, or general (auto-inferred from query if omitted)',
      ).optional(),
      agent_role: AgentRoleSchema.describe(
        'Caller role filter: coder, pm, qa, analyst, or general (returns matching role + general unless include_other_roles is true)',
      ).optional(),
      include_other_roles: z
        .boolean()
        .describe('When true, includes memories from other agent roles at a 0.7x score weight (default: false)')
        .optional(),
      include_archived: z
        .boolean()
        .describe('When true, includes soft-archived memories in search candidates (default: false)')
        .optional(),
      include_strategies: z
        .boolean()
        .describe('When true, allocates up to 15% of max_tokens to matching strategies (default: true)')
        .optional(),
      include_conflicts: z
        .boolean()
        .describe('When true, allocates up to 10% of max_tokens to relevant active conflicts (default: true)')
        .optional(),
      max_tokens: z
        .number()
        .int()
        .min(64)
        .max(32000)
        .describe('Maximum combined token budget across memories, strategies, and conflicts (range: 64-32000, default: 2048)')
        .optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .describe('Maximum number of memory items returned before token compression (range: 1-50, default: 10)')
        .optional(),
      scope: z
        .enum(['all', 'project', 'global'])
        .describe('Vault layer filter when --global-vault is configured: all, project, or global (default: all)')
        .optional(),
    },
    {
      title: 'Query Cognitive Memory',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await hub.query(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'memory_feedback',
    'Record whether one or more retrieved memories were helpful or unhelpful, updating usage counters and Bayesian ranking boosts (0.5x-1.5x). Use after calling `memory_query` when retrieved notes clearly helped or misled the task; do not use for SIM attempts (use `sim_record_outcome` instead). Updates local frontmatter or SQLite runtime stats in --git-friendly mode; non-destructive and offline.',
    {
      items: z
        .array(
          z.object({
            memory_id: safeIdSchema('Existing memory ID returned by memory_query or memory_store'),
            helpful: z
              .boolean()
              .describe('True if the memory helped solve the task; false if it was stale, noisy, or misleading'),
          }),
        )
        .min(1)
        .describe('Non-empty list of memory feedback ratings; automatically routed across project and global vaults'),
    },
    {
      title: 'Record Memory Feedback',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await hub.recordFeedback(args.items));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'strategy_record',
    'Create a reusable behavioral strategy or reinforce an existing strategy via exponential moving average (alpha = 0.2). Pass `pattern` to create a new strategy, or pass `id` with `effective: true|false` to update an existing strategy score. Use this for repeatable workflows and lessons learned; use `memory_store` instead for one-off project facts or preferences. Writes a local Markdown file under strategies/ and syncs SQLite; non-destructive.',
    {
      id: safeIdSchema(
        'Existing strategy ID to reinforce via EMA (omit to create a new strategy; requires pattern when omitted)',
      ).optional(),
      pattern: z
        .string()
        .min(1)
        .describe('Actionable rule or workflow pattern to follow (required when creating a new strategy)')
        .optional(),
      evidence: z
        .string()
        .describe('Supporting observation, benchmark result, or incident context validating the pattern')
        .optional(),
      domain: StrategyDomainSchema.describe(
        'Strategy category: coding, debugging, prompting, planning, or general (default: general)',
      ).optional(),
      effective: z
        .boolean()
        .describe('Whether the strategy worked when applied (shifts EMA toward 1.0 when true, 0.0 when false)')
        .optional(),
      scope: z
        .enum(['project', 'global'])
        .describe('Target vault layer when --global-vault is configured (default: project)')
        .optional(),
    },
    {
      title: 'Record or Reinforce Strategy',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await hub.recordStrategy(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'conflict_manage',
    'Track and resolve contradictions between two stored memories as a Markdown hypothesis (`open -> leaning -> resolved`). Set `action: "create"` with `topic`, `memory_id_a`, and distinct `memory_id_b` to open a conflict; `action: "add_evidence"` with `conflict_id` and `perspective_index` to shift confidence; or `action: "resolve"` with `conflict_id` and `resolution` to close it. Use this instead of overwriting conflicting facts silently via `memory_store`. Local non-destructive write only.',
    {
      action: z
        .enum(['create', 'add_evidence', 'resolve'])
        .describe('Operation to perform: create a conflict, add_evidence to a perspective, or resolve an active conflict'),
      conflict_id: safeIdSchema(
        'Existing conflict/hypothesis ID (required when action is add_evidence or resolve)',
      ).optional(),
      topic: z
        .string()
        .min(1)
        .describe('Short title describing the contradiction (required when action is create)')
        .optional(),
      memory_id_a: safeIdSchema(
        'First conflicting memory ID (required when action is create; must exist in vault)',
      ).optional(),
      memory_id_b: safeIdSchema(
        'Second conflicting memory ID (required when action is create; must differ from memory_id_a)',
      ).optional(),
      stance_a: z
        .string()
        .describe('Summary of perspective A (defaults to excerpt of memory_id_a when omitted)')
        .optional(),
      stance_b: z
        .string()
        .describe('Summary of perspective B (defaults to excerpt of memory_id_b when omitted)')
        .optional(),
      perspective_index: z
        .number()
        .int()
        .min(0)
        .describe('Zero-based perspective index receiving new evidence (required when action is add_evidence; 0 for A, 1 for B)')
        .optional(),
      confidence_boost: z
        .number()
        .min(0)
        .max(1)
        .describe('Confidence increment in [0, 1] added to the selected perspective (default: 0.15)')
        .optional(),
      resolution: z
        .string()
        .describe('Final resolution statement explaining which stance won (used when action is resolve)')
        .optional(),
    },
    {
      title: 'Manage Memory Conflicts',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await conflicts.manage(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'vault_status',
    'Inspect vault paths, entity counts, pending SIM attempts, active thrashing alerts, and YAML sync warnings. Pure read by default; optionally pass `rebuild_index: true` to rebuild disposable `.index/cache.sqlite` from Markdown, or `consolidate: true` (with `consolidate_apply: true`) to run a Sleep Cycle that archives stale low-value notes, links related notes, and promotes proven SIM fixes to strategies. Never hard-deletes Markdown files.',
    {
      rebuild_index: z
        .boolean()
        .describe('When true, recreates .index/cache.sqlite cleanly from Markdown files on disk (default: false)')
        .optional(),
      consolidate: z
        .boolean()
        .describe('When true, runs a Sleep Cycle consolidation preview (or commits changes if consolidate_apply is also true)')
        .optional(),
      consolidate_apply: z
        .boolean()
        .describe('When true alongside consolidate: true, applies archiving, concept links, and SIM-to-strategy promotions (default: false dry-run)')
        .optional(),
      max_age_days: z
        .number()
        .int()
        .min(1)
        .max(3650)
        .describe('Age threshold in days for stale low-importance archive candidates during consolidation (default: 90)')
        .optional(),
    },
    {
      title: 'Inspect Vault Status and Run Sleep Cycle',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args) => {
      try {
        const warnings = args.rebuild_index ? sync.rebuildIndex() : sync.ensureSyncedRead();
        const globalStatus = hub.getGlobalStatus(args.rebuild_index);
        const consolidation = args.consolidate
          ? await consolidator.run({
              apply: args.consolidate_apply ?? false,
              max_age_days: args.max_age_days,
            })
          : undefined;
        return jsonResult({
          mode,
          vault_path: sync.vaultPath,
          counts: sync.db.getCounts(),
          pending_attempts: sim.getPendingAttemptsCount(),
          thrashing_problems: sim.getThrashingProblems(),
          warnings,
          ...(globalStatus ? { global_vault: globalStatus } : {}),
          ...(consolidation ? { consolidation } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // =========================================================================
  // GENERAL RESOURCE (Always registered)
  // =========================================================================

  server.resource('vault-summary', 'engram://vault/summary', async (uri) => {
    const warnings = sync.ensureSyncedRead();
    const payload = {
      mode,
      vault_path: sync.vaultPath,
      counts: sync.db.getCounts(),
      runs: sim.listRuns().map((r) => ({
        id: r.id,
        domain: r.domain,
        benchmark: r.benchmark,
        policy_model: r.policy_model,
      })),
      pending_attempts: sim.getPendingAttemptsCount(),
      thrashing_problems: sim.getThrashingProblems(),
      warnings,
    };
    return {
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
    };
  });

  if (mode === 'general') {
    return {
      server,
      close: () => hub.close(),
    };
  }

  // =========================================================================
  // SIM / CRSI TOOLS (8) — Full mode only
  // =========================================================================

  server.tool(
    'sim_init_run',
    'Create a new Self-Improvement Memory (SIM / CRSI) run file under `sim/runs/<run_id>.md` for a fresh (domain, benchmark, policy_model) experiment. Use this when starting a brand-new debugging or optimization run from scratch; use `sim_carry_over` instead to inherit problems and attempt history from a previous run or model. Fails safely if a run file with the same `run_id` already exists; never overwrites existing data.',
    {
      run_id: safeIdSchema('Unique SIM run identifier (alphanumeric, ".", "_", "-"; cannot be "." or "..")'),
      domain: z
        .string()
        .min(1)
        .describe('Problem domain label (e.g. "coding", "debugging", "workspace", "text-classification")'),
      benchmark: z
        .string()
        .min(1)
        .describe('Dataset, test suite, or project identifier being evaluated (e.g. "swe-bench-lite", "ci-matrix")'),
      policy_model: z
        .string()
        .min(1)
        .describe('Model or agent executing edits in this run (e.g. "claude-4", "gemini-2.5", "qwen4-local")'),
    },
    {
      title: 'Initialize SIM Run',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await sim.initRun(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_carry_over',
    'Clone an existing SIM run (all problems, full attempt history, aliases, and next_id) into a new `target_run_id` for cross-model or cross-benchmark Continual Recursive Self-Improvement (CRSI). Resets problem statuses to `active` for reassessment while preserving lineage provenance and failed-direction history. Use this instead of `sim_init_run` when handing off an active debugging session to another model or benchmark. Non-destructive: source run remains untouched and fails if target already exists.',
    {
      source_run_id: safeIdSchema('Existing source SIM run ID whose problems and attempt history will be inherited'),
      target_run_id: safeIdSchema('New unique target SIM run ID to create (must not already exist on disk)'),
      domain: z
        .string()
        .min(1)
        .describe('Domain for the new target run (may match source or transfer cross-domain)'),
      benchmark: z
        .string()
        .min(1)
        .describe('Target benchmark or repository test suite name'),
      policy_model: z
        .string()
        .min(1)
        .describe('New policy model or coding agent taking over the run'),
    },
    {
      title: 'Carry Over SIM Run Across Models',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await sim.carryOver(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_get_context',
    'Render a token-budgeted Self-Improvement Memory (SIM) prompt block for a specific `run_id`, including the verbatim 8 Appendix D.2 guidance rules, grouped problem histories, provenance tags, and `ANTI-THRASHING WARNING` alerts. Pure read: modifies no files. Call this before proposing edits in an active SIM run; use `memory_query` instead for general facts, user preferences, or cross-project notes.',
    {
      run_id: safeIdSchema('Existing SIM run ID to render context for'),
      mode: z
        .enum(['full', 'problem_only', 'none'])
        .describe('Ablation rendering mode: "full" (problems + attempts + rules, default), "problem_only" (names only), or "none" (disabled)')
        .optional(),
      max_tokens: z
        .number()
        .int()
        .min(128)
        .max(64000)
        .describe('Strict maximum token budget for the rendered context block (range: 128-64000, default: 8000)')
        .optional(),
      include_rejected: z
        .boolean()
        .describe('When true, renders full details of rejected attempts in addition to accepted attempts (default: false; rejected summaries still appear)')
        .optional(),
    },
    {
      title: 'Render SIM Prompt Context',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(buildSimContext(sim, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_record_prediction',
    'Pre-evaluation SIM step: log a pending edit attempt before running tests, linking it to an existing `problem_id` or matching/opening a problem by `root_cause`. Returns the generated `attempt_id`, resolved `problem_id`, and `similar_problems` merge suggestions via local FTS5 + Jaccard matching. Always call this before verification and pair it afterward with `sim_record_outcome`. Local non-destructive write under `sim/problems/<run_id>/`.',
    {
      run_id: safeIdSchema('Existing SIM run ID'),
      round: z
        .number()
        .int()
        .min(0)
        .describe('Non-negative optimization/debugging round number (e.g. 1, 2, 3)'),
      sample: z
        .number()
        .int()
        .min(0)
        .describe('Candidate index within the same round when testing multiple edits (default: 1)')
        .optional(),
      problem_id: safeIdSchema(
        'Existing problem ID (e.g. P1; follows transitive aliases). Provide either problem_id or root_cause',
      ).optional(),
      root_cause: z
        .string()
        .min(1)
        .describe('Concise root-cause description to match an existing problem or open a new one when problem_id is omitted')
        .optional(),
      what: z
        .string()
        .min(1)
        .describe('Specific description of the code/prompt/harness change being attempted'),
      files: z
        .array(z.string())
        .describe('Relative paths of files modified by this attempt (default: [])')
        .default([]),
      predicted: z
        .array(z.string())
        .describe('Test names or task IDs predicted to be fixed by this edit (used to compute prediction precision; default: [])')
        .default([]),
    },
    {
      title: 'Record Pre-Evaluation SIM Prediction',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await sim.recordPrediction(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_record_outcome',
    'Post-evaluation SIM step: finalize a pending attempt created by `sim_record_prediction` with observed test results (`fixed`, `missed`, `regressed`, `passed/total`, `accepted`). Computes `prediction_precision` and updates anti-thrashing status (`thrashing` after 3+ non-improving attempts in the current setting). Rejects overwriting already-completed attempts and validates `passed <= total`. Local write under `sim/problems/<run_id>/`.',
    {
      run_id: safeIdSchema('Existing SIM run ID'),
      problem_id: safeIdSchema('Problem ID returned by sim_record_prediction (e.g. P1)'),
      attempt_id: safeIdSchema('Pending attempt ID returned by sim_record_prediction'),
      fixed: z
        .array(z.string())
        .describe('Test names or task IDs confirmed fixed by this attempt (default: [])')
        .default([]),
      missed: z
        .array(z.string())
        .describe('Predicted tasks that remained failing after this attempt (default: [])')
        .default([]),
      regressed: z
        .array(z.string())
        .describe('Previously passing tasks broken by this attempt (default: [])')
        .optional(),
      passed: z
        .number()
        .int()
        .min(0)
        .describe('Total passing test/eval count observed after the edit (must be <= total)'),
      total: z
        .number()
        .int()
        .min(0)
        .describe('Total number of evaluated tests/tasks in the benchmark run'),
      accepted: z
        .boolean()
        .describe('Whether this edit was kept/merged (true) or reverted/rejected (false)'),
      mark_resolved: z
        .boolean()
        .describe('When true (and accepted is true), marks the problem status as resolved (default: false)')
        .optional(),
    },
    {
      title: 'Record Post-Evaluation SIM Outcome',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await sim.recordOutcome(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_merge_problems',
    'Merge a duplicate SIM problem (`source_problem_id`) into a canonical `target_problem_id` within the same run. Appends all historical attempts chronologically without data loss, marks the source problem as `merged`, and updates transitive `aliases` so future references resolve to the target. Use when `sim_record_prediction` returns near-duplicate `similar_problems`. Local non-destructive write.',
    {
      run_id: safeIdSchema('SIM run ID containing both problems'),
      source_problem_id: safeIdSchema('Duplicate problem ID to merge away (e.g. P2; must differ from target_problem_id)'),
      target_problem_id: safeIdSchema('Canonical problem ID to retain as the merge target (e.g. P1)'),
    },
    {
      title: 'Merge Duplicate SIM Problems',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args) => {
      try {
        return jsonResult(await sim.mergeProblems(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_transfer_json',
    'Export a SIM run to standard arXiv:2611.18856 Appendix D.3 JSON (`action: "export"`) or import an inline Appendix D.3 JSON payload into the local vault (`action: "import"`). Use `export` to share or back up a run across machines, and `import` to load an external SIM JSON payload; use `sim_carry_over` instead when continuing a run already inside the same vault. Setting `on_conflict: "overwrite"` during import replaces an existing run with the same `run_id`.',
    {
      action: z
        .enum(['export', 'import'])
        .describe('Direction of transfer: "export" serializes an existing run; "import" writes a new run from payload'),
      run_id: safeIdSchema('SIM run ID to export (must exist) or create on import'),
      include_extensions: z
        .boolean()
        .describe('Export only: include `_evo` provenance/status/regression metadata alongside strict Appendix D.3 fields (default: false)')
        .optional(),
      include_rejected: z
        .boolean()
        .describe('Export only: include rejected attempts in exported JSON (default: false)')
        .optional(),
      save_to_vault: z
        .boolean()
        .describe('Export only: also save the JSON file under <vault>/sim/exports/<run_id>.json (default: false)')
        .optional(),
      payload: z
        .record(z.string(), z.unknown())
        .describe('Import only (required): inline Appendix D.3 JSON object containing problems, next_id, and aliases')
        .optional(),
      domain: z
        .string()
        .min(1)
        .describe('Import only: override domain metadata if absent from payload._evo')
        .optional(),
      benchmark: z
        .string()
        .min(1)
        .describe('Import only: override benchmark metadata if absent from payload._evo')
        .optional(),
      policy_model: z
        .string()
        .min(1)
        .describe('Import only: override policy_model metadata if absent from payload._evo')
        .optional(),
      on_conflict: z
        .enum(['error', 'overwrite'])
        .describe('Import only: behavior when run_id already exists ("error" fails safely by default; "overwrite" replaces the existing run)')
        .optional(),
    },
    {
      title: 'Export or Import SIM Appendix D.3 JSON',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args) => {
      try {
        if (args.action === 'export') {
          return jsonResult(
            await exportSimJson(sim, sync.vaultPath, {
              run_id: args.run_id,
              include_extensions: args.include_extensions,
              include_rejected: args.include_rejected,
              save_to_vault: args.save_to_vault,
            }),
          );
        }
        return jsonResult(
          await importSimJson(sim, {
            run_id: args.run_id,
            payload: args.payload,
            domain: args.domain,
            benchmark: args.benchmark,
            policy_model: args.policy_model,
            on_conflict: args.on_conflict,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'sim_report',
    'Generate or refresh `<vault>/EVOLUTION.md` with a Mermaid run-transfer lineage diagram, per-run problem summaries, and a Cross-Model Scorecard across all SIM runs. Preserves any human-written notes outside the auto-generated markers. Call this after SIM milestones or cross-agent handoffs (`sim_carry_over`); takes no required parameters. Local idempotent write only.',
    {},
    {
      title: 'Generate SIM Evolution Report',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async () => {
      try {
        return jsonResult(await generateEvolutionReport(sim, sync.vaultPath));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // =========================================================================
  // SIM MCP RESOURCES (2) — Full mode only
  // =========================================================================

  server.resource(
    'sim-run-json',
    new ResourceTemplate('engram://sim/runs/{run_id}', {
      list: async () => ({
        resources: sim.listRuns().map((r) => ({
          uri: `engram://sim/runs/${r.id}`,
          name: `SIM Run ${r.id}`,
          mimeType: 'application/json',
        })),
      }),
    }),
    async (uri, variables) => {
      const runId = String(variables.run_id);
      const { payload } = await exportSimJson(sim, sync.vaultPath, { run_id: runId });
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  server.resource('sim-evolution', 'engram://sim/evolution', async (uri) => {
    const reportPath = path.join(sync.vaultPath, 'EVOLUTION.md');
    let text: string;
    if (fs.existsSync(reportPath)) {
      text = fs.readFileSync(reportPath, 'utf8');
    } else {
      text = renderEvolutionReport(sim, sync.vaultPath).markdown;
    }
    return {
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text }],
    };
  });

  // =========================================================================
  // MCP PROMPTS (2)
  // =========================================================================

  const parsePromptMaxTokens = (raw?: string): number | undefined => {
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`Invalid max_tokens "${raw}": must be an integer between 128 and 64000`);
    }
    const val = Number.parseInt(raw.trim(), 10);
    if (val < 128 || val > 64000) {
      throw new Error(`Invalid max_tokens ${val}: must be between 128 and 64000`);
    }
    return val;
  };

  server.prompt(
    'crsi-proposer',
    'Prompt template for the CRSI Proposer role with injected SIM context and verbatim 8 Appendix D.2 guidance rules.',
    {
      run_id: safeIdSchema('SIM run ID'),
      mode: z.enum(['full', 'problem_only', 'none']).optional(),
      max_tokens: z.string().optional(),
    },
    async (args) => {
      const parsedTokens = parsePromptMaxTokens(args.max_tokens);
      const ctx = buildSimContext(sim, {
        run_id: args.run_id,
        mode: args.mode,
        max_tokens: parsedTokens,
      });
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: buildProposerPrompt(ctx.context, args.run_id),
            },
          },
        ],
      };
    },
  );

  server.prompt(
    'crsi-selector',
    'Prompt template for the CRSI Selector role with injected SIM context for candidate screening and outcome recording.',
    {
      run_id: safeIdSchema('SIM run ID'),
      max_tokens: z.string().optional(),
    },
    async (args) => {
      const parsedTokens = parsePromptMaxTokens(args.max_tokens);
      const ctx = buildSimContext(sim, {
        run_id: args.run_id,
        mode: 'full',
        max_tokens: parsedTokens,
      });
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: buildSelectorPrompt(ctx.context, args.run_id),
            },
          },
        ],
      };
    },
  );

  return {
    server,
    close: () => hub.close(),
  };
}
