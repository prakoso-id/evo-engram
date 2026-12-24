import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';
import {
  ConflictFrontmatterSchema,
  MemoryFrontmatterSchema,
  SimProblemFrontmatterSchema,
  SimRunFrontmatterSchema,
  StrategyFrontmatterSchema,
  type SyncWarning,
} from '../types.js';
import { VaultIndexDb } from './index-db.js';
import { atomicWriteFile, parseMarkdownDoc } from './markdown.js';

const log = createLogger('vault-sync');

const SCAN_ROOTS = ['memories', 'strategies', 'conflicts', 'sim'] as const;

function walkMarkdownFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
}

function parseStrategyBody(body: string): { pattern: string; evidence: string } {
  const patternMatch = body.match(/##\s*Pattern\s*\n([\s\S]*?)(?=\n##\s*Evidence\b|$)/i);
  const evidenceMatch = body.match(/##\s*Evidence\s*\n([\s\S]*)$/i);
  const pattern = patternMatch ? patternMatch[1]!.trim() : body.trim();
  const evidence = evidenceMatch ? evidenceMatch[1]!.trim() : '';
  return { pattern, evidence };
}

export interface VaultSyncOptions {
  readCooldownMs?: number;
}

const DEFAULT_READ_COOLDOWN_MS = 1_000;

export class VaultSync {
  public readonly vaultPath: string;
  public readonly db: VaultIndexDb;
  private readonly readCooldownMs: number;
  private warnings: SyncWarning[] = [];
  private lastFullSyncAtMs = 0;
  private lastDirSignature = '';

  constructor(vaultPath: string, options?: VaultSyncOptions) {
    this.vaultPath = path.resolve(vaultPath);
    this.db = new VaultIndexDb(this.vaultPath);
    this.readCooldownMs = options?.readCooldownMs ?? DEFAULT_READ_COOLDOWN_MS;
  }

  private computeDirSignature(): string {
    const fixedDirs = [
      path.join(this.vaultPath, 'memories', 'preferences'),
      path.join(this.vaultPath, 'memories', 'facts'),
      path.join(this.vaultPath, 'memories', 'technical'),
      path.join(this.vaultPath, 'memories', 'general'),
      path.join(this.vaultPath, 'strategies'),
      path.join(this.vaultPath, 'conflicts'),
      path.join(this.vaultPath, 'sim', 'runs'),
      path.join(this.vaultPath, 'sim', 'problems'),
    ];
    const parts: string[] = [];
    for (const d of fixedDirs) {
      try {
        parts.push(`${d}:${fs.statSync(d).mtimeMs}`);
      } catch {
        parts.push(`${d}:missing`);
      }
    }
    const probsRoot = path.join(this.vaultPath, 'sim', 'problems');
    try {
      for (const entry of fs.readdirSync(probsRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const sub = path.join(probsRoot, entry.name);
          parts.push(`${sub}:${fs.statSync(sub).mtimeMs}`);
        }
      }
    } catch {
      // ignore missing problems root
    }
    return parts.join('|');
  }

  /**
   * Fast read-path sync: skips full per-file `statSync` walk within `readCooldownMs`
   * when all vault directory `mtimeMs` timestamps and SQLite cache are unchanged.
   * Any `atomicWriteFile`, new file, or deleted file updates directory `mtimeMs`
   * and triggers an immediate incremental sync even inside the cooldown window.
   */
  ensureSyncedRead(): SyncWarning[] {
    if (
      this.lastFullSyncAtMs > 0 &&
      Date.now() - this.lastFullSyncAtMs < this.readCooldownMs &&
      fs.existsSync(this.db.dbPath)
    ) {
      const currentSig = this.computeDirSignature();
      if (currentSig === this.lastDirSignature) {
        this.db.open();
        return this.getWarnings();
      }
    }
    return this.ensureSynced();
  }

  ensureLayout(): void {
    const dirs = [
      this.vaultPath,
      path.join(this.vaultPath, '.index'),
      path.join(this.vaultPath, 'memories', 'preferences'),
      path.join(this.vaultPath, 'memories', 'facts'),
      path.join(this.vaultPath, 'memories', 'technical'),
      path.join(this.vaultPath, 'memories', 'general'),
      path.join(this.vaultPath, 'strategies'),
      path.join(this.vaultPath, 'conflicts'),
      path.join(this.vaultPath, 'sim', 'runs'),
      path.join(this.vaultPath, 'sim', 'problems'),
    ];
    for (const d of dirs) {
      fs.mkdirSync(d, { recursive: true });
    }

    const gitignorePath = path.join(this.vaultPath, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      atomicWriteFile(gitignorePath, '.index/\n');
    } else {
      const existing = fs.readFileSync(gitignorePath, 'utf8');
      if (!existing.split('\n').some((l) => l.trim() === '.index/')) {
        atomicWriteFile(gitignorePath, `${existing.trimEnd()}\n.index/\n`);
      }
    }
  }

  getWarnings(): SyncWarning[] {
    return [...this.warnings];
  }

  rebuildIndex(): SyncWarning[] {
    this.db.rebuild();
    return this.ensureSynced();
  }

  /**
   * Lazily and incrementally synchronize Markdown files into `.index/cache.sqlite`.
   * Malformed YAML files are skipped with a logged warning rather than crashing.
   */
  ensureSynced(): SyncWarning[] {
    if (!fs.existsSync(this.vaultPath)) {
      this.ensureLayout();
    }

    // Reopen transparently if cache.sqlite was removed externally
    if (!fs.existsSync(this.db.dbPath)) {
      this.db.close();
    }
    this.db.open();

    const diskFiles: string[] = [];
    for (const sub of SCAN_ROOTS) {
      walkMarkdownFiles(path.join(this.vaultPath, sub), diskFiles);
    }

    const indexed = this.db.getAllFileIndex();
    const diskRelSet = new Set(diskFiles.map((absPath) => path.relative(this.vaultPath, absPath)));
    const newWarnings: SyncWarning[] = [];

    this.db.runTransaction(() => {
      // 1. Remove entries deleted or moved from their previous path FIRST so
      //    renamed/moved files (same entity_id, new path) are cleanly re-upserted below.
      for (const [relPath, prev] of indexed.entries()) {
        if (!diskRelSet.has(relPath)) {
          this.db.deleteIndexedFile(relPath, prev.kind, prev.entity_id);
        }
      }

      // 2. Upsert new or modified files
      for (const absPath of diskFiles) {
        const relPath = path.relative(this.vaultPath, absPath);

        let stat: fs.Stats;
        try {
          stat = fs.statSync(absPath);
        } catch {
          continue;
        }

        const prev = indexed.get(relPath);
        if (prev && prev.mtime_ms === stat.mtimeMs && prev.size === stat.size) {
          continue;
        }

        try {
          const raw = fs.readFileSync(absPath, 'utf8');
          const { frontmatter, body } = parseMarkdownDoc<Record<string, unknown>>(raw);
          const kind = String(frontmatter.kind ?? '');

          if (kind === 'memory') {
            const parsed = MemoryFrontmatterSchema.parse(frontmatter);
            this.db.upsertMemory({
              ...parsed,
              content: body,
              file_path: absPath,
            });
            this.db.upsertFileIndex({
              path: relPath,
              mtime_ms: stat.mtimeMs,
              size: stat.size,
              kind: 'memory',
              entity_id: parsed.id,
            });
          } else if (kind === 'strategy') {
            const parsed = StrategyFrontmatterSchema.parse(frontmatter);
            const { pattern, evidence } = parseStrategyBody(body);
            this.db.upsertStrategy({
              ...parsed,
              pattern,
              evidence,
              file_path: absPath,
            });
            this.db.upsertFileIndex({
              path: relPath,
              mtime_ms: stat.mtimeMs,
              size: stat.size,
              kind: 'strategy',
              entity_id: parsed.id,
            });
          } else if (kind === 'hypothesis') {
            const parsed = ConflictFrontmatterSchema.parse(frontmatter);
            this.db.upsertConflict({
              ...parsed,
              file_path: absPath,
            });
            this.db.upsertFileIndex({
              path: relPath,
              mtime_ms: stat.mtimeMs,
              size: stat.size,
              kind: 'hypothesis',
              entity_id: parsed.id,
            });
          } else if (kind === 'sim_run') {
            const parsed = SimRunFrontmatterSchema.parse(frontmatter);
            this.db.upsertSimRun({
              ...parsed,
              file_path: absPath,
            });
            this.db.upsertFileIndex({
              path: relPath,
              mtime_ms: stat.mtimeMs,
              size: stat.size,
              kind: 'sim_run',
              entity_id: parsed.id,
            });
          } else if (kind === 'sim_problem') {
            const parsed = SimProblemFrontmatterSchema.parse(frontmatter);
            this.db.upsertSimProblem({
              ...parsed,
              file_path: absPath,
            });
            this.db.upsertFileIndex({
              path: relPath,
              mtime_ms: stat.mtimeMs,
              size: stat.size,
              kind: 'sim_problem',
              entity_id: `${parsed.run_id}:${parsed.id}`,
            });
          } else {
            const reason = `Unsupported or missing frontmatter kind "${kind}"`;
            log.warn({ filePath: absPath, reason }, 'Skipping unrecognized markdown file');
            newWarnings.push({ filePath: absPath, reason });
            if (prev) {
              this.db.deleteIndexedFile(relPath, prev.kind, prev.entity_id);
            }
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          log.warn({ filePath: absPath, reason }, 'Skipping malformed markdown file');
          newWarnings.push({ filePath: absPath, reason });
          // Remove stale index row if previously valid file became malformed
          if (prev) {
            this.db.deleteIndexedFile(relPath, prev.kind, prev.entity_id);
          }
        }
      }
    });

    this.warnings = newWarnings;
    this.lastFullSyncAtMs = Date.now();
    this.lastDirSignature = this.computeDirSignature();
    return this.getWarnings();
  }

  close(): void {
    this.db.close();
  }
}
