import { muLawToPcm16 } from "./audio-codec";

const FRAME = 160; // 20 ms of mono G.711 μ-law at 8 kHz
const MAX_SAMPLES = 30 * 8_000;
// Limit work on the synchronous media path even for a long, dense reference.
// Exhaustion leaves the result indeterminate.
const MAX_SAMPLE_PRODUCTS = 8_000_000;
const MIN_VARIANCE = 64 ** 2;
const MATCH_SQUARED = 0.86 ** 2;
// A close match may also be a reflected/requantized copy. It is insufficient
// to qualify independent speech.
const AMBIGUOUS_SQUARED = 0.82 ** 2;

/**
 * One private reference per readback, owned by the route for one playback
 * generation and sequence. Record in transmission order only on actual send.
 * A missing/indeterminate assessment must never qualify confirmation evidence.
 * This signal detects waveform replay; it cannot establish speaker identity.
 */
export class ConfirmationEchoReference {
  // Never evict the beginning of a long readback. Both edges are zero-padded
  // so a replay that includes a prefix or tail of silence can also match.
  #samples = new Int16Array(MAX_SAMPLES + 2 * FRAME);
  #length = 0;
  #audible = false;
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
    let power = 0;
    let min = 0;
    let max = 0;
    for (const sample of pcm) {
      sum += sample;
      power += sample * sample;
      min = Math.min(min, sample);
      max = Math.max(max, sample);
    }
    pcm.fill(0);
    this.#length += FRAME;
    const mean = sum / FRAME;
    const variance = power - sum * mean;
    const peak = Math.max(max - mean, mean - min);
    // A reference needs sustained variation. A click, constant level or
    // silence cannot establish that an incoming waveform is independent.
    this.#audible ||= variance >= Math.max(FRAME * MIN_VARIANCE, 4 * peak ** 2);
  }

  /** True for echo, false for a distinct waveform, undefined if inconclusive. */
  isLikelyEcho(input: Int16Array): boolean | undefined {
    if (
      this.#disposed ||
      !this.#audible ||
      !(input instanceof Int16Array) ||
      input.length < 80 ||
      input.length > FRAME
    )
      return undefined;

    const n = input.length;
    const half = Math.floor(n / 2);
    let inputSum = 0;
    let inputPower = 0;
    let tailSum = 0;
    let tailPower = 0;
    for (let i = 0; i < n; i++) {
      const value = input[i]!;
      inputSum += value;
      inputPower += value * value;
      if (i >= half) {
        tailSum += value;
        tailPower += value * value;
      }
    }
    const inputMean = inputSum / n;
    const inputVariance = inputPower - inputSum * inputMean;
    if (inputVariance < n * MIN_VARIANCE) return undefined;
    const centeredTailSum = tailSum - (n - half) * inputMean;
    const centeredTailPower =
      tailPower - 2 * inputMean * tailSum + (n - half) * inputMean ** 2;

    // Sliding zero-mean normalized cross-correlation over every offset.
    // Search the most recently played audio first. A signature match (or
    // index miss) cannot exclude copies distorted by a short reflection.
    const reference = this.#samples;
    const last = FRAME + this.#length - 1;
    let refSum = reference[last]!;
    let refPower = refSum * refSum;
    let refTailSum = 0;
    let refTailPower = 0;
    let ambiguous = false;
    let remaining = MAX_SAMPLE_PRODUCTS;
    for (let start = last; start > FRAME - n; start--) {
      const refMean = refSum / n;
      const refVariance = refPower - refSum * refMean;
      if (refVariance > 0) {
        remaining -= half;
        if (remaining < 0) return undefined;
        let dot = 0;
        for (let i = 0; i < half; i++) {
          dot += reference[start + i]! * input[i]!;
        }
        const headCovariance =
          dot - inputMean * (refSum - refTailSum) + refMean * centeredTailSum;
        const refTailVariance =
          refTailPower - 2 * refMean * refTailSum + (n - half) * refMean ** 2;
        // Cauchy–Schwarz bounds what the remainder could contribute.
        // Skip the remaining samples only if even that bound cannot match.
        const upperBound =
          Math.abs(headCovariance) +
          Math.sqrt(centeredTailPower * Math.max(0, refTailVariance));
        const normalizer = inputVariance * refVariance;
        if (upperBound ** 2 >= AMBIGUOUS_SQUARED * normalizer) {
          remaining -= n - half;
          if (remaining < 0) return undefined;
          for (let i = half; i < n; i++) {
            dot += reference[start + i]! * input[i]!;
          }
          const covariance = dot - inputMean * refSum;
          if (covariance ** 2 >= MATCH_SQUARED * normalizer) return true;
          if (covariance ** 2 >= AMBIGUOUS_SQUARED * normalizer)
            ambiguous = true;
        }
      }

      const entering = reference[start - 1]!;
      const enteringTail = reference[start + half - 1]!;
      const leaving = reference[start + n - 1]!;
      refSum += entering - leaving;
      refPower += entering * entering - leaving * leaving;
      refTailSum += enteringTail - leaving;
      refTailPower += enteringTail * enteringTail - leaving * leaving;
    }
    return ambiguous ? undefined : false;
  }

  /** Retirement is permanent, including for late onTransmitted callbacks. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#samples.fill(0);
    this.#samples = new Int16Array(0);
    this.#length = 0;
    this.#audible = false;
  }
}
