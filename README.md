# Evo-Engram

[![CI](https://github.com/prakoso-id/evo-engram/actions/workflows/ci.yml/badge.svg)](https://github.com/prakoso-id/evo-engram/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/evo-engram.svg)](https://www.npmjs.com/package/evo-engram)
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

### Server Modes (`--mode full | general`)

- **`--mode full` (default):** Exposes all **14 tools, 3 resources, 2 prompts** (Cognitive Memory + SIM/CRSI) — ideal for coding agents, debugging, prompt engineering, and iterative benchmarks.
- **`--mode general`:** Exposes only the **6 general cognitive memory tools** (`memory_store`, `memory_query`, `memory_feedback`, `strategy_record`, `conflict_manage`, `vault_status`) + `engram://vault/summary` — clean and focused for Claude Desktop, research, writing, and product workflows.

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

## Verified Benchmarks

### 1. Local Scale & Latency Micro-Benchmark (`200` memories + `50` SIM problems = `251` Markdown files)

| Operation | p50 | p95 | Notes |
|---|---:|---:|---|
| `memory_store` (write filter + dedup + atomic `.md` + SQLite sync) | **1.71 ms** | 2.47 ms | Max 8.20 ms |
| `memory_query` (pure read + FTS5 BM25 + 5-signal rerank + compression) | **1.58 ms** | 1.84 ms | Zero `.md` files modified |
| `sim_record_prediction` (cross-process lock + FTS5/Jaccard near-dup) | **2.74 ms** | 3.37 ms | Safe for parallel agents |
| `sim_get_context` (50 SIM problems: full vs `max_tokens: 1500`) | **1.37 ms** | **1.48 ms** | `4,474 → 1,500` tokens (**66% savings**) |
| Cold SQLite FTS5 rebuild from 251 Markdown files | **41.12 ms** | — | 0 sync warnings |

### 2. Real 3-Agent Cross-Harness CRSI Handoff (Zero Shared Chat History)

Verified end-to-end across **3 distinct coding agents** sharing a single `evo-engram` vault to fix a 3-bug Node.js codebase (`0/3 → 1/3 → 2/3 → 3/3`):

| Stage | Agent & Model | Inherited via `evo-engram` | Test Pass Rate | Precision | MCP Errors |
|---|---|---|---:|---:|---:|
| **Stage 1** | **OpenCode `v2.3.2`** + Local `Qwen4-35B-A3B` | Fresh vault (`memory_store`, `strategy_record`, `sim_init_run`) | **1/3 (33%)** | 50% | **0** |
| **Stage 2** | **Claude Code `v2.1.358`** + Local `Qwen4-35B-A3B` | `memory_query` + `sim_carry_over` from Stage 1 | **2/3 (67%)** | 100% | **0** |
| **Stage 3** | **Antigravity CLI `v1.6.4`** | `memory_query` + `sim_carry_over` from Stage 2 + `sim_report` | **3/3 (100%)** | 100% | **0** |

---

## Trade-offs & Roadmap

- **Zero-VRAM Semantic Recall vs. Vector Embeddings:** To stay zero-Docker, zero-API-key, and sub-3ms fast, `evo-engram` bridges lexical gaps using three zero-embedding techniques: SQLite FTS5 `porter unicode61` stemming, Host-LLM conceptual `aliases` at write time (e.g., storing `"OAuth PKCE"` with `aliases: ["login", "auth", "session"]`), and **1-hop `related_ids` concept graph expansion**. For users with tens of thousands of unstructured non-technical notes, optional pluggable local embeddings (Ollama / ONNX) remain on the v2 roadmap without changing the Markdown vault format.
- **Zero-Config Multi-Agent Discipline:** Because MCP tools are passive, run `evo-engram init-rules --target all` once per project (or add the Claude Code `SessionStart` hook above) so local and cloud models consistently query memory and follow the SIM prediction-outcome loop.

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

## Related Projects & References

- **Enterprise Multi-DB REST Backend (v1):** Need a standalone HTTP API backed by Redis, PostgreSQL, Qdrant, Neo4j, and a React D3 Dashboard? Check out [`ai-agent-memory-system`](https://github.com/prakoso-id/ai-agent-memory-system).
- **Research Paper:** Xin Yu et al., *Self-Improvement Memory Enables Continual Recursive Self-Improvement*, [arXiv:2611.18856v2](https://arxiv.org/abs/2611.18856) (Google Cloud AI / Google DeepMind / PSU, 2026).

## License

[MIT](./LICENSE)
