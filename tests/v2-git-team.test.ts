import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeVaultDiff, formatVaultDiff } from '../src/cli/diff.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { serializeMarkdownDoc } from '../src/vault/markdown.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 2: Git-Native Team Memory (Canonical Frontmatter, --git-friendly, `diff`)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('serializes frontmatter keys and tags/aliases/related_ids deterministically regardless of input order', () => {
    const docA = serializeMarkdownDoc(
      {
        last_accessed: '2026-01-01T00:00:00Z',
        tags: ['zeta', 'alpha', 'beta'],
        aliases: ['login', 'auth'],
        kind: 'memory',
        id: 'mem_12345678',
        category: 'technical',
        importance: 0.9,
      },
      'Use OAuth PKCE for SPA login.',
    );

    const docB = serializeMarkdownDoc(
      {
        id: 'mem_12345678',
        kind: 'memory',
        category: 'technical',
        importance: 0.9,
        aliases: ['auth', 'login'],
        tags: ['beta', 'zeta', 'alpha'],
        last_accessed: '2026-01-01T00:00:00Z',
      },
      'Use OAuth PKCE for SPA login.',
    );

    expect(docA).toBe(docB);
    expect(docA.indexOf('id:')).toBeLessThan(docA.indexOf('kind:'));
    expect(docA.indexOf('kind:')).toBeLessThan(docA.indexOf('last_accessed:'));
  });

  it('keeps tracked Markdown files untouched on feedback and dedup hits in gitFriendly mode while boosting scores', async () => {
    const vault = makeTmp('git-friendly');
    const sync = new VaultSync(vault);
    const strategies = new StrategyService(sync);
    const conflicts = new ConflictService(sync);
    const memories = new MemoryService(sync, strategies, conflicts, { gitFriendly: true });

    try {
      const storedA = await memories.store({
        content: 'Always run vitest before tagging a release',
        category: 'technical',
        importance: 0.8,
        tags: ['testing'],
      });
      const storedB = await memories.store({
        content: 'Always run vitest for integration checks',
        category: 'technical',
        importance: 0.8,
        tags: ['testing'],
      });

      const memA = sync.db.getMemoryById(storedA.id!)!;
      const beforeRaw = fs.readFileSync(memA.file_path, 'utf8');

      // Record multiple helpful feedbacks + a duplicate touch
      await memories.recordFeedback([
        { memory_id: storedA.id!, helpful: true },
        { memory_id: storedA.id!, helpful: true },
        { memory_id: storedB.id!, helpful: false },
      ]);
      const dup = await memories.store({
        content: 'Always run vitest before tagging a release',
        category: 'technical',
        tags: ['testing'],
      });
      expect(dup.reason).toBe('duplicate');

      // Markdown file on disk was NOT dirtied by volatile stats
      const afterRaw = fs.readFileSync(memA.file_path, 'utf8');
      expect(afterRaw).toBe(beforeRaw);

      // Yet runtime stats ARE reflected in query ranking
      const rt = sync.db.getAllMemoryRuntimeStats();
      expect(rt.get(storedA.id!)?.helpful_delta).toBe(2);
      expect(rt.get(storedA.id!)?.usage_delta).toBe(3);

      const q = await memories.query({ query: 'vitest release', limit: 5 });
      expect(q.memories[0]!.id).toBe(storedA.id);
      expect(q.memories[0]!.score).toBeGreaterThan(q.memories[1]!.score);
    } finally {
      sync.close();
    }
  });

  it('computes structured `evo-engram diff` for added, modified, and deleted vault files in a Git repo', async () => {
    const repoDir = makeTmp('git-diff-repo');
    const vaultDir = path.join(repoDir, '.engram');
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' });

    git(['init']);
    git(['config', 'user.email', 'dev@example.com']);
    git(['config', 'user.name', 'Dev']);

    const sync = new VaultSync(vaultDir);
    const strategies = new StrategyService(sync);
    const conflicts = new ConflictService(sync);
    const memories = new MemoryService(sync, strategies, conflicts);

    try {
      const m1 = await memories.store({
        content: 'Use Node 22.15+ for native SQLite FTS5',
        category: 'technical',
        tags: ['node', 'sqlite'],
      });
      const m2 = await memories.store({
        content: 'Deprecated legacy config format',
        category: 'facts',
      });
      git(['add', '.']);
      git(['commit', '-m', 'initial vault']);

      // Now modify m1, delete m2, add m3 + strategy
      await memories.store({
        id: m1.id!,
        content: 'Use Node 24 LTS for native SQLite FTS5',
      });
      const m2Rec = sync.db.getMemoryById(m2.id!)!;
      fs.rmSync(m2Rec.file_path);
      await memories.store({
        content: 'Prefer OIDC trusted publishing on npm',
        category: 'technical',
        tags: ['npm', 'ci'],
      });
      await strategies.record({
        pattern: 'Set busy_timeout before WAL pragma',
        evidence: 'Prevents SQLITE_BUSY on Windows CI',
        domain: 'debugging',
      });

      const report = computeVaultDiff({ vaultPath: vaultDir, ref: 'HEAD' });
      expect(report.counts.added).toBe(2);
      expect(report.counts.modified).toBe(1);
      expect(report.counts.deleted).toBe(1);
      expect(report.counts.byKind.memory).toBe(3);
      expect(report.counts.byKind.strategy).toBe(1);

      const formatted = formatVaultDiff(report);
      expect(formatted).toContain('+2 added, ~1 modified, -1 deleted');
      expect(formatted).toContain('[strategy]');
    } finally {
      sync.close();
    }
  });
});
