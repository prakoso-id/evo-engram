import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initAgentHooks, parseTestRunSignal, processHookCapture } from '../src/cli/hooks.js';
import { SimService } from '../src/sim/sim-service.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 5: Auto-Capture Coding Agent Hooks (`init-hooks` + `hook-capture`)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('generates idempotent hook configs for Claude Code, Cursor, and OpenCode', () => {
    const projectDir = makeTmp('hooks-init');
    const first = initAgentHooks({
      dir: projectDir,
      targets: ['claude', 'cursor', 'opencode'],
      vaultPath: './.engram',
    });
    expect(first.updatedFiles).toHaveLength(3);

    const claudeCfg = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.claude', 'settings.local.json'), 'utf8'),
    );
    expect(claudeCfg.hooks.PostToolUse).toHaveLength(1);
    expect(claudeCfg.hooks.Stop).toHaveLength(1);

    const cursorCfg = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.cursor', 'hooks.json'), 'utf8'),
    );
    expect(cursorCfg.hooks.afterShellExecution).toHaveLength(1);

    const ocPlugin = fs.readFileSync(
      path.join(projectDir, '.opencode', 'plugins', 'evo-engram-hook.js'),
      'utf8',
    );
    expect(ocPlugin).toContain('hook-capture');

    // Re-running does not duplicate entries
    initAgentHooks({ dir: projectDir, targets: ['claude', 'cursor'], vaultPath: './.engram' });
    const claudeCfg2 = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.claude', 'settings.local.json'), 'utf8'),
    );
    expect(claudeCfg2.hooks.PostToolUse).toHaveLength(1);
  });

  it('parses vitest/pytest/cargo test outputs accurately', () => {
    const vitest = parseTestRunSignal('npx vitest run', 'Tests  2 failed | 70 passed (72)', 1);
    expect(vitest).toMatchObject({ runner: 'vitest', passed: 70, failed: 2, total: 72, succeeded: false });

    const pytest = parseTestRunSignal('pytest tests/', '15 passed in 0.42s', 0);
    expect(pytest).toMatchObject({ runner: 'pytest', passed: 15, failed: 0, total: 15, succeeded: true });

    expect(parseTestRunSignal('ls -la', 'file.txt', 0)).toBeNull();
  });

  it('auto-records pending SIM outcomes and stores standalone test failures via hook-capture', async () => {
    const vault = makeTmp('hooks-cap');
    const sync = new VaultSync(vault);
    try {
      const sim = new SimService(sync);
      await sim.initRun({
        run_id: 'hook-run',
        domain: 'coding',
        benchmark: 'local',
        policy_model: 'claude-4',
      });
      await sim.recordPrediction({
        run_id: 'hook-run',
        round: 1,
        root_cause: 'Token parser bug',
        what: 'Fix escape sequence in tokenizer',
        files: ['src/tokenizer.ts'],
        predicted: ['vitest'],
      });
    } finally {
      sync.close();
    }

    // 1. Pending SIM attempt triggers stop reminder before outcome is recorded
    const stopRes = await processHookCapture({ vaultPath: vault, event: 'stop', payload: {} });
    expect(stopRes.action).toBe('pending_reminder');
    expect(stopRes.systemMessage).toContain('1 pending SIM attempt');

    // 2. Post-tool test execution closes pending SIM attempt automatically
    const postRes = await processHookCapture({
      vaultPath: vault,
      event: 'post-tool',
      payload: {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { stdout: 'Tests  12 passed (12)', exit_code: 0 },
      },
    });
    expect(postRes.action).toBe('sim_outcome_recorded');
    expect(postRes.systemMessage).toContain('12/12 passed');

    // 3. Standalone test failure (with no pending SIM) stores technical memory via CLI stdin
    const cliOut = execFileSync(
      process.execPath,
      [path.resolve('dist/index.js'), 'hook-capture', '--event', 'post-tool', '--vault', vault],
      {
        input: JSON.stringify({
          tool_input: { command: 'pytest tests/auth' },
          tool_response: { stdout: 'FAIL test_pkce\n1 failed, 4 passed', exit_code: 1 },
        }),
        encoding: 'utf8',
      },
    );
    expect(JSON.parse(cliOut).systemMessage).toContain('Captured pytest test failure');
  });
});
