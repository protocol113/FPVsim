/**
 * Incremental decoder for Betaflight Blackbox main (I/P) frames.
 *
 * The format is described by the log's own Field headers, so this decoder
 * does not hard-code a particular firmware field layout. It deliberately
 * emits raw numeric firmware values; presentation/unit conversion belongs
 * above this evidence boundary.
 */

export interface BlackboxFrame {
  type: 'I' | 'P';
  offset: number;
  values: number[];
}

interface FrameDefinition {
  names: string[];
  predictor: number[];
  encoding: number[];
}

export interface BlackboxHeader {
  fields: readonly string[];
  values: Readonly<Record<string, string>>;
}

class NeedMoreData extends Error {}

class ByteReader {
  constructor(readonly data: Uint8Array, public pos = 0) {}

  byte(): number {
    if (this.pos >= this.data.length) throw new NeedMoreData();
    return this.data[this.pos++];
  }

  unsignedVB(): number {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value >>> 0;
    }
    throw new Error('invalid variable-byte integer');
  }

  signedVB(): number {
    const value = this.unsignedVB();
    return (value >>> 1) ^ -(value & 1);
  }
}

function signed(value: number, bits: number): number {
  const sign = 2 ** (bits - 1);
  const mask = 2 ** bits;
  return value >= sign ? value - mask : value;
}

function readSignedLittleEndian(reader: ByteReader, bytes: number): number {
  let value = 0;
  for (let i = 0; i < bytes; i++) value += reader.byte() * 2 ** (8 * i);
  return signed(value, bytes * 8);
}

function readTag2_3S32(reader: ByteReader): number[] {
  let selector = reader.byte();
  const mode = selector >>> 6;
  if (mode === 0) return [signed((selector >>> 4) & 3, 2), signed((selector >>> 2) & 3, 2), signed(selector & 3, 2)];
  if (mode === 1) {
    const next = reader.byte();
    return [signed(selector & 15, 4), signed(next >>> 4, 4), signed(next & 15, 4)];
  }
  if (mode === 2) return [signed(selector & 63, 6), signed(reader.byte() & 63, 6), signed(reader.byte() & 63, 6)];
  const values: number[] = [];
  for (let i = 0; i < 3; i++, selector >>>= 2) values.push(readSignedLittleEndian(reader, (selector & 3) + 1));
  return values;
}

function readTag2_3SVariable(reader: ByteReader): number[] {
  let selector = reader.byte();
  const mode = selector >>> 6;
  if (mode === 0) return [signed((selector >>> 4) & 3, 2), signed((selector >>> 2) & 3, 2), signed(selector & 3, 2)];
  if (mode === 1) {
    const next = reader.byte();
    return [signed((selector & 0x3e) >>> 1, 5), signed(((selector & 1) << 4) | (next >>> 4), 5), signed(next & 15, 4)];
  }
  if (mode === 2) {
    const next = reader.byte();
    const last = reader.byte();
    return [signed(((selector & 63) << 2) | (next >>> 6), 8), signed(((next & 63) << 1) | (last >>> 7), 7), signed(last & 127, 7)];
  }
  const values: number[] = [];
  for (let i = 0; i < 3; i++, selector >>>= 2) values.push(readSignedLittleEndian(reader, (selector & 3) + 1));
  return values;
}

function readTag8_4S16(reader: ByteReader, dataVersion: number): number[] {
  let selector = reader.byte();
  const values = new Array<number>(4).fill(0);
  if (dataVersion < 2) {
    for (let i = 0; i < 4; i++, selector >>>= 2) {
      const mode = selector & 3;
      if (mode === 1) {
        const packed = reader.byte();
        values[i] = signed(packed & 15, 4);
        if (++i < 4) values[i] = signed(packed >>> 4, 4);
        selector >>>= 2;
      } else if (mode === 2) values[i] = signed(reader.byte(), 8);
      else if (mode === 3) values[i] = readSignedLittleEndian(reader, 2);
    }
    return values;
  }

  let nibble: number | null = null;
  for (let i = 0; i < 4; i++, selector >>>= 2) {
    const mode = selector & 3;
    if (mode === 0) continue;
    if (mode === 1) {
      if (nibble == null) {
        nibble = reader.byte();
        values[i] = signed(nibble >>> 4, 4);
      } else {
        values[i] = signed(nibble & 15, 4);
        nibble = null;
      }
    } else if (mode === 2) {
      if (nibble == null) values[i] = signed(reader.byte(), 8);
      else {
        const next = reader.byte();
        values[i] = signed(((nibble & 15) << 4) | (next >>> 4), 8);
        nibble = next;
      }
    } else if (nibble == null) {
      values[i] = signed((reader.byte() << 8) | reader.byte(), 16);
    } else {
      const middle = reader.byte();
      const next = reader.byte();
      values[i] = signed(((nibble & 15) << 12) | (middle << 4) | (next >>> 4), 16);
      nibble = next;
    }
  }
  return values;
}

function parseCsvNumbers(value: string | undefined): number[] {
  return value?.split(',').map((part) => Number.parseInt(part.trim(), 10)) ?? [];
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array<ArrayBuffer> {
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left);
  combined.set(right, left.length);
  return combined;
}

export class BlackboxDecoder {
  private pending = new Uint8Array();
  private definitionI: FrameDefinition | null = null;
  private definitionP: FrameDefinition | null = null;
  private previous: number[] | null = null;
  private previous2: number[] | null = null;
  private lastIteration = -1;
  private streamOffset = 0;
  private dataVersion = 2;
  private intervalI = 1;
  private intervalPNum = 1;
  private intervalPDenom = 1;
  private minThrottle = 0;
  private motorMin = 0;
  private vbatRef = 0;
  header: BlackboxHeader | null = null;

  field(frame: BlackboxFrame, name: string): number | undefined {
    if (!this.header) return undefined;
    const index = this.header.fields.indexOf(name);
    return index < 0 ? undefined : frame.values[index];
  }

  push(chunk: Uint8Array): BlackboxFrame[] {
    this.pending = concat(this.pending, chunk);
    if (!this.header && !this.readHeader()) return [];

    const frames: BlackboxFrame[] = [];
    const reader = new ByteReader(this.pending);
    while (reader.pos < reader.data.length) {
      const frameStart = reader.pos;
      const marker = String.fromCharCode(reader.byte());
      if (marker !== 'I' && marker !== 'P') {
        // Events and damaged bytes have no general length prefix. Drop history
        // and scan for the next independently decodable I-frame.
        this.previous = this.previous2 = null;
        this.lastIteration = -1;
        continue;
      }
      if (marker === 'P' && !this.previous) continue;

      try {
        const definition = marker === 'I' ? this.definitionI! : this.definitionP!;
        const skipped = marker === 'P' ? this.intentionallySkippedFrames() : 0;
        const values = this.readFrame(reader, definition, skipped);
        const iteration = values[0];
        const time = values[1];
        if (!Number.isFinite(iteration) || !Number.isFinite(time)
          || (this.lastIteration >= 0 && marker === 'P' && iteration <= this.lastIteration)) {
          this.previous = this.previous2 = null;
          this.lastIteration = -1;
          reader.pos = frameStart + 1;
          continue;
        }
        frames.push({ type: marker, offset: this.streamOffset + frameStart, values: values.slice() });
        if (marker === 'I') this.previous = this.previous2 = values;
        else {
          this.previous2 = this.previous;
          this.previous = values;
        }
        this.lastIteration = iteration;
      } catch (error) {
        if (!(error instanceof NeedMoreData)) throw error;
        reader.pos = frameStart;
        break;
      }
    }

    this.pending = this.pending.slice(reader.pos);
    this.streamOffset += reader.pos;
    return frames;
  }

  private readHeader(): boolean {
    let offset = 0;
    const text = new TextDecoder('ascii');
    const values: Record<string, string> = {};
    while (offset < this.pending.length) {
      if (this.pending[offset] !== 72) break; // H
      const newline = this.pending.indexOf(10, offset);
      if (newline < 0) return false;
      const line = text.decode(this.pending.subarray(offset + 2, newline));
      const colon = line.indexOf(':');
      if (colon >= 0) values[line.slice(0, colon)] = line.slice(colon + 1).trim();
      offset = newline + 1;
    }
    if (offset === this.pending.length) return false;

    const names = values['Field I name']?.split(',') ?? [];
    const iPredictor = parseCsvNumbers(values['Field I predictor']);
    const iEncoding = parseCsvNumbers(values['Field I encoding']);
    const pPredictor = parseCsvNumbers(values['Field P predictor']);
    const pEncoding = parseCsvNumbers(values['Field P encoding']);
    if (!names.length || iPredictor.length !== names.length || iEncoding.length !== names.length
      || pPredictor.length !== names.length || pEncoding.length !== names.length) {
      throw new Error('Blackbox header has incomplete I/P field definitions');
    }
    this.definitionI = { names, predictor: iPredictor, encoding: iEncoding };
    this.definitionP = { names, predictor: pPredictor, encoding: pEncoding };
    this.dataVersion = Number.parseInt(values['Data version'] ?? '2', 10);
    this.intervalI = Math.max(1, Number.parseInt(values['I interval'] ?? '1', 10));
    const pInterval = values['P interval'] ?? '1/1';
    const [num, denom] = pInterval.includes('/') ? pInterval.split('/') : ['1', pInterval];
    this.intervalPNum = Math.max(1, Number.parseInt(num, 10));
    this.intervalPDenom = Math.max(1, Number.parseInt(denom, 10));
    this.minThrottle = Number.parseInt(values.minthrottle ?? '0', 10);
    const motorOutput = parseCsvNumbers(values.motorOutput);
    this.motorMin = motorOutput[0] ?? this.minThrottle;
    this.vbatRef = Number.parseInt(values.vbatref ?? '0', 10);
    this.header = { fields: names, values };
    this.pending = this.pending.slice(offset);
    this.streamOffset += offset;
    return true;
  }

  private readFrame(reader: ByteReader, definition: FrameDefinition, skipped: number): number[] {
    const current = new Array<number>(definition.names.length).fill(0);
    for (let i = 0; i < current.length;) {
      if (definition.predictor[i] === 6) {
        current[i] = (this.previous?.[i] ?? 0) + skipped + 1;
        i++;
        continue;
      }
      const encoding = definition.encoding[i];
      if (encoding === 6) {
        let count = 1;
        while (count < 8 && i + count < current.length && definition.encoding[i + count] === 6) count++;
        const mask = count === 1 ? 1 : reader.byte();
        for (let j = 0; j < count; j++, i++) {
          const residual = count === 1 || (mask & (1 << j)) ? reader.signedVB() : 0;
          current[i] = this.predict(i, definition.predictor[i], residual, current);
        }
        continue;
      }
      const grouped = encoding === 7 ? readTag2_3S32(reader)
        : encoding === 8 ? readTag8_4S16(reader, this.dataVersion)
        : encoding === 10 ? readTag2_3SVariable(reader) : null;
      if (grouped) {
        for (const residual of grouped) {
          if (i >= current.length) break;
          current[i] = this.predict(i, definition.predictor[i], residual, current);
          i++;
        }
        continue;
      }
      const residual = encoding === 0 ? reader.signedVB()
        : encoding === 1 ? reader.unsignedVB()
        : encoding === 3 ? -signed(reader.unsignedVB() & 0x3fff, 14)
        : encoding === 9 ? 0
        : (() => { throw new Error(`unsupported Blackbox encoding ${encoding}`); })();
      current[i] = this.predict(i, definition.predictor[i], residual, current);
      i++;
    }
    return current;
  }

  private predict(index: number, predictor: number, residual: number, current: number[]): number {
    if (predictor === 0) return residual;
    if (predictor === 1) return residual + (this.previous?.[index] ?? 0);
    if (predictor === 2) return residual + (this.previous ? 2 * this.previous[index] - (this.previous2?.[index] ?? this.previous[index]) : 0);
    if (predictor === 3) return residual + (this.previous ? Math.trunc((this.previous[index] + (this.previous2?.[index] ?? this.previous[index])) / 2) : 0);
    if (predictor === 4) return residual + this.minThrottle;
    if (predictor === 5) {
      const motor0 = this.definitionI!.names.indexOf('motor[0]');
      return residual + (motor0 >= 0 ? current[motor0] : 0);
    }
    if (predictor === 8) return residual + 1500;
    if (predictor === 9) return residual + this.vbatRef;
    if (predictor === 10) return residual + (this.previous?.[1] ?? 0);
    if (predictor === 11) return residual + this.motorMin;
    throw new Error(`unsupported Blackbox predictor ${predictor}`);
  }

  private intentionallySkippedFrames(): number {
    if (this.lastIteration < 0) return 0;
    let skipped = 0;
    for (let index = this.lastIteration + 1; ; index++) {
      const shouldLog = ((index % this.intervalI) + this.intervalPNum - 1) % this.intervalPDenom < this.intervalPNum;
      if (shouldLog) return skipped;
      skipped++;
    }
  }
}
