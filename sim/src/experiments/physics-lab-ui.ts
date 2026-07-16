import type { PhysicsParams } from '../physics/params';
import {
  EXPERIMENT_FAMILIES, PhysicsExperimentEngine, parsePhysicsLabVoiceCommand, projectExperimentParams,
  type CandidateLabel, type ExperimentFamilyId, type ExperimentPreference,
  type ExperimentRoundPlan, type NoteInterpretation, type PhysicsExperimentJournal, type PreferenceStrength,
} from './physics-lab';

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
    document.body.append(this.toggle, this.hud, this.panel);
    this.render();
    void this.loadStatus();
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
    this.campaignFamilyIndex = completed;
    this.validationActive = completed >= EXPERIMENT_FAMILIES.length || recovery.nextStep === 'composite-validation';
    const family = this.validationActive ? 'propwash' : EXPERIMENT_FAMILIES[completed].id;
    this.beginFamily(family);
    this.validationActive = completed >= EXPERIMENT_FAMILIES.length || recovery.nextStep === 'composite-validation';
    this.render();
    this.fly('A', true);
    this.options.toast(
      this.validationActive
        ? 'progress restored · final validation 6/6 · A is all five selected physics combined'
        : `progress restored · starting family ${completed + 1}/5`,
      8000,
    );
  }

  open(): void {
    this.options.onOpen();
    this.panel.classList.add('open');
    if (this.captureMode === 'candidate' && this.recorder?.state === 'recording') {
      this.stopVad();
      this.recorder.stop();
    }
    this.render();
  }

  close(): void {
    this.panel.classList.remove('open');
    if (this.engine && this.activeCandidate) void this.beginCandidateCapture();
  }

  recordTelemetry(summary: unknown): void {
    if (!this.engine || !this.activeCandidate) return;
    const existing = this.telemetry[this.activeCandidate];
    this.telemetry[this.activeCandidate] = existing && typeof existing === 'object'
      ? { ...structuredClone(existing), session: structuredClone(summary) }
      : { session: structuredClone(summary), raceSectors: [] };
    this.renderHud();
  }

  recordRaceMetric(metric: unknown): void {
    if (!this.engine || !this.activeCandidate) return;
    const existing = this.telemetry[this.activeCandidate];
    const envelope = existing && typeof existing === 'object'
      ? structuredClone(existing) as { raceSectors?: unknown[] }
      : { session: existing, raceSectors: [] };
    envelope.raceSectors = [...(envelope.raceSectors ?? []), structuredClone(metric)].slice(-100);
    this.telemetry[this.activeCandidate] = envelope;
  }

  private beginFamily(family: ExperimentFamilyId): void {
    const baseline = this.campaignActive
      ? (this.campaignComposite ?? this.campaignBaseline ?? this.options.getBaseline())
      : (this.acceptedBaseline ?? this.options.getBaseline());
    this.projectionReferencePhysics ??= structuredClone(baseline);
    const plan = this.nextStrategy?.nextRound.find((candidate) => candidate.familyId === family);
    this.engine = new PhysicsExperimentEngine(
      family, this.options.getAircraftId(), baseline, Date.now(), plan,
    );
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

  private start(): void {
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    const family = (this.panel.querySelector('#lab-family') as HTMLSelectElement).value as ExperimentFamilyId;
    this.campaignActive = false;
    this.projectionReferencePhysics = null;
    this.beginFamily(family);
    this.render();
    this.options.toast(
      `blind experiment ready · damage off · ${family === 'battery' ? 'fresh realistic battery' : 'infinite battery'} · fly A, then B`,
      5000,
    );
  }

  private async startCampaign(): Promise<void> {
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    if (this.nextStrategy?.strategyMode === 'collect-evidence-first') {
      const request = this.nextStrategy.evidenceRequests?.find((item) => item.priority === 'blocking')
        ?? this.nextStrategy.evidenceRequests?.[0];
      this.options.toast(
        request ? `strategist needs evidence first · ${request.request}` : 'strategist needs more evidence before another mutation round',
        9000,
      );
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
    this.campaignRound += 1;
    this.campaignFamilyIndex = 0;
    this.campaignStartedAt = new Date().toISOString();
    this.campaignBaseline = structuredClone(this.acceptedBaseline ?? this.options.getBaseline());
    this.projectionReferencePhysics ??= structuredClone(this.campaignBaseline);
    this.campaignComposite = structuredClone(this.campaignBaseline);
    this.familyJournals = [];
    this.validationActive = false;
    await this.persistRecovery();
    this.beginFamily(EXPERIMENT_FAMILIES[0].id);
    this.render();
    this.fly('A', true);
    this.options.toast(`hands-free round ${this.campaignRound} started · family 1 of 5 · candidate A`, 5000);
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
    this.options.applyParams(params, [this.validationActive ? `composite validation ${label}` : `blind candidate ${label}`]);
    if (!preserveFlight) this.options.resetFlight();
    this.close();
    this.showHudPrompt();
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
        else this.cycleAircraft();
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
      if (this.campaignActive && interpretation) await this.acceptCampaignDecision(interpretation);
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

  private async acceptCampaignDecision(interpretation: NoteInterpretation): Promise<void> {
    if (!this.campaignActive || !this.engine) return;
    if (interpretation.preference === 'unclear' || interpretation.confidence < 0.35) {
      this.interpretation = null;
      this.options.toast(`verdict unclear${interpretation.followUp ? ` · ${interpretation.followUp}` : ' · please restate A, B, same, or neither'}`, 7000);
      void this.beginCandidateCapture();
      return;
    }
    const preference = interpretation.preference as ExperimentPreference;
    const strength: PreferenceStrength = interpretation.strength === 'strong' ? 'strong' : 'slight';

    if (this.validationActive) {
      await this.completeCampaignRound(preference, strength, interpretation);
      return;
    }

    const completedFamily = this.engine.family.label;
    this.engine.decide(preference, strength, this.transcript, interpretation, this.telemetry, {
      candidateNotes: this.candidateNotes, comparisonTranscript: this.comparisonTranscript,
    });
    const journal = this.engine.finish();
    this.campaignComposite = structuredClone(this.engine.journal.center);
    this.familyJournals.push(journal);
    await this.persist(journal);

    this.campaignFamilyIndex += 1;
    await this.persistRecovery();
    if (this.campaignFamilyIndex < EXPERIMENT_FAMILIES.length) {
      const next = EXPERIMENT_FAMILIES[this.campaignFamilyIndex];
      this.beginFamily(next.id);
      this.render();
      this.fly('A', true);
      this.options.toast(`${completedFamily} saved · ${labelPreference(preference)} · next: ${next.label}, candidate A`, 7000);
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
    this.fly('A', true);
    this.options.toast('five families saved · final validation A = combined preferences, B = previous physics', 8000);
  }

  private async requestStrategy(round: Omit<CampaignRoundJournal, 'strategy'>): Promise<PhysicsStrategy | null> {
    if (!this.status?.strategist) return null;
    try {
      const response = await fetch('/__experiment/plan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          round,
          previousRound: this.latestRound ? structuredClone(this.latestRound) : null,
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
    await this.persist(round);
    await this.consumeRecovery();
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
    this.render();
    this.options.toast(
      `round ${this.campaignRound} saved · ${acceptCombined ? 'combined preferences accepted' : 'previous physics retained'} · ${strategy ? 'smart next-round plan ready' : 'default next round ready'}`,
      9000,
    );
  }

  private choose(preference: ExperimentPreference): void {
    if (!this.engine) return;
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

  private async persistRecovery(): Promise<void> {
    if (!this.campaignBaseline || !this.campaignComposite) return;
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
    };
    this.recovery = recovery;
    await this.persist(recovery);
  }

  private async consumeRecovery(): Promise<void> {
    if (!this.recovery) return;
    try {
      await fetch('/__experiment/recovery/consume', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: this.recovery.id }),
      });
      this.recovery = null;
    } catch { /* checkpoint remains safely resumable */ }
  }

  private async persist(journal: PhysicsExperimentJournal | CampaignRoundJournal | CampaignRecovery): Promise<void> {
    try {
      const response = await fetch('/__experiment/journal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(journal),
      });
      const result = await response.json() as { file?: string };
      if (result.file) this.options.toast(`experiment journal saved: ${result.file}`, 3500);
    } catch { /* static build: export remains available */ }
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
    this.render();
    this.options.toast('experiment finished · original baseline restored', 5000);
  }

  private renderHud(): void {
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
    controls.textContent = `${model?.label ?? this.options.getAircraftId()} · M MODEL${hasTelemetry ? ' · LOGGED' : ''}${voice} · SPACE/RADIO → ${next} · VOICE “SWITCH PHYSICS” / “NEXT DRONE” · CLICK FOR NOTES`;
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
    if (!this.engine) {
      this.panel.innerHTML = `
        <div class="lab-head"><div><b>PHYSICS LAB</b><span>blinded adaptive discovery</span></div><button id="lab-close">×</button></div>
        <p>Space/radio switches hidden physics A/B. M cycles aircraft while retaining each native loadout and reapplying only experiment deltas. Flight speech is tagged to both.</p>
        <label class="lab-field">EXPERIMENT FAMILY<select id="lab-family">${EXPERIMENT_FAMILIES.map((family) => `<option value="${family.id}">${family.label}</option>`).join('')}</select></label>
        <div class="lab-status ${this.status?.macWhisper ? 'ready' : ''}">
          <b>${this.status?.macWhisper ? 'MacWhisper ready' : 'MacWhisper not detected'}</b>
          <span>${this.status?.ai === 'apple-foundation-model' ? 'Apple on-device note model ready' : 'AI note reader unavailable'}</span>
        </div>
        <div class="lab-principles"><span>PARAMETERS SEALED</span><span>RESET MATCHED</span><span>HIDDEN REPEATS</span></div>
        ${this.recovery ? `<button id="lab-resume" class="lab-primary">RESUME ${this.recovery.familyJournals.length >= 5 ? 'FINAL VALIDATION · 5 FAMILIES SAVED' : `ROUND · ${this.recovery.familyJournals.length}/5 SAVED`}</button>` : ''}
        <button id="lab-campaign" class="lab-primary">${this.latestRound?.strategy
    ? (this.latestRound.strategy.strategyMode === 'collect-evidence-first'
      ? 'STRATEGIST · EVIDENCE NEEDED'
      : `START STRATEGIST ROUND ${this.latestRound.round + 1}`)
    : 'START HANDS-FREE · ALL FAMILIES'}</button>
        ${this.latestRound?.strategy ? `<div class="lab-interpretation"><b>${this.latestRound.strategy.strategyMode === 'collect-evidence-first' ? 'GPT-5.6 REQUESTED EVIDENCE' : 'GPT-5.6 STRATEGY READY'}</b><span>${this.latestRound.strategy.strategySummary}</span>${this.latestRound.strategy.evidenceRequests?.[0] ? `<span><b>NEXT INPUT</b> · ${this.latestRound.strategy.evidenceRequests[0].request}</span>` : ''}${this.latestRound.strategy.developmentRecommendations?.[0] ? `<span><b>ENGINE IDEA</b> · ${this.latestRound.strategy.developmentRecommendations[0].proposal}</span>` : ''}</div>` : ''}
        <div class="lab-note-actions"><button id="lab-start">Start selected family manually</button></div>`;
      this.panel.querySelector('#lab-close')!.addEventListener('click', () => this.close());
      this.panel.querySelector('#lab-start')!.addEventListener('click', () => this.start());
      this.panel.querySelector('#lab-campaign')!.addEventListener('click', () => { void this.startCampaign(); });
      this.panel.querySelector('#lab-resume')?.addEventListener('click', () => { void this.resumeRecovery(); });
      return;
    }

    const pair = this.engine.currentPair;
    const interpretation = this.interpretation;
    const repeatText = pair.repeatOfRound === null ? 'adaptive bracket' : 'calibration round';
    const title = this.validationActive ? 'Final combined validation' : this.engine.family.label;
    const subtitle = this.validationActive
      ? 'step 6/6 · combined selections vs previous physics'
      : `${this.campaignActive ? `hands-free family ${this.campaignFamilyIndex + 1}/5` : `round ${pair.round}`} · ${repeatText}`;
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
      <div class="lab-head"><div><b>${title}</b><span>${subtitle}</span></div><button id="lab-close">×</button></div>
      <div class="lab-question">${question}</div>
      <div class="lab-maneuver"><b>FLY THE SAME TEST · DAMAGE OFF · ${batteryLabel}</b>${maneuver}</div>
      <div class="lab-candidates">
        <button id="lab-fly-a" class="${this.flown.has('A') ? 'flown' : ''}"><b>A</b><span>${this.flown.has('A') ? 'FLOWN' : 'LOAD & RESET'}</span></button>
        <button id="lab-fly-b" class="${this.flown.has('B') ? 'flown' : ''}"><b>B</b><span>${this.flown.has('B') ? 'FLOWN' : 'LOAD & RESET'}</span></button>
      </div>
      <div class="lab-note-actions"><button id="lab-model">M · CYCLE AIRCRAFT · ${activeModel?.label ?? this.options.getAircraftId()}</button></div>
      <label class="lab-field">PILOT NOTE<textarea id="lab-notes" placeholder="Speak naturally: what changed, where you felt it, preference and confidence…"></textarea></label>
      <div class="lab-note-actions"><button id="lab-record" class="${this.recorder?.state === 'recording' ? 'recording' : ''}">${this.recorder?.state === 'recording' ? '■ STOP & TRANSCRIBE' : '● VOICE NOTE'}</button><button id="lab-analyze">AI READ NOTE</button></div>
      <div id="lab-busy">${this.captureMode === 'comparison' && this.recorder?.state === 'recording' ? 'Recording final comparison…' : ''}</div>
      ${interpretation ? `<div class="lab-interpretation"><b>AI · ${labelPreference(interpretation.preference)} · ${Math.round(interpretation.confidence * 100)}%</b><span>${interpretation.summary}</span>${interpretation.observations.length ? `<ul>${interpretation.observations.map((item) => `<li>${item}</li>`).join('')}</ul>` : ''}${interpretation.followUp ? `<em>${interpretation.followUp}</em>` : ''}</div>` : ''}
      <label class="lab-field compact">DECISION STRENGTH<select id="lab-strength"><option value="slight">Slight</option><option value="strong">Strong</option></select></label>
      <div class="lab-votes">
        <button data-vote="A" class="${interpretation?.preference === 'A' ? 'suggested' : ''}">A BETTER</button>
        <button data-vote="B" class="${interpretation?.preference === 'B' ? 'suggested' : ''}">B BETTER</button>
        <button data-vote="tie" class="${interpretation?.preference === 'tie' ? 'suggested' : ''}">SAME</button>
        <button data-vote="neither" class="${interpretation?.preference === 'neither' ? 'suggested' : ''}">NEITHER</button>
      </div>
      <div class="lab-foot"><button id="lab-toggle">Space / radio: reset & toggle A↔B</button><button id="lab-export">Export sealed journal</button><button id="lab-finish">Finish & restore baseline</button></div>`;
    this.panel.querySelector('#lab-close')!.addEventListener('click', () => this.close());
    this.panel.querySelector('#lab-fly-a')!.addEventListener('click', () => this.fly('A', true, true));
    this.panel.querySelector('#lab-fly-b')!.addEventListener('click', () => this.fly('B', true, true));
    this.panel.querySelector('#lab-model')!.addEventListener('click', () => this.cycleAircraft());
    this.panel.querySelector('#lab-record')!.addEventListener('click', () => { void this.toggleRecording(); });
    this.panel.querySelector('#lab-analyze')!.addEventListener('click', () => { void this.analyzeNote(); });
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
