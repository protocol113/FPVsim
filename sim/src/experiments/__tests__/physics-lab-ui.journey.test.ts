// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AIRCRAFT_PROFILES } from '../../physics/aircraft';
import type { NoteInterpretation } from '../physics-lab';
import { PhysicsLab } from '../physics-lab-ui';
import { PhysicsEvidenceTraceRecorder } from '../physics-evidence-trace';

const params = AIRCRAFT_PROFILES['justin-5'].params;

const plan = (mode: 'run-next-round' | 'collect-evidence-first', summary = 'safe strategy') => ({
  strategyMode: mode,
  strategySummary: summary,
  recommendedNextAction: 'Run one bounded capture.',
  nextRound: ['momentum', 'powertrain', 'rotation', 'battery', 'propwash'].map((familyId) => ({
    familyId, knobId: familyId === 'momentum' ? 'rotor-drag-xy' : familyId === 'powertrain' ? 'rotor-inertia'
      : familyId === 'rotation' ? 'roll-inertia' : familyId === 'battery' ? 'instant-sag' : 'propwash-gain',
    stepMultiplier: 0.25, evidence: [], expectedSignal: 'bounded', abortCondition: 'none',
  })),
  evidenceRequests: mode === 'collect-evidence-first' ? [{
    priority: 'blocking', source: 'telemetry', question: 'What does hover show?',
    request: 'Capture one steady hover.', minimalProtocol: 'Hover for ten seconds, then land.',
    decisionImpact: 'Determines whether another bracket is identifiable.',
  }] : [],
  developmentRecommendations: [], researchRequests: [], crossFamilyCautions: [], decisionNotes: [], confidence: 0.5,
});

const round = (strategy: ReturnType<typeof plan>) => ({
  id: 'physics-campaign-round-1-test', version: 1, kind: 'physics-campaign-round', round: 1,
  aircraftId: 'justin-5', startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
  previousPhysics: params, combinedPreferences: params, acceptedPhysics: params,
  familyJournals: [], finalValidation: {}, strategy,
});

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported(): boolean { return true; }
  state: RecordingState = 'inactive';
  mimeType = 'audio/webm';
  start(): void { this.state = 'recording'; }
  stop(): void { this.state = 'inactive'; this.dispatchEvent(new Event('stop')); }
}

class FakeAudioContext {
  state: AudioContextState = 'running';
  createAnalyser() {
    return { fftSize: 1024, getByteTimeDomainData: (values: Uint8Array) => values.fill(128) };
  }
  createMediaStreamSource() { return { connect: () => undefined, disconnect: () => undefined }; }
  async resume() {}
  async close() {}
}

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

function options() {
  const trace = new PhysicsEvidenceTraceRecorder(1_000, 1).finish();
  return {
    getBaseline: () => structuredClone(params),
    getAircraftId: () => 'justin-5',
    getAircraftModels: () => [{ id: 'justin-5', label: 'Justin 5-inch' }],
    getAircraftBaseline: () => structuredClone(params),
    requestAircraft: () => undefined,
    canStart: () => null,
    isArmed: () => false,
    applyParams: vi.fn(),
    resetFlight: vi.fn(),
    enterControlledEnvironment: vi.fn(),
    restoreControlledEnvironment: vi.fn(),
    beginEvidenceTrace: vi.fn(async () => trace),
    stopEvidenceTrace: vi.fn(),
    onOpen: vi.fn(),
    toast: vi.fn(),
  };
}

beforeEach(() => {
  document.body.replaceChildren();
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ active: true, getTracks: () => [] })) },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('Physics Lab browser journey', () => {
  it('renders strategist text as text and executes the requested evidence capture', async () => {
    const saved: unknown[] = [];
    const hostile = '<img src=x onerror="globalThis.pwned=true"> collect evidence';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/status')) return response({ macWhisper: true, ai: 'apple-foundation-model', strategist: true });
      if (url.endsWith('/recovery')) return response({ recovery: null });
      if (url.endsWith('/latest-round')) return response({ round: round(plan('collect-evidence-first', hostile)) });
      if (url.endsWith('/journal')) { saved.push(JSON.parse(String(init?.body))); return response({ ok: true, file: 'journal.json' }); }
      if (url.endsWith('/plan')) return response({ strategy: plan('run-next-round', 'evidence accepted') });
      return response({ ok: true });
    }));

    const lab = new PhysicsLab(options());
    await vi.waitFor(() => expect(document.querySelector('.lab-interpretation')?.textContent).toContain(hostile));
    expect(document.querySelector('.lab-interpretation img')).toBeNull();

    lab.open();
    (document.querySelector('#lab-campaign') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#physics-lab-hud')?.textContent).toContain('EVIDENCE CAPTURE'));
    lab.recordTelemetry({ hoverThrottle: 0.31 });
    lab.open();
    (document.querySelector('#lab-evidence-finish') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#lab-campaign')?.textContent).toContain('ROUND 2'));
    expect(saved).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'physics-evidence-capture',
        telemetry: expect.objectContaining({
          session: { hoverThrottle: 0.31 },
          synchronizedTrace: expect.objectContaining({ sampleRateHz: 1_000 }),
        }),
      }),
    ]));
  });

  it('runs a cancellable automatic decision and restores the prior family with one undo', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/status')) return response({ macWhisper: true, ai: 'apple-foundation-model', strategist: false });
      if (url.endsWith('/recovery')) return response({ recovery: null });
      if (url.endsWith('/latest-round')) return response({ round: null });
      if (url.endsWith('/journal/delete')) return response({ ok: true });
      if (url.endsWith('/journal')) return response({ ok: true, file: 'journal.json' });
      return response({ ok: true });
    }));
    const lab = new PhysicsLab(options());
    await vi.waitFor(() => expect(document.querySelector('.lab-status')?.textContent).toContain('MacWhisper ready'));
    lab.open();
    (document.querySelector('#lab-campaign') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#physics-lab-hud')?.textContent).toContain('FAMILY 1/5'));

    const stage = (lab as unknown as { stageCampaignDecision(value: NoteInterpretation): void })
      .stageCampaignDecision.bind(lab);
    const interpretation: NoteInterpretation = {
      preference: 'tie', strength: 'slight', confidence: 0.9, summary: 'No difference.',
      observations: [], followUp: '', provider: 'test',
    };
    lab.toggleCandidate();
    lab.open();
    vi.useFakeTimers();
    stage(interpretation);
    expect(document.querySelector('.lab-pending')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.lab-pending')).toBeNull();
    stage(interpretation);
    await vi.advanceTimersByTimeAsync(3_100);
    await Promise.resolve();

    lab.toggleCandidate();
    lab.open();
    stage({ ...interpretation, preference: 'A', summary: 'A is slightly better.' });
    await vi.advanceTimersByTimeAsync(3_100);
    await Promise.resolve();
    expect(document.querySelector('#physics-lab-hud')?.textContent).toContain('FAMILY 2/5');

    await lab.undoLastDecision();
    expect(document.querySelector('#physics-lab-hud')?.textContent).toContain('FAMILY 1/5');
  });
});
