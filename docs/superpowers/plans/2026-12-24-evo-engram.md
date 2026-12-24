# Evo-Engram Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `evo-engram`, a MIT-licensed, zero-Docker, local-first universal MCP memory server combining plain Markdown files as source of truth, a rebuildable `node:sqlite` FTS5 cognitive memory engine, and Google's Self-Improvement Memory (SIM / CRSI, `arXiv:2611.18856v2`) with 5 real-world upgrades.

**Architecture:** Plain Markdown files with YAML frontmatter under `<vault>/` are the authoritative store; `<vault>/.index/cache.sqlite` (Node.js 24 native `node:sqlite` + FTS5 in WAL mode) is a lazily-synced, disposable local index protected on mutations by a cross-process lockfile (`vault.lock`). All 14 MCP tools, 3 resources, and 2 prompts run locally over `StdioServerTransport` with zero external LLM/embedding calls—the connected host LLM acts as Proposer and Selector.

**Tech Stack:** Node.js >=24 (`node:sqlite` `DatabaseSync`), TypeScript (ESM, strict), `@modelcontextprotocol/sdk`, `zod`, `yaml`, `pino` (strictly to `stderr`), `vitest`.

**Spec:** `/home/prakoso-dev/evo-engram/docs/superpowers/specs/2026-12-24-evo-engram-design.md`

## Global Constraints

- Runtime floor: Node.js `>=24.0.0` (uses built-in `node:sqlite` with FTS5 and `bm25()`; zero native C++ addons, zero Bun dependency).
- License: `MIT`; zero Obsidian syntax (`[[wikilinks]]`), branding, or dependency; use standard relative Markdown links `[label](./path.md)`.
- Zero external infrastructure or API keys: no Docker, no Redis/Postgres/Qdrant/Neo4j, no REST API, no dashboard, no internal LLM/embedding network calls.
- `stdout` purity: `stdout` is strictly reserved for MCP JSON-RPC framing; all logs go through `pino(pino.destination(2))` (`stderr`), with level `EVO_ENGRAM_LOG_LEVEL` (default `warn`, `silent` in tests).
- Atomic Markdown writes: write `<target>.<pid>.<rand>.tmp` in the same directory then `fs.renameSync(tmp, target)`.
- Pure reads: `memory_query` and `sim_get_context` must never modify tracked `.md` files (keeping `git status` clean).
- Valid identifier constraint: `run_id` and `problem_id` must match `/^[a-zA-Z0-9._-]+$/` to prevent path traversal outside `<vault>`.
- Verbatim Appendix D.2 rules: all 8 SIM guidance rules from `arXiv:2611.18856v2` must appear verbatim in `sim_get_context` (`full` / `problem_only`) and the `crsi-proposer` / `crsi-selector` prompts.

## Review Focus

- **FTS5 query syntax injection/errors:** Queries containing `-`, `:`, `"`, `*`, `C++`, or boolean operators (`AND`/`OR`/`NOT`) must be sanitized into safe FTS5 token queries so `MATCH` never throws a SQLite syntax error. *(Pinned in Tasks 1 & 3)*
- **Human edits & malformed YAML resilience:** Freeform user text outside `<!-- evo-engram:auto-start -->` / `<!-- evo-engram:auto-end -->` must survive MCP updates verbatim (including if markers are deleted), and a broken `.md` file must be skipped with a warning in `vault_status.warnings` without breaking other tools. *(Pinned in Task 1)*
- **SIM math edge cases & transfer isolation:** `predicted: []`, `total: 0`, and carried-over failed attempts from another model/benchmark must never produce `NaN` or trigger false anti-thrashing in the target run. *(Pinned in Task 4)*
- **Path traversal & Mermaid escaping:** Malicious `run_id` (e.g. `../pwn`) must fail Zod validation, and root-cause strings containing `"`, `[`, `]`, `(`, `)`, or newlines must be escaped cleanly in `EVOLUTION.md` Mermaid nodes. *(Pinned in Tasks 4 & 6)*
- **Cross-process lock contention & stdio framing:** Concurrent processes invoking `sim_record_prediction` on the same run must allocate distinct sequential `P<next_id>` IDs without lost updates, and running the MCP server binary must emit zero non-JSON-RPC bytes to `stdout`. *(Pinned in Tasks 7 & 8)*

---

## File Map

| File | Responsibility |
|---|---|
| `package.json`, `tsconfig.json`, `vitest.config.ts`, `LICENSE`, `.gitignore` | Node 24 ESM project config, `evo-engram` CLI bin, MIT license |
| `src/logger.ts` | Pino logger strictly writing to `stderr` (silent when `VITEST` is set) |
| `src/types.ts` | Shared TypeScript interfaces & Zod schemas for Vault, Task Memory, Strategy, Conflict, SIM, and Appendix D.3 JSON |
| `src/vault/markdown.ts` | YAML frontmatter parse/stringify, atomic file write, `auto-start`/`auto-end` block patching, safe slug/ID helpers |
| `src/vault/lock.ts` | Cross-process exclusive lockfile `<vault>/.index/vault.lock` with retry backoff & 10s stale-lock recovery |
| `src/vault/index-db.ts` | `node:sqlite` `DatabaseSync` wrapper (WAL, `busy_timeout=5000`, schema versioning, FTS5 tables, safe FTS5 query builder, corruption rebuild) |
| `src/vault/sync.ts` | `VaultSync.ensureSynced()` incremental `(mtime_ms, size)` walk, tolerant YAML parsing with `sync_warnings`, vault `.gitignore` setup |
| `src/memory/scoring.ts` | Pure functions: write filter (`>=0.15`), token+bigram Jaccard novelty (`>=0.85`), `inferTaskType`/`scoreTaskRelevance`, 5-signal reranker, 4-signal confidence, deterministic 3-tier compression |
| `src/memory/memory-service.ts` | `memory_store` (incl. archive/unarchive), pure-read `memory_query` (75/15/10 token budget), `memory_feedback` |
| `src/memory/strategy-service.ts` | `strategy_record` (create + EMA `alpha=0.2`), strategy FTS/domain search |
| `src/memory/conflict-service.ts` | `conflict_manage` (`create`, `add_evidence`, `resolve`), active conflict queries & `open -> leaning -> resolved` transitions |
| `src/sim/guidance.ts` | Verbatim 8 Appendix D.2 rules + `crsi-proposer` / `crsi-selector` prompt builders |
| `src/sim/sim-service.ts` | `sim_init_run`, `sim_carry_over`, `sim_record_prediction` (exact-match + FTS5/Jaccard near-dup), `sim_record_outcome` (precision, anti-thrashing, auto-resolve), `sim_merge_problems` (transitive aliases) |
| `src/sim/sim-context.ts` | `sim_get_context` (`full` \| `problem_only` \| `none`, `max_tokens` tiered compression, provenance priority, rejected notes, anti-thrashing banners) |
| `src/sim/sim-report.ts` | `sim_transfer_json` (strict Appendix D.3 + optional `_evo` roundtrip, inline-only / optional vault export) & `sim_report` (`EVOLUTION.md` Mermaid lineage + Cross-Model Scorecard) |
| `src/mcp/server.ts` | `createEvoEngramServer(vaultPath)` registering 14 Tools, 3 Resources, 2 Prompts |
| `src/index.ts` | CLI entry (`--vault` / `EVO_ENGRAM_VAULT` / `<cwd>/.evo-engram`) connecting `StdioServerTransport` |
| `README.md` | User-facing documentation, 30s MCP setup snippets, architecture overview, paper citation |

---

### Task 1: Project Scaffold, Types & Vault Infrastructure (Markdown + Lock + SQLite Sync)

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `LICENSE`, `.gitignore`
- Create: `src/logger.ts`, `src/types.ts`
- Create: `src/vault/markdown.ts`, `src/vault/lock.ts`, `src/vault/index-db.ts`, `src/vault/sync.ts`
- Create: `tests/helpers.ts`, `tests/vault.test.ts`

**Interfaces:**
- Produces:
  - `src/logger.ts`: `logger`, `createLogger(name: string)`
  - `src/types.ts`: `MemoryCategory`, `MemorySource`, `AgentRole`, `TaskType`, `MemoryRecord`, `StrategyRecord`, `ConflictRecord`, `ConflictPerspective`, `SimRunRecord`, `SimProblemRecord`, `SimAttemptRecord`, `CarriedFrom`, `AppendixD3Json`, `SyncWarning`, `SafeIdSchema`
  - `src/vault/markdown.ts`: `parseMarkdownDoc<T>(raw: string): { frontmatter: T; body: string }`, `serializeMarkdownDoc(frontmatter: Record<string, unknown>, body: string): string`, `patchAutoSection(existingBody: string | null, generatedContent: string): string`, `atomicWriteFile(filePath: string, content: string): void`, `slugify(text: string, maxLen?: number): string`, `shortId(prefix: string): string`
  - `src/vault/lock.ts`: `withVaultLock<T>(vaultPath: string, fn: () => Promise<T> | T, options?: { timeoutMs?: number; staleMs?: number }): Promise<T>`
  - `src/vault/index-db.ts`: `VaultIndexDb` (`open`, `close`, `rebuild`, `sanitizeFtsQuery(raw: string): string`, CRUD & FTS query helpers for `file_index`, `memories_*`, `strategies_*`, `conflicts_*`, `sim_runs_meta`, `sim_problems_*`)
  - `src/vault/sync.ts`: `VaultSync` (`constructor(vaultPath: string)`, `vaultPath`, `db: VaultIndexDb`, `ensureLayout()`, `ensureSynced(): SyncWarning[]`, `rebuildIndex(): SyncWarning[]`, `getWarnings(): SyncWarning[]`, `close()`)

- [ ] **Step 1: Initialize project config and install dependencies in `/home/prakoso-dev/evo-engram`**

Create `package.json` (`"type": "module"`, `"engines": { "node": ">=24.0.0" }`, `"bin": { "evo-engram": "./dist/index.js" }`, scripts `build`, `test`, `start`, dependencies `@modelcontextprotocol/sdk`, `zod`, `yaml`, `pino`, devDependencies `typescript`, `@types/node`, `vitest`), `tsconfig.json` (`target: "ES2024"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `rootDir: "src"`, `outDir: "dist"`), `vitest.config.ts`, `LICENSE` (MIT), and `.gitignore`.
Run: `npm install` in `/home/prakoso-dev/evo-engram`.
Expected: `node_modules` installed cleanly with exit code 0.

- [ ] **Step 2: Write failing tests in `tests/vault.test.ts` (and `tests/helpers.ts`)**

Test cases:
- `test_frontmatter_roundtrip_and_atomic_write`: serializes and re-parses complex frontmatter (nested `attempts[]`, arrays, ISO dates) identically; writes atomically with no leftover `.tmp` files.
- `test_patch_auto_section_preserves_human_notes`: preserves notes above and below `<!-- evo-engram:auto-start -->` / `<!-- evo-engram:auto-end -->`, and appends cleanly if markers were deleted by a human.
- `test_vault_sync_incremental_and_corruption_rebuild`: creates `.md` files across `memories/`, `strategies/`, `conflicts/`, `sim/runs/`, `sim/problems/`; verifies `ensureSynced()` indexes them; modifies one file manually and verifies re-index; deletes `.index/cache.sqlite` and verifies transparent rebuild.
- `test_malformed_yaml_skipped_with_warning`: writes a broken YAML `.md` file alongside a valid one; verifies `ensureSynced()` indexes the valid file, skips the broken one, and returns a `SyncWarning` with the file path without throwing.
- `test_fts5_sanitization_handles_special_chars`: queries `C++`, `foo-bar`, `a:b`, `"unbalanced`, `AND OR NOT` via `sanitizeFtsQuery` + FTS5 `MATCH` without throwing.
- `test_vault_lock_recovers_stale_lock`: creates a backdated `.index/vault.lock` (>10s old) and verifies `withVaultLock` recovers it and runs the callback cleanly.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npx vitest run tests/vault.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 4: Implement `src/logger.ts`, `src/types.ts`, `src/vault/markdown.ts`, `src/vault/lock.ts`, `src/vault/index-db.ts`, and `src/vault/sync.ts`**

Key pinned details:
- `src/logger.ts`: `pino({ level: process.env.VITEST ? 'silent' : (process.env.EVO_ENGRAM_LOG_LEVEL ?? 'warn') }, pino.destination(2))`.
- `src/vault/index-db.ts`: open `<vault>/.index/cache.sqlite` with `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`, store `schema_version = '1'` in `schema_meta`, create all 4 FTS5 tables (`memories_fts`, `strategies_fts`, `conflicts_fts`, `sim_problems_fts`). `sanitizeFtsQuery` extracts alphanumeric/unicode word tokens, drops FTS operators or wraps each token in `"..."` joined by spaces (returning `""` if no tokens).
- `src/vault/sync.ts`: ensures `<vault>/.gitignore` contains `.index/`, walks `memories/`, `strategies/`, `conflicts/`, `sim/runs/`, `sim/problems/`, diffs `(mtime_ms, size)` against `file_index`, catches YAML/Zod errors per-file into `SyncWarning[]` and logs to `stderr`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npx vitest run tests/vault.test.ts`
Expected: PASS (all 6 tests green).

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: scaffold evo-engram project and vault markdown-sqlite sync layer"
```

---

### Task 2: Pure Cognitive Scoring, Dedup & Deterministic Compression

**Files:**
- Create: `src/memory/scoring.ts`
- Create: `tests/scoring.test.ts`

**Interfaces:**
- Consumes: `src/types.ts` (`MemoryRecord`, `TaskType`, `AgentRole`)
- Produces:
  - `IMPORTANCE_THRESHOLD = 0.15`, `NOVELTY_THRESHOLD = 0.85`
  - `passesImportanceFilter(importance: number): boolean`
  - `textSimilarity(a: string, b: string): number` (average of normalized token Jaccard and character-bigram Jaccard in `[0, 1]`)
  - `inferTaskType(text: string): TaskType` (`coding | planning | analysis | chat | general`)
  - `scoreTaskRelevance(tags: string[], taskType: TaskType): number`
  - `computeConfidence(input: { usageCount: number; activeConflictCount: number; source: string; createdAt: string; nowMs?: number }): number`
  - `computeFeedbackBoost(helpfulCount: number, unhelpfulCount: number): number`
  - `computeCompositeScore(input: { textRelevance: number; lastAccessed: string; importance: number; tags: string[]; taskType: TaskType; usageCount: number; helpfulCount: number; unhelpfulCount: number; confidence: number; memoryRole: AgentRole; requestedRole?: AgentRole; nowMs?: number }): number`
  - `estimateTokens(text: string): number` (`Math.ceil(text.length / 4)`)
  - `compressMemoryItem(item: { content: string; category: string; tags: string[] }, tier: 'raw' | 'summary' | 'insight'): string`
  - `applyTieredCompression<T extends { content: string; category: string; tags: string[] }>(rankedItems: T[], maxTokens: number): { items: Array<T & { tier: 'raw' | 'summary' | 'insight'; rendered: string; tokens: number }>; compressionApplied: boolean; totalTokens: number }`

- [ ] **Step 1: Write failing tests in `tests/scoring.test.ts`**

Test cases:
- `test_write_filter_threshold`: `0.14` fails, `0.15` and `0.8` pass.
- `test_text_similarity_dedup`: near-identical phrasing scores `>= 0.85`; unrelated text scores `< 0.3`.
- `test_task_type_inference_and_relevance`: `"fix TypeScript compiler bug"` → `'coding'`; matching tags outscore non-matching tags; `'general'` returns `0.5`.
- `test_four_signal_confidence_formula`: asserts exact formula `0.30*min(1, uses/15) + 0.25*(1 - conflicts/(conflicts+3)) + 0.25*source_trust + 0.20*exp(-0.005*age_hours)` with fixed `nowMs`, verifying `direct=1.0`, `reflection=0.8`, `agent=0.7`, `import=0.6`, `unknown=0.3`, and conflict penalty drop.
- `test_composite_reranker_weights_and_boosts`: verifies 5-signal weights (`0.35/0.25/0.20/0.10/0.10`), `feedback_boost` neutral `1.0` when `0/0` and bounded `[0.5, 1.5]`, `confidence_boost = 0.5 + 0.75 * confidence`, and `role_boost` (`1.15` match, `1.0` general, `0.7` other).
- `test_deterministic_tiered_compression`: with 8 long items and a tight `maxTokens = 120`, compresses lowest-ranked items first (`raw → summary → insight`), keeps highest-ranked items richer, sets `compressionApplied = true`, and respects token cap (or drops trailing items if even `insight` exceeds budget).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/scoring.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/memory/scoring.ts`**

Implement all pure functions matching the exact formulas in Spec Section 6.1. `summary` tier takes first 2 non-empty sentences or bullet lines capped at 200 chars; `insight` tier formats `[category|tag1,tag2] <first 90 chars>`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/scoring.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/memory/scoring.ts tests/scoring.test.ts && git commit -m "feat: add pure cognitive scoring, confidence, dedup, and compression engine"
```

---

### Task 3: Task Memory, Strategy & Conflict Services

**Files:**
- Create: `src/memory/memory-service.ts`
- Create: `src/memory/strategy-service.ts`
- Create: `src/memory/conflict-service.ts`
- Create: `tests/task-memory.test.ts`

**Interfaces:**
- Consumes: `src/vault/sync.ts` (`VaultSync`), `src/vault/markdown.ts`, `src/vault/lock.ts`, `src/memory/scoring.ts`
- Produces:
  - `StrategyService`: `record(input: { id?: string; pattern?: string; evidence?: string; domain?: string; effective?: boolean }): Promise<StrategyRecord>`, `search(query: string, limit?: number): StrategyRecord[]`
  - `ConflictService`: `manage(input: { action: 'create' | 'add_evidence' | 'resolve'; conflict_id?: string; topic?: string; memory_id_a?: string; memory_id_b?: string; stance_a?: string; stance_b?: string; perspective_index?: number; confidence_boost?: number; resolution?: string }): Promise<ConflictRecord>`, `getActiveConflictCounts(memoryIds: string[]): Map<string, number>`, `findRelevantActive(query: string, memoryIds: string[]): ConflictRecord[]`
  - `MemoryService`: `store(input: { content?: string; category?: MemoryCategory; importance?: number; source?: MemorySource; role?: AgentRole; tags?: string[]; archive_id?: string; archived?: boolean }): Promise<{ stored: boolean; id?: string; existing_id?: string; reason?: string; archived?: boolean }>`, `query(input: { query: string; task_type?: TaskType; agent_role?: AgentRole; include_other_roles?: boolean; include_archived?: boolean; include_strategies?: boolean; include_conflicts?: boolean; max_tokens?: number; limit?: number }): Promise<MemoryQueryResult>`, `recordFeedback(items: Array<{ memory_id: string; helpful: boolean }>): Promise<{ updated: string[]; missing: string[] }>`

- [ ] **Step 1: Write failing tests in `tests/task-memory.test.ts`**

Test cases:
- `test_memory_store_write_filter_and_dedup`: rejects `importance: 0.1`; stores valid memory to `memories/<category>/mem_*.md`; re-storing near-identical text returns `{ stored: false, reason: 'duplicate', existing_id }` and bumps `usage_count` in Markdown.
- `test_memory_query_is_pure_read_and_respects_archive_and_roles`: stores memories, snapshots file `mtimeMs` and exact file contents, runs `memory.query(...)` (including with FTS special chars like `"node:sqlite C++"`), asserts zero `.md` files changed on disk; verifies role filtering (`coder` excludes `pm` unless `include_other_roles: true`) and `archive_id` excludes archived memories by default.
- `test_memory_feedback_shifts_ranking`: positive feedback on memory B and negative on memory A bumps `helpful_count`/`usage_count` in Markdown and boosts B's score above A on subsequent query.
- `test_strategy_ema_reinforcement`: creates strategy (default `effectiveness: 0.5`), records `effective: true` → `0.6`, then `effective: false` → `0.48`, verifying Markdown persistence and `usage_count: 2`.
- `test_conflict_lifecycle_and_confidence_impact`: creates conflict between two memories (`open`), verifies active conflict reduces memory confidence; adds evidence with default `confidence_boost: 0.1` until `leaning` (`>=0.7`) and `resolved` (`>=0.8 && evidence>=3`); verifies resolved conflict no longer penalizes confidence and neither memory is deleted or archived; verifies human notes outside `auto-start`/`auto-end` in conflict `.md` survive updates.
- `test_memory_query_75_15_10_token_budget`: with memories + strategies + active conflicts and `max_tokens: 400`, returns all three sections within budget, rolling unused strategy/conflict budget back into memories when disabled or empty.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/task-memory.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/memory/strategy-service.ts`, `src/memory/conflict-service.ts`, and `src/memory/memory-service.ts`**

All mutations wrap in `withVaultLock(vaultPath, ...)` and call `sync.ensureSynced()` before reading/mutating. `MemoryService.query` calls `sync.ensureSynced()` without acquiring a write lock and never writes to disk.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/task-memory.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/memory/ tests/task-memory.test.ts && git commit -m "feat: implement task memory, strategy EMA, and conflict hypothesis services"
```

---

### Task 4: SIM Core Service (Runs, Carry-Over, Prediction, Outcome, Anti-Thrashing, Merge)

**Files:**
- Create: `src/sim/sim-service.ts`
- Create: `tests/sim-core.test.ts`

**Interfaces:**
- Consumes: `src/vault/sync.ts`, `src/vault/markdown.ts`, `src/vault/lock.ts`, `src/memory/scoring.ts` (`textSimilarity`)
- Produces:
  - `SimService`:
    - `initRun(input: { run_id: string; domain: string; benchmark: string; policy_model: string }): Promise<SimRunRecord>`
    - `carryOver(input: { source_run_id: string; target_run_id: string; domain: string; benchmark: string; policy_model: string }): Promise<SimRunRecord>`
    - `recordPrediction(input: { run_id: string; round: number; sample?: number; problem_id?: string; root_cause?: string; what: string; files: string[]; predicted: string[] }): Promise<{ problem_id: string; attempt_id: string; created_problem: boolean; exact_matched: boolean; similar_problems: Array<{ problem_id: string; name: string; similarity: number }> }>`
    - `recordOutcome(input: { run_id: string; problem_id: string; attempt_id: string; fixed: string[]; missed: string[]; regressed?: string[]; passed: number; total: number; accepted: boolean; mark_resolved?: boolean }): Promise<{ problem_id: string; attempt_id: string; status: SimProblemRecord['status']; prediction_precision: number | null; thrashing: boolean }>`
    - `mergeProblems(input: { run_id: string; source_problem_id: string; target_problem_id: string }): Promise<{ target_problem_id: string; merged_attempts: number; aliases: Record<string, string> }>`
    - `getRun(runId: string): { run: SimRunRecord; problems: SimProblemRecord[] }`
    - `listRuns(): SimRunRecord[]`
    - `getPendingAttemptsCount(): number`
    - `getThrashingProblems(): Array<{ run_id: string; problem_id: string; name: string }>`

- [ ] **Step 1: Write failing tests in `tests/sim-core.test.ts`**

Test cases:
- `test_init_run_and_reject_path_traversal_id`: creates `sim/runs/run_1.md`; rejects `run_id: "../escape"` with validation error.
- `test_prediction_exact_match_and_near_duplicate_suggestions`: records prediction with `root_cause: "Premature completion before verifier passes"` → creates `P1`; second prediction with identical trimmed/case-insensitive `root_cause` attaches to `P1` (`exact_matched: true`); third prediction with similar wording `"Premature completion without running verifier"` creates `P2` AND returns `P1` in `similar_problems` (`similarity >= 0.45`).
- `test_outcome_calibration_zero_division_and_auto_resolve`:
  - `predicted: []`, `total: 0` → `prediction_precision: null`, no `NaN`.
  - `predicted: ['t1', 't2']`, `fixed: ['t1']`, `missed: ['t2']` → `prediction_precision: 0.5`.
  - `accepted: true`, `predicted: ['t1']`, `fixed: ['t1']`, `missed: []`, `regressed: []` → auto-marks `status: 'resolved'` (unless `mark_resolved: false`); a later prediction citing `P1` reopens it to `'active'`.
- `test_anti_thrashing_scope_and_recovery`: 3 consecutive completed attempts in the same `(domain, benchmark, policy_model)` with `missed` or `regressed` and non-improving `passed/total` (including ties like `10/20`, `10/20`, `10/20`) set `status: 'thrashing'`; a 4th `accepted: true` attempt improving to `14/20` with `regressed: []` clears `thrashing`.
- `test_carry_over_resets_statuses_and_isolates_thrashing`: carries over a run with `resolved` and `thrashing` problems into a new `policy_model`; verifies source run is untouched, target problems reset to `status: 'active'`, `carried_from` & `aliases` & `next_id` preserved, and 1 failed attempt in the target model does NOT trigger thrashing from source attempts.
- `test_merge_problems_preserves_all_attempts_and_transitive_aliases`: merges `P3 -> P2` then `P2 -> P1`; verifies `P1` contains all attempts chronologically, `aliases` has `P3: "P1"` and `P2: "P1"`, and source files have `status: 'merged'` with `merged_into`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sim-core.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/sim/sim-service.ts`**

Follow Spec Section 6.2(2, 3, 4, 6) strictly. All mutations run inside `withVaultLock`, re-reading the latest Markdown state before allocating `P<next_id>` or mutating attempts. All rendered Markdown bodies use `patchAutoSection` so human notes are preserved.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/sim-core.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sim/sim-service.ts tests/sim-core.test.ts && git commit -m "feat: implement SIM core lifecycle, carry-over, anti-thrashing, and transitive merge"
```

---

### Task 5: SIM Guidance Rules & Token-Budgeted Context Builder (`sim_get_context`)

**Files:**
- Create: `src/sim/guidance.ts`
- Create: `src/sim/sim-context.ts`
- Create: `tests/sim-context.test.ts`

**Interfaces:**
- Consumes: `src/sim/sim-service.ts` (`SimService`), `src/memory/scoring.ts` (`estimateTokens`)
- Produces:
  - `src/sim/guidance.ts`: `APPENDIX_D2_RULES: readonly string[]` (exact 8 verbatim rules), `formatGuidanceBlock(): string`, `buildProposerPrompt(contextMarkdown: string, runId: string): string`, `buildSelectorPrompt(contextMarkdown: string, runId: string): string`
  - `src/sim/sim-context.ts`: `buildSimContext(sim: SimService, input: { run_id: string; mode?: 'full' | 'problem_only' | 'none'; max_tokens?: number; include_rejected?: boolean }): { context: string; mode: 'full' | 'problem_only' | 'none'; estimated_tokens: number; compressed: boolean; problem_count: number; thrashing_problems: string[] }`

- [ ] **Step 1: Write failing tests in `tests/sim-context.test.ts`**

Test cases:
- `test_verbatim_appendix_d2_rules_in_full_and_problem_only`: asserts all 8 exact strings from Spec Section 6.2(1) appear in `'full'` and `'problem_only'` outputs, and are omitted in `'none'`.
- `test_ablation_modes_and_pending_exclusion`: `'full'` includes rationale, files, predicted, fixed, missed, passed/total, provenance; `'problem_only'` includes problem IDs & root-cause names only (no attempts/outcomes); `'none'` includes no problems; abandoned `pending` attempts never appear.
- `test_rejected_attempts_compact_note_vs_full`: with `include_rejected: false` (default), rejected attempts are excluded from full history but a compact 1-line rejected-direction note is shown; with `include_rejected: true`, rejected attempts render in full with `[rejected]` tag.
- `test_token_budgeted_compression_and_provenance_priority`: populates a run with 10 verbose problems (some resolved from another model/domain, some active/thrashing in the current model/benchmark), calls `buildSimContext` with `max_tokens: 500`; asserts `compressed: true`, `estimated_tokens <= 500` (within header tolerance), thrashing problem keeps full detail + `ANTI-THRASHING WARNING`, while older resolved cross-domain problems compress to 1-line summaries while preserving `id`, `name`, and `aliases`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sim-context.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/sim/guidance.ts` and `src/sim/sim-context.ts`**

Copy the 8 Appendix D.2 rules verbatim from Spec Section 6.2(1). Pure read (never touches `.md` files). Prioritize problems for full retention by: `thrashing` (+100) > `active` (+50) > `resolved` (+0), plus provenance match (`same policy_model && same benchmark` +30, `same domain` +15, other +0), plus latest round recency.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/sim-context.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sim/guidance.ts src/sim/sim-context.ts tests/sim-context.test.ts && git commit -m "feat: add verbatim Appendix D.2 guidance and token-budgeted SIM context builder"
```

---

### Task 6: Appendix D.3 JSON Import/Export & `EVOLUTION.md` Mermaid Report Generator

**Files:**
- Create: `src/sim/sim-report.ts`
- Create: `tests/sim-report.test.ts`

**Interfaces:**
- Consumes: `src/sim/sim-service.ts` (`SimService`), `src/vault/markdown.ts`, `src/vault/lock.ts`, `src/types.ts`
- Produces:
  - `exportSimJson(sim: SimService, vaultPath: string, input: { run_id: string; include_extensions?: boolean; include_rejected?: boolean; save_to_vault?: boolean }): Promise<{ payload: AppendixD3Json; saved_path?: string }>`
  - `importSimJson(sim: SimService, input: { run_id: string; payload: unknown; domain?: string; benchmark?: string; policy_model?: string; on_conflict?: 'error' | 'overwrite' }): Promise<{ run_id: string; imported_problems: number; imported_attempts: number }>`
  - `generateEvolutionReport(sim: SimService, vaultPath: string): Promise<{ path: string; markdown: string; scorecard: Array<{ policy_model: string; runs: number; attempts: number; accepted: number; acceptance_rate: number; avg_precision: number | null; fixed: number; missed: number; regressed: number; best_pass_rate: number | null }> }>`

- [ ] **Step 1: Write failing tests in `tests/sim-report.test.ts`**

Test cases:
- `test_strict_appendix_d3_export_matches_paper_schema`: exports a run containing merged problems, pending attempts, rejected attempts, and accepted attempts with defaults (`include_extensions: false`, `include_rejected: false`); asserts exact top-level keys (`next_id`, `carried_from`, `aliases`, `problems`) with no merged problems, no pending attempts, no rejected attempts, and no `_evo` keys.
- `test_extensions_roundtrip_and_save_to_vault`: exports with `include_extensions: true, include_rejected: true, save_to_vault: true`; verifies `<vault>/sim/exports/<run_id>.json` exists; imports into a new `run_id` and verifies `regressed`, rejected attempts, and `status` survive losslessly; verifies `on_conflict: 'error'` rejects existing run while `'overwrite'` replaces it.
- `test_evolution_report_mermaid_and_scorecard`: creates a 2-run chain (`claude-opus-4` → `gemini-2.5-pro`) with root-cause names containing quotes `"`, brackets `[()]`, and newlines; calls `generateEvolutionReport`; verifies `<vault>/EVOLUTION.md` is written, contains a valid `mermaid` `flowchart LR` block with properly escaped labels, accurate Cross-Model Scorecard numbers, and relative Markdown links to problem files.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/sim-report.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/sim/sim-report.ts`**

Validate imported payloads with Zod (`AppendixD3ImportSchema`), infer fallback `domain`/`benchmark`/`policy_model` from `_evo.run_meta` or last attempt (`'unknown'` fallback), sanitize Mermaid node labels by stripping newlines and replacing `"`/`[`/`]`/`(`/`)` safely.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/sim-report.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sim/sim-report.ts tests/sim-report.test.ts && git commit -m "feat: implement Appendix D.3 JSON transfer and EVOLUTION.md Mermaid report generator"
```

---

### Task 7: MCP Server Wiring (14 Tools, 3 Resources, 2 Prompts) & CLI Entrypoint

**Files:**
- Create: `src/mcp/server.ts`
- Create: `src/index.ts`
- Create: `tests/mcp-server.test.ts`

**Interfaces:**
- Consumes: `src/vault/sync.ts`, `src/memory/*`, `src/sim/*`, `src/logger.ts`
- Produces:
  - `src/mcp/server.ts`: `createEvoEngramServer(vaultPath: string): { server: McpServer; close: () => void }`
  - `src/index.ts`: `resolveVaultPath(argv: string[], env: NodeJS.ProcessEnv, cwd: string): string`, executable CLI bin (`#!/usr/bin/env node`) starting `StdioServerTransport`

- [ ] **Step 1: Write failing tests in `tests/mcp-server.test.ts`**

Connect an official MCP `Client` to `createEvoEngramServer(tmpVault)` over `InMemoryTransport`:
- `test_registers_exact_14_tools_3_resources_2_prompts`: lists tools, resources/resourceTemplates, and prompts; verifies all 14 tool names (`memory_store`, `memory_query`, `memory_feedback`, `strategy_record`, `conflict_manage`, `vault_status`, `sim_init_run`, `sim_carry_over`, `sim_get_context`, `sim_record_prediction`, `sim_record_outcome`, `sim_merge_problems`, `sim_transfer_json`, `sim_report`), 3 resources (`engram://vault/summary`, `engram://sim/runs/{run_id}`, `engram://sim/evolution`), and 2 prompts (`crsi-proposer`, `crsi-selector`).
- `test_end_to_end_cross_model_crsi_and_task_memory_flow`: calls `memory_store` → `memory_query` → `memory_feedback` → `strategy_record` → `conflict_manage` → `sim_init_run` (Claude) → `sim_record_prediction` → `sim_record_outcome` → `sim_carry_over` (Gemini) → `sim_get_context` → `sim_report` → `vault_status`; reads all 3 MCP resources and fetches both `crsi-proposer` and `crsi-selector` prompts; asserts every tool returns valid structured JSON content with `isError !== true`.
- `test_vault_path_resolution_priority`: verifies `--vault` > `EVO_ENGRAM_VAULT` > `<cwd>/.evo-engram`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/mcp-server.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/mcp/server.ts` and `src/index.ts`**

Use `McpServer` from `@modelcontextprotocol/sdk/server/mcp.js` and `ResourceTemplate` for `engram://sim/runs/{run_id}`. Register Zod schemas on every tool. Handle `SIGINT`/`SIGTERM` cleanly in `src/index.ts` without writing a single byte to `stdout`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/mcp-server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/server.ts src/index.ts tests/mcp-server.test.ts && git commit -m "feat: wire MCP server (14 tools, 3 resources, 2 prompts) and stdio CLI entrypoint"
```

---

### Task 8: Multi-Process Concurrency, Stdio Framing Verification, Build & README

**Files:**
- Create: `tests/concurrency.test.ts`
- Create: `README.md`

**Interfaces:**
- Consumes: compiled `dist/index.js` and `src/sim/sim-service.ts`
- Produces: verified production build (`dist/`), multi-process contention & stdio framing tests, complete user-facing `README.md`

- [ ] **Step 1: Write failing tests in `tests/concurrency.test.ts`**

Test cases:
- `test_parallel_processes_allocate_unique_problem_ids`: spawns 4 child Node processes simultaneously recording new predictions on the same `run_id` in the same vault; asserts all 4 succeed and produce 4 distinct sequential IDs (`P1`, `P2`, `P3`, `P4`) with `next_id === 5` and zero corrupted Markdown files.
- `test_built_stdio_binary_emits_zero_non_jsonrpc_stdout`: spawns `node dist/index.js --vault <tmp>`, sends an MCP JSON-RPC `initialize` request over `stdin`, reads `stdout`, asserts the first and only output line is valid JSON-RPC matching `"jsonrpc":"2.0"` with zero stray logs on `stdout`, then closes `stdin` and expects clean exit code `0`.

- [ ] **Step 2: Build TypeScript and run concurrency + stdio tests**

Run: `npm run build && npx vitest run tests/concurrency.test.ts`
Expected: PASS (all tests green).

- [ ] **Step 3: Write `README.md`**

Include:
- Crisp 1-paragraph pitch synthesizing the 3 pillars (Plain Markdown Git-native vault + v1 cognitive algorithms + Google SIM `arXiv:2611.18856v2` with 5 upgrades).
- 30-second MCP setup snippets for Claude Code, Cursor, Gemini CLI, and Codex (`npx evo-engram --vault ./.evo-engram`).
- Vault directory layout example & link to `EVOLUTION.md` Mermaid visualization.
- Complete table of the 14 MCP tools, 3 resources, and 2 prompts.
- Cross-link to [`ai-agent-memory-system`](https://github.com/prakoso-id/ai-agent-memory-system) (v1 multi-DB REST service) and MIT License note.

- [ ] **Step 4: Run full verification suite (`build` + all tests)**

Run: `npm run build && npx vitest run`
Expected: `tsc` exits 0 with zero errors; all test files pass 100%.

- [ ] **Step 5: Commit**

```bash
git add tests/concurrency.test.ts README.md && git commit -m "test: verify multi-process concurrency and stdio framing; add README"
```
