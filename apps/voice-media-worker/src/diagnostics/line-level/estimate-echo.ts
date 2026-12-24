// How much of what this leg was given to play comes back on it, and how late.
// Pure arithmetic on two mono 8 kHz signals in memory. Only numbers leave it.

/** Samples per millisecond of G.711. */
const RATE = 8;
/** The end of a playback is known no better than one event-loop stall, so an
 * echo can seem to arrive slightly early. The route assumes that no echo
 * returns later than 1,000 ms. Look further, to notice when that is wrong. */
const EARLIEST_MS = -100;
const LATEST_MS = 2_000;

/** The delay is looked for at half the sample rate, in blocks of a second. */
const HALF = RATE / 2;
const LATEST = LATEST_MS * HALF;
const RANGE = (LATEST_MS - EARLIEST_MS) * HALF;
const BLOCK = 1_000 * HALF;
const SIZE = 16_384; // The next power of two above BLOCK + RANGE.
/** A peak must stand out from every other delay. Speech resembles speech, so
 * chance peaks are larger than in noise. The tests hold the resulting errors. */
const PEAK_OVER_MEAN = 12;
const PEAK_OVER_MEAN_ONE_BLOCK = 50;

/** The echo of a phone network is spread over a few milliseconds. */
const TAPS_BEFORE = 16;
const TAPS = 64;

/** Levels per 20 ms, compared every 10 ms. */
const PACKET = 20 * RATE;
const HOP = 10 * RATE;
/** Correlation of the two level curves needed in a one-second playback. */
const LEVEL_MATCH = 1.3;

export interface EchoEstimate {
  /** Level of the echo as a share of the level played, 0.02 is 2 %. */
  readonly ratio: number;
  readonly delayMs: number;
  /** True when the waveform itself came back. False when only its loudness
   * did, as through a mobile codec. That estimate is much coarser. */
  readonly waveform: boolean;
}

export interface EchoInput {
  /** Played audio. Its first sample left at `playedAt`, in milliseconds. */
  readonly played: Int16Array;
  readonly playedAt: number;
  /** What the leg returned while it played, on the same clock. */
  readonly returned: Int16Array;
  readonly returnedAt: number;
}

let tables: { cos: Float64Array; sin: Float64Array } | undefined;

/** In-place radix-2 transform. Run it again on swapped parts to invert it. */
function transform(re: Float64Array, im: Float64Array): void {
  tables ??= {
    cos: Float64Array.from({ length: SIZE / 2 }, (_, i) =>
      Math.cos((2 * Math.PI * i) / SIZE),
    ),
    sin: Float64Array.from({ length: SIZE / 2 }, (_, i) =>
      Math.sin((2 * Math.PI * i) / SIZE),
    ),
  };
  const { cos, sin } = tables;
  for (let i = 1, j = 0; i < SIZE; i++) {
    let bit = SIZE >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = re[i]!;
      re[i] = re[j]!;
      re[j] = a;
      const b = im[i]!;
      im[i] = im[j]!;
      im[j] = b;
    }
  }
  for (let half = 1; half < SIZE; half *= 2) {
    const step = SIZE / 2 / half;
    for (let start = 0; start < SIZE; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step]!;
        const s = sin[k * step]!;
        const a = start + k;
        const b = a + half;
        const x = re[b]! * c + im[b]! * s;
        const y = im[b]! * c - re[b]! * s;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a]! += x;
        im[a]! += y;
      }
    }
  }
}

/** Solves a symmetric positive definite system in place of `right`. */
function solve(matrix: Float64Array, right: Float64Array, n: number): void {
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = matrix[i * n + j]!;
      for (let k = 0; k < j; k++)
        sum -= matrix[i * n + k]! * matrix[j * n + k]!;
      matrix[i * n + j] =
        i === j ? Math.sqrt(Math.max(sum, 1e-9)) : sum / matrix[j * n + j]!;
    }
  }
  for (let i = 0; i < n; i++) {
    let sum = right[i]!;
    for (let k = 0; k < i; k++) sum -= matrix[i * n + k]! * right[k]!;
    right[i] = sum / matrix[i * n + i]!;
  }
  for (let i = n - 1; i >= 0; i--) {
    let sum = right[i]!;
    for (let k = i + 1; k < n; k++) sum -= matrix[k * n + i]! * right[k]!;
    right[i] = sum / matrix[i * n + i]!;
  }
}

/** Without its mean. A constant offset on the line is not sound. */
function centred(samples: Int16Array): Float64Array {
  let sum = 0;
  for (const sample of samples) sum += sample;
  const mean = samples.length ? sum / samples.length : 0;
  const out = new Float64Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = samples[i]! - mean;
  return out;
}

/** Half the sample rate. Speech has most of its power in the lowest octaves,
 * which would blur the delay, so keep the changes between samples. */
function sharpened(samples: Float64Array): Float64Array {
  const out = new Float64Array(samples.length >> 1);
  let before = 0;
  for (let i = 0; i < out.length; i++) {
    const now = samples[2 * i]! + samples[2 * i + 1]!;
    out[i] = now - 0.9 * before;
    before = now;
  }
  return out;
}

/** Sum of squares before each index. */
function energyBefore(samples: Float64Array): Float64Array {
  const total = new Float64Array(samples.length + 1);
  for (let i = 0; i < samples.length; i++)
    total[i + 1] = total[i]! + samples[i]! ** 2;
  return total;
}
const between = (total: Float64Array, from: number, to: number) => {
  const last = total.length - 1;
  const clamp = (i: number) => Math.min(last, Math.max(0, i));
  return total[clamp(to)]! - total[clamp(from)]!;
};

/**
 * Null when nothing of the playback can be recognised in what came back. That
 * is no proof of silence: compare the level of the line itself. It takes some
 * 20 ms per second of playback, so never run it on the media path.
 */
export function estimateEcho(input: EchoInput): EchoEstimate | null {
  const played = centred(input.played);
  const returned = centred(input.returned);
  // Sample `j` returned is sample `j + offset - delay` played.
  const offset = Math.round((input.returnedAt - input.playedAt) * RATE);
  const delayMs = findWaveform(played, returned, offset);
  if (delayMs !== undefined) {
    const ratio = fitWaveform(played, returned, offset, delayMs);
    if (ratio > 0) return { ratio, delayMs, waveform: true };
  }
  return compareLevels(played, returned, offset);
}

/** The one delay at which the waveforms agree, or undefined. */
function findWaveform(
  played: Float64Array,
  returned: Float64Array,
  offset: number,
): number | undefined {
  const x = sharpened(played);
  const y = sharpened(returned);
  const xEnergy = energyBefore(x);
  const yEnergy = energyBefore(y);
  const total = new Float64Array(RANGE + 1);
  const capped = new Float64Array(RANGE + 1);
  let blocks = 0;
  for (let start = 0; start + BLOCK <= y.length; start += BLOCK) {
    const power = between(yEnergy, start, start + BLOCK);
    if (!power) continue;
    const re = new Float64Array(SIZE);
    const im = new Float64Array(SIZE);
    const first = start + Math.round(offset / 2) - LATEST;
    for (let k = Math.max(0, -first); k < BLOCK + RANGE; k++) {
      const sample = x[first + k];
      if (sample === undefined) break;
      re[k] = sample;
    }
    im.set(y.subarray(start, start + BLOCK));
    transform(re, im);
    // Both signals are real, so one transform holds the two spectra. Form
    // conj(Y) X, with its parts swapped for the inverse transform.
    const re2 = new Float64Array(SIZE);
    const im2 = new Float64Array(SIZE);
    for (let k = 0; k < SIZE; k++) {
      const m = (SIZE - k) % SIZE;
      const xr = (re[k]! + re[m]!) / 2;
      const xi = (im[k]! - im[m]!) / 2;
      const yr = (im[k]! + im[m]!) / 2;
      const yi = (re[m]! - re[k]!) / 2;
      im2[k] = xr * yr + xi * yi;
      re2[k] = xi * yr - xr * yi;
    }
    transform(re2, im2);
    // Share of this block explained by the playback at each delay, over the
    // average delay.
    const share = new Float64Array(RANGE + 1);
    let sum = 0;
    for (let m = 0; m <= RANGE; m++) {
      const energy = between(xEnergy, first + m, first + m + BLOCK);
      // Below this level there is nothing whose echo could be heard.
      if (energy > BLOCK) share[m] = (im2[m]! / SIZE) ** 2 / energy;
      sum += share[m]!;
    }
    if (!sum) continue;
    blocks++;
    // One phrase that sounds like the playback must not decide for the call.
    for (let m = 0; m <= RANGE; m++) {
      const over = (share[m]! * (RANGE + 1)) / sum;
      total[m]! += over;
      capped[m]! += Math.min(PEAK_OVER_MEAN_ONE_BLOCK, over);
    }
  }
  let peak = 0;
  for (let m = 0; m <= RANGE; m++) if (capped[m]! > capped[peak]!) peak = m;
  const needed =
    PEAK_OVER_MEAN +
    (PEAK_OVER_MEAN_ONE_BLOCK - PEAK_OVER_MEAN) / Math.max(1, blocks);
  if (!blocks || capped[peak]! < needed * blocks) return undefined;
  // A strong echo reaches the cap one pitch period off as well.
  for (let m = 0; m <= RANGE; m++)
    if (total[m]! > total[peak]! && capped[m]! >= needed * blocks) peak = m;
  return (LATEST - peak) / HALF;
}

/** Least-squares fit of a short filter to every second, so an echo spread
 * over several samples counts in full and a drifting clock does not blur it.
 * Returns the level of the fitted echo over the level played. */
function fitWaveform(
  played: Float64Array,
  returned: Float64Array,
  offset: number,
  delayMs: number,
): number {
  const length = 1_000 * RATE;
  let echo = 0;
  let sent = 0;
  for (let start = 0; start + length <= returned.length; start += length) {
    const shift = start + offset - Math.round(delayMs * RATE) + TAPS_BEFORE;
    // Only samples for which every tap has a played sample.
    const from = Math.max(0, TAPS - shift);
    const to = Math.min(length, played.length - shift);
    if (to - from < 4 * TAPS) continue;
    const at = shift + from;
    const n = to - from;
    // Products of the played audio with itself and with what came back, for
    // each pair of taps. Each diagonal follows from its first element.
    const matrix = new Float64Array(TAPS * TAPS);
    const cross = new Float64Array(TAPS);
    for (let tap = 0; tap < TAPS; tap++) {
      let own = 0;
      let both = 0;
      for (let i = 0; i < n; i++) {
        const sample = played[at + i - tap]!;
        own += sample * played[at + i]!;
        both += sample * returned[start + from + i]!;
      }
      cross[tap] = both;
      for (let i = tap, j = 0; i < TAPS; i++, j++) {
        matrix[i * TAPS + j] = matrix[j * TAPS + i] = own;
        own +=
          played[at - 1 - i]! * played[at - 1 - j]! -
          played[at + n - 1 - i]! * played[at + n - 1 - j]!;
      }
    }
    const level = matrix[0]!;
    if (level < n) continue;
    let power = 0;
    for (let i = 0; i < n; i++) power += returned[start + from + i]! ** 2;
    for (let i = 0; i < TAPS; i++) matrix[i * TAPS + i]! += 1e-4 * level;
    const filter = cross.slice();
    solve(matrix, filter, TAPS);
    let explained = 0;
    for (let i = 0; i < TAPS; i++) explained += filter[i]! * cross[i]!;
    // The fit also explains a little of any unrelated sound. Take that back.
    const unrelated = Math.max(0, power - explained) / (n - TAPS);
    echo += explained - TAPS * unrelated;
    sent += level;
  }
  return sent ? Math.sqrt(Math.max(0, echo) / sent) : 0;
}

/** A mobile codec rebuilds the waveform, but it keeps the loudness. */
function compareLevels(
  played: Float64Array,
  returned: Float64Array,
  offset: number,
): EchoEstimate | null {
  const xEnergy = energyBefore(played);
  const yEnergy = energyBefore(returned);
  const count = Math.max(0, Math.floor((returned.length - PACKET) / HOP) + 1);
  const y = Float64Array.from(
    { length: count },
    (_, i) => between(yEnergy, i * HOP, i * HOP + PACKET) / PACKET,
  );
  const levels = (delay: number) =>
    Float64Array.from({ length: count }, (_, i) => {
      const from = i * HOP + offset - delay;
      return between(xEnergy, from, from + PACKET) / PACKET;
    });
  let best = { match: 0, delay: 0 };
  const yLevel = y.map(Math.sqrt);
  for (let ms = EARLIEST_MS; ms <= LATEST_MS; ms += HOP / RATE) {
    const match = correlation(levels(ms * RATE).map(Math.sqrt), yLevel);
    if (match > best.match) best = { match, delay: ms * RATE };
  }
  const seconds = returned.length / RATE / 1_000;
  if (!(best.match >= LEVEL_MATCH / Math.sqrt(seconds))) return null;
  // The loudest quarter of the playback against its pauses. What the line
  // carries anyway is in both.
  const x = levels(best.delay);
  const order = Array.from(x.keys()).sort((a, b) => x[a]! - x[b]!);
  const quarter = Math.floor(count / 4);
  const rise = (of: Float64Array) => {
    let sum = 0;
    for (let i = 0; i < quarter; i++)
      sum += of[order[count - 1 - i]!]! - of[order[i]!]!;
    return sum;
  };
  const ratio = Math.sqrt(Math.max(0, rise(y)) / rise(x));
  return ratio > 0
    ? { ratio, delayMs: best.delay / RATE, waveform: false }
    : null;
}

function correlation(a: Float64Array, b: Float64Array): number {
  const n = a.length;
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    sa += x;
    sb += y;
    saa += x * x;
    sbb += y * y;
    sab += x * y;
  }
  const spread = (saa - (sa * sa) / n) * (sbb - (sb * sb) / n);
  return spread > 0 ? (sab - (sa * sb) / n) / Math.sqrt(spread) : 0;
}
