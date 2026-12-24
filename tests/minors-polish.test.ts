import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { patchAutoSection, AUTO_START, AUTO_END } from '../src/vault/markdown.js';
import { textSimilarity } from '../src/memory/scoring.js';
import { VaultSync } from '../src/vault/sync.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { SimService } from '../src/sim/sim-service.js';
import { buildSimContext } from '../src/sim/sim-context.js';
import { generateEvolutionReport } from '../src/sim/sim-report.js';
import { createEvoEngramServer } from '../src/mcp/server.js';
import { resolveVaultPath } from '../src/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vaults: string[] = [];
function makeVault(): string {
  const dir = createTempVault();
  vaults.push(dir);
  return dir;
}

afterEach(() => {
  while (vaults.length > 0) cleanupTempVault(vaults.pop()!);
});

describe('13 Minor Polish Fixes', () => {
  it('#1 & #2: distinct Mermaid node IDs for run-1 vs run.1, escaped Mermaid/Markdown links & table cells', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    sync.ensureLayout();
    const sim = new SimService(sync);

    await sim.initRun({ run_id: 'run-1', domain: 'coding', benchmark: 'tb#1;{x}', policy_model: 'model|a\n1' });
    const p1 = await sim.recordPrediction({
      run_id: 'run-1',
      round: 1,
      root_cause: 'Fix [bracketed] link title',
      what: 'Edit',
      files: ['a.ts'],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'run-1',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: ['t1'],
      missed: [],
      passed: 1,
      total: 1,
      accepted: true,
    });

    await sim.carryOver({
      source_run_id: 'run-1',
      target_run_id: 'run.1',
      domain: 'coding',
      benchmark: 'tb2<y>',
      policy_model: 'model-b',
    });

    const report = await generateEvolutionReport(sim, dir);
    // #1: run-1 and run.1 must produce two distinct Mermaid node IDs connected by carry-over edge
    const nodeMatches = [...report.markdown.matchAll(/^\s+(n_[a-zA-Z0-9_]+)\["/gm)].map((m) => m[1]);
    expect(nodeMatches.length).toBe(2);
    expect(new Set(nodeMatches).size).toBe(2);

    // #2: Mermaid node labels strip # ; { } < > and Markdown links escape [ ] and tables escape | / newline
    const mermaidBlock = report.markdown.match(/```mermaid[\s\S]*?```/)?.[0] ?? '';
    const labels = [...mermaidBlock.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    expect(labels.length).toBeGreaterThanOrEqual(2);
    for (const label of labels) {
      expect(label).not.toMatch(/[#;{}<>]/);
    }
    expect(report.markdown).toContain('Fix \\[bracketed\\] link title');
    expect(report.markdown).toContain('model\\|a 1');
    sync.close();
  });

  it('#3: textSimilarity handles punctuation-only and non-Latin strings without false duplicates', () => {
    expect(textSimilarity('!!!', '???')).toBe(0);
    expect(textSimilarity('!!!', '!!!')).toBe(1);
    expect(textSimilarity('你好世界', 'こんにちは世界')).toBeLessThan(0.5);
    expect(textSimilarity('日本語テスト', '日本語テスト')).toBe(1);
  });

  it('#5: patchAutoSection searches AUTO_END after AUTO_START even if human notes quote AUTO_END above', () => {
    const body = [
      `Human note mentioning ${AUTO_END} marker before block.`,
      '',
      AUTO_START,
      'OLD_BLOCK',
      AUTO_END,
      '',
      'Footer note',
    ].join('\n');

    const patched = patchAutoSection(body, 'NEW_BLOCK');
    expect(patched).toContain('NEW_BLOCK');
    expect(patched).not.toContain('OLD_BLOCK');
    expect(patched.match(new RegExp(AUTO_START, 'g'))?.length).toBe(1);
    expect(patched).toContain('Footer note');
  });

  it('#6: conflict_manage rejects identical memory IDs and rejects add_evidence on resolved conflict', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    sync.ensureLayout();
    const conflicts = new ConflictService(sync);

    await expect(
      conflicts.manage({
        action: 'create',
        topic: 'Self conflict',
        memory_id_a: 'mem_same1111',
        memory_id_b: 'mem_same1111',
      }),
    ).rejects.toThrow(/distinct|same/i);

    const hyp = await conflicts.manage({
      action: 'create',
      topic: 'Real conflict',
      memory_id_a: 'mem_aaaa1111',
      memory_id_b: 'mem_bbbb2222',
    });
    await conflicts.manage({ action: 'resolve', conflict_id: hyp.id, resolution: 'Settled by owner' });

    await expect(
      conflicts.manage({ action: 'add_evidence', conflict_id: hyp.id, perspective_index: 0 }),
    ).rejects.toThrow(/resolved/i);
    sync.close();
  });

  it('#7 & #10: engram://sim/evolution is read-only when EVOLUTION.md is missing, and prompt max_tokens validates >= 128', async () => {
    const dir = makeVault();
    const { server, close } = createEvoEngramServer(dir);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'polish-client', version: '0.1.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);

    // #7: reading resource must NOT create EVOLUTION.md on disk
    const evoRes = await client.readResource({ uri: 'engram://sim/evolution' });
    expect(evoRes.contents[0]!.text as string).toContain('Cross-Model Scorecard');
    expect(fs.existsSync(path.join(dir, 'EVOLUTION.md'))).toBe(false);

    // #10: crsi-proposer & crsi-selector reject max_tokens < 128 or non-numeric
    await client.callTool({
      name: 'sim_init_run',
      arguments: { run_id: 'r1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini' },
    });
    await expect(
      client.getPrompt({ name: 'crsi-proposer', arguments: { run_id: 'r1', max_tokens: '0' } }),
    ).rejects.toThrow();
    await expect(
      client.getPrompt({ name: 'crsi-selector', arguments: { run_id: 'r1', max_tokens: '-5' } }),
    ).rejects.toThrow();

    await client.close();
    await server.close();
    close();
  });

  it('#8: sim_get_context empty-attempt text with include_rejected=true and single-line rejected notes', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    sync.ensureLayout();
    const sim = new SimService(sync);
    await sim.initRun({ run_id: 'r1', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini' });

    const p1 = await sim.recordPrediction({
      run_id: 'r1',
      round: 1,
      root_cause: 'Pending only problem',
      what: 'Draft',
      files: [],
      predicted: [],
    });

    const ctxInc = buildSimContext(sim, { run_id: 'r1', mode: 'full', include_rejected: true });
    expect(ctxInc.context).toContain('_No completed attempts yet._');

    await sim.recordOutcome({
      run_id: 'r1',
      problem_id: p1.problem_id,
      attempt_id: p1.attempt_id,
      fixed: [],
      missed: ['t1'],
      passed: 0,
      total: 1,
      accepted: false,
    });
    const p2 = await sim.recordPrediction({
      run_id: 'r1',
      round: 2,
      problem_id: p1.problem_id,
      what: 'Line one\nLine two\nLine three',
      files: [],
      predicted: ['t1'],
    });
    await sim.recordOutcome({
      run_id: 'r1',
      problem_id: p1.problem_id,
      attempt_id: p2.attempt_id,
      fixed: [],
      missed: ['t1'],
      passed: 0,
      total: 1,
      accepted: false,
    });

    const ctxDef = buildSimContext(sim, { run_id: 'r1', mode: 'full', include_rejected: false });
    const noteLine = ctxDef.context.split('\n').find((l) => l.includes('rejected direction(s)'));
    expect(noteLine).toBeDefined();
    expect(noteLine).toContain('Line one Line two');
    sync.close();
  });

  it('#11: getSimProblems sorts P1, P2, ..., P10 numerically within the same round', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    sync.ensureLayout();
    const sim = new SimService(sync);
    await sim.initRun({ run_id: 'r_order', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini' });

    for (let i = 1; i <= 11; i++) {
      await sim.recordPrediction({
        run_id: 'r_order',
        round: 1,
        root_cause: `Distinct issue number ${i} alpha_${i}`,
        what: `Edit ${i}`,
        files: [],
        predicted: [],
      });
    }

    const { problems } = sim.getRun('r_order');
    expect(problems.map((p) => p.id)).toEqual([
      'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11',
    ]);
    sync.close();
  });

  it('#12: strategy_record honors effective when creating a new strategy', async () => {
    const dir = makeVault();
    const sync = new VaultSync(dir);
    sync.ensureLayout();
    const strategies = new StrategyService(sync);

    const created = await strategies.record({
      pattern: 'Check lockfile ownership before unlinking',
      evidence: 'Prevented race condition',
      domain: 'coding',
      effective: true,
    });
    expect(created.effectiveness).toBeCloseTo(0.6, 5);
    expect(created.usage_count).toBe(1);
    sync.close();
  });

  it('#13: dangling --vault throws explicit error and dist/index.js is executable', () => {
    expect(() => resolveVaultPath(['node', 'evo-engram', '--vault'], {}, '/tmp')).toThrow(/--vault/i);
    expect(() => resolveVaultPath(['node', 'evo-engram', '--vault', '--other'], {}, '/tmp')).toThrow(/--vault/i);
    const binPath = path.join(repoRoot, 'dist', 'index.js');
    expect(fs.readFileSync(binPath, 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
    if (process.platform !== 'win32') {
      const stat = fs.statSync(binPath);
      expect((stat.mode & 0o111) !== 0).toBe(true);
    }
  });
});
