import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from './db';
import { deleteEvidenceCascade, deleteSourceCascade, deleteHypothesisCascade, deleteProjectCascade, updateEvidenceWithCanonicalProvenance, updateSourceTextWithEvidenceRevalidation } from './operations';
import { verifyLedgerIntegrity } from '../services/integrity';

async function seed(): Promise<void> {
  await db.projects.add({ id: 'p', name: 'Test', productDescription: '', validationObjective: '', stage: '', createdAt: 1, updatedAt: 1 });
  await db.segments.add({ id: 'seg', projectId: 'p', name: 'Segment', description: '', characteristics: [], priority: 'high' });
  await db.sources.add({ id: 'src', projectId: 'p', participantId: 'A', segmentId: 'seg', date: 1, type: 'interview', rawText: 'Support', metadata: {}, tags: [] });
  await db.hypotheses.add({ id: 'hyp', projectId: 'p', statement: 'Hypothesis', category: '', importance: 'high', status: 'weak-evidence', confidenceScore: 20, createdAt: 1 });
  await db.evidenceSignals.add({ id: 'ev', projectId: 'p', sourceId: 'src', segmentId: 'seg', hypothesisId: 'hyp', relationship: 'supports', classification: 'pain', statement: 'Supports', exactExcerpt: 'Support', isDirect: false, confidence: 5, notes: '', createdAt: 1, provenanceState: 'exact' });
  await db.decisions.add({ id: 'dec', projectId: 'p', title: 'Decision', description: '', reason: '', confidence: 'low', status: 'accepted', alternatives: '', assumptions: '', validationMethod: '', outcome: '', createdAt: 1 });
  await db.evidenceDecisionLinks.add({ id: 'edl', projectId: 'p', evidenceId: 'ev', decisionId: 'dec' });
  await db.hypothesisDecisionLinks.add({ id: 'hdl', projectId: 'p', hypothesisId: 'hyp', decisionId: 'dec' });
}

beforeEach(async () => { await db.delete(); await db.open(); await seed(); });

describe('deletion invalidates conclusions and retains an auditable flag', () => {
  it('deleting evidence recalculates its hypothesis and flags its decision', async () => {
    await deleteEvidenceCascade('ev');
    expect(await db.evidenceSignals.get('ev')).toBeUndefined();
    expect(await db.hypotheses.get('hyp')).toMatchObject({ confidenceScore: 0, status: 'unvalidated' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });

  it('deleting a source removes all its evidence and refreshes linked decisions', async () => {
    await deleteSourceCascade('src');
    expect(await db.sources.get('src')).toBeUndefined();
    expect(await db.evidenceSignals.get('ev')).toBeUndefined();
    expect(await db.hypotheses.get('hyp')).toMatchObject({ confidenceScore: 0, status: 'unvalidated' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });

  it('deleting a hypothesis flags decisions that were based on it', async () => {
    await deleteHypothesisCascade('hyp');
    expect(await db.hypotheses.get('hyp')).toBeUndefined();
    expect(await db.evidenceSignals.get('ev')).toMatchObject({ hypothesisId: null, relationship: 'neutral' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });

  it('flags decisions relying on evidence linked to a deleted hypothesis even without hypothesis-decision links', async () => {
    await db.hypothesisDecisionLinks.clear();
    await deleteHypothesisCascade('hyp');
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });

  it('rolls back earlier review flags when a later decision revision fails', async () => {
    const decision = (await db.decisions.get('dec'))!;
    await db.decisions.add({ ...decision, id: 'bad-decision' });
    await db.evidenceDecisionLinks.add({ id: 'z-link', projectId: 'p', evidenceId: 'ev', decisionId: 'bad-decision' });
    await db.revisions.add({
      id: 'invalid-revision', projectId: 'p', entityType: 'decision', entityId: 'bad-decision',
      timestamp: 1, actor: 'tester', previousState: 'null', newState: '{}', reason: 'test',
      hash: 'invalid-hash', previousHash: '0',
    });

    await expect(deleteSourceCascade('src')).rejects.toThrow(/invalid revision chain/i);
    expect(await db.sources.get('src')).toBeDefined();
    expect(await db.evidenceSignals.get('ev')).toBeDefined();
    expect(await db.hypotheses.get('hyp')).toMatchObject({ confidenceScore: 20, status: 'weak-evidence' });
    expect(await db.evidenceDecisionLinks.count()).toBe(2);
    expect(await db.decisions.get('dec')).toEqual(decision);
    expect(await db.revisions.count()).toBe(1);
  });

  it('commits concurrent withdrawal and edit as a single valid chain with consistent scores', async () => {
    await Promise.all([
      updateEvidenceWithCanonicalProvenance('ev', { validityState: 'withdrawn' }),
      updateEvidenceWithCanonicalProvenance('ev', { notes: 'Reviewed by the research team' }),
    ]);

    expect(await db.evidenceSignals.get('ev')).toMatchObject({
      validityState: 'withdrawn', notes: 'Reviewed by the research team',
    });
    expect(await db.hypotheses.get('hyp')).toMatchObject({ confidenceScore: 0, status: 'unvalidated' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true, revisionsVerified: 3 });
  });

  it('recalculates stale scores when upgrading an existing version-4 database', async () => {
    const evidence = (await db.evidenceSignals.get('ev'))!;
    const hypothesis = (await db.hypotheses.get('hyp'))!;
    const schema = Object.fromEntries(db.tables.map(({ name, schema }) => [
      name, [schema.primKey.src, ...schema.indexes.map((index) => index.src)].join(', '),
    ]));
    await db.delete();

    const previous = new Dexie(db.name);
    previous.version(4).stores(schema);
    try {
      await previous.table('hypotheses').add({ ...hypothesis, lastReviewed: 50 });
      await previous.table('evidenceSignals').add({ ...evidence, validityState: 'withdrawn' });
    } finally {
      previous.close();
    }

    await db.open();
    expect(db.verno).toBe(5);
    expect(await db.hypotheses.get('hyp')).toMatchObject({
      confidenceScore: 0, status: 'unvalidated', lastReviewed: 50,
    });
    expect(await db.evidenceSignals.get('ev')).toMatchObject({ validityState: 'withdrawn' });
  });

  it('removes all project-owned governance artifacts and revision history on project deletion', async () => {
    await db.assumptions.add({ id: 'assumption', projectId: 'p', decisionId: 'dec', statement: 'A', status: 'unresolved' });
    await db.alternatives.add({ id: 'alternative', projectId: 'p', decisionId: 'dec', title: 'Alt', description: '', status: 'considered' });
    await db.risks.add({ id: 'risk', projectId: 'p', decisionId: 'dec', description: 'R', severity: 'low', status: 'unassessed' });
    await db.reviews.add({ id: 'review', projectId: 'p', decisionId: 'dec', reviewer: 'tester', status: 'requested', comments: '', date: 1 });
    await db.revisions.add({ id: 'rev', projectId: 'p', entityType: 'decision', entityId: 'dec', timestamp: 1, actor: 'tester', previousState: 'null', newState: '{}', reason: 'test', hash: 'test', previousHash: '0' });
    await deleteProjectCascade('p');
    const counts = await Promise.all([
      db.projects.count(), db.segments.count(), db.sources.count(), db.evidenceSignals.count(),
      db.hypotheses.count(), db.decisions.count(), db.evidenceDecisionLinks.count(), db.hypothesisDecisionLinks.count(),
      db.assumptions.count(), db.alternatives.count(), db.risks.count(), db.reviews.count(), db.revisions.count(),
    ]);
    expect(counts).toEqual(Array(13).fill(0));
  });
});

describe('material changes invalidate linked decisions', () => {
  it('flags decisions when the source text changes', async () => {
    await updateSourceTextWithEvidenceRevalidation('src', 'Replacement text');
    expect(await db.evidenceSignals.get('ev')).toMatchObject({ provenanceState: 'unverified' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });

  it('flags decisions when evidence is reassigned or made neutral', async () => {
    await updateEvidenceWithCanonicalProvenance('ev', { hypothesisId: null });
    expect(await db.evidenceSignals.get('ev')).toMatchObject({ hypothesisId: null, relationship: 'neutral' });
    expect(await db.hypotheses.get('hyp')).toMatchObject({ confidenceScore: 0, status: 'unvalidated' });
    expect(await db.decisions.get('dec')).toMatchObject({ needsAttention: true });
    expect(await verifyLedgerIntegrity()).toMatchObject({ valid: true });
  });
});
