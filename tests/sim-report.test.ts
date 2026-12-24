import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { SimService } from '../src/sim/sim-service.js';
import { exportSimJson, generateEvolutionReport, importSimJson } from '../src/sim/sim-report.js';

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

describe('Task 6: Appendix D.3 JSON Transfer & EVOLUTION.md Report', () => {
  it('test_strict_appendix_d3_export_matches_paper_schema', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Premature completion',
      what: 'Add gate',
      files: ['src/gate.ts'],
      predicted: ['t1', 't2'],
    });
    await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: ['t2'],
      passed: 18,
      total: 33,
      accepted: true,
    });

    // Rejected attempt
    const rej = await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      problem_id: p1.problem_id,
      what: 'Rejected tweak',
      files: ['src/gate.ts'],
      predicted: ['t2'],
    });
    await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: rej.problem_id,
      attempt_id: rej.attempt_id,
      fixed: [],
      missed: ['t2'],
      regressed: ['t1'],
      passed: 17,
      total: 33,
      accepted: false,
    });

    // Pending attempt
    await sim.recordPrediction({
      run_id: 'run_1',
      round: 3,
      problem_id: p1.problem_id,
      what: 'Pending attempt',
      files: ['src/gate.ts'],
      predicted: ['t2'],
    });

    // Merged problem
    const p2 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 4,
      root_cause: 'Duplicate problem',
      what: 'Merged edit',
      files: ['src/gate.ts'],
      predicted: ['t3'],
    });
    await sim.mergeProblems({ run_id: 'run_1', source_problem_id: p2.problem_id, target_problem_id: p1.problem_id });

    const { payload } = await exportSimJson(sim, dir, { run_id: 'run_1' });
    expect(Object.keys(payload).sort()).toEqual(['aliases', 'carried_from', 'next_id', 'problems']);
    expect(payload.aliases).toEqual({ P2: 'P1' });
    expect(payload.problems).toHaveLength(1);
    expect(payload.problems[0]!.attempts).toHaveLength(1);
    expect(payload.problems[0]!.attempts[0]!.accepted).toBe(true);
    expect('_evo' in payload).toBe(false);
    expect('_evo' in payload.problems[0]!).toBe(false);
    expect('_evo' in payload.problems[0]!.attempts[0]!).toBe(false);
    sync.close();
  });

  it('test_extensions_roundtrip_and_save_to_vault', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_src', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_src',
      round: 1,
      root_cause: 'Output schema drift',
      what: 'Enforce JSON schema',
      files: ['src/out.ts'],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'run_src',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: [],
      missed: ['t1'],
      regressed: ['t0'],
      passed: 14,
      total: 20,
      accepted: false,
    });

    const exported = await exportSimJson(sim, dir, {
      run_id: 'run_src',
      include_extensions: true,
      include_rejected: true,
      save_to_vault: true,
    });
    expect(exported.saved_path).toBe(path.join(dir, 'sim', 'exports', 'run_src.json'));
    expect(fs.existsSync(exported.saved_path!)).toBe(true);

    const imported = await importSimJson(sim, {
      run_id: 'run_imported',
      payload: exported.payload,
    });
    expect(imported.imported_problems).toBe(1);
    expect(imported.imported_attempts).toBe(1);

    const loaded = sim.getRun('run_imported');
    expect(loaded.run.policy_model).toBe('gemini-2.5-pro');
    expect(loaded.problems[0]!.attempts[0]!.regressed).toEqual(['t0']);
    expect(loaded.problems[0]!.attempts[0]!.accepted).toBe(false);

    // Conflict handling
    await expect(
      importSimJson(sim, { run_id: 'run_imported', payload: exported.payload, on_conflict: 'error' }),
    ).rejects.toThrow();

    const overwritten = await importSimJson(sim, {
      run_id: 'run_imported',
      payload: exported.payload,
      on_conflict: 'overwrite',
    });
    expect(overwritten.imported_problems).toBe(1);
    sync.close();
  });

  it('test_evolution_report_mermaid_and_scorecard', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_claude', domain: 'coding', benchmark: 'tb2.1', policy_model: 'claude-opus-4' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_claude',
      round: 1,
      root_cause: 'Broken "quotes" [and] (parens)\nnewline issue',
      what: 'Fix escaping',
      files: ['src/escape.ts'],
      predicted: ['t1', 't2'],
    });
    await sim.recordOutcome({
      run_id: 'run_claude',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: ['t2'],
      passed: 16,
      total: 20,
      accepted: true,
    });

    await sim.carryOver({
      source_run_id: 'run_claude',
      target_run_id: 'run_gemini',
      domain: 'coding',
      benchmark: 'tb4',
      policy_model: 'gemini-2.5-pro',
    });

    const p2 = await sim.recordPrediction({
      run_id: 'run_gemini',
      round: 1,
      problem_id: 'P1',
      what: 'Adapt escaping for TB4',
      files: ['src/escape.ts'],
      predicted: ['t2'],
    });
    await sim.recordOutcome({
      run_id: 'run_gemini',
      problem_id: 'P1',
      attempt_id: p2.attempt_id,
      fixed: ['t2'],
      missed: [],
      passed: 19,
      total: 20,
      accepted: true,
    });

    const report = await generateEvolutionReport(sim, dir);
    expect(report.path).toBe(path.join(dir, 'EVOLUTION.md'));
    expect(fs.existsSync(report.path)).toBe(true);
    expect(report.markdown).toContain('```mermaid');
    expect(report.markdown).toContain('flowchart LR');
    expect(report.markdown).toContain('run_claude');
    expect(report.markdown).toContain('run_gemini');
    expect(report.markdown).toContain('Cross-Model Scorecard');
    expect(report.markdown).toContain('sim/problems/run_gemini/P1-');

    const claudeScore = report.scorecard.find((s) => s.policy_model === 'claude-opus-4');
    const geminiScore = report.scorecard.find((s) => s.policy_model === 'gemini-2.5-pro');
    expect(claudeScore?.avg_precision).toBeCloseTo(0.5, 5);
    expect(geminiScore?.avg_precision).toBeCloseTo(1.0, 5);
    expect(geminiScore?.best_pass_rate).toBeCloseTo(0.95, 5);
    sync.close();
  });

  it('test_extensions_export_preserves_merged_problems_and_import_guards_malformed_and_dotdot', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_merge', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_merge',
      round: 1,
      root_cause: 'Canonical issue',
      what: 'Fix 1',
      files: ['a.ts'],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'run_merge',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: [],
      passed: 10,
      total: 10,
      accepted: true,
    });

    const p2 = await sim.recordPrediction({
      run_id: 'run_merge',
      round: 2,
      root_cause: 'Duplicate issue',
      what: 'Fix 2',
      files: ['b.ts'],
      predicted: ['t2'],
    });
    await sim.mergeProblems({ run_id: 'run_merge', source_problem_id: p2.problem_id, target_problem_id: p1.problem_id });

    const ext = await exportSimJson(sim, dir, { run_id: 'run_merge', include_extensions: true });
    expect(ext.payload.problems.some((p) => p.id === 'P2' && p._evo?.status === 'merged' && p._evo?.merged_into === 'P1')).toBe(true);

    // Reject ".." on overwrite so sim/ is never deleted
    await expect(
      importSimJson(sim, { run_id: '..', payload: ext.payload, on_conflict: 'overwrite' }),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'sim', 'runs', 'run_merge.md'))).toBe(true);

    // Reject overwriting a malformed run file when on_conflict === 'error'
    const brokenPath = path.join(dir, 'sim', 'runs', 'malformed_run.md');
    fs.writeFileSync(brokenPath, '---\nid: [invalid\n---\nKeep me\n', 'utf8');
    await expect(
      importSimJson(sim, { run_id: 'malformed_run', payload: ext.payload, on_conflict: 'error' }),
    ).rejects.toThrow(/already exists/i);
    expect(fs.readFileSync(brokenPath, 'utf8')).toContain('Keep me');
    sync.close();
  });

  it('test_evolution_report_excludes_superseded_thrashing_resolved_in_child_run', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_a', domain: 'coding', benchmark: 'b1', policy_model: 'qwen4' });

    let probId = '';
    for (let r = 1; r <= 3; r++) {
      const pred = await sim.recordPrediction({
        run_id: 'run_a',
        round: r,
        ...(probId ? { problem_id: probId } : { root_cause: 'Stuck verifier loop' }),
        what: `Try ${r}`,
        files: ['src/runner.ts'],
        predicted: ['t2'],
      });
      probId = pred.problem_id;
      await sim.recordOutcome({
        run_id: 'run_a',
        problem_id: probId,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['t2'],
        passed: 10,
        total: 20,
        accepted: true,
      });
    }

    await sim.carryOver({
      source_run_id: 'run_a',
      target_run_id: 'run_b',
      domain: 'coding',
      benchmark: 'b2',
      policy_model: 'gemini-2.5-pro',
    });

    const predB = await sim.recordPrediction({
      run_id: 'run_b',
      round: 1,
      problem_id: 'P1',
      what: 'Structured JSON gate',
      files: ['src/runner.ts'],
      predicted: ['t2'],
    });
    await sim.recordOutcome({
      run_id: 'run_b',
      problem_id: 'P1',
      attempt_id: predB.attempt_id,
      fixed: ['t2'],
      missed: [],
      passed: 18,
      total: 20,
      accepted: true,
    });

    const report = await generateEvolutionReport(sim, dir);
    const thrashSection = report.markdown.split('## Thrashing Alerts')[1]?.split('## Active Problems')[0] ?? '';
    expect(thrashSection).toContain('_No active thrashing problems._');
    expect(thrashSection).not.toContain('run_a');
    expect(report.markdown).toContain('previously thrashing in `run_a`');
    sync.close();
  });

  it('test_evolution_report_excludes_superseded_active_problems_from_parent_runs', async () => {
    const { dir, sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'b1', policy_model: 'opencode/qwen4' });
    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Three-bug ledger defect',
      what: 'Fix bug 1',
      files: ['app/ledger.mjs'],
      predicted: ['bug1', 'bug2'],
    });
    await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['bug1'],
      missed: ['bug2', 'bug3'],
      passed: 1,
      total: 3,
      accepted: true,
    });

    await sim.carryOver({
      source_run_id: 'run_1',
      target_run_id: 'run_2',
      domain: 'coding',
      benchmark: 'b1',
      policy_model: 'claude/qwen4',
    });
    const p2 = await sim.recordPrediction({
      run_id: 'run_2',
      round: 1,
      problem_id: 'P1',
      what: 'Fix bug 2',
      files: ['app/ledger.mjs'],
      predicted: ['bug2'],
    });
    await sim.recordOutcome({
      run_id: 'run_2',
      problem_id: 'P1',
      attempt_id: p2.attempt_id,
      fixed: ['bug2'],
      missed: ['bug3'],
      passed: 2,
      total: 3,
      accepted: true,
      mark_resolved: false,
    });

    // While run_2 is still active, only run_2 (not superseded run_1) should appear in Active Problems
    const midReport = await generateEvolutionReport(sim, dir);
    const midActive = midReport.markdown.split('## Active Problems')[1]?.split('## Resolved Problems')[0] ?? '';
    expect(midActive).toContain('run_2');
    expect(midActive).not.toContain('run_1');

    // Once carried over to run_3 and resolved, Active Problems should be empty
    await sim.carryOver({
      source_run_id: 'run_2',
      target_run_id: 'run_3',
      domain: 'coding',
      benchmark: 'b1',
      policy_model: 'antigravity-cli',
    });
    const p3 = await sim.recordPrediction({
      run_id: 'run_3',
      round: 1,
      problem_id: 'P1',
      what: 'Fix bug 3',
      files: ['app/ledger.mjs'],
      predicted: ['bug3'],
    });
    await sim.recordOutcome({
      run_id: 'run_3',
      problem_id: 'P1',
      attempt_id: p3.attempt_id,
      fixed: ['bug3'],
      missed: [],
      passed: 3,
      total: 3,
      accepted: true,
    });

    const finalReport = await generateEvolutionReport(sim, dir);
    const finalActive = finalReport.markdown.split('## Active Problems')[1]?.split('## Resolved Problems')[0] ?? '';
    expect(finalActive).toContain('_No active problems._');
    expect(finalActive).not.toContain('run_1');
    expect(finalActive).not.toContain('run_2');
    expect(finalReport.markdown).toContain('run_3');
    sync.close();
  });
});
