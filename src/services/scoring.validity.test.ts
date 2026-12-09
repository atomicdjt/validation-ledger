import { describe, expect, it } from 'vitest';
import type { EvidenceSignal } from '../db/models';
import { calculateScore } from './scoring';

type Sample = Pick<EvidenceSignal, 'sourceId' | 'segmentId' | 'classification' | 'isDirect' | 'relationship' | 'provenanceState' | 'validityState'>;

function strongSupport(state?: EvidenceSignal['validityState']): Sample[] {
  return Array.from({ length: 4 }, (_, index) => ({
    sourceId: `source-${index}`,
    segmentId: `segment-${index % 2}`,
    classification: index === 0 ? 'current_solution' : 'pain',
    relationship: 'supports',
    provenanceState: 'exact',
    isDirect: true,
    validityState: state,
  }));
}

describe('withdrawn and invalid evidence cannot generate active support', () => {
  it('keeps active and legacy evidence scoring backwards-compatible', () => {
    expect(calculateScore(strongSupport()).score).toBe(98);
    expect(calculateScore(strongSupport('active')).status).toBe('strongly-supported');
  });

  it.each(['superseded', 'disputed', 'withdrawn', 'contradicted', 'outdated', 'unverifiable'] as const)(
    'excludes evidence marked %s from all confidence dimensions',
    (validityState) => {
      const result = calculateScore(strongSupport(validityState));
      expect(result).toMatchObject({
        score: 0,
        counterEvidenceScore: 0,
        status: 'unvalidated',
        supportingCount: 0,
        contradictingCount: 0,
        uniqueSourcesCount: 0,
      });
      expect(result.reasons).toContain('No active evidence available.');
    },
  );

  it('does not discard independent active evidence when another source was withdrawn', () => {
    const result = calculateScore([
      ...strongSupport('withdrawn'),
      { ...strongSupport('active')[0], sourceId: 'new-active', classification: 'pain' },
    ]);
    expect(result.score).toBe(22);
    expect(result.supportingCount).toBe(1);
    expect(result.uniqueSourcesCount).toBe(1);
    expect(result.status).toBe('weak-evidence');
  });
});
