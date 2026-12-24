import fs from 'node:fs';
import path from 'node:path';
import {
  SafeIdSchema,
  type CarriedFrom,
  type SimAttemptRecord,
  type SimProblemRecord,
  type SimProblemStatus,
  type SimRunRecord,
} from '../types.js';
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
import { textSimilarity } from '../memory/scoring.js';

const NEAR_DUPLICATE_THRESHOLD = 0.45;

export interface InitRunInput {
  run_id: string;
  domain: string;
  benchmark: string;
  policy_model: string;
}

export interface CarryOverInput {
  source_run_id: string;
  target_run_id: string;
  domain: string;
  benchmark: string;
  policy_model: string;
}

export interface RecordPredictionInput {
  run_id: string;
  round: number;
  sample?: number;
  problem_id?: string;
  root_cause?: string;
  what: string;
  files: string[];
  predicted: string[];
}

export interface RecordOutcomeInput {
  run_id: string;
  problem_id: string;
  attempt_id: string;
  fixed: string[];
  missed: string[];
  regressed?: string[];
  passed: number;
  total: number;
  accepted: boolean;
  mark_resolved?: boolean;
}

export interface MergeProblemsInput {
  run_id: string;
  source_problem_id: string;
  target_problem_id: string;
}

export function computePredictionPrecision(predicted: string[], fixed: string[]): number | null {
  if (predicted.length === 0) return null;
  const fixedSet = new Set(fixed);
  const hits = predicted.filter((t) => fixedSet.has(t)).length;
  return hits / predicted.length;
}

function passRate(attempt: SimAttemptRecord): number {
  return attempt.total > 0 ? attempt.passed / attempt.total : 0;
}

function isThrashingInCurrentSetting(
  attempts: SimAttemptRecord[],
  run: Pick<SimRunRecord, 'domain' | 'benchmark' | 'policy_model'>,
): boolean {
  const current = attempts.filter(
    (a) =>
      a.status === 'completed' &&
      a.domain === run.domain &&
      a.benchmark === run.benchmark &&
      a.policy_model === run.policy_model,
  );
  if (current.length < 3) return false;

  const recent = current.slice(-3);
  const allUnresolved = recent.every((a) => a.missed.length > 0 || a.regressed.length > 0);
  if (!allUnresolved) return false;

  // Check none of the 3 strictly improved passed/total over its immediate predecessor
  for (let i = 1; i < recent.length; i++) {
    if (passRate(recent[i]!) > passRate(recent[i - 1]!)) {
      return false;
    }
  }
  // Also compare first of the 3 against the attempt right before it if one exists
  if (current.length >= 4) {
    const prev = current[current.length - 4]!;
    if (passRate(recent[0]!) > passRate(prev)) {
      return false;
    }
  }
  return true;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

export function renderRunAutoSection(run: SimRunRecord, problems: SimProblemRecord[]): string {
  const lines: string[] = [
    `# SIM Run: \`${run.id}\``,
    '',
    `- **Domain:** ${run.domain} | **Benchmark:** ${run.benchmark} | **Policy Model:** ${run.policy_model}`,
  ];
  if (run.carried_from) {
    lines.push(
      `- **Carried From:** [${run.carried_from.arm}](./${run.carried_from.arm}.md) (\`${run.carried_from.policy_model ?? 'unknown'}\` on \`${run.carried_from.benchmark ?? run.carried_from.domain}\`)`,
    );
  }
  lines.push('', '## Tracked Problems');

  const active = problems.filter((p) => p.status !== 'merged');
  if (active.length === 0) {
    lines.push('_No problems recorded yet._');
  } else {
    const reverseAliases = new Map<string, string[]>();
    for (const [alias, target] of Object.entries(run.aliases)) {
      const list = reverseAliases.get(target) ?? [];
      list.push(alias);
      reverseAliases.set(target, list);
    }

    for (const prob of active) {
      const rel = path
        .relative(path.dirname(run.file_path), prob.file_path)
        .replace(/\\/g, '/');
      const aliasList = reverseAliases.get(prob.id);
      const aliasNote = aliasList && aliasList.length > 0 ? ` *(aliases: ${aliasList.join(', ')})*` : '';
      lines.push(`- [${prob.id} — ${prob.name}](${rel}) \`[${prob.status}]\`${aliasNote}`);
    }
  }
  return lines.join('\n');
}

export function renderProblemAutoSection(problem: SimProblemRecord, runFilePath: string): string {
  const relRun = path
    .relative(path.dirname(problem.file_path), runFilePath)
    .replace(/\\/g, '/');

  const completed = problem.attempts.filter((a) => a.status === 'completed');
  const precisions = completed
    .map((a) => computePredictionPrecision(a.predicted, a.fixed))
    .filter((v): v is number => v !== null);
  const avgPrec =
    precisions.length > 0
      ? `${Math.round((precisions.reduce((s, v) => s + v, 0) / precisions.length) * 100)}%`
      : 'N/A';

  const lines: string[] = [
    `# ${problem.id}: ${problem.name}`,
    '',
    `- **Run:** [${problem.run_id}](${relRun})`,
    `- **Status:** \`${problem.status}\` | **Opened Round:** ${problem.opened_round} | **Avg Prediction Precision:** ${avgPrec}`,
  ];
  if (problem.merged_into) {
    lines.push(`- **Merged Into:** \`${problem.merged_into}\``);
  }
  lines.push('', '## Attempt History', '');

  if (problem.attempts.length === 0) {
    lines.push('_No attempts yet._');
  } else {
    lines.push(
      '| Round | Model | Benchmark | Status | Accepted | What | Files | Predicted | Fixed | Missed | Score |',
    );
    lines.push(
      '|------:|-------|-----------|--------|:--------:|------|-------|-----------|-------|--------|------:|',
    );
    for (const a of problem.attempts) {
      const acc = a.status === 'pending' ? '⏳' : a.accepted ? '✅' : '❌';
      const filesStr = a.files.map((f) => `\`${f}\``).join(', ');
      lines.push(
        `| ${a.round} | ${escapeCell(a.policy_model)} | ${escapeCell(a.benchmark)} | ${a.status} | ${acc} | ${escapeCell(a.what)} | ${escapeCell(filesStr)} | ${escapeCell(a.predicted.join(', '))} | ${escapeCell(a.fixed.join(', '))} | ${escapeCell(a.missed.join(', '))} | ${a.passed}/${a.total} |`,
      );
    }
  }
  return lines.join('\n');
}

export class SimService {
  constructor(private readonly sync: VaultSync) {}

  runFilePath(runId: string): string {
    return path.join(this.sync.vaultPath, 'sim', 'runs', `${runId}.md`);
  }

  problemFilePath(runId: string, problemId: string, name: string): string {
    SafeIdSchema.parse(runId);
    SafeIdSchema.parse(problemId);
    const baseDir = path.resolve(this.sync.vaultPath, 'sim', 'problems');
    const target = path.resolve(baseDir, runId, `${problemId}-${slugify(name)}.md`);
    if (!target.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error(`Invalid problem path escapes vault: ${runId}/${problemId}`);
    }
    return target;
  }

  writeRunFile(run: SimRunRecord, problems: SimProblemRecord[], existingBody: string | null = null): void {
    const frontmatter = {
      id: run.id,
      kind: 'sim_run',
      domain: run.domain,
      benchmark: run.benchmark,
      policy_model: run.policy_model,
      next_id: run.next_id,
      carried_from: run.carried_from,
      aliases: run.aliases,
      created_at: run.created_at,
      updated_at: run.updated_at,
    };
    const autoSection = renderRunAutoSection(run, problems);
    const body = patchAutoSection(existingBody, autoSection);
    atomicWriteFile(run.file_path, serializeMarkdownDoc(frontmatter, body));
  }

  writeProblemFile(
    problem: SimProblemRecord,
    runFilePath: string,
    existingBody: string | null = null,
  ): void {
    const frontmatter = {
      id: problem.id,
      kind: 'sim_problem',
      run_id: problem.run_id,
      name: problem.name,
      opened_round: problem.opened_round,
      status: problem.status,
      merged_into: problem.merged_into,
      attempts: problem.attempts,
    };
    const autoSection = renderProblemAutoSection(problem, runFilePath);
    const body = patchAutoSection(existingBody, autoSection);
    atomicWriteFile(problem.file_path, serializeMarkdownDoc(frontmatter, body));
  }

  private readExistingBody(filePath: string): string | null {
    if (!fs.existsSync(filePath)) return null;
    try {
      return parseMarkdownDoc(fs.readFileSync(filePath, 'utf8')).body;
    } catch {
      return null;
    }
  }

  async initRun(input: InitRunInput): Promise<SimRunRecord> {
    SafeIdSchema.parse(input.run_id);

    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const filePath = this.runFilePath(input.run_id);
      if (this.sync.db.getSimRun(input.run_id) || fs.existsSync(filePath)) {
        throw new Error(`SIM run already exists: ${input.run_id}`);
      }

      const now = new Date().toISOString();
      const run: SimRunRecord = {
        id: input.run_id,
        kind: 'sim_run',
        domain: input.domain,
        benchmark: input.benchmark,
        policy_model: input.policy_model,
        next_id: 1,
        carried_from: null,
        aliases: {},
        created_at: now,
        updated_at: now,
        file_path: filePath,
      };

      this.writeRunFile(run, []);
      this.sync.ensureSynced();
      return this.sync.db.getSimRun(run.id)!;
    });
  }

  async carryOver(input: CarryOverInput): Promise<SimRunRecord> {
    SafeIdSchema.parse(input.source_run_id);
    SafeIdSchema.parse(input.target_run_id);

    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const sourceRun = this.sync.db.getSimRun(input.source_run_id);
      if (!sourceRun) {
        throw new Error(`Source SIM run not found: ${input.source_run_id}`);
      }
      const targetRunFilePath = this.runFilePath(input.target_run_id);
      if (this.sync.db.getSimRun(input.target_run_id) || fs.existsSync(targetRunFilePath)) {
        throw new Error(`Target SIM run already exists: ${input.target_run_id}`);
      }

      const sourceProblems = this.sync.db.getSimProblems(sourceRun.id, false);
      const now = new Date().toISOString();
      const carriedFrom: CarriedFrom = {
        arm: sourceRun.id,
        domain: sourceRun.domain,
        benchmark: sourceRun.benchmark,
        policy_model: sourceRun.policy_model,
        into: input.target_run_id,
      };

      const targetRun: SimRunRecord = {
        id: input.target_run_id,
        kind: 'sim_run',
        domain: input.domain,
        benchmark: input.benchmark,
        policy_model: input.policy_model,
        next_id: sourceRun.next_id,
        carried_from: carriedFrom,
        aliases: { ...sourceRun.aliases },
        created_at: now,
        updated_at: now,
        file_path: this.runFilePath(input.target_run_id),
      };

      const targetProblems: SimProblemRecord[] = sourceProblems.map((p) => {
        const cloned: SimProblemRecord = {
          ...p,
          run_id: targetRun.id,
          status: 'active', // Reset resolved/thrashing for reassessment on target setting
          merged_into: null,
          attempts: p.attempts.map((a) => ({
            ...a,
            files: [...a.files],
            predicted: [...a.predicted],
            fixed: [...a.fixed],
            missed: [...a.missed],
            regressed: [...a.regressed],
          })),
          file_path: this.problemFilePath(targetRun.id, p.id, p.name),
        };
        this.writeProblemFile(cloned, targetRun.file_path);
        return cloned;
      });

      this.writeRunFile(targetRun, targetProblems);
      this.sync.ensureSynced();
      return this.sync.db.getSimRun(targetRun.id)!;
    });
  }

  async recordPrediction(input: RecordPredictionInput): Promise<{
    problem_id: string;
    attempt_id: string;
    created_problem: boolean;
    exact_matched: boolean;
    similar_problems: Array<{ problem_id: string; name: string; similarity: number }>;
  }> {
    SafeIdSchema.parse(input.run_id);
    if (input.problem_id) SafeIdSchema.parse(input.problem_id);

    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const run = this.sync.db.getSimRun(input.run_id);
      if (!run) {
        throw new Error(`SIM run not found: ${input.run_id}`);
      }

      const problems = this.sync.db.getSimProblems(run.id, false);
      const now = new Date().toISOString();
      const attemptId = shortId('att');

      const attempt: SimAttemptRecord = {
        attempt_id: attemptId,
        round: input.round,
        sample: input.sample ?? 1,
        status: 'pending',
        accepted: false,
        backfilled: false,
        what: input.what,
        files: input.files,
        predicted: input.predicted,
        fixed: [],
        missed: [],
        regressed: [],
        passed: 0,
        total: 0,
        domain: run.domain,
        benchmark: run.benchmark,
        policy_model: run.policy_model,
        timestamp: now,
      };

      let targetProblem: SimProblemRecord | undefined;
      let createdProblem = false;
      let exactMatched = false;
      const similarProblems: Array<{ problem_id: string; name: string; similarity: number }> = [];

      if (input.problem_id) {
        const resolvedId = run.aliases[input.problem_id] ?? input.problem_id;
        targetProblem = problems.find((p) => p.id === resolvedId);
        if (!targetProblem) {
          throw new Error(`SIM problem not found in run ${run.id}: ${input.problem_id}`);
        }
      } else {
        const rootCause = input.root_cause?.trim();
        if (!rootCause) {
          throw new Error('Either problem_id or root_cause must be provided');
        }

        // Deterministic case-insensitive trimmed exact-match (Appendix D.1)
        const normalized = rootCause.toLowerCase();
        targetProblem = problems.find((p) => p.name.trim().toLowerCase() === normalized);
        if (targetProblem) {
          exactMatched = true;
        } else {
          // Upgrade #2: near-duplicate detection via FTS5 + Jaccard
          const ftsCandidates = this.sync.db.searchSimProblems(run.id, rootCause, 10).map((r) => r.record);
          const candidatePool = ftsCandidates.length > 0 ? ftsCandidates : problems;
          const seen = new Set<string>();
          for (const cand of candidatePool) {
            if (seen.has(cand.id)) continue;
            seen.add(cand.id);
            const sim = textSimilarity(rootCause, cand.name);
            if (sim >= NEAR_DUPLICATE_THRESHOLD) {
              similarProblems.push({
                problem_id: cand.id,
                name: cand.name,
                similarity: Number(sim.toFixed(4)),
              });
            }
          }
          similarProblems.sort((a, b) => b.similarity - a.similarity);

          const newId = `P${run.next_id}`;
          run.next_id += 1;
          createdProblem = true;
          targetProblem = {
            id: newId,
            kind: 'sim_problem',
            run_id: run.id,
            name: rootCause,
            opened_round: input.round,
            status: 'active',
            merged_into: null,
            attempts: [],
            file_path: this.problemFilePath(run.id, newId, rootCause),
          };
          problems.push(targetProblem);
        }
      }

      // Reopen resolved problem if cited again
      if (targetProblem.status === 'resolved') {
        targetProblem.status = 'active';
      }
      targetProblem.attempts.push(attempt);
      run.updated_at = now;

      this.writeProblemFile(targetProblem, run.file_path, this.readExistingBody(targetProblem.file_path));
      this.writeRunFile(run, problems, this.readExistingBody(run.file_path));
      this.sync.ensureSynced();

      return {
        problem_id: targetProblem.id,
        attempt_id: attemptId,
        created_problem: createdProblem,
        exact_matched: exactMatched,
        similar_problems: similarProblems,
      };
    });
  }

  async recordOutcome(input: RecordOutcomeInput): Promise<{
    problem_id: string;
    attempt_id: string;
    status: SimProblemStatus;
    prediction_precision: number | null;
    thrashing: boolean;
  }> {
    SafeIdSchema.parse(input.run_id);
    SafeIdSchema.parse(input.problem_id);
    SafeIdSchema.parse(input.attempt_id);
    if (input.passed > input.total) {
      throw new Error(`Invalid outcome score: passed (${input.passed}) cannot exceed total (${input.total})`);
    }

    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const run = this.sync.db.getSimRun(input.run_id);
      if (!run) {
        throw new Error(`SIM run not found: ${input.run_id}`);
      }

      const resolvedProblemId = run.aliases[input.problem_id] ?? input.problem_id;
      const problems = this.sync.db.getSimProblems(run.id, false);
      const problem = problems.find((p) => p.id === resolvedProblemId);
      if (!problem) {
        throw new Error(`SIM problem not found in run ${run.id}: ${input.problem_id}`);
      }

      const attempt = problem.attempts.find((a) => a.attempt_id === input.attempt_id);
      if (!attempt) {
        throw new Error(`Attempt not found on ${problem.id}: ${input.attempt_id}`);
      }
      if (attempt.status !== 'pending') {
        throw new Error(`Attempt ${attempt.attempt_id} on ${problem.id} is already completed and cannot be overwritten`);
      }

      const wasThrashing = problem.status === 'thrashing';
      const prevCompletedCurrent = problem.attempts.filter(
        (a) =>
          a.status === 'completed' &&
          a.attempt_id !== attempt.attempt_id &&
          a.domain === run.domain &&
          a.benchmark === run.benchmark &&
          a.policy_model === run.policy_model,
      );
      const prevAttempt = prevCompletedCurrent[prevCompletedCurrent.length - 1];

      attempt.status = 'completed';
      attempt.fixed = [...input.fixed];
      attempt.missed = [...input.missed];
      attempt.regressed = [...(input.regressed ?? [])];
      attempt.passed = input.passed;
      attempt.total = input.total;
      attempt.accepted = input.accepted;

      const precision = computePredictionPrecision(attempt.predicted, attempt.fixed);
      const thrashingNow = isThrashingInCurrentSetting(problem.attempts, run);

      const improvedWithoutRegression =
        attempt.accepted &&
        attempt.regressed.length === 0 &&
        prevAttempt !== undefined &&
        passRate(attempt) > passRate(prevAttempt);

      const autoResolve =
        attempt.accepted &&
        attempt.predicted.length > 0 &&
        attempt.missed.length === 0 &&
        attempt.regressed.length === 0;

      if (input.mark_resolved === true || (input.mark_resolved === undefined && autoResolve)) {
        problem.status = 'resolved';
      } else if (wasThrashing) {
        // Stay thrashing until an accepted attempt improves passed/total with zero regressions
        problem.status = improvedWithoutRegression ? 'active' : 'thrashing';
      } else if (thrashingNow && !improvedWithoutRegression) {
        problem.status = 'thrashing';
      } else {
        problem.status = 'active';
      }

      run.updated_at = new Date().toISOString();
      this.writeProblemFile(problem, run.file_path, this.readExistingBody(problem.file_path));
      this.writeRunFile(run, problems, this.readExistingBody(run.file_path));
      this.sync.ensureSynced();

      return {
        problem_id: problem.id,
        attempt_id: attempt.attempt_id,
        status: problem.status,
        prediction_precision: precision === null ? null : Number(precision.toFixed(6)),
        thrashing: problem.status === 'thrashing',
      };
    });
  }

  async mergeProblems(input: MergeProblemsInput): Promise<{
    target_problem_id: string;
    merged_attempts: number;
    aliases: Record<string, string>;
  }> {
    SafeIdSchema.parse(input.run_id);
    SafeIdSchema.parse(input.source_problem_id);
    SafeIdSchema.parse(input.target_problem_id);

    return withVaultLock(this.sync.vaultPath, () => {
      this.sync.ensureLayout();
      this.sync.ensureSynced();

      const run = this.sync.db.getSimRun(input.run_id);
      if (!run) {
        throw new Error(`SIM run not found: ${input.run_id}`);
      }

      const sourceId = run.aliases[input.source_problem_id] ?? input.source_problem_id;
      const targetId = run.aliases[input.target_problem_id] ?? input.target_problem_id;
      if (sourceId === targetId) {
        throw new Error(`Cannot merge problem ${sourceId} into itself`);
      }

      const allProblems = this.sync.db.getSimProblems(run.id, true);
      const source = allProblems.find((p) => p.id === sourceId && p.status !== 'merged');
      const target = allProblems.find((p) => p.id === targetId && p.status !== 'merged');
      if (!source) throw new Error(`Source problem not found or already merged: ${sourceId}`);
      if (!target) throw new Error(`Target problem not found or already merged: ${targetId}`);

      // Append all attempts chronologically without dropping any history
      const combined = [...target.attempts, ...source.attempts].sort((a, b) => {
        if (a.round !== b.round) return a.round - b.round;
        return a.timestamp.localeCompare(b.timestamp);
      });
      target.attempts = combined;
      target.opened_round = Math.min(target.opened_round, source.opened_round);

      source.status = 'merged';
      source.merged_into = target.id;

      // Update aliases transitively
      const updatedAliases: Record<string, string> = {};
      for (const [k, v] of Object.entries(run.aliases)) {
        updatedAliases[k] = v === source.id ? target.id : v;
      }
      updatedAliases[source.id] = target.id;
      run.aliases = updatedAliases;
      run.updated_at = new Date().toISOString();

      this.writeProblemFile(target, run.file_path, this.readExistingBody(target.file_path));
      this.writeProblemFile(source, run.file_path, this.readExistingBody(source.file_path));
      this.writeRunFile(run, allProblems, this.readExistingBody(run.file_path));
      this.sync.ensureSynced();

      return {
        target_problem_id: target.id,
        merged_attempts: target.attempts.length,
        aliases: { ...run.aliases },
      };
    });
  }

  getRun(runId: string): { run: SimRunRecord; problems: SimProblemRecord[] } {
    SafeIdSchema.parse(runId);
    this.sync.ensureSyncedRead();
    const run = this.sync.db.getSimRun(runId);
    if (!run) {
      throw new Error(`SIM run not found: ${runId}`);
    }
    const problems = this.sync.db.getSimProblems(runId, false);
    return { run, problems };
  }

  listRuns(): SimRunRecord[] {
    this.sync.ensureSyncedRead();
    return this.sync.db.getAllSimRuns();
  }

  getPendingAttemptsCount(): number {
    this.sync.ensureSyncedRead();
    const all = this.sync.db.getAllSimProblems(false);
    let count = 0;
    for (const p of all) {
      for (const a of p.attempts) {
        if (a.status === 'pending') count++;
      }
    }
    return count;
  }

  getThrashingProblems(): Array<{ run_id: string; problem_id: string; name: string }> {
    this.sync.ensureSyncedRead();
    const runs = this.sync.db.getAllSimRuns();
    const allProblems = this.sync.db.getAllSimProblems(false);

    const childrenByRun = new Map<string, SimRunRecord[]>();
    for (const run of runs) {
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

    const hasResolvedDescendant = (
      runId: string,
      problemId: string,
      visited = new Set<string>(),
    ): boolean => {
      const children = childrenByRun.get(runId) ?? [];
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const canonicalId = child.aliases[problemId] ?? problemId;
        const childProb = problemByKey.get(`${child.id}:${canonicalId}`);
        if (childProb?.status === 'resolved') return true;
        if (hasResolvedDescendant(child.id, canonicalId, visited)) return true;
      }
      return false;
    };

    return allProblems
      .filter((p) => p.status === 'thrashing' && !hasResolvedDescendant(p.run_id, p.id))
      .map((p) => ({ run_id: p.run_id, problem_id: p.id, name: p.name }));
  }

  getSync(): VaultSync {
    return this.sync;
  }
}
