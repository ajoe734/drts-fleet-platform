import { muLawToPcm16 } from "./audio-codec";

const FRAME = 160; // 20 ms of mono G.711 μ-law at 8 kHz
const MAX_SAMPLES = 30 * 8_000;
// Keep a short, fixed suffix of actual output before each prompt. This
// includes earlier renderings, even if no ordinary response followed them.
const HISTORY_SAMPLES = 3 * 8_000;
// Limit work on the synchronous media path even for a long, dense reference.
// Exhaustion leaves the result indeterminate.
const MAX_SAMPLE_PRODUCTS = 8_000_000;
const MAX_REFLECTION_DELAY = 32; // 4 ms at 8 kHz
const MAX_EXTENDED_REFLECTION_DELAY = 240; // 30 ms at 8 kHz
const STAGE2_BUDGET_RESERVE = 480_000;
const PEAK_MIN_SEPARATION = 8;
const PEAK_MIN_R2 = 0.08;
const MIN_VARIANCE = 64 ** 2;
const MATCH_SQUARED = 0.86 ** 2;
// A close match may also be a reflected/requantized copy. It is insufficient
// to qualify independent speech.
const AMBIGUOUS_SQUARED = 0.82 ** 2;

// Energy explained by the least-squares fit y = a*x + b*z, where x and z
// are two delayed copies of the sent audio. All three are mean-centred.
// Collinear copies span only one direction (including a single-path echo).
function explainedEnergy(
  xx: number,
  xy: number,
  zz: number,
  zy: number,
  xz: number,
): number {
  if (xx <= 0) return zz > 0 ? (zy * zy) / zz : 0;
  const residualPower = zz - (xz * xz) / xx;
  const first = (xy * xy) / xx;
  if (residualPower <= 0) return first;
  const residualDot = zy - (xz * xy) / xx;
  return first + (residualDot * residualDot) / residualPower;
}

/** A call-local ring of transmitted G.711 bytes. Retain response boundaries
 * independently of packet sizes, without retaining provider events or IDs
 * for every delta. Old audio can only exclude a candidate. */
export class RecentCarrierAudio {
  #audio = new Uint8Array(HISTORY_SAMPLES);
  #starts = new Uint8Array(HISTORY_SAMPLES);
  #next = 0;
  #length = 0;
  #source: string | number | undefined;

  recordSent(source: string | number, chunk: Uint8Array): void {
    // Numbers identify local prompt sequences, strings provider responses.
    const start = Math.max(0, chunk.length - HISTORY_SAMPLES);
    for (let i = start; i < chunk.length; i++) {
      this.#starts[this.#next] = i === 0 && source !== this.#source ? 1 : 0;
      this.#audio[this.#next] = chunk[i]!;
      this.#next = (this.#next + 1) % HISTORY_SAMPLES;
    }
    this.#length = Math.min(HISTORY_SAMPLES, this.#length + chunk.length);
    this.#source = source;
  }

  beginReadback(): ConfirmationEchoReference {
    return new ConfirmationEchoReference(this.#responses());
  }

  *#responses(): Generator<Uint8Array> {
    const first =
      (this.#next + HISTORY_SAMPLES - this.#length) % HISTORY_SAMPLES;
    const ordered = new Uint8Array(this.#length);
    let start = 0;
    try {
      for (let i = 0; i < this.#length; i++) {
        const index = (first + i) % HISTORY_SAMPLES;
        if (i && this.#starts[index]) {
          yield ordered.subarray(start, i);
          start = i;
        }
        ordered[i] = this.#audio[index]!;
      }
      if (this.#length) yield ordered.subarray(start);
    } finally {
      ordered.fill(0);
    }
  }

  clear(): void {
    this.#audio.fill(0);
    this.#starts.fill(0);
    this.#length = this.#next = 0;
    this.#source = undefined;
  }
}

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
  #lastResponseId: string | symbol | undefined;
  #responseStart = 0;

  constructor(previousResponses: Iterable<Uint8Array> = []) {
    for (const response of previousResponses) {
      if (!this.#append(Symbol(), response)) break;
    }
    // Only recordSent on this playback can set #audible. The prefix has
    // no authority and shares the current comparison and storage limits.
  }

  recordSent(frame: Uint8Array): void {
    if (this.#disposed) return;
    if (!(frame instanceof Uint8Array) || frame.length !== FRAME) {
      // A gap or truncation destroys the correspondence with the sent leg.
      this.dispose();
      return;
    }
    if (!this.#append(undefined, frame)) return;
    const pcm = this.#samples.subarray(this.#length, this.#length + FRAME);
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
    const mean = sum / FRAME;
    const variance = power - sum * mean;
    const peak = Math.max(max - mean, mean - min);
    // A reference needs sustained variation. A click, constant level or
    // silence cannot establish that an incoming waveform is independent.
    this.#audible ||= variance >= Math.max(FRAME * MIN_VARIANCE, 4 * peak ** 2);
  }

  /** Provider deltas can have arbitrary packet boundaries. Keep contiguous
   * samples within a response, and preserve the silence-padded edges of
   * earlier playback. Follow-up audio can never qualify a missing prompt. */
  recordFollowUp(responseId: string, chunk: Uint8Array): boolean {
    if (!this.#audible) {
      this.dispose();
      return false;
    }
    return this.#append(responseId, chunk);
  }

  #append(responseId: string | symbol | undefined, chunk: Uint8Array): boolean {
    // The PBX does not measure the pause between responses. Keep both the
    // padded edges and the contiguous transition in the same bounded scan:
    //   ... tail | silence | head | silence | tail | full new response
    const boundary = this.#length > 0 && responseId !== this.#lastResponseId;
    const extra = boundary ? 4 * FRAME : 0;
    if (
      this.#disposed ||
      !(chunk instanceof Uint8Array) ||
      !chunk.length ||
      this.#length + extra + chunk.length > MAX_SAMPLES
    ) {
      this.dispose();
      return false;
    }
    if (boundary) {
      const end = FRAME + this.#length;
      this.#responseStart = end + extra;
      this.#samples.copyWithin(this.#responseStart - FRAME, end - FRAME, end);
      this.#length += extra;
    }
    this.#lastResponseId = responseId;
    const pcm = muLawToPcm16(chunk);
    const offset = FRAME + this.#length;
    this.#samples.set(pcm, offset);
    const headRemaining = this.#responseStart + FRAME - offset;
    if (headRemaining > 0)
      this.#samples.set(pcm.subarray(0, headRemaining), offset - 3 * FRAME);
    pcm.fill(0);
    this.#length += chunk.length;
    return true;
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
    const offsets = this.#length + n - 1;
    // A fit over a subset cannot have more residual energy than a fit
    // over the full frame. Use the middle 60% to rule out offsets cheaply,
    // then verify possible matches against every sample, including edges.
    // For short prompts the entire scan fits. This also avoids repeating
    // edge work for many equivalent matches in a periodic response.
    let trim =
      offsets * (n + MAX_EXTENDED_REFLECTION_DELAY) <= MAX_SAMPLE_PRODUCTS
        ? 0
        : Math.floor(n / 5);
    let middle = n - 2 * trim;
    let sum = 0,
      power = 0,
      middleSum = 0,
      middlePower = 0;
    for (let i = 0; i < n; i++) {
      const y = input[i]!;
      sum += y;
      power += y * y;
      if (i >= trim && i < n - trim) {
        middleSum += y;
        middlePower += y * y;
      }
    }
    const variance = power - (sum * sum) / n;
    if (variance < n * MIN_VARIANCE) return undefined;
    let middleVariance = middlePower - (middleSum * middleSum) / middle;
    // An echo cutting across a silent boundary can carry all its energy
    // at the edges. In that case screen the entire frame from the start.
    if (middleVariance < variance / 2) {
      trim = 0;
      middle = n;
      middleSum = sum;
      middleVariance = variance;
    }
    const minExplained = middleVariance - (1 - AMBIGUOUS_SQUARED) * variance;
    const matchExplained = middleVariance - (1 - MATCH_SQUARED) * variance;

    // Slide the reference backwards. Cover as many delays up to 30 ms as fit
    // in Stage 1 while reserving budget for Stage 2 when Stage 1 < 240.
    // No single-delay peak is required within slidingDelay: two paths can
    // partly cancel.
    const slidingDelay =
      offsets * (middle + MAX_EXTENDED_REFLECTION_DELAY) <= MAX_SAMPLE_PRODUCTS
        ? MAX_EXTENDED_REFLECTION_DELAY
        : Math.max(
            MAX_REFLECTION_DELAY,
            Math.min(
              MAX_EXTENDED_REFLECTION_DELAY,
              Math.floor(
                (MAX_SAMPLE_PRODUCTS - STAGE2_BUDGET_RESERVE) /
                  Math.max(1, offsets),
              ) - middle,
            ),
          );
    const needStage2 =
      slidingDelay < MAX_EXTENDED_REFLECTION_DELAY &&
      offsets * (middle + slidingDelay) <= MAX_SAMPLE_PRODUCTS;

    const reference = this.#samples;
    const last = FRAME + this.#length - 1;
    const first = FRAME - n + 1;
    const size = slidingDelay + 1;
    const sums = new Float64Array(2 * size);
    const powers = new Float64Array(2 * size);
    const dots = new Float64Array(2 * size);
    const variances = new Float64Array(2 * size);
    const covariances = new Float64Array(2 * size);
    const cross = new Float64Array(size);
    const matchedDelays = new Int16Array(size);
    // Each outgoing pair entered exactly 'middle' offsets ago. A product
    // of two signed PCM16 samples fits in int32. Reuse that exact product
    // so the same budget covers more offsets without skipping any delay.
    const edgeProducts = new Int32Array(middle * size);
    const allSums = needStage2 ? new Float64Array(offsets) : undefined;
    const allPowers = needStage2 ? new Float64Array(offsets) : undefined;
    const allDots = needStage2 ? new Float64Array(offsets) : undefined;
    const allVariances = needStage2 ? new Float64Array(offsets) : undefined;
    const allCovariances = needStage2 ? new Float64Array(offsets) : undefined;
    const inputMean = middleSum / middle;
    let refSum = 0;
    let refPower = 0;
    let lastNonzero = Infinity;
    let remaining = MAX_SAMPLE_PRODUCTS;
    let ambiguous = false;
    const peaks: Array<{ start: number; score: number }> = [];
    const peakMinScore = PEAK_MIN_R2 * middleVariance;
    let prevStart = last;
    let prevScore = -1;
    let prevRising = false;
    const considerPeak = (s: number, score: number) => {
      if (score < peakMinScore) return;
      const lastPeak = peaks[peaks.length - 1];
      if (lastPeak && lastPeak.start - s < PEAK_MIN_SEPARATION) {
        if (score > lastPeak.score) {
          lastPeak.start = s;
          lastPeak.score = score;
        }
        return;
      }
      peaks.push({ start: s, score });
    };
    for (let start = last; start > FRAME - n; start--) {
      const left = start + trim;
      const right = left + middle;
      const enter = reference[left]!;
      const leave = reference[right]!;
      refSum += enter - leave;
      refPower += enter * enter - leave * leave;
      const limit = Math.min(slidingDelay, last - start);
      let dot = 0;
      if (refPower > 0) {
        remaining -= middle;
        if (remaining < 0) return undefined;
        for (let i = trim; i < n - trim; i++)
          dot += reference[start + i]! * input[i]!;
      }
      const index = start % size;
      // Mirror the small ring so each delay has a contiguous lookup.
      sums[index] = sums[index + size] = refSum;
      powers[index] = powers[index + size] = refPower;
      dots[index] = dots[index + size] = dot;
      const mean = refSum / middle;
      const xx = refPower - refSum * mean;
      const xy = dot - refSum * inputMean;
      variances[index] = variances[index + size] = xx;
      covariances[index] = covariances[index + size] = xy;
      if (needStage2) {
        const offsetIdx = start - first;
        allSums![offsetIdx] = refSum;
        allPowers![offsetIdx] = refPower;
        allDots![offsetIdx] = dot;
        allVariances![offsetIdx] = xx;
        allCovariances![offsetIdx] = xy;
        const singleExplained = xx > 0 ? (xy * xy) / xx : 0;
        if (singleExplained < prevScore && prevRising) {
          considerPeak(prevStart, prevScore);
        }
        prevRising = singleExplained >= prevScore;
        prevStart = start;
        prevScore = singleExplained;
      }
      if (refPower) lastNonzero = start;
      if (lastNonzero > start + limit) continue;
      // Factor the first path once per offset. The residual dot product
      // must account for the remaining energy, even for a weak first path.
      const inversePower = xx > 0 ? 1 / xx : 0;
      const slope = xy * inversePower;
      const needed = minExplained - slope * xy;
      const extendedNeeded = matchExplained - slope * xy;
      remaining -= limit;
      if (remaining < 0) return undefined;
      const edge = (start % middle) * size;
      // Screen every sliding delay (1..slidingDelay). Keep the expensive
      // edge verification outside the sliding correlation loop.
      let matchCount = 0;
      for (let d = 1; d <= limit; d++) {
        const other = index + d;
        const entering = enter * reference[left + d]!;
        // Entirely silent windows may have skipped the lag loop. Their
        // outgoing product is zero even if the ring still holds older data.
        const leaving = leave === 0 ? 0 : edgeProducts[edge + d]!;
        edgeProducts[edge + d] = entering;
        const product = cross[d]! + entering - leaving;
        cross[d] = product;
        const xz = product - mean * sums[other]!;
        const residualPower = variances[other]! - xz * xz * inversePower;
        const residualDot = covariances[other]! - slope * xz;
        const dNeeded = d <= MAX_REFLECTION_DELAY ? needed : extendedNeeded;
        if (
          dNeeded <= 0 ||
          (residualPower > 0 &&
            residualDot * residualDot >= dNeeded * residualPower)
        ) {
          matchedDelays[matchCount++] = d;
        }
      }
      if (needed > 0 && extendedNeeded > 0 && matchCount === 0) continue;
      for (let m = needed <= 0 ? -1 : 0; m < matchCount; m++) {
        const d = m < 0 ? 0 : matchedDelays[m]!;
        const other = index + d;
        const otherSum = sums[other]!;
        remaining -= 2 * trim * 5;
        if (remaining < 0) return undefined;
        let sx = refSum,
          sz = otherSum;
        let px = refPower,
          pz = powers[other]!;
        let dx = dot,
          dz = dots[other]!,
          mix = d === 0 ? refPower : cross[d]!;
        for (let edge = 0; edge < 2 * trim; edge++) {
          const i = edge < trim ? edge : edge + middle;
          const x = reference[start + i]!;
          const z = reference[start + d + i]!;
          const y = input[i]!;
          sx += x;
          sz += z;
          px += x * x;
          pz += z * z;
          dx += x * y;
          dz += z * y;
          mix += x * z;
        }
        const fit = explainedEnergy(
          px - (sx * sx) / n,
          dx - (sx * sum) / n,
          pz - (sz * sz) / n,
          dz - (sz * sum) / n,
          mix - (sx * sz) / n,
        );
        if (fit >= MATCH_SQUARED * variance) return true;
        if (d <= MAX_REFLECTION_DELAY && fit >= AMBIGUOUS_SQUARED * variance)
          ambiguous = true;
      }
    }
    if (needStage2 && prevRising) considerPeak(prevStart, prevScore);
    if (needStage2 && peaks.length > 0) {
      peaks.sort((a, b) => b.score - a.score);
      // Stage 2: around all separated local single-path peaks, check remaining
      // extended reflection lags (slidingDelay + 1 .. 240) within the budget.
      for (let pi = 0; pi < peaks.length; pi++) {
        const p = peaks[pi]!.start;
        const pIdx = p - first;
        const sx = allSums![pIdx]!;
        const px = allPowers![pIdx]!;
        const dx = allDots![pIdx]!;
        const xx = allVariances![pIdx]!;
        const xy = allCovariances![pIdx]!;
        if (xx <= 0) continue;
        const xMean = sx / middle;
        const invXX = 1 / xx;
        const slope = xy * invXX;
        const needed = matchExplained - slope * xy;
        for (const dir of [-1, 1] as const) {
          const qStart = p + dir * (slidingDelay + 1);
          const qEnd = p + dir * MAX_EXTENDED_REFLECTION_DELAY;
          const lo = Math.max(first, Math.min(qStart, qEnd));
          const hi = Math.min(last, Math.max(qStart, qEnd));
          for (let q = lo; q <= hi; q++) {
            const qIdx = q - first;
            const pz = allPowers![qIdx]!;
            const zz = allVariances![qIdx]!;
            if (pz <= 0 || zz <= 0) continue;
            remaining -= middle;
            if (remaining < 0) return undefined;
            const sz = allSums![qIdx]!;
            const dz = allDots![qIdx]!;
            const zy = allCovariances![qIdx]!;
            let mix = 0;
            for (let i = trim; i < n - trim; i++) {
              mix += reference[p + i]! * reference[q + i]!;
            }
            const xz = mix - sz * xMean;
            const resPow = zz - xz * xz * invXX;
            const resDot = zy - slope * xz;
            if (
              needed <= 0 ||
              (resPow > 0 && resDot * resDot >= needed * resPow)
            ) {
              let fit: number;
              if (trim === 0) {
                fit = explainedEnergy(xx, xy, zz, zy, xz);
              } else {
                remaining -= 2 * trim * 5;
                if (remaining < 0) return undefined;
                let fsx = sx,
                  fsz = sz,
                  fpx = px,
                  fpz = pz,
                  fdx = dx,
                  fdz = dz,
                  fmix = mix;
                for (let e = 0; e < 2 * trim; e++) {
                  const i = e < trim ? e : e + middle;
                  const x = reference[p + i]!;
                  const z = reference[q + i]!;
                  const y = input[i]!;
                  fsx += x;
                  fsz += z;
                  fpx += x * x;
                  fpz += z * z;
                  fdx += x * y;
                  fdz += z * y;
                  fmix += x * z;
                }
                fit = explainedEnergy(
                  fpx - (fsx * fsx) / n,
                  fdx - (fsx * sum) / n,
                  fpz - (fsz * fsz) / n,
                  fdz - (fsz * sum) / n,
                  fmix - (fsx * fsz) / n,
                );
              }
              if (fit >= MATCH_SQUARED * variance) return true;
            }
          }
        }
      }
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
