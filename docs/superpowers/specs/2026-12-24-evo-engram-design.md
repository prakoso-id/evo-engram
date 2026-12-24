# Evo-Engram — Design Specification

**Date:** 2026-12-24  
**Repository:** `https://github.com/prakoso-id/evo-engram`  
**License:** MIT  
**Status:** Ready for Approval

---

## 1. Intent & The Why

`evo-engram` is a **local-first, universal MCP (Model Context Protocol) memory server** designed to work seamlessly across any LLM client (Claude Code, Cursor, Gemini CLI, Codex, Antigravity, etc.) with **zero Docker, zero external databases, zero extra LLM/embedding API keys, and zero proprietary app lock-in**.

It is a synthesis of **three pillars**, born from the practical lessons of building [`ai-agent-memory-system`](https://github.com/prakoso-id/ai-agent-memory-system) (v1) combined with Google Cloud AI / DeepMind's **Self-Improvement Memory (SIM)** paper ([arXiv:2611.18856v2](https://arxiv.org/abs/2611.18856)):

1. **Git-Native Plain Markdown Vault (Human Transparency)**
   - Hard lesson from v1: a 4-database stack (Redis + PostgreSQL + Qdrant + Neo4j) is a black box that is hard to explain to everyday users and creates high adoption friction.
   - In `evo-engram`, **plain Markdown (`.md`) files with YAML frontmatter and standard Markdown links** are the authoritative source of truth. Anyone can open, read, edit, and `git commit` their AI's memory in VS Code, GitHub, Neovim, or any editor — with **no Obsidian dependency or proprietary license**.
   - Auto-generated `EVOLUTION.md` uses **Mermaid diagrams** that render natively in GitHub and VS Code, replacing a custom React/D3 dashboard at zero maintenance cost.

2. **Cognitive Memory Engine (Battle-Tested Logic from v1)**
   - Plain Markdown folders alone become noisy, duplicated, contradictory, and too large for LLM context windows.
   - `evo-engram` preserves the strongest pure-logic algorithms from `ai-agent-memory-system` v1 — **write filtering**, **novelty deduplication**, **5-signal composite reranking**, **4-signal confidence & time decay**, **EMA strategy reinforcement**, **conflict/hypothesis lifecycle (`open → leaning → resolved`)**, and **deterministic token-budgeted hierarchical compression** — backed by a hidden, automatically rebuildable local SQLite FTS5 index (`.index/cache.sqlite`).

3. **Self-Improvement Memory / SIM (`arXiv:2611.18856v2`) + 5 Real-World Upgrades**
   - Task-level memory alone tells an agent *facts and preferences*, not *how its own prompts, tools, workflows, or code edits evolved across failures, projects, or model switches*.
   - `evo-engram` implements the full SIM specification from Appendix D.1–D.3 (`problems`, `attempts`, pre-eval `predicted`, post-eval `fixed`/`missed`/`passed`/`total`/`accepted`, provenance `(domain, benchmark, policy_model, round)`, `carried_from`, `aliases`, and the verbatim 8 Proposer/Selector guidance rules from Appendix D.2), while solving **5 real-world gaps** left open by the paper:
     1. **Token-Budgeted SIM + Tiered Compression** (full-inject while under budget per §3.2; compresses older/resolved attempts when over budget while prioritizing matching domain/model provenance per Appendix D.2 Rule #8).
     2. **Local Hybrid Root-Cause Matching** (SQLite FTS5/BM25 + token Jaccard similarity) to detect near-duplicate root causes across models (e.g. Claude's wording vs Gemini's wording) and suggest/execute merges while preserving deterministic exact-string merge and full `aliases` history.
     3. **Calibration & Anti-Thrashing Engine** (auto-computes prediction precision, tracks unexpected regressions, flags *thrashing* problems after ≥3 non-improving failed attempts in the current setting, and generates a Cross-Model Scorecard).
     4. **Real-Time Universal MCP Server** where the **host LLM itself** acts as Proposer & Selector via fast, atomic MCP tools (eliminating double-LLM API keys and MCP timeouts).
     5. **Built-in Ablation Modes & Audit Reports** (`full` | `problem_only` | `none` in `sim_get_context`, auto-generated `EVOLUTION.md` with Mermaid diagrams, and Appendix D.3 JSON import/export).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Time-to-first-use < 30 seconds:** Single command (`npx evo-engram --vault ./my-vault` or `node dist/index.js`) configured in any MCP client.
- **100% MIT Open-Source, Zero Vendor Lock-In:** Plain Markdown with standard relative links `[label](./path.md)` and native Node.js 24 `node:sqlite`.
- **Two-Tier Unified Memory:** Seamless coexistence of **Task Memory** (facts, preferences, strategies, conflicts) and **Meta SIM** (continual self-improvement across models and tasks) in one vault.
- **Fidelity to Paper Contract:** Every SIM run can be exported to and imported from the exact JSON schema of Appendix D.3 (plus optional `_evo` extensions for lossless local round-trips).
- **Reliable Local Indexing & Human Safety:** Manual human edits to Markdown files are automatically detected and re-indexed; deleting `.index/cache.sqlite` cleanly rebuilds the entire index from Markdown; reads never dirty `git status`.

### Non-Goals
- No REST API server, HTTP routes, or auth middleware.
- No React/web dashboard.
- No Docker, Redis, PostgreSQL, Qdrant, or Neo4j dependencies.
- No Obsidian-specific syntax (`[[wikilinks]]`), plugins, or branding.
- No internal LLM or embedding API client inside `evo-engram` (the connected host LLM does all reasoning; all retrieval/compression/matching inside the server is deterministic and local).
- No long-running autonomous CLI optimization loop in v1 (host LLM drives optimization steps interactively via MCP tools/prompts).

### Anti-Goals (Failure Conditions)
- **Corrupting MCP `stdio`:** Any stray `console.log` to `stdout` breaks JSON-RPC framing. All diagnostic logs must strictly go to `stderr` (and remain silent during tests).
- **Losing or Corrupting User Markdown:** All file writes must be atomic (`write .tmp` → `rename`). Human notes written outside delimited auto-generated sections must never be overwritten.
- **Dirtying Git on Reads:** Querying memories (`memory_query`, `sim_get_context`) must be pure reads that never modify tracked `.md` files.
- **Silent History Loss in SIM:** Merging problems or recording failed/regressed attempts must *never* drop earlier attempts or break `aliases` provenance.
- **Requiring External Credentials:** Running `evo-engram` must never require `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or any network access.

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Refactor v1 (`ai-agent-memory-system`) keeping 4-DB + SIM JSON** | Remove REST/Dashboard, keep Redis/PG/Qdrant/Neo4j optionally, add SIM JSON + MCP. | Split-brain storage (half features die without Docker), 80%+ legacy coupling, poor onboarding for universal LLM use. | Rejected |
| **2. Unified 4-DB + CRSI/SIM via MCP + CLI** | Store SIM in Postgres, embed in Qdrant, graph in Neo4j, cache in Redis. | Heavy (2–4 GB RAM Docker), violates paper's intentional simplicity, dual-write consistency bugs, double-LLM timeout issues in MCP. | Rejected |
| **3. New MIT Repo (`evo-engram`): Plain Markdown + `node:sqlite` FTS5 + Universal MCP** | Plain Markdown source of truth, hidden `node:sqlite` FTS5 index carrying v1 cognitive algorithms + Google SIM + 5 upgrades, host LLM as Proposer/Selector via MCP `stdio`. | No vector embedding search in v1 (uses BM25 + Jaccard + 5-signal reranker instead); requires Node.js 24+ for built-in `node:sqlite`. Massive wins in transparency, zero-Docker UX, Git-nativeness, and universal LLM compatibility. | **Selected** |

---

## 4. Technical Stack & Runtime Constraints

- **Runtime:** Node.js **v24+** (uses built-in `node:sqlite` `DatabaseSync` with native FTS5 & `bm25()` — zero native C++ compilation, works cleanly with `npx` on Linux/macOS/Windows). *(Call made: Node.js 24 `node:sqlite` instead of `bun:sqlite` because the target machine runs Node v24.16.0 without Bun, and Node 24 maximizes universal `npx` adoption across MCP clients.)*
- **Language:** TypeScript (ESM, strict mode, compiled to `dist/` with `tsc` and bin entry `evo-engram`).
- **MCP SDK:** `@modelcontextprotocol/sdk` (`StdioServerTransport`, Tools, Resources, Prompts).
- **Validation:** `zod` for all MCP tool arguments, frontmatter schemas, and Appendix D.3 JSON import validation.
- **Logging:** `pino` writing strictly to `process.stderr` (`pino(pino.destination(2))`), level via `EVO_ENGRAM_LOG_LEVEL` (default `warn`, `silent` in tests).
- **Testing:** `vitest` (runs natively on Node 24 alongside `node:sqlite`).

---

## 5. Vault Directory & Markdown Schema (Source of Truth)

Vault path resolution priority:
1. CLI flag: `--vault <path>`
2. Environment variable: `EVO_ENGRAM_VAULT`
3. Default: `<cwd>/.evo-engram` (created automatically on first write or startup init).

```text
<vault>/
├── .gitignore                        # Ignores .index/
├── .index/
│   ├── cache.sqlite                  # Hidden rebuildable SQLite FTS5 index (WAL mode)
│   └── vault.lock                    # Cross-process mutation lockfile
├── EVOLUTION.md                      # Auto-generated report + Mermaid diagrams
├── memories/
│   ├── preferences/
│   │   └── mem_<id>-<slug>.md
│   ├── facts/
│   │   └── mem_<id>-<slug>.md
│   ├── technical/
│   │   └── mem_<id>-<slug>.md
│   └── general/
│       └── mem_<id>-<slug>.md
├── strategies/
│   └── str_<id>-<slug>.md
├── conflicts/
│   └── hyp_<id>-<slug>.md
└── sim/
    ├── runs/
    │   └── <run_id>.md
    ├── problems/
    │   └── <run_id>/
    │       └── P1-<slug>.md
    └── exports/                      # Optional vault-scoped Appendix D.3 JSON exports
        └── <run_id>.json
```

### 5.1 Preserving Human Edits in Rendered Markdown Files *(Call made)*
Files whose Markdown body mirrors YAML frontmatter (`conflicts/`, `sim/runs/`, `sim/problems/`) wrap their auto-generated body inside explicit HTML comment markers:

```markdown
<!-- evo-engram:auto-start -->
...generated tables, links, and summaries...
<!-- evo-engram:auto-end -->
```

- When an MCP tool updates one of these files, **only the content between `auto-start` and `auto-end` is regenerated**. Any freeform human notes placed above or below those markers are preserved verbatim.
- If a human deletes the markers entirely, the tool appends a fresh delimited block at the end without discarding existing human text.
- For `memories/` and `strategies/`, the body *is* the user/agent content and is never auto-regenerated except when explicitly edited.

### 5.2 Task Memory Markdown Format (`memories/<category>/mem_<id>-<slug>.md`)
```markdown
---
id: mem_a1b2c3d4
kind: memory
category: technical          # preferences | facts | technical | general
importance: 0.85             # 0.0 - 1.0
usage_count: 3               # incremented on dedup writes & positive feedback (never on pure reads)
helpful_count: 2
unhelpful_count: 0
source: direct               # direct | agent | reflection | import
role: coder                  # coder | pm | qa | analyst | general
tags:
  - typescript
  - sqlite
archived: false
created_at: "2026-12-24T12:00:00.000Z"
last_accessed: "2026-12-24T13:00:00.000Z"
---

Use Node.js 24 native `node:sqlite` (`DatabaseSync`) instead of `better-sqlite3` to avoid native addon compilation issues across platforms.
```

> **Read-Path Purity *(Call made)*:** `confidence` is **computed dynamically at query time** (not stored as stale float in frontmatter). `memory_query` is a **pure read** — it never rewrites `.md` files (keeping `git status` clean and `.index/cache.sqlite` 100% disposable). `usage_count` and `last_accessed` are persisted to Markdown only on explicit write events (duplicate merge in `memory_store` and feedback signals in `memory_feedback`).

### 5.3 Strategy Markdown Format (`strategies/str_<id>-<slug>.md`)
```markdown
---
id: str_e5f6g7h8
kind: strategy
domain: coding               # coding | debugging | prompting | planning | general
effectiveness: 0.74          # 0.0 - 1.0, updated via EMA (alpha = 0.2)
usage_count: 5
created_at: "2026-12-24T12:00:00.000Z"
last_validated: "2026-12-24T13:00:00.000Z"
---

## Pattern
Run the focused unit test before attempting broad refactors.

## Evidence
Reduced regression cycles across 4 TypeScript editing sessions.
```

### 5.4 Conflict / Hypothesis Markdown Format (`conflicts/hyp_<id>-<slug>.md`)
```markdown
---
id: hyp_9a8b7c6d
kind: hypothesis
topic: "Default database engine for MCP server"
status: leaning              # open | leaning | resolved
resolution: null
created_at: "2026-12-24T12:00:00.000Z"
updated_at: "2026-12-24T13:00:00.000Z"
perspectives:
  - memory_id: mem_a1b2c3d4
    stance: "Use native node:sqlite for zero-Docker portability"
    confidence: 0.75
    evidence_count: 2
  - memory_id: mem_x9y8z7w6
    stance: "Use PostgreSQL + Qdrant for multi-user scale"
    confidence: 0.45
    evidence_count: 1
---

<!-- evo-engram:auto-start -->
# Hypothesis: Default database engine for MCP server

- **Status:** `leaning`
- **Perspective 0** ([mem_a1b2c3d4](../memories/technical/mem_a1b2c3d4-node-sqlite.md)): Use native node:sqlite for zero-Docker portability (confidence: 0.75, evidence: 2)
- **Perspective 1** ([mem_x9y8z7w6](../memories/technical/mem_x9y8z7w6-postgres.md)): Use PostgreSQL + Qdrant for multi-user scale (confidence: 0.45, evidence: 1)
<!-- evo-engram:auto-end -->
```

### 5.5 SIM Run Markdown Format (`sim/runs/<run_id>.md`)
```markdown
---
id: run_tb4_gemini
kind: sim_run
domain: coding
benchmark: terminal-bench-4
policy_model: gemini-2.5-pro
next_id: 4
carried_from:
  arm: run_tb2_claude
  domain: coding
  benchmark: terminal-bench-2.1
  policy_model: claude-opus-4
  into: run_tb4_gemini
aliases:
  P3: P2
created_at: "2026-12-24T12:00:00.000Z"
updated_at: "2026-12-24T14:00:00.000Z"
---

<!-- evo-engram:auto-start -->
# SIM Run: `run_tb4_gemini`

- **Domain:** coding | **Benchmark:** terminal-bench-4 | **Policy Model:** gemini-2.5-pro
- **Carried From:** [run_tb2_claude](./run_tb2_claude.md) (`claude-opus-4` on `terminal-bench-2.1`)

## Tracked Problems
- [P1 — Premature completion before verifier passes](../problems/run_tb4_gemini/P1-premature-completion.md)
- [P2 — Output interface contract mismatch](../problems/run_tb4_gemini/P2-output-contract.md) *(aliases: P3)*
<!-- evo-engram:auto-end -->
```

### 5.6 SIM Problem Markdown Format (`sim/problems/<run_id>/<id>-<slug>.md`)
```markdown
---
id: P1
kind: sim_problem
run_id: run_tb4_gemini
name: "Premature completion before verifier passes"
opened_round: 1
status: active               # active | resolved | thrashing | merged
merged_into: null
attempts:
  - attempt_id: att_001
    round: 1
    sample: 1
    status: completed        # pending | completed
    accepted: true
    backfilled: false
    what: "Add completion gate verifying exit code 0 before ending turn"
    files:
      - "src/harness/completion-gate.ts"
    predicted:
      - "task_04"
      - "task_11"
    fixed:
      - "task_04"
    missed:
      - "task_11"
    regressed: []
    passed: 18
    total: 33
    domain: coding
    benchmark: terminal-bench-2.1
    policy_model: claude-opus-4
    timestamp: "2026-12-24T12:15:00.000Z"
---

<!-- evo-engram:auto-start -->
# P1: Premature completion before verifier passes

- **Run:** [run_tb4_gemini](../../runs/run_tb4_gemini.md)
- **Status:** `active` | **Opened Round:** 1 | **Prediction Precision:** 50% (1/2)

## Attempt History

| Round | Model | Benchmark | Accepted | What | Files | Predicted | Fixed | Missed | Score |
|------:|-------|-----------|:--------:|------|-------|-----------|-------|--------|------:|
| 1 | claude-opus-4 | terminal-bench-2.1 | ✅ | Add completion gate verifying exit code 0 before ending turn | `src/harness/completion-gate.ts` | task_04, task_11 | task_04 | task_11 | 18/33 |
<!-- evo-engram:auto-end -->
```

---

## 6. Core Domain Logic & Algorithms

### 6.1 Task Memory Algorithms (Ported from v1 Pure Logic)

1. **Write Filter & Novelty Dedup:**
   - Reject memories with `importance < 0.15` (returns `{ stored: false, reason: 'below_importance_threshold' }`).
   - Novelty check: compute normalized token + character-bigram Jaccard similarity against top FTS5 matches among non-archived memories in the same category. If similarity `>= 0.85`, treat as duplicate: increment `usage_count`, update `last_accessed`, and return `{ stored: false, reason: 'duplicate', existing_id }`.
2. **5-Signal Composite Reranker (for Memories):**
   ```
   base_score = 0.35 * text_relevance     (normalized BM25 + token overlap in [0, 1])
              + 0.25 * recency            (exp(-0.014 * age_hours_since_last_accessed), ~48h half-life)
              + 0.20 * importance         (0.0 - 1.0)
              + 0.10 * task_relevance     (tag overlap with inferred/explicit task_type)
              + 0.10 * usage_popularity   (min(1.0, usage_count / 20))

   final_score = base_score * feedback_boost * confidence_boost * role_boost
   ```
   - `recency` is measured from `last_accessed` (which defaults to `created_at` and updates on dedup/feedback writes).
   - `feedback_boost`: Bayesian smoothed `(helpful + 2) / (helpful + unhelpful + 4)` mapped linearly from `[0, 1]` to `[0.5, 1.5]` (neutral `1.0` when `helpful === 0 && unhelpful === 0`).
   - `confidence_boost`: `0.5 + 0.75 * confidence` (scales `0.5x` to `1.25x`).
   - `role_boost`: if `agent_role` is supplied, matching role gets `1.15`, `'general'` gets `1.0`, mismatched role is filtered out (unless `include_other_roles: true`, in which case `0.7`).
   - `archived: true` memories are excluded from `memory_query` by default (unless `include_archived: true` is passed).
   - `task_type` inference: `coding | planning | analysis | chat | general` ported directly from v1 `task-relevance.ts`.
3. **4-Signal Confidence Scorer (Computed Dynamically at Query Time):**
   ```
   confidence = 0.30 * min(1.0, usage_count / 15)
              + 0.25 * (1.0 - active_conflict_count / (active_conflict_count + 3))
              + 0.25 * source_trust(direct=1.0, reflection=0.8, agent=0.7, import=0.6, unknown=0.3)
              + 0.20 * exp(-0.005 * age_hours_since_created_at)
   ```
   - Only **active** (`open` or `leaning`) conflicts referencing the memory count toward `active_conflict_count`. Once a conflict is `resolved`, it no longer penalizes confidence, and the losing memory is **flagged, never auto-deleted or auto-archived** (preserving v1's non-destructive principle).
4. **Strategy EMA Reinforcement:**
   - `effectiveness_new = 0.8 * effectiveness_old + 0.2 * (effective ? 1.0 : 0.0)`, increments `usage_count`, updates `last_validated`.
   - In `memory_query`, strategies are matched via `strategies_fts` (or domain match) and ranked by `0.6 * text_relevance + 0.4 * effectiveness`.
5. **Conflict / Hypothesis Lifecycle:**
   - States: `open` → `leaning` (any perspective `confidence >= 0.7`) → `resolved` (any perspective `confidence >= 0.8 && evidence_count >= 3`, or explicit `action: 'resolve'`).
   - Adding evidence via `conflict_manage` (`action: 'add_evidence'`) takes `perspective_index` and optional `confidence_boost` (default `0.1`, clamped to `[0, 1]`, directly matching v1 `hypothesis-manager.ts`), increments `evidence_count` by 1, and re-evaluates status transitions.
6. **Unified `memory_query` Budget Allocation & Deterministic Compression (Zero LLM Calls):**
   - Token estimate: `Math.ceil(text.length / 4)`.
   - Following v1 `context-builder.ts`, `max_tokens` (default `2048`) is partitioned when sections are enabled:
     - **75%** → Memories (ranked by 5-signal composite reranker)
     - **15%** → Strategies (if `include_strategies !== false`)
     - **10%** → Active Conflicts (`open`/`leaning` conflicts either referencing any returned `memory_id` OR matching the query via `conflicts_fts`, if `include_conflicts !== false`)
     - Unused budget from empty sections rolls back into Memories.
   - Three deterministic compression tiers applied to Memories starting from lowest-ranked items when exceeding the memory token budget:
     - `raw`: full content.
     - `summary`: first 2 non-empty sentences / bullet lines capped at 200 chars.
     - `insight`: single-line `[category|tags] <first 90 chars>`.

### 6.2 Self-Improvement Memory (SIM) Algorithms (`arXiv:2611.18856v2` + 5 Upgrades)

1. **Verbatim 8 SIM Guidance Rules (Appendix D.2 of `arXiv:2611.18856v2`):**
   Prepended verbatim to `sim_get_context` and the `crsi-proposer` / `crsi-selector` MCP prompts:
   1. Treat entries as prior experience, with flexibility to choose a different edit.
   2. Check the domain, benchmark, and model behind each entry.
   3. Start with an existing diagnosis when it explains the current failure.
   4. Reuse the rationale and reassess the edit after a benchmark or model change.
   5. Revise, replace, or override a harness modification when new evidence warrants it.
   6. Revisit a tested direction only when new evidence justifies it.
   7. Create a new problem entry when existing diagnoses do not explain the failure.
   8. Give task-specific evidence more weight in similar settings and less when both benchmark and model change.

2. **Carry-Over (`sim_carry_over`):**
   - Copies all non-merged problems and their full attempt history, `next_id`, and `aliases` from `source_run_id` into a new `target_run_id` with new `(domain, benchmark, policy_model)` and sets `carried_from = { arm: source_run_id, domain: source.domain, benchmark: source.benchmark, policy_model: source.policy_model, into: target_run_id }`.
   - **Status Reset on Transfer *(Call made)*:** All copied non-merged problems are reset to `status: active` in the target run (even if `resolved` or `thrashing` in the source run), because inherited fixes and failures must be reassessed under the new model or benchmark (Appendix D.2 Rule #4). Source run files remain untouched.

3. **Attempt State Machine (`pending` → `completed`, Accepted vs Rejected) *(Call made)*:**
   - `sim_record_prediction` creates a `pending` attempt (`attempt_id`, `round`, `sample`, `what`, `files`, `predicted[]`, stamped with the run's `(domain, benchmark, policy_model)`).
     - **Exact-Match Auto-Attach (Appendix D.1):** If `problem_id` is omitted and `root_cause` matches an existing non-merged problem's `name` (case-insensitive trimmed exact match), attaches to that problem automatically.
     - **Upgrade #2 (Near-Duplicate Suggestion):** If creating a new problem, queries `sim_problems_fts` + token Jaccard similarity against existing non-merged problems in the run, returning `similar_problems[]` (similarity `>= 0.45`) so the host LLM can merge via `sim_merge_problems`.
   - `sim_record_outcome` resolves a `pending` attempt (by `attempt_id`) into `status: completed` with `fixed[]`, `missed[]`, optional `regressed[]` (default `[]`), `passed`, `total`, and `accepted: boolean`.
     - **Persistence:** Both `accepted: true` and `accepted: false` completed attempts remain stored in Markdown frontmatter so `sim_report` can compute accurate acceptance rates and calibration metrics.
     - **Abandoned `pending` attempts:** Excluded from `sim_get_context`, anti-thrashing, calibration metrics, and D.3 JSON export; surfaced as `pending_attempts` count in `vault_status` so the user/agent knows an evaluation was never finalized.

4. **Calibration, Resolution & Anti-Thrashing (`sim_record_outcome`) *(Call made)*:**
   - **Prediction Precision:** Computed over completed attempts with `predicted.length > 0` as `|predicted ∩ fixed| / |predicted|`.
   - **Anti-Thrashing Rule:** Evaluates only **completed attempts recorded in the current setting** (matching the run's `(domain, benchmark, policy_model)` — carried-over attempts from other models/benchmarks do not trigger thrashing on day 1). Fires (`status = 'thrashing'`) when the latest 3 such attempts on a problem **each** satisfy `(missed.length > 0 || regressed.length > 0)` AND none strictly improved `passed / total` over the immediately preceding attempt on that problem.
   - **Clearing Thrashing:** Automatically cleared back to `active` (or `resolved`) when a subsequent `accepted: true` attempt improves `passed / total` with `regressed.length === 0`.
   - **Resolution Rule:** Controlled by optional `mark_resolved?: boolean` on `sim_record_outcome`. When omitted, auto-marks `status = 'resolved'` if `accepted === true && predicted.length > 0 && missed.length === 0 && regressed.length === 0`. Any subsequent attempt referencing a resolved problem reopens it to `active`.

5. **Context Assembly (`sim_get_context`) — Appendix D.2 + Upgrade #1:**
   - Parameters: `run_id`, `mode` (`'full'` | `'problem_only'` | `'none'`, default `'full'`), `max_tokens` (default `8000`), `include_rejected` (default `false` — keeps strict paper §3.2 alignment by showing `accepted: true` attempts in full, while appending a compact 1-line note if rejected directions exist on a problem so Rule #6 is honored).
   - Always prepends the verbatim 8 Appendix D.2 Guidance Rules (except when `mode === 'none'`, which returns only a minimal task header for zero-SIM ablation).
   - **Token-Budgeted Tiered Compression:**
     - If full SIM fits within `max_tokens` → return **100% untruncated full SIM** (matching paper §3.2).
     - If over budget → score each problem by provenance match (`same model + same benchmark > same domain > other`) + recency + status (`thrashing` > `active` > `resolved`). Keep top active/thrashing problems in full detail; compress older/resolved attempts into concise 1-line summaries `(round, model, what, fixed/missed counts, passed/total)` while always preserving `id`, `name`, `aliases`, and any `ANTI-THRASHING WARNING`.

6. **Deterministic Merge (`sim_merge_problems`):**
   - Merges `source_problem_id` into `target_problem_id`: appends all attempts chronologically (never drops history), records `aliases[source_problem_id] = target_problem_id` on the run, updates transitive aliases (`X -> source` becomes `X -> target`), and marks the source problem file `status: merged, merged_into: target_problem_id`.

7. **Appendix D.3 JSON Export/Import (`sim_transfer_json`) *(Call made)*:**
   - **I/O Contract:** Operates on **inline JSON payloads** (never reads/writes arbitrary paths outside `<vault>`). Export supports optional `save_to_vault: true` to also write `<vault>/sim/exports/<run_id>.json`.
   - **Export Schema:**
     - Default (`include_extensions: false`, `include_rejected: false`): emits strict Appendix D.3 JSON containing only non-merged problems and `accepted: true` completed attempts:
       ```json
       {
         "next_id": 10,
         "carried_from": { "arm": "...", "domain": "coding", "into": "..." },
         "aliases": { "P6": "P5" },
         "problems": [
           {
             "id": "P1",
             "name": "...",
             "opened_round": 1,
             "attempts": [
               {
                 "round": 1, "sample": 1, "accepted": true, "backfilled": false,
                 "what": "...", "files": ["..."], "predicted": ["..."],
                 "fixed": ["..."], "missed": ["..."], "passed": 18, "total": 33,
                 "domain": "coding", "benchmark": "tb4", "policy_model": "gemini-2.5-pro"
               }
             ]
           }
         ]
       }
       ```
     - With `include_extensions: true`: includes optional `_evo` fields (`run_meta`, `status`, `attempt_id`, `regressed`, `timestamp`, `rejected` attempts) for 100% lossless local vault-to-vault transfer.
   - **Import Contract:** Requires `run_id` and `payload` (Zod-validated); `domain`, `benchmark`, and `policy_model` are optional parameters that fall back to `_evo.run_meta` or the last attempt's provenance (defaulting to `'unknown'`). `on_conflict: 'error' | 'overwrite'` (default `'error'`).

8. **Evolution Report & Mermaid Diagrams (`sim_report`):**
   - Regenerates `<vault>/EVOLUTION.md` containing:
     1. **Run Lineage Mermaid Flowchart** (`flowchart LR` linking `carried_from` runs with quoted model/benchmark labels).
     2. **Cross-Model Scorecard Table** (per policy model across completed attempts: runs, total attempts, acceptance rate, avg prediction precision, total fixed / missed / regressed, best pass rate).
     3. **Active & Thrashing Problems Summary** with direct relative Markdown links to each problem file.

---

## 7. MCP Server Interface (`stdio`)

### 7.1 Tools (14 Atomic Tools — All Fast, Local, Zod-Validated)

**Task Memory Tools (6):**
| Tool | Purpose |
|---|---|
| `memory_store` | Store a fact/preference/technical note into Markdown + index (write filter + novelty dedup), or archive/unarchive an existing memory via optional `archive_id`. |
| `memory_query` | Pure-read context-aware retrieval across memories (75% budget), strategies (15%), and active conflicts (10%) with 5-signal reranker & deterministic compression. |
| `memory_feedback` | Record `helpful: boolean` feedback for one or more memory IDs (updates `helpful_count`/`unhelpful_count`, bumps `usage_count` & `last_accessed` in Markdown). |
| `strategy_record` | Create a new reusable strategy OR record an outcome (`effective: boolean`) on an existing strategy via EMA (`α = 0.2`). |
| `conflict_manage` | Create a conflict/hypothesis from two conflicting memories (`create`), add evidence with `perspective_index` & optional `confidence_boost` (`add_evidence`), or manually resolve it (`resolve`). |
| `vault_status` | Return vault path, counts (memories, strategies, conflicts, SIM runs/problems/attempts, abandoned `pending` attempts), thrashing alerts, sync warnings (e.g., malformed YAML files), and optional `rebuild_index: true`. |

**SIM / CRSI Tools (8):**
| Tool | Purpose |
|---|---|
| `sim_init_run` | Initialize a fresh SIM run `(run_id, domain, benchmark, policy_model)`. |
| `sim_carry_over` | Transfer an existing SIM run (non-merged problems, full attempts, aliases, next_id; statuses reset to `active`) into a new target run. |
| `sim_get_context` | Render SIM prompt context + verbatim 8 Appendix D.2 rules with `mode` (`full` \| `problem_only` \| `none`), `max_tokens`, `include_rejected`, and thrashing warnings. |
| `sim_record_prediction` | Pre-evaluation: record a `pending` attempt (`what`, `files`, `predicted[]`) under an existing `problem_id` or new `root_cause`; returns near-duplicate merge suggestions. |
| `sim_record_outcome` | Post-evaluation: resolve a `pending` attempt (`fixed[]`, `missed[]`, `regressed[]`, `passed`, `total`, `accepted`, optional `mark_resolved`); returns prediction precision and thrashing status. |
| `sim_merge_problems` | Merge duplicate problem entries without dropping history; updates `aliases` map transitively. |
| `sim_transfer_json` | Export a run to Appendix D.3 JSON (`action: 'export'`, optional `include_extensions`, `include_rejected`, `save_to_vault`) or import an inline JSON payload (`action: 'import'`, `on_conflict`). |
| `sim_report` | Generate/update `<vault>/EVOLUTION.md` with Cross-Model Scorecard and Mermaid lineage diagrams, and return the Markdown summary. |

### 7.2 MCP Resources (3)
- `engram://vault/summary` — JSON summary of vault stats, active runs, thrashing problems, and sync warnings.
- `engram://sim/runs/{run_id}` — Strict Appendix D.3 JSON payload for a run.
- `engram://sim/evolution` — Current contents of `<vault>/EVOLUTION.md`.

### 7.3 MCP Prompts (2)
- `crsi-proposer` (args: `run_id`, optional `mode`, `max_tokens`) — Injects the SIM context and verbatim 8 Appendix D.2 rules, instructing the host LLM to diagnose failures, cite or open a root cause, and call `sim_record_prediction` before testing edits.
- `crsi-selector` (args: `run_id`, optional `max_tokens`) — Injects the SIM context and instructs the host LLM to weigh candidate edits by performance, regression risk, and provenance, then call `sim_record_outcome`.

---

## 8. Markdown ↔ SQLite Sync & Concurrency Model

- **Authoritative Source:** Plain Markdown files on disk.
- **Hidden Cache:** `<vault>/.index/cache.sqlite` opened with `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;` containing:
  - `schema_meta(key PRIMARY KEY, value)` (tracks index schema version)
  - `file_index(path PRIMARY KEY, mtime_ms, size, kind, entity_id)`
  - `memories_meta(...)` + `memories_fts` (`USING fts5(id UNINDEXED, content, tags, category)`)
  - `strategies_meta(...)` + `strategies_fts` (`USING fts5(id UNINDEXED, pattern, evidence, domain)`)
  - `conflicts_meta(...)` + `conflicts_fts` (`USING fts5(id UNINDEXED, topic, perspectives_text)`)
  - `sim_runs_meta(...)`
  - `sim_problems_meta(...)` + `sim_problems_fts` (`USING fts5(run_id UNINDEXED, problem_id UNINDEXED, name, attempts_text)`)
- **Lazy Incremental Sync:** Before any read/query/mutation, `VaultSync.ensureSynced()` walks `<vault>/{memories,strategies,conflicts,sim}` and compares `(mtime_ms, size)` against `file_index`. Only added, modified, or deleted `.md` files are re-parsed and updated inside one SQLite transaction.
- **Fault Tolerance for Manual Edits *(Call made)*:** If a manually edited `.md` file has invalid or missing YAML frontmatter, `VaultSync` skips that file, logs a warning to `stderr`, and records it in `sync_warnings` (surfaced in `vault_status`) — never breaking other MCP tool calls.
- **Corruption Recovery:** If `cache.sqlite` is missing or fails integrity/schema-version check, delete and rebuild it automatically from Markdown.
- **Multi-Client Concurrency *(Call made)*:** Every mutating tool acquires a cross-process lockfile (`<vault>/.index/vault.lock` using exclusive `O_CREAT | O_EXCL` with retry backoff and 10s stale-lock recovery), re-reads the latest Markdown state before mutating (preventing `P<next_id>` collisions across parallel MCP clients like Claude Code + Cursor), performs atomic writes (`write <target>.<pid>.<rand>.tmp` → `fs.renameSync`), updates SQLite, and releases the lock.

---

## 9. What's Left to the Builder

- Internal TypeScript module layout under `src/` (e.g., `vault/`, `memory/`, `sim/`, `mcp/`, `utils/`).
- Exact YAML frontmatter parser/serializer choice (`gray-matter` vs `yaml` + custom splitter) provided round-tripping is deterministic and clean.
- Short ID formatting (`mem_<8hex>`, `str_<8hex>`, `hyp_<8hex>`, `att_<8hex>`) and filename slug sanitization.
- Exact Mermaid styling inside `EVOLUTION.md` (must remain valid GitHub-flavored Mermaid with quoted labels for special characters).
- README documentation, MCP client setup snippets (Claude Code, Cursor, Gemini CLI, Codex), and demo walkthrough scripts.
