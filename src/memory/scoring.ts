import type { AgentRole, TaskType } from '../types.js';

export const IMPORTANCE_THRESHOLD = 0.15;
export const NOVELTY_THRESHOLD = 0.85;

const SOURCE_TRUST: Record<string, number> = {
  direct: 1.0,
  reflection: 0.8,
  agent: 0.7,
  import: 0.6,
  unknown: 0.3,
};

const TASK_KEYWORDS: Record<TaskType, readonly string[]> = {
  coding: [
    'code', 'coding', 'function', 'bug', 'typescript', 'javascript', 'python', 'rust', 'go',
    'implementation', 'algorithm', 'api', 'class', 'method', 'variable', 'syntax',
    'error', 'debug', 'test', 'library', 'framework', 'module', 'package', 'compile',
    'compiler', 'refactor', 'lint', 'type', 'interface', 'async', 'promise', 'sqlite',
  ],
  chat: [
    'conversation', 'question', 'answer', 'preference', 'user_identity', 'name',
    'location', 'interest', 'opinion', 'feeling', 'chat', 'greeting', 'message',
    'request', 'clarify', 'explain',
  ],
  planning: [
    'plan', 'strategy', 'architecture', 'design', 'goal', 'requirement', 'milestone',
    'roadmap', 'feature', 'task', 'priority', 'decision', 'tradeoff', 'scope',
    'timeline', 'sprint', 'backlog', 'stakeholder',
  ],
  analysis: [
    'analysis', 'data', 'metric', 'insight', 'pattern', 'trend', 'observation',
    'finding', 'evaluation', 'review', 'comparison', 'benchmark', 'report',
    'statistics', 'correlation', 'performance', 'latency',
  ],
  general: [],
};

export function passesImportanceFilter(importance: number): boolean {
  return importance >= IMPORTANCE_THRESHOLD;
}

function tokenize(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(matches);
}

function charBigrams(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const grams = new Set<string>();
  if (normalized.length < 2) {
    if (normalized.length === 1) grams.add(normalized);
    return grams;
  }
  for (let i = 0; i < normalized.length - 1; i++) {
    grams.add(normalized.slice(i, i + 2));
  }
  return grams;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0.0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

const NEGATION_TOKENS = new Set([
  'not',
  'never',
  'no',
  'none',
  'without',
  'disable',
  'disabled',
  'off',
  'false',
  'jangan',
  'tidak',
  'bukan',
  'tanpa',
  'gak',
  'enggak',
]);

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Guard against false-positive novelty deduplication when two sentences share
 * nearly identical wording (>= 0.85 similarity) yet differ in numbers/versions
 * ("PostgreSQL 15" vs "PostgreSQL 16") or negation polarity ("enable" vs "do not enable").
 */
export function hasCriticalTokenConflict(a: string, b: string): boolean {
  const numsA = new Set(a.match(/\d+(?:\.\d+)*/g) ?? []);
  const numsB = new Set(b.match(/\d+(?:\.\d+)*/g) ?? []);
  if ((numsA.size > 0 || numsB.size > 0) && !setsEqual(numsA, numsB)) {
    return true;
  }

  const wordsA = tokenize(a);
  const wordsB = tokenize(b);
  const negA = new Set([...wordsA].filter((w) => NEGATION_TOKENS.has(w)));
  const negB = new Set([...wordsB].filter((w) => NEGATION_TOKENS.has(w)));
  if (!setsEqual(negA, negB)) {
    return true;
  }

  return false;
}

/**
 * Average of normalized token Jaccard and character-bigram Jaccard in [0, 1].
 */
export function textSimilarity(a: string, b: string): number {
  const trimA = a.trim().toLowerCase();
  const trimB = b.trim().toLowerCase();
  if (trimA.length === 0 || trimB.length === 0) return 0;
  if (trimA === trimB) return 1.0;

  const tokenScore = jaccard(tokenize(a), tokenize(b));
  const bigramScore = jaccard(charBigrams(a), charBigrams(b));
  return (tokenScore + bigramScore) / 2;
}

export function inferTaskType(text: string): TaskType {
  const lower = text.toLowerCase();
  const countMatches = (keywords: readonly string[]) =>
    keywords.filter((kw) => lower.includes(kw)).length;

  const scores: Array<[TaskType, number]> = [
    ['coding', countMatches(TASK_KEYWORDS.coding)],
    ['planning', countMatches(TASK_KEYWORDS.planning)],
    ['analysis', countMatches(TASK_KEYWORDS.analysis)],
    ['chat', countMatches(TASK_KEYWORDS.chat)],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0]![1] > 0 ? scores[0]![0] : 'chat';
}

export function scoreTaskRelevance(tags: string[], taskType: TaskType): number {
  if (taskType === 'general') return 0.5;
  const keywords = TASK_KEYWORDS[taskType];
  if (!keywords || keywords.length === 0 || tags.length === 0) return 0.3;

  const normalizedTags = tags.map((t) => t.toLowerCase());
  const matches = normalizedTags.filter((tag) =>
    keywords.some((kw) => tag.includes(kw) || kw.includes(tag)),
  );
  return Math.min(1.0, 0.3 + (matches.length / Math.max(tags.length, 1)) * 0.7);
}

/**
 * 4-signal confidence formula (Spec Section 6.1):
 *   0.30 * min(1, uses/15)
 * + 0.25 * (1 - activeConflicts / (activeConflicts + 3))
 * + 0.25 * sourceTrust
 * + 0.20 * exp(-0.005 * ageHours)
 */
export function computeConfidence(input: {
  usageCount: number;
  activeConflictCount: number;
  source: string;
  createdAt: string;
  nowMs?: number;
}): number {
  const now = input.nowMs ?? Date.now();
  const createdMs = new Date(input.createdAt).getTime();
  const ageHours = Math.max(0, (now - (Number.isFinite(createdMs) ? createdMs : now)) / 3_600_000);

  const usageSignal = Math.min(1.0, Math.max(0, input.usageCount) / 15);
  const conflicts = Math.max(0, input.activeConflictCount);
  const consistencySignal = 1.0 - conflicts / (conflicts + 3);
  const sourceTrust = SOURCE_TRUST[input.source.toLowerCase()] ?? SOURCE_TRUST.unknown!;
  const recencySignal = Math.exp(-0.005 * ageHours);

  const raw =
    0.30 * usageSignal +
    0.25 * consistencySignal +
    0.25 * sourceTrust +
    0.20 * recencySignal;
  return Math.max(0, Math.min(1, raw));
}

/**
 * Bayesian-smoothed feedback multiplier in [0.5, 1.5], neutral 1.0 when 0/0.
 */
export function computeFeedbackBoost(helpfulCount: number, unhelpfulCount: number): number {
  const h = Math.max(0, helpfulCount);
  const u = Math.max(0, unhelpfulCount);
  if (h === 0 && u === 0) return 1.0;
  const ratio = (h + 2) / (h + u + 4); // in (0, 1)
  return 0.5 + ratio; // maps [0, 1] -> [0.5, 1.5], 0.5 -> 1.0
}

export function computeCompositeScore(input: {
  textRelevance: number;
  lastAccessed: string;
  importance: number;
  tags: string[];
  taskType: TaskType;
  usageCount: number;
  helpfulCount: number;
  unhelpfulCount: number;
  confidence: number;
  memoryRole: AgentRole;
  requestedRole?: AgentRole;
  nowMs?: number;
}): number {
  const now = input.nowMs ?? Date.now();
  const accessedMs = new Date(input.lastAccessed).getTime();
  const ageHours = Math.max(0, (now - (Number.isFinite(accessedMs) ? accessedMs : now)) / 3_600_000);

  const textRel = Math.max(0, Math.min(1, input.textRelevance));
  const recency = Math.exp(-0.014 * ageHours);
  const importance = Math.max(0, Math.min(1, input.importance));
  const taskRelevance = scoreTaskRelevance(input.tags, input.taskType);
  const usagePopularity = Math.min(1.0, Math.max(0, input.usageCount) / 20);

  const baseScore =
    0.35 * textRel +
    0.25 * recency +
    0.20 * importance +
    0.10 * taskRelevance +
    0.10 * usagePopularity;

  const feedbackBoost = computeFeedbackBoost(input.helpfulCount, input.unhelpfulCount);
  const confidenceBoost = 0.5 + 0.75 * Math.max(0, Math.min(1, input.confidence));

  let roleBoost = 1.0;
  if (input.requestedRole) {
    if (input.memoryRole === input.requestedRole) {
      roleBoost = 1.15;
    } else if (input.memoryRole === 'general') {
      roleBoost = 1.0;
    } else {
      roleBoost = 0.7;
    }
  }

  return baseScore * feedbackBoost * confidenceBoost * roleBoost;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function compressMemoryItem(
  item: { content: string; category: string; tags: string[] },
  tier: 'raw' | 'summary' | 'insight',
): string {
  const trimmed = item.content.trim();
  if (tier === 'raw') return trimmed;

  if (tier === 'summary') {
    const lines = trimmed
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    let candidate: string;
    if (lines.length >= 2 && lines.every((l) => /^[-*•]/.test(l))) {
      candidate = lines.slice(0, 2).join(' ');
    } else {
      const sentences = trimmed
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      candidate = sentences.slice(0, 2).join(' ') || trimmed;
    }
    return candidate.length > 200 ? `${candidate.slice(0, 197).trimEnd()}...` : candidate;
  }

  // insight tier
  const tagPart = item.tags.length > 0 ? item.tags.slice(0, 4).join(',') : 'none';
  const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 90).trimEnd();
  return `[${item.category}|${tagPart}] ${snippet}`;
}

export function applyTieredCompression<
  T extends { content: string; category: string; tags: string[] },
>(
  rankedItems: T[],
  maxTokens: number,
): {
  items: Array<T & { tier: 'raw' | 'summary' | 'insight'; rendered: string; tokens: number }>;
  compressionApplied: boolean;
  totalTokens: number;
} {
  if (rankedItems.length === 0 || maxTokens <= 0) {
    return { items: [], compressionApplied: false, totalTokens: 0 };
  }

  type Entry = T & { tier: 'raw' | 'summary' | 'insight'; rendered: string; tokens: number };
  const entries: Entry[] = rankedItems.map((item) => {
    const rendered = compressMemoryItem(item, 'raw');
    return { ...item, tier: 'raw', rendered, tokens: estimateTokens(rendered) };
  });

  let totalTokens = entries.reduce((sum, e) => sum + e.tokens, 0);
  let compressionApplied = false;

  // Pass 1: downgrade raw -> summary from lowest-ranked backwards
  for (let i = entries.length - 1; i >= 0 && totalTokens > maxTokens; i--) {
    const entry = entries[i]!;
    const nextRendered = compressMemoryItem(entry, 'summary');
    const nextTokens = estimateTokens(nextRendered);
    if (nextTokens < entry.tokens) {
      totalTokens -= entry.tokens - nextTokens;
      entry.tier = 'summary';
      entry.rendered = nextRendered;
      entry.tokens = nextTokens;
      compressionApplied = true;
    }
  }

  // Pass 2: downgrade summary/raw -> insight from lowest-ranked backwards
  for (let i = entries.length - 1; i >= 0 && totalTokens > maxTokens; i--) {
    const entry = entries[i]!;
    const nextRendered = compressMemoryItem(entry, 'insight');
    const nextTokens = estimateTokens(nextRendered);
    if (nextTokens < entry.tokens) {
      totalTokens -= entry.tokens - nextTokens;
      entry.tier = 'insight';
      entry.rendered = nextRendered;
      entry.tokens = nextTokens;
      compressionApplied = true;
    }
  }

  // Pass 3: drop lowest-ranked items if still over budget
  while (entries.length > 0 && totalTokens > maxTokens) {
    const popped = entries.pop()!;
    totalTokens -= popped.tokens;
    compressionApplied = true;
  }

  return { items: entries, compressionApplied, totalTokens };
}
