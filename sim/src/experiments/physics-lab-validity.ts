import type { CandidateLabel, ExperimentProtocolOptions } from './physics-lab';

export const EVIDENCE_WASH_IN_MS = 1_500;

export interface AcceptedEvidenceMetric {
  candidate: CandidateLabel;
  switchSequence: number;
  acceptedAtMs: number;
  washInElapsedMs: number;
  metric: unknown;
}

export interface MatchedEvidencePair {
  key: string;
  A: AcceptedEvidenceMetric;
  B: AcceptedEvidenceMetric;
}

/** Deterministic AB/BA allocation with one concealed sham family per campaign. */
export function campaignProtocol(round: number, familyIndex: number): ExperimentProtocolOptions {
  const normalizedRound = Math.max(1, Math.floor(round));
  const normalizedFamily = Math.max(0, Math.min(4, Math.floor(familyIndex)));
  return {
    mode: 'evidence',
    washInMs: EVIDENCE_WASH_IN_MS,
    shamFirst: normalizedFamily === (normalizedRound - 1) % 5,
    startingCandidate: (normalizedRound + normalizedFamily) % 2 === 0 ? 'A' : 'B',
  };
}

function matchKey(metric: unknown): string | null {
  if (!metric || typeof metric !== 'object') return null;
  const value = metric as Record<string, unknown>;
  if (typeof value.sectorId === 'string') return `sector:${value.sectorId}`;
  if (typeof value.maneuverId === 'string') return `maneuver:${value.maneuverId}`;
  return null;
}

export class EvidenceWindowTracker {
  private candidate: CandidateLabel | null = null;
  private switchedAtMs = 0;
  private sequence = 0;
  private readonly accepted: AcceptedEvidenceMetric[] = [];

  constructor(readonly washInMs = EVIDENCE_WASH_IN_MS) {}

  switchTo(candidate: CandidateLabel, atMs: number): void {
    this.candidate = candidate;
    this.switchedAtMs = atMs;
    this.sequence += 1;
  }

  remainingWashInMs(atMs: number): number {
    if (!this.candidate) return this.washInMs;
    return Math.max(0, this.washInMs - (atMs - this.switchedAtMs));
  }

  record(metric: unknown, atMs: number): AcceptedEvidenceMetric | null {
    if (!this.candidate || this.remainingWashInMs(atMs) > 0) return null;
    const accepted = {
      candidate: this.candidate,
      switchSequence: this.sequence,
      acceptedAtMs: atMs,
      washInElapsedMs: atMs - this.switchedAtMs,
      metric: structuredClone(metric),
    };
    this.accepted.push(accepted);
    return structuredClone(accepted);
  }

  metrics(): AcceptedEvidenceMetric[] {
    return structuredClone(this.accepted);
  }

  matchedPairs(): MatchedEvidencePair[] {
    const queues: Record<CandidateLabel, Map<string, AcceptedEvidenceMetric[]>> = {
      A: new Map(), B: new Map(),
    };
    for (const item of this.accepted) {
      const key = matchKey(item.metric);
      if (!key) continue;
      const queue = queues[item.candidate].get(key) ?? [];
      queue.push(item);
      queues[item.candidate].set(key, queue);
    }
    const result: MatchedEvidencePair[] = [];
    for (const [key, a] of queues.A) {
      const b = queues.B.get(key) ?? [];
      const count = Math.min(a.length, b.length);
      for (let i = 0; i < count; i += 1) result.push({ key, A: a[i], B: b[i] });
    }
    return structuredClone(result);
  }
}
