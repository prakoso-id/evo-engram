import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempVault, cleanupTempVault } from './helpers.js';
import {
  atomicWriteFile,
  parseMarkdownDoc,
  patchAutoSection,
  serializeMarkdownDoc,
} from '../src/vault/markdown.js';
import { withVaultLock } from '../src/vault/lock.js';
import { VaultSync } from '../src/vault/sync.js';

const vaults: string[] = [];
function makeVault(): string {
  const dir = createTempVault();
  vaults.push(dir);
  return dir;
}

afterEach(() => {
  while (vaults.length > 0) {
    cleanupTempVault(vaults.pop()!);
  }
});

describe('Task 1: Vault Markdown, Lock & SQLite Sync', () => {
  it('test_frontmatter_roundtrip_and_atomic_write', () => {
    const vault = makeVault();
    const filePath = path.join(vault, 'sim', 'problems', 'run_1', 'P1-test.md');
    const frontmatter = {
      id: 'P1',
      kind: 'sim_problem',
      run_id: 'run_1',
      name: 'Premature completion before verifier passes',
      opened_round: 1,
      status: 'active',
      merged_into: null,
      attempts: [
        {
          attempt_id: 'att_001',
          round: 1,
          sample: 1,
          status: 'completed',
          accepted: true,
          backfilled: false,
          what: 'Add completion gate',
          files: ['src/gate.ts'],
          predicted: ['t1', 't2'],
          fixed: ['t1'],
          missed: ['t2'],
          regressed: [],
          passed: 18,
          total: 33,
          domain: 'coding',
          benchmark: 'tb2.1',
          policy_model: 'claude-opus-4',
          timestamp: '2026-12-24T12:15:00.000Z',
        },
      ],
    };

    const raw = serializeMarkdownDoc(frontmatter, 'Body line 1\n\nBody line 2');
    atomicWriteFile(filePath, raw);

    const files = fs.readdirSync(path.dirname(filePath));
    expect(files).toEqual(['P1-test.md']);

    const parsed = parseMarkdownDoc<typeof frontmatter>(fs.readFileSync(filePath, 'utf8'));
    expect(parsed.frontmatter).toEqual(frontmatter);
    expect(parsed.body).toBe('Body line 1\n\nBody line 2');
  });

  it('test_patch_auto_section_preserves_human_notes', () => {
    const initial = [
      '# My Personal Header Note',
      '',
      '<!-- evo-engram:auto-start -->',
      'OLD GENERATED TABLE',
      '<!-- evo-engram:auto-end -->',
      '',
      '## My Footer Observations',
      '- Keep this untouched',
    ].join('\n');

    const updated = patchAutoSection(initial, 'NEW GENERATED TABLE');
    expect(updated).toContain('# My Personal Header Note');
    expect(updated).toContain('NEW GENERATED TABLE');
    expect(updated).not.toContain('OLD GENERATED TABLE');
    expect(updated).toContain('## My Footer Observations\n- Keep this untouched');

    const noMarkers = 'Human deleted the markers completely.';
    const appended = patchAutoSection(noMarkers, 'FRESH GENERATED BLOCK');
    expect(appended).toContain('Human deleted the markers completely.');
    expect(appended).toContain('<!-- evo-engram:auto-start -->');
    expect(appended).toContain('FRESH GENERATED BLOCK');
    expect(appended).toContain('<!-- evo-engram:auto-end -->');
  });

  it('test_vault_sync_incremental_and_corruption_rebuild', () => {
    const vault = makeVault();
    const sync = new VaultSync(vault);
    sync.ensureLayout();

    expect(fs.readFileSync(path.join(vault, '.gitignore'), 'utf8')).toContain('.index/');

    // Write valid files across all 5 entity folders
    const memPath = path.join(vault, 'memories', 'technical', 'mem_11111111-sqlite.md');
    atomicWriteFile(
      memPath,
      serializeMarkdownDoc(
        {
          id: 'mem_11111111',
          kind: 'memory',
          category: 'technical',
          importance: 0.9,
          usage_count: 1,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'coder',
          tags: ['sqlite', 'node'],
          archived: false,
          created_at: '2026-12-24T12:00:00.000Z',
          last_accessed: '2026-12-24T12:00:00.000Z',
        },
        'Use native node:sqlite for fast local FTS5 indexing.',
      ),
    );

    atomicWriteFile(
      path.join(vault, 'strategies', 'str_22222222-tdd.md'),
      serializeMarkdownDoc(
        {
          id: 'str_22222222',
          kind: 'strategy',
          domain: 'coding',
          effectiveness: 0.7,
          usage_count: 2,
          created_at: '2026-12-24T12:00:00.000Z',
          last_validated: '2026-12-24T12:00:00.000Z',
        },
        '## Pattern\nWrite failing test first.\n\n## Evidence\nCaught 3 regressions.',
      ),
    );

    atomicWriteFile(
      path.join(vault, 'conflicts', 'hyp_33333333-db.md'),
      serializeMarkdownDoc(
        {
          id: 'hyp_33333333',
          kind: 'hypothesis',
          topic: 'Local SQLite vs Postgres',
          status: 'open',
          resolution: null,
          created_at: '2026-12-24T12:00:00.000Z',
          updated_at: '2026-12-24T12:00:00.000Z',
          perspectives: [
            { memory_id: 'mem_11111111', stance: 'SQLite is portable', confidence: 0.5, evidence_count: 1 },
            { memory_id: 'mem_99999999', stance: 'Postgres scales', confidence: 0.5, evidence_count: 1 },
          ],
        },
        'Conflict body',
      ),
    );

    atomicWriteFile(
      path.join(vault, 'sim', 'runs', 'run_1.md'),
      serializeMarkdownDoc(
        {
          id: 'run_1',
          kind: 'sim_run',
          domain: 'coding',
          benchmark: 'tb4',
          policy_model: 'gemini-2.5-pro',
          next_id: 2,
          carried_from: null,
          aliases: {},
          created_at: '2026-12-24T12:00:00.000Z',
          updated_at: '2026-12-24T12:00:00.000Z',
        },
        'Run body',
      ),
    );

    atomicWriteFile(
      path.join(vault, 'sim', 'problems', 'run_1', 'P1-stop.md'),
      serializeMarkdownDoc(
        {
          id: 'P1',
          kind: 'sim_problem',
          run_id: 'run_1',
          name: 'Premature completion',
          opened_round: 1,
          status: 'active',
          merged_into: null,
          attempts: [],
        },
        'Problem body',
      ),
    );

    const warnings = sync.ensureSynced();
    expect(warnings).toEqual([]);
    expect(sync.db.getMemoryById('mem_11111111')?.content).toContain('node:sqlite');
    expect(sync.db.searchStrategies('failing test', 5)).toHaveLength(1);
    expect(sync.db.searchConflicts('SQLite', 5)).toHaveLength(1);
    expect(sync.db.getSimRun('run_1')?.benchmark).toBe('tb4');
    expect(sync.db.getSimProblems('run_1')).toHaveLength(1);

    // Modify file manually and confirm incremental sync picks it up
    const updatedContent = serializeMarkdownDoc(
      {
        id: 'mem_11111111',
        kind: 'memory',
        category: 'technical',
        importance: 0.95,
        usage_count: 2,
        helpful_count: 1,
        unhelpful_count: 0,
        source: 'direct',
        role: 'coder',
        tags: ['sqlite', 'fts5'],
        archived: false,
        created_at: '2026-12-24T12:00:00.000Z',
        last_accessed: '2026-12-24T12:30:00.000Z',
      },
      'Updated manually by human with FTS5 bm25 ranking.',
    );
    atomicWriteFile(memPath, updatedContent);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(memPath, future, future);

    sync.ensureSynced();
    expect(sync.db.getMemoryById('mem_11111111')?.content).toContain('Updated manually by human');

    // Delete SQLite cache and verify transparent rebuild
    sync.close();
    fs.rmSync(path.join(vault, '.index', 'cache.sqlite'), { force: true });
    fs.rmSync(path.join(vault, '.index', 'cache.sqlite-wal'), { force: true });
    fs.rmSync(path.join(vault, '.index', 'cache.sqlite-shm'), { force: true });

    const sync2 = new VaultSync(vault);
    sync2.ensureSynced();
    expect(sync2.db.getMemoryById('mem_11111111')?.content).toContain('Updated manually by human');
    expect(sync2.db.getSimProblems('run_1')).toHaveLength(1);
    sync2.close();
  });

  it('test_malformed_yaml_skipped_with_warning', () => {
    const vault = makeVault();
    const sync = new VaultSync(vault);
    sync.ensureLayout();

    atomicWriteFile(
      path.join(vault, 'memories', 'general', 'mem_good1111-valid.md'),
      serializeMarkdownDoc(
        {
          id: 'mem_good1111',
          kind: 'memory',
          category: 'general',
          importance: 0.8,
          usage_count: 0,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'general',
          tags: ['ok'],
          archived: false,
          created_at: '2026-12-24T12:00:00.000Z',
          last_accessed: '2026-12-24T12:00:00.000Z',
        },
        'Valid memory note.',
      ),
    );

    const brokenPath = path.join(vault, 'memories', 'general', 'broken.md');
    atomicWriteFile(brokenPath, '---\nid: [unterminated\nkind: memory\n---\nBroken YAML');

    const warnings = sync.ensureSynced();
    expect(sync.db.getMemoryById('mem_good1111')?.content).toBe('Valid memory note.');
    expect(warnings.length).toBe(1);
    expect(warnings[0]!.filePath).toBe(brokenPath);
    sync.close();
  });

  it('test_fts5_sanitization_handles_special_chars', () => {
    const vault = makeVault();
    const sync = new VaultSync(vault);
    sync.ensureLayout();

    atomicWriteFile(
      path.join(vault, 'memories', 'technical', 'mem_cpp11111-cpp.md'),
      serializeMarkdownDoc(
        {
          id: 'mem_cpp11111',
          kind: 'memory',
          category: 'technical',
          importance: 0.8,
          usage_count: 0,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'coder',
          tags: ['c++', 'foo-bar'],
          archived: false,
          created_at: '2026-12-24T12:00:00.000Z',
          last_accessed: '2026-12-24T12:00:00.000Z',
        },
        'Avoid C++ native addons like foo-bar and a:b bindings.',
      ),
    );
    sync.ensureSynced();

    const specialQueries = ['C++', 'foo-bar', 'a:b', '"unbalanced', 'AND OR NOT', '*** --- :::'];
    for (const q of specialQueries) {
      expect(() => sync.db.searchMemories(q, 5)).not.toThrow();
    }
    expect(sync.db.searchMemories('foo-bar', 5).length).toBeGreaterThanOrEqual(1);
    sync.close();
  });

  it('test_vault_lock_recovers_stale_lock', async () => {
    const vault = makeVault();
    const lockDir = path.join(vault, '.index');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, 'vault.lock');
    fs.writeFileSync(lockPath, 'stale-pid', 'utf8');
    const oldTime = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const ran = await withVaultLock(
      vault,
      () => 'recovered',
      { staleMs: 10_000, timeoutMs: 2_000 },
    );

    expect(ran).toBe('recovered');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('test_invalid_kind_edit_removes_stale_index_row', () => {
    const vault = makeVault();
    const sync = new VaultSync(vault);
    sync.ensureLayout();

    const memPath = path.join(vault, 'memories', 'general', 'mem_stale111-test.md');
    atomicWriteFile(
      memPath,
      serializeMarkdownDoc(
        {
          id: 'mem_stale111',
          kind: 'memory',
          category: 'general',
          importance: 0.8,
          usage_count: 0,
          helpful_count: 0,
          unhelpful_count: 0,
          source: 'direct',
          role: 'general',
          tags: ['stale'],
          archived: false,
          created_at: '2026-12-24T12:00:00.000Z',
          last_accessed: '2026-12-24T12:00:00.000Z',
        },
        'Initially valid memory.',
      ),
    );
    sync.ensureSynced();
    expect(sync.db.getMemoryById('mem_stale111')).not.toBeNull();

    // Human edits kind to unsupported value
    atomicWriteFile(
      memPath,
      serializeMarkdownDoc({ id: 'mem_stale111', kind: 'unknown_kind' }, 'Broken kind'),
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(memPath, future, future);

    const warnings = sync.ensureSynced();
    expect(warnings.some((w) => w.filePath === memPath)).toBe(true);
    expect(sync.db.getMemoryById('mem_stale111')).toBeNull();
    sync.close();
  });

  it('test_vault_lock_does_not_unlink_lock_reclaimed_by_another_owner', async () => {
    const vault = makeVault();
    const lockPath = path.join(vault, '.index', 'vault.lock');

    await withVaultLock(vault, () => {
      // Simulate another process reclaiming the lock with a different owner token
      fs.writeFileSync(lockPath, 'other-owner-token:999999\n', 'utf8');
    });

    // Our finally block must NOT delete another owner's lockfile
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.readFileSync(lockPath, 'utf8')).toContain('other-owner-token');
    fs.rmSync(lockPath, { force: true });
  });
});
