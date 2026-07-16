import type { Betaflight } from './betaflight';
import { BlackboxDecoder, type BlackboxFrame } from './blackbox-decoder';

export interface BlackboxRange {
  min: number;
  max: number;
}

export interface BlackboxChunkSummary {
  frames: number;
  firstTimeUs: number | null;
  lastTimeUs: number | null;
  ranges: Record<string, BlackboxRange>;
}

export interface BlackboxStreamPacket {
  streamId: string;
  sourceId: string;
  name: string;
  offset: number;
  size: number;
  final: boolean;
  data: Uint8Array;
  summary: BlackboxChunkSummary;
}

const EVIDENCE_FIELDS = [
  'gyroADC[0]', 'gyroADC[1]', 'gyroADC[2]',
  'axisP[0]', 'axisP[1]', 'axisP[2]',
  'axisI[0]', 'axisI[1]', 'axisI[2]',
  'axisD[0]', 'axisD[1]',
  'axisF[0]', 'axisF[1]', 'axisF[2]',
  'rcCommand[0]', 'rcCommand[1]', 'rcCommand[2]', 'rcCommand[3]',
  'motor[0]', 'motor[1]', 'motor[2]', 'motor[3]',
  'vbatLatest', 'amperageLatest',
] as const;

function summarize(decoder: BlackboxDecoder, frames: BlackboxFrame[]): BlackboxChunkSummary {
  const ranges: Record<string, BlackboxRange> = {};
  for (const field of EVIDENCE_FIELDS) {
    for (const frame of frames) {
      const value = decoder.field(frame, field);
      if (value == null || !Number.isFinite(value)) continue;
      const range = ranges[field];
      if (!range) ranges[field] = { min: value, max: value };
      else {
        range.min = Math.min(range.min, value);
        range.max = Math.max(range.max, value);
      }
    }
  }
  return {
    frames: frames.length,
    firstTimeUs: frames.length ? decoder.field(frames[0], 'time') ?? null : null,
    lastTimeUs: frames.length ? decoder.field(frames[frames.length - 1], 'time') ?? null : null,
    ranges,
  };
}

/** Converts an active controller's append-only MEMFS log into bounded deltas
 * and semantic envelopes suitable for the browser↔development bridge. */
export class LiveBlackboxStream {
  private sourceId: string | null = null;
  private name: string | null = null;
  private offset = 0;
  private sequence = 0;
  private streamId = '';
  private decoder = new BlackboxDecoder();

  constructor(private readonly bootId: string) {}

  begin(sourceId: string): void {
    this.sourceId = sourceId;
    this.name = null;
    this.offset = 0;
    this.streamId = `${this.bootId}-${++this.sequence}-${sourceId}`;
    this.decoder = new BlackboxDecoder();
  }

  poll(sourceId: string, bf: Betaflight, final = false): BlackboxStreamPacket | null {
    if (sourceId !== this.sourceId) this.begin(sourceId);
    const chunk = bf.readLatestBlackboxChunk(this.name, this.offset);
    if (!chunk) return null;
    const newFile = this.name !== chunk.name;
    if (newFile) {
      this.name = chunk.name;
      this.offset = 0;
      this.decoder = new BlackboxDecoder();
    }
    if (!chunk.data.length && !final) return null;
    const frames = this.decoder.push(chunk.data);
    this.offset = chunk.size;
    return {
      streamId: this.streamId,
      sourceId,
      name: chunk.name,
      offset: chunk.offset,
      size: chunk.size,
      final,
      data: chunk.data,
      summary: summarize(this.decoder, frames),
    };
  }
}
