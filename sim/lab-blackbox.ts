import fs from 'node:fs';
import path from 'node:path';
import { BlackboxDecoder, type BlackboxFrame } from './src/fc/blackbox-decoder';
import {
  computeFlightSignature, type LabFlightSignature, type SignatureSegment,
} from './src/lab/blackbox-signature';
import type { LabRoundJournal, LabSide, LabVerdictRecord } from './src/lab/engine';

/**
 * Attribution + extraction: turn the streamed Blackbox archive
 * (tuning/telemetry/blackbox/*.BF + .jsonl) into per-blind-side flight
 * signatures attached to a lab round journal.
 *
 * The .jsonl written by the tuning bridge is the wall-clock index: each line
 * records when a chunk arrived and which log-time range it covers. The lab UI
 * records wall-clock spans for each blind side; intersecting the two maps a
 * side to log-time windows inside specific .BF files.
 */

export interface FlightSpan {
  from: string;
  to: string;
}

interface JsonlChunk {
  wallStartMs: number;
  wallEndMs: number;
  logStartUs: number;
  logEndUs: number;
}

interface LogWindow {
  startUs: number;
  endUs: number;
}

interface BlackboxFilePair {
  modelId: string;
  bfPath: string;
  jsonlPath: string;
}

export function listBlackboxPairs(dir: string): BlackboxFilePair[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.startsWith('blackbox-') && name.endsWith('.jsonl'))
    .map((name) => {
      const stem = name.slice(0, -'.jsonl'.length);
      const bfPath = path.join(dir, `${stem}.BF`);
      // blackbox-<streamId>-<n>-<modelId>.jsonl — modelId may contain dashes.
      const modelId = stem.replace(/^blackbox-[a-z0-9]+-\d+-/, '');
      return { modelId, bfPath, jsonlPath: path.join(dir, name) };
    })
    .filter((pair) => pair.modelId && fs.existsSync(pair.bfPath));
}

export function readJsonlIndex(jsonlPath: string): JsonlChunk[] {
  const chunks: JsonlChunk[] = [];
  for (const line of fs.readFileSync(jsonlPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as {
        at?: string; summary?: { frames?: number; firstTimeUs?: number | null; lastTimeUs?: number | null };
      };
      const first = parsed.summary?.firstTimeUs;
      const last = parsed.summary?.lastTimeUs;
      if (!parsed.at || typeof first !== 'number' || typeof last !== 'number' || last <= first) continue;
      const wallEndMs = Date.parse(parsed.at);
      if (!Number.isFinite(wallEndMs)) continue;
      chunks.push({
        wallEndMs,
        wallStartMs: wallEndMs - (last - first) / 1000,
        logStartUs: first,
        logEndUs: last,
      });
    } catch { /* skip damaged line */ }
  }
  return chunks;
}

/** Map wall-clock spans onto log-time windows via the chunk index. */
export function spansToLogWindows(chunks: JsonlChunk[], spans: FlightSpan[]): LogWindow[] {
  const windows: LogWindow[] = [];
  for (const span of spans) {
    const fromMs = Date.parse(span.from);
    const toMs = Date.parse(span.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) continue;
    for (const chunk of chunks) {
      if (chunk.wallEndMs < fromMs || chunk.wallStartMs > toMs) continue;
      windows.push({ startUs: chunk.logStartUs, endUs: chunk.logEndUs });
    }
  }
  windows.sort((a, b) => a.startUs - b.startUs);
  // Merge adjacent chunks into contiguous windows (chunks arrive every 250 ms).
  const merged: LogWindow[] = [];
  for (const window of windows) {
    const previous = merged[merged.length - 1];
    if (previous && window.startUs - previous.endUs < 500_000) {
      previous.endUs = Math.max(previous.endUs, window.endUs);
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

interface DecodedLog {
  timesUs: Float64Array;
  segmentsSource: {
    gyro: [Float64Array, Float64Array, Float64Array];
    setpoint: [Float64Array, Float64Array, Float64Array];
    throttle: Float64Array;
    motorTop: Float64Array;
    vbatV: Float64Array;
    ampsA: Float64Array;
  };
  sampleHz: number;
}

function headerFloat(hex: string | undefined, fallback: number): number {
  if (!hex) return fallback;
  const bits = Number.parseInt(hex, 16);
  if (!Number.isFinite(bits)) return fallback;
  const buffer = new DataView(new ArrayBuffer(4));
  buffer.setUint32(0, bits);
  return buffer.getFloat32(0);
}

export function decodeLog(bfPath: string): DecodedLog | null {
  const decoder = new BlackboxDecoder();
  const raw = new Uint8Array(fs.readFileSync(bfPath));
  const frames: BlackboxFrame[] = [];
  for (let offset = 0; offset < raw.length; offset += 1 << 20) {
    frames.push(...decoder.push(raw.slice(offset, offset + (1 << 20))));
  }
  const header = decoder.header;
  if (!header || frames.length < 64) return null;
  const index = (name: string) => header.fields.indexOf(name);
  const fields = {
    time: index('time'),
    gyro: [index('gyroADC[0]'), index('gyroADC[1]'), index('gyroADC[2]')],
    setpoint: [index('setpoint[0]'), index('setpoint[1]'), index('setpoint[2]')],
    motor: [index('motor[0]'), index('motor[1]'), index('motor[2]'), index('motor[3]')],
    vbat: index('vbatLatest'),
    amps: index('amperageLatest'),
  };
  if (fields.time < 0 || fields.gyro.some((i) => i < 0) || fields.motor.some((i) => i < 0)) return null;

  // gyro_scale 1.0 means the virtual FC already logs deg/s. Any other scale is
  // the standard Betaflight raw→rad/s factor; convert to deg/s.
  const gyroScaleRaw = headerFloat(header.values.gyro_scale, 1);
  const gyroScale = Math.abs(gyroScaleRaw - 1) < 1e-6 ? 1 : gyroScaleRaw * (180 / Math.PI);
  const [motorMin, motorMax] = (header.values.motorOutput ?? '0,2047')
    .split(',').map((value) => Number.parseInt(value, 10));
  const motorSpan = Math.max(1, (motorMax || 2047) - (motorMin || 0));

  const n = frames.length;
  const make = () => new Float64Array(n);
  const out: DecodedLog = {
    timesUs: make(),
    sampleHz: 0,
    segmentsSource: {
      gyro: [make(), make(), make()],
      setpoint: [make(), make(), make()],
      throttle: make(),
      motorTop: make(),
      vbatV: make(),
      ampsA: make(),
    },
  };
  for (let i = 0; i < n; i += 1) {
    const values = frames[i].values;
    out.timesUs[i] = values[fields.time];
    for (let axis = 0; axis < 3; axis += 1) {
      out.segmentsSource.gyro[axis][i] = values[fields.gyro[axis]] * gyroScale;
      out.segmentsSource.setpoint[axis][i] = fields.setpoint[axis] >= 0 ? values[fields.setpoint[axis]] : 0;
    }
    let sum = 0;
    let top = 0;
    for (const motorIndex of fields.motor) {
      const normalized = (values[motorIndex] - motorMin) / motorSpan;
      sum += normalized;
      if (normalized > top) top = normalized;
    }
    out.segmentsSource.throttle[i] = sum / 4;
    out.segmentsSource.motorTop[i] = top;
    out.segmentsSource.vbatV[i] = fields.vbat >= 0 ? values[fields.vbat] / 100 : 0;
    out.segmentsSource.ampsA[i] = fields.amps >= 0 ? values[fields.amps] / 100 : 0;
  }
  const spanUs = out.timesUs[n - 1] - out.timesUs[0];
  if (spanUs <= 0) return null;
  out.sampleHz = 1e6 / (spanUs / (n - 1));
  return out;
}

function sliceSegments(log: DecodedLog, windows: LogWindow[] | null): SignatureSegment[] {
  const ranges: Array<[number, number]> = [];
  if (!windows) {
    ranges.push([0, log.timesUs.length]);
  } else {
    for (const window of windows) {
      let start = 0;
      while (start < log.timesUs.length && log.timesUs[start] < window.startUs) start += 1;
      let end = start;
      while (end < log.timesUs.length && log.timesUs[end] <= window.endUs) end += 1;
      if (end - start >= 64) ranges.push([start, end]);
    }
  }
  const source = log.segmentsSource;
  return ranges.map(([start, end]) => ({
    sampleHz: log.sampleHz,
    gyro: source.gyro.map((axis) => axis.slice(start, end)) as SignatureSegment['gyro'],
    setpoint: source.setpoint.map((axis) => axis.slice(start, end)) as SignatureSegment['setpoint'],
    throttle: source.throttle.slice(start, end),
    motorTop: source.motorTop.slice(start, end),
    vbatV: source.vbatV.slice(start, end),
    ampsA: source.ampsA.slice(start, end),
  }));
}

export function signatureForFile(bfPath: string, windows: LogWindow[] | null): LabFlightSignature | null {
  const log = decodeLog(bfPath);
  if (!log) return null;
  return computeFlightSignature(sliceSegments(log, windows));
}

interface SideTelemetry {
  flightSpans?: FlightSpan[];
  blackbox?: LabFlightSignature;
  [key: string]: unknown;
}

function enrichRecord(
  record: LabVerdictRecord,
  pairs: BlackboxFilePair[],
  logCache: Map<string, DecodedLog | null>,
): number {
  let enriched = 0;
  for (const side of ['A', 'B'] as LabSide[]) {
    const telemetry = record.telemetry[side] as SideTelemetry | undefined;
    const spans = telemetry?.flightSpans;
    if (!telemetry || !Array.isArray(spans) || !spans.length) continue;
    const segments: SignatureSegment[] = [];
    for (const pair of pairs.filter((candidate) => candidate.modelId === record.modelId)) {
      const windows = spansToLogWindows(readJsonlIndex(pair.jsonlPath), spans);
      if (!windows.length) continue;
      if (!logCache.has(pair.bfPath)) logCache.set(pair.bfPath, decodeLog(pair.bfPath));
      const log = logCache.get(pair.bfPath);
      if (log) segments.push(...sliceSegments(log, windows));
    }
    const signature = computeFlightSignature(segments);
    if (signature) {
      telemetry.blackbox = signature;
      enriched += 1;
    }
  }
  return enriched;
}

/**
 * Attach per-side flight signatures to every verdict in a completed round
 * journal. Mutates the journal; returns how many sides were enriched.
 */
export function enrichJournalWithBlackbox(journal: LabRoundJournal, blackboxDir: string): number {
  const pairs = listBlackboxPairs(blackboxDir);
  if (!pairs.length) return 0;
  const logCache = new Map<string, DecodedLog | null>();
  let enriched = 0;
  for (const trial of journal.trials) {
    for (const record of trial.verdicts) enriched += enrichRecord(record, pairs, logCache);
  }
  for (const composite of journal.composites) {
    enriched += enrichRecord(composite.record, pairs, logCache);
  }
  return enriched;
}
