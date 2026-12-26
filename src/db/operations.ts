import Dexie from 'dexie';
import { flagDecisionsForReview } from '../services/governance';
import { hashRevision, buildRevisionHashPayload, findRevisionChainTail } from '../services/integrity';
import { db } from './db';
import type { EvidenceSignal, EvidenceRelationship, Source } from './models';
import { generateId } from '../utils/id';
import { verifyExcerptProvenance } from '../services/evidenceIntegrity';
import { calculateScore } from '../services/scoring';

async function updateHypothesisScoresInTransaction(hypothesisIds: Iterable<string | null | undefined>): Promise<void> {
  for (const hypothesisId of new Set([...hypothesisIds].filter((id): id is string => Boolean(id)))) {
    const hypothesis = await db.hypotheses.get(hypothesisId);
    if (!hypothesis) continue;
    const result = calculateScore(await db.evidenceSignals.where('hypothesisId').equals(hypothesisId).toArray());
    await db.hypotheses.update(hypothesisId, {
      confidenceScore: result.score,
      status: result.status,
      lastReviewed: Date.now(),
    });
  }
}

/** Saves canonical source text and revalidates only that source's evidence and linked hypotheses. */
export async function updateSourceTextWithEvidenceRevalidation(sourceId: string, rawText: string): Promise<void> {
  await db.transaction('rw', [db.sources, db.evidenceSignals, db.hypotheses, ...decisionImpactTables()], async () => {
    const source = await db.sources.get(sourceId);
    if (!source) throw new Error('Source not found');
    const sourceEvidence = await db.evidenceSignals.where('sourceId').equals(sourceId).toArray();
    await db.sources.update(sourceId, { rawText });
    for (const signal of sourceEvidence) {
      const provenance = verifyExcerptProvenance(rawText, signal.exactExcerpt);
      await db.evidenceSignals.update(signal.id, {
        exactExcerpt: provenance.matchedExcerpt ?? signal.exactExcerpt,
        provenanceState: provenance.state,
        isDirect: signal.isDirect && provenance.state !== 'unverified',
      });
    }
    if (rawText !== source.rawText && sourceEvidence.length) {
      await flagRemovalImpact(
        sourceEvidence.map((signal) => signal.id),
        [...new Set(sourceEvidence.flatMap((signal) => signal.hypothesisId ? [signal.hypothesisId] : []))],
        `Upstream source ${sourceId} changed`
      );
    }
    await updateHypothesisScoresInTransaction(sourceEvidence.map((signal) => signal.hypothesisId));
  });
}

/** Updates evidence using the persisted source as the only provenance authority. */
export async function updateEvidenceWithCanonicalProvenance(evidenceId: string, updates: Partial<EvidenceSignal>): Promise<void> {
  await db.transaction('rw', [db.sources, db.evidenceSignals, db.hypotheses, ...decisionImpactTables()], async () => {
    const current = await db.evidenceSignals.get(evidenceId);
    if (!current) throw new Error('Evidence signal not found');
    const source = await db.sources.get(current.sourceId);
    if (!source) throw new Error('Evidence source not found');

    const nextHypothesisId = updates.hypothesisId === undefined ? current.hypothesisId : updates.hypothesisId;
    if (nextHypothesisId) {
      const hypothesis = await db.hypotheses.get(nextHypothesisId);
      if (!hypothesis || hypothesis.projectId !== current.projectId) throw new Error('Evidence must link to a hypothesis in the same project');
    }

    const excerpt = typeof updates.exactExcerpt === 'string' ? updates.exactExcerpt : current.exactExcerpt;
    const provenance = verifyExcerptProvenance(source.rawText, excerpt);
    const relationship: EvidenceRelationship = nextHypothesisId ? (updates.relationship ?? current.relationship) : 'neutral';
    const nextState = {
      ...updates,
      hypothesisId: nextHypothesisId,
      relationship,
      exactExcerpt: provenance.matchedExcerpt ?? excerpt,
      provenanceState: provenance.state,
      isDirect: (updates.isDirect ?? current.isDirect) && provenance.state !== 'unverified',
    };

    const history = await db.revisions.where('entityId').equals(evidenceId).toArray();
    const previousHash = (await Dexie.waitFor(findRevisionChainTail(history)))?.hash ?? '0';
    const timestamp = Date.now();
    const updated = { ...current, ...nextState };
    const reason = 'Evidence updated';
    const payload = buildRevisionHashPayload('evidence', evidenceId, current.projectId, timestamp, 'system', current, updated, reason, previousHash);
    const hash = await Dexie.waitFor(hashRevision(payload));

    await db.evidenceSignals.update(evidenceId, nextState);
    await db.revisions.add({
      id: generateId(), projectId: current.projectId, entityType: 'evidence', entityId: evidenceId, timestamp,
      actor: 'system', previousState: JSON.stringify(current), newState: JSON.stringify(updated), reason, hash, previousHash,
    });
    await updateHypothesisScoresInTransaction([current.hypothesisId, nextHypothesisId]);

    const materialFields = ['hypothesisId', 'relationship', 'exactExcerpt', 'provenanceState', 'isDirect', 'classification', 'confidence', 'validityState'] as const;
    if (materialFields.some((field) => current[field] !== updated[field])) {
      await flagRemovalImpact(
        [evidenceId],
        [...new Set([current.hypothesisId, nextHypothesisId].filter((id): id is string => Boolean(id)))],
        `Upstream evidence ${evidenceId} changed`
      );
    }
  });
}


export async function addManualEvidence(source: Source): Promise<EvidenceSignal> {
  const evidence: EvidenceSignal = {
    id: generateId(), projectId: source.projectId, sourceId: source.id, segmentId: source.segmentId,
    hypothesisId: null, relationship: 'neutral', classification: 'pain', statement: 'New observation',
    exactExcerpt: '', isDirect: false, confidence: 5, notes: '', createdAt: Date.now(), provenanceState: 'unverified',
  };
  await db.evidenceSignals.add(evidence);
  return evidence;
}

export async function addAcceptedEvidence(evidence: EvidenceSignal[]): Promise<void> {
  await db.transaction('rw', [db.evidenceSignals, db.hypotheses], async () => {
    await db.evidenceSignals.bulkAdd(evidence);
    await updateHypothesisScoresInTransaction(evidence.map((signal) => signal.hypothesisId));
  });
}

function decisionImpactTables() {
  return [db.decisions, db.revisions, db.evidenceDecisionLinks, db.hypothesisDecisionLinks];
}

async function flagRemovalImpact(evidenceIds: string[], hypothesisIds: string[], reason: string): Promise<void> {
  const evidenceLinks = await db.evidenceDecisionLinks.where('evidenceId').anyOf(evidenceIds).toArray();
  const hypothesisLinks = await db.hypothesisDecisionLinks.where('hypothesisId').anyOf(hypothesisIds).toArray();
  const decisionIds = new Set([...evidenceLinks, ...hypothesisLinks].map((link) => link.decisionId));
  await flagDecisionsForReview(decisionIds, reason);
}

export async function deleteEvidenceCascade(evidenceId: string): Promise<void> {
  await db.transaction('rw', [db.evidenceSignals, db.hypotheses, ...decisionImpactTables()], async () => {
    const signal = await db.evidenceSignals.get(evidenceId);
    const hypothesisIds = signal?.hypothesisId ? [signal.hypothesisId] : [];
    await flagRemovalImpact([evidenceId], hypothesisIds, `Upstream evidence ${evidenceId} removed`);
    await db.evidenceDecisionLinks.where('evidenceId').equals(evidenceId).delete();
    await db.evidenceSignals.delete(evidenceId);
    await updateHypothesisScoresInTransaction(hypothesisIds);
  });
}

export async function deleteSourceCascade(sourceId: string): Promise<void> {
  await db.transaction('rw', [db.sources, db.evidenceSignals, db.hypotheses, ...decisionImpactTables()], async () => {
    const signals = await db.evidenceSignals.where('sourceId').equals(sourceId).toArray();
    const evidenceIds = signals.map((signal) => signal.id);
    const hypothesisIds = [...new Set(signals.flatMap((signal) => signal.hypothesisId ? [signal.hypothesisId] : []))];
    await flagRemovalImpact(evidenceIds, hypothesisIds, `Upstream source ${sourceId} removed`);
    await db.evidenceDecisionLinks.where('evidenceId').anyOf(evidenceIds).delete();
    await db.evidenceSignals.where('sourceId').equals(sourceId).delete();
    await db.sources.delete(sourceId);
    await updateHypothesisScoresInTransaction(hypothesisIds);
  });
}

export async function deleteHypothesisCascade(hypothesisId: string): Promise<void> {
  await db.transaction('rw', [db.hypotheses, db.evidenceSignals, ...decisionImpactTables()], async () => {
    const evidence = db.evidenceSignals.where('hypothesisId').equals(hypothesisId);
    await flagRemovalImpact(await evidence.primaryKeys(), [hypothesisId], `Upstream hypothesis ${hypothesisId} removed`);
    await evidence.modify({ hypothesisId: null, relationship: 'neutral' });
    await db.hypothesisDecisionLinks.where('hypothesisId').equals(hypothesisId).delete();
    await db.hypotheses.delete(hypothesisId);
  });
}

export async function deleteDecisionCascade(decisionId: string): Promise<void> {
  await db.transaction('rw', [db.decisions, db.evidenceDecisionLinks, db.hypothesisDecisionLinks], async () => {
    await Promise.all([
      db.evidenceDecisionLinks.where('decisionId').equals(decisionId).delete(),
      db.hypothesisDecisionLinks.where('decisionId').equals(decisionId).delete(),
    ]);
    await db.decisions.delete(decisionId);
  });
}

export async function deleteProjectCascade(projectId: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.projects,
      db.segments,
      db.sources,
      db.evidenceSignals,
      db.hypotheses,
      db.decisions,
      db.evidenceDecisionLinks,
      db.hypothesisDecisionLinks,
      db.assumptions,
      db.alternatives,
      db.risks,
      db.reviews,
      db.revisions,
    ],
    async () => {
      await Promise.all([
        db.segments.where('projectId').equals(projectId).delete(),
        db.sources.where('projectId').equals(projectId).delete(),
        db.evidenceSignals.where('projectId').equals(projectId).delete(),
        db.hypotheses.where('projectId').equals(projectId).delete(),
        db.decisions.where('projectId').equals(projectId).delete(),
        db.evidenceDecisionLinks.where('projectId').equals(projectId).delete(),
        db.hypothesisDecisionLinks.where('projectId').equals(projectId).delete(),
        db.assumptions.where('projectId').equals(projectId).delete(),
        db.alternatives.where('projectId').equals(projectId).delete(),
        db.risks.where('projectId').equals(projectId).delete(),
        db.reviews.where('projectId').equals(projectId).delete(),
        db.revisions.where('projectId').equals(projectId).delete(),
      ]);
      await db.projects.delete(projectId);
    },
  );
}
