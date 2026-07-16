import type { LabVerdict } from './engine';

/**
 * Fuzzy voice-command parsing with one hard safety rule: only SHORT utterances
 * can be commands — anything longer than MAX_COMMAND_WORDS parses as null.
 * The mic is a command channel by default; free speech is captured only after
 * an explicit "take note" and until "end note", so a command word spoken
 * mid-sentence never yanks the physics, and cockpit chatter never lands in
 * the journal.
 */

export type LabVoiceCommand =
  | { kind: 'toggle' }
  | { kind: 'next-model' }
  | { kind: 'next-test' }
  | { kind: 'verdict'; verdict: LabVerdict }
  | { kind: 'undo' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'maneuver' }
  | { kind: 'note-start' }
  | { kind: 'note-end' };

const MAX_COMMAND_WORDS = 6;

/** Common transcriber slips for the two candidate letters. */
const TOKEN_ALIASES: Record<string, string> = {
  bee: 'b', ay: 'a',
  aircraft: 'drone', model: 'drone', quad: 'drone', plane: 'drone',
  trial: 'test', tweak: 'test', experiment: 'test', comparison: 'test',
};

function tokenize(transcript: string): string[] {
  return transcript
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => TOKEN_ALIASES[token] ?? token);
}

function hasPair(tokens: string[], first: string[], second: string[]): boolean {
  return tokens.some((token) => first.includes(token)) && tokens.some((token) => second.includes(token));
}

export function parseLabUtterance(transcript: string): LabVoiceCommand | null {
  const tokens = tokenize(transcript);
  if (!tokens.length || tokens.length > MAX_COMMAND_WORDS) return null;
  const text = tokens.join(' ');
  const has = (...words: string[]): boolean => words.some((word) => tokens.includes(word));

  // Listening control first so "pause listening" is never eaten by a note.
  if (has('pause', 'stop', 'mute') && has('listening', 'listen', 'mic', 'microphone', 'voice')) {
    return { kind: 'pause' };
  }
  if (has('resume', 'start', 'unmute') && has('listening', 'listen', 'mic', 'microphone', 'voice')) {
    return { kind: 'resume' };
  }

  // Note mode. "take note", "take a note", "start note", "note this"…
  if (has('note', 'notes') && has('take', 'start', 'begin', 'record', 'open', 'new')) {
    return { kind: 'note-start' };
  }
  if (has('note', 'notes') && has('end', 'stop', 'done', 'finish', 'close', 'save')) {
    return { kind: 'note-end' };
  }

  if (has('undo') || text === 'take that back' || text === 'go back') return { kind: 'undo' };

  // Model hop: "next drone", "switch model", "change aircraft", "other quad"…
  if (has('drone') && has('next', 'switch', 'change', 'cycle', 'other')) return { kind: 'next-model' };

  // Trial hop: "next test", "skip this test", "move on"…
  if (has('test') && has('next', 'skip')) return { kind: 'next-test' };
  if (text === 'skip' || text === 'move on' || text === 'moving on') return { kind: 'next-test' };

  if (has('maneuver', 'instructions') || text === 'what am i testing' || text === 'repeat that') {
    return { kind: 'maneuver' };
  }

  // Verdicts. "verdict a", "a better", "a felt better", "keep a", "a wins"…
  const verdictWords = ['verdict', 'better', 'keep', 'prefer', 'preferred', 'wins', 'winner', 'felt', 'like', 'liked'];
  if (hasPair(tokens, ['a'], verdictWords) && !tokens.includes('b')) {
    return { kind: 'verdict', verdict: 'A' };
  }
  if (hasPair(tokens, ['b'], verdictWords) && !tokens.includes('a')) {
    return { kind: 'verdict', verdict: 'B' };
  }
  if (
    has('same', 'tie', 'identical', 'equal')
    || text === 'no difference' || text === 'cant tell' || text === 'i cant tell'
    || text === 'cant tell the difference'
  ) {
    return { kind: 'verdict', verdict: 'same' };
  }
  if (has('neither') || (has('both') && has('worse', 'bad', 'wrong'))) {
    return { kind: 'verdict', verdict: 'neither' };
  }

  // A/B toggle: "switch", "swap", "flip", "toggle", "other one".
  if (has('switch', 'swap', 'flip', 'toggle') || text === 'other one' || text === 'the other one') {
    return { kind: 'toggle' };
  }

  return null;
}

/**
 * Inside note mode the ONLY command is closing the note, so matching can be
 * far more aggressive than the general parser: transcribers regularly render
 * “end note” as “and note”, “in note”, or just “note”. Any utterance of ≤4
 * words that mentions the note is treated as the close command.
 */
export function isNoteEnd(transcript: string): boolean {
  const tokens = transcript
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length || tokens.length > 4) return false;
  if (!tokens.some((token) => token === 'note' || token === 'notes')) return false;
  const enders = ['end', 'stop', 'done', 'finish', 'close', 'save', 'and', 'in', 'the'];
  return tokens.length <= 2 || tokens.some((token) => enders.includes(token));
}

/**
 * A dictated note clip usually captures the closing “end note” too — strip a
 * trailing end-note phrase so it doesn't pollute the saved note text.
 */
export function stripTrailingNoteEnd(text: string): string {
  return text.replace(
    /[\s,.!?]*\b(?:end|stop|done|finish|close|save|and|in)?[\s,.]*(?:the\s+)?notes?\b[\s,.!?]*$/i,
    '',
  ).trimEnd();
}

export type AnswerControl = 'submit' | 'skip' | 'cancel';

/** Controls for the one-question-at-a-time answer flow. Same short-utterance
 * rule: a long dictated answer can contain any of these words safely. */
export function parseAnswerControl(transcript: string): AnswerControl | null {
  const tokens = tokenize(transcript);
  if (!tokens.length || tokens.length > 4) return null;
  const text = tokens.join(' ');
  if (tokens.includes('submit') || tokens.includes('send') || text === 'next question' || text === 'done') {
    return 'submit';
  }
  if (tokens.includes('skip')) return 'skip';
  if (tokens.includes('cancel')) return 'cancel';
  return null;
}

export const LAB_VOICE_HELP =
  '“switch” A↔B · “next drone” · “verdict A/B” · “same” · “neither” · “take note” · “next test” · “undo” · “maneuver” · “pause listening”';
