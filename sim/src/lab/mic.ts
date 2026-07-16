/**
 * Hands-free utterance capture. One microphone stream stays open for the whole
 * lab session; a small energy-based voice activity detector decides where each
 * utterance ends, and every finished utterance is handed to the caller as a
 * single audio blob for local transcription. No audio ever leaves the machine.
 */

export type MicState = 'off' | 'idle' | 'hearing' | 'paused';

/**
 * Plain start/stop recorder for note dictation: capture runs from "take note"
 * until "end note" (detected by the streaming command layer), then the whole
 * clip is transcribed locally in one shot.
 */
export class NoteRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];

  get recording(): boolean {
    return this.recorder?.state === 'recording';
  }

  async start(): Promise<void> {
    if (this.recording) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const mime = preferredAudioMime();
    this.recorder = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.chunks = [];
    this.recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) this.chunks.push(event.data);
    });
    this.recorder.start(250);
  }

  /** Stop and return the captured clip (null when nothing was recorded). */
  stop(): Promise<Blob | null> {
    const recorder = this.recorder;
    if (!recorder || recorder.state !== 'recording') {
      this.dispose();
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      recorder.addEventListener('stop', () => {
        const blob = new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' });
        this.dispose();
        resolve(blob.size > 4096 ? blob : null);
      }, { once: true });
      recorder.stop();
    });
  }

  dispose(): void {
    if (this.recorder?.state === 'recording') {
      try { this.recorder.stop(); } catch { /* already stopping */ }
    }
    this.recorder = null;
    this.chunks = [];
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }
}

export interface UtteranceRecorderOptions {
  onUtterance: (blob: Blob) => void;
  onState: (state: MicState) => void;
  /** RMS that counts as speech beginning. */
  startThreshold?: number;
  /** RMS below which speech is considered ended. */
  stopThreshold?: number;
  /** Silence that closes an utterance, ms. */
  silenceMs?: number;
  /** Restart an idle recorder after this long so buffers stay bounded, ms. */
  idleRecycleMs?: number;
}

const MIME_PREFERENCE = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];

export function preferredAudioMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return MIME_PREFERENCE.find((type) => MediaRecorder.isTypeSupported(type));
}

export class UtteranceRecorder {
  private readonly options: Required<UtteranceRecorderOptions>;
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private speechStarted = false;
  private silenceSince = 0;
  private recorderStartedAt = 0;
  private state: MicState = 'off';
  private stopping = false;

  constructor(options: UtteranceRecorderOptions) {
    this.options = {
      startThreshold: 0.035,
      stopThreshold: 0.02,
      silenceMs: 1200,
      idleRecycleMs: 90_000,
      ...options,
    };
  }

  get currentState(): MicState {
    return this.state;
  }

  private setState(state: MicState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState(state);
  }

  async start(): Promise<void> {
    if (this.stream?.active) {
      if (this.state === 'paused') this.resume();
      return;
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.audioContext = new AudioContext();
    if (this.audioContext.state === 'suspended') await this.audioContext.resume();
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 1024;
    this.source = this.audioContext.createMediaStreamSource(this.stream);
    this.source.connect(this.analyser);
    this.beginRecorder();
    const samples = new Uint8Array(this.analyser.fftSize);
    this.vadTimer = setInterval(() => this.pollVad(samples), 100);
    this.setState('idle');
  }

  pause(): void {
    if (this.state === 'off') return;
    // Discard any partial utterance so unmuting starts clean.
    this.stopping = true;
    this.recorder?.stop();
    this.setState('paused');
  }

  resume(): void {
    if (this.state !== 'paused') return;
    this.beginRecorder();
    this.setState('idle');
  }

  dispose(): void {
    if (this.vadTimer) clearInterval(this.vadTimer);
    this.vadTimer = null;
    this.stopping = true;
    if (this.recorder?.state === 'recording') this.recorder.stop();
    this.recorder = null;
    this.source?.disconnect();
    this.source = null;
    this.analyser = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    if (this.audioContext) void this.audioContext.close();
    this.audioContext = null;
    this.setState('off');
  }

  private beginRecorder(): void {
    if (!this.stream?.active) return;
    const mime = preferredAudioMime();
    const recorder = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.recorder = recorder;
    this.chunks = [];
    this.speechStarted = false;
    this.silenceSince = 0;
    this.stopping = false;
    this.recorderStartedAt = performance.now();
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) this.chunks.push(event.data);
    });
    recorder.addEventListener('stop', () => {
      const hadSpeech = this.speechStarted && !this.stopping;
      const blob = new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' });
      this.chunks = [];
      if (hadSpeech && blob.size > 4096) this.options.onUtterance(blob);
      // Chain the next utterance recorder unless we are paused/disposed.
      if (this.state !== 'off' && this.state !== 'paused' && this.recorder === recorder) {
        this.beginRecorder();
        this.setState('idle');
      }
    }, { once: true });
    recorder.start(250);
  }

  private pollVad(samples: Uint8Array<ArrayBuffer>): void {
    if (!this.analyser || this.state === 'paused' || this.state === 'off') return;
    if (!this.recorder || this.recorder.state !== 'recording') return;
    this.analyser.getByteTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) {
      const centered = (sample - 128) / 128;
      energy += centered * centered;
    }
    const rms = Math.sqrt(energy / samples.length);
    const now = performance.now();
    if (rms >= this.options.startThreshold) {
      if (!this.speechStarted) this.setState('hearing');
      this.speechStarted = true;
      this.silenceSince = 0;
      return;
    }
    if (this.speechStarted && rms < this.options.stopThreshold) {
      if (!this.silenceSince) this.silenceSince = now;
      if (now - this.silenceSince >= this.options.silenceMs) this.recorder.stop();
      return;
    }
    this.silenceSince = 0;
    if (!this.speechStarted && now - this.recorderStartedAt > this.options.idleRecycleMs) {
      // Nothing said for a long time: recycle so the buffered silence stays small.
      this.stopping = true;
      this.recorder.stop();
    }
  }
}
