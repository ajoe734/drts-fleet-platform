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

// Use the sums of adjacent pairs to screen long 20 ms frames. The squared
// residual after projection cannot exceed twice the original residual, even
// with phase cancellation. Each possible alignment has its own projection.
const HALF = FRAME / 2;
const BLOCK = 16;
const LAGS = MAX_EXTENDED_REFLECTION_DELAY - MAX_REFLECTION_DELAY;

// Upper bounds on |corr(x,z)| for pairs of transmitted windows. These do
// not depend on the caller. Maintain them once, as carrier samples arrive.
// Group by later window end and delay. Rounding up can only add checks.
class ReflectionBounds {
  #blocks: Uint8Array[] = [];
  #end = 0;
  #sums = new Float64Array(MAX_EXTENDED_REFLECTION_DELAY + 1);
  #powers = new Float64Array(MAX_EXTENDED_REFLECTION_DELAY + 1);
  #inverseNorms = new Float64Array(MAX_EXTENDED_REFLECTION_DELAY + 1);
  #cross = new Float64Array(2 * LAGS);
  #edges = new Float64Array(FRAME * LAGS);

  // The final, incomplete block and the padded tail are always verified
  // without a bound. A later provider delta can still extend either one.
  completedBlock(index: number): Uint8Array | undefined {
    return (index + 1) * BLOCK <= this.#end ? this.#blocks[index] : undefined;
  }

  extend(pcm: Int16Array, length: number) {
    const size = this.#sums.length;
    // Limit work even if a provider supplies an entire response at once.
    const stop = Math.min(
      length,
      this.#end + Math.floor(MAX_SAMPLE_PRODUCTS / (LAGS + 2)),
    );
    for (; this.#end < stop; ++this.#end) {
      const end = this.#end;
      // Advancing two samples slides the projected window by one pair.
      // Maintain both parities to cover odd sample delays and offsets.
      const i = FRAME + end;
      const enter = pcm[i]! + pcm[i - 1]!;
      const leave = end ? pcm[end]! + pcm[end - 1]! : 0;
      const at = end % size;
      const previous = (end + size - 2) % size;
      const sum = this.#sums[previous]! + enter - leave;
      const power = this.#powers[previous]! + enter * enter - leave * leave;
      this.#sums[at] = sum;
      this.#powers[at] = power;
      const xx = HALF * power - sum * sum;
      const inverseNorm = xx > 0 ? 1 / Math.sqrt(xx) : 0;
      this.#inverseNorms[at] = inverseNorm;
      if (!power && !leave) continue;
      const block = (this.#blocks[Math.floor(end / BLOCK)] ??= new Uint8Array(
        LAGS,
      ));
      const edge = (end % FRAME) * LAGS;
      const parity = (end % 2) * LAGS;
      const limit = Math.min(end, MAX_EXTENDED_REFLECTION_DELAY);
      for (let d = MAX_REFLECTION_DELAY + 1; d <= limit; d++) {
        const k = d - MAX_REFLECTION_DELAY - 1;
        const term = enter * (pcm[i - d]! + pcm[i - d - 1]!);
        const mix =
          this.#cross[parity + k]! +
          term -
          (leave ? this.#edges[edge + k]! : 0);
        this.#edges[edge + k] = term;
        this.#cross[parity + k] = mix;
        if (!xx) continue;
        const other = (end - d) % size;
        const xz = HALF * mix - sum * this.#sums[other]!;
        const bound = Math.ceil(
          255 * Math.abs(xz) * inverseNorm * this.#inverseNorms[other]!,
        );
        if (bound > block[k]!) block[k] = Math.min(255, bound);
      }
    }
  }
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
  #bounds: ReflectionBounds | undefined;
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
    // An incomplete response head still gets copied three frames back by
    // the next delta. Only index samples that can no longer change.
    const stable =
      headRemaining > chunk.length ? this.#length - 3 * FRAME : this.#length;
    (this.#bounds ??= new ReflectionBounds()).extend(this.#samples, stable);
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
    const long =
      offsets * (n + MAX_EXTENDED_REFLECTION_DELAY) > MAX_SAMPLE_PRODUCTS;
    // A fit over a subset cannot have more residual energy than a fit
    // over the full frame. Use the middle 60% to rule out offsets cheaply,
    // then verify possible matches against every sample, including edges.
    // For short prompts the entire scan fits. This also avoids repeating
    // edge work for many equivalent matches in a periodic response.
    let trim = long ? Math.floor(n / 5) : 0;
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
    if (n === FRAME && long)
      return this.#scanLongReadback(input, sum, variance);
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

    const reference = this.#samples;
    const last = FRAME + this.#length - 1;
    const size = MAX_EXTENDED_REFLECTION_DELAY + 1;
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
    const inputMean = middleSum / middle;
    let refSum = 0;
    let refPower = 0;
    let lastNonzero = Infinity;
    let remaining = MAX_SAMPLE_PRODUCTS;
    let ambiguous = false;
    for (let start = last; start > FRAME - n; start--) {
      const left = start + trim;
      const right = left + middle;
      const enter = reference[left]!;
      const leave = reference[right]!;
      refSum += enter - leave;
      refPower += enter * enter - leave * leave;
      const limit = Math.min(MAX_EXTENDED_REFLECTION_DELAY, last - start);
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
      // Screen every delay through 30 ms. Keep the expensive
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
    return ambiguous ? undefined : false;
  }

  // Full frames on long readbacks use a projection to exclude impossible
  // pairs. A surviving pair is always checked against the original PCM.
  #scanLongReadback(
    input: Int16Array,
    sum: number,
    variance: number,
  ): boolean | undefined {
    const pcm = this.#samples;
    const count = this.#length + FRAME - 1;
    const y = new Int32Array(HALF);
    let power = 0;
    for (let i = 0; i < HALF; i++) {
      const sample = input[i * 2]! + input[i * 2 + 1]!;
      y[i] = sample;
      power += sample * sample;
    }
    const projected = power - (sum * sum) / HALF;
    const near = projected - 2 * (1 - AMBIGUOUS_SQUARED) * variance;
    const far = projected - 2 * (1 - MATCH_SQUARED) * variance;
    if (near <= 0) return undefined;
    const strengths = new Float64Array(count);
    const maxima = new Float64Array(Math.ceil(count / BLOCK) + 1);
    const sums = new Float64Array(count);
    const energies = new Float64Array(count);
    const dots = new Float64Array(count);
    const edges = new Float64Array(FRAME * MAX_REFLECTION_DELAY);
    const cross = new Float64Array(2 * MAX_REFLECTION_DELAY);
    let remaining = MAX_SAMPLE_PRODUCTS;
    let ambiguous = false;
    const verify = (end: number, d: number) => {
      remaining -= FRAME * 5;
      if (remaining < 0) return undefined;
      let sx = 0,
        sz = 0,
        px = 0,
        pz = 0,
        dx = 0,
        dz = 0,
        mix = 0;
      for (let i = 0; i < FRAME; i++) {
        const x = pcm[end + 1 + i]!;
        const z = pcm[end + 1 + i - d]!;
        sx += x;
        sz += z;
        px += x * x;
        pz += z * z;
        dx += x * input[i]!;
        dz += z * input[i]!;
        mix += x * z;
      }
      const fit = explainedEnergy(
        px - (sx * sx) / FRAME,
        dx - (sx * sum) / FRAME,
        pz - (sz * sz) / FRAME,
        dz - (sz * sum) / FRAME,
        mix - (sx * sz) / FRAME,
      );
      if (fit >= MATCH_SQUARED * variance) return true;
      if (d <= MAX_REFLECTION_DELAY && fit >= AMBIGUOUS_SQUARED * variance)
        ambiguous = true;
      return false;
    };
    // Scan from the end. A short replay at the trailing edge can still be
    // identified on an otherwise over-budget prompt.
    const parityPower = [0, 0];
    for (let end = count - 1; end >= 0; end--) {
      const parity = end % 2;
      const first = end + 1;
      const enter = pcm[first]! + pcm[first + 1]!;
      const leave =
        end + 2 < count ? pcm[first + FRAME]! + pcm[first + FRAME + 1]! : 0;
      const sx = (sums[end + 2] ?? 0) + enter - leave;
      const px = parityPower[parity]! + enter * enter - leave * leave;
      parityPower[parity] = px;
      sums[end] = sx;
      const xx = px - (sx * sx) / HALF;
      energies[end] = xx;
      let xy = 0;
      if (xx > 0) {
        remaining -= HALF;
        if (remaining < 0) return undefined;
        for (let i = 0; i < HALF; i++)
          xy += (pcm[first + 2 * i]! + pcm[first + 2 * i + 1]!) * y[i]!;
        xy -= (sx * sum) / HALF;
        dots[end] = xy;
        const strength = Math.abs(xy) / Math.sqrt(xx * far);
        strengths[end] = strength;
        const index = Math.floor(end / BLOCK);
        maxima[index] = Math.max(maxima[index]!, strength);
        if (xy * xy >= near * xx) {
          const result = verify(end, 0);
          if (result !== false) return result;
        }
      }
      // When an all-zero window leaves the ring, its outgoing products
      // are also zero, even if their slots still hold an older product.
      if (!px && !leave) continue;
      const edge = (end % FRAME) * MAX_REFLECTION_DELAY;
      const base = parity * MAX_REFLECTION_DELAY;
      const limit = Math.min(MAX_REFLECTION_DELAY, count - 1 - end);
      if (px) remaining -= limit;
      if (remaining < 0) return undefined;
      for (let d = 1; d <= limit; d++) {
        const j = end + d;
        const term = enter
          ? enter * (pcm[first + d]! + pcm[first + d + 1]!)
          : 0;
        const mix =
          cross[base + d - 1]! + term - (leave ? edges[edge + d - 1]! : 0);
        edges[edge + d - 1] = term;
        cross[base + d - 1] = mix;
        if (xx === 0 || energies[j] === 0) continue;
        const xz = mix - (sx * sums[j]!) / HALF;
        const fit = explainedEnergy(xx, xy, energies[j]!, dots[j]!, xz);
        if (fit >= near) {
          const result = verify(j, d);
          if (result !== false) return result;
        }
      }
    }

    // For a pair with absolute projected correlations a,b to the caller
    // (scaled by the required energy), and mutual correlation at most r,
    // its fit is bounded above by (a²+b²+2abr)/(1-r²). Even a pair of weak
    // or inverted paths can matter when r is close to one.
    const bounds = this.#bounds;
    const last = new Int32Array(LAGS).fill(-FRAME);
    const mixes = new Float64Array(2 * LAGS);
    const products = new Float64Array(FRAME * LAGS);
    for (let start = 0; start < count; start += BLOCK) {
      const index = Math.floor(start / BLOCK);
      const a = maxima[index]!;
      const limit = Math.min(count, start + BLOCK);
      const block = bounds?.completedBlock(index);
      for (let k = 0; k < LAGS; k++) {
        const d = k + MAX_REFLECTION_DELAY + 1;
        if (limit <= d) break;
        const other = Math.max(0, Math.floor((start - d) / BLOCK));
        const b = Math.max(maxima[other]!, maxima[other + 1]!);
        const r = block ? block[k]! / 255 : 1;
        if (a * a + b * b + 2 * a * b * r < 1 - r * r - 1e-10) continue;
        for (let end = Math.max(d, start); end < limit; end++) {
          if (!energies[end] || !energies[end - d]) continue;
          const ax = strengths[end]!;
          const az = strengths[end - d]!;
          if (ax * ax + az * az + 2 * ax * az * r < 1 - r * r - 1e-10) continue;
          // Reuse the products shared by nearby surviving offsets.
          const prev = last[k]!;
          if (end - prev >= FRAME) {
            mixes[k] = mixes[k + LAGS] = 0;
          }
          remaining -= Math.min(FRAME, end - prev);
          if (remaining < 0) return undefined;
          for (let t = Math.max(prev + 1, end - FRAME + 1); t <= end; t++) {
            const pos = FRAME + t;
            const val =
              (pcm[pos]! + pcm[pos - 1]!) * (pcm[pos - d]! + pcm[pos - d - 1]!);
            const slot = (pos % FRAME) * LAGS + k;
            const parity = (pos % 2) * LAGS + k;
            mixes[parity] =
              mixes[parity]! +
              val -
              (end - prev >= FRAME ? 0 : products[slot]!);
            products[slot] = val;
          }
          last[k] = end;
          const xz =
            mixes[(end % 2) * LAGS + k]! - (sums[end]! * sums[end - d]!) / HALF;
          // A near-collinear pair has an ill-conditioned residual. Keep
          // the single-path evidence threshold for a full PCM check here:
          // projection alone may collapse two distinct reference windows.
          const xx = energies[end]!,
            zz = energies[end - d]!;
          const xy = dots[end]!,
            zy = dots[end - d]!;
          const significant =
            Math.max((xy * xy) / xx, (zy * zy) / zz) >= PEAK_MIN_R2 * projected;
          if (
            (significant && xz * xz >= (1 - 1e-10) * xx * zz) ||
            explainedEnergy(xx, xy, zz, zy, xz) >= far
          ) {
            const result = verify(end, d);
            if (result !== false) return result;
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
    this.#bounds = undefined;
    this.#samples.fill(0);
    this.#samples = new Int16Array(0);
    this.#length = 0;
    this.#audible = false;
  }
}
