import { describe, expect, it } from 'vitest';
import {
  IMPORTANCE_THRESHOLD,
  NOVELTY_THRESHOLD,
  applyTieredCompression,
  compressMemoryItem,
  computeCompositeScore,
  computeConfidence,
  computeFeedbackBoost,
  estimateTokens,
  inferTaskType,
  passesImportanceFilter,
  scoreTaskRelevance,
  textSimilarity,
} from '../src/memory/scoring.js';

describe('Task 2: Pure Cognitive Scoring, Dedup & Compression', () => {
  it('test_write_filter_threshold', () => {
    expect(IMPORTANCE_THRESHOLD).toBe(0.15);
    expect(NOVELTY_THRESHOLD).toBe(0.85);
    expect(passesImportanceFilter(0.14)).toBe(false);
    expect(passesImportanceFilter(0.15)).toBe(true);
    expect(passesImportanceFilter(0.8)).toBe(true);
  });

  it('test_text_similarity_dedup', () => {
    const nearDup = textSimilarity(
      'User prefers TypeScript strict mode and ESM imports',
      'User prefers TypeScript strict mode and ESM imports!',
    );
    expect(nearDup).toBeGreaterThanOrEqual(NOVELTY_THRESHOLD);

    const unrelated = textSimilarity(
      'Use node:sqlite for fast local FTS5 indexing',
      'Deploy Kubernetes cluster on bare metal with BGP routing',
    );
    expect(unrelated).toBeLessThan(0.3);
  });

  it('test_task_type_inference_and_relevance', () => {
    expect(inferTaskType('fix TypeScript compiler bug in parser')).toBe('coding');
    expect(inferTaskType('design system architecture roadmap')).toBe('planning');
    expect(inferTaskType('benchmark latency metric comparison')).toBe('analysis');

    const matching = scoreTaskRelevance(['typescript', 'bug'], 'coding');
    const nonMatching = scoreTaskRelevance(['cooking', 'travel'], 'coding');
    expect(matching).toBeGreaterThan(nonMatching);
    expect(scoreTaskRelevance(['anything'], 'general')).toBe(0.5);
  });

  it('test_four_signal_confidence_formula', () => {
    const createdAt = '2026-12-24T00:00:00.000Z';
    const nowMs = new Date('2026-12-24T10:00:00.000Z').getTime(); // 10 hours later

    const directNoConflict = computeConfidence({
      usageCount: 15,
      activeConflictCount: 0,
      source: 'direct',
      createdAt,
      nowMs,
    });
    const expected =
      0.30 * 1.0 +
      0.25 * 1.0 +
      0.25 * 1.0 +
      0.20 * Math.exp(-0.005 * 10);
    expect(directNoConflict).toBeCloseTo(expected, 6);

    const reflection = computeConfidence({ usageCount: 0, activeConflictCount: 0, source: 'reflection', createdAt, nowMs });
    const agent = computeConfidence({ usageCount: 0, activeConflictCount: 0, source: 'agent', createdAt, nowMs });
    const imported = computeConfidence({ usageCount: 0, activeConflictCount: 0, source: 'import', createdAt, nowMs });
    const unknown = computeConfidence({ usageCount: 0, activeConflictCount: 0, source: 'unknown', createdAt, nowMs });
    expect(reflection).toBeGreaterThan(agent);
    expect(agent).toBeGreaterThan(imported);
    expect(imported).toBeGreaterThan(unknown);

    const withConflicts = computeConfidence({
      usageCount: 15,
      activeConflictCount: 3,
      source: 'direct',
      createdAt,
      nowMs,
    });
    expect(withConflicts).toBeCloseTo(expected - 0.25 * 0.5, 6);
  });

  it('test_composite_reranker_weights_and_boosts', () => {
    expect(computeFeedbackBoost(0, 0)).toBe(1.0);
    expect(computeFeedbackBoost(100, 0)).toBeLessThanOrEqual(1.5);
    expect(computeFeedbackBoost(100, 0)).toBeGreaterThan(1.4);
    expect(computeFeedbackBoost(0, 100)).toBeGreaterThanOrEqual(0.5);
    expect(computeFeedbackBoost(0, 100)).toBeLessThan(0.6);

    const nowMs = new Date('2026-12-24T12:00:00.000Z').getTime();
    const baseInput = {
      textRelevance: 0.8,
      lastAccessed: '2026-12-24T12:00:00.000Z',
      importance: 0.9,
      tags: ['typescript', 'bug'],
      taskType: 'coding' as const,
      usageCount: 10,
      helpfulCount: 0,
      unhelpfulCount: 0,
      confidence: 0.8,
      memoryRole: 'coder' as const,
      nowMs,
    };

    const matchRole = computeCompositeScore({ ...baseInput, requestedRole: 'coder' });
    const generalRole = computeCompositeScore({ ...baseInput, memoryRole: 'general', requestedRole: 'coder' });
    const otherRole = computeCompositeScore({ ...baseInput, memoryRole: 'pm', requestedRole: 'coder' });

    const expectedBase =
      0.35 * 0.8 +
      0.25 * 1.0 +
      0.20 * 0.9 +
      0.10 * 1.0 +
      0.10 * 0.5;
    const expectedConfidenceBoost = 0.5 + 0.75 * 0.8;

    expect(matchRole).toBeCloseTo(expectedBase * 1.0 * expectedConfidenceBoost * 1.15, 6);
    expect(generalRole).toBeCloseTo(expectedBase * 1.0 * expectedConfidenceBoost * 1.0, 6);
    expect(otherRole).toBeCloseTo(expectedBase * 1.0 * expectedConfidenceBoost * 0.7, 6);
  });

  it('test_deterministic_tiered_compression', () => {
    const longBody =
      'First sentence explaining an important architectural decision about local SQLite indexing. ' +
      'Second sentence describing why FTS5 avoids external Docker dependencies completely. ' +
      'Third sentence adding extra implementation detail that can be safely trimmed under tight budgets. ' +
      'Fourth sentence with even more verbose context to guarantee high token count.';

    expect(estimateTokens('12345')).toBe(2);
    expect(compressMemoryItem({ content: longBody, category: 'technical', tags: ['sqlite', 'fts5'] }, 'insight')).toMatch(
      /^\[technical\|sqlite,fts5\] /,
    );

    const items = Array.from({ length: 8 }, (_, idx) => ({
      id: `mem_${idx}`,
      content: `Item ${idx}: ${longBody}`,
      category: 'technical',
      tags: ['sqlite', `t${idx}`],
    }));

    const result = applyTieredCompression(items, 120);
    expect(result.compressionApplied).toBe(true);
    expect(result.totalTokens).toBeLessThanOrEqual(120);
    expect(result.items.length).toBeGreaterThan(0);
    // Highest ranked item is never compressed more aggressively than trailing items
    const tierOrder = { raw: 0, summary: 1, insight: 2 };
    for (let i = 1; i < result.items.length; i++) {
      expect(tierOrder[result.items[i]!.tier]).toBeGreaterThanOrEqual(tierOrder[result.items[i - 1]!.tier]);
    }
  });
});
