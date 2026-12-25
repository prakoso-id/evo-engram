import { afterEach, describe, expect, it } from 'vitest';
import { createInspectServer } from '../src/cli/inspect.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { SimService } from '../src/sim/sim-service.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 8: Read-Only Local Visual Explorer (`evo-engram inspect`)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('serves read-only HTML explorer and /api/snapshot JSON strictly on localhost and rejects writes', async () => {
    const vault = makeTmp('inspect-proj');
    const globalVault = makeTmp('inspect-glob');
    const syncP = new VaultSync(vault);
    const syncG = new VaultSync(globalVault);

    try {
      const memP = new MemoryService(syncP, new StrategyService(syncP), new ConflictService(syncP));
      const memG = new MemoryService(syncG, new StrategyService(syncG), new ConflictService(syncG));
      const sim = new SimService(syncP);

      const m1 = await memP.store({
        content: 'Use OAuth PKCE for SPA login',
        category: 'technical',
        tags: ['oauth'],
      });
      await memP.store({
        content: 'Rotate refresh tokens on every use',
        category: 'technical',
        tags: ['tokens'],
        related_ids: [m1.id!],
      });
      await memG.store({
        content: 'Prefer zero-dependency local viewers',
        category: 'preferences',
        tags: ['tooling'],
      });
      await sim.initRun({
        run_id: 'exp-r1',
        domain: 'coding',
        benchmark: 'local',
        policy_model: 'gemini-2.5',
      });
    } finally {
      syncP.close();
      syncG.close();
    }

    const server = createInspectServer({ vaultPath: vault, globalVaultPath: globalVault });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('evo-engram Local Explorer');
      expect(html).toContain('READ-ONLY');

      const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`);
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        counts: { memories: number; sim_runs: number };
        edges: Array<{ from: string; to: string }>;
        memories: Array<{ scope: string }>;
      };
      expect(snap.counts.memories).toBe(3);
      expect(snap.counts.sim_runs).toBe(1);
      expect(snap.edges).toHaveLength(1);
      expect(snap.memories.some((m) => m.scope === 'global')).toBe(true);

      // Strictly read-only: POST must return 405
      const postRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`, { method: 'POST' });
      expect(postRes.status).toBe(405);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
