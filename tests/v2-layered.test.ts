import { afterEach, describe, expect, it } from 'vitest';
import { LayeredVaultHub } from '../src/vault/layered.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 3: Two-Layer Vault (Global + Per-Project)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('merges global personal preferences with project technical notes, routes feedback automatically, and supports scope filters', async () => {
    const projectVault = makeTmp('layered-proj');
    const globalVault = makeTmp('layered-global');
    const hub = new LayeredVaultHub(projectVault, { globalVaultPath: globalVault });

    try {
      const gPref = await hub.storeMemory({
        content: 'User prefers strict TypeScript with zero implicit any across all repositories',
        category: 'preferences',
        importance: 0.9,
        tags: ['typescript', 'preferences'],
        scope: 'global',
      });
      expect(gPref.stored).toBe(true);
      expect(gPref.scope).toBe('global');

      const pTech = await hub.storeMemory({
        content: 'This repository uses TypeScript 5.8 with Node 24 native SQLite FTS5',
        category: 'technical',
        importance: 0.9,
        tags: ['typescript', 'sqlite'],
        scope: 'project',
      });
      expect(pTech.stored).toBe(true);
      expect(pTech.scope).toBe('project');

      await hub.recordStrategy({
        pattern: 'Always run npm run build before running CLI smoke tests',
        domain: 'coding',
        scope: 'global',
      });

      // Unified query returns BOTH layers tagged with scope
      const allRes = await hub.query({ query: 'typescript', limit: 10 });
      const scopes = new Set(allRes.memories.map((m) => m.scope));
      expect(scopes.has('project')).toBe(true);
      expect(scopes.has('global')).toBe(true);
      expect(allRes.strategies.some((s) => s.scope === 'global')).toBe(true);

      // Scoped queries isolate each layer cleanly
      const projOnly = await hub.query({ query: 'typescript', scope: 'project' });
      expect(projOnly.memories.every((m) => m.scope === 'project')).toBe(true);

      const globOnly = await hub.query({ query: 'typescript', scope: 'global' });
      expect(globOnly.memories.every((m) => m.scope === 'global')).toBe(true);

      // Feedback routes transparently across layers without requiring scope
      const fb = await hub.recordFeedback([
        { memory_id: gPref.id!, helpful: true },
        { memory_id: pTech.id!, helpful: true },
        { memory_id: 'mem_nonexistent', helpful: false },
      ]);
      expect(fb.updated).toEqual(expect.arrayContaining([gPref.id!, pTech.id!]));
      expect(fb.missing).toEqual(['mem_nonexistent']);

      // Updating a global memory by ID auto-routes to global layer
      const upd = await hub.storeMemory({
        id: gPref.id!,
        content: 'User prefers strict TypeScript ESM with zero implicit any',
      });
      expect(upd.updated).toBe(true);
      expect(upd.scope).toBe('global');

      const gStatus = hub.getGlobalStatus();
      expect(gStatus?.counts.memories).toBe(1);
      expect(gStatus?.counts.strategies).toBe(1);
    } finally {
      hub.close();
    }
  });

  it('throws a clear error when scope=global is requested without --global-vault configured', async () => {
    const projectVault = makeTmp('layered-single');
    const hub = new LayeredVaultHub(projectVault);
    try {
      await expect(
        hub.storeMemory({ content: 'Global test', scope: 'global' }),
      ).rejects.toThrow('--global-vault');
    } finally {
      hub.close();
    }
  });
});
