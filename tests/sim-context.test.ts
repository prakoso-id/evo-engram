import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { SimService } from '../src/sim/sim-service.js';
import { APPENDIX_D2_RULES, buildProposerPrompt, buildSelectorPrompt } from '../src/sim/guidance.js';
import { buildSimContext } from '../src/sim/sim-context.js';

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

const EXPECTED_RULES = [
  'Treat entries as prior experience, with flexibility to choose a different edit.',
  'Check the domain, benchmark, and model behind each entry.',
  'Start with an existing diagnosis when it explains the current failure.',
  'Reuse the rationale and reassess the edit after a benchmark or model change.',
  'Revise, replace, or override a harness modification when new evidence warrants it.',
  'Revisit a tested direction only when new evidence justifies it.',
  'Create a new problem entry when existing diagnoses do not explain the failure.',
  'Give task-specific evidence more weight in similar settings and less when both benchmark and model change.',
];

describe('Task 5: SIM Guidance & Context Builder', () => {
  it('test_verbatim_appendix_d2_rules_in_full_and_problem_only', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    expect(APPENDIX_D2_RULES).toEqual(EXPECTED_RULES);

    const full = buildSimContext(sim, { run_id: 'run_1', mode: 'full' });
    const probOnly = buildSimContext(sim, { run_id: 'run_1', mode: 'problem_only' });
    const none = buildSimContext(sim, { run_id: 'run_1', mode: 'none' });

    for (const rule of EXPECTED_RULES) {
      expect(full.context).toContain(rule);
      expect(probOnly.context).toContain(rule);
      expect(none.context).not.toContain(rule);
    }

    expect(buildProposerPrompt(full.context, 'run_1')).toContain('sim_record_prediction');
    expect(buildSelectorPrompt(full.context, 'run_1')).toContain('sim_record_outcome');
    sync.close();
  });

  it('test_ablation_modes_and_pending_exclusion', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Premature completion before verifier passes',
      what: 'Add completion gate verifying exit code 0',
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

    // Abandoned pending attempt
    await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      problem_id: p1.problem_id,
      what: 'ABANDONED_PENDING_EDIT',
      files: ['src/pending.ts'],
      predicted: ['t9'],
    });

    const full = buildSimContext(sim, { run_id: 'run_1', mode: 'full' });
    expect(full.context).toContain('Premature completion before verifier passes');
    expect(full.context).toContain('Add completion gate verifying exit code 0');
    expect(full.context).toContain('src/gate.ts');
    expect(full.context).toContain('18/33');
    expect(full.context).toContain('gemini-2.5-pro');
    expect(full.context).not.toContain('ABANDONED_PENDING_EDIT');

    const probOnly = buildSimContext(sim, { run_id: 'run_1', mode: 'problem_only' });
    expect(probOnly.context).toContain('P1');
    expect(probOnly.context).toContain('Premature completion before verifier passes');
    expect(probOnly.context).not.toContain('Add completion gate verifying exit code 0');
    expect(probOnly.context).not.toContain('18/33');

    const none = buildSimContext(sim, { run_id: 'run_1', mode: 'none' });
    expect(none.context).not.toContain('Premature completion before verifier passes');
    expect(none.problem_count).toBe(0);
    sync.close();
  });

  it('test_rejected_attempts_compact_note_vs_full', async () => {
    const { sync, sim } = setup();
    await sim.initRun({ run_id: 'run_1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });

    const p1 = await sim.recordPrediction({
      run_id: 'run_1',
      round: 1,
      root_cause: 'Shell parsing failure',
      what: 'Accepted shell quote parser',
      files: ['src/parser.ts'],
      predicted: ['t1', 't2'],
    });
    await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: ['t2'],
      passed: 12,
      total: 20,
      accepted: true,
    });

    const rej = await sim.recordPrediction({
      run_id: 'run_1',
      round: 2,
      problem_id: p1.problem_id,
      what: 'REJECTED_REGEX_HACK_DETAIL',
      files: ['src/hack.ts'],
      predicted: ['t2'],
    });
    await sim.recordOutcome({
      run_id: 'run_1',
      problem_id: rej.problem_id,
      attempt_id: rej.attempt_id,
      fixed: [],
      missed: ['t2'],
      regressed: ['t1'],
      passed: 11,
      total: 20,
      accepted: false,
    });

    const defaultCtx = buildSimContext(sim, { run_id: 'run_1', mode: 'full' });
    expect(defaultCtx.context).toContain('Accepted shell quote parser');
    expect(defaultCtx.context).toContain('rejected direction');
    expect(defaultCtx.context).not.toContain('src/hack.ts');

    const withRej = buildSimContext(sim, { run_id: 'run_1', mode: 'full', include_rejected: true });
    expect(withRej.context).toContain('[rejected]');
    expect(withRej.context).toContain('REJECTED_REGEX_HACK_DETAIL');
    expect(withRej.context).toContain('src/hack.ts');
    sync.close();
  });

  it('test_token_budgeted_compression_and_provenance_priority', async () => {
    const { sync, sim } = setup();
    // Source run with 8 verbose resolved problems in another domain/model
    await sim.initRun({ run_id: 'src_other', domain: 'workspace', benchmark: 'gdpval', policy_model: 'claude-opus-4' });
    for (let i = 1; i <= 8; i++) {
      const pred = await sim.recordPrediction({
        run_id: 'src_other',
        round: i,
        root_cause: `Cross-domain workspace issue ${i}`,
        what: `Very verbose source rationale ${i}: `.repeat(8),
        files: [`src/workspace/mod_${i}.ts`],
        predicted: [`w_${i}`],
      });
      await sim.recordOutcome({
        run_id: 'src_other',
        problem_id: pred.problem_id,
        attempt_id: pred.attempt_id,
        fixed: [`w_${i}`],
        missed: [],
        passed: 15,
        total: 20,
        accepted: true,
      });
    }

    // Carry over to target coding/gemini run
    await sim.carryOver({
      source_run_id: 'src_other',
      target_run_id: 'tgt_gemini',
      domain: 'coding',
      benchmark: 'tb4',
      policy_model: 'gemini-2.5-pro',
    });

    // Add an alias P10 -> P1 by creating & merging
    const pAlias = await sim.recordPrediction({
      run_id: 'tgt_gemini',
      round: 1,
      root_cause: 'Alias duplicate issue',
      what: 'Alias edit',
      files: ['src/a.ts'],
      predicted: ['a1'],
    });
    await sim.mergeProblems({ run_id: 'tgt_gemini', source_problem_id: pAlias.problem_id, target_problem_id: 'P1' });

    // Create a thrashing problem in target setting
    let thrashId = '';
    for (let r = 1; r <= 3; r++) {
      const pred = await sim.recordPrediction({
        run_id: 'tgt_gemini',
        round: r,
        ...(thrashId ? { problem_id: thrashId } : { root_cause: 'Critical target deadlock bug' }),
        what: `Target deadlock fix attempt ${r} with explicit stack trace check`,
        files: ['src/target/deadlock.ts'],
        predicted: ['tb4_9'],
      });
      thrashId = pred.problem_id;
      await sim.recordOutcome({
        run_id: 'tgt_gemini',
        problem_id: thrashId,
        attempt_id: pred.attempt_id,
        fixed: [],
        missed: ['tb4_9'],
        passed: 10,
        total: 33,
        accepted: true,
      });
    }

    const res = buildSimContext(sim, { run_id: 'tgt_gemini', mode: 'full', max_tokens: 550 });
    expect(res.compressed).toBe(true);
    expect(res.thrashing_problems).toContain(thrashId);
    expect(res.context).toContain('ANTI-THRASHING WARNING');
    expect(res.context).toContain('Target deadlock fix attempt 3 with explicit stack trace check');
    expect(res.context).toContain('P1');
    expect(res.context).toContain('Cross-domain workspace issue 1');
    expect(res.context).toContain(pAlias.problem_id); // alias preserved
    expect(res.estimated_tokens).toBeLessThanOrEqual(700); // within tight budget + verbatim header
    sync.close();
  });
});
