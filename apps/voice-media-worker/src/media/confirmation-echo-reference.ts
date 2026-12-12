import { muLawToPcm16 } from "./audio-codec";

const FRAME = 160; // 20 ms of mono G.711 μ-law at 8 kHz
const MAX_SAMPLES = 30 * 8_000;
const STRIDE = 16;
const MAX_COMPARISONS = 2_048;
const MIN_VARIANCE = 64 ** 2;
const MATCH_SQUARED = 0.86 ** 2;

// Sample across a short window at uneven intervals to avoid synchronizing
// with a periodic waveform. Relative polarity survives most gain changes.
// This signature is only an index. A match requires full PCM correlation.
const TAPS = [0, 3, 7, 12, 15, 20, 22, 27, 31, 36, 41, 43, 47, 52, 55, 60];
const SPAN = 61;
function signature(samples: Int16Array, offset: number): number {
  let mean = 0;
  for (const tap of TAPS) mean += samples[offset + tap]!;
  mean /= TAPS.length;
  let bits = 0;
  for (const tap of TAPS)
    bits = (bits << 1) | Number(samples[offset + tap]! > mean);
  return bits;
}

/**
 * One private reference per readback, owned by the route for one playback
 * generation and sequence. Record in transmission order only on actual send.
 * A missing/indeterminate assessment must never qualify confirmation evidence.
 * This signal detects waveform replay; it cannot establish speaker identity.
 */
export class ConfirmationEchoReference {
  // Never evict the beginning of a long readback. Private typed arrays hold
  // < 650 KiB including the lookup index and silent padding on both ends.
  #samples = new Int16Array(MAX_SAMPLES + 2 * FRAME);
  #heads = new Uint16Array(1 << 16);
  #links = new Uint16Array(MAX_SAMPLES / STRIDE + 1);
  #length = 0;
  #next = 0;
  #audible = false;
  #indexed = false;
  #disposed = false;

  recordSent(frame: Uint8Array): void {
    if (this.#disposed) return;
    if (
      !(frame instanceof Uint8Array) ||
      frame.length !== FRAME ||
      this.#length + FRAME > MAX_SAMPLES
    ) {
      // A gap or truncation destroys the correspondence with the sent leg.
      this.dispose();
      return;
    }
    const pcm = muLawToPcm16(frame);
    this.#samples.set(pcm, FRAME + this.#length);
    let sum = 0;
    let energy = 0;
    for (const sample of pcm) {
      sum += sample;
      energy += sample * sample;
    }
    pcm.fill(0);
    this.#audible ||= energy - (sum * sum) / FRAME >= FRAME * MIN_VARIANCE;
    this.#length += FRAME;

    // Adjacent carrier frames share one continuous sample clock. Index even
    // the windows spanning a packet boundary once the second half arrives.
    for (; this.#next + SPAN <= this.#length; this.#next += STRIDE) {
      const key = signature(this.#samples, FRAME + this.#next);
      if (!key) continue; // flat or silent
      const id = this.#next / STRIDE + 1;
      this.#links[id] = this.#heads[key]!;
      this.#heads[key] = id;
      this.#indexed = true;
    }
  }

  /** True for echo, false for a distinct waveform, undefined if inconclusive. */
  isLikelyEcho(input: Int16Array): boolean | undefined {
    if (
      this.#disposed ||
      !this.#audible ||
      !this.#indexed ||
      !(input instanceof Int16Array) ||
      input.length < 80 ||
      input.length > FRAME
    )
      return undefined;

    const n = input.length;
    let sum = 0;
    let energy = 0;
    for (const sample of input) {
      sum += sample;
      energy += sample * sample;
    }
    const variance = energy - (sum * sum) / n;
    if (variance < n * MIN_VARIANCE) return undefined;
    const mean = sum / n;
    const reference = this.#samples;
    // Absolute zero-mean normalized cross-correlation. Allow attenuation,
    // polarity inversion and small DC bias without trusting byte equality.
    function matches(start: number): boolean {
      let dot = 0;
      let total = 0;
      let power = 0;
      const base = FRAME + start;
      for (let i = 0; i < n; i++) {
        const value = reference[base + i]!;
        total += value;
        power += value * value;
        dot += value * input[i]!;
      }
      const refVariance = power - (total * total) / n;
      const covariance = dot - mean * total;
      return (
        refVariance > 0 &&
        covariance * covariance >= MATCH_SQUARED * variance * refVariance
      );
    }

    // A delayed onset or tail can overlap less than one complete signature.
    // Explicitly check offsets at the two zero-padded edges as well.
    for (let overlap = 1; overlap < n; overlap++) {
      if (matches(overlap - n) || matches(this.#length - overlap)) return true;
    }

    // Check every input phase against aligned reference anchors. Probe the
    // opposite polarity and one changed bit (e.g. after μ-law requantization).
    // Repetitive audio can produce many collisions. Stop with no decision
    // instead of blocking the media loop or silently trusting partial work.
    let remaining = MAX_COMPARISONS;
    let phases = 0;
    // Every phase gets an exact lookup at each anchor, plus tolerance for
    // one quantization bit across a central stride. This bounds the work
    // even for long readbacks containing repeated tones.
    const fuzzyStart = Math.floor((n - SPAN + 1 - STRIDE) / 2);
    for (let i = 0; i + SPAN <= n; i++) {
      const key = signature(input, i);
      if (!key) continue;
      phases |= 1 << (i % STRIDE);
      const bits = i >= fuzzyStart && i < fuzzyStart + STRIDE ? 16 : 0;
      for (let bit = -1; bit < bits; bit++) {
        const variant = bit < 0 ? key : key ^ (1 << bit);
        for (let polarity = 0; polarity <= 1; polarity++) {
          const bucket = polarity === 0 ? variant : variant ^ 0xffff;
          for (let id = this.#heads[bucket]!; id !== 0; id = this.#links[id]!) {
            if (--remaining < 0) return undefined;
            const start = (id - 1) * STRIDE - i;
            if (start >= 0 && start + n <= this.#length && matches(start))
              return true;
          }
        }
      }
    }
    return phases === 0xffff ? false : undefined;
  }

  /** Retirement is permanent, including for late onTransmitted callbacks. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#samples.fill(0);
    this.#heads.fill(0);
    this.#links.fill(0);
    this.#samples = new Int16Array(0);
    this.#heads = new Uint16Array(0);
    this.#links = new Uint16Array(0);
    this.#length = 0;
    this.#next = 0;
    this.#audible = false;
    this.#indexed = false;
  }
}
