/**
 * Streaming command recognition via the browser's Web Speech API. Continuous
 * recognition yields a final transcript within ~a second of each phrase —
 * versus several seconds for the record → upload → ffmpeg → MacWhisper loop —
 * which is what makes voice commands feel instant. We opportunistically ask
 * for on-device recognition; when the browser doesn't support that, Chrome
 * routes command audio to its speech service (short command phrases only —
 * note dictation is captured separately and transcribed locally).
 */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  processLocally?: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export interface CommandListenerOptions {
  onFinal: (transcript: string) => void;
  onState: (listening: boolean) => void;
  /** Fatal, non-recoverable failure (permission denied, no service). */
  onFatal: (message: string) => void;
}

export class CommandListener {
  private readonly options: CommandListenerOptions;
  private recognition: SpeechRecognitionLike | null = null;
  private running = false;
  /**
   * processLocally is experimental and crashed the renderer outright on a
   * Chromium build without the on-device model — strictly opt-in.
   */
  private tryLocal = localStorage.getItem('fpvsim-lab-voice-local') === '1';
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveErrors = 0;

  static available(): boolean {
    return recognitionCtor() !== null;
  }

  constructor(options: CommandListenerOptions) {
    this.options = options;
  }

  start(): void {
    const Ctor = recognitionCtor();
    if (!Ctor) throw new Error('Web Speech API unavailable');
    this.running = true;
    this.spinUp(Ctor);
  }

  private spinUp(Ctor: SpeechRecognitionCtor): void {
    const recognition = new Ctor();
    this.recognition = recognition;
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = 'en-US';
    if (this.tryLocal) {
      try {
        recognition.processLocally = true;
      } catch { this.tryLocal = false; }
    }
    recognition.onresult = (event) => {
      this.consecutiveErrors = 0;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result.isFinal) {
          const transcript = result[0]?.transcript?.trim();
          if (transcript) this.options.onFinal(transcript);
        }
      }
    };
    recognition.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        this.running = false;
        this.options.onFatal(`speech recognition blocked (${event.error}) — check the mic permission`);
        return;
      }
      if (event.error === 'language-not-available' && this.tryLocal) {
        // On-device model unavailable; retry with the default service.
        this.tryLocal = false;
        return;
      }
      // 'no-speech', 'aborted', 'network', 'audio-capture' → onend restarts us.
      this.consecutiveErrors += 1;
    };
    recognition.onend = () => {
      // Chrome ends continuous sessions after silence or ~1 min; keep it alive.
      if (!this.running) {
        this.options.onState(false);
        return;
      }
      if (this.consecutiveErrors > 8) {
        this.running = false;
        this.options.onState(false);
        this.options.onFatal('speech recognition keeps failing — voice commands off');
        return;
      }
      this.restartTimer = setTimeout(() => this.spinUp(Ctor), this.consecutiveErrors ? 700 : 120);
    };
    try {
      recognition.start();
      this.options.onState(true);
    } catch {
      // start() can throw if a previous session is still tearing down.
      this.restartTimer = setTimeout(() => this.spinUp(Ctor), 500);
    }
  }

  stop(): void {
    this.running = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    try {
      this.recognition?.abort();
    } catch { /* already stopped */ }
    this.recognition = null;
    this.options.onState(false);
  }
}
