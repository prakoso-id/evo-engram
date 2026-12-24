import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { SimService } from '../src/sim/sim-service.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = path.join(repoRoot, 'dist', 'index.js');
const distSimService = path.join(repoRoot, 'dist', 'sim', 'sim-service.js');
const distSync = path.join(repoRoot, 'dist', 'vault', 'sync.js');

const vaults: string[] = [];
function makeVault(): string {
  const dir = createTempVault();
  vaults.push(dir);
  return dir;
}

afterEach(() => {
  while (vaults.length > 0) cleanupTempVault(vaults.pop()!);
});

function runChildScript(code: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, EVO_ENGRAM_LOG_LEVEL: 'silent' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (exitCode) => resolve({ code: exitCode, stdout, stderr }));
  });
}

describe('Task 8: Multi-Process Concurrency & Stdio Framing', () => {
  it('test_parallel_processes_allocate_unique_problem_ids', async () => {
    const vault = makeVault();
    const sync = new VaultSync(vault);
    sync.ensureLayout();
    const sim = new SimService(sync);
    await sim.initRun({ run_id: 'run_concurrent', domain: 'coding', benchmark: 'tb4', policy_model: 'gemini-2.5-pro' });
    sync.close();

    const workers = Array.from({ length: 4 }, (_, idx) => {
      const script = `
        import { VaultSync } from ${JSON.stringify(pathToFileURL(distSync).href)};
        import { SimService } from ${JSON.stringify(pathToFileURL(distSimService).href)};
        const sync = new VaultSync(${JSON.stringify(vault)});
        const sim = new SimService(sync);
        const res = await sim.recordPrediction({
          run_id: 'run_concurrent',
          round: ${idx + 1},
          root_cause: 'Parallel worker problem ${idx + 1}',
          what: 'Concurrent fix ${idx + 1}',
          files: ['src/worker_${idx + 1}.ts'],
          predicted: ['t${idx + 1}'],
        });
        sync.close();
        process.stdout.write(JSON.stringify(res));
      `;
      return runChildScript(script);
    });

    const results = await Promise.all(workers);
    for (const r of results) {
      expect(r.code, r.stderr).toBe(0);
    }

    const allocatedIds = results
      .map((r) => (JSON.parse(r.stdout) as { problem_id: string }).problem_id)
      .sort();
    expect(allocatedIds).toEqual(['P1', 'P2', 'P3', 'P4']);

    const verifySync = new VaultSync(vault);
    const warnings = verifySync.ensureSynced();
    expect(warnings).toEqual([]);
    const verifySim = new SimService(verifySync);
    const { run, problems } = verifySim.getRun('run_concurrent');
    expect(run.next_id).toBe(5);
    expect(problems).toHaveLength(4);
    verifySync.close();
  });

  it('test_built_stdio_binary_emits_zero_non_jsonrpc_stdout', async () => {
    const vault = makeVault();

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [distIndex, '--vault', vault], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, EVO_ENGRAM_LOG_LEVEL: 'info' },
      });

      let stdout = '';
      let stderr = '';
      let gotResponse = false;

      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        if (!gotResponse && stdout.includes('\n')) {
          gotResponse = true;
          child.stdin.end();
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));

      const initRequest = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'stdio-smoke', version: '0.1.0' },
        },
      });
      child.stdin.write(`${initRequest}\n`);
    });

    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    const msg = JSON.parse(lines[0]!) as { jsonrpc: string; id: number; result?: { serverInfo?: { name: string } } };
    expect(msg.jsonrpc).toBe('2.0');
    expect(msg.id).toBe(1);
    expect(msg.result?.serverInfo?.name).toBe('evo-engram');
  });
});
