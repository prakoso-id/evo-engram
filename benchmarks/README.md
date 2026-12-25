# evo-engram Open Benchmark Suite

Reproducible, zero-API-key, zero-cloud benchmark suite measuring retrieval quality, large-vault scaling, cross-model CRSI handoff effectiveness, and live MCP stdio latency.

## Run Locally

```bash
npm run build
node benchmarks/run-benchmark.mjs --write
```

## Suites Included

1. **Retrieval Quality & Vocabulary Gap (`scenarios.json`)** — 24 cross-vocabulary queries (synonyms, stemming, 1-hop `related_ids` graph, layered global preferences) comparing Naive Substring vs `evo-engram` Default (FTS5 Porter + Aliases + Graph) vs `evo-engram` Hybrid (`local-hash` RRF).
2. **Scale & Read Latency** — 100, 1,000, and 3,000 plain Markdown files measuring cold SQLite FTS5 index build, warm `ensureSyncedRead`, 5-signal reranked query p50/p95, Sleep Cycle archive scan, and `.index/cache.sqlite` footprint.
3. **Cross-Model CRSI Handoff (12 Debugging Scenarios)** — 3-agent handoff chain (`claude-4` -> `qwen-local` -> `gemini-2.5`) comparing Baseline (No Memory) vs Problem-Only Ablation vs Full `evo-engram` SIM + Sleep Promotion on Solve Rate, Repeat-Failure Rate, Rounds-to-Fix, and Token Savings.
4. **Live MCP Stdio Protocol E2E** — Spawns the real `dist/index.js` MCP server over stdio with `--global-vault` and `--git-friendly`, measuring handshake, layered `memory_store` / `memory_query` p50/p95, and full SIM carry-over + Sleep Cycle consolidation.

See [`RESULTS.md`](./RESULTS.md) for the latest verified numbers.
