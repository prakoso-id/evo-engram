import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  CarriedFromSchema,
  SafeIdSchema,
  SimProblemStatusSchema,
  type AppendixD3Attempt,
  type AppendixD3Json,
  type AppendixD3Problem,
  type SimAttemptRecord,
  type SimProblemRecord,
  type SimRunRecord,
} from '../types.js';
import { withVaultLock } from '../vault/lock.js';
import { atomicWriteFile, shortId } from '../vault/markdown.js';
import { SimService, computePredictionPrecision } from './sim-service.js';

const AppendixD3AttemptImportSchema = z.object({
  round: z.number().int().min(0),
  sample: z.number().int().min(0).default(1),
  accepted: z.boolean().default(true),
  backfilled: z.boolean().default(false),
  what: z.string().min(1),
  files: z.array(z.string()).default([]),
  predicted: z.array(z.string()).default([]),
  fixed: z.array(z.string()).default([]),
  missed: z.array(z.string()).default([]),
  passed: z.number().int().min(0).default(0),
  total: z.number().int().min(0).default(0),
  domain: z.string().default('unknown'),
  benchmark: z.string().optional(),
  policy_model: z.string().optional(),
  _evo: z
    .object({
      attempt_id: SafeIdSchema.optional(),
      regressed: z.array(z.string()).optional(),
      timestamp: z.string().optional(),
    })
    .optional(),
});

const AppendixD3ProblemImportSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1),
  opened_round: z.number().int().min(0).default(0),
  attempts: z.array(AppendixD3AttemptImportSchema).default([]),
  _evo: z
    .object({
      status: SimProblemStatusSchema.optional(),
      merged_into: SafeIdSchema.nullable().optional(),
    })
    .optional(),
});

export const AppendixD3ImportSchema = z.object({
  next_id: z.number().int().min(1),
  carried_from: CarriedFromSchema.nullable().optional().default(null),
  aliases: z.record(z.string(), z.string()).default({}),
  problems: z.array(AppendixD3ProblemImportSchema).default([]),
  _evo: z
    .object({
      run_meta: z
        .object({
          domain: z.string().min(1),
          benchmark: z.string().min(1),
          policy_model: z.string().min(1),
        })
        .optional(),
    })
    .optional(),
});

export interface ExportSimJsonInput {
  run_id: string;
  include_extensions?: boolean;
  include_rejected?: boolean;
  save_to_vault?: boolean;
}

export interface ImportSimJsonInput {
  run_id: string;
  payload: unknown;
  domain?: string;
  benchmark?: string;
  policy_model?: string;
  on_conflict?: 'error' | 'overwrite';
}

export interface ModelScorecardEntry {
  policy_model: string;
  runs: number;
  attempts: number;
  accepted: number;
  acceptance_rate: number;
  avg_precision: number | null;
  fixed: number;
  missed: number;
  regressed: number;
  best_pass_rate: number | null;
}

export async function exportSimJson(
  sim: SimService,
  vaultPath: string,
  input: ExportSimJsonInput,
): Promise<{ payload: AppendixD3Json; saved_path?: string }> {
  SafeIdSchema.parse(input.run_id);
  const includeExt = input.include_extensions ?? false;
  const includeRejected = input.include_rejected ?? false;

  const buildPayload = (): AppendixD3Json => {
    const { run } = sim.getRun(input.run_id);
    const problems = sim.getSync().db.getSimProblems(run.id, includeExt);

    const exportedProblems: AppendixD3Problem[] = problems.map((p) => {
      const filteredAttempts = p.attempts.filter(
        (a) => a.status === 'completed' && (includeRejected || a.accepted),
      );
      const attempts: AppendixD3Attempt[] = filteredAttempts.map((a) => {
        const base: AppendixD3Attempt = {
          round: a.round,
          sample: a.sample,
          accepted: a.accepted,
          backfilled: a.backfilled,
          what: a.what,
          files: [...a.files],
          predicted: [...a.predicted],
          fixed: [...a.fixed],
          missed: [...a.missed],
          passed: a.passed,
          total: a.total,
          domain: a.domain,
          benchmark: a.benchmark,
          policy_model: a.policy_model,
        };
        if (includeExt) {
          base._evo = {
            attempt_id: a.attempt_id,
            regressed: [...a.regressed],
            timestamp: a.timestamp,
          };
        }
        return base;
      });

      const prob: AppendixD3Problem = {
        id: p.id,
        name: p.name,
        opened_round: p.opened_round,
        attempts,
      };
      if (includeExt) {
        prob._evo = {
          status: p.status,
          merged_into: p.merged_into,
        };
      }
      return prob;
    });

    const payload: AppendixD3Json = {
      next_id: run.next_id,
      carried_from: run.carried_from
        ? includeExt
          ? { ...run.carried_from }
          : {
              arm: run.carried_from.arm,
              domain: run.carried_from.domain,
              into: run.carried_from.into,
            }
        : null,
      aliases: { ...run.aliases },
      problems: exportedProblems,
    };

    if (includeExt) {
      payload._evo = {
        run_meta: {
          domain: run.domain,
          benchmark: run.benchmark,
          policy_model: run.policy_model,
        },
      };
    }

    return payload;
  };

  if (input.save_to_vault) {
    const absVault = path.resolve(vaultPath);
    return withVaultLock(absVault, () => {
      const payload = buildPayload();
      const savedPath = path.join(absVault, 'sim', 'exports', `${input.run_id}.json`);
      atomicWriteFile(savedPath, `${JSON.stringify(payload, null, 2)}\n`);
      return { payload, saved_path: savedPath };
    });
  }

  return { payload: buildPayload() };
}

export async function importSimJson(
  sim: SimService,
  input: ImportSimJsonInput,
): Promise<{ run_id: string; imported_problems: number; imported_attempts: number }> {
  SafeIdSchema.parse(input.run_id);
  const parsed = AppendixD3ImportSchema.parse(input.payload);
  const onConflict = input.on_conflict ?? 'error';
  const sync = sim.getSync();

  return withVaultLock(sync.vaultPath, () => {
    sync.ensureLayout();
    sync.ensureSynced();

    const runFilePath = sim.runFilePath(input.run_id);
    const existingRun = sync.db.getSimRun(input.run_id);
    if (existingRun || fs.existsSync(runFilePath)) {
      if (onConflict === 'error') {
        throw new Error(`SIM run already exists: ${input.run_id} (pass on_conflict: "overwrite" to replace)`);
      }
      // Clean previous problem files for overwrite with strict containment check
      const problemsRoot = path.resolve(sync.vaultPath, 'sim', 'problems');
      const probDir = path.resolve(problemsRoot, input.run_id);
      if (!probDir.startsWith(`${problemsRoot}${path.sep}`)) {
        throw new Error(`Refusing to remove path outside sim/problems: ${probDir}`);
      }
      if (fs.existsSync(probDir)) {
        fs.rmSync(probDir, { recursive: true, force: true });
      }
    }

    // Infer fallback provenance from _evo.run_meta or last attempt
    const allImportedAttempts = parsed.problems.flatMap((p) => p.attempts);
    const lastAttempt = allImportedAttempts[allImportedAttempts.length - 1];

    const domain = input.domain ?? parsed._evo?.run_meta?.domain ?? lastAttempt?.domain ?? 'unknown';
    const benchmark =
      input.benchmark ?? parsed._evo?.run_meta?.benchmark ?? lastAttempt?.benchmark ?? 'unknown';
    const policyModel =
      input.policy_model ??
      parsed._evo?.run_meta?.policy_model ??
      lastAttempt?.policy_model ??
      'unknown';

    const now = new Date().toISOString();
    const run: SimRunRecord = {
      id: input.run_id,
      kind: 'sim_run',
      domain,
      benchmark,
      policy_model: policyModel,
      next_id: parsed.next_id,
      carried_from: parsed.carried_from ?? null,
      aliases: { ...parsed.aliases },
      created_at: now,
      updated_at: now,
      file_path: runFilePath,
    };

    let attemptCount = 0;
    const problems: SimProblemRecord[] = parsed.problems.map((p) => {
      const attempts: SimAttemptRecord[] = p.attempts.map((a) => {
        attemptCount++;
        return {
          attempt_id: a._evo?.attempt_id ?? shortId('att'),
          round: a.round,
          sample: a.sample,
          status: 'completed',
          accepted: a.accepted,
          backfilled: a.backfilled,
          what: a.what,
          files: [...a.files],
          predicted: [...a.predicted],
          fixed: [...a.fixed],
          missed: [...a.missed],
          regressed: [...(a._evo?.regressed ?? [])],
          passed: a.passed,
          total: a.total,
          domain: a.domain || domain,
          benchmark: a.benchmark ?? benchmark,
          policy_model: a.policy_model ?? policyModel,
          timestamp: a._evo?.timestamp ?? now,
        };
      });

      const rec: SimProblemRecord = {
        id: p.id,
        kind: 'sim_problem',
        run_id: run.id,
        name: p.name,
        opened_round: p.opened_round,
        status: p._evo?.status ?? 'active',
        merged_into: p._evo?.merged_into ?? null,
        attempts,
        file_path: sim.problemFilePath(run.id, p.id, p.name),
      };
      sim.writeProblemFile(rec, runFilePath);
      return rec;
    });

    sim.writeRunFile(run, problems);
    sync.ensureSynced();

    return {
      run_id: run.id,
      imported_problems: problems.length,
      imported_attempts: attemptCount,
    };
  });
}

function sanitizeMermaidLabel(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/[[\]()#;{}<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mermaidNodeId(raw: string): string {
  const safe = raw.replace(/[^a-zA-Z0-9_]/g, '_');
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
  return `n_${safe}_${hash}`;
}

function escapeMarkdownTableCell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/**
 * Pure read-only renderer for EVOLUTION.md (no lock, no disk write).
 */
export function renderEvolutionReport(
  sim: SimService,
  vaultPath: string,
): { markdown: string; scorecard: ModelScorecardEntry[] } {
  const sync = sim.getSync();
  const absVault = path.resolve(vaultPath);
  sync.ensureSynced();

  const runs = sync.db.getAllSimRuns();
  const allProblems = sync.db.getAllSimProblems(false);

  const seenAttempts = new Set<string>();
  const modelMap = new Map<
    string,
    {
      runs: Set<string>;
      attempts: number;
      accepted: number;
      precisions: number[];
      fixed: number;
      missed: number;
      regressed: number;
      bestPassRate: number | null;
    }
  >();

  const ensureModel = (model: string) => {
    let entry = modelMap.get(model);
    if (!entry) {
      entry = {
        runs: new Set<string>(),
        attempts: 0,
        accepted: 0,
        precisions: [],
        fixed: 0,
        missed: 0,
        regressed: 0,
        bestPassRate: null,
      };
      modelMap.set(model, entry);
    }
    return entry;
  };

  for (const run of runs) {
    ensureModel(run.policy_model).runs.add(run.id);
  }

  for (const prob of allProblems) {
    for (const a of prob.attempts) {
      if (a.status !== 'completed') continue;
      if (seenAttempts.has(a.attempt_id)) continue;
      seenAttempts.add(a.attempt_id);

      const bucket = ensureModel(a.policy_model);
      bucket.attempts += 1;
      if (a.accepted) bucket.accepted += 1;
      const prec = computePredictionPrecision(a.predicted, a.fixed);
      if (prec !== null) bucket.precisions.push(prec);
      bucket.fixed += a.fixed.length;
      bucket.missed += a.missed.length;
      bucket.regressed += a.regressed.length;
      if (a.total > 0) {
        const rate = a.passed / a.total;
        bucket.bestPassRate = bucket.bestPassRate === null ? rate : Math.max(bucket.bestPassRate, rate);
      }
    }
  }

  const scorecard: ModelScorecardEntry[] = Array.from(modelMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, s]) => ({
      policy_model: model,
      runs: s.runs.size,
      attempts: s.attempts,
      accepted: s.accepted,
      acceptance_rate: s.attempts > 0 ? Number((s.accepted / s.attempts).toFixed(4)) : 0,
      avg_precision:
        s.precisions.length > 0
          ? Number((s.precisions.reduce((acc, v) => acc + v, 0) / s.precisions.length).toFixed(4))
          : null,
      fixed: s.fixed,
      missed: s.missed,
      regressed: s.regressed,
      best_pass_rate: s.bestPassRate === null ? null : Number(s.bestPassRate.toFixed(4)),
    }));

  const mermaidLines: string[] = ['```mermaid', 'flowchart LR'];
  if (runs.length === 0) {
    mermaidLines.push('  empty["No SIM runs recorded yet"]');
  } else {
    for (const run of runs) {
      const nid = mermaidNodeId(run.id);
      const label = sanitizeMermaidLabel(`${run.id}: ${run.policy_model} / ${run.benchmark}`);
      mermaidLines.push(`  ${nid}["${label}"]`);
    }
    for (const run of runs) {
      if (run.carried_from) {
        const fromId = mermaidNodeId(run.carried_from.arm);
        const toId = mermaidNodeId(run.id);
        const edgeLabel = sanitizeMermaidLabel('carry-over');
        mermaidLines.push(`  ${fromId} -->|"${edgeLabel}"| ${toId}`);
      }
    }
  }
  mermaidLines.push('```');

  const scoreLines: string[] = [
    '| Policy Model | Runs | Attempts | Accepted | Accept Rate | Avg Precision | Fixed | Missed | Regressed | Best Pass Rate |',
    '|--------------|-----:|---------:|---------:|------------:|--------------:|------:|-------:|----------:|---------------:|',
  ];
  if (scorecard.length === 0) {
    scoreLines.push('| _none_ | 0 | 0 | 0 | 0% | N/A | 0 | 0 | 0 | N/A |');
  } else {
    for (const s of scorecard) {
      const accPct = `${Math.round(s.acceptance_rate * 100)}%`;
      const precPct = s.avg_precision === null ? 'N/A' : `${Math.round(s.avg_precision * 100)}%`;
      const bestPct = s.best_pass_rate === null ? 'N/A' : `${Math.round(s.best_pass_rate * 100)}%`;
      scoreLines.push(
        `| ${escapeMarkdownTableCell(s.policy_model)} | ${s.runs} | ${s.attempts} | ${s.accepted} | ${accPct} | ${precPct} | ${s.fixed} | ${s.missed} | ${s.regressed} | ${bestPct} |`,
      );
    }
  }

  // Build parent -> child run lineage map to identify thrashing problems superseded & resolved in descendant runs
  const childrenByRun = new Map<string, SimRunRecord[]>();
  const runById = new Map<string, SimRunRecord>();
  for (const run of runs) {
    runById.set(run.id, run);
    if (run.carried_from) {
      const list = childrenByRun.get(run.carried_from.arm) ?? [];
      list.push(run);
      childrenByRun.set(run.carried_from.arm, list);
    }
  }

  const problemByKey = new Map<string, SimProblemRecord>();
  for (const p of allProblems) {
    problemByKey.set(`${p.run_id}:${p.id}`, p);
  }

  const findResolvedDescendant = (runId: string, problemId: string, visited = new Set<string>()): string | null => {
    const children = childrenByRun.get(runId) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const canonicalId = child.aliases[problemId] ?? problemId;
      const childProb = problemByKey.get(`${child.id}:${canonicalId}`);
      if (childProb?.status === 'resolved') {
        return `${child.id}:${canonicalId}`;
      }
      const deeper = findResolvedDescendant(child.id, canonicalId, visited);
      if (deeper) return deeper;
    }
    return null;
  };

  const findDescendantProblem = (
    runId: string,
    problemId: string,
    visited = new Set<string>(),
  ): SimProblemRecord | null => {
    const children = childrenByRun.get(runId) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const canonicalId = child.aliases[problemId] ?? problemId;
      const childProb = problemByKey.get(`${child.id}:${canonicalId}`);
      if (childProb) {
        return findDescendantProblem(child.id, canonicalId, visited) ?? childProb;
      }
      const deeper = findDescendantProblem(child.id, canonicalId, visited);
      if (deeper) return deeper;
    }
    return null;
  };

  // Track which resolved descendant problems superseded a parent thrashing problem,
  // and keep Thrashing Alerts + Active Problems focused on the latest non-superseded frontier.
  const priorThrashingByResolvedKey = new Map<string, string[]>();
  const activeThrashing: SimProblemRecord[] = [];
  const active: SimProblemRecord[] = [];

  for (const p of allProblems) {
    if (p.status === 'thrashing') {
      const resolvedKey = findResolvedDescendant(p.run_id, p.id);
      if (resolvedKey) {
        const sources = priorThrashingByResolvedKey.get(resolvedKey) ?? [];
        sources.push(p.run_id);
        priorThrashingByResolvedKey.set(resolvedKey, sources);
      } else {
        activeThrashing.push(p);
      }
    } else if (p.status === 'active') {
      // If a descendant run already carries this problem forward (active, thrashing, or resolved),
      // hide the stale ancestor entry from Active Problems so only the latest frontier appears.
      const descendant = findDescendantProblem(p.run_id, p.id);
      if (!descendant) {
        active.push(p);
      }
    }
  }

  const resolved = allProblems.filter((p) => p.status === 'resolved');

  const formatProbLink = (p: SimProblemRecord, extraNote = '') => {
    const rel = path.relative(absVault, p.file_path).replace(/\\/g, '/');
    const cleanName = escapeMarkdownLinkText(p.name);
    return `- [\`${p.run_id}\` / **${p.id}** — ${cleanName}](${rel}) (${p.attempts.filter((a) => a.status === 'completed').length} completed attempts)${extraNote}`;
  };

  const mdSections: string[] = [
    '# Evo-Engram — Self-Improvement Evolution Report',
    '',
    `_Generated: ${new Date().toISOString()}_`,
    '',
    '## Run Transfer Lineage',
    '',
    ...mermaidLines,
    '',
    '## Cross-Model Scorecard',
    '',
    ...scoreLines,
    '',
    '## Thrashing Alerts',
    '',
    ...(activeThrashing.length > 0
      ? activeThrashing.map((p) => formatProbLink(p))
      : ['_No active thrashing problems._']),
    '',
    '## Active Problems',
    '',
    ...(active.length > 0 ? active.map((p) => formatProbLink(p)) : ['_No active problems._']),
    '',
    '## Resolved Problems',
    '',
    ...(resolved.length > 0
      ? resolved.map((p) => {
          const prior = priorThrashingByResolvedKey.get(`${p.run_id}:${p.id}`);
          const note = prior && prior.length > 0 ? ` *(previously thrashing in ${prior.map((r) => `\`${r}\``).join(', ')})*` : '';
          return formatProbLink(p, note);
        })
      : ['_No resolved problems yet._']),
    '',
  ];

  return { markdown: mdSections.join('\n'), scorecard };
}

export async function generateEvolutionReport(
  sim: SimService,
  vaultPath: string,
): Promise<{ path: string; markdown: string; scorecard: ModelScorecardEntry[] }> {
  const sync = sim.getSync();
  const absVault = path.resolve(vaultPath);

  return withVaultLock(absVault, () => {
    sync.ensureLayout();
    const { markdown, scorecard } = renderEvolutionReport(sim, absVault);
    const reportPath = path.join(absVault, 'EVOLUTION.md');
    atomicWriteFile(reportPath, markdown);
    return { path: reportPath, markdown, scorecard };
  });
}
