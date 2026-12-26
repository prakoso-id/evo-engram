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
import { StrategyService } from '../memory/strategy-service.js';
import { ConflictService } from '../memory/conflict-service.js';
import { MemoryService } from '../memory/memory-service.js';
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
    version: '1.2.0',
  });

  // =========================================================================
  // TASK MEMORY TOOLS (6) — Always registered in both `general` and `full` modes
  // =========================================================================

  server.tool(
    'memory_store',
    'Store a fact, preference, or technical note in Markdown + SQLite FTS5 (porter stemming + write filter + novelty dedup), update an existing memory in-place by id, or archive/unarchive by archive_id. Supply conceptual tags, synonym aliases (e.g. aliases:["login","auth","session"] for OAuth notes), and related_ids to enable zero-embedding semantic & 1-hop graph recall.',
    {
      id: safeIdSchema('Existing memory ID to update in-place').optional(),
      content: z.string().min(1).optional(),
      category: MemoryCategorySchema.optional(),
      importance: z.number().min(0).max(1).optional(),
      source: MemorySourceSchema.optional(),
      role: AgentRoleSchema.optional(),
      tags: z.array(z.string()).describe('Short topical tags (e.g. ["oauth", "security"])').optional(),
      aliases: z
        .array(z.string())
        .describe('Conceptual synonyms or alternate search terms users/agents might query later (e.g. ["login", "authentication", "session"])')
        .optional(),
      related_ids: z
        .array(safeIdSchema('Related memory ID'))
        .describe('Optional memory IDs to link in the 1-hop concept graph')
        .optional(),
      archive_id: safeIdSchema('Existing memory ID to archive or unarchive').optional(),
      archived: z.boolean().optional(),
      scope: z
        .enum(['project', 'global'])
        .describe('Target vault layer when --global-vault is configured (default: project)')
        .optional(),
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
    'Pure-read context-aware retrieval across memories (75% budget), strategies (15%), and active conflicts (10%) using FTS5 porter stemming, synonym aliases, 1-hop related_ids graph expansion, 5-signal reranking, and deterministic compression. Include 2-4 conceptual keywords or synonyms in query (e.g. "login auth oauth session") for best recall.',
    {
      query: z.string().min(1).describe('Search query; include 2-4 keywords or synonyms for best recall'),
      task_type: TaskTypeSchema.optional(),
      agent_role: AgentRoleSchema.optional(),
      include_other_roles: z.boolean().optional(),
      include_archived: z.boolean().optional(),
      include_strategies: z.boolean().optional(),
      include_conflicts: z.boolean().optional(),
      max_tokens: z.number().int().min(64).max(32000).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      scope: z
        .enum(['all', 'project', 'global'])
        .describe('Vault scope to search when --global-vault is configured (default: all)')
        .optional(),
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
    'Record helpful/unhelpful feedback on one or more memories, updating Markdown usage_count and Bayesian feedback boosts.',
    {
      items: z
        .array(
          z.object({
            memory_id: safeIdSchema('Memory ID to rate'),
            helpful: z.boolean(),
          }),
        )
        .min(1),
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
    'Create a reusable behavioral strategy or update an existing strategy via EMA reinforcement (alpha=0.2). Use after learning a repeatable workflow or coding lesson.',
    {
      id: safeIdSchema('Existing strategy ID to update via EMA').optional(),
      pattern: z.string().min(1).optional(),
      evidence: z.string().optional(),
      domain: StrategyDomainSchema.optional(),
      effective: z.boolean().optional(),
      scope: z.enum(['project', 'global']).optional(),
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
    'Create a hypothesis from two conflicting memories, add supporting evidence (open -> leaning -> resolved), or resolve a contradiction manually.',
    {
      action: z.enum(['create', 'add_evidence', 'resolve']),
      conflict_id: safeIdSchema('Existing conflict/hypothesis ID (for add_evidence or resolve)').optional(),
      topic: z.string().min(1).optional(),
      memory_id_a: safeIdSchema('First conflicting memory ID (for create)').optional(),
      memory_id_b: safeIdSchema('Second conflicting memory ID (for create, distinct from memory_id_a)').optional(),
      stance_a: z.string().optional(),
      stance_b: z.string().optional(),
      perspective_index: z.number().int().min(0).optional(),
      confidence_boost: z.number().min(0).max(1).optional(),
      resolution: z.string().optional(),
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
    'Inspect vault path, entity counts, pending SIM attempts, thrashing alerts, and YAML sync warnings. Pass rebuild_index: true to force a clean SQLite rebuild, or consolidate: true (with consolidate_apply: true) to run a Sleep Cycle consolidation.',
    {
      rebuild_index: z.boolean().optional(),
      consolidate: z.boolean().optional(),
      consolidate_apply: z.boolean().optional(),
      max_age_days: z.number().int().min(1).max(3650).optional(),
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
    'Initialize a fresh Self-Improvement Memory (SIM / CRSI) run for a (domain, benchmark, policy_model) setting.',
    {
      run_id: safeIdSchema('Unique SIM run identifier (alphanumeric, ., _, -)'),
      domain: z.string().min(1),
      benchmark: z.string().min(1),
      policy_model: z.string().min(1),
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
    'Transfer an existing SIM run (problems, full attempt history, aliases, next_id; statuses reset to active) into a new target run for cross-dataset or cross-model CRSI.',
    {
      source_run_id: safeIdSchema('Existing source SIM run ID to copy from'),
      target_run_id: safeIdSchema('New target SIM run ID to create'),
      domain: z.string().min(1),
      benchmark: z.string().min(1),
      policy_model: z.string().min(1),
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
    'Render SIM prompt context with the verbatim 8 Appendix D.2 guidance rules, supporting ablation modes (full | problem_only | none), token budgeting, and anti-thrashing alerts.',
    {
      run_id: safeIdSchema('SIM run ID to render context for'),
      mode: z.enum(['full', 'problem_only', 'none']).optional(),
      max_tokens: z.number().int().min(128).max(64000).optional(),
      include_rejected: z.boolean().optional(),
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
    'Pre-evaluation SIM step: record a pending edit attempt (what, files, predicted tasks) under an existing problem_id or new root_cause; returns near-duplicate merge suggestions.',
    {
      run_id: safeIdSchema('SIM run ID'),
      round: z.number().int().min(0),
      sample: z.number().int().min(0).optional(),
      problem_id: safeIdSchema('Existing problem ID (e.g. P1); omit to match/open by root_cause').optional(),
      root_cause: z.string().min(1).optional(),
      what: z.string().min(1),
      files: z.array(z.string()).default([]),
      predicted: z.array(z.string()).default([]),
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
    'Post-evaluation SIM step: record observed outcomes (fixed, missed, regressed, passed/total, accepted) for a pending attempt; computes prediction precision and anti-thrashing state.',
    {
      run_id: safeIdSchema('SIM run ID'),
      problem_id: safeIdSchema('Problem ID (e.g. P1)'),
      attempt_id: safeIdSchema('Pending attempt ID returned by sim_record_prediction'),
      fixed: z.array(z.string()).default([]),
      missed: z.array(z.string()).default([]),
      regressed: z.array(z.string()).optional(),
      passed: z.number().int().min(0),
      total: z.number().int().min(0),
      accepted: z.boolean(),
      mark_resolved: z.boolean().optional(),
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
    'Merge a duplicate SIM problem into a target problem without dropping attempt history, updating transitive aliases.',
    {
      run_id: safeIdSchema('SIM run ID'),
      source_problem_id: safeIdSchema('Duplicate problem ID to merge away (e.g. P2)'),
      target_problem_id: safeIdSchema('Canonical target problem ID to keep (e.g. P1)'),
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
    'Export a SIM run to Appendix D.3 JSON (strict or with _evo extensions) or import an inline Appendix D.3 JSON payload into the vault.',
    {
      action: z.enum(['export', 'import']),
      run_id: safeIdSchema('SIM run ID to export or create on import'),
      include_extensions: z.boolean().optional(),
      include_rejected: z.boolean().optional(),
      save_to_vault: z.boolean().optional(),
      payload: z.record(z.string(), z.unknown()).describe('Inline Appendix D.3 JSON object (required when action is import)').optional(),
      domain: z.string().min(1).optional(),
      benchmark: z.string().min(1).optional(),
      policy_model: z.string().min(1).optional(),
      on_conflict: z.enum(['error', 'overwrite']).optional(),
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
    'Generate or update <vault>/EVOLUTION.md with Mermaid run transfer lineage and Cross-Model Scorecard.',
    {},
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
