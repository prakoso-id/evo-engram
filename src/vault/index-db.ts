import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentRole,
  CarriedFrom,
  ConflictPerspective,
  ConflictRecord,
  ConflictStatus,
  MemoryCategory,
  MemoryRecord,
  MemorySource,
  SimAttemptRecord,
  SimProblemRecord,
  SimProblemStatus,
  SimRunRecord,
  StrategyDomain,
  StrategyRecord,
} from '../types.js';

const SCHEMA_VERSION = '3';

export interface MemoryRuntimeStats {
  memory_id: string;
  usage_delta: number;
  helpful_delta: number;
  unhelpful_delta: number;
  last_accessed: string | null;
}

export interface MemoryEmbeddingRow {
  memory_id: string;
  model: string;
  content_hash: string;
  vector: number[];
  updated_at: string;
}

export interface FileIndexRow {
  path: string;
  mtime_ms: number;
  size: number;
  kind: string;
  entity_id: string;
}

export interface RankedMemoryRow {
  record: MemoryRecord;
  bm25: number;
}

export interface RankedStrategyRow {
  record: StrategyRecord;
  bm25: number;
}

export interface RankedSimProblemRow {
  record: SimProblemRecord;
  bm25: number;
}

/**
 * Sanitize arbitrary user text into a safe SQLite FTS5 MATCH query.
 * Strips operators/punctuation and wraps each token in quotes so special
 * characters (`C++`, `foo-bar`, `a:b`, unbalanced `"`, `AND`/`OR`/`NOT`)
 * never raise SQLite FTS5 syntax errors.
 */
export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .match(/[\p{L}\p{N}_]+/gu)
    ?.map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (!tokens || tokens.length === 0) return '';

  const deduped = Array.from(new Set(tokens.map((t) => t.toLowerCase())));
  return deduped.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

export class VaultIndexDb {
  private db: DatabaseSync | null = null;
  public readonly dbPath: string;

  constructor(vaultPath: string) {
    this.dbPath = path.join(vaultPath, '.index', 'cache.sqlite');
  }

  open(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    try {
      this.db = this.initConnection();
      return this.db;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isBusy = /SQLITE_BUSY|database is locked|EBUSY|EPERM/i.test(msg);
      if (isBusy) {
        // Another process holds a brief write lock during initialization; retry without deleting the DB.
        this.close();
        this.db = this.initConnection();
        return this.db;
      }
      this.resetFiles();
      this.db = this.initConnection();
      return this.db;
    }
  }

  private initConnection(): DatabaseSync {
    const conn = new DatabaseSync(this.dbPath);
    try {
      // Set busy_timeout FIRST so concurrent processes wait cleanly before PRAGMA journal_mode = WAL
      conn.exec('PRAGMA busy_timeout = 5000;');
      conn.exec('PRAGMA journal_mode = WAL;');
      conn.exec('PRAGMA synchronous = NORMAL;');

      // Verify schema version if schema_meta exists
      const hasMeta = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'")
        .get();

      if (hasMeta) {
        const row = conn
          .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
          .get() as { value?: string } | undefined;
        if (row?.value !== SCHEMA_VERSION) {
          conn.close();
          this.resetFiles();
          return this.initConnection();
        }
      }

      this.createSchema(conn);
      return conn;
    } catch (err) {
      try {
        conn.close();
      } catch {
        // ignore close error
      }
      throw err;
    }
  }

  private createSchema(conn: DatabaseSync): void {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');

      CREATE TABLE IF NOT EXISTS file_index (
        path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        kind TEXT NOT NULL,
        entity_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories_meta (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        importance REAL NOT NULL,
        usage_count INTEGER NOT NULL,
        helpful_count INTEGER NOT NULL,
        unhelpful_count INTEGER NOT NULL,
        source TEXT NOT NULL,
        role TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        related_ids_json TEXT NOT NULL,
        archived INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        last_accessed TEXT NOT NULL,
        content TEXT NOT NULL,
        file_path TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_links (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        PRIMARY KEY (from_id, to_id)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_links_to ON memory_links(to_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        content,
        tags,
        aliases,
        category,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS strategies_meta (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        effectiveness REAL NOT NULL,
        usage_count INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        last_validated TEXT NOT NULL,
        pattern TEXT NOT NULL,
        evidence TEXT NOT NULL,
        file_path TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS strategies_fts USING fts5(
        id UNINDEXED,
        pattern,
        evidence,
        domain,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS conflicts_meta (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        status TEXT NOT NULL,
        resolution TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        perspectives_json TEXT NOT NULL,
        file_path TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS conflicts_fts USING fts5(
        id UNINDEXED,
        topic,
        perspectives_text,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS sim_runs_meta (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        benchmark TEXT NOT NULL,
        policy_model TEXT NOT NULL,
        next_id INTEGER NOT NULL,
        carried_from_json TEXT,
        aliases_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        file_path TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sim_problems_meta (
        run_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        opened_round INTEGER NOT NULL,
        status TEXT NOT NULL,
        merged_into TEXT,
        attempts_json TEXT NOT NULL,
        file_path TEXT NOT NULL,
        PRIMARY KEY (run_id, id)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS sim_problems_fts USING fts5(
        run_id UNINDEXED,
        problem_id UNINDEXED,
        name,
        attempts_text,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS memory_runtime_stats (
        memory_id TEXT PRIMARY KEY,
        usage_delta INTEGER NOT NULL DEFAULT 0,
        helpful_delta INTEGER NOT NULL DEFAULT 0,
        unhelpful_delta INTEGER NOT NULL DEFAULT 0,
        last_accessed TEXT
      );

      CREATE TABLE IF NOT EXISTS memory_embeddings (
        memory_id TEXT NOT NULL,
        model TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (memory_id, model)
      );
    `);
  }

  private resetFiles(): void {
    this.close();
    const rmOpts = { force: true, maxRetries: 5, retryDelay: 50 };
    fs.rmSync(this.dbPath, rmOpts);
    fs.rmSync(`${this.dbPath}-wal`, rmOpts);
    fs.rmSync(`${this.dbPath}-shm`, rmOpts);
  }

  rebuild(): void {
    this.resetFiles();
    this.open();
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }

  runTransaction(fn: () => void): void {
    const conn = this.open();
    conn.exec('BEGIN IMMEDIATE');
    try {
      fn();
      conn.exec('COMMIT');
    } catch (err) {
      try {
        conn.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  // ---- file_index helpers ----

  getAllFileIndex(): Map<string, FileIndexRow> {
    const conn = this.open();
    const rows = conn.prepare('SELECT path, mtime_ms, size, kind, entity_id FROM file_index').all() as unknown as FileIndexRow[];
    const map = new Map<string, FileIndexRow>();
    for (const r of rows) map.set(r.path, r);
    return map;
  }

  upsertFileIndex(row: FileIndexRow): void {
    const conn = this.open();
    conn
      .prepare(
        'INSERT OR REPLACE INTO file_index (path, mtime_ms, size, kind, entity_id) VALUES (?, ?, ?, ?, ?)',
      )
      .run(row.path, row.mtime_ms, row.size, row.kind, row.entity_id);
  }

  deleteIndexedFile(relPath: string, kind: string, entityId: string): void {
    const conn = this.open();
    conn.prepare('DELETE FROM file_index WHERE path = ?').run(relPath);

    if (kind === 'memory') {
      conn.prepare('DELETE FROM memories_meta WHERE id = ?').run(entityId);
      conn.prepare('DELETE FROM memories_fts WHERE id = ?').run(entityId);
      conn.prepare('DELETE FROM memory_links WHERE from_id = ? OR to_id = ?').run(entityId, entityId);
    } else if (kind === 'strategy') {
      conn.prepare('DELETE FROM strategies_meta WHERE id = ?').run(entityId);
      conn.prepare('DELETE FROM strategies_fts WHERE id = ?').run(entityId);
    } else if (kind === 'hypothesis') {
      conn.prepare('DELETE FROM conflicts_meta WHERE id = ?').run(entityId);
      conn.prepare('DELETE FROM conflicts_fts WHERE id = ?').run(entityId);
    } else if (kind === 'sim_run') {
      conn.prepare('DELETE FROM sim_runs_meta WHERE id = ?').run(entityId);
    } else if (kind === 'sim_problem') {
      const sep = entityId.indexOf(':');
      if (sep !== -1) {
        const runId = entityId.slice(0, sep);
        const probId = entityId.slice(sep + 1);
        conn.prepare('DELETE FROM sim_problems_meta WHERE run_id = ? AND id = ?').run(runId, probId);
        conn
          .prepare('DELETE FROM sim_problems_fts WHERE run_id = ? AND problem_id = ?')
          .run(runId, probId);
      }
    }
  }

  // ---- Memory CRUD & Search ----

  upsertMemory(rec: MemoryRecord): void {
    const conn = this.open();
    const aliases = rec.aliases ?? [];
    const relatedIds = rec.related_ids ?? [];

    conn
      .prepare(
        `INSERT OR REPLACE INTO memories_meta
         (id, category, importance, usage_count, helpful_count, unhelpful_count, source, role, tags_json, aliases_json, related_ids_json, archived, created_at, last_accessed, content, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.category,
        rec.importance,
        rec.usage_count,
        rec.helpful_count,
        rec.unhelpful_count,
        rec.source,
        rec.role,
        JSON.stringify(rec.tags),
        JSON.stringify(aliases),
        JSON.stringify(relatedIds),
        rec.archived ? 1 : 0,
        rec.created_at,
        rec.last_accessed,
        rec.content,
        rec.file_path,
      );

    conn.prepare('DELETE FROM memories_fts WHERE id = ?').run(rec.id);
    conn
      .prepare('INSERT INTO memories_fts (id, content, tags, aliases, category) VALUES (?, ?, ?, ?, ?)')
      .run(rec.id, rec.content, rec.tags.join(' '), aliases.join(' '), rec.category);

    conn.prepare('DELETE FROM memory_links WHERE from_id = ?').run(rec.id);
    const insertLink = conn.prepare(
      'INSERT OR IGNORE INTO memory_links (from_id, to_id) VALUES (?, ?)',
    );
    for (const targetId of relatedIds) {
      if (targetId && targetId !== rec.id) {
        insertLink.run(rec.id, targetId);
      }
    }
  }

  getOneHopRelatedMemories(
    seedIds: string[],
    options?: { includeArchived?: boolean },
  ): Array<{ record: MemoryRecord; viaId: string }> {
    if (seedIds.length === 0) return [];
    const conn = this.open();
    const placeholders = seedIds.map(() => '?').join(', ');
    const archivedClause = options?.includeArchived ? '' : 'AND m.archived = 0';

    const rows = conn
      .prepare(
        `SELECT m.*, l.from_id AS via_id
         FROM memory_links l
         JOIN memories_meta m ON m.id = l.to_id
         WHERE l.from_id IN (${placeholders}) ${archivedClause}
         UNION ALL
         SELECT m.*, l.to_id AS via_id
         FROM memory_links l
         JOIN memories_meta m ON m.id = l.from_id
         WHERE l.to_id IN (${placeholders}) ${archivedClause}`,
      )
      .all(...seedIds, ...seedIds) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      record: this.rowToMemory(r),
      viaId: String(r.via_id),
    }));
  }

  getMemoryById(id: string): MemoryRecord | null {
    const conn = this.open();
    const row = conn.prepare('SELECT * FROM memories_meta WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToMemory(row) : null;
  }

  getAllMemories(options?: { category?: MemoryCategory; includeArchived?: boolean }): MemoryRecord[] {
    const conn = this.open();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options?.category) {
      clauses.push('category = ?');
      params.push(options.category);
    }
    if (!options?.includeArchived) {
      clauses.push('archived = 0');
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = conn
      .prepare(`SELECT * FROM memories_meta ${where} ORDER BY last_accessed DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMemory(r));
  }

  searchMemories(
    query: string,
    limit = 30,
    options?: { category?: MemoryCategory; includeArchived?: boolean },
  ): RankedMemoryRow[] {
    const conn = this.open();
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];

    const clauses: string[] = ['memories_fts MATCH ?'];
    const params: Array<string | number> = [ftsQuery];

    if (options?.category) {
      clauses.push('m.category = ?');
      params.push(options.category);
    }
    if (!options?.includeArchived) {
      clauses.push('m.archived = 0');
    }
    params.push(limit);

    const rows = conn
      .prepare(
        `SELECT m.*, bm25(memories_fts) AS rank_score
         FROM memories_fts
         JOIN memories_meta m ON m.id = memories_fts.id
         WHERE ${clauses.join(' AND ')}
         ORDER BY rank_score ASC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      record: this.rowToMemory(r),
      bm25: Number(r.rank_score ?? 0),
    }));
  }

  private rowToMemory(row: Record<string, unknown>): MemoryRecord {
    return {
      id: String(row.id),
      kind: 'memory',
      category: row.category as MemoryCategory,
      importance: Number(row.importance),
      usage_count: Number(row.usage_count),
      helpful_count: Number(row.helpful_count),
      unhelpful_count: Number(row.unhelpful_count),
      source: row.source as MemorySource,
      role: row.role as AgentRole,
      tags: JSON.parse(String(row.tags_json || '[]')) as string[],
      aliases: JSON.parse(String(row.aliases_json || '[]')) as string[],
      related_ids: JSON.parse(String(row.related_ids_json || '[]')) as string[],
      archived: Number(row.archived) === 1,
      created_at: String(row.created_at),
      last_accessed: String(row.last_accessed),
      content: String(row.content),
      file_path: String(row.file_path),
    };
  }

  // ---- Strategy CRUD & Search ----

  upsertStrategy(rec: StrategyRecord): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT OR REPLACE INTO strategies_meta
         (id, domain, effectiveness, usage_count, created_at, last_validated, pattern, evidence, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.domain,
        rec.effectiveness,
        rec.usage_count,
        rec.created_at,
        rec.last_validated,
        rec.pattern,
        rec.evidence,
        rec.file_path,
      );

    conn.prepare('DELETE FROM strategies_fts WHERE id = ?').run(rec.id);
    conn
      .prepare('INSERT INTO strategies_fts (id, pattern, evidence, domain) VALUES (?, ?, ?, ?)')
      .run(rec.id, rec.pattern, rec.evidence, rec.domain);
  }

  getStrategyById(id: string): StrategyRecord | null {
    const conn = this.open();
    const row = conn.prepare('SELECT * FROM strategies_meta WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToStrategy(row) : null;
  }

  getAllStrategies(): StrategyRecord[] {
    const conn = this.open();
    const rows = conn
      .prepare('SELECT * FROM strategies_meta ORDER BY effectiveness DESC, usage_count DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToStrategy(r));
  }

  searchStrategies(query: string, limit = 10): RankedStrategyRow[] {
    const conn = this.open();
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];

    const rows = conn
      .prepare(
        `SELECT s.*, bm25(strategies_fts) AS rank_score
         FROM strategies_fts
         JOIN strategies_meta s ON s.id = strategies_fts.id
         WHERE strategies_fts MATCH ?
         ORDER BY rank_score ASC
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      record: this.rowToStrategy(r),
      bm25: Number(r.rank_score ?? 0),
    }));
  }

  private rowToStrategy(row: Record<string, unknown>): StrategyRecord {
    return {
      id: String(row.id),
      kind: 'strategy',
      domain: row.domain as StrategyDomain,
      effectiveness: Number(row.effectiveness),
      usage_count: Number(row.usage_count),
      created_at: String(row.created_at),
      last_validated: String(row.last_validated),
      pattern: String(row.pattern),
      evidence: String(row.evidence),
      file_path: String(row.file_path),
    };
  }

  // ---- Conflict CRUD & Search ----

  upsertConflict(rec: ConflictRecord): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT OR REPLACE INTO conflicts_meta
         (id, topic, status, resolution, created_at, updated_at, perspectives_json, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.topic,
        rec.status,
        rec.resolution,
        rec.created_at,
        rec.updated_at,
        JSON.stringify(rec.perspectives),
        rec.file_path,
      );

    const perspectivesText = rec.perspectives.map((p) => p.stance).join(' ');
    conn.prepare('DELETE FROM conflicts_fts WHERE id = ?').run(rec.id);
    conn
      .prepare('INSERT INTO conflicts_fts (id, topic, perspectives_text) VALUES (?, ?, ?)')
      .run(rec.id, rec.topic, perspectivesText);
  }

  getConflictById(id: string): ConflictRecord | null {
    const conn = this.open();
    const row = conn.prepare('SELECT * FROM conflicts_meta WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToConflict(row) : null;
  }

  getAllConflicts(onlyActive = false): ConflictRecord[] {
    const conn = this.open();
    const where = onlyActive ? "WHERE status IN ('open', 'leaning')" : '';
    const rows = conn
      .prepare(`SELECT * FROM conflicts_meta ${where} ORDER BY updated_at DESC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToConflict(r));
  }

  searchConflicts(query: string, limit = 10, onlyActive = false): ConflictRecord[] {
    const conn = this.open();
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];

    const activeFilter = onlyActive ? "AND c.status IN ('open', 'leaning')" : '';
    const rows = conn
      .prepare(
        `SELECT c.*
         FROM conflicts_fts
         JOIN conflicts_meta c ON c.id = conflicts_fts.id
         WHERE conflicts_fts MATCH ? ${activeFilter}
         ORDER BY bm25(conflicts_fts) ASC
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.rowToConflict(r));
  }

  private rowToConflict(row: Record<string, unknown>): ConflictRecord {
    return {
      id: String(row.id),
      kind: 'hypothesis',
      topic: String(row.topic),
      status: row.status as ConflictStatus,
      resolution: row.resolution === null || row.resolution === undefined ? null : String(row.resolution),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      perspectives: JSON.parse(String(row.perspectives_json || '[]')) as ConflictPerspective[],
      file_path: String(row.file_path),
    };
  }

  // ---- SIM Runs & Problems ----

  upsertSimRun(rec: SimRunRecord): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT OR REPLACE INTO sim_runs_meta
         (id, domain, benchmark, policy_model, next_id, carried_from_json, aliases_json, created_at, updated_at, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.domain,
        rec.benchmark,
        rec.policy_model,
        rec.next_id,
        rec.carried_from ? JSON.stringify(rec.carried_from) : null,
        JSON.stringify(rec.aliases),
        rec.created_at,
        rec.updated_at,
        rec.file_path,
      );
  }

  getSimRun(id: string): SimRunRecord | null {
    const conn = this.open();
    const row = conn.prepare('SELECT * FROM sim_runs_meta WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToSimRun(row) : null;
  }

  getAllSimRuns(): SimRunRecord[] {
    const conn = this.open();
    const rows = conn
      .prepare('SELECT * FROM sim_runs_meta ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToSimRun(r));
  }

  private rowToSimRun(row: Record<string, unknown>): SimRunRecord {
    return {
      id: String(row.id),
      kind: 'sim_run',
      domain: String(row.domain),
      benchmark: String(row.benchmark),
      policy_model: String(row.policy_model),
      next_id: Number(row.next_id),
      carried_from: row.carried_from_json
        ? (JSON.parse(String(row.carried_from_json)) as CarriedFrom)
        : null,
      aliases: JSON.parse(String(row.aliases_json || '{}')) as Record<string, string>,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      file_path: String(row.file_path),
    };
  }

  upsertSimProblem(rec: SimProblemRecord): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT OR REPLACE INTO sim_problems_meta
         (run_id, id, name, opened_round, status, merged_into, attempts_json, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.run_id,
        rec.id,
        rec.name,
        rec.opened_round,
        rec.status,
        rec.merged_into,
        JSON.stringify(rec.attempts),
        rec.file_path,
      );

    const attemptsText = rec.attempts.map((a) => `${a.what} ${a.files.join(' ')}`).join(' ');
    conn
      .prepare('DELETE FROM sim_problems_fts WHERE run_id = ? AND problem_id = ?')
      .run(rec.run_id, rec.id);
    conn
      .prepare(
        'INSERT INTO sim_problems_fts (run_id, problem_id, name, attempts_text) VALUES (?, ?, ?, ?)',
      )
      .run(rec.run_id, rec.id, rec.name, attemptsText);
  }

  getSimProblem(runId: string, problemId: string): SimProblemRecord | null {
    const conn = this.open();
    const row = conn
      .prepare('SELECT * FROM sim_problems_meta WHERE run_id = ? AND id = ?')
      .get(runId, problemId) as Record<string, unknown> | undefined;
    return row ? this.rowToSimProblem(row) : null;
  }

  private compareProblems(a: SimProblemRecord, b: SimProblemRecord): number {
    if (a.run_id !== b.run_id) return a.run_id.localeCompare(b.run_id);
    if (a.opened_round !== b.opened_round) return a.opened_round - b.opened_round;
    const numA = /^P(\d+)$/.exec(a.id);
    const numB = /^P(\d+)$/.exec(b.id);
    if (numA && numB) return Number(numA[1]) - Number(numB[1]);
    return a.id.localeCompare(b.id);
  }

  getSimProblems(runId: string, includeMerged = false): SimProblemRecord[] {
    const conn = this.open();
    const filter = includeMerged ? '' : "AND status != 'merged'";
    const rows = conn
      .prepare(
        `SELECT * FROM sim_problems_meta WHERE run_id = ? ${filter}`,
      )
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToSimProblem(r)).sort((a, b) => this.compareProblems(a, b));
  }

  getAllSimProblems(includeMerged = false): SimProblemRecord[] {
    const conn = this.open();
    const where = includeMerged ? '' : "WHERE status != 'merged'";
    const rows = conn
      .prepare(`SELECT * FROM sim_problems_meta ${where}`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToSimProblem(r)).sort((a, b) => this.compareProblems(a, b));
  }

  searchSimProblems(runId: string, query: string, limit = 10): RankedSimProblemRow[] {
    const conn = this.open();
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];

    const rows = conn
      .prepare(
        `SELECT p.*, bm25(sim_problems_fts) AS rank_score
         FROM sim_problems_fts
         JOIN sim_problems_meta p
           ON p.run_id = sim_problems_fts.run_id AND p.id = sim_problems_fts.problem_id
         WHERE sim_problems_fts MATCH ? AND p.run_id = ? AND p.status != 'merged'
         ORDER BY rank_score ASC
         LIMIT ?`,
      )
      .all(ftsQuery, runId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      record: this.rowToSimProblem(r),
      bm25: Number(r.rank_score ?? 0),
    }));
  }

  private rowToSimProblem(row: Record<string, unknown>): SimProblemRecord {
    return {
      id: String(row.id),
      kind: 'sim_problem',
      run_id: String(row.run_id),
      name: String(row.name),
      opened_round: Number(row.opened_round),
      status: row.status as SimProblemStatus,
      merged_into: row.merged_into === null || row.merged_into === undefined ? null : String(row.merged_into),
      attempts: JSON.parse(String(row.attempts_json || '[]')) as SimAttemptRecord[],
      file_path: String(row.file_path),
    };
  }

  // ---- Runtime Stats (Git-Friendly Volatile Counters) ----

  bumpMemoryRuntimeStats(input: {
    memoryId: string;
    usageDelta?: number;
    helpfulDelta?: number;
    unhelpfulDelta?: number;
    lastAccessed?: string;
  }): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT INTO memory_runtime_stats (memory_id, usage_delta, helpful_delta, unhelpful_delta, last_accessed)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           usage_delta = usage_delta + excluded.usage_delta,
           helpful_delta = helpful_delta + excluded.helpful_delta,
           unhelpful_delta = unhelpful_delta + excluded.unhelpful_delta,
           last_accessed = COALESCE(excluded.last_accessed, memory_runtime_stats.last_accessed)`,
      )
      .run(
        input.memoryId,
        input.usageDelta ?? 0,
        input.helpfulDelta ?? 0,
        input.unhelpfulDelta ?? 0,
        input.lastAccessed ?? null,
      );
  }

  getAllMemoryRuntimeStats(): Map<string, MemoryRuntimeStats> {
    const conn = this.open();
    const rows = conn.prepare('SELECT * FROM memory_runtime_stats').all() as Array<
      Record<string, unknown>
    >;
    const map = new Map<string, MemoryRuntimeStats>();
    for (const r of rows) {
      map.set(String(r.memory_id), {
        memory_id: String(r.memory_id),
        usage_delta: Number(r.usage_delta ?? 0),
        helpful_delta: Number(r.helpful_delta ?? 0),
        unhelpful_delta: Number(r.unhelpful_delta ?? 0),
        last_accessed: r.last_accessed ? String(r.last_accessed) : null,
      });
    }
    return map;
  }

  // ---- Local Semantic Embeddings Cache ----

  getMemoryEmbeddings(model: string): Map<string, MemoryEmbeddingRow> {
    const conn = this.open();
    const rows = conn
      .prepare('SELECT * FROM memory_embeddings WHERE model = ?')
      .all(model) as Array<Record<string, unknown>>;
    const map = new Map<string, MemoryEmbeddingRow>();
    for (const r of rows) {
      map.set(String(r.memory_id), {
        memory_id: String(r.memory_id),
        model: String(r.model),
        content_hash: String(r.content_hash),
        vector: JSON.parse(String(r.vector_json || '[]')) as number[],
        updated_at: String(r.updated_at),
      });
    }
    return map;
  }

  upsertMemoryEmbedding(row: MemoryEmbeddingRow): void {
    const conn = this.open();
    conn
      .prepare(
        `INSERT OR REPLACE INTO memory_embeddings (memory_id, model, content_hash, vector_json, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.memory_id, row.model, row.content_hash, JSON.stringify(row.vector), row.updated_at);
  }

  // ---- Counts ----

  getCounts(): {
    memories: number;
    archived_memories: number;
    strategies: number;
    conflicts: number;
    active_conflicts: number;
    sim_runs: number;
    sim_problems: number;
  } {
    const conn = this.open();
    const count = (sql: string) => Number((conn.prepare(sql).get() as { c: number }).c);
    return {
      memories: count('SELECT COUNT(*) AS c FROM memories_meta WHERE archived = 0'),
      archived_memories: count('SELECT COUNT(*) AS c FROM memories_meta WHERE archived = 1'),
      strategies: count('SELECT COUNT(*) AS c FROM strategies_meta'),
      conflicts: count('SELECT COUNT(*) AS c FROM conflicts_meta'),
      active_conflicts: count("SELECT COUNT(*) AS c FROM conflicts_meta WHERE status IN ('open', 'leaning')"),
      sim_runs: count('SELECT COUNT(*) AS c FROM sim_runs_meta'),
      sim_problems: count("SELECT COUNT(*) AS c FROM sim_problems_meta WHERE status != 'merged'"),
    };
  }
}
