import crypto from 'node:crypto';
import type { MemoryRecord } from '../types.js';
import type { VaultIndexDb } from '../vault/index-db.js';

export interface EmbeddingProvider {
  readonly modelId: string;
  embed(text: string): Promise<number[]>;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function hashMemoryText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * Zero-dependency deterministic 256-dim local feature-hashing embedder
 * combining normalized word tokens + character 3-grams. Runs 100% offline
 * with 0 VRAM and sub-millisecond latency.
 */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  public readonly modelId = 'local-hash-256';
  private readonly dims = 256;

  async embed(text: string): Promise<number[]> {
    const vec = new Float64Array(this.dims);
    const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
    if (!normalized) return Array.from(vec);

    const addFeature = (feat: string, weight: number) => {
      let h = 2166136261;
      for (let i = 0; i < feat.length; i++) {
        h ^= feat.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const idx = (h >>> 0) % this.dims;
      const sign = (h & 1) === 0 ? 1 : -1;
      vec[idx] = (vec[idx] ?? 0) + sign * weight;
    };

    const words = normalized.split(/\s+/).filter(Boolean);
    for (const w of words) {
      addFeature(`w:${w}`, 2.0);
      if (w.length >= 4) {
        addFeature(`p:${w.slice(0, 4)}`, 1.0);
      }
      const padded = `^${w}$`;
      for (let i = 0; i <= padded.length - 3; i++) {
        addFeature(`g:${padded.slice(i, i + 3)}`, 0.75);
      }
    }

    let norm = 0;
    for (let i = 0; i < this.dims; i++) norm += vec[i]! * vec[i]!;
    const inv = norm > 0 ? 1 / Math.sqrt(norm) : 0;
    return Array.from(vec, (v) => Number((v * inv).toFixed(6)));
  }
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  public readonly modelId: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(model: string, baseUrl?: string, timeoutMs = 3000) {
    this.model = model;
    this.baseUrl = (baseUrl ?? process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
    this.modelId = `ollama:${model}`;
    this.timeoutMs = timeoutMs;
  }

  async embed(text: string): Promise<number[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // Prefer Ollama >= 0.2 `/api/embed`, fall back to `/api/embeddings`
      const res = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: text }),
        signal: controller.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as { embeddings?: number[][]; embedding?: number[] };
        if (Array.isArray(data.embeddings) && Array.isArray(data.embeddings[0])) {
          return data.embeddings[0];
        }
        if (Array.isArray(data.embedding)) return data.embedding;
      }

      const legacy = await fetch(`${this.baseUrl}/api/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt: text }),
        signal: controller.signal,
      });
      if (!legacy.ok) {
        throw new Error(`Ollama embeddings failed with status ${legacy.status}`);
      }
      const data = (await legacy.json()) as { embedding?: number[] };
      if (!Array.isArray(data.embedding)) {
        throw new Error('Ollama response missing embedding vector');
      }
      return data.embedding;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class OpenAICompatEmbeddingProvider implements EmbeddingProvider {
  public readonly modelId: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, model: string, timeoutMs = 3000) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.modelId = `openai:${model}`;
    this.timeoutMs = timeoutMs;
  }

  async embed(text: string): Promise<number[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = this.baseUrl.endsWith('/embeddings')
        ? this.baseUrl
        : `${this.baseUrl}/embeddings`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: text }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`OpenAI-compatible embeddings failed with status ${res.status}`);
      }
      const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
      const vec = data.data?.[0]?.embedding;
      if (!Array.isArray(vec)) {
        throw new Error('Embeddings response missing data[0].embedding');
      }
      return vec;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Parse `--semantic <spec>` into an EmbeddingProvider (or null when disabled).
 * Supported formats:
 *   - "off" | "none" | "" -> null
 *   - "local-hash" -> LocalHashEmbeddingProvider
 *   - "ollama:<model>" -> OllamaEmbeddingProvider
 *   - "openai:<baseUrl>|<model>" -> OpenAICompatEmbeddingProvider
 */
export function createSemanticProvider(spec?: string): EmbeddingProvider | null {
  const raw = (spec ?? '').trim();
  if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') {
    return null;
  }
  if (raw.toLowerCase() === 'local-hash') {
    return new LocalHashEmbeddingProvider();
  }
  if (raw.startsWith('ollama:')) {
    const model = raw.slice('ollama:'.length).trim();
    if (!model) throw new Error('Invalid --semantic spec: expected ollama:<model>');
    return new OllamaEmbeddingProvider(model);
  }
  if (raw.startsWith('openai:')) {
    const rest = raw.slice('openai:'.length);
    const sep = rest.indexOf('|');
    if (sep === -1) {
      throw new Error('Invalid --semantic spec: expected openai:<baseUrl>|<model>');
    }
    const baseUrl = rest.slice(0, sep).trim();
    const model = rest.slice(sep + 1).trim();
    if (!baseUrl || !model) {
      throw new Error('Invalid --semantic spec: expected openai:<baseUrl>|<model>');
    }
    return new OpenAICompatEmbeddingProvider(baseUrl, model);
  }
  throw new Error(
    `Unsupported --semantic spec "${raw}". Use off, local-hash, ollama:<model>, or openai:<baseUrl>|<model>.`,
  );
}

export interface SemanticHit {
  record: MemoryRecord;
  cosine: number;
}

/**
 * Compute cosine similarity hits across active memories using SQLite-cached
 * embeddings. Gracefully returns empty array if a local endpoint is offline.
 */
export async function searchMemoriesSemantic(
  db: VaultIndexDb,
  provider: EmbeddingProvider,
  query: string,
  candidates: MemoryRecord[],
  limit = 20,
): Promise<SemanticHit[]> {
  if (candidates.length === 0) return [];
  try {
    const queryVec = await provider.embed(query);
    if (queryVec.length === 0) return [];

    const cached = db.getMemoryEmbeddings(provider.modelId);
    const nowIso = new Date().toISOString();
    const hits: SemanticHit[] = [];

    for (const m of candidates) {
      const docText = `${m.content}\n${m.tags.join(' ')} ${(m.aliases ?? []).join(' ')}`.trim();
      const hash = hashMemoryText(docText);
      let vec: number[];
      const existing = cached.get(m.id);
      if (existing && existing.content_hash === hash && existing.vector.length === queryVec.length) {
        vec = existing.vector;
      } else {
        vec = await provider.embed(docText);
        db.upsertMemoryEmbedding({
          memory_id: m.id,
          model: provider.modelId,
          content_hash: hash,
          vector: vec,
          updated_at: nowIso,
        });
      }

      const cos = cosineSimilarity(queryVec, vec);
      if (cos >= 0.15) {
        hits.push({ record: m, cosine: cos });
      }
    }

    hits.sort((a, b) => b.cosine - a.cosine);
    return hits.slice(0, limit);
  } catch {
    // Graceful fallback to pure FTS5 if local embedding provider is offline
    return [];
  }
}

/**
 * Reciprocal Rank Fusion (RRF, k=60) combining ranked BM25 IDs and Semantic IDs
 * into normalized [0, 1] relevance scores.
 */
export function computeRrfScores(
  bm25Ids: string[],
  semanticIds: string[],
  k = 60,
): Map<string, number> {
  const raw = new Map<string, number>();
  bm25Ids.forEach((id, idx) => {
    raw.set(id, (raw.get(id) ?? 0) + 1 / (k + idx + 1));
  });
  semanticIds.forEach((id, idx) => {
    raw.set(id, (raw.get(id) ?? 0) + 1 / (k + idx + 1));
  });

  let maxVal = 0;
  for (const v of raw.values()) {
    if (v > maxVal) maxVal = v;
  }

  const normalized = new Map<string, number>();
  if (maxVal > 0) {
    for (const [id, v] of raw.entries()) {
      normalized.set(id, Math.min(1, v / maxVal));
    }
  }
  return normalized;
}
