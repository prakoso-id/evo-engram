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

export class VaultSync {
  public readonly vaultPath: string;
  public readonly db: VaultIndexDb;
  private warnings: SyncWarning[] = [];

  constructor(vaultPath: string) {
    this.vaultPath = path.resolve(vaultPath);
    this.db = new VaultIndexDb(this.vaultPath);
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
    const seenRelPaths = new Set<string>();
    const newWarnings: SyncWarning[] = [];

    this.db.runTransaction(() => {
      for (const absPath of diskFiles) {
        const relPath = path.relative(this.vaultPath, absPath);
        seenRelPaths.add(relPath);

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

      // Remove entries deleted from disk
      for (const [relPath, prev] of indexed.entries()) {
        if (!seenRelPaths.has(relPath)) {
          this.db.deleteIndexedFile(relPath, prev.kind, prev.entity_id);
        }
      }
    });

    this.warnings = newWarnings;
    return this.getWarnings();
  }

  close(): void {
    this.db.close();
  }
}
