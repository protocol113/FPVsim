import type { PhysicsParams } from '../physics/params';
import {
  EXPERIMENT_FAMILIES, PhysicsExperimentEngine, parsePhysicsLabVoiceCommand, projectExperimentParams,
  type CandidateLabel, type ExperimentFamilyId, type ExperimentPreference,
  type ExperimentProtocolMode, type ExperimentRoundPlan, type NoteInterpretation,
  type PhysicsExperimentCheckpoint, type PhysicsExperimentJournal, type PreferenceStrength,
} from './physics-lab';
import { activityList, interpretationCard, strategyCard } from './physics-lab-dom';
import { campaignProtocol, EvidenceWindowTracker } from './physics-lab-validity';
import {
  encodePhysicsEvidenceTrace, type PhysicsEvidenceTrace,
} from './physics-evidence-trace';

interface PhysicsLabOptions {
  getBaseline: () => PhysicsParams;
  getAircraftId: () => string;
  getAircraftModels: () => ReadonlyArray<{ id: string; label: string }>;
  getAircraftBaseline: (id: string) => PhysicsParams;
  requestAircraft: (id: string, preserveFlight: boolean) => void;
  canStart: () => string | null;
  isArmed: () => boolean;
  applyParams: (params: PhysicsParams, changed: string[]) => void;
  resetFlight: () => void;
  enterControlledEnvironment: (family: ExperimentFamilyId) => void;
  restoreControlledEnvironment: () => void;
  beginEvidenceTrace: (durationMs: number) => Promise<PhysicsEvidenceTrace>;
  stopEvidenceTrace: () => void;
  onOpen: () => void;
  toast: (message: string, durationMs?: number) => void;
}

interface ExperimentStatus {
  macWhisper: boolean;
  macWhisperPath: string | null;
  ai: string;
  strategist?: boolean;
  strategistModel?: string;
}

interface PhysicsStrategy {
  strategyMode?: 'run-next-round' | 'collect-evidence-first';
  strategySummary: string;
  roundAssessment?: {
    strongestFinding: string;
    biggestUncertainty: string;
    convergenceStatus: 'learning' | 'validation-needed' | 'plateaued' | 'model-gap-suspected';
  };
  recommendedNextAction?: string;
  hypothesisUpdates?: Array<{
    claim: string;
    status: 'new' | 'supported' | 'provisionally-supported' | 'corroborated' | 'weakened' | 'falsified' | 'unresolved' | 'not-tested';
    evidence: string;
    confidenceChange: 'raised' | 'lowered' | 'unchanged' | 'new';
    nextDiscriminator: string;
  }>;
  nextRound: Array<ExperimentRoundPlan & { familyId: ExperimentFamilyId; evidence: string[]; expectedSignal: string; abortCondition: string }>;
  evidenceRequests?: Array<{
    priority: 'blocking' | 'high' | 'useful';
    source: 'pilot' | 'telemetry' | 'real-flight-log' | 'instrumentation';
    question: string;
    request: string;
    minimalProtocol: string;
    decisionImpact: string;
  }>;
  developmentRecommendations?: Array<{
    category: 'instrumentation' | 'physics-model' | 'experiment-design' | 'validation' | 'data-pipeline';
    proposal: string;
    rationale: string;
    cheapestValidation: string;
    expectedValue: string;
    confidence: number;
  }>;
  researchRequests?: Array<{
    question: string;
    whyNow: string;
    boundedScope: string;
    decisionSupported: string;
  }>;
  crossFamilyCautions: string[];
  decisionNotes: string[];
  confidence: number;
}

type EvidenceRequest = NonNullable<PhysicsStrategy['evidenceRequests']>[number];

interface ExperimentActivityEvent {
  at: string;
  type: 'switch' | 'note' | 'ai-proposal' | 'decision' | 'undo' | 'persistence' | 'evidence';
  message: string;
}

interface EvidenceCapture {
  id: string;
  sourceRoundId: string;
  startedAt: string;
  request: EvidenceRequest;
  telemetry: Record<string, unknown>;
}

interface EvidenceCaptureJournal {
  id: string;
  version: 1;
  kind: 'physics-evidence-capture';
  sourceRoundId: string;
  startedAt: string;
  completedAt: string;
  aircraftId: string;
  physics: PhysicsParams;
  request: EvidenceRequest;
  transcript: string;
  telemetry: Record<string, unknown>;
  activity: ExperimentActivityEvent[];
}

interface CampaignRoundJournal {
  id: string;
  version: 1;
  kind: 'physics-campaign-round';
  round: number;
  aircraftId: string;
  startedAt: string;
  completedAt: string;
  previousPhysics: PhysicsParams;
  projectionReferencePhysics?: PhysicsParams;
  combinedPreferences: PhysicsParams;
  acceptedPhysics: PhysicsParams;
  familyJournals: PhysicsExperimentJournal[];
  finalValidation: {
    preference: ExperimentPreference;
    strength: PreferenceStrength;
    transcript: string;
    candidateNotes: Record<CandidateLabel, string>;
    comparisonTranscript: string;
    interpretation: NoteInterpretation;
    telemetry: Partial<Record<CandidateLabel, unknown>>;
  };
  strategy: PhysicsStrategy | null;
  protocolMode?: ExperimentProtocolMode;
  activity?: ExperimentActivityEvent[];
}

interface CampaignRecovery {
  id: string;
  version: 1;
  kind: 'physics-campaign-recovery';
  round: number;
  aircraftId: string;
  startedAt: string;
  checkpointedAt: string;
  previousPhysics: PhysicsParams;
  projectionReferencePhysics?: PhysicsParams;
  combinedPreferences: PhysicsParams;
  familyJournals: PhysicsExperimentJournal[];
  completedFamilyCount?: number;
  validationPending?: boolean;
  nextStep: 'family' | 'composite-validation';
  protocolMode?: ExperimentProtocolMode;
  activity?: ExperimentActivityEvent[];
  activeFamily?: {
    familyId: ExperimentFamilyId;
    engine: PhysicsExperimentCheckpoint;
  };
}

interface DecisionUndoState {
  engine: PhysicsExperimentEngine;
  checkpoint: PhysicsExperimentCheckpoint;
  campaignFamilyIndex: number;
  campaignComposite: PhysicsParams | null;
  familyJournals: PhysicsExperimentJournal[];
  validationActive: boolean;
  activeCandidate: CandidateLabel | null;
  flown: CandidateLabel[];
  telemetry: Partial<Record<CandidateLabel, unknown>>;
  transcript: string;
  candidateNotes: Record<CandidateLabel, string>;
  comparisonTranscript: string;
  interpretation: NoteInterpretation | null;
  latestRound: CampaignRoundJournal | null;
  nextStrategy: PhysicsStrategy | null;
  acceptedBaseline: PhysicsParams | null;
  activity: ExperimentActivityEvent[];
  completedRoundId?: string;
}

const labelPreference = (value: NoteInterpretation['preference']): string => {
  if (value === 'A' || value === 'B') return `prefers ${value}`;
  if (value === 'tie') return 'no meaningful difference';
  if (value === 'neither') return 'neither candidate works';
  return 'preference unclear';
};

function normalizeInterpretation(value: unknown, provider: string): NoteInterpretation {
  const candidate = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const allowed = ['A', 'B', 'tie', 'neither', 'unclear'];
  const preference = allowed.includes(String(candidate.preference))
    ? candidate.preference as NoteInterpretation['preference'] : 'unclear';
  return {
    preference,
    strength: candidate.strength === 'strong' || candidate.strength === 'slight'
      ? candidate.strength : 'unclear',
    confidence: Math.max(0, Math.min(1, Number(candidate.confidence) / 100 || 0)),
    summary: typeof candidate.summary === 'string' ? candidate.summary.slice(0, 600) : 'Interpretation unavailable.',
    observations: Array.isArray(candidate.observations)
      ? candidate.observations.filter((item): item is string => typeof item === 'string').slice(0, 8) : [],
    followUp: typeof candidate.followUp === 'string' ? candidate.followUp.slice(0, 400) : '',
    provider,
  };
}

export class PhysicsLab {
  private static readonly AUTO_ACCEPT_CONFIDENCE = 0.65;
  private static readonly AUTO_ACCEPT_DELAY_MS = 3_000;
  private static readonly ROUND_UNDO_WINDOW_MS = 20_000;
  private readonly options: PhysicsLabOptions;
  private readonly toggle: HTMLButtonElement;
  private readonly hud: HTMLButtonElement;
  private readonly panel: HTMLDivElement;
  private engine: PhysicsExperimentEngine | null = null;
  private flown = new Set<CandidateLabel>();
  private activeCandidate: CandidateLabel | null = null;
  private telemetry: Partial<Record<CandidateLabel, unknown>> = {};
  private interpretation: NoteInterpretation | null = null;
  private transcript = '';
  private candidateNotes: Record<CandidateLabel, string> = { A: '', B: '' };
  private comparisonTranscript = '';
  private recorder: MediaRecorder | null = null;
  private recordingStream: MediaStream | null = null;
  private captureMode: 'candidate' | 'comparison' | null = null;
  private status: ExperimentStatus | null = null;
  private campaignActive = false;
  private campaignFamilyIndex = 0;
  private awaitingVerdict = false;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private audioSource: MediaStreamAudioSourceNode | null = null;
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private campaignRound = 0;
  private campaignStartedAt = '';
  private campaignBaseline: PhysicsParams | null = null;
  private campaignComposite: PhysicsParams | null = null;
  private acceptedBaseline: PhysicsParams | null = null;
  private familyJournals: PhysicsExperimentJournal[] = [];
  private validationActive = false;
  private nextStrategy: PhysicsStrategy | null = null;
  private recovery: CampaignRecovery | null = null;
  private latestRound: CampaignRoundJournal | null = null;
  private projectionReferencePhysics: PhysicsParams | null = null;
  private pendingAircraftId: string | null = null;
  private hudPromptVisible = false;
  private hudPromptTimer: ReturnType<typeof setTimeout> | null = null;
  private protocolMode: ExperimentProtocolMode = 'evidence';
  private evidenceTracker = new EvidenceWindowTracker(0);
  private washInTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingDecision: { interpretation: NoteInterpretation; timer: ReturnType<typeof setTimeout>; commitsAt: number } | null = null;
  private undoState: DecisionUndoState | null = null;
  private recoveryConsumeTimer: ReturnType<typeof setTimeout> | null = null;
  private activity: ExperimentActivityEvent[] = [];
  private evidenceCapture: EvidenceCapture | null = null;
  private evidenceTracePromise: Promise<PhysicsEvidenceTrace> | null = null;
  private focusBeforeOpen: HTMLElement | null = null;

  constructor(options: PhysicsLabOptions) {
    this.options = options;
    this.toggle = document.createElement('button');
    this.toggle.id = 'physics-lab-toggle';
    this.toggle.type = 'button';
    this.toggle.textContent = 'PHYSICS LAB';
    this.toggle.addEventListener('click', () => this.open());

    this.hud = document.createElement('button');
    this.hud.id = 'physics-lab-hud';
    this.hud.type = 'button';
    this.hud.addEventListener('click', () => this.open());

    this.panel = document.createElement('div');
    this.panel.id = 'physics-lab-panel';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Blind physics experiment');
    this.panel.setAttribute('aria-modal', 'true');
    this.panel.setAttribute('aria-hidden', 'true');
    this.panel.tabIndex = -1;
    document.addEventListener('keydown', (event) => this.handleDialogKeydown(event));
    document.body.append(this.toggle, this.hud, this.panel);
    this.render();
    void this.loadStatus();
  }

  private addActivity(type: ExperimentActivityEvent['type'], message: string): void {
    this.activity = [...this.activity, { at: new Date().toISOString(), type, message }].slice(-40);
    this.renderHud();
  }

  private handleDialogKeydown(event: KeyboardEvent): void {
    if (!this.panel.classList.contains('open')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.pendingDecision) this.cancelPendingDecision();
      else this.close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...this.panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )].filter((element) => element.offsetParent !== null || element === document.activeElement);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  }

  private async loadStatus(): Promise<void> {
    try {
      const [statusResponse, recoveryResponse, roundResponse] = await Promise.all([
        fetch('/__experiment/status'), fetch('/__experiment/recovery'), fetch('/__experiment/latest-round'),
      ]);
      if (!statusResponse.ok) throw new Error('experiment bridge unavailable');
      this.status = await statusResponse.json() as ExperimentStatus;
      if (recoveryResponse.ok) {
        const result = await recoveryResponse.json() as { recovery?: CampaignRecovery | null };
        this.recovery = result.recovery?.kind === 'physics-campaign-recovery' ? result.recovery : null;
        if (this.recovery?.protocolMode) this.protocolMode = this.recovery.protocolMode;
        if (this.recovery?.activity) this.activity = structuredClone(this.recovery.activity);
      }
      if (roundResponse.ok) {
        const result = await roundResponse.json() as { round?: CampaignRoundJournal | null };
        this.latestRound = result.round?.kind === 'physics-campaign-round' ? result.round : null;
        if (this.latestRound) {
          this.campaignRound = Math.max(this.campaignRound, this.latestRound.round);
          this.acceptedBaseline = structuredClone(this.latestRound.acceptedPhysics);
          this.nextStrategy = this.latestRound.strategy ? structuredClone(this.latestRound.strategy) : null;
          this.projectionReferencePhysics = structuredClone(
            this.latestRound.projectionReferencePhysics ?? this.latestRound.previousPhysics,
          );
        }
      }
    } catch {
      this.status = { macWhisper: false, macWhisperPath: null, ai: 'unavailable' };
    }
    this.render();
  }

  private async resumeRecovery(): Promise<void> {
    const recovery = this.recovery;
    if (!recovery) return;
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    if (recovery.aircraftId !== this.options.getAircraftId()) {
      this.options.toast(`select aircraft ${recovery.aircraftId} before resuming this physics round`, 7000);
      return;
    }
    try {
      await this.ensureRecordingStream();
    } catch (error) {
      this.options.toast(`microphone unavailable: ${error instanceof Error ? error.message : String(error)}`, 6000);
      return;
    }
    const completed = Math.min(EXPERIMENT_FAMILIES.length, recovery.completedFamilyCount ?? recovery.familyJournals.length);
    this.campaignActive = true;
    this.campaignRound = recovery.round;
    this.campaignStartedAt = recovery.startedAt;
    this.campaignBaseline = structuredClone(recovery.previousPhysics);
    this.projectionReferencePhysics = structuredClone(
      recovery.projectionReferencePhysics ?? this.projectionReferencePhysics ?? recovery.previousPhysics,
    );
    this.campaignComposite = structuredClone(recovery.combinedPreferences);
    this.familyJournals = structuredClone(recovery.familyJournals);
    this.protocolMode = recovery.protocolMode ?? 'evidence';
    this.activity = structuredClone(recovery.activity ?? []);
    this.campaignFamilyIndex = completed;
    this.validationActive = completed >= EXPERIMENT_FAMILIES.length || recovery.nextStep === 'composite-validation';
    const family = this.validationActive ? 'propwash' : EXPERIMENT_FAMILIES[completed].id;
    this.beginFamily(family, recovery.activeFamily?.familyId === family ? recovery.activeFamily.engine : undefined);
    this.validationActive = completed >= EXPERIMENT_FAMILIES.length || recovery.nextStep === 'composite-validation';
    this.render();
    this.startCurrentPair(false);
    this.options.toast(
      this.validationActive
        ? 'progress restored · final validation 6/6 · A is all five selected physics combined'
        : `progress restored · starting family ${completed + 1}/5`,
      8000,
    );
  }

  open(): void {
    this.options.onOpen();
    this.focusBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.panel.classList.add('open');
    this.panel.setAttribute('aria-hidden', 'false');
    if (this.captureMode === 'candidate' && this.recorder?.state === 'recording') {
      this.stopVad();
      this.recorder.stop();
    }
    this.render();
    queueMicrotask(() => (this.panel.querySelector<HTMLElement>('#lab-close, button, select, textarea') ?? this.panel).focus());
  }

  close(): void {
    this.panel.classList.remove('open');
    this.panel.setAttribute('aria-hidden', 'true');
    if (this.engine && this.activeCandidate) void this.beginCandidateCapture();
    this.focusBeforeOpen?.focus();
    this.focusBeforeOpen = null;
  }

  recordTelemetry(summary: unknown): void {
    if (this.evidenceCapture) {
      this.evidenceCapture.telemetry.session = structuredClone(summary);
      this.addActivity('evidence', 'telemetry capture updated');
      return;
    }
    if (!this.engine || !this.activeCandidate) return;
    const existing = this.telemetry[this.activeCandidate];
    this.telemetry[this.activeCandidate] = existing && typeof existing === 'object'
      ? { ...structuredClone(existing), session: structuredClone(summary) }
      : { session: structuredClone(summary), raceSectors: [] };
    this.renderHud();
  }

  recordRaceMetric(metric: unknown): void {
    if (this.evidenceCapture) {
      const metrics = Array.isArray(this.evidenceCapture.telemetry.raceSectors)
        ? this.evidenceCapture.telemetry.raceSectors as unknown[] : [];
      this.evidenceCapture.telemetry.raceSectors = [...metrics, structuredClone(metric)].slice(-100);
      return;
    }
    if (!this.engine || !this.activeCandidate) return;
    const accepted = this.evidenceTracker.record(metric, performance.now());
    if (this.protocolMode === 'evidence' && !accepted) {
      const existing = this.telemetry[this.activeCandidate];
      const envelope = existing && typeof existing === 'object'
        ? structuredClone(existing) as { excludedTransitionMetrics?: number }
        : {};
      envelope.excludedTransitionMetrics = (envelope.excludedTransitionMetrics ?? 0) + 1;
      this.telemetry[this.activeCandidate] = envelope;
      return;
    }
    const existing = this.telemetry[this.activeCandidate];
    const envelope: { raceSectors?: unknown[]; matchedEvidence?: unknown[]; session?: unknown } = existing && typeof existing === 'object'
      ? structuredClone(existing) as { raceSectors?: unknown[]; matchedEvidence?: unknown[] }
      : { session: existing, raceSectors: [] };
    envelope.raceSectors = [...(envelope.raceSectors ?? []), structuredClone(accepted?.metric ?? metric)].slice(-100);
    envelope.matchedEvidence = this.evidenceTracker.matchedPairs();
    this.telemetry[this.activeCandidate] = envelope;
  }

  private beginFamily(family: ExperimentFamilyId, checkpoint?: PhysicsExperimentCheckpoint): void {
    const baseline = this.campaignActive
      ? (this.campaignComposite ?? this.campaignBaseline ?? this.options.getBaseline())
      : (this.acceptedBaseline ?? this.options.getBaseline());
    this.projectionReferencePhysics ??= structuredClone(baseline);
    const plan = this.nextStrategy?.nextRound.find((candidate) => candidate.familyId === family);
    const protocol = this.protocolMode === 'evidence'
      ? (this.campaignActive
        ? campaignProtocol(this.campaignRound, this.campaignFamilyIndex)
        : { mode: 'evidence' as const, washInMs: 1_500, shamFirst: false })
      : { mode: 'feel' as const, washInMs: 0, shamFirst: false };
    this.engine = new PhysicsExperimentEngine(
      family, this.options.getAircraftId(), checkpoint?.journal.baseline ?? baseline, Date.now(), plan, protocol,
    );
    if (checkpoint) this.engine.restore(checkpoint);
    this.evidenceTracker = new EvidenceWindowTracker(this.engine.journal.protocol.washInMs);
    this.options.enterControlledEnvironment(family);
    this.flown.clear();
    this.activeCandidate = null;
    this.telemetry = {};
    this.interpretation = null;
    this.transcript = '';
    this.candidateNotes = { A: '', B: '' };
    this.comparisonTranscript = '';
    this.awaitingVerdict = false;
  }

  private startCurrentPair(preserveFlight = false): void {
    if (!this.engine) return;
    const label = this.validationActive
      ? campaignProtocol(this.campaignRound, 4).startingCandidate!
      : this.engine.currentPair.recommendedStart;
    this.fly(label, true, preserveFlight);
  }

  private start(): void {
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    const family = (this.panel.querySelector('#lab-family') as HTMLSelectElement).value as ExperimentFamilyId;
    this.protocolMode = (this.panel.querySelector('#lab-protocol') as HTMLSelectElement | null)?.value === 'feel'
      ? 'feel' : 'evidence';
    this.campaignActive = false;
    this.projectionReferencePhysics = null;
    this.beginFamily(family);
    this.render();
    this.options.toast(
      `blind experiment ready · ${this.protocolMode} protocol · damage off · ${family === 'battery' ? 'fresh realistic battery' : 'infinite battery'}`,
      5000,
    );
  }

  private async startCampaign(): Promise<void> {
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    if (this.nextStrategy?.strategyMode === 'collect-evidence-first') {
      await this.beginEvidenceCapture();
      return;
    }
    if (!this.status?.macWhisper || this.status.ai !== 'apple-foundation-model') {
      this.options.toast('hands-free campaign requires MacWhisper and the on-device note AI', 6000);
      return;
    }
    try {
      await this.ensureRecordingStream();
    } catch (error) {
      this.options.toast(`microphone unavailable: ${error instanceof Error ? error.message : String(error)}`, 6000);
      return;
    }
    this.campaignActive = true;
    this.protocolMode = (this.panel.querySelector('#lab-protocol') as HTMLSelectElement | null)?.value === 'feel'
      ? 'feel' : 'evidence';
    this.campaignRound += 1;
    this.campaignFamilyIndex = 0;
    this.campaignStartedAt = new Date().toISOString();
    this.campaignBaseline = structuredClone(this.acceptedBaseline ?? this.options.getBaseline());
    this.projectionReferencePhysics ??= structuredClone(this.campaignBaseline);
    this.campaignComposite = structuredClone(this.campaignBaseline);
    this.familyJournals = [];
    this.validationActive = false;
    if (!(await this.persistRecovery())) {
      this.campaignActive = false;
      this.options.toast('campaign not started · recovery checkpoint could not be saved', 8000);
      return;
    }
    this.beginFamily(EXPERIMENT_FAMILIES[0].id);
    this.render();
    this.startCurrentPair(false);
    this.options.toast(`hands-free round ${this.campaignRound} started · ${this.protocolMode} protocol · family 1 of 5`, 5000);
  }

  private async beginEvidenceCapture(): Promise<void> {
    if (!this.latestRound || !this.nextStrategy) return;
    const request = this.nextStrategy.evidenceRequests?.find((item) => item.priority === 'blocking')
      ?? this.nextStrategy.evidenceRequests?.[0];
    if (!request) {
      this.options.toast('strategist did not provide an executable evidence request', 7000);
      return;
    }
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    const startedAt = new Date().toISOString();
    this.evidenceCapture = {
      id: `physics-evidence-capture-${startedAt.replace(/[:.]/g, '-')}`,
      sourceRoundId: this.latestRound.id,
      startedAt,
      request: structuredClone(request),
      telemetry: {},
    };
    this.evidenceTracePromise = this.options.beginEvidenceTrace(10_000);
    this.transcript = '';
    this.comparisonTranscript = '';
    this.options.applyParams(this.acceptedBaseline ?? this.options.getBaseline(), ['strategist evidence baseline']);
    this.options.enterControlledEnvironment(request.request.toLowerCase().includes('battery') ? 'battery' : 'momentum');
    this.options.resetFlight();
    this.addActivity('evidence', `requested capture started · ${request.request}`);
    this.close();
    this.renderHud();
    this.options.toast(`evidence capture started · ${request.minimalProtocol}`, 9000);
  }

  private async finishEvidenceCapture(): Promise<void> {
    const capture = this.evidenceCapture;
    const sourceRound = this.latestRound;
    if (!capture || !sourceRound) return;
    if (this.recorder?.state === 'recording') {
      this.options.toast('stop and transcribe the current voice note before finishing evidence', 6000);
      return;
    }
    const notes = this.panel.querySelector<HTMLTextAreaElement>('#lab-notes');
    if (notes) this.transcript = notes.value.trim();
    this.options.stopEvidenceTrace();
    if (this.evidenceTracePromise) {
      try {
        const trace = await this.evidenceTracePromise;
        capture.telemetry.synchronizedTrace = encodePhysicsEvidenceTrace(trace);
        this.addActivity('evidence', `${trace.sampleCount} synchronized samples captured at ${trace.sampleRateHz} Hz`);
      } catch (error) {
        capture.telemetry.traceError = error instanceof Error ? error.message : String(error);
        this.addActivity('evidence', 'synchronized trace unavailable');
      }
      this.evidenceTracePromise = null;
    }
    const journal: EvidenceCaptureJournal = {
      id: capture.id,
      version: 1,
      kind: 'physics-evidence-capture',
      sourceRoundId: capture.sourceRoundId,
      startedAt: capture.startedAt,
      completedAt: new Date().toISOString(),
      aircraftId: this.options.getAircraftId(),
      physics: structuredClone(this.acceptedBaseline ?? this.options.getBaseline()),
      request: structuredClone(capture.request),
      transcript: this.transcript,
      telemetry: structuredClone(capture.telemetry),
      activity: structuredClone(this.activity),
    };
    if (!(await this.persist(journal))) return;
    this.addActivity('evidence', 'requested capture saved · strategist re-analysis started');
    const { strategy: _previousStrategy, ...roundEvidence } = sourceRound;
    const strategy = await this.requestStrategy(roundEvidence, journal);
    if (strategy) {
      this.nextStrategy = structuredClone(strategy);
      this.latestRound = { ...sourceRound, strategy: structuredClone(strategy) };
    }
    this.evidenceCapture = null;
    this.options.restoreControlledEnvironment();
    this.options.resetFlight();
    this.transcript = '';
    this.comparisonTranscript = '';
    this.render();
    this.options.toast(strategy
      ? (strategy.strategyMode === 'collect-evidence-first'
        ? 'evidence analyzed · strategist still needs a specific input'
        : 'evidence analyzed · next controlled round is ready')
      : 'evidence saved · strategist re-analysis was unavailable', 9000);
  }

  private fly(label: CandidateLabel, allowInFlightReset = false, preserveFlight = false): void {
    if (!this.engine) return;
    const wasArmed = this.options.isArmed();
    if (wasArmed && !allowInFlightReset) {
      this.options.toast('disarm before switching a blind physics candidate', 5000);
      return;
    }
    const closingCandidateCapture = this.captureMode === 'candidate'
      && this.activeCandidate !== null
      && this.activeCandidate !== label
      && this.recorder?.state === 'recording';
    if (closingCandidateCapture) {
      this.stopVad();
      this.recorder?.stop();
    }
    const pair = this.engine.currentPair;
    const sourceParams = this.validationActive
      ? (label === 'A' ? this.campaignComposite : this.campaignBaseline)
      : pair.candidates[label].params;
    if (!sourceParams) return;
    const activeAircraftId = this.options.getAircraftId();
    const params = this.projectionReferencePhysics && activeAircraftId !== this.engine.journal.aircraftId
      ? projectExperimentParams(
        this.projectionReferencePhysics, sourceParams, this.options.getAircraftBaseline(activeAircraftId),
      )
      : sourceParams;
    this.activeCandidate = label;
    this.flown.add(label);
    this.evidenceTracker.switchTo(label, performance.now());
    if (this.washInTimer) clearTimeout(this.washInTimer);
    const washInMs = this.evidenceTracker.remainingWashInMs(performance.now());
    if (washInMs > 0) {
      this.washInTimer = setTimeout(() => {
        this.washInTimer = null;
        this.renderHud();
      }, washInMs + 20);
    }
    this.options.applyParams(params, [this.validationActive ? `composite validation ${label}` : `blind candidate ${label}`]);
    if (!preserveFlight) this.options.resetFlight();
    this.close();
    this.showHudPrompt();
    this.addActivity('switch', `candidate ${label} loaded on ${activeAircraftId}${preserveFlight ? ' with flight state preserved' : ' from matched reset'}`);
    this.options.toast(
      `${this.validationActive ? 'round validation' : `blind round ${pair.round}`} · candidate ${label} ${preserveFlight ? 'live · flight state preserved' : `loaded · ${wasArmed ? 'in-flight ' : ''}reset complete`}`,
      5000,
    );
    if (!closingCandidateCapture) {
      void this.beginCandidateCapture();
    }
  }

  toggleCandidate(): void {
    if (!this.engine) {
      this.options.toast('start a Physics Lab session before using the A/B toggle', 4000);
      return;
    }
    this.fly(this.activeCandidate === 'A' ? 'B' : 'A', true, true);
  }

  cycleAircraft(): void {
    if (!this.engine) {
      this.options.toast('start a Physics Lab session before cycling aircraft', 4000);
      return;
    }
    const models = this.options.getAircraftModels();
    if (models.length < 2 || this.pendingAircraftId) return;
    if (this.captureMode === 'candidate' && this.recorder?.state === 'recording') {
      this.stopVad();
      this.recorder.stop();
    }
    const current = models.findIndex((model) => model.id === this.options.getAircraftId());
    const next = models[(Math.max(0, current) + 1) % models.length];
    this.pendingAircraftId = next.id;
    this.options.requestAircraft(next.id, true);
    this.options.toast(`switching live to ${next.label} · position and momentum preserved`, 5000);
  }

  aircraftApplied(id: string): void {
    if (!this.engine || this.pendingAircraftId !== id) return;
    this.pendingAircraftId = null;
    if (this.activeCandidate) this.fly(this.activeCandidate, true, true);
    else this.render();
  }

  private async ensureRecordingStream(): Promise<MediaStream> {
    if (this.recordingStream?.active) return this.recordingStream;
    this.recordingStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return this.recordingStream;
  }

  private stopVad(): void {
    if (this.vadTimer) clearInterval(this.vadTimer);
    this.vadTimer = null;
    this.audioSource?.disconnect();
    this.audioSource = null;
    this.analyser = null;
  }

  private releaseAudio(): void {
    this.stopVad();
    this.recordingStream?.getTracks().forEach((track) => track.stop());
    this.recordingStream = null;
    if (this.audioContext) void this.audioContext.close();
    this.audioContext = null;
  }

  private createRecorder(
    stream: MediaStream,
    mode: 'candidate' | 'comparison',
    candidate: CandidateLabel | null,
    aircraftId: string | null,
  ): MediaRecorder {
    const preferred = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm']
      .find((type) => MediaRecorder.isTypeSupported(type));
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined);
    this.recorder = recorder;
    this.captureMode = mode;
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    recorder.addEventListener('stop', () => {
      void this.transcribeRecording(recorder, chunks, candidate, aircraftId, mode);
    }, { once: true });
    return recorder;
  }

  private async beginCandidateCapture(): Promise<void> {
    if (!this.engine || !this.status?.macWhisper || !this.activeCandidate || this.pendingAircraftId
      || this.panel.classList.contains('open') || this.recorder) return;
    try {
      const stream = await this.ensureRecordingStream();
      this.audioContext ??= new AudioContext();
      if (this.audioContext.state === 'suspended') await this.audioContext.resume();
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 1024;
      this.audioSource = this.audioContext.createMediaStreamSource(stream);
      this.audioSource.connect(this.analyser);
      const recorder = this.createRecorder(
        stream, 'candidate', this.activeCandidate, this.options.getAircraftId(),
      );
      recorder.start(250);
      this.awaitingVerdict = true;
      this.renderHud();

      const samples = new Uint8Array(this.analyser.fftSize);
      let speechStarted = false;
      let silenceSince = 0;
      this.vadTimer = setInterval(() => {
        if (!this.analyser || recorder.state !== 'recording') return;
        this.analyser.getByteTimeDomainData(samples);
        let energy = 0;
        for (const sample of samples) {
          const centered = (sample - 128) / 128;
          energy += centered * centered;
        }
        const rms = Math.sqrt(energy / samples.length);
        const now = performance.now();
        if (rms >= 0.035) {
          speechStarted = true;
          silenceSince = 0;
        } else if (speechStarted && rms < 0.022) {
          silenceSince ||= now;
          if (now - silenceSince >= 1500) {
            this.stopVad();
            recorder.stop();
          }
        } else {
          silenceSince = 0;
        }
      }, 100);
    } catch (error) {
      this.awaitingVerdict = false;
      this.options.toast(`flight-note recording failed: ${error instanceof Error ? error.message : String(error)}`, 7000);
    }
  }

  private async toggleRecording(): Promise<void> {
    const notes = this.panel.querySelector('#lab-notes') as HTMLTextAreaElement | null;
    if (notes) this.transcript = notes.value;
    if (this.recorder) {
      if (this.recorder.state === 'recording') this.recorder.stop();
      else this.options.toast('finishing the previous transcription…', 2500);
      return;
    }
    try {
      const stream = await this.ensureRecordingStream();
      const recorder = this.createRecorder(stream, 'comparison', null, null);
      recorder.start();
      this.render();
    } catch (error) {
      this.options.toast(`microphone unavailable: ${error instanceof Error ? error.message : String(error)}`, 6000);
    }
  }

  private async transcribeRecording(
    recorder: MediaRecorder,
    chunks: Blob[],
    recordingCandidate: CandidateLabel | null,
    recordingAircraftId: string | null,
    mode: 'candidate' | 'comparison',
  ): Promise<void> {
    if (this.recorder === recorder) {
      this.recorder = null;
      this.captureMode = null;
      this.awaitingVerdict = false;
    }
    if (!this.campaignActive && mode === 'comparison') this.releaseAudio();
    this.render();
    if (chunks.length === 0) {
      if (mode === 'candidate' && !this.panel.classList.contains('open')) void this.beginCandidateCapture();
      return;
    }
    const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
    const extension = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    this.setBusy('MacWhisper is transcribing locally…');
    try {
      const response = await fetch(`/__experiment/transcribe?ext=${extension}`, {
        method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob,
      });
      const result = await response.json() as { transcript?: string; error?: string };
      if (!response.ok || !result.transcript) throw new Error(result.error || 'transcription failed');
      const segment = result.transcript.trim();
      const command = mode === 'candidate' && !this.panel.classList.contains('open')
        ? parsePhysicsLabVoiceCommand(segment) : null;
      if (command) {
        this.setBusy('');
        if (command === 'toggle-physics') this.toggleCandidate();
        else if (command === 'next-aircraft') this.cycleAircraft();
        else void this.undoLastDecision();
        return;
      }
      if (mode === 'candidate' && recordingCandidate) {
        const taggedSegment = recordingAircraftId ? `[${recordingAircraftId}] ${segment}` : segment;
        this.candidateNotes[recordingCandidate] = [this.candidateNotes[recordingCandidate].trim(), taggedSegment]
          .filter(Boolean).join('\n');
        this.transcript = this.formatTaggedTranscript();
        const notes = this.panel.querySelector('#lab-notes') as HTMLTextAreaElement | null;
        if (notes) notes.value = this.transcript;
        this.renderHud();
        this.addActivity('note', `${recordingCandidate} flight note transcribed`);
        this.setBusy('');
        if (!this.panel.classList.contains('open')) void this.beginCandidateCapture();
        return;
      } else {
        this.comparisonTranscript = [this.comparisonTranscript.trim(), segment].filter(Boolean).join('\n');
        this.transcript = this.formatTaggedTranscript();
      }
      const notes = this.panel.querySelector('#lab-notes') as HTMLTextAreaElement | null;
      if (notes) notes.value = this.transcript;
      const interpretation = await this.analyzeNote();
      if (this.campaignActive && interpretation) this.stageCampaignDecision(interpretation);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const silentCandidate = mode === 'candidate' && /empty transcript|voice note is empty/i.test(message);
      if (!silentCandidate) this.options.toast(`voice note failed: ${message}`, 7000);
      this.setBusy('');
      if (mode === 'candidate' && !this.panel.classList.contains('open')) void this.beginCandidateCapture();
    }
  }

  private formatTaggedTranscript(): string {
    return [
      this.candidateNotes.A.trim() ? `[A NOTES — captured while flying A]\n${this.candidateNotes.A.trim()}` : '',
      this.candidateNotes.B.trim() ? `[B NOTES — captured while flying B]\n${this.candidateNotes.B.trim()}` : '',
      this.comparisonTranscript.trim() ? `[FINAL COMPARISON]\n${this.comparisonTranscript.trim()}` : '',
    ].filter(Boolean).join('\n\n');
  }

  private setBusy(message: string): void {
    const busy = this.panel.querySelector('#lab-busy');
    if (busy) busy.textContent = message;
  }

  private async analyzeNote(): Promise<NoteInterpretation | null> {
    if (!this.engine) return null;
    const notes = this.panel.querySelector('#lab-notes') as HTMLTextAreaElement | null;
    const transcript = (notes?.value ?? this.transcript).trim();
    this.transcript = transcript;
    if (!transcript) { this.options.toast('record or type a note first'); return null; }
    this.setBusy('On-device AI is reading the pilot note…');
    try {
      const response = await fetch('/__experiment/interpret', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript,
          family: this.validationActive ? 'Composite round validation' : this.engine.family.label,
          maneuver: this.validationActive
            ? 'Compare A, which combines all five family preferences, against B, the physics from before this round.'
            : this.engine.family.maneuver,
          flownCandidates: [...this.flown],
          round: this.engine.currentPair.round,
        }),
      });
      const result = await response.json() as { provider?: string; interpretation?: unknown; error?: string };
      if (!response.ok || !result.interpretation) throw new Error(result.error || 'AI interpretation failed');
      this.interpretation = normalizeInterpretation(result.interpretation, result.provider ?? 'unknown');
      this.render();
      return this.interpretation;
    } catch (error) {
      this.options.toast(`AI note reading failed: ${error instanceof Error ? error.message : String(error)}`, 7000);
      this.setBusy('');
      return null;
    }
  }

  private stageCampaignDecision(interpretation: NoteInterpretation): void {
    if (!this.campaignActive || !this.engine) return;
    if (this.pendingDecision) this.cancelPendingDecision(false);
    if (interpretation.preference === 'unclear'
      || interpretation.confidence < PhysicsLab.AUTO_ACCEPT_CONFIDENCE) {
      this.interpretation = null;
      this.options.toast(
        `verdict needs clarification · ${Math.round(interpretation.confidence * 100)}% confidence${interpretation.followUp ? ` · ${interpretation.followUp}` : ''}`,
        8000,
      );
      void this.beginCandidateCapture();
      return;
    }
    if (!this.flown.has('A') || !this.flown.has('B')) {
      this.options.toast('AI verdict held · fly both candidates before it can advance', 7000);
      return;
    }
    const commitsAt = Date.now() + PhysicsLab.AUTO_ACCEPT_DELAY_MS;
    const timer = setTimeout(() => {
      const pending = this.pendingDecision;
      this.pendingDecision = null;
      if (pending) void this.acceptCampaignDecision(pending.interpretation);
    }, PhysicsLab.AUTO_ACCEPT_DELAY_MS);
    this.pendingDecision = { interpretation: structuredClone(interpretation), timer, commitsAt };
    this.addActivity('ai-proposal', `AI proposes ${labelPreference(interpretation.preference)} at ${Math.round(interpretation.confidence * 100)}% confidence`);
    this.render();
    this.options.toast(`AI heard ${labelPreference(interpretation.preference)} · applying in 3 seconds · Esc cancels`, 4500);
  }

  private cancelPendingDecision(announce = true): void {
    if (!this.pendingDecision) return;
    clearTimeout(this.pendingDecision.timer);
    this.pendingDecision = null;
    this.addActivity('ai-proposal', 'automatic decision cancelled before application');
    this.render();
    if (announce) this.options.toast('automatic decision cancelled · note remains available', 5000);
  }

  private captureUndoState(): DecisionUndoState | null {
    if (!this.engine) return null;
    return {
      engine: this.engine,
      checkpoint: this.engine.checkpoint(),
      campaignFamilyIndex: this.campaignFamilyIndex,
      campaignComposite: this.campaignComposite ? structuredClone(this.campaignComposite) : null,
      familyJournals: structuredClone(this.familyJournals),
      validationActive: this.validationActive,
      activeCandidate: this.activeCandidate,
      flown: [...this.flown],
      telemetry: structuredClone(this.telemetry),
      transcript: this.transcript,
      candidateNotes: structuredClone(this.candidateNotes),
      comparisonTranscript: this.comparisonTranscript,
      interpretation: this.interpretation ? structuredClone(this.interpretation) : null,
      latestRound: this.latestRound ? structuredClone(this.latestRound) : null,
      nextStrategy: this.nextStrategy ? structuredClone(this.nextStrategy) : null,
      acceptedBaseline: this.acceptedBaseline ? structuredClone(this.acceptedBaseline) : null,
      activity: structuredClone(this.activity),
    };
  }

  async undoLastDecision(): Promise<void> {
    if (this.pendingDecision) {
      this.cancelPendingDecision();
      return;
    }
    const undo = this.undoState;
    if (!undo) {
      this.options.toast('no automatic decision is available to undo', 4000);
      return;
    }
    if (this.recoveryConsumeTimer) clearTimeout(this.recoveryConsumeTimer);
    this.recoveryConsumeTimer = null;
    if (undo.completedRoundId) {
      const response = await fetch('/__experiment/journal/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: undo.completedRoundId }),
      }).catch(() => null);
      if (!response?.ok) {
        this.options.toast('undo stopped · completed round journal could not be safely removed', 8000);
        return;
      }
    }
    undo.engine.restore(undo.checkpoint);
    this.engine = undo.engine;
    this.campaignActive = true;
    this.campaignFamilyIndex = undo.campaignFamilyIndex;
    this.campaignComposite = undo.campaignComposite ? structuredClone(undo.campaignComposite) : null;
    this.familyJournals = structuredClone(undo.familyJournals);
    this.validationActive = undo.validationActive;
    this.activeCandidate = null;
    this.flown = new Set(undo.flown);
    this.telemetry = structuredClone(undo.telemetry);
    this.transcript = undo.transcript;
    this.candidateNotes = structuredClone(undo.candidateNotes);
    this.comparisonTranscript = undo.comparisonTranscript;
    this.interpretation = undo.interpretation ? structuredClone(undo.interpretation) : null;
    this.latestRound = undo.latestRound ? structuredClone(undo.latestRound) : null;
    this.nextStrategy = undo.nextStrategy ? structuredClone(undo.nextStrategy) : null;
    this.acceptedBaseline = undo.acceptedBaseline ? structuredClone(undo.acceptedBaseline) : null;
    this.activity = [...structuredClone(undo.activity), {
      at: new Date().toISOString(), type: 'undo' as const, message: 'last automatic decision undone',
    }].slice(-40);
    this.undoState = null;
    this.evidenceTracker = new EvidenceWindowTracker(this.engine.journal.protocol.washInMs);
    this.options.enterControlledEnvironment(this.engine.family.id);
    await this.persistRecovery();
    this.render();
    this.fly(undo.activeCandidate ?? this.engine.currentPair.recommendedStart, true, false);
    this.options.toast('last automatic decision undone · prior comparison restored', 7000);
  }

  private async acceptCampaignDecision(interpretation: NoteInterpretation): Promise<void> {
    if (!this.campaignActive || !this.engine) return;
    this.undoState = this.captureUndoState();
    const preference = interpretation.preference as ExperimentPreference;
    const strength: PreferenceStrength = interpretation.strength === 'strong' ? 'strong' : 'slight';

    if (this.validationActive) {
      await this.completeCampaignRound(preference, strength, interpretation);
      return;
    }

    const completedFamily = this.engine.family.label;
    const decidedPair = structuredClone(this.engine.currentPair);
    this.engine.decide(preference, strength, this.transcript, interpretation, this.telemetry, {
      candidateNotes: this.candidateNotes, comparisonTranscript: this.comparisonTranscript,
    });
    this.addActivity('decision', `${completedFamily}: ${labelPreference(preference)} applied from AI note`);

    if (decidedPair.trialKind === 'sham') {
      if (!(await this.persist(this.engine.journal))) {
        if (this.undoState) this.engine.restore(this.undoState.checkpoint);
        this.undoState = null;
        return;
      }
      this.flown.clear();
      this.activeCandidate = null;
      this.telemetry = {};
      this.interpretation = null;
      this.transcript = '';
      this.candidateNotes = { A: '', B: '' };
      this.comparisonTranscript = '';
      this.evidenceTracker = new EvidenceWindowTracker(this.engine.journal.protocol.washInMs);
      if (!(await this.persistRecovery())) return;
      this.render();
      this.startCurrentPair(false);
      this.options.toast('calibration comparison saved · continuing the same family', 6500);
      return;
    }

    const journal = this.engine.finish();
    if (!(await this.persist(journal))) {
      if (this.undoState) this.engine.restore(this.undoState.checkpoint);
      this.undoState = null;
      this.render();
      return;
    }
    const priorComposite = this.campaignComposite ? structuredClone(this.campaignComposite) : null;
    this.campaignComposite = structuredClone(this.engine.journal.center);
    this.familyJournals.push(journal);

    this.campaignFamilyIndex += 1;
    if (!(await this.persistRecovery())) {
      this.campaignFamilyIndex -= 1;
      this.familyJournals.pop();
      this.campaignComposite = priorComposite;
      if (this.undoState) this.engine.restore(this.undoState.checkpoint);
      this.undoState = null;
      this.render();
      return;
    }
    if (this.campaignFamilyIndex < EXPERIMENT_FAMILIES.length) {
      const next = EXPERIMENT_FAMILIES[this.campaignFamilyIndex];
      this.beginFamily(next.id);
      this.render();
      this.startCurrentPair(false);
      this.options.toast(`${completedFamily} saved · ${labelPreference(preference)} · next: ${next.label}`, 7000);
      return;
    }

    this.validationActive = true;
    this.flown.clear();
    this.telemetry = {};
    this.interpretation = null;
    this.transcript = '';
    this.candidateNotes = { A: '', B: '' };
    this.comparisonTranscript = '';
    this.awaitingVerdict = false;
    this.render();
    this.startCurrentPair(false);
    this.options.toast('five families saved · final validation A = combined preferences, B = previous physics', 8000);
  }

  private async requestStrategy(
    round: Omit<CampaignRoundJournal, 'strategy'>,
    supplementalEvidence?: EvidenceCaptureJournal,
  ): Promise<PhysicsStrategy | null> {
    if (!this.status?.strategist) return null;
    try {
      const response = await fetch('/__experiment/plan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          round,
          previousRound: this.latestRound ? structuredClone(this.latestRound) : null,
          supplementalEvidence: supplementalEvidence ? structuredClone(supplementalEvidence) : null,
          availableExperiments: EXPERIMENT_FAMILIES.map((family) => ({
            id: family.id, label: family.label, question: family.question, maneuver: family.maneuver, knobs: family.knobs,
          })),
        }),
      });
      const result = await response.json() as { strategy?: PhysicsStrategy; error?: string };
      if (!response.ok || !result.strategy) throw new Error(result.error || 'strategist returned no plan');
      return result.strategy;
    } catch (error) {
      this.options.toast(`strategist unavailable · next round will use safe default brackets: ${error instanceof Error ? error.message : String(error)}`, 8000);
      return null;
    }
  }

  private async completeCampaignRound(
    preference: ExperimentPreference,
    strength: PreferenceStrength,
    interpretation: NoteInterpretation,
  ): Promise<void> {
    if (!this.campaignBaseline || !this.campaignComposite) return;
    const acceptCombined = preference === 'A';
    const accepted = structuredClone(acceptCombined ? this.campaignComposite : this.campaignBaseline);
    this.addActivity('decision', `final validation ${labelPreference(preference)} · ${acceptCombined ? 'combined physics selected' : 'previous physics retained'}`);
    const baseRound = {
      id: `physics-campaign-round-${this.campaignRound}-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      version: 1 as const,
      kind: 'physics-campaign-round' as const,
      round: this.campaignRound,
      aircraftId: this.familyJournals[0]?.aircraftId ?? this.engine?.journal.aircraftId ?? this.options.getAircraftId(),
      startedAt: this.campaignStartedAt,
      completedAt: new Date().toISOString(),
      previousPhysics: structuredClone(this.campaignBaseline),
      projectionReferencePhysics: structuredClone(this.projectionReferencePhysics ?? this.campaignBaseline),
      combinedPreferences: structuredClone(this.campaignComposite),
      acceptedPhysics: structuredClone(accepted),
      familyJournals: structuredClone(this.familyJournals),
      protocolMode: this.protocolMode,
      activity: structuredClone(this.activity),
      finalValidation: {
        preference, strength, transcript: this.transcript,
        candidateNotes: structuredClone(this.candidateNotes),
        comparisonTranscript: this.comparisonTranscript,
        interpretation: structuredClone(interpretation), telemetry: structuredClone(this.telemetry),
      },
    };

    this.options.toast('round complete · GPT-5.6 strategist is reasoning about the next mutations…', 8000);
    const strategy = await this.requestStrategy(baseRound);
    const round: CampaignRoundJournal = { ...baseRound, strategy };
    if (!(await this.persist(round))) {
      this.options.toast('round remains open · final journal was not durably saved', 8000);
      return;
    }
    if (this.undoState) this.undoState.completedRoundId = round.id;
    this.nextStrategy = strategy;
    this.latestRound = structuredClone(round);
    this.acceptedBaseline = accepted;
    this.options.applyParams(accepted, ['campaign round accepted physics']);
    this.options.restoreControlledEnvironment();
    this.options.resetFlight();
    this.releaseAudio();
    this.campaignActive = false;
    this.validationActive = false;
    this.engine = null;
    this.activeCandidate = null;
    this.flown.clear();
    this.telemetry = {};
    this.interpretation = null;
    this.transcript = '';
    this.candidateNotes = { A: '', B: '' };
    this.comparisonTranscript = '';
    this.recoveryConsumeTimer = setTimeout(() => {
      this.recoveryConsumeTimer = null;
      void this.consumeRecovery();
      this.undoState = null;
      this.render();
    }, PhysicsLab.ROUND_UNDO_WINDOW_MS);
    this.render();
    this.options.toast(
      `round ${this.campaignRound} saved · ${acceptCombined ? 'combined preferences accepted' : 'previous physics retained'} · ${strategy ? 'smart next-round plan ready' : 'default next round ready'}`,
      9000,
    );
  }

  private choose(preference: ExperimentPreference): void {
    if (!this.engine) return;
    if (this.pendingDecision) this.cancelPendingDecision(false);
    if (!this.flown.has('A') || !this.flown.has('B')) {
      this.options.toast('fly both A and B before recording a preference', 4500);
      return;
    }
    const notes = (this.panel.querySelector('#lab-notes') as HTMLTextAreaElement).value.trim();
    this.transcript = notes;
    const strength = (this.panel.querySelector('#lab-strength') as HTMLSelectElement).value as PreferenceStrength;
    this.engine.decide(preference, strength, notes, this.interpretation, this.telemetry, {
      candidateNotes: this.candidateNotes, comparisonTranscript: this.comparisonTranscript,
    });
    this.addActivity('decision', `manual decision recorded · ${preference}`);
    this.flown.clear();
    this.activeCandidate = null;
    this.telemetry = {};
    this.interpretation = null;
    this.transcript = '';
    this.candidateNotes = { A: '', B: '' };
    this.comparisonTranscript = '';
    void this.persist(this.engine.journal);
    this.render();
    this.options.toast(`preference recorded · blind round ${this.engine.currentPair.round} ready`, 4200);
  }

  private async persistRecovery(): Promise<boolean> {
    if (!this.campaignBaseline || !this.campaignComposite) return false;
    const recovery: CampaignRecovery = {
      id: this.recovery?.id
        ?? `physics-campaign-recovery-${this.campaignStartedAt.replace(/[:.]/g, '-')}`,
      version: 1,
      kind: 'physics-campaign-recovery',
      round: this.campaignRound,
      aircraftId: this.familyJournals[0]?.aircraftId ?? this.engine?.journal.aircraftId ?? this.options.getAircraftId(),
      startedAt: this.campaignStartedAt,
      checkpointedAt: new Date().toISOString(),
      previousPhysics: structuredClone(this.campaignBaseline),
      projectionReferencePhysics: structuredClone(this.projectionReferencePhysics ?? this.campaignBaseline),
      combinedPreferences: structuredClone(this.campaignComposite),
      familyJournals: structuredClone(this.familyJournals),
      completedFamilyCount: this.familyJournals.length,
      validationPending: this.familyJournals.length >= EXPERIMENT_FAMILIES.length,
      nextStep: this.familyJournals.length >= EXPERIMENT_FAMILIES.length ? 'composite-validation' : 'family',
      protocolMode: this.protocolMode,
      activity: structuredClone(this.activity),
      activeFamily: this.engine && !this.validationActive
        ? { familyId: this.engine.family.id, engine: this.engine.checkpoint() }
        : undefined,
    };
    this.recovery = recovery;
    return this.persist(recovery);
  }

  private async consumeRecovery(): Promise<void> {
    if (!this.recovery) return;
    try {
      const response = await fetch('/__experiment/recovery/consume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: this.recovery.id }),
      });
      if (!response.ok) throw new Error('recovery consume failed');
      this.recovery = null;
    } catch { /* checkpoint remains safely resumable */ }
  }

  private async persist(
    journal: PhysicsExperimentJournal | CampaignRoundJournal | CampaignRecovery | EvidenceCaptureJournal,
  ): Promise<boolean> {
    try {
      const response = await fetch('/__experiment/journal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(journal),
      });
      const result = await response.json() as { file?: string; error?: string };
      if (!response.ok) throw new Error(result.error || 'journal save failed');
      if (result.file) this.options.toast(`experiment journal saved: ${result.file}`, 3500);
      const kind = 'kind' in journal ? journal.kind : 'family experiment';
      this.addActivity('persistence', `${kind} journal saved`);
      return true;
    } catch (error) {
      this.options.toast(`experiment journal was not saved · ${error instanceof Error ? error.message : String(error)}`, 8000);
      return false;
    }
  }

  private exportJournal(): void {
    if (!this.engine) return;
    const journal = this.engine.journal;
    const url = URL.createObjectURL(new Blob([JSON.stringify(journal, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = `${journal.id}.json`; link.click(); URL.revokeObjectURL(url);
  }

  private finish(): void {
    if (!this.engine) return;
    if (this.options.isArmed()) { this.options.toast('disarm before ending the experiment'); return; }
    if (this.pendingDecision) this.cancelPendingDecision(false);
    const journal = this.engine.finish();
    this.campaignActive = false;
    if (this.recorder?.state === 'recording') this.recorder.stop();
    this.releaseAudio();
    this.options.applyParams(journal.baseline, ['experiment baseline restored']);
    this.options.restoreControlledEnvironment();
    this.options.resetFlight();
    void this.persist(journal);
    this.engine = null;
    this.activeCandidate = null;
    this.flown.clear();
    this.telemetry = {};
    this.interpretation = null;
    this.transcript = '';
    this.candidateNotes = { A: '', B: '' };
    this.comparisonTranscript = '';
    this.undoState = null;
    this.render();
    this.options.toast('experiment finished · original baseline restored', 5000);
  }

  private renderHud(): void {
    if (this.evidenceCapture) {
      const heading = document.createElement('span');
      heading.className = 'lab-hud-heading';
      heading.textContent = 'STRATEGIST EVIDENCE CAPTURE';
      const focus = document.createElement('span');
      focus.className = 'lab-hud-focus';
      focus.textContent = `COLLECTING · ${this.evidenceCapture.request.request}`;
      const prompt = document.createElement('span');
      prompt.className = `lab-hud-prompt${this.hudPromptVisible ? ' visible' : ''}`;
      prompt.textContent = `RUN · ${this.evidenceCapture.request.minimalProtocol}`;
      const controls = document.createElement('span');
      controls.className = 'lab-hud-controls';
      controls.textContent = 'Accepted physics · telemetry recording · click to add a note or finish and re-analyze';
      this.hud.replaceChildren(heading, focus, prompt, controls);
      this.hud.classList.add('open');
      return;
    }
    if (!this.engine || !this.activeCandidate) {
      this.hud.classList.remove('open');
      return;
    }
    const hasTelemetry = this.telemetry[this.activeCandidate] !== undefined;
    const next = this.activeCandidate === 'A' ? 'B' : 'A';
    const model = this.options.getAircraftModels().find((candidate) => candidate.id === this.options.getAircraftId());
    const campaign = this.campaignActive
      ? (this.validationActive ? ' · FINAL VALIDATION 6/6' : ` · FAMILY ${this.campaignFamilyIndex + 1}/5`)
      : '';
    const voice = this.captureMode === 'candidate' && this.awaitingVerdict ? ` · AUTO NOTE ${this.activeCandidate}` : '';
    const washIn = this.protocolMode === 'evidence'
      ? this.evidenceTracker.remainingWashInMs(performance.now()) : 0;
    const family = this.validationActive
      ? { label: 'COMBINED VALIDATION', question: 'all selected physics together versus the previous round', maneuver: 'Fly representative lines from the full test lap on both candidates.' }
      : this.engine.family;
    const heading = document.createElement('span');
    heading.className = 'lab-hud-heading';
    heading.textContent = `BLIND ${this.activeCandidate}${campaign} · ${family.label} · ROUND ${this.engine.currentPair.round}`;
    const focus = document.createElement('span');
    focus.className = 'lab-hud-focus';
    focus.textContent = `TESTING · ${family.question}`;
    const prompt = document.createElement('span');
    prompt.className = `lab-hud-prompt${this.hudPromptVisible ? ' visible' : ''}`;
    prompt.textContent = `TRY · ${family.maneuver}`;
    const controls = document.createElement('span');
    controls.className = 'lab-hud-controls';
    controls.textContent = `${model?.label ?? this.options.getAircraftId()} · ${washIn > 0 ? `WASH-IN ${Math.ceil(washIn / 100) / 10}s · METRICS PAUSED` : `${this.protocolMode.toUpperCase()} · METRICS LIVE`}${hasTelemetry ? ' · LOGGED' : ''}${voice} · SPACE/RADIO → ${next} · VOICE “SWITCH PHYSICS” / “NEXT DRONE” / “UNDO DECISION” · CLICK FOR NOTES`;
    this.hud.replaceChildren(heading, focus, prompt, controls);
    this.hud.classList.add('open');
  }

  private showHudPrompt(): void {
    this.hudPromptVisible = true;
    if (this.hudPromptTimer) clearTimeout(this.hudPromptTimer);
    this.renderHud();
    this.hudPromptTimer = setTimeout(() => {
      this.hudPromptVisible = false;
      this.hud.querySelector('.lab-hud-prompt')?.classList.remove('visible');
      this.hudPromptTimer = null;
    }, 5_000);
  }

  private render(): void {
    this.renderHud();
    if (this.evidenceCapture) {
      this.panel.innerHTML = `
        <div class="lab-head"><div><b>STRATEGIST EVIDENCE</b><span>one bounded capture</span></div><button id="lab-close" aria-label="Close Physics Lab">×</button></div>
        <div class="lab-question" id="lab-evidence-request"></div>
        <div class="lab-maneuver"><b>MINIMUM USEFUL PROTOCOL</b><span id="lab-evidence-protocol"></span></div>
        <label class="lab-field">OPTIONAL PILOT NOTE<textarea id="lab-notes" placeholder="Anything the telemetry will not show…"></textarea></label>
        <div class="lab-note-actions"><button id="lab-record">● VOICE NOTE</button></div>
        <div id="lab-busy"></div>
        <button id="lab-evidence-finish" class="lab-primary">FINISH CAPTURE · SAVE · RE-ANALYZE</button>
        <div id="lab-activity-slot"></div>`;
      this.panel.querySelector('#lab-evidence-request')!.textContent = this.evidenceCapture.request.request;
      this.panel.querySelector('#lab-evidence-protocol')!.textContent = this.evidenceCapture.request.minimalProtocol;
      const notes = this.panel.querySelector<HTMLTextAreaElement>('#lab-notes')!;
      notes.value = this.transcript;
      notes.addEventListener('input', () => { this.transcript = notes.value; });
      this.panel.querySelector('#lab-close')!.addEventListener('click', () => this.close());
      this.panel.querySelector('#lab-record')!.addEventListener('click', () => { void this.toggleRecording(); });
      this.panel.querySelector('#lab-evidence-finish')!.addEventListener('click', () => { void this.finishEvidenceCapture(); });
      this.panel.querySelector('#lab-activity-slot')!.replaceWith(activityList(this.activity));
      return;
    }
    if (!this.engine) {
      this.panel.innerHTML = `
        <div class="lab-head"><div><b>PHYSICS LAB</b><span>blinded adaptive discovery</span></div><button id="lab-close" aria-label="Close Physics Lab">×</button></div>
        <p>Space/radio switches hidden physics A/B. M cycles aircraft while retaining each native loadout and reapplying only experiment deltas. Flight speech is tagged to both.</p>
        <label class="lab-field">EXPERIMENT FAMILY<select id="lab-family">${EXPERIMENT_FAMILIES.map((family) => `<option value="${family.id}">${family.label}</option>`).join('')}</select></label>
        <label class="lab-field">DISCOVERY PROTOCOL<select id="lab-protocol"><option value="evidence"${this.protocolMode === 'evidence' ? ' selected' : ''}>Evidence · counterbalanced + sham + wash-in</option><option value="feel"${this.protocolMode === 'feel' ? ' selected' : ''}>Feel · fastest live switching</option></select></label>
        <div class="lab-status ${this.status?.macWhisper ? 'ready' : ''}">
          <b>${this.status?.macWhisper ? 'MacWhisper ready' : 'MacWhisper not detected'}</b>
          <span>${this.status?.ai === 'apple-foundation-model' ? 'Apple on-device note model ready' : 'AI note reader unavailable'}</span>
        </div>
        <div class="lab-principles"><span>PARAMETERS SEALED</span><span>AB/BA ORDER</span><span>A/A SHAM</span><span>TRANSIENTS EXCLUDED</span></div>
        ${this.recovery ? `<button id="lab-resume" class="lab-primary">RESUME ${this.recovery.familyJournals.length >= 5 ? 'FINAL VALIDATION · 5 FAMILIES SAVED' : `ROUND · ${this.recovery.familyJournals.length}/5 SAVED`}</button>` : ''}
        <button id="lab-campaign" class="lab-primary">${this.latestRound?.strategy
    ? (this.latestRound.strategy.strategyMode === 'collect-evidence-first'
      ? 'START REQUESTED EVIDENCE CAPTURE'
      : `START STRATEGIST ROUND ${this.latestRound.round + 1}`)
    : 'START HANDS-FREE · ALL FAMILIES'}</button>
        ${this.latestRound?.strategy ? '<div id="lab-strategy-slot"></div>' : ''}
        <div class="lab-note-actions"><button id="lab-start">Start selected family manually</button>${this.undoState ? '<button id="lab-undo">UNDO LAST AI DECISION</button>' : ''}</div>
        <div id="lab-activity-slot"></div>`;
      if (this.latestRound?.strategy) {
        this.panel.querySelector('#lab-strategy-slot')!.replaceWith(strategyCard(this.latestRound.strategy));
      }
      this.panel.querySelector('#lab-activity-slot')!.replaceWith(activityList(this.activity));
      this.panel.querySelector('#lab-close')!.addEventListener('click', () => this.close());
      this.panel.querySelector('#lab-start')!.addEventListener('click', () => this.start());
      this.panel.querySelector('#lab-campaign')!.addEventListener('click', () => { void this.startCampaign(); });
      this.panel.querySelector('#lab-resume')?.addEventListener('click', () => { void this.resumeRecovery(); });
      this.panel.querySelector('#lab-undo')?.addEventListener('click', () => { void this.undoLastDecision(); });
      return;
    }

    const pair = this.engine.currentPair;
    const interpretation = this.interpretation;
    const repeatText = pair.repeatOfRound === null ? 'adaptive bracket' : 'calibration round';
    const title = this.validationActive ? 'Final combined validation' : this.engine.family.label;
    const subtitle = this.validationActive
      ? 'step 6/6 · combined selections vs previous physics'
      : `${this.campaignActive ? `hands-free family ${this.campaignFamilyIndex + 1}/5` : `round ${pair.round}`} · ${this.protocolMode} protocol · ${repeatText}`;
    const question = this.validationActive
      ? 'Do all five selected physics changes work better together than the physics from before this round?'
      : this.engine.family.question;
    const maneuver = this.validationActive
      ? 'Fly A (all five selected changes combined), then B (the previous physics), using the same representative lines.'
      : this.engine.family.maneuver;
    const batteryLabel = this.validationActive || this.engine.family.id !== 'battery'
      ? 'INFINITE BATTERY' : 'FRESH REALISTIC BATTERY · SAG/RECOVERY ACTIVE';
    const activeModel = this.options.getAircraftModels().find((model) => model.id === this.options.getAircraftId());
    this.panel.innerHTML = `
      <div class="lab-head"><div><b>${title}</b><span>${subtitle}</span></div><button id="lab-close" aria-label="Close Physics Lab">×</button></div>
      <div class="lab-question">${question}</div>
      <div class="lab-maneuver"><b>FLY THE SAME TEST · DAMAGE OFF · ${batteryLabel}</b>${maneuver}</div>
      <div class="lab-candidates">
        <button id="lab-fly-a" class="${this.flown.has('A') ? 'flown' : ''}"><b>A</b><span>${this.flown.has('A') ? 'FLOWN' : 'LOAD LIVE'}</span></button>
        <button id="lab-fly-b" class="${this.flown.has('B') ? 'flown' : ''}"><b>B</b><span>${this.flown.has('B') ? 'FLOWN' : 'LOAD LIVE'}</span></button>
      </div>
      <div class="lab-note-actions"><button id="lab-model">M · CYCLE AIRCRAFT · ${activeModel?.label ?? this.options.getAircraftId()}</button></div>
      <label class="lab-field">PILOT NOTE<textarea id="lab-notes" placeholder="Speak naturally: what changed, where you felt it, preference and confidence…"></textarea></label>
      <div class="lab-note-actions"><button id="lab-record" class="${this.recorder?.state === 'recording' ? 'recording' : ''}">${this.recorder?.state === 'recording' ? '■ STOP & TRANSCRIBE' : '● VOICE NOTE'}</button><button id="lab-analyze">AI READ NOTE</button></div>
      <div id="lab-busy">${this.captureMode === 'comparison' && this.recorder?.state === 'recording' ? 'Recording final comparison…' : ''}</div>
      ${interpretation ? '<div id="lab-interpretation-slot"></div>' : ''}
      ${this.pendingDecision ? '<div class="lab-pending"><b>AUTOMATIC DECISION PENDING</b><span>Applying in 3 seconds unless cancelled.</span><button id="lab-cancel-decision">CANCEL · KEEP NOTE</button></div>' : ''}
      <label class="lab-field compact">DECISION STRENGTH<select id="lab-strength"><option value="slight">Slight</option><option value="strong">Strong</option></select></label>
      <div class="lab-votes">
        <button data-vote="A" class="${interpretation?.preference === 'A' ? 'suggested' : ''}">A BETTER</button>
        <button data-vote="B" class="${interpretation?.preference === 'B' ? 'suggested' : ''}">B BETTER</button>
        <button data-vote="tie" class="${interpretation?.preference === 'tie' ? 'suggested' : ''}">SAME</button>
        <button data-vote="neither" class="${interpretation?.preference === 'neither' ? 'suggested' : ''}">NEITHER</button>
      </div>
      <div class="lab-foot"><button id="lab-toggle">Space / radio: live toggle A↔B</button>${this.undoState ? '<button id="lab-undo">Undo last AI decision</button>' : ''}<button id="lab-export">Export sealed journal</button><button id="lab-finish">Finish & restore baseline</button></div>
      <div id="lab-activity-slot"></div>`;
    if (interpretation) {
      this.panel.querySelector('#lab-interpretation-slot')!.replaceWith(interpretationCard(
        interpretation,
        `AI · ${labelPreference(interpretation.preference)} · ${Math.round(interpretation.confidence * 100)}%`,
      ));
    }
    this.panel.querySelector('#lab-activity-slot')!.replaceWith(activityList(this.activity));
    this.panel.querySelector('#lab-close')!.addEventListener('click', () => this.close());
    this.panel.querySelector('#lab-fly-a')!.addEventListener('click', () => this.fly('A', true, true));
    this.panel.querySelector('#lab-fly-b')!.addEventListener('click', () => this.fly('B', true, true));
    this.panel.querySelector('#lab-model')!.addEventListener('click', () => this.cycleAircraft());
    this.panel.querySelector('#lab-record')!.addEventListener('click', () => { void this.toggleRecording(); });
    this.panel.querySelector('#lab-analyze')!.addEventListener('click', () => { void this.analyzeNote(); });
    this.panel.querySelector('#lab-cancel-decision')?.addEventListener('click', () => this.cancelPendingDecision());
    this.panel.querySelector('#lab-undo')?.addEventListener('click', () => { void this.undoLastDecision(); });
    const notes = this.panel.querySelector('#lab-notes') as HTMLTextAreaElement;
    notes.value = this.transcript;
    notes.addEventListener('input', () => { this.transcript = notes.value; });
    this.panel.querySelectorAll<HTMLButtonElement>('[data-vote]').forEach((button) => {
      button.addEventListener('click', () => this.choose(button.dataset.vote as ExperimentPreference));
    });
    this.panel.querySelector('#lab-export')!.addEventListener('click', () => this.exportJournal());
    this.panel.querySelector('#lab-toggle')!.addEventListener('click', () => this.toggleCandidate());
    this.panel.querySelector('#lab-finish')!.addEventListener('click', () => this.finish());
  }
}
