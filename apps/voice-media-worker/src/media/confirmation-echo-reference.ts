import { muLawToPcm16, pcm16ToMuLaw } from "./audio-codec";

const FRAME = 160; // 20 ms of mono G.711 μ-law at 8 kHz
const MIN_INPUT = FRAME / 2;
// Extra samples inserted between responses in #append, including the
// duplicate tail used to check the contiguous transition.
const RESPONSE_BOUNDARY = 4 * FRAME;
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

// Whether that fit certainly stays below what is needed. Without divisions
// this settles all but a few pairs. The rest is up to the exact fit.
function fallsShort(
  xx: number,
  xy: number,
  zz: number,
  zy: number,
  xz: number,
  needed: number,
): boolean {
  const both = xx * zz;
  const det = both - xz * xz;
  return (
    xx > 0 &&
    det > 1e-6 * both &&
    xy * xy * zz + zy * zy * xx - 2 * xy * zy * xz < 0.999 * needed * det
  );
}

/** Products of n samples of x with those of y, for as many delays as fit into
 * the result. Four sums at a time, since each has to wait for its last term:
 * that takes a third of the time. G.711 products add up exactly in Float64. */
const PRODUCTS_AT_ONCE = 3;
const PAIR_COST = 6; // raw products per pair of delays in a fit, as measured
function products(
  x: Float64Array,
  y: Float64Array,
  n: number,
  into: Float64Array,
) {
  const size = into.length;
  let j = 0;
  for (; j + 4 <= size; j += 4) {
    let a = 0,
      b = 0,
      c = 0,
      d = 0;
    let next = y[j]!,
      after = y[j + 1]!,
      last = y[j + 2]!;
    for (let t = 0; t < n; t++) {
      const value = x[t]!;
      const now = next;
      next = after;
      after = last;
      last = y[j + 3 + t]!;
      a += value * now;
      b += value * next;
      c += value * after;
      d += value * last;
    }
    into[j] = a;
    into[j + 1] = b;
    into[j + 2] = c;
    into[j + 3] = d;
  }
  for (; j < size; j++) {
    let a = 0;
    for (let t = 0; t < n; t++) a += x[t]! * y[j + t]!;
    into[j] = a;
  }
}

// A strong two-path projection is one reason to check a third path.
// Destructive interference can make *all* pairs weak. Independently look
// for delayed copies in the sample differences, then fit the original PCM.
const PAIR_SCREEN = 0.75 ** 2;

// Finish the fast pair scan first so a definite replay takes precedence
// over an earlier ambiguous fit. Both scans share the same work budget.
class ReflectionCandidates {
  #anchors = new Set<number>();
  #uncertain = false;
  #intervals: { low: number; high: number; peak: number; magnitude: number }[] =
    [];

  constructor(private readonly clippedHead: number) {}

  // For y = sum(g_i x_i), <y,y> = sum(g_i <x_i,y>), even for
  // cancelling, inverted or correlated copies. In either linear projection
  // at least one unnormalised dot reaches a third of the input energy
  // for three unit-or-lower gains. Include a margin for G.711 rounding.
  // The original pair scan remains independent of gain.
  screenPath(start: number, dot: number, power: number) {
    if (this.#uncertain || Math.abs(dot) < 0.3 * power) return;
    // Starts arrive in descending order. Coalesce overlapping searches.
    const low = start - MAX_EXTENDED_REFLECTION_DELAY;
    const high = start + MAX_EXTENDED_REFLECTION_DELAY;
    const last = this.#intervals.at(-1);
    const magnitude = Math.abs(dot) / power;
    if (!last || high < last.low) {
      this.#intervals.push({ low, high, peak: start, magnitude });
      return;
    }
    last.low = low;
    if (magnitude > last.magnitude) {
      last.peak = start;
      last.magnitude = magnitude;
    }
  }

  consider(a: number, b: number, fit: number, variance: number) {
    if (this.#uncertain || fit < PAIR_SCREEN * variance) return;
    // A ring eviction is not a silence boundary. Definite matches have
    // already been checked. Preserve the original short-delay uncertainty
    // check, but avoid fitting additional paths to the artificial padding.
    const head = a >= RESPONSE_BOUNDARY ? RESPONSE_BOUNDARY + FRAME : FRAME;
    if (this.clippedHead && a < head && b < head + this.clippedHead) {
      if (b - a <= MAX_REFLECTION_DELAY && fit >= AMBIGUOUS_SQUARED * variance)
        this.#uncertain = true;
      return;
    }
    if (fit >= AMBIGUOUS_SQUARED * variance) {
      this.#uncertain = true;
      return;
    }
    if (a === b) return;
    // Check the entire neighbourhood of a, including this pair.
    this.#anchors.add(a);
    if (this.#anchors.size > 128) this.#uncertain = true;
  }

  // The same clipped fragment occurs twice: at the start, and as the
  // contiguous tail before the next response. A window spanning that
  // transition may still contain real subsequent audio.
  #onlyClippedHistory(pcm: Int16Array, start: number, n: number) {
    if (!this.clippedHead) return false;
    const end = FRAME + this.clippedHead;
    if (start < end) return true;
    const next = RESPONSE_BOUNDARY + end;
    if (start < RESPONSE_BOUNDARY || start >= next) return false;
    return !pcm.subarray(next, start + n).some(Boolean);
  }

  resolve(
    pcm: Int16Array,
    length: number,
    input: Int16Array,
    sum: number,
    variance: number,
    remaining: number,
  ): boolean | undefined {
    if (this.#uncertain) return undefined;
    const n = input.length;

    const delay = MAX_EXTENDED_REFLECTION_DELAY;
    const width = 2 * delay + 1;
    // Upper bound per fixed path: three products per window sample, then
    // one initial dot per lag and two products per sliding update.
    const cost = n * (2 + 3 * width) + delay * (n + 2 * width);
    const check = (anchor: number) => {
      remaining -= cost;
      if (remaining < 0) return undefined;
      const first = Math.max(FRAME - n + 1, anchor - delay);
      const last = Math.min(FRAME + length - 1, anchor + delay);
      return fitNeighbourhood(pcm, input, sum, variance, anchor, first, last);
    };
    for (const anchor of this.#anchors) {
      const result = check(anchor);
      if (result !== false) return result;
    }
    // First differences reduce the shared, slowly varying component of
    // delayed speech. Use these peaks only to seed full three-path fits.
    // No differentiated sample is used as proof of a match.
    if (!this.#intervals.length) return false;
    remaining -= n - 1;
    if (remaining < 0) return undefined;
    const delta = new Int32Array(n - 1);
    let energy = 0;
    for (let i = 1; i < n; i++) {
      const d = input[i]! - input[i - 1]!;
      delta[i - 1] = d;
      energy += d * d;
    }
    for (const { low, high, peak, magnitude } of this.#intervals) {
      const start = Math.max(low, FRAME - n + 1);
      const end = Math.min(high, FRAME + length - 1);
      // A common overtone can generate hundreds of difference peaks.
      // For weak intervals try to exclude the entire set before fitting.
      if (magnitude < 0.5) {
        remaining -= 2 * n * (end - start + 1 + 5);
        if (remaining < 0) return undefined;
        if (excludesThreePaths(pcm, input, sum, variance, start, end, peak))
          continue;
      }
      for (let a = start; a <= end; a++) {
        remaining -= 2 * (n - 1);
        if (remaining < 0) return undefined;
        let power = 0,
          dot = 0;
        for (let i = 0; i < n - 1; i++) {
          const d = pcm[a + i + 1]! - pcm[a + i]!;
          power += d * d;
          dot += d * delta[i]!;
        }
        // One peak suffices. Do not require the other two paths to
        // correlate individually with the mixture or with its differences.
        if (!power || dot * dot < (power * energy) / 9) continue;
        if (this.#anchors.has(a) || this.#onlyClippedHistory(pcm, a, n))
          continue;
        const result = check(a);
        if (result !== false) return result;
      }
    }
    return false;
  }
}

// For any centred probe v, a three-path return with each gain <= 1
// in magnitude must satisfy |v.y| <= 3 max_i |v.x_i| + |v.error|.
// Reduce the strongest common component of the probe, never of the
// input or stored PCM. Try twice, allowing 10% RMS error by Cauchy-Schwarz.
// If neither direction separates them, keep the interval for a full fit.
function excludesThreePaths(
  pcm: Int16Array,
  input: Int16Array,
  sum: number,
  variance: number,
  start: number,
  end: number,
  peak: number,
): boolean {
  const n = input.length;
  const probe = Float64Array.from(input, (sample) => sample - sum / n);
  for (let round = 0; round < 2; round++) {
    let sx = 0,
      xx = 0,
      xv = 0;
    for (let i = 0; i < n; i++) {
      const x = pcm[peak + i]!;
      sx += x;
      xx += x * x;
      xv += x * probe[i]!;
    }
    xx -= (sx * sx) / n;
    if (xx <= 0) return false;
    const scale = (0.5 * xv) / xx;
    let vy = 0,
      vv = 0;
    for (let i = 0; i < n; i++) {
      const v = probe[i]! - scale * (pcm[peak + i]! - sx / n);
      probe[i] = v;
      vy += v * input[i]!;
      vv += v * v;
    }
    let max = 0;
    for (let a = start; a <= end; a++) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += probe[i]! * pcm[a + i]!;
      if (Math.abs(dot) > max) {
        max = Math.abs(dot);
        peak = a;
      }
    }
    if (Math.abs(vy) > 3 * max + 0.1 * Math.sqrt(vv * variance)) return true;
  }
  return false;
}

// Three free gains and delays can reproduce the few strong low harmonics of
// any voiced speech over 60 ms, up to a correlation of 0.95. A copy also
// repeats everything below them. Whitening a window by its own short-term
// predictor weighs both alike.
const PREDICTOR_ORDER = 10;
const PREDICTOR_FLOOR = 1e-3; // of the power, against codec noise
// Below this share of the power only codec noise is left. Speech keeps at
// least 1/540, a steady tone at most 1/690. Nothing can be told from a tone.
const MIN_WHITENED = 1 / 600;
// At least one path of a return correlates by itself. Unrelated speech
// rarely does anywhere in two seconds of playback.
const WHITENED_PEAK = 0.18;
// The share of the fitted gains found in the whitened window, plus its
// correlation with the fitted copies. A clean copy reaches 2. Unrelated
// speech rarely exceeds 0.65, noisy or cut off copies rarely miss 0.9.
const WHITENED_EVIDENCE = 0.65;
// The 160 ms windows search everything we said, and somewhere in it another
// voice of the same pitch is bound to follow the caller. So take the copies
// away. An echo loses what could not be predicted from its own past, somebody
// else's words get ours on top: at least 0.68 of that power was left.
const MAX_UNEXPLAINED = 0.67;
// Loud hiss on an echo stays, too. It is known by its flat spectrum: hardly any
// of it can be predicted, but most of what the words of another voice leave.
// With hiss 18 dB below those words, 0.81 and more was left.
const MIN_HISS = 0.5; // unpredictable share of what is left
const MAX_UNEXPLAINED_HISS = 0.76;
// In a room, three paths can explain as little as this of the raw samples. The
// limits above are then lower: an echo left 0.8 of them, other words 0.92.
const MIN_EXPLAINED = 0.55;
const WEAK_FIT = 0.8;
const SILENT_SAMPLE = 16;

interface WhitenedWindow {
  filter: Float64Array;
  samples: Float64Array;
  start: number;
  end: number;
  energy: number;
  /** Turn raw products with the carrier into the whitened one: weights per
   * delay, then for the sum of the carrier, then for its samples from
   * PREDICTOR_ORDER before the window to as many after it. The latter are
   * zero in between, from `start` to PREDICTOR_ORDER before `end`. */
  weights: Float64Array;
  offset: number;
  edges: Float64Array;
}

// Whitens [first, end) by its own short-term predictor. The samples start
// where that has seen enough of the past.
function predict(
  input: ArrayLike<number>,
  first: number,
  end: number,
  P = PREDICTOR_ORDER,
) {
  let mean = 0;
  for (let i = first; i < end; i++) mean += input[i]! / (end - first);
  const r = new Float64Array(P + 1);
  for (let k = 0; k <= P; k++) {
    let product = 0;
    for (let i = first + k; i < end; i++)
      product += (input[i]! - mean) * (input[i - k]! - mean);
    r[k] = product;
  }
  // Levinson-Durbin recursion.
  const filter = new Float64Array(P + 1);
  filter[0] = 1;
  let error = r[0]! * (1 + PREDICTOR_FLOOR);
  for (let i = 1; i <= P; i++) {
    let dot = r[i]!;
    for (let k = 1; k < i; k++) dot += filter[k]! * r[i - k]!;
    const reflection = -dot / error;
    const before = filter.slice();
    for (let k = 1; k <= i; k++)
      filter[k] = before[k]! + reflection * before[i - k]!;
    error *= 1 - reflection * reflection;
  }
  const samples = new Float64Array(input.length);
  let energy = 0;
  for (let i = first + P; i < end; i++) {
    let sample = 0;
    for (let k = 0; k <= P; k++) sample += filter[k]! * (input[i - k]! - mean);
    samples[i] = sample;
    energy += sample * sample;
  }
  return { filter, samples, mean, power: r[0]!, energy };
}

// An echo can stop or start inside a packet. That step is not part of what
// we sent, so compare [start, end) only: without silence at either end, and
// without the samples whose prediction would reach across the step.
function whiten(input: Int16Array): WhitenedWindow | undefined {
  const P = PREDICTOR_ORDER;
  let first = 0;
  let end = input.length;
  while (first < end && Math.abs(input[first]!) <= SILENT_SAMPLE) first++;
  while (end > first && Math.abs(input[end - 1]!) <= SILENT_SAMPLE) end--;
  const start = first + P;
  const { filter, samples, mean, power, energy } = predict(input, first, end);
  if (!(energy > MIN_WHITENED * power)) return undefined;
  // Whitening both sides weighs the raw products at nearby delays by the
  // autocorrelation of the predictor. That is exact except where the
  // predictor would reach across either end of the window.
  const weights = new Float64Array(P + 1);
  let gain = 0;
  for (let k = 0; k <= P; k++) {
    gain += filter[k]!;
    for (let j = 0; j + k <= P; j++) weights[j]! += filter[k]! * filter[j + k]!;
  }
  const offset = -mean * gain * gain;
  const edges = new Float64Array(input.length + 2 * P);
  for (let i = -P; i < input.length + P; i++) {
    if (i === start) i = Math.max(i, end - P);
    let edge = i >= 0 && i < input.length ? -offset : 0;
    for (let k = 0; k <= P; k++) edge += filter[k]! * (samples[i + k] ?? 0);
    for (let k = -P; k <= P; k++)
      edge -= weights[Math.abs(k)]! * (input[i + k] ?? 0);
    edges[i + P] = edge;
  }
  return {
    filter,
    samples,
    start,
    end,
    energy,
    weights,
    offset,
    edges,
  };
}

/** The whitened product at delay a, from the raw ones and from the sum of the
 * carrier there. That takes about 60 multiplications instead of 1280. */
function whitenedProduct(
  pcm: Int16Array,
  { filter, samples, start, end, weights, offset, edges }: WhitenedWindow,
  a: number,
  raw: Float64Array,
  sum: number,
): number {
  const P = PREDICTOR_ORDER;
  const n = samples.length;
  let dot = 0;
  if (a < P) {
    // The raw products do not reach back this far.
    for (let i = start; i < end; i++)
      for (let k = 0; k <= P; k++)
        dot += samples[i]! * filter[k]! * (pcm[a + i - k] ?? 0);
    return dot;
  }
  dot = weights[0]! * raw[a]! + offset * sum;
  for (let k = 1; k <= P; k++) dot += weights[k]! * (raw[a - k]! + raw[a + k]!);
  for (let i = -P; i < n + P; i++) {
    if (i === start) i = Math.max(i, end - P);
    dot += edges[i + P]! * (pcm[a + i] ?? 0);
  }
  return dot;
}
const productCost = (a: number, { samples, start, end }: WhitenedWindow) =>
  a < PREDICTOR_ORDER
    ? (PREDICTOR_ORDER + 1) * (end - start)
    : 5 * PREDICTOR_ORDER + start + samples.length - end;

type Paths = readonly (readonly [at: number, gain: number])[];
/** Whether the input loses its unpredictable part along with these copies of
 * the carrier. `scale` lowers the limits for a weak fit. */
function explains(
  pcm: Int16Array,
  input: Int16Array,
  { start, end, energy }: WhitenedWindow,
  paths: Paths,
  scale: number,
): boolean {
  const rest = new Float64Array(input);
  for (const [at, gain] of paths)
    for (let i = 0; i < rest.length; i++) rest[i]! -= gain * pcm[at + i]!;
  const left = predict(rest, start - PREDICTOR_ORDER, end);
  rest.fill(0);
  left.samples.fill(0);
  const most =
    left.energy >= MIN_HISS * left.power
      ? MAX_UNEXPLAINED_HISS
      : MAX_UNEXPLAINED;
  // Nothing left at all has no prediction, and compares as NaN.
  return !(left.energy > scale * most * energy);
}

/** The products of all copies with each other and, last, with the target. Four
 * sums at a time here, too. */
function gram(copies: readonly Float64Array[], target: Float64Array) {
  const all = [...copies, target];
  const rows = copies.map(() => new Float64Array(all.length));
  for (const [i, x] of copies.entries())
    for (let j = i; j < all.length; j += 4) {
      const [y0, y1 = y0, y2 = y0, y3 = y0] = all.slice(j, j + 4);
      let a = 0,
        b = 0,
        c = 0,
        d = 0;
      for (let t = 0; t < x.length; t++) {
        const value = x[t]!;
        a += value * y0![t]!;
        b += value * y1![t]!;
        c += value * y2![t]!;
        d += value * y3![t]!;
      }
      [a, b, c, d].forEach((sum, k) => {
        if (j + k < all.length) rows[i]![j + k] = sum;
        if (j + k < copies.length) rows[j + k]![i] = sum;
      });
    }
  return rows;
}

/** The gains with which the copies come closest to the target. */
function solve(products: readonly Float64Array[]): number[] {
  // Eliminate one copy after the other, then solve backwards.
  const rows = products.map((row) => row.slice());
  const size = rows.length;
  // A copy of the copies before it adds nothing.
  const adds = (i: number) => rows[i]![i]! > 1e-9 * products[i]![i]!;
  for (let i = 0; i < size; i++)
    for (let j = i + 1; j < size; j++) {
      const ratio = adds(i) ? rows[j]![i]! / rows[i]![i]! : 0;
      for (let k = i; k <= size; k++) rows[j]![k]! -= ratio * rows[i]![k]!;
    }
  const gains = new Array<number>(size).fill(0);
  for (let i = size - 1; i >= 0; i--) {
    let rest = rows[i]![size]!;
    for (let k = i + 1; k < size; k++) rest -= rows[i]![k]! * gains[k]!;
    if (adds(i)) gains[i] = rest / rows[i]![i]!;
  }
  return gains;
}

/** The delays of these paths and those next to them, with the gains that fit
 * the whitened samples best. That makes a short filter of every path. */
function refit(
  pcm: Int16Array,
  { filter, samples, start, end }: WhitenedWindow,
  paths: Paths,
): Paths {
  const n = end - start;
  const copies = paths.flatMap(([at]) => {
    const copy = whitenedCarrier(pcm, filter, at - 1 + start, n + 2);
    return [0, 1, 2].map((i) => copy.subarray(i, i + n));
  });
  const gains = solve(gram(copies, samples.subarray(start, end)));
  return paths.flatMap(([at], i) =>
    [0, 1, 2].map((k) => [at - 1 + k, gains[3 * i + k]!] as const),
  );
}

function whitenedCarrier(
  pcm: Int16Array,
  filter: Float64Array,
  from: number,
  size: number,
) {
  const order = filter.length - 1;
  const copy = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    let sample = 0;
    for (let k = 0; k <= order; k++)
      sample += filter[k]! * (pcm[from + i - k] ?? 0);
    copy[i] = sample;
  }
  return copy;
}

// The carrier around one fixed path, whitened like the input. Offsets count
// from the first window of the neighbourhood.
class WhitenedCopies {
  readonly #copies: Float64Array;
  readonly #powers: Float64Array;
  readonly #dots: Float64Array;
  readonly #cross: Float64Array;
  readonly #length: number;
  readonly #energy: number;
  #mix = 0;

  constructor(
    pcm: Int16Array,
    first: number,
    size: number,
    private readonly anchor: number,
    { filter, samples, start, end, energy }: WhitenedWindow,
  ) {
    const length = (this.#length = end - start);
    this.#energy = energy;
    const copies = (this.#copies = new Float64Array(size + length));
    for (let i = 0; i < copies.length; i++)
      for (let k = 0; k <= PREDICTOR_ORDER; k++)
        copies[i]! += filter[k]! * pcm[first + start + i - k]!;
    this.#powers = new Float64Array(size);
    this.#dots = new Float64Array(size);
    this.#cross = new Float64Array(size);
    products(samples.subarray(start), copies, length, this.#dots);
    products(copies.subarray(anchor), copies, length, this.#cross);
    for (let j = 0; j < size; j++) {
      let power = 0;
      for (let i = 0; i < length; i++) power += copies[j + i]! ** 2;
      this.#powers[j] = power;
    }
  }

  // Slides the product of copies j and j + d, like the raw one.
  slide(j: number, d: number) {
    const copies = this.#copies;
    const n = this.#length;
    if (j)
      this.#mix +=
        copies[j + n - 1]! * copies[j + n - 1 + d]! -
        copies[j - 1]! * copies[j - 1 + d]!;
    else {
      this.#mix = 0;
      for (let i = 0; i < n; i++) this.#mix += copies[i]! * copies[i + d]!;
    }
  }

  // Whether the copies at the anchor, j and k make up the input with about
  // the gains fitted to the raw samples. A path that colours the echo keeps
  // the correlation but not the gains, so count both.
  explain(j: number, k: number, ga: number, gj: number, gk: number): boolean {
    const mix = this.#mix;
    const aa = this.#powers[this.anchor]!;
    const jj = this.#powers[j]!;
    const kk = this.#powers[k]!;
    const ay = this.#dots[this.anchor]!;
    const jy = this.#dots[j]!;
    const ky = this.#dots[k]!;
    const aj = this.#cross[j]!;
    const ak = this.#cross[k]!;
    const power =
      ga * ga * aa +
      gj * gj * jj +
      gk * gk * kk +
      2 * (ga * gj * aj + ga * gk * ak + gj * gk * mix);
    if (!(power > 0 && aa > 0)) return false;
    const gain = (ga * ay + gj * jy + gk * ky) / power;
    const explained =
      (ay * ay) / aa +
      explainedEnergy(
        jj - (aj * aj) / aa,
        jy - (aj * ay) / aa,
        kk - (ak * ak) / aa,
        ky - (ak * ay) / aa,
        mix - (aj * ak) / aa,
      );
    return gain + Math.sqrt(explained / this.#energy) >= WHITENED_EVIDENCE;
  }
}

// Fix one path x. Remove its projection from y and every neighbouring
// window, then solve for *both* remaining paths together. No threshold on
// the fit of any pair is needed. For each separation slide the raw cross
// product one sample at a time instead of fitting every triple from scratch.
// With a whitened input, find out instead whether any of these fits holds.
function fitNeighbourhood(
  pcm: Int16Array,
  input: Int16Array,
  sum: number,
  variance: number,
  anchor: number,
  first: number,
  last: number,
  cached?: {
    sum: Float64Array;
    power: Float64Array;
    dots: Float64Array;
    cross: Float64Array;
  },
  whitened?: WhitenedWindow,
): boolean | undefined {
  const n = input.length;
  let sx = 0,
    xx = 0,
    xy = 0;
  for (let i = 0; i < n; i++) {
    const x = pcm[anchor + i]!;
    sx += x;
    xx += x * x;
    xy += x * input[i]!;
  }
  xx -= (sx * sx) / n;
  if (xx <= 0) return false;
  xy -= (sx * sum) / n;
  const base = (xy * xy) / xx;
  const size = last - first + 1;
  // Scaled so that their products need no division for every pair.
  const sums = new Float64Array(size);
  const cross = new Float64Array(size);
  const sumScale = 1 / Math.sqrt(n);
  const crossScale = 1 / Math.sqrt(xx);
  const powers = new Float64Array(size);
  const dots = new Float64Array(size);
  for (let j = 0; j < size; j++) {
    let sz = 0,
      zz = 0,
      zy = 0,
      xz = 0;
    if (cached) {
      const k = first + j;
      sz = cached.sum[k + n]! - cached.sum[k]!;
      zz = cached.power[k + n]! - cached.power[k]!;
      zy = cached.dots[j]!;
      xz = cached.cross[j]!;
    } else {
      for (let i = 0; i < n; i++) {
        const z = pcm[first + j + i]!;
        sz += z;
        zz += z * z;
        zy += z * input[i]!;
        xz += z * pcm[anchor + i]!;
      }
    }
    xz -= (sx * sz) / n;
    sums[j] = sz * sumScale;
    cross[j] = xz * crossScale;
    powers[j] = zz - (sz * sz) / n - (xz * xz) / xx;
    dots[j] = zy - (sz * sum) / n - (xz * xy) / xx;
  }
  const copies =
    whitened && new WhitenedCopies(pcm, first, size, anchor - first, whitened);
  const carrier = new Float64Array(pcm.subarray(first, first + size + n));
  const starts = new Float64Array(
    Math.min(size - 1, MAX_EXTENDED_REFLECTION_DELAY),
  );
  products(carrier, carrier.subarray(1), n, starts);
  const needed = AMBIGUOUS_SQUARED * variance;
  let ambiguous = false;
  for (let d = 1; d <= starts.length; d++) {
    let mix = starts[d - 1]!;
    for (let j = 0; j < size - d; j++) {
      if (j)
        mix +=
          carrier[j + n - 1]! * carrier[j + n - 1 + d]! -
          carrier[j - 1]! * carrier[j - 1 + d]!;
      copies?.slide(j, d);
      const k = j + d;
      if (first + j === anchor || first + k === anchor) continue;
      const residual = mix - sums[j]! * sums[k]! - cross[j]! * cross[k]!;
      const pj = powers[j]!,
        pk = powers[k]!,
        dj = dots[j]!,
        dk = dots[k]!;
      if (fallsShort(pj, dj, pk, dk, residual, needed - base)) continue;
      const fit = base + explainedEnergy(pj, dj, pk, dk, residual);
      if (fit < needed) continue;
      if (copies) {
        const det = pj * pk - residual * residual;
        // Collinear copies share one gain.
        const gk = det > 0 ? (dk * pj - dj * residual) / det : 0;
        const gj = pj > 0 ? (dj - gk * residual) / pj : 0;
        const ga =
          (xy * crossScale - gj * cross[j]! - gk * cross[k]!) * crossScale;
        if (copies.explain(j, k, ga, gj, gk)) return true;
        continue;
      }
      if (fit >= MATCH_SQUARED * variance) return true;
      ambiguous = true;
    }
  }
  return ambiguous ? undefined : false;
}

interface Neighbourhood {
  /** Raw products of the carrier with the input and with the anchor. */
  dots: Float64Array;
  cross: Float64Array;
  /** Running sums of the carrier and of its squares. */
  sum: Float64Array;
  power: Float64Array;
}

/** Of the fits fitNeighbourhood would try, the closest one that is close enough,
 * and how much of the input it explains. */
function closestFit(
  pcm: Int16Array,
  input: Int16Array,
  inputSum: number,
  variance: number,
  anchor: number,
  first: number,
  { dots: sent, cross, sum, power }: Neighbourhood,
): { paths: Paths; explained: number } | undefined {
  const n = input.length;
  const size = sent.length;
  const self = anchor - first;
  const sx = sum[anchor + n]! - sum[anchor]!;
  const xx = power[anchor + n]! - power[anchor]! - (sx * sx) / n;
  if (xx <= 0) return undefined;
  const xy = sent[self]! - (sx * inputSum) / n;
  // Remove the path at the anchor from the others and from the input. Scale
  // what that takes to be subtracted without another division.
  const sums = new Float64Array(size);
  const parts = new Float64Array(size);
  const powers = new Float64Array(size);
  const dots = new Float64Array(size);
  for (let j = 0; j < size; j++) {
    const k = first + j;
    const sz = sum[k + n]! - sum[k]!;
    const xz = cross[j]! - (sx * sz) / n;
    sums[j] = sz / Math.sqrt(n);
    parts[j] = xz / Math.sqrt(xx);
    powers[j] = power[k + n]! - power[k]! - sums[j]! ** 2 - parts[j]! ** 2;
    dots[j] = sent[j]! - (sz * inputSum) / n - (xz * xy) / xx;
  }
  const carrier = new Float64Array(pcm.subarray(first, first + size + n));
  const starts = new Float64Array(
    Math.min(size - 1, MAX_EXTENDED_REFLECTION_DELAY),
  );
  products(carrier, carrier.subarray(1), n, starts);
  const base = (xy * xy) / xx;
  let least = MIN_EXPLAINED * variance;
  let closest: { paths: Paths; explained: number } | undefined;
  for (let d = 1; d <= starts.length; d++) {
    let mix = starts[d - 1]!;
    for (let j = 0, k = d; k < size; j++, k++) {
      if (j)
        mix +=
          carrier[j + n - 1]! * carrier[k + n - 1]! -
          carrier[j - 1]! * carrier[k - 1]!;
      const residual = mix - sums[j]! * sums[k]! - parts[j]! * parts[k]!;
      const pj = powers[j]!,
        pk = powers[k]!,
        dj = dots[j]!,
        dk = dots[k]!;
      if (fallsShort(pj, dj, pk, dk, residual, least - base)) continue;
      if (j === self || k === self) continue;
      const explained = base + explainedEnergy(pj, dj, pk, dk, residual);
      if (explained < least) continue;
      least = explained;
      // Collinear copies share one gain.
      const det = pj * pk - residual * residual;
      const gk = det > 0 ? (dk * pj - dj * residual) / det : 0;
      const gj = pj > 0 ? (dj - gk * residual) / pj : 0;
      const ga = (xy - (gj * parts[j]! + gk * parts[k]!) * Math.sqrt(xx)) / xx;
      closest = {
        paths: [
          [anchor, ga],
          [first + j, gj],
          [first + k, gk],
        ],
        explained,
      };
    }
  }
  return closest;
}

// Use the sums of adjacent pairs to screen long 20 ms frames. The squared
// residual after projection cannot exceed twice the original residual, even
// with phase cancellation. Each possible alignment has its own projection.
const HALF = FRAME / 2;
const BLOCK = 16;
const LAGS = MAX_EXTENDED_REFLECTION_DELAY - MAX_REFLECTION_DELAY;
// Cap synchronous ReflectionBounds indexing per #append call and per
// background event-loop turn so frame 1 after 3 s of history never stalls
// the carrier media path. 320 samples (2 frames, 20 blocks) catches up at
// +1 frame per 20 ms frame even under burst sends.
export const BOUNDS_STEP_SAMPLES = 2 * FRAME;
export const BOUNDS_STEP_PRODUCTS = BOUNDS_STEP_SAMPLES * (LAGS + 2);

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

  get indexedSamples(): number {
    return this.#end;
  }

  // The final, incomplete block and the padded tail are always verified
  // without a bound. A later provider delta can still extend either one.
  completedBlock(index: number): Uint8Array | undefined {
    return (index + 1) * BLOCK <= this.#end ? this.#blocks[index] : undefined;
  }

  extend(
    pcm: Int16Array,
    length: number,
    budget = BOUNDS_STEP_PRODUCTS,
  ): number {
    const size = this.#sums.length;
    let remaining = Math.min(budget, MAX_SAMPLE_PRODUCTS);
    let spent = 0;
    while (this.#end < length && remaining >= LAGS + 2) {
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
      ++this.#end;
      if (!power && !leave) {
        remaining -= 2;
        spent += 2;
        continue;
      }
      const block = (this.#blocks[Math.floor(end / BLOCK)] ??= new Uint8Array(
        LAGS,
      ));
      const edge = (end % FRAME) * LAGS;
      const parity = (end % 2) * LAGS;
      const limit = Math.min(end, MAX_EXTENDED_REFLECTION_DELAY);
      const cost = 2 + Math.max(0, limit - MAX_REFLECTION_DELAY);
      remaining -= cost;
      spent += cost;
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
    return spent;
  }

  dispose(): void {
    for (const block of this.#blocks) block?.fill(0);
    this.#blocks.length = 0;
    this.#sums.fill(0);
    this.#powers.fill(0);
    this.#inverseNorms.fill(0);
    this.#cross.fill(0);
    this.#edges.fill(0);
    this.#end = 0;
  }
}

// Overlap-save correlation. Each complex block carries two consecutive real
// blocks. A real caller kernel acts on both independently. Cache the forward
// transforms as carrier packets arrive, so a caller packet only needs one
// forward transform and one inverse per pair of blocks.
const FFT_SIZE = 1024;
const STRIDE = FFT_SIZE - FRAME;
// The two shortest stages use only additions and sign changes.
const FFT_PRODUCTS = 2 * FFT_SIZE * (Math.log2(FFT_SIZE) - 2);
const cos = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) =>
  Math.cos((2 * Math.PI * i) / FFT_SIZE),
);
const sin = Float64Array.from({ length: FFT_SIZE / 2 }, (_, i) =>
  Math.sin((2 * Math.PI * i) / FFT_SIZE),
);

// Combine the length-two and length-four butterflies. The only
// nontrivial twiddle is +/- i (exchange the two components and negate one).
function butterflies4(block: Float64Array, inverse: boolean) {
  const N = FFT_SIZE;
  for (let a = 0; a < N; a += 4) {
    const b = a + N;
    const r0 = block[a]!,
      r1 = block[a + 1]!,
      r2 = block[a + 2]!,
      r3 = block[a + 3]!;
    const i0 = block[b]!,
      i1 = block[b + 1]!,
      i2 = block[b + 2]!,
      i3 = block[b + 3]!;
    block[a] = r0 + r1 + r2 + r3;
    block[b] = i0 + i1 + i2 + i3;
    if (inverse) {
      block[a + 1] = r0 - r1 - i2 + i3;
      block[b + 1] = i0 - i1 + r2 - r3;
      block[a + 2] = r0 + r1 - r2 - r3;
      block[b + 2] = i0 + i1 - i2 - i3;
      block[a + 3] = r0 - r1 + i2 - i3;
      block[b + 3] = i0 - i1 - r2 + r3;
    } else {
      block[a + 1] = r0 + r2 - r1 - r3;
      block[b + 1] = i0 + i2 - i1 - i3;
      block[a + 2] = r0 - r2 + i1 - i3;
      block[b + 2] = i0 - i2 - r1 + r3;
      block[a + 3] = r0 - r2 - i1 + i3;
      block[b + 3] = i0 - i2 + r1 - r3;
    }
  }
}

// Forward decimation in frequency and inverse decimation in time use the
// same bit-reversed frequency order. Normalisation is done on extraction.
function transform(block: Float64Array) {
  const N = FFT_SIZE;
  for (let half = N / 2; half >= 4; half /= 2) {
    const step = N / (2 * half);
    for (let start = 0; start < N; start += 2 * half) {
      for (let a = start, k = 0; a < start + half; a++, k += step) {
        const b = a + half;
        const ar = block[a]!,
          ai = block[a + N]!,
          br = block[b]!,
          bi = block[b + N]!;
        const c = cos[k]!,
          s = sin[k]!;
        block[a] = ar + br;
        block[a + N] = ai + bi;
        block[b] = (ar - br) * c + (ai - bi) * s;
        block[b + N] = (ai - bi) * c - (ar - br) * s;
      }
    }
  }
  butterflies4(block, false);
}

// Takes two stages at a time, which halves the passes through memory. Every
// caller packet needs this for all that we sent.
function invert(block: Float64Array) {
  const N = FFT_SIZE;
  butterflies4(block, true);
  for (let half = 4; half < N; half *= 4) {
    const step = N / (4 * half);
    for (let start = 0; start < N; start += 4 * half) {
      for (let a = start, k = 0; a < start + half; a++, k += step) {
        const b = a + half,
          c = b + half,
          d = c + half;
        const c1 = cos[k]!,
          s1 = sin[k]!,
          c2 = cos[2 * k]!,
          s2 = sin[2 * k]!;
        const ar = block[a]!,
          ai = block[a + N]!,
          br = block[b]!,
          bi = block[b + N]!,
          cr = block[c]!,
          ci = block[c + N]!,
          dr = block[d]!,
          di = block[d + N]!;
        // a with b, and c with d.
        const re1 = br * c2 - bi * s2,
          im1 = bi * c2 + br * s2,
          re2 = dr * c2 - di * s2,
          im2 = di * c2 + dr * s2;
        // Then their sums, and their differences a quarter turn apart.
        const sumR = cr + re2,
          sumI = ci + im2,
          difR = cr - re2,
          difI = ci - im2;
        const re3 = sumR * c1 - sumI * s1,
          im3 = sumI * c1 + sumR * s1,
          re4 = difR * c1 - difI * s1,
          im4 = difI * c1 + difR * s1;
        block[a] = ar + re1 + re3;
        block[a + N] = ai + im1 + im3;
        block[c] = ar + re1 - re3;
        block[c + N] = ai + im1 - im3;
        block[b] = ar - re1 - im4;
        block[b + N] = ai - im1 + re4;
        block[d] = ar - re1 + im4;
        block[d + N] = ai - im1 - re4;
      }
    }
  }
}

const NEAR_FRAMES = 3;
const FAR_FRAMES = 8;
const MAX_NEAR_MS = 2000;
const MIN_WINDOWED_SPEECH = 10; // 200 ms of voiced packets, excluding pauses
const TURN_SAMPLES = FRAME * FAR_FRAMES;

// At most 192 neighbourhoods, each with <= 481 raw correlations and
// sharing a snapshot of at most eight packets with its sibling fits.
const MAX_PENDING_FITS = 192;
// Strongest whitened peaks of a 160 ms window to fit within every 30 ms.
const PEAKS_PER_NEIGHBOURHOOD = 2;
// Squared correlations from which a delay is a candidate, of the differences
// between samples and of the samples, and how many delays to screen at once.
const DIFFERENCE_SCREEN = 1 / 9;
const RAW_SCREEN = 0.55 ** 2;
const SCREENED_AT_ONCE = 32;
// What it takes to check the closest fit, in raw products per sample.
const CHECK_COST = 200;
// Share of the packet budget for fits, of which the costliest takes 2.5
// million. The others wait for the next packets.
const MAX_FIT_PRODUCTS = 4_000_000;
// Reusing cross products must not allow unbounded triple enumeration.
const MAX_FITS_PER_PACKET = 12;

// In a room that echoes more than it lets through, no three paths explain a
// return, and one of a few packets is over before any window is full. Still,
// its strongest path stays where it is for the whole turn, while another voice
// only resembles ours for a moment. So look at the whole turn once it pauses:
// first correlate two groups of its voiced packets with all that we said and
// keep the delays at which both agree best. Two packets in a row go to the
// same group, because they are alike anyway.
const GROUPED_PACKETS = 2;
const MIN_GROUP_AGREEMENT = 0.04;
// Raw products per delay. A packet may cost 8 million. This one takes 7,989,152
// at most: 30 seconds of reference, 64 packets and four delays to verify.
const AGREEMENT_COST = 16;
const KEPT_DELAYS = 4;
const DELAY_PEAK = 6; // samples to either side that belong to the same peak
// Then see how much of the turn each delay explains, counting only what two
// different packets have in common. 1 is a clean copy. A long predictor also
// takes the formants away that two voices share, a short one leaves the loud
// part of the spectrum in place. A return passes both.
const TURN_PREDICTOR_ORDERS = [2, 16];
// The limits go by the number of voiced packets, and the second ones are for
// the pairs that do not follow each other. Of 8,692 real answers, whole or cut
// short, none came closer than to three quarters of either.
const TURN_AGREEMENT = [1, 1, 1, 0.15, 0.11, 0.105, 0.105, 0.105, 0.15];
const APART_AGREEMENT = [
  1, 1, 1, 0.21, 0.12, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.05,
];
// An answer right after the readback can have the end of that on the line. Our
// voice may then outweigh a quiet caller where both are whitened. But of what
// is heard, an echo of 10 % is no more than 0.03.
const MIN_HEARD_SHARE = 0.05;
const MAX_TURN_PACKETS = 64; // An echo shows long before 1.3 seconds.
// What we said is not more than 30 dB louder when it comes back.
const MAX_ECHO_GAIN = 1_000;
// Within a word it is quiet for less than that.
const PAUSE_PACKETS = 3;
interface PendingFit {
  input: Int16Array;
  sum: number;
  variance: number;
  anchor: number;
  left: number;
  dots: Float64Array;
  lagCost: number;
  whitened: WhitenedWindow | undefined;
}

class AnswerEchoScan {
  readonly #fits: PendingFit[] = [];
  readonly #spectra: Float64Array[] = [];
  readonly #kernel = new Float64Array(2 * FFT_SIZE);
  readonly #scratch = new Float64Array(2 * FFT_SIZE);
  readonly #sum = new Float64Array(MAX_SAMPLES + 2 * FRAME + 1);
  readonly #power = new Float64Array(this.#sum.length);
  readonly #deltaPower = new Float64Array(this.#sum.length);
  // Raw products of the last 60 ms and 160 ms at every delay, and the running
  // power of the carrier whitened like the window being scanned.
  readonly #near = new Float64Array(this.#sum.length);
  readonly #far = new Float64Array(this.#sum.length);
  readonly #whitenedPower = new Float64Array(this.#sum.length);
  readonly #input = new Int16Array(TURN_SAMPLES);
  readonly #arrivals = new Float64Array(FAR_FRAMES);
  readonly #dots: Float64Array[] = [];
  #spare: Float64Array | undefined;
  #count = 0;
  #speech = 0;
  #strictChecks = 0;
  #strictSkipped = 0;
  #requiredProjections = 0;
  readonly #pending: Int16Array[] = [];
  #voiced = 0;
  #indexed = 0;
  #remaining = 0;
  // Raw products of the two groups at every delay, counted from the start of
  // the turn, and those of the turn with itself up to two samples apart.
  readonly #groups = [0, 1].map(() => new Float64Array(this.#sum.length));
  readonly #own = new Float64Array(3);
  // The turn itself, and which of its packets are voiced.
  readonly #turn = new Int16Array(MAX_TURN_PACKETS * FRAME);
  readonly #turnPackets: number[] = [];
  #turnStart = 0;
  #compared = 0;

  constructor(
    private readonly pcm: Int16Array,
    private readonly sentAt: Float64Array,
    private readonly historyLength: number,
  ) {}

  #block(start: number) {
    const block = new Float64Array(2 * FFT_SIZE);
    block.set(this.pcm.subarray(start, start + FFT_SIZE));
    block.set(
      this.pcm.subarray(start + STRIDE, start + STRIDE + FFT_SIZE),
      FFT_SIZE,
    );
    transform(block);
    this.#spectra.push(block);
  }

  extend(stable: number) {
    // An incomplete follow-up head may still change. Keep its transforms
    // out of the cache. Changing the reference during a turn invalidates
    // the accumulated correlations, never just the prefix of the turn.
    if (this.#count) {
      this.reset();
      this.#count = -1;
    }
    const size = FRAME + stable;
    const before = this.#spectra.length;
    const samples = size - this.#indexed;
    // A nonconstant adjacent-pair projection costs HALF products in
    // #scanLongReadback. Unequal final pairs prove a nonconstant window.
    // Count only complete, stable windows outside reusable history. Above
    // budget the strict scan can still find echo, but cannot return false.
    const first = Math.max(this.#indexed, 2 * FRAME + this.historyLength - 1);
    for (let i = first; i < size; i++) {
      if (
        this.pcm[i]! + this.pcm[i - 1]! !==
        this.pcm[i - 2]! + this.pcm[i - 3]!
      )
        this.#requiredProjections++;
    }
    let start = this.#spectra.length * 2 * STRIDE;
    while (start + STRIDE + FFT_SIZE <= size) {
      this.#block(start);
      start += 2 * STRIDE;
    }
    this.#prefix(size);
    return 2 * samples + (this.#spectra.length - before) * FFT_PRODUCTS;
  }

  #prefix(stop: number) {
    for (let i = this.#indexed; i < stop; i++) {
      const x = this.pcm[i]!,
        d = x - (this.pcm[i - 1] ?? 0);
      this.#sum[i + 1] = this.#sum[i]! + x;
      this.#power[i + 1] = this.#power[i]! + x * x;
      this.#deltaPower[i + 1] = this.#deltaPower[i]! + d * d;
    }
    this.#indexed = stop;
  }

  #correlate(input: Int16Array, size: number, dots: Float64Array) {
    const N = FFT_SIZE,
      y = this.#kernel,
      z = this.#scratch;
    const blocks = Math.ceil(size / (2 * STRIDE));
    const cached = this.#spectra.length;
    this.#remaining -=
      (1 + blocks - cached) * FFT_PRODUCTS + blocks * (FFT_PRODUCTS + 4 * N);
    if (this.#remaining < 0) return false;
    y.fill(0);
    y.set(input);
    transform(y);
    for (let j = 0; j < blocks; j++) {
      const start = j * 2 * STRIDE;
      if (j >= cached) this.#block(start);
      const x = this.#spectra[j]!;
      for (let i = 0; i < N; i++) {
        z[i] = x[i]! * y[i]! + x[i + N]! * y[i + N]!;
        z[i + N] = x[i + N]! * y[i]! - x[i]! * y[i + N]!;
      }
      invert(z);
      // G.711 decodes to multiples of four. Rounding back to integer
      // products removes FFT noise before centring or accumulating.
      for (let i = 0; i < STRIDE; i++) {
        dots[start + i] = Math.round(z[i]! * (1 / N));
        dots[start + i + STRIDE] = Math.round(z[i + N]! * (1 / N));
      }
    }
    this.#spectra.length = cached;
    return true;
  }

  #clearPending() {
    for (const packet of this.#pending) packet.fill(0);
    this.#pending.length = 0;
  }

  // The 160 ms window moves on by one packet. So its products at a delay are
  // those at one packet less before, without the oldest and with the newest.
  // They are exact, and three arrays are read instead of eight. In the same
  // pass, the newest join a group that counts from the start of the turn.
  // Until 120 ms are sent, all that we said is shorter than the window. Reading
  // past its end would leave NaN behind where a reset does not reach.
  #slide(
    newest: Float64Array,
    oldest: Float64Array | undefined,
    group: { products: Float64Array; since: number } | undefined,
  ) {
    const far = this.#far;
    const ahead = TURN_SAMPLES - FRAME;
    let i = newest.length - ahead - 1;
    if (group) {
      const { products, since } = group;
      const first = Math.max(FRAME, since - ahead);
      for (; i >= first; i--) {
        const product = newest[i + ahead]!;
        far[i] = far[i - FRAME]! - (oldest ? oldest[i - FRAME]! : 0) + product;
        products[i + ahead - since]! += product;
      }
      const stop = Math.min(first + ahead, newest.length);
      for (let k = since; k < stop; k++) products[k - since]! += newest[k]!;
    }
    for (; i >= FRAME; i--)
      far[i] =
        far[i - FRAME]! -
        (oldest ? oldest[i - FRAME]! : 0) +
        newest[i + ahead]!;
    for (let i = 0; i < FRAME && i + ahead < newest.length; i++) {
      far[i] = 0;
      for (const [k, dots] of this.#dots.entries())
        far[i]! += dots[i + ahead - k * FRAME]!;
    }
  }

  // After seven quiet packets even the longest future window starts
  // after the last voiced packet. Spend this packet's budget on at most
  // one strict check. A mid-answer pause cannot retire a future long turn.
  get #quietForStrictCheck() {
    return (this.#voiced & ((1 << (FAR_FRAMES - 1)) - 1)) === 0;
  }

  #checkPending(reference: ConfirmationEchoReference) {
    const packet = this.#pending.pop();
    if (!packet) return;
    if (this.#requiredProjections * HALF > MAX_SAMPLE_PRODUCTS) {
      // Too dense a reference to even attempt the strict scan within
      // budget is not evidence of an echo -- unlike a confirmed match or a
      // genuinely ambiguous one (`isLikelyEcho` actually ran and could not
      // rule it out), both of which must still poison this turn. Count it
      // separately so a readback too long to exhaustively verify can never
      // by itself force a real, independent short answer to be discarded.
      if (this.#strictChecks >= 0) this.#strictSkipped++;
    } else if (reference.isLikelyEcho(packet) === false) {
      this.#strictChecks++;
    } else {
      this.#strictChecks = -1;
      this.#clearPending();
    }
    packet.fill(0);
  }

  canIsolate() {
    return (
      this.#count > 0 &&
      this.#fits.length === 0 &&
      this.#speech > 0 &&
      (this.#speech >= MIN_WINDOWED_SPEECH ||
        this.#strictChecks + this.#strictSkipped === this.#speech)
    );
  }

  #wipe({ input, dots, whitened }: PendingFit) {
    input.fill(0);
    dots.fill(0);
    whitened?.samples.fill(0);
    whitened?.edges.fill(0);
  }

  reset() {
    this.#clearPending();
    for (const fit of this.#fits) this.#wipe(fit);
    this.#fits.length = 0;
    this.#speech = 0;
    this.#strictChecks = 0;
    this.#strictSkipped = 0;
    this.#count = 0;
    this.#voiced = 0;
    this.#input.fill(0);
    this.#kernel.fill(0);
    this.#scratch.fill(0);
    const size = this.#dots[0]?.length ?? 0;
    for (const products of [
      this.#near,
      this.#far,
      this.#whitenedPower,
      ...this.#groups,
    ])
      products.fill(0, 0, size);
    this.#own.fill(0);
    this.#turn.fill(0);
    this.#turnPackets.length = 0;
    this.#compared = 0;
    this.#dots.length = 0;
    this.#spare = undefined;
  }

  // False permits continued collection only. The turn cannot qualify
  // until canIsolate also confirms that every deferred fit cleared.
  check(
    input: Int16Array,
    voiced: boolean,
    length: number,
    now: number,
    reference: ConfirmationEchoReference,
    quietPacketsLeft: number,
  ): boolean | undefined {
    if (
      this.#count < 0 ||
      input.length !== FRAME ||
      !Number.isFinite(now) ||
      (this.#count > 0 && now < this.#arrivals[FAR_FRAMES - 1]!)
    )
      return undefined;
    this.#remaining = MAX_SAMPLE_PRODUCTS;
    this.#count++;
    this.#voiced = (this.#voiced << 1) | Number(voiced);
    this.#arrivals.copyWithin(0, 1);
    this.#arrivals[FAR_FRAMES - 1] = now;
    if (this.#quietForStrictCheck) {
      // A strict short-answer scan owns a whole packet. Keep its original
      // deadline even when there are outstanding window checks.
      if (this.#pending.length && this.#pending.length > quietPacketsLeft) {
        this.#checkPending(reference);
        return false;
      }
      return this.#drainFits();
    }
    if (voiced) {
      this.#speech++;
      if (this.#speech === MIN_WINDOWED_SPEECH) this.#clearPending();
      else if (this.#speech < MIN_WINDOWED_SPEECH && this.#strictChecks >= 0)
        this.#pending.push(input.slice());
    }
    const end = FRAME + length;
    const size = end + FRAME;
    const indexed = this.#indexed;
    this.#remaining -= 2 * (size - indexed);
    this.#prefix(size);
    this.#indexed = indexed;
    this.#input.copyWithin(0, FRAME);
    this.#input.set(input, TURN_SAMPLES - FRAME);
    const dots = this.#spare ?? new Float64Array(size);
    if (dots.length !== size) return undefined;
    let sum = 0,
      power = 0;
    for (const x of input) {
      sum += x;
      power += x * x;
    }
    this.#remaining -= FRAME;
    if (power === 0) dots.fill(0);
    else if (!this.#correlate(input, size, dots)) return undefined;
    this.#dots.unshift(dots);
    this.#spare = this.#dots[FAR_FRAMES];
    this.#dots.length = Math.min(this.#dots.length, FAR_FRAMES);
    this.#slide(dots, this.#spare, voiced ? this.#join(input) : undefined);

    if (voiced) {
      const variance = power - (sum * sum) / FRAME;
      if (variance < FRAME * MIN_VARIANCE) return undefined;
    } else if (
      this.#compared < this.#turnPackets.length &&
      // Nobody asks again if the lead to an answer is unsure. Saying so would
      // only forget what was heard, before the windows across the pause fill.
      quietPacketsLeft !== Infinity &&
      (quietPacketsLeft <= 0 || (this.#voiced & (2 ** PAUSE_PACKETS - 1)) === 0)
    ) {
      // The turn may end here. At the last of its quiet packets it does.
      this.#compared = this.#turnPackets.length;
      if (this.#turnReturns(end) !== false) return undefined;
    }
    for (const frames of [NEAR_FRAMES, FAR_FRAMES]) {
      // The elapsed speech span includes internal sub-VAD packets. Do
      // not extend a short coincidence with leading or trailing silence.
      if (!voiced || !(this.#voiced & (1 << (frames - 1)))) continue;
      const result = this.#reflections(frames, end);
      if (result !== false) return result;
    }
    return this.#drainFits();
  }

  /** Adds a voiced packet to the turn, and names the group it belongs to. */
  #join(packet: Int16Array) {
    if (this.#speech === 1) this.#turnStart = this.#count;
    const at = this.#count - this.#turnStart;
    if (at >= MAX_TURN_PACKETS) return undefined;
    const nth = Math.floor(this.#turnPackets.length / GROUPED_PACKETS);
    const since = at * FRAME;
    const turn = this.#turn;
    turn.set(packet, since);
    // Across the start of the packet only if the one before it is voiced, too.
    const first = this.#turnPackets.at(-1) === at - 1 ? since : since + 2;
    for (let k = 0; k < 3; k++)
      for (let i = k ? first : since; i < since + FRAME; i++)
        this.#own[k]! += turn[i]! * (turn[i - k] ?? 0);
    this.#turnPackets.push(at);
    return { products: this.#groups[nth % 2]!, since };
  }

  /** The delays at which both groups of the turn agree best with what we sent.
   * Whitened by a predictor of two samples, that takes three products each.
   * Undefined without the budget for it. */
  #likelyDelays(end: number): number[] | undefined {
    const [r0, r1, r2] = this.#own as unknown as [number, number, number];
    const det = r0 * r0 - r1 * r1;
    if (!(det > 0)) return undefined;
    const f1 = (r1 * r2 - r0 * r1) / det;
    const f2 = (r1 * r1 - r0 * r2) / det;
    const w0 = 1 + f1 * f1 + f2 * f2;
    const w1 = f1 + f1 * f2;
    const w2 = f2;
    const energy = w0 * r0 + 2 * (w1 * r1 + w2 * r2);
    this.#remaining -= AGREEMENT_COST * end;
    if (!(energy > 0) || this.#remaining < 0) return undefined;
    const [one, two] = this.#groups as [Float64Array, Float64Array];
    const pcm = this.pcm;
    const reach = (this.#turnPackets.at(-1)! + 1) * FRAME + 2;
    const floor = energy / MAX_ECHO_GAIN;
    const needed = (MIN_GROUP_AGREEMENT * energy) / 4;
    const sent = (i: number) =>
      (pcm[i]! + f1 * pcm[i - 1]! + f2 * pcm[i - 2]!) ** 2;
    // Power of the whitened carrier over the turn at each delay. The filter
    // reaches two samples past the end.
    let power = 0;
    for (let i = 2; i < 2 + reach && i < end; i++) power += sent(i);
    let least = 0;
    const best: { a: number; agreement: number }[] = [];
    for (let a = 2; a < end; a++) {
      const both =
        (w0 * one[a]! +
          w1 * (one[a - 1]! + one[a + 1]!) +
          w2 * (one[a - 2]! + one[a + 2]!)) *
        (w0 * two[a]! +
          w1 * (two[a - 1]! + two[a + 1]!) +
          w2 * (two[a - 2]! + two[a + 2]!));
      if (both > needed * floor && both > needed * power) {
        const agreement = both / Math.max(floor, power);
        const last = best.at(-1);
        if (last && a - last.a <= DELAY_PEAK) {
          if (agreement > last.agreement)
            best[best.length - 1] = { a, agreement };
        } else if (best.length < KEPT_DELAYS) best.push({ a, agreement });
        else if (agreement > least) {
          best.splice(
            best.findIndex((kept) => kept.agreement === least),
            1,
          );
          best.push({ a, agreement });
        }
        if (best.length === KEPT_DELAYS)
          least = Math.min(...best.map((kept) => kept.agreement));
      }
      power -= sent(a);
      if (a + reach < end) power += sent(a + reach);
    }
    return best.map(({ a }) => a);
  }

  /** Whether what we said explains the turn so far, from one delay on. */
  #turnReturns(end: number): boolean | undefined {
    const packets = this.#turnPackets;
    const [least, apart] = [TURN_AGREEMENT, APART_AGREEMENT].map(
      (limits) => limits[Math.min(packets.length, limits.length - 1)]!,
    ) as [number, number];
    if (least >= 1) return false;
    const delays = this.#likelyDelays(end);
    if (!delays?.length) return delays && false;
    const size = (packets.at(-1)! + 1) * FRAME;
    for (const P of TURN_PREDICTOR_ORDERS)
      this.#remaining -= (P + 1) * (2 + delays.length) * size;
    if (this.#remaining < 0) return undefined;
    const turns = TURN_PREDICTOR_ORDERS.map((P) =>
      predict(this.#turn, 0, size, P),
    );
    const returns = delays.some((a) => {
      const agreed = turns.map(({ filter, samples }) =>
        this.#agreement(samples, whitenedCarrier(this.pcm, filter, a, size)),
      );
      let sent = 0;
      for (const at of packets) {
        const start = Math.min(a + at * FRAME, end);
        sent +=
          this.#power[Math.min(start + FRAME, end)]! - this.#power[start]!;
      }
      const heard = MIN_HEARD_SHARE * this.#own[0]!;
      return (
        agreed.every(({ gain }) => gain * gain * sent >= heard) &&
        (agreed.every(({ all }) => all >= least) ||
          agreed.every((shares) => shares.apart >= apart))
      );
    });
    for (const { samples } of turns) samples.fill(0);
    return returns;
  }

  /** The share of the turn that its voiced packets have in common with a copy:
   * by all pairs of them, and by those that do not follow each other. And how
   * loud that copy is in it. */
  #agreement(samples: Float64Array, copy: Float64Array) {
    let energy = 0;
    let power = 0;
    let sum = 0;
    let own = 0;
    let next = 0;
    let previous = 0;
    for (const at of this.#turnPackets) {
      let dot = 0;
      for (let i = at * FRAME; i < (at + 1) * FRAME; i++) {
        dot += samples[i]! * copy[i]!;
        energy += samples[i]! ** 2;
        power += copy[i]! ** 2;
      }
      sum += dot;
      own += dot * dot;
      next += 2 * dot * previous;
      previous = dot;
    }
    const n = this.#turnPackets.length;
    const pairs = sum * sum - own;
    const most = Math.max(power, energy / MAX_ECHO_GAIN);
    const whole = energy * most;
    return {
      gain: sum / most,
      all: (pairs * n) / (n - 1) / whole,
      apart: ((pairs - next) * n * n) / ((n - 1) * (n - 2)) / whole,
    };
  }

  #drainFits(): boolean | undefined {
    // Consecutive peaks often differ by just one sample. Slide each
    // raw reference/reference dot by the same offset as the anchor. G.711
    // products and their sums are exact integers in Float64. Never carry
    // this scratch vector or a reference to the rolling FFT into a new call.
    let previous: PendingFit | undefined;
    let cross: Float64Array | undefined;
    this.#remaining = Math.min(this.#remaining, MAX_FIT_PRODUCTS);
    for (let i = 0; i < MAX_FITS_PER_PACKET && this.#fits.length; i++) {
      const fit = this.#fits[0]!;
      const { lagCost, input, sum, variance, anchor, left, dots } = fit;
      const n = input.length;
      const step =
        previous &&
        previous.input === input &&
        previous.dots.length === dots.length &&
        anchor > previous.anchor &&
        anchor - previous.anchor === left - previous.left
          ? anchor - previous.anchor
          : n;
      const all = n / PRODUCTS_AT_ONCE;
      const slide = 2 * step < all;
      const cost = lagCost + 2 * n + dots.length * (slide ? 2 * step : all);
      if (cost > this.#remaining) break;
      this.#remaining -= cost;
      cross ??= new Float64Array(2 * MAX_EXTENDED_REFLECTION_DELAY + 1);
      const pcm = this.pcm;
      if (slide)
        for (let j = 0; j < dots.length; j++)
          for (let t = -step, k = left + j; t < 0; t++)
            cross[j]! +=
              pcm[anchor + n + t]! * pcm[k + n + t]! -
              pcm[anchor + t]! * pcm[k + t]!;
      else
        products(
          new Float64Array(pcm.subarray(anchor, anchor + n)),
          new Float64Array(pcm.subarray(left, left + dots.length + n)),
          n,
          cross.subarray(0, dots.length),
        );
      previous = fit;
      const { whitened } = fit;
      if (whitened && n === TURN_SAMPLES) {
        const closest = closestFit(pcm, input, sum, variance, anchor, left, {
          dots,
          cross,
          sum: this.#sum,
          power: this.#power,
        });
        if (closest) {
          // The fit stays queued until a later packet can afford this, and a
          // turn with a queued fit cannot qualify.
          if (CHECK_COST * n > this.#remaining) break;
          this.#remaining -= CHECK_COST * n;
          const { paths, explained } = closest;
          const scale = explained < AMBIGUOUS_SQUARED * variance ? WEAK_FIT : 1;
          // A path can colour the echo. Its loud low harmonics then get gains
          // that do not hold for the rest.
          if (
            explains(pcm, input, whitened, paths, scale) ||
            explains(pcm, input, whitened, refit(pcm, whitened, paths), scale)
          )
            return explained >= MATCH_SQUARED * variance || undefined;
        }
        this.#fits.shift();
        this.#drop(fit);
        continue;
      }
      const search = (whitened?: WhitenedWindow) =>
        fitNeighbourhood(
          this.pcm,
          input,
          sum,
          variance,
          anchor,
          left,
          left + dots.length - 1,
          { sum: this.#sum, power: this.#power, dots, cross: cross! },
          whitened,
        );
      let result = search();
      if (result !== false && fit.whitened) {
        const again =
          2 * lagCost +
          2 * n +
          (PREDICTOR_ORDER + 1) * (dots.length + n) +
          3 * dots.length * n;
        // The fit stays queued until a later packet can afford this, and a
        // turn with a queued fit cannot qualify.
        if (again > this.#remaining) break;
        this.#remaining -= again;
        // This decides whether the verdict stands, never which one it is.
        if (!search(fit.whitened)) result = false;
      }
      if (result !== false) return result;
      this.#fits.shift();
      this.#drop(fit);
    }
    return false;
  }

  // Fits of the same window share its samples.
  #drop(fit: PendingFit) {
    fit.dots.fill(0);
    if (!this.#fits.some(({ input }) => input === fit.input)) this.#wipe(fit);
  }

  /** Whether any of the delays [from, to) can pass the two screens for a
   * candidate. The bounds hold for all of them, so most need no test. */
  #mayPass(
    total: Float64Array,
    input: Int16Array,
    from: number,
    to: number,
    mean: number,
    variance: number,
    delta: number,
  ): boolean {
    const n = input.length;
    const sums = this.#sum;
    const powers = this.#power;
    const deltaPowers = this.#deltaPower;
    let product = 0,
      bend = 0,
      sum = 0;
    let before = total[from - 1]!,
      current = total[from]!;
    for (let a = from; a < to; a++) {
      const next = total[a + 1]!;
      product = Math.max(product, Math.abs(current));
      bend = Math.max(bend, Math.abs(2 * current - before - next));
      sum = Math.max(sum, Math.abs(sums[a + n]! - sums[a]!));
      before = current;
      current = next;
    }
    // What all of these windows share is the least power of any.
    const power = powers[from + n]! - powers[to - 1]! - (sum * sum) / n;
    const change = deltaPowers[from + n]! - deltaPowers[to]!;
    // The largest step at either end of the windows.
    const ends =
      Math.abs(input[0]!) * Math.sqrt(deltaPowers[to]! - deltaPowers[from]!) +
      Math.abs(input[n - 1]!) *
        Math.sqrt(deltaPowers[to + n]! - deltaPowers[from + n]!);
    const slack = 0.999; // for rounding
    return (
      (bend + ends) ** 2 >= slack * change * (delta * DIFFERENCE_SCREEN) ||
      (product + sum * Math.abs(mean)) ** 2 >=
        slack * power * (variance * RAW_SCREEN)
    );
  }

  #reflections(frames: number, end: number): boolean | undefined {
    const n = frames * FRAME;
    this.#remaining -= 2 * n;
    if (this.#remaining < 0) return undefined;
    const input = this.#input.subarray(TURN_SAMPLES - n);
    let sum = 0,
      power = 0,
      delta = 0;
    for (let i = 0; i < n; i++) {
      const y = input[i]!;
      power += y * y;
      sum += y;
      if (i) delta += (y - input[i - 1]!) ** 2;
    }
    const variance = power - (sum * sum) / n;
    if (variance < n * MIN_VARIANCE) return false;
    const last = end + FRAME - n;
    let first = 1;
    if (frames === NEAR_FRAMES) {
      const oldest = this.#arrivals[FAR_FRAMES - frames]! - MAX_NEAR_MS;
      // Measure from the first packet in this window, not from the end
      // of playback. The zero-padded head belongs to the first send.
      let i = end;
      while (i > FRAME && this.sentAt[i - 1]! >= oldest) i--;
      if (i === end) return false;
      first = i === FRAME ? 1 : i;
    }
    if (last <= first) return false;
    this.#remaining -= 8 * (last - first);
    if (this.#remaining < 0) return undefined;
    const pcm = this.pcm;
    const mean = sum / n;
    // The raw product at every delay, summed over the packets of the window.
    const P = PREDICTOR_ORDER;
    const total = frames === NEAR_FRAMES ? this.#near : this.#far;
    if (frames === NEAR_FRAMES) {
      const [d0, d1, d2] = this.#dots;
      for (let i = Math.max(0, first - P - 1); i <= last + P; i++)
        total[i] = d2![i]! + d1![i + FRAME]! + d0![i + 2 * FRAME]!;
    }
    this.#remaining -= 5 * (P + 1) * n;
    if (this.#remaining < 0) return undefined;
    const whitened = whiten(input);
    // The share of the whitened window that a copy at one delay explains.
    // The scan ascends, so the carrier is filtered once. After a gap its
    // running power starts anew.
    const whitenedPower = this.#whitenedPower;
    let filled = 0;
    const compare = (a: number, window: WhitenedWindow) => {
      const { filter, start, end } = window;
      if (filled < a + start) whitenedPower[(filled = a + start)] = 0;
      this.#remaining -= (P + 1) * (a + end - filled) + productCost(a, window);
      if (this.#remaining < 0) return undefined;
      for (; filled < a + end; filled++) {
        let x = 0;
        for (let k = 0; k <= P; k++) x += filter[k]! * (pcm[filled - k] ?? 0);
        whitenedPower[filled + 1] = whitenedPower[filled]! + x * x;
      }
      const power = whitenedPower[a + end]! - whitenedPower[a + start]!;
      const sum = this.#sum[a + n]! - this.#sum[a]!;
      const dot = whitenedProduct(pcm, window, a, total, sum);
      return dot ** 2 / (power * window.energy);
    };
    // Finish the direct scan even on overflow. Never retain total or its
    // rolling FFT buffers. The reference prefix sums remain valid until
    // extend invalidates the entire turn.
    let snapshot: Int16Array | undefined;
    let overflow = false;
    const peaks: { a: number; share: number }[] = [];
    const sums = this.#sum;
    const powers = this.#power;
    const deltaPowers = this.#deltaPower;
    const add = (a: number) => {
      const delay = MAX_EXTENDED_REFLECTION_DELAY;
      const left = Math.max(first, a - delay),
        right = Math.min(last - 1, a + delay);
      const width = right - left + 1;
      const lags = Math.min(delay, width - 1);
      const pairs = lags * (width - (lags + 1) / 2);
      const fit: PendingFit = {
        input: (snapshot ??= input.slice()),
        sum,
        variance,
        anchor: a,
        left,
        dots: total.slice(left, right + 1),
        lagCost: (lags * n) / PRODUCTS_AT_ONCE + PAIR_COST * pairs,
        whitened,
      };
      if (this.#fits.length === MAX_PENDING_FITS) return false;
      this.#fits.push(fit);
      return true;
    };
    for (let a = first; a < last; a++) {
      if ((a - first) % SCREENED_AT_ONCE === 0) {
        const to = Math.min(last, a + SCREENED_AT_ONCE);
        if (!this.#mayPass(total, input, a, to, mean, variance, delta)) {
          a = to - 1;
          continue;
        }
      }
      const current = total[a]!;
      // <diff(x),diff(y)> from the adjacent raw correlations, including
      // the two endpoint corrections. A differentiated peak can expose
      // cancelling copies even when the raw peak is small.
      const diff =
        2 * current -
        total[a - 1]! -
        total[a + 1]! +
        input[0]! * (pcm[a - 1]! - pcm[a]!) +
        input[n - 1]! * (pcm[a + n]! - pcm[a + n - 1]!);
      const dx = deltaPowers[a + n]! - deltaPowers[a + 1]!;
      const sx = sums[a + n]! - sums[a]!;
      const xx = powers[a + n]! - powers[a]! - (sx * sx) / n;
      const xy = current - sx * mean;
      // A single path has the same duration and timing constraints as
      // reflections. Recheck the combined dot on the original PCM, even
      // when the search interval is too narrow for two other paths. Two
      // vowels of about the same pitch reach this correlation as well, but
      // only a copy still explains much once whitened. Whatever does not is
      // a candidate like any other.
      let share: number | undefined;
      let copied = xx > 0 && xy * xy >= xx * (variance * AMBIGUOUS_SQUARED);
      if (copied && whitened) {
        share = compare(a, whitened);
        if (share === undefined) return undefined;
        copied = share >= 1 - MAX_UNEXPLAINED;
      }
      if (copied) {
        this.#remaining -= n;
        if (this.#remaining < 0) return undefined;
        let raw = 0;
        for (let i = 0; i < n; i++) raw += pcm[a + i]! * input[i]!;
        const fit = (raw - sx * mean) ** 2 / xx;
        if (fit >= MATCH_SQUARED * variance) return true;
        if (fit >= AMBIGUOUS_SQUARED * variance) return undefined;
      }
      // Screen only. The difference threshold is the single-frame
      // detector's 1/3. Also seed strong raw peaks just below the equal
      // power, uncorrelated three-path value 1/sqrt(3). Cancellation or
      // interference can hide all actual paths in both projections.
      if (
        !(dx > 0 && diff * diff >= dx * (delta * DIFFERENCE_SCREEN)) &&
        !(xx > 0 && xy * xy >= xx * (variance * RAW_SCREEN))
      )
        continue;
      if (whitened) {
        share ??= compare(a, whitened);
        if (share === undefined) return undefined;
        if (!(share >= WHITENED_PEAK ** 2)) continue;
        if (frames === FAR_FRAMES) {
          peaks.push({ a, share });
          continue;
        }
      }
      if (!add(a)) overflow = true;
    }
    // Any anchor fits a return over two paths near it, and one over three if
    // it is one of them. The strongest peaks nearby always include one, so
    // the other multiples of a shared pitch need no fit of their own.
    for (const [i, { a, share }] of peaks.entries()) {
      let stronger = 0;
      for (const step of [-1, 1])
        for (
          let j = i + step;
          stronger < PEAKS_PER_NEIGHBOURHOOD &&
          Math.abs((peaks[j]?.a ?? Infinity) - a) <=
            MAX_EXTENDED_REFLECTION_DELAY;
          j += step
        ) {
          this.#remaining--;
          if (peaks[j]!.share > share) stronger++;
        }
      if (this.#remaining < 0) return undefined;
      if (stronger < PEAKS_PER_NEIGHBOURHOOD && !add(a)) overflow = true;
    }
    return overflow ? undefined : false;
  }
}

/** A call-local ring of transmitted G.711 bytes. Retain response boundaries
 * independently of packet sizes, without retaining provider events or IDs
 * for every delta. Old audio can only exclude a candidate. */
export class RecentCarrierAudio {
  #audio = new Uint8Array(HISTORY_SAMPLES);
  #times = new Float64Array(HISTORY_SAMPLES);
  #starts = new Uint8Array(HISTORY_SAMPLES);
  #next = 0;
  #length = 0;
  #source: string | number | undefined;
  // The real playback loop hands successive chunks to the PBX leg back to
  // back, far faster than they are actually played out (the leg itself
  // paces the wire). Stamping a chunk with its mere hand-off time makes a
  // long readback's trailing frames look sent long before they are truly
  // audible, starving the 2 s near-field echo window of anything to
  // compare against. Track the estimated playout timeline instead: each
  // chunk starts no earlier than "now" and no earlier than the previous
  // chunk's own estimated completion.
  #playoutClockEnd = 0;
  // How many samples into an unfinished 20 ms frame `#playoutClockEnd`
  // already is, i.e. (total samples ever recorded) mod FRAME. Carried
  // across `recordSent` calls -- never reset by a mere gap in sending,
  // only by a genuine discontinuity (`resetPlayoutClock`/`clear`) -- so a
  // provider delta whose length isn't a multiple of FRAME still lines up
  // with the single continuous frame grid instead of restarting its own
  // frame numbering at 0 on every call (VOICE-ECHO-PLAYOUT-CLOCK-20261221
  // F2).
  #frameResidual = 0;

  /** Estimated `performance.now()`-scale start of this chunk's actual
   * playout to the caller. Shared by every `recordSent` call on this
   * instance and by the `ConfirmationEchoReference` of the readback this
   * instance is currently tracking (`beginReadback`), so history and
   * readback timestamps stay on one timeline. */
  estimatePlayoutStart(sampleCount: number): number {
    const start = Math.max(performance.now(), this.#playoutClockEnd);
    this.#playoutClockEnd = start + sampleCount / 8; // 8 kHz G.711 mu-law
    return start;
  }

  /** A real PBX flush (barge-in, stop, or a generation/ownership change)
   * discards whatever was handed off but never actually played; playout of
   * whatever comes next genuinely resumes from real time, not from the
   * stale estimate of a turn that no longer exists. */
  resetPlayoutClock(): void {
    this.#playoutClockEnd = 0;
    this.#frameResidual = 0;
  }

  /** Called once a genuine playback boundary confirms this readback's audio
   * actually finished playing (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F1). If the
   * real completion is later than estimated -- e.g. the PBX leg delayed the
   * start of audible playout past every `estimatePlayoutStart` hand-off --
   * shift every timestamp recorded since `baseline` forward by the gap, so
   * the 2 s near-field window around them can only widen, never shrink.
   * If reality instead finished sooner, the existing (later) estimate is
   * already the more generous one and is left untouched. Returns the delta
   * applied, for the caller to apply the same shift to a readback's own
   * `ConfirmationEchoReference` timeline. */
  reconcilePlayoutBoundary(baseline: number, actualNow: number): number {
    if (!(actualNow > this.#playoutClockEnd)) return 0;
    const delta = actualNow - this.#playoutClockEnd;
    this.#playoutClockEnd = actualNow;
    const first =
      (this.#next + HISTORY_SAMPLES - this.#length) % HISTORY_SAMPLES;
    for (let i = 0; i < this.#length; i++) {
      const idx = (first + i) % HISTORY_SAMPLES;
      if (this.#times[idx]! >= baseline) this.#times[idx]! += delta;
    }
    return delta;
  }

  recordSent(
    source: string | number,
    chunk: Uint8Array,
    sentAt = performance.now(),
  ): void {
    // Numbers identify local prompt sequences, strings provider responses.
    const start = Math.max(0, chunk.length - HISTORY_SAMPLES);
    // A single provider delta can carry far more than one 20 ms frame
    // (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F2). `sentAt` is this whole
    // chunk's own estimated playout start, and every sample plays out at a
    // fixed 8 kHz; the 20 ms frame grid itself is a single continuous
    // timeline shared across every call, so sample `i`'s own frame-floored
    // instant depends on `#frameResidual` -- how far into an unfinished
    // frame the PRIOR call already left off -- not merely on `i` within
    // this one chunk. Resetting that to 0 on every call (as a bare
    // `Math.floor(i / FRAME)` does) silently drops a residual left by a
    // chunk boundary that fell mid-frame (as real provider deltas do),
    // understating later samples' playout time -- shrinking, never just
    // widening, the near-field window around them.
    const residual = this.#frameResidual;
    const base = sentAt - residual / 8;
    for (let i = start; i < chunk.length; i++) {
      this.#starts[this.#next] = i === 0 && source !== this.#source ? 1 : 0;
      this.#times[this.#next] =
        base + Math.floor((residual + i) / FRAME) * (FRAME / 8);
      this.#audio[this.#next] = chunk[i]!;
      this.#next = (this.#next + 1) % HISTORY_SAMPLES;
    }
    this.#frameResidual = (residual + chunk.length) % FRAME;
    this.#length = Math.min(HISTORY_SAMPLES, this.#length + chunk.length);
    this.#source = source;
  }

  beginReadback(): ConfirmationEchoReference {
    const clipped =
      this.#length === HISTORY_SAMPLES && !this.#starts[this.#next];
    const times = new Float64Array(this.#length);
    const first =
      (this.#next + HISTORY_SAMPLES - this.#length) % HISTORY_SAMPLES;
    for (let i = 0; i < times.length; i++)
      times[i] = this.#times[(first + i) % HISTORY_SAMPLES]!;
    // The snapshot handed to the new reference only covers the visible
    // window; carry forward the frame phase at ITS start, not at 0, so the
    // reference's own later appends land on the exact same frame grid this
    // history keeps tracking (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F2).
    const residualAtStart =
      (((this.#frameResidual - this.#length) % FRAME) + FRAME) % FRAME;
    return new ConfirmationEchoReference(
      this.#responses(),
      clipped,
      times,
      residualAtStart,
    );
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
    this.#times.fill(0);
    this.#length = this.#next = 0;
    this.#source = undefined;
    this.resetPlayoutClock();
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
  #stableLength = 0;
  #boundsTimer: ReturnType<typeof setImmediate> | undefined;
  #boundsStepCount = 0;
  #boundsTotalWork = 0;
  #samples = new Int16Array(MAX_SAMPLES + 2 * FRAME);
  #length = 0;
  #audible = false;
  #disposed = false;
  #lastResponseId: string | symbol | undefined;
  #queuedSamples = 0;
  readonly #queuedByResponse = new Map<string, number>();
  #responseStart = 0;
  #clippedHead = 0;
  readonly #historyLength: number;

  readonly #sentAt: Float64Array | undefined;
  #answer: AnswerEchoScan | undefined;
  // Mirrors `RecentCarrierAudio.#frameResidual` for this reference's own
  // timeline (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F2): how far into an
  // unfinished 20 ms frame the LAST sample already seeded/appended left
  // off, so a later `recordSent`/`recordFollowUp` call lines its own
  // samples up on the exact same continuous frame grid `RecentCarrierAudio`
  // tracks, rather than restarting frame numbering at 0.
  #frameResidual: number;

  constructor(
    previousResponses: Iterable<Uint8Array> = [],
    clipped = false,
    historyTimes?: Float64Array,
    initialFrameResidual = 0,
  ) {
    if (historyTimes) this.#sentAt = new Float64Array(this.#samples.length);
    this.#frameResidual = initialFrameResidual;
    let position = 0;
    for (const response of previousResponses) {
      if (!this.#length && clipped && response.length < MIN_INPUT)
        this.#clippedHead = response.length;
      if (!this.#append(Symbol(), response, undefined, false)) break;
      if (historyTimes && this.#sentAt)
        this.#sentAt.set(
          historyTimes.subarray(position, position + response.length),
          FRAME + this.#length - response.length,
        );
      position += response.length;
    }
    this.#historyLength = this.#length;
    this.#stableLength = this.#length;
    if (this.#sentAt && !this.#disposed) {
      this.#answer = new AnswerEchoScan(
        this.#samples,
        this.#sentAt,
        this.#historyLength,
      );
      this.#answer.extend(this.#length);
    }
    if (!this.#disposed && this.#stableLength > 0) this.#scheduleBounds();
    // Only recordSent on this playback can set #audible. The prefix has
    // no authority and shares the current comparison and storage limits.
  }

  recordSent(frame: Uint8Array, sentAt = performance.now()): void {
    if (this.#disposed) return;
    if (!(frame instanceof Uint8Array) || frame.length !== FRAME) {
      // A gap or truncation destroys the correspondence with the sent leg.
      this.dispose();
      return;
    }
    if (!this.#append(undefined, frame, sentAt)) return;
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

  /** Mirrors `RecentCarrierAudio.reconcilePlayoutBoundary` on this
   * readback's own timeline once that call has confirmed a genuine
   * playback boundary ran later than estimated, so both timelines agree
   * (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F1). `delta` is always >= the
   * caller's own clamping to "never shrink"; a non-positive delta is a
   * no-op here too. */
  shiftSentAtFrom(baseline: number, delta: number): void {
    if (this.#disposed || !this.#sentAt || delta <= 0) return;
    const end = FRAME + this.#length;
    for (let i = FRAME; i < end; i++) {
      if (this.#sentAt[i]! >= baseline) this.#sentAt[i]! += delta;
    }
  }

  /** Reserve space before PBX admission, without indexing unsent audio.
   * The carrier drains in FIFO order and each response is contiguous.
   * Charge one padded boundary per queued response unless its first
   * samples have already crossed the wire. A discarded first delta must
   * leave the boundary reserved for any remaining deltas of that turn. */
  reserveFollowUp(
    responseId: string,
    samples: number,
  ): "invalid" | "full" | (() => void) {
    if (
      this.#disposed ||
      !this.#audible ||
      !Number.isSafeInteger(samples) ||
      samples <= 0
    )
      return "invalid";
    const pending = this.#queuedByResponse;
    const count = pending.get(responseId) ?? 0;
    let boundaries = pending.size + (count ? 0 : 1);
    if (
      typeof this.#lastResponseId === "string" &&
      (this.#lastResponseId === responseId || pending.has(this.#lastResponseId))
    )
      boundaries--;
    if (
      this.#length +
        this.#queuedSamples +
        samples +
        boundaries * RESPONSE_BOUNDARY >
      MAX_SAMPLES
    )
      return "full";

    pending.set(responseId, count + 1);
    this.#queuedSamples += samples;
    let released = false;
    return () => {
      if (released || this.#disposed) return;
      released = true;
      this.#queuedSamples -= samples;
      const remaining = pending.get(responseId)! - 1;
      if (remaining) pending.set(responseId, remaining);
      else pending.delete(responseId);
    };
  }

  /** Provider deltas can have arbitrary packet boundaries. Keep contiguous
   * samples within a response, and preserve the silence-padded edges of
   * earlier playback. Follow-up audio can never qualify a missing prompt. */
  recordFollowUp(
    responseId: string,
    chunk: Uint8Array,
    sentAt = performance.now(),
  ): boolean {
    if (!this.#audible) {
      this.dispose();
      return false;
    }
    return this.#append(responseId, chunk, sentAt);
  }

  #append(
    responseId: string | symbol | undefined,
    chunk: Uint8Array,
    sentAt = performance.now(),
    indexBounds = true,
  ): boolean {
    // The PBX does not measure the pause between responses. Keep both the
    // padded edges and the contiguous transition in the same bounded scan:
    //   ... tail | silence | head | silence | tail | full new response
    const boundary = this.#length > 0 && responseId !== this.#lastResponseId;
    const extra = boundary ? RESPONSE_BOUNDARY : 0;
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
    if (this.#sentAt) {
      // The zero-padded response-boundary gap (if any) is not real audio
      // and never advances the frame grid; a single flat stamp for it is
      // enough. The chunk itself can carry far more than one 20 ms frame
      // (VOICE-ECHO-PLAYOUT-CLOCK-20261221 F2); `sentAt` is this chunk's
      // own estimated playout start, and the 20 ms frame grid is one
      // continuous timeline shared with `RecentCarrierAudio`, so sample
      // `i`'s own frame-floored instant depends on `#frameResidual` --
      // how far into an unfinished frame the PRIOR call already left off
      // -- not merely on `i` within this one chunk. Resetting that to 0 on
      // every call (as a bare `Math.floor(i / FRAME)` does) silently drops
      // a residual left by a chunk boundary that fell mid-frame (as real
      // provider deltas do), understating later samples' playout time --
      // shrinking, never just widening, the near-field window around them.
      this.#sentAt.fill(sentAt, this.#length + FRAME - extra, offset);
      const residual = this.#frameResidual;
      const base = sentAt - residual / 8;
      for (let i = 0; i < chunk.length; i++)
        this.#sentAt[offset + i] =
          base + Math.floor((residual + i) / FRAME) * (FRAME / 8);
      this.#frameResidual = (residual + chunk.length) % FRAME;
    }
    const headRemaining = this.#responseStart + FRAME - offset;
    if (headRemaining > 0)
      this.#samples.set(pcm.subarray(0, headRemaining), offset - 3 * FRAME);
    pcm.fill(0);
    this.#length += chunk.length;
    // An incomplete response head still gets copied three frames back by
    // the next delta. Only index samples that can no longer change.
    const stable =
      headRemaining > chunk.length ? this.#length - 3 * FRAME : this.#length;
    if (stable > this.#stableLength) this.#stableLength = stable;
    const spent = this.#answer?.extend(stable) ?? 0;
    if (indexBounds) {
      const budget = Math.min(
        BOUNDS_STEP_PRODUCTS,
        Math.max(0, MAX_SAMPLE_PRODUCTS - spent - FRAME),
      );
      this.#stepBounds(budget);
      this.#scheduleBounds();
    }
    return true;
  }

  #hasPendingBounds(): boolean {
    return (
      !this.#disposed &&
      this.#stableLength > (this.#bounds?.indexedSamples ?? 0)
    );
  }

  #stepBounds(budget: number): void {
    if (!this.#hasPendingBounds() || budget < LAGS + 2) return;
    const bounds = (this.#bounds ??= new ReflectionBounds());
    const before = bounds.indexedSamples;
    const work = bounds.extend(this.#samples, this.#stableLength, budget);
    if (bounds.indexedSamples > before || work > 0) {
      this.#boundsStepCount++;
      this.#boundsTotalWork += work;
    }
    if (!this.#hasPendingBounds()) this.#cancelBounds();
  }

  #scheduleBounds(): void {
    if (
      this.#disposed ||
      this.#boundsTimer !== undefined ||
      !this.#hasPendingBounds()
    )
      return;
    const handle = setImmediate(() => {
      this.#boundsTimer = undefined;
      if (this.#disposed) return;
      this.#stepBounds(BOUNDS_STEP_PRODUCTS);
      this.#scheduleBounds();
    });
    handle.unref?.();
    this.#boundsTimer = handle;
  }

  #cancelBounds(): void {
    if (this.#boundsTimer === undefined) return;
    clearImmediate(this.#boundsTimer);
    this.#boundsTimer = undefined;
  }

  /** Read-only progress of incremental ReflectionBounds indexing (no audio data). */
  getBoundsIndexState(): {
    readonly indexedSamples: number;
    readonly stableSamples: number;
    readonly complete: boolean;
    readonly scheduled: boolean;
    readonly disposed: boolean;
    readonly steps: number;
    readonly totalWork: number;
  } {
    const indexedSamples = this.#bounds?.indexedSamples ?? 0;
    return {
      indexedSamples,
      stableSamples: this.#stableLength,
      complete: !this.#disposed && indexedSamples >= this.#stableLength,
      scheduled: this.#boundsTimer !== undefined,
      disposed: this.#disposed,
      steps: this.#boundsStepCount,
      totalWork: this.#boundsTotalWork,
    };
  }

  /** Streaming business confirmation only. Consent and in-playback VAD
   * still require the independent, single-packet assessment below. In the lead
   * to an answer, where only a definite echo counts, `quietPacketsLeft` is
   * Infinity. */
  checkAnswerPacket(
    input: Int16Array,
    voiced: boolean,
    arrivedAt: number,
    quietPacketsLeft = 0,
  ): boolean | undefined {
    if (this.#disposed || !this.#audible) return undefined;
    const scan = this.#answer;
    if (!scan) return undefined;
    const result = scan.check(
      input,
      voiced,
      this.#length,
      arrivedAt,
      this,
      quietPacketsLeft,
    );
    if (result !== false) scan.reset();
    return result;
  }

  canIsolateAnswer(): boolean {
    return !this.#disposed && this.#answer?.canIsolate() === true;
  }

  resetAnswer() {
    this.#answer?.reset();
  }

  /** True for echo, false for a distinct waveform, undefined if inconclusive. */
  isLikelyEcho(input: Int16Array): boolean | undefined {
    if (
      this.#disposed ||
      !this.#audible ||
      !(input instanceof Int16Array) ||
      input.length < MIN_INPUT ||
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
    const minExplained = middleVariance - (1 - PAIR_SCREEN) * variance;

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
    const candidates = new ReflectionCandidates(this.#clippedHead);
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
      candidates.screenPath(start, xy, middleVariance);
      if (refPower) lastNonzero = start;
      if (lastNonzero > start + limit) continue;
      // Factor the first path once per offset. The residual dot product
      // must account for the remaining energy, even for a weak first path.
      const inversePower = xx > 0 ? 1 / xx : 0;
      const slope = xy * inversePower;
      const needed = minExplained - slope * xy;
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
        if (
          needed <= 0 ||
          (residualPower > 0 &&
            residualDot * residualDot >= needed * residualPower)
        ) {
          matchedDelays[matchCount++] = d;
        }
      }
      if (needed > 0 && matchCount === 0) continue;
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
        candidates.consider(start, start + d, fit, variance);
      }
    }
    return candidates.resolve(
      this.#samples,
      this.#length,
      input,
      sum,
      variance,
      remaining,
    );
  }

  // A new rendering may differ from the previous one, even on a retry of
  // the same proposal. Reuse work only for an exact PCM copy already in the
  // current playback. Keep the old samples and both response boundaries.
  #repeatedHistoryOffset(): number {
    const offset = this.#length - this.#historyLength;
    if (
      !this.#historyLength ||
      offset < this.#historyLength + RESPONSE_BOUNDARY
    )
      return 0;
    for (let i = FRAME; i < FRAME + this.#historyLength; i++) {
      if (this.#samples[i] !== this.#samples[offset + i]) return 0;
    }
    return offset;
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
    const minExplained = projected - 2 * (1 - PAIR_SCREEN) * variance;
    if (minExplained <= 0) return undefined;
    const strengths = new Float64Array(count);
    const maxima = new Float64Array(Math.ceil(count / BLOCK) + 1);
    const sums = new Float64Array(count);
    const energies = new Float64Array(count);
    const dots = new Float64Array(count);
    const edges = new Float64Array(FRAME * MAX_REFLECTION_DELAY);
    const cross = new Float64Array(2 * MAX_REFLECTION_DELAY);
    let remaining = MAX_SAMPLE_PRODUCTS;
    const candidates = new ReflectionCandidates(this.#clippedHead);
    const repeat = this.#repeatedHistoryOffset();
    // An end index covers pcm[end+1 .. end+FRAME]. Skip a fit only when
    // every possible third path is also inside the identical interval.
    const duplicateStart = FRAME - 1 + MAX_EXTENDED_REFLECTION_DELAY;
    const duplicateEnd = repeat
      ? this.#historyLength - MAX_EXTENDED_REFLECTION_DELAY
      : 0;
    const verify = (end: number, d: number) => {
      if (end >= duplicateStart && end < duplicateEnd) return false;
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
      candidates.consider(end + 1 - d, end + 1, fit, variance);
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
        if (repeat && end >= FRAME - 1 && end < this.#historyLength) {
          // Descending order guarantees the matching window is complete.
          xy = dots[end + repeat]!;
        } else {
          remaining -= HALF;
          if (remaining < 0) return undefined;
          for (let i = 0; i < HALF; i++)
            xy += (pcm[first + 2 * i]! + pcm[first + 2 * i + 1]!) * y[i]!;
          xy -= (sx * sum) / HALF;
        }
        if (end < duplicateStart || end >= duplicateEnd)
          candidates.screenPath(first, xy, projected);
        dots[end] = xy;
        const strength = Math.abs(xy) / Math.sqrt(xx * minExplained);
        strengths[end] = strength;
        const index = Math.floor(end / BLOCK);
        maxima[index] = Math.max(maxima[index]!, strength);
        if (xy * xy >= minExplained * xx) {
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
        if (fit >= minExplained) {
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
      if (start >= duplicateStart && limit <= duplicateEnd) continue;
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
            explainedEnergy(xx, xy, zz, zy, xz) >= minExplained
          ) {
            const result = verify(end, d);
            if (result !== false) return result;
          }
        }
      }
    }
    return candidates.resolve(
      this.#samples,
      this.#length,
      input,
      sum,
      variance,
      remaining,
    );
  }

  /** Retirement is permanent, including for late onTransmitted callbacks. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancelBounds();
    this.#queuedByResponse.clear();
    this.#queuedSamples = 0;
    this.#answer?.reset();
    this.#answer = undefined;
    this.#sentAt?.fill(0);
    this.#bounds?.dispose();
    this.#bounds = undefined;
    this.#stableLength = 0;
    this.#samples.fill(0);
    this.#samples = new Int16Array(0);
    this.#length = 0;
    this.#audible = false;
  }
}

/** Checks eight answers of noise against six seconds of noise. V8 only compiles
 * this code to run fast once it has seen it at work. Without this, that is
 * while the first caller of a process answers, and one packet of theirs takes
 * 50 ms or more. Loading the module takes about 0.6 seconds longer instead,
 * before the process has any call. */
function warmUp() {
  const words = 24;
  let seed = 1;
  let now = 0;
  const noise = (packets: number, smooth: number) => {
    let last = 0;
    return Int16Array.from({ length: packets * FRAME }, (_, i) => {
      seed = (seed * 48_271) % 2_147_483_647;
      last = smooth * last + 6_000 * (seed / 2_147_483_647 - 0.5);
      return last * (1 + Math.sin(i / 700));
    });
  };
  const sent = noise(300, 0.9);
  const reference = new RecentCarrierAudio().beginReadback();
  for (let i = 0; i < sent.length; i += FRAME, now += 20)
    reference.recordSent(pcm16ToMuLaw(sent.subarray(i, i + FRAME)), now);
  for (let answer = 0; answer < 8; answer++) {
    const heard = noise(words, 0.8);
    // Noise alone leaves little to fit. Compiled for that, the code would have
    // to be compiled again for a voice.
    if (answer % 2)
      heard.forEach((x, i) => (heard[i] = (x + sent[i + 42_000]!) / 2));
    reference.resetAnswer();
    for (let i = 0, quiet = 0; quiet <= 15; i++, now += 20) {
      const voiced = i < words && i % 12 < 8;
      const packet = heard.slice(i * FRAME, (i + 1) * FRAME);
      quiet = voiced ? 0 : quiet + 1;
      const verdict = reference.checkAnswerPacket(
        voiced ? packet : new Int16Array(FRAME),
        voiced,
        now,
        15 - quiet,
      );
      if (verdict !== false) break;
    }
  }
  reference.dispose();
}
warmUp();
