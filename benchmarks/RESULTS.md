# evo-engram Benchmark Results

- **Date:** 2026-12-25T12:20:18.074Z
- **Node.js:** v24.16.0
- **Platform:** linux (x64, 28 CPUs)
- **Command:** `node benchmarks/run-benchmark.mjs`

## 1. Retrieval Quality & Cross-Vocabulary Recall (24 Queries, 24 Layered Memories)

| Engine | Precision@1 | Recall@3 | Recall@5 | MRR | p50 Latency | p95 Latency |
|---|---:|---:|---:|---:|---:|---:|
| Naive Substring (Content Only) | 79.2% | 83.3% | 83.3% | 0.806 | 0.01 ms | 0.12 ms |
| evo-engram Default (FTS5 Porter + Aliases + 1-Hop Graph + Layered) | 100% | 97.9% | 100% | 1 | 0.61 ms | 1.01 ms |
| evo-engram Hybrid (FTS5 + local-hash RRF, 0 VRAM) | 100% | 97.9% | 100% | 1 | 1.05 ms | 1.33 ms |

## 2. Scale, Index Build & Read Latency (Plain Markdown + SQLite FTS5)

| Vault Size | Cold Index Build | Warm Sync p50 | Query p50 | Query p95 | Sleep Scan | Archive Candidates | SQLite Cache |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 memories | 22.6 ms | 0.011 ms | 0.9 ms | 1.11 ms | 11.6 ms | 10 | 272 KB |
| 1000 memories | 218.5 ms | 0.009 ms | 1.64 ms | 1.83 ms | 9.5 ms | 100 | 1008 KB |
| 3000 memories | 924.4 ms | 0.009 ms | 3.31 ms | 3.54 ms | 28.2 ms | 300 | 2636 KB |

## 3. Cross-Model CRSI Handoff (12 Real Debugging Scenarios, 3-Agent Chain: Claude -> Local Qwen -> Gemini)

| Mode | Solve Rate (<=4 rounds) | Total Attempts | Repeat Failures | Repeat-Failure Rate | Avg Rounds to Fix | Total Tokens | Strategies Auto-Promoted |
|---|---:|---:|---:|---:|---:|---:|---:|
| baseline | 66.7% | 48 | 16 | 33.3% | 4 | 73000 | 0 |
| problem_only | 100% | 42 | 6 | 14.3% | 3.5 | 69277 | 0 |
| full_sim | 100% | 36 | 0 | 0% | 3 | 61282 | 12 |

**Key Delta (Full evo-engram SIM vs No-Memory Baseline):**
- Repeat-Failure Rate reduced by **33.3 percentage points** (to **0.0%**).
- Solve Rate within 4-round budget improved by **+33.3 percentage points**.
- Total Attempt + Context Tokens reduced by **16.1%**.

## 4. Live MCP Stdio End-to-End Protocol Performance (`dist/index.js`, Layered + Git-Friendly)

| Metric | Measured |
|---|---:|
| Registered MCP Tools (full mode) | 14 |
| Cold MCP Stdio Handshake | 102 ms |
| `memory_store` p50 / p95 (20 layered writes) | 1.55 ms / 2.12 ms |
| `memory_query` p50 / p95 (30 layered reads) | 1.09 ms / 1.76 ms |
| Full SIM Lifecycle + Carry-Over + Sleep Consolidation | 15 ms |
| Strategies Auto-Promoted via `vault_status` Sleep | 1 |
