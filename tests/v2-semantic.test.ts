import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import {
  LocalHashEmbeddingProvider,
  computeRrfScores,
  createSemanticProvider,
} from '../src/memory/semantic.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { VaultSync } from '../src/vault/sync.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('Task 7: Opt-In Local Semantic Search (Hybrid BM25 + RRF)', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('parses provider specs and caches local-hash embeddings in SQLite', async () => {
    expect(createSemanticProvider(undefined)).toBeNull();
    expect(createSemanticProvider('off')).toBeNull();
    expect(createSemanticProvider('local-hash')).toBeInstanceOf(LocalHashEmbeddingProvider);

    const rrf = computeRrfScores(['a', 'b'], ['b', 'c']);
    expect(rrf.get('b')).toBeGreaterThan(rrf.get('a')!);
    expect(rrf.get('b')).toBeGreaterThan(rrf.get('c')!);

    const vault = makeTmp('sem-hash');
    const sync = new VaultSync(vault);
    try {
      const mem = new MemoryService(
        sync,
        new StrategyService(sync),
        new ConflictService(sync),
        { semanticProvider: createSemanticProvider('local-hash') },
      );
      await mem.store({
        content: 'Configure PostgreSQL connection pooling with pgBouncer',
        category: 'technical',
        tags: ['database'],
      });
      const res = await mem.query({ query: 'postgres pooler' });
      expect(res.memories.length).toBeGreaterThanOrEqual(1);
      expect(sync.db.getMemoryEmbeddings('local-hash-256').size).toBe(1);
    } finally {
      sync.close();
    }
  });

  it('retrieves zero-keyword-overlap semantic hits via local OpenAI-compatible embedding endpoint and caches vectors', async () => {
    let embedCalls = 0;
    // Tiny local mock embedding server mapping "login"/"OAuth PKCE" to the same semantic axis
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        embedCalls++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string };
        const txt = String(body.input).toLowerCase();
        let vec: number[];
        if (txt.includes('login') || txt.includes('oauth') || txt.includes('pkce')) {
          vec = [0.98, 0.05, 0.01];
        } else if (txt.includes('docker') || txt.includes('container')) {
          vec = [0.02, 0.99, 0.01];
        } else {
          vec = [0.01, 0.02, 0.99];
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: vec }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const vault = makeTmp('sem-http');
    const sync = new VaultSync(vault);
    try {
      const provider = createSemanticProvider(`openai:http://127.0.0.1:${port}/v1|nomic-local`);
      const mem = new MemoryService(
        sync,
        new StrategyService(sync),
        new ConflictService(sync),
        { semanticProvider: provider },
      );

      // Note: ZERO keyword "login" anywhere in content, tags, or aliases!
      const oauth = await mem.store({
        content: 'Use OAuth PKCE S256 verifier for SPA token exchange',
        category: 'technical',
        tags: ['security'],
      });
      await mem.store({
        content: 'Pin Docker base image digests in production container builds',
        category: 'technical',
        tags: ['infra'],
      });

      const res1 = await mem.query({ query: 'user login flow', limit: 2 });
      expect(res1.memories[0]!.id).toBe(oauth.id);
      const callsAfterFirst = embedCalls;
      expect(callsAfterFirst).toBe(3); // 1 query + 2 docs

      // Second query reuses cached doc embeddings (only 1 new call for the query)
      await mem.query({ query: 'user login flow', limit: 2 });
      expect(embedCalls).toBe(callsAfterFirst + 1);
    } finally {
      sync.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('gracefully falls back to pure FTS5 when local semantic endpoint is unreachable', async () => {
    // Obtain a guaranteed-unused ephemeral port so ECONNREFUSED returns immediately on all OSes
    const tmpSrv = http.createServer();
    await new Promise<void>((resolve) => tmpSrv.listen(0, '127.0.0.1', () => resolve()));
    const addr = tmpSrv.address();
    const closedPort = typeof addr === 'object' && addr ? addr.port : 1;
    await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));

    const vault = makeTmp('sem-offline');
    const sync = new VaultSync(vault);
    try {
      const provider = createSemanticProvider(`openai:http://127.0.0.1:${closedPort}/v1|offline-model`);
      const mem = new MemoryService(
        sync,
        new StrategyService(sync),
        new ConflictService(sync),
        { semanticProvider: provider },
      );
      const m = await mem.store({
        content: 'SQLite WAL mode requires busy_timeout on Windows',
        category: 'technical',
        tags: ['sqlite'],
      });
      const res = await mem.query({ query: 'SQLite WAL Windows' });
      expect(res.memories[0]!.id).toBe(m.id);
    } finally {
      sync.close();
    }
  });
});
