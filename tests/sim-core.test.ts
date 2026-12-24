import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { SimService } from '../src/sim/sim-service.js';

const vaults: string[] = [];
function setup() {
  const dir = createTempVault();
  vaults.push(dir);
  const sync = new VaultSync(dir);
  sync.ensureLayout();
  const sim = new SimService(sync);
  return { dir, sync, sim };
}

afterEach(() => {
  while (vaults.length > 0) cleanupTempVault(vaults.pop()!);
});

describe('Task 4: SIM Core Service', () => {
  it('test_init_run_and_reject_path_traversal_id', async () => {
    const { sync, sim } = setup();

    await expect(
      sim.initRun({
        run_id: '../escape',
        domain: 'coding',
        benchmark: 'tb4',
        policy_model: 'gemini-2.5-pro',
      }),
    ).rejects.toThrow();

    const run = await sim.initRun({
      run_id: 'run_1',
      domain: 'coding',
      benchmark: 'tb4',
      policy_model: 'gemini-2.5-pro',
    });
    expect(run.id).toBe('run_1');
    expect(run.next_id).toBe(1);
    expect(sim.listRuns()).toHaveLength(1);
    sync.close();
  });

  it('test_prediction_exact_match_and_near_duplicate_suggestions', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb2.1', policy_model: 'claude-opus-4' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Premature completion before verifier passes',
      what: 'Add completion gate',
      files: ['src/gate.ts'],
      predicted: ['t1', 't2'],
    });
    expect(p1.problem_id).toBe('P1');
    expect(p1.created_problem).toBe(true);
    expect(p1.exact_matched).toBe(false);

    const exact = await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      root_cause: '  premature completion before verifier passes ',
      what: 'Tighten gate exit check',
      files: ['src/gate.ts'],
      predicted: ['t2'],
    });
    expect(exact.problem_id).toBe('P1');
    expect(exact.created_problem).toBe(false);
    expect(exact.exact_matched).toBe(true);

    const nearDup = await sim.recordPrediction({
      run_id: 'run_1',
      round: 3,
      root_cause: 'Premature completion without running verifier',
      what: 'Require verifier call',
      files: ['src/gate.ts'],
      predicted: ['t3'],
    });
    expect(nearDup.problem_id).toBe('P2');
    expect(nearDup.created_problem).toBe(true);
    expect(nearDup.similar_problems.some((s) => s.problem_id === 'P1' && s.similarity >= 0.45)).toBe(true);
    expect(sim.getPendingAttemptsCount()).toBe(3);
    sync.close();
  });

  it('test_outcome_calibration_zero_division_and_auto_resolve', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    // Zero-division edge case: predicted: [], total: 0
    const predZero = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Empty prediction edge case',
      what: 'Exploratory refactor',
      files: ['src/a.ts'],
      predicted: [],
    });
    const outZero = await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: predZero.problem_id,
      attempt_id: predZero.attempt_id,
      fixed: [],
      missed: [],
      passed: 0,
      total: 0,
      accepted: true,
    });
    expect(outZero.prediction_precision).toBeNull();
    expect(outZero.status).toBe('active'); // predicted empty -> not auto-resolved

    // Partial precision: 1/2 = 0.5
    const predHalf = await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      problem_id: predZero.problem_id,
      what: 'Fix parser',
      files: ['src/parser.ts'],
      predicted: ['t1', 't2'],
    });
    const outHalf = await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: predHalf.problem_id,
      attempt_id: predHalf.attempt_id,
      fixed: ['t1'],
      missed: ['t2'],
      passed: 10,
      total: 20,
      accepted: true,
    });
    expect(outHalf.prediction_precision).toBeCloseTo(0.5, 5);
    expect(outHalf.status).toBe('active');

    // Full fix auto-resolves
    const predFull = await sim.recordPrediction({
      run_id: 'run_1',
      round: 3,
      problem_id: predZero.problem_id,
      what: 'Complete parser fix',
      files: ['src/parser.ts'],
      predicted: ['t2'],
    });
    const outFull = await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: predFull.problem_id,
      attempt_id: predFull.attempt_id,
      fixed: ['t2'],
      missed: [],
      regressed: [],
      passed: 15,
      total: 20,
      accepted: true,
    });
    expect(outFull.prediction_precision).toBe(1.0);
    expect(outFull.status).toBe('resolved');

    // Subsequent prediction citing resolved problem reopens it to active
    await sim.recordPrediction({
      run_id: 'run_1',
      round: 4,
      problem_id: predZero.problem_id,
      what: 'Handle new edge case',
      files: ['src/parser.ts'],
      predicted: ['t9'],
    });
    const { problems } = sim.getRun('run_1');
    expect(problems.find((p) => p.id === predZero.problem_id)?.status).toBe('active');
    sync.close();
  });

  it('test_anti_thrashing_scope_and_recovery', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    let problemId = '';
    for (let round = 1; round <= 3; round++) {
      const pred = await sim.recordPrediction({
        run_id: 'run_1',
        round,
        ...(problemId ? { problem_id: problemId } : { root_cause: 'Deadlock on shell timeout' }),
        what: `Attempt ${round}`,
        files: ['src/shell.ts'],
        predicted: ['t5'],
      });
      problemId = pred.problem_id;
      const out = await sim.recordOutcome({
        run_id: 'run_1',
        problem_id: problemId,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['t5'],
        passed: 10,
        total: 20,
        accepted: true,
      });
      if (round < 3) {
        expect(out.thrashing).toBe(false);
      } else {
        expect(out.thrashing).toBe(true);
        expect(out.status).toBe('thrashing');
      }
    }

    expect(sim.getThrashingProblems()).toHaveLength(1);

    // 4th accepted attempt strictly improves passed/total with no regressions -> clears thrashing
    const pred4 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 4,
      problem_id: problemId,
      what: 'Replace polling with evented timeout',
      files: ['src/shell.ts'],
      predicted: ['t5', 't6'],
    });
    const out4 = await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: problemId,
      attempt_id: pred4.attempt_id,
      fixed: ['t5'],
      missed: ['t6'],
      regressed: [],
      passed: 14,
      total: 20,
      accepted: true,
    });
    expect(out4.thrashing).toBe(false);
    expect(out4.status).toBe('active');
    expect(sim.getThrashingProblems()).toHaveLength(0);
    sync.close();
  });

  it('test_carry_over_resets_statuses_and_isolates_thrashing', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'src_claude', domain: 'coding', benchmark: 'tb2.1', policy_model: 'claude-opus-4' });

    // Create a resolved problem P1
    const p1 = await sim.recordPrediction({
      run_id: 'src_claude',
      round: 1,
      root_cause: 'Missing schema check',
      what: 'Add schema validator',
      files: ['src/schema.ts'],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'src_claude',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: [],
      passed: 12,
      total: 20,
      accepted: true,
    });

    // Create a thrashing problem P2
    let p2Id = '';
    for (let r = 1; r <= 3; r++) {
      const pred = await sim.recordPrediction({
        run_id: 'src_claude',
        round: r,
        ...(p2Id ? { problem_id: p2Id } : { root_cause: 'Command transport escaping' }),
        what: `Escaping fix ${r}`,
        files: ['src/transport.ts'],
        predicted: ['t2'],
      });
      p2Id = pred.problem_id;
      await sim.recordOutcome({
        run_id: 'src_claude',
        problem_id: p2Id,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['t2'],
        passed: 10,
        total: 20,
        accepted: true,
      });
    }

    // Carry over to Gemini
    const targetRun = await sim.carryOver({
      source_run_id: 'src_claude',
      target_run_id: 'tgt_gemini',
      domain: 'coding',
      benchmark: 'tb2.1',
      policy_model: 'gemini-2.5-pro',
    });
    expect(targetRun.carried_from).toEqual({
      arm: 'src_claude',
      domain: 'coding',
      benchmark: 'tb2.1',
      policy_model: 'claude-opus-4',
      into: 'tgt_gemini',
    });

    const target = sim.getRun('tgt_gemini');
    expect(target.problems.every((p) => p.status === 'active')).toBe(true);

    // Source remains untouched
    const source = sim.getRun('src_claude');
    expect(source.problems.find((p) => p.id === 'P1')?.status).toBe('resolved');
    expect(source.problems.find((p) => p.id === 'P2')?.status).toBe('thrashing');

    // 1 failed attempt on P2 in Gemini must NOT trigger thrashing from Claude's 3 attempts
    const gPred = await sim.recordPrediction({
      run_id: 'tgt_gemini',
      round: 1,
      problem_id: 'P2',
      what: 'Gemini escaping attempt 1',
      files: ['src/transport.ts'],
      predicted: ['t2'],
    });
    const gOut = await sim.recordOutcome({
      run_id: 'tgt_gemini',
      problem_id: 'P2',
      attempt_id: gPred.attempt_id,
      fixed: [],
      missed: ['t2'],
      passed: 10,
      total: 20,
      accepted: true,
    });
    expect(gOut.thrashing).toBe(false);
    expect(gOut.status).toBe('active');
    sync.close();
  });

  it('test_merge_problems_preserves_all_attempts_and_transitive_aliases', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Root cause alpha',
      what: 'Edit 1',
      files: ['a.ts'],
      predicted: ['t1'],
    });
    const p2 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      root_cause: 'Root cause beta',
      what: 'Edit 2',
      files: ['b.ts'],
      predicted: ['t2'],
    });
    const p3 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 3,
      root_cause: 'Root cause gamma',
      what: 'Edit 3',
      files: ['c.ts'],
      predicted: ['t3'],
    });

    await sim.mergeProblems({ run_id: 'run_1', source_problem_id: p3.problem_id, target_problem_id: p2.problem_id });
    const merged = await sim.mergeProblems({
      run_id: 'run_1',
      source_problem_id: p2.problem_id,
      target_problem_id: p1.problem_id,
    });

    expect(merged.target_problem_id).toBe('P1');
    expect(merged.merged_attempts).toBe(3);
    expect(merged.aliases).toEqual({ P3: 'P1', P2: 'P1' });

    const { problems } = sim.getRun('run_1');
    expect(problems).toHaveLength(1);
    expect(problems[0]!.attempts.map((a) => a.round)).toEqual([1, 2, 3]);

    const mergedP2 = sync.db.getSimProblem('run_1', 'P2');
    expect(mergedP2?.status).toBe('merged');
    expect(mergedP2?.merged_into).toBe('P1');
    sync.close();
  });

  it('test_rejects_dot_and_dotdot_ids_and_invalid_passed_gt_total', async () => {
    const { sync, sim } = setup();

    await expect(
      sim.initRun({ run_id: '.', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' }),
    ).rejects.toThrow();
    await expect(
      sim.initRun({ run_id: '..', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' }),
    ).rejects.toThrow();

    await sim.initRun({ run_id: 'run_valid', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });
    const pred = await sim.recordPrediction({
      run_id: 'run_valid',
      round: 1,
      root_cause: 'Score validation check',
      what: 'Edit',
      files: ['a.ts'],
      predicted: ['t1'],
    });

    await expect(
      sim.recordOutcome({
        run_id: 'run_valid',
        problem_id: pred.problem_id,
        attempt_id: pred.attempt_id,
        fixed: ['t1'],
        missed: [],
        passed: 25,
        total: 20,
        accepted: true,
      }),
    ).rejects.toThrow(/passed.*total/i);
    sync.close();
  });

  it('test_record_outcome_rejects_completed_overwrite_and_rejected_cannot_clear_thrashing', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    let problemId = '';
    let firstAttemptId = '';
    for (let r = 1; r <= 3; r++) {
      const pred = await sim.recordPrediction({
        run_id: 'run_1',
        round: r,
        ...(problemId ? { problem_id: problemId } : { root_cause: 'Thrashing lockup' }),
        what: `Attempt ${r}`,
        files: ['src/x.ts'],
        predicted: ['t1'],
      });
      problemId = pred.problem_id;
      if (r === 1) firstAttemptId = pred.attempt_id;
      await sim.recordOutcome({
        run_id: 'run_1',
        problem_id: problemId,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['t1'],
        passed: 10,
        total: 20,
        accepted: true,
      });
    }

    // Attempting to overwrite an already-completed attempt must fail
    await expect(
      sim.recordOutcome({
        run_id: 'run_1',
        problem_id: problemId,
        attempt_id: firstAttemptId,
        fixed: ['t1'],
        missed: [],
        passed: 20,
        total: 20,
        accepted: true,
      }),
    ).rejects.toThrow(/already completed/i);

    // A rejected candidate with a higher score must NOT clear thrashing status
    const rejPred = await sim.recordPrediction({
      run_id: 'run_1',
      round: 4,
      problem_id: problemId,
      what: 'Rejected higher-score candidate',
      files: ['src/x.ts'],
      predicted: ['t1'],
    });
    const rejOut = await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: problemId,
      attempt_id: rejPred.attempt_id,
      fixed: [],
      missed: ['t1'],
      passed: 15,
      total: 20,
      accepted: false,
    });
    expect(rejOut.thrashing).toBe(true);
    expect(rejOut.status).toBe('thrashing');
    sync.close();
  });

  it('test_init_and_carry_over_do_not_overwrite_malformed_run_file_on_disk', async () => {
    const { dir, sync, sim } = setup();
    const fs = await import('node:fs');
    const path = await import('node:path');

    const brokenRunPath = path.join(dir, 'sim', 'runs', 'broken_run.md');
    fs.writeFileSync(brokenRunPath, '---\nid: [broken\n---\nHuman notes to preserve\n', 'utf8');

    await expect(
      sim.initRun({ run_id: 'broken_run', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' }),
    ).rejects.toThrow(/already exists/i);
    expect(fs.readFileSync(brokenRunPath, 'utf8')).toContain('Human notes to preserve');

    await sim.initRun({ run_id: 'good_src', domain: 'coding', benchmark: 'tb2.1', policy_model: 'claude-opus-4' });
    await expect(
      sim.carryOver({
        source_run_id: 'good_src',
        target_run_id: 'broken_run',
        domain: 'coding',
        benchmark: 'tb4',
        policy_model: 'gemini-2.5-pro',
      }),
    ).rejects.toThrow(/already exists/i);
    expect(fs.readFileSync(brokenRunPath, 'utf8')).toContain('Human notes to preserve');
    sync.close();
  });
});
