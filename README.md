# Evo-Engram

[![CI](https://github.com/prakoso-id/evo-engram/actions/workflows/ci.yml/badge.svg)](https://github.com/prakoso-id/evo-engram/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/evo-engram.svg)](https://www.npmjs.com/package/evo-engram)
[![Glama MCP Server](https://glama.ai/mcp/servers/prakoso-id/evo-engram/badges/score.svg)](https://glama.ai/mcp/servers/prakoso-id/evo-engram)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node >=22.15](https://img.shields.io/badge/node-%3E%3D22.15-brightgreen.svg)](https://nodejs.org/)

**Universal, local-first MCP memory server for any LLM** — combining **git-native plain Markdown**, **cognitive memory scoring**, and Google's **Self-Improvement Memory (SIM / CRSI)** paper ([arXiv:2611.18856v2](https://arxiv.org/abs/2611.18856)).

Zero Docker. Zero external databases. Zero extra LLM/embedding API keys. Zero proprietary app lock-in. **100% MIT open-source.**

---

## Why Evo-Engram?

Most AI memory systems force a bad trade-off:
- **Multi-database backends** (Redis + Postgres + Vector DB + Graph DB) are powerful, but act as black boxes that are hard to inspect, hard to explain, and heavy to run across everyday LLM tools.
- **Plain Markdown folders** are transparent and easy to edit, but quickly grow noisy, duplicated, contradictory, and too large for LLM context windows — and they don't track *how an agent's own edits and workflows evolved across models or tasks*.

**Evo-Engram bridges both worlds with 3 pillars in 1 lightweight MCP server:**

1. **Git-Native Plain Markdown Vault (Source of Truth)** — Every memory, strategy, conflict, and SIM record is an open-standard `.md` file with YAML frontmatter and relative links. Open, review in PRs, or `git commit` using GitHub, VS Code, Neovim, or any text editor.
2. **Cognitive Memory Engine (Hidden `node:sqlite` FTS5 Index)** — Automatically synced and 100% rebuildable from Markdown. Brings `porter unicode61` stemming, Host-LLM synonym `aliases`, **1-hop `related_ids` concept graph expansion**, write filtering (`importance >= 0.15`), token+bigram novelty dedup, 5-signal composite reranking, 4-signal confidence with time decay, EMA strategy reinforcement, conflict/hypothesis tracking (`open → leaning → resolved`), and deterministic token-budgeted compression — while keeping `memory_query` a **pure read** that never dirties `git status`.
3. **Self-Improvement Memory (SIM) + 5 Real-World Upgrades over `arXiv:2611.18856v2`:**
   - **Token-Budgeted SIM Compression:** Full-inject while under budget (§3.2); automatically compresses older/resolved entries when over budget while prioritizing matching `(domain, benchmark, policy_model)` provenance.
   - **Local Hybrid Root-Cause Matching:** SQLite FTS5/BM25 + Jaccard similarity suggests near-duplicate merges across differently phrased models (e.g. Claude vs Gemini), alongside deterministic exact-string merge and transitive `aliases`.
   - **Calibration & Anti-Thrashing Engine:** Computes `prediction_precision`, tracks unexpected regressions, and raises explicit `ANTI-THRASHING WARNING` alerts after 3+ non-improving attempts in the current setting.
   - **Host-LLM-as-Proposer/Selector via MCP:** Works in real-time across Claude Code, Cursor, Gemini CLI, Codex, and Antigravity with zero double-LLM API keys, zero MCP timeouts, and safe multi-client cross-process locking.
   - **Built-in Ablation & Audit Reports:** Supports `full | problem_only | none` ablation modes, strict Appendix D.3 JSON export/import, and auto-generates `EVOLUTION.md` with **Mermaid lineage diagrams** and a **Cross-Model Scorecard**.

---

## Quick Start (30 Seconds)

**Prerequisite:** Node.js **v24+** recommended (also compatible with **v22.15+**; uses built-in `node:sqlite` with FTS5 — no C++ native build step. On Node 22.x, pass `--no-warnings` to `node` if your MCP client surfaces `stderr` experimental banners).

### Instant Universal Auto-Setup (`npx evo-engram setup`)

Works out of the box across **12 coding & AI agents**: **Claude Code, Claude Desktop, Cursor, OpenCode, Antigravity, Windsurf, Gemini CLI, Codex CLI, VS Code (GitHub Copilot), Cline, Roo Code, and Zed** — auto-detecting installed clients, backing up existing configs (`.bak`), and installing **Proactive Auto-Save + Security Guardrail rules** and **auto-capture test hooks** in one command:

```bash
# Global daily-use setup (shared ~/.evo-engram vault across ALL installed agents):
npx -y evo-engram setup --global --with-rules --with-hooks

# Project-scoped setup (or two-layer: per-repo ./.engram + global ~/.evo-engram):
npx -y evo-engram setup --vault ./.engram --global-vault ~/.evo-engram --with-rules --with-hooks

# Target specific agents (or --client all):
npx -y evo-engram setup --global --client claude-code,cursor,opencode,antigravity,windsurf,gemini-cli,codex,vscode,cline,roo,zed --with-rules
```

### Server Modes & Optional Flags

- **`--mode full` (default):** Exposes all **14 tools, 3 resources, 2 prompts** (Cognitive Memory + SIM/CRSI) — ideal for coding agents, debugging, prompt engineering, and iterative benchmarks.
- **`--mode general`:** Exposes only the **6 general cognitive memory tools** (`memory_store`, `memory_query`, `memory_feedback`, `strategy_record`, `conflict_manage`, `vault_status`) + `engram://vault/summary` — clean and focused for Claude Desktop, research, writing, and product workflows.
- **`--global-vault <path>` (`$EVO_ENGRAM_GLOBAL_VAULT`):** Enables **Two-Layer Memory** — merges personal preferences from `~/.evo-engram` with project-specific notes & SIM lab notebooks in `./.engram`.
- **`--git-friendly` (`EVO_ENGRAM_GIT_FRIENDLY=1`):** Keeps tracked Markdown files clean for team Git repos by storing volatile counters (`usage_count`, `helpful_count`, `last_accessed`) in disposable `.index/cache.sqlite` while keeping canonical deterministic frontmatter in `.md` files.
- **`--semantic <off|local-hash|ollama:model|openai:url|model>` (`$EVO_ENGRAM_SEMANTIC`):** **Opt-in local hybrid search** (default `off` = 0 VRAM / 0 downloads). Combines SQLite FTS5 BM25 + cached local embeddings via **Reciprocal Rank Fusion (RRF)** with automatic fallback to pure FTS5 when offline.

Mode priority: `--mode <full|general>` > `EVO_ENGRAM_MODE` env var > `full`.

### Connect to Any AI Agent via `npx` (MCP `stdio`)

`evo-engram` is published on npm with verified SLSA provenance and speaks standard MCP over `stdio` with flat JSON Schemas (zero `$ref` ambiguity) — working across **Claude Code, OpenCode, Antigravity CLI, Cursor, Windsurf, Gemini CLI, Codex, and Claude Desktop**, with both cloud and local LLMs (Ollama, llama.cpp, PolyStrata, LM Studio).

#### 1. Claude Code

```bash
claude mcp add evo-engram -- npx -y evo-engram --vault ./.evo-engram
```

Or in `.mcp.json` / `--mcp-config`:

```json
{
  "mcpServers": {
    "evo-engram": {
      "command": "npx",
      "args": ["-y", "evo-engram", "--vault", "./.evo-engram"]
    }
  }
}
```

#### 2. OpenCode (`v2.3+`)

```bash
opencode mcp add evo-engram -- npx -y evo-engram --vault ./.evo-engram
```

Or in `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "evo-engram": {
        "type": "local",
        "command": ["npx", "-y", "evo-engram", "--vault", "./.evo-engram"]
      }
    }
  }
}
```

#### 3. Antigravity CLI (`agy`)

**Workspace-scoped (recommended — checked into your repo):** create `.agents/plugins/evo-engram/plugin.json`:

```json
{ "name": "evo-engram" }
```

and `.agents/plugins/evo-engram/mcp_config.json`:

```json
{
  "mcpServers": {
    "evo-engram": {
      "command": "npx",
      "args": ["-y", "evo-engram", "--vault", "./.evo-engram"]
    }
  }
}
```

**Global (all projects):** add the same `mcpServers` block to `~/.gemini/config/mcp_config.json`, or run `agy mcp add evo-engram npx -y evo-engram --vault ~/.evo-engram`.

#### 4. Cursor / Windsurf / Gemini CLI / Codex

Add the standard `mcpServers` block to your client's MCP config (`~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json`, `~/.gemini/settings.json`, or Codex config):

```json
{
  "mcpServers": {
    "evo-engram": {
      "command": "npx",
      "args": ["-y", "evo-engram", "--vault", "/path/to/your-project/.evo-engram"]
    }
  }
}
```

#### 5. Claude Desktop (Non-Coding: Research, Writing, PM — `--mode general`)

Add to `claude_desktop_config.json` (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "evo-engram": {
      "command": "npx",
      "args": ["-y", "evo-engram", "--mode", "general", "--vault", "/path/to/my-notes/.evo-engram"]
    }
  }
}
```

Vault path priority: `--vault <path>` > `EVO_ENGRAM_VAULT` env var > `<cwd>/.evo-engram`.

---

## Verify in 10 Seconds (Try Your First Prompt)

Once connected, paste this into your AI chat:

> *"Store in evo-engram that this repo uses pnpm and strict TypeScript (aliases: package-manager, build-tool), then check `vault_status`."*

Then inspect your vault anytime straight from your terminal:

```bash
npx -y evo-engram status
```

Inside `.evo-engram/memories/technical/`, you'll see a clean, human-readable Markdown file ready for `git commit`:

```markdown
---
id: mem_a1b2c3d4
kind: memory
category: technical
importance: 0.85
tags: [pnpm, typescript]
aliases: [package-manager, build-tool]
---

This repository uses pnpm and strict TypeScript.
```

---

## Auto-Use Protocol (`init-rules` CLI + Claude Code Hook)

MCP servers are passive tools — to make any coding agent (local or cloud) query and update memory automatically without manual reminders, generate or update your project's rules file in 1 command (idempotent, preserves existing notes):

```bash
# Generates/updates AGENTS.md, CLAUDE.md, and .cursorrules in one command
npx -y evo-engram init-rules --target all --mode full

# Or for general non-coding projects (Cognitive Memory only)
npx -y evo-engram init-rules --target agents,claude --mode general
```

### Optional: Claude Code `SessionStart` Hook (`.claude/settings.json`)

For automatic session reminders in Claude Code, add a lightweight `SessionStart` hook:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "echo 'Reminder: Query evo-engram (memory_query + sim_get_context) before proposing changes, and record predictions before running tests.'"
          }
        ]
      }
    ]
  }
}
```

Or copy this block manually into your `AGENTS.md` / `CLAUDE.md`:

```markdown
<!-- evo-engram:rules-start -->
## Persistent Memory & Self-Improvement (`evo-engram` MCP)
- **Session start:** Call `memory_query` with 2-4 conceptual keywords/synonyms for the current task (e.g., `"login auth oauth session"`) before proposing architectural changes or debugging recurring failures.
- **When storing memories (`memory_store`):** Include conceptual `tags`, synonym `aliases` (alternate search terms), and `related_ids` to link closely related notes into the 1-hop concept graph.
- **When debugging / iterating on a harness or workflow:**
  1. Call `sim_get_context` for any active SIM run before editing.
  2. Call `sim_record_prediction` *before* running tests/evals (cite an existing `problem_id` or open a new `root_cause`; merge if `similar_problems` flags a duplicate).
  3. Run tests/verification, then call `sim_record_outcome` with observed `fixed`, `missed`, `regressed`, `passed/total`, and `accepted`.
  4. Never repeat a direction flagged with `ANTI-THRASHING WARNING` without fundamentally revising the root cause.
- **Session end:** Store durable facts/preferences with `memory_store`, reinforce reusable lessons with `strategy_record`, and refresh `EVOLUTION.md` via `sim_report` after SIM milestones.
<!-- evo-engram:rules-end -->
```

---

## Vault Structure

```text
.evo-engram/
├── .gitignore                  # Ignores .index/
├── .index/
│   ├── cache.sqlite            # Hidden disposable SQLite FTS5 cache (auto-rebuilt from Markdown)
│   └── vault.lock              # Cross-process mutation lock
├── EVOLUTION.md                # Auto-generated Mermaid transfer lineage + Cross-Model Scorecard
├── memories/
│   ├── preferences/
│   ├── facts/
│   ├── technical/
│   └── general/
├── strategies/                 # Reusable patterns with EMA effectiveness (alpha = 0.2)
├── conflicts/                  # Competing hypotheses (open -> leaning -> resolved)
└── sim/
    ├── runs/                   # Per-run provenance, carried_from lineage, aliases
    ├── problems/<run_id>/      # Root-cause entries + predicted vs fixed/missed attempt tables
    └── exports/                # Optional Appendix D.3 JSON exports
```

Human notes placed outside `<!-- evo-engram:auto-start -->` / `<!-- evo-engram:auto-end -->` markers are preserved verbatim on updates.

---

## MCP Interface

### Task Memory Tools (6)

| Tool | Description |
|---|---|
| `memory_store` | Store a fact/preference/technical note (`tags`, synonym `aliases`, 1-hop `related_ids`, write filter + numeric/negation-safe dedup), update in-place by `id`, or archive/unarchive by `archive_id`. |
| `memory_query` | Pure-read retrieval across memories (75% budget), strategies (15%), and active conflicts (10%) with 5-signal reranking & deterministic compression. |
| `memory_feedback` | Record `helpful: boolean` feedback to shift confidence & Bayesian ranking boosts. |
| `strategy_record` | Create a reusable strategy or reinforce an existing one via EMA (`alpha = 0.2`). |
| `conflict_manage` | Create a hypothesis from conflicting memories, add evidence (`open → leaning → resolved`), or resolve manually. |
| `vault_status` | Inspect counts, pending attempts, thrashing alerts, YAML warnings, or force `rebuild_index: true`. |

### Self-Improvement Memory / SIM Tools (8)

| Tool | Description |
|---|---|
| `sim_init_run` | Initialize a SIM run for `(domain, benchmark, policy_model)`. |
| `sim_carry_over` | Transfer a source run's problems, attempts, `aliases`, and `next_id` into a new target model/benchmark (resetting statuses to `active` for reassessment). |
| `sim_get_context` | Render SIM context + verbatim 8 Appendix D.2 rules with `mode` (`full` \| `problem_only` \| `none`), `max_tokens` compression, and anti-thrashing alerts. |
| `sim_record_prediction` | Pre-evaluation: log a pending attempt (`what`, `files`, `predicted[]`) under an existing `problem_id` or new `root_cause`; returns near-duplicate merge suggestions. |
| `sim_record_outcome` | Post-evaluation: log `fixed[]`, `missed[]`, `regressed[]`, `passed/total`, `accepted`; computes prediction precision & thrashing state. |
| `sim_merge_problems` | Merge duplicate problems preserving all attempts chronologically and updating transitive `aliases`. |
| `sim_transfer_json` | Export/import inline Appendix D.3 JSON (`include_extensions`, `include_rejected`, `save_to_vault`). |
| `sim_report` | Regenerate `EVOLUTION.md` with Mermaid lineage flowchart and Cross-Model Scorecard. |

### Resources (3) & Prompts (2)

- **Resources:** `engram://vault/summary`, `engram://sim/runs/{run_id}`, `engram://sim/evolution`
- **Prompts:** `crsi-proposer`, `crsi-selector`

---

## CLI Companion Commands

| Command | Purpose |
|---|---|
| `evo-engram setup [--client ...] [--with-rules] [--with-hooks] [--dry-run]` | Auto-detect AI clients and inject safe MCP configs with `.bak` backups. |
| `evo-engram search "<query>" [--vault ...] [--global-vault ...] [--json]` | Run the full 5-signal cognitive reranker directly from your terminal. |
| `evo-engram doctor [--vault ...] [--fix] [--json]` | Verify Node `>=22.15`, SQLite FTS5, `.gitignore`, stale locks, YAML health, dangling links, conflicts & thrashing. |
| `evo-engram sleep [--vault ...] [--apply] [--max-age-days 90] [--json]` | **Sleep Cycle consolidation:** archive stale low-value notes, discover unlinked concept neighbors, and auto-promote winning SIM fixes to durable Strategies. |
| `evo-engram inspect [--vault ...] [--global-vault ...] [--port 4789]` | Read-only localhost (`127.0.0.1`) visual explorer with SVG Knowledge Graph, SIM Evolution timeline, and live search. |
| `evo-engram diff [--vault ...] [--ref HEAD] [--json]` | Summarize added/modified/deleted memories, strategies, conflicts, and SIM updates for Git PR reviews. |
| `evo-engram sim-report [--vault ...] [--write] [--json]` | Print SIM runs, thrashing alerts, and Cross-Model Scorecard (optionally writing `EVOLUTION.md`). |
| `evo-engram init-rules [--target agents\|claude\|cursor\|all]` | Inject idempotent memory & SIM discipline rules into `AGENTS.md`, `CLAUDE.md`, or `.cursorrules`. |
| `evo-engram init-hooks [--target claude\|cursor\|opencode\|all]` | Install auto-capture test-runner hooks (`PostToolUse` / `Stop`) so agents never forget to close SIM loops. |
| `evo-engram status [--vault ...] [--json]` | Inspect vault counts, pending SIM attempts, thrashing alerts, and sync warnings. |

---

## Verified Benchmarks (`npm run benchmark`)

Reproducible zero-API-key benchmark suite in [`benchmarks/`](./benchmarks/README.md) (full report in [`benchmarks/RESULTS.md`](./benchmarks/RESULTS.md)):

### 1. Retrieval Quality & Cross-Vocabulary Recall (24 Queries, 24 Layered Memories)

| Engine | Precision@1 | Recall@3 | Recall@5 | MRR | p50 Latency |
|---|---:|---:|---:|---:|---:|
| Naive Substring (Content Only) | 79.2% | 83.3% | 83.3% | 0.806 | 0.01 ms |
| **evo-engram Default** (FTS5 Porter + Aliases + 1-Hop Graph + Layered) | **100%** | **97.9%** | **100%** | **1.000** | **0.61 ms** |
| **evo-engram Hybrid** (FTS5 + `local-hash` RRF, 0 VRAM) | **100%** | **97.9%** | **100%** | **1.000** | **1.05 ms** |

### 2. Large-Vault Scale & Sleep Cycle Performance (Plain Markdown + SQLite FTS5)

| Vault Size | Cold Index Build | Warm Sync p50 | Query p50 / p95 | Sleep Scan | SQLite Cache |
|---:|---:|---:|---:|---:|---:|
| 100 memories | 22.6 ms | 0.011 ms | 0.90 / 1.11 ms | 11.6 ms | 272 KB |
| 1,000 memories | 218.5 ms | 0.009 ms | 1.64 / 1.83 ms | 9.5 ms | 1,008 KB |
| 3,000 memories | 924.4 ms | 0.009 ms | 3.31 / 3.54 ms | 28.2 ms | 2,636 KB |

### 3. Cross-Model CRSI Handoff (12 Real Debugging Scenarios, Claude → Local Qwen → Gemini)

| Mode | Solve Rate (<=4 rounds) | Repeat Failures | Repeat-Failure Rate | Avg Rounds | Total Tokens | Strategies Promoted |
|---|---:|---:|---:|---:|---:|---:|
| No-Memory Baseline | 66.7% | 16 | 33.3% | 4.0 | 73,000 | 0 |
| Problem-Only Ablation | 100% | 6 | 14.3% | 3.5 | 69,277 | 0 |
| **Full evo-engram SIM + Sleep** | **100%** (+33.3 pp) | **0** | **0.0%** (-33.3 pp) | **3.0** | **61,282 (-16.1%)** | **12** |

### 4. Live MCP Stdio E2E & Real 3-Agent Cross-Harness Handoff

- **Live MCP Stdio (`dist/index.js`, Layered + Git-Friendly):** `102 ms` cold handshake, `1.55 ms` p50 `memory_store`, `1.09 ms` p50 `memory_query`, `15.0 ms` full SIM carry-over + Sleep consolidation.
- **Real 3-Agent Cross-Harness Handoff (Zero Shared Chat History):** Verified end-to-end across **OpenCode `v2.3.2` + Local Qwen4-35B-A3B** → **Claude Code `v2.1.358` + Local Qwen4-35B-A3B** → **Antigravity CLI `v1.6.4`** (`0/3 → 1/3 → 2/3 → 3/3`, `0` MCP errors).

---

## Trade-offs

- **Default Zero-VRAM vs. Opt-In Local Semantic Search:** Out of the box, `evo-engram` needs 0 downloads and 0 VRAM using FTS5 `porter unicode61` stemming + Host-LLM `aliases` + 1-hop `related_ids` graph expansion. When you need pure vector similarity on unstructured notes without cloud APIs, pass `--semantic ollama:nomic-embed-text`, `--semantic openai:<local-url>|<model>`, or `--semantic local-hash` to enable RRF hybrid ranking with automatic offline fallback.
- **Zero-Config Multi-Agent Discipline:** Run `npx -y evo-engram setup --with-rules --with-hooks` once per project so coding agents consistently query memory and auto-capture test-runner outcomes into SIM.

---

## Development & Build from Source

```bash
git clone https://github.com/prakoso-id/evo-engram.git
cd evo-engram
npm install
npm run build   # Compile TypeScript -> dist/
npm test        # Run full Vitest suite (vault, scoring, task memory, SIM, context, report, MCP E2E, multi-process concurrency)
```

---

## Glama MCP Listing

<a href="https://glama.ai/mcp/servers/prakoso-id/evo-engram">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/prakoso-id/evo-engram/badge" alt="evo-engram MCP server" />
</a>

Visit the [evo-engram listing on Glama](https://glama.ai/mcp/servers/prakoso-id/evo-engram) to:
- Browse all registered MCP tools, resources, and prompts, and inspect the server quality score.
- Test the server online before installing using the [Glama MCP Inspector](https://glama.ai/mcp/inspector).

---

## Related Projects & References

- **Enterprise Multi-DB REST Backend (v1):** Need a standalone HTTP API backed by Redis, PostgreSQL, Qdrant, Neo4j, and a React D3 Dashboard? Check out [`ai-agent-memory-system`](https://github.com/prakoso-id/ai-agent-memory-system).
- **Research Paper:** Xin Yu et al., *Self-Improvement Memory Enables Continual Recursive Self-Improvement*, [arXiv:2611.18856v2](https://arxiv.org/abs/2611.18856) (Google Cloud AI / Google DeepMind / PSU, 2026).

## License

[MIT](./LICENSE)
