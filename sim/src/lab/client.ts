import type { PhysicsParams } from '../physics/params';
import type { LabEngineCheckpoint, LabRoundJournal, LabRoundPlan } from './engine';
import type { LabDevSuggestion } from './plan-validate';

/** Thin typed client for the dev-server lab bridge (/__lab/*). */

export interface LabStatus {
  transcriber: 'macwhisper' | null;
  audioConversion: boolean;
  strategist: 'claude' | 'codex' | null;
  strategistModel: string | null;
  storageDir: string;
}

export interface LabAcceptedEntry {
  round: number;
  updatedAt: string;
  source: 'composite' | 'baseline';
  params: PhysicsParams;
}

export interface LabPlanMeta {
  provider: string;
  model: string;
  generatedAt: string;
}

export interface LabPilotAnswer {
  at: string;
  round: number;
  question: string;
  answer: string;
}

export interface LabServerState {
  accepted: Record<string, LabAcceptedEntry>;
  pilotAnswers: LabPilotAnswer[];
  nextPlan: LabRoundPlan | null;
  nextPlanMeta: LabPlanMeta | null;
  checkpoint: LabEngineCheckpoint | null;
  lastCompletedRound: number;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `${path} failed (${response.status})`);
  return payload;
}

const post = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const labApi = {
  status: (): Promise<LabStatus> => request('/__lab/status'),
  state: (): Promise<LabServerState> => request('/__lab/state'),
  saveCheckpoint: (checkpoint: LabEngineCheckpoint | null): Promise<void> =>
    request('/__lab/checkpoint', post({ checkpoint })),
  revertAccepted: (modelId: string): Promise<{ accepted: Record<string, LabAcceptedEntry> }> =>
    request('/__lab/accepted/revert', post({ modelId })),
  submitAnswer: (round: number, question: string, answer: string): Promise<{ pilotAnswers: LabPilotAnswer[] }> =>
    request('/__lab/answer', post({ round, question, answer })),
  saveJournal: (journal: LabRoundJournal): Promise<{ file: string }> =>
    request('/__lab/journal', post(journal)),
  requestPlan: (modelIds: string[], round: number): Promise<{
    plan: LabRoundPlan; meta: LabPlanMeta; devSuggestions: LabDevSuggestion[];
  }> => request('/__lab/plan', post({ modelIds, round })),
  transcribe: async (blob: Blob): Promise<string> => {
    const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    const result = await request<{ transcript: string }>(`/__lab/transcribe?ext=${ext}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob,
    });
    return result.transcript;
  },
};
