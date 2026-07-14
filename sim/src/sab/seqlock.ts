/**
 * Seqlock over a SharedArrayBuffer region.
 *
 * Word 0 of the region (int32) is the sequence number. Payload starts at
 * byte offset 8 (keeps float64 payloads 8-byte aligned).
 *
 * Writer: seq -> odd, write payload, seq -> even (seq+2 overall).
 * Reader: read seq (must be even), copy payload, re-read seq; retry on
 * mismatch. Single-writer per region by design — no writer CAS needed.
 */

export const SEQLOCK_PAYLOAD_BYTE_OFFSET = 8;

export class SeqlockWriter {
  private seq: Int32Array;
  /** Raw payload view; index with the typed views you create over it. */
  readonly payloadF32: Float32Array;
  readonly payloadF64: Float64Array;
  readonly payloadU8: Uint8Array;
  readonly payloadU32: Uint32Array;

  constructor(sab: SharedArrayBuffer, byteOffset: number, byteLength: number) {
    this.seq = new Int32Array(sab, byteOffset, 1);
    const payloadOffset = byteOffset + SEQLOCK_PAYLOAD_BYTE_OFFSET;
    const payloadLength = byteLength - SEQLOCK_PAYLOAD_BYTE_OFFSET;
    this.payloadF32 = new Float32Array(sab, payloadOffset, payloadLength >> 2);
    this.payloadF64 = new Float64Array(sab, payloadOffset, payloadLength >> 3);
    this.payloadU8 = new Uint8Array(sab, payloadOffset, payloadLength);
    this.payloadU32 = new Uint32Array(sab, payloadOffset, payloadLength >> 2);
  }

  /** Run `fill` while the lock is held odd. Keep `fill` allocation-free. */
  write(fill: () => void): void {
    const s = Atomics.load(this.seq, 0);
    Atomics.store(this.seq, 0, s + 1); // odd: write in progress
    fill();
    Atomics.store(this.seq, 0, s + 2); // even: stable
  }
}

export class SeqlockReader {
  private seq: Int32Array;
  readonly payloadF32: Float32Array;
  readonly payloadF64: Float64Array;
  readonly payloadU8: Uint8Array;
  readonly payloadU32: Uint32Array;

  constructor(sab: SharedArrayBuffer, byteOffset: number, byteLength: number) {
    this.seq = new Int32Array(sab, byteOffset, 1);
    const payloadOffset = byteOffset + SEQLOCK_PAYLOAD_BYTE_OFFSET;
    const payloadLength = byteLength - SEQLOCK_PAYLOAD_BYTE_OFFSET;
    this.payloadF32 = new Float32Array(sab, payloadOffset, payloadLength >> 2);
    this.payloadF64 = new Float64Array(sab, payloadOffset, payloadLength >> 3);
    this.payloadU8 = new Uint8Array(sab, payloadOffset, payloadLength);
    this.payloadU32 = new Uint32Array(sab, payloadOffset, payloadLength >> 2);
  }

  /**
   * Copy a consistent payload snapshot via `copy` (which must read only from
   * the payload views into caller-owned storage). Returns false if no stable
   * snapshot could be taken in `maxRetries` attempts (caller keeps old data).
   */
  read(copy: () => void, maxRetries = 8): boolean {
    for (let i = 0; i < maxRetries; i++) {
      const s0 = Atomics.load(this.seq, 0);
      if (s0 & 1) continue; // writer active
      copy();
      const s1 = Atomics.load(this.seq, 0);
      if (s0 === s1) return true;
    }
    return false;
  }
}
