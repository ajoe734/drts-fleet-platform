import {
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";

// In-band telephone keys. The caller sends the two tones as ordinary PCMU,
// and the PBX side finds the key in the packets it received.
const RATE = 8000;
const FRAME = 160;
const rows = [697, 770, 852, 941];
const columns = [1209, 1336, 1477, 1633];
const keys = ["123A", "456B", "789C", "*0#D"];

export function digitTone(digit, frames = 8) {
  const row = keys.findIndex((line) => line.includes(digit));
  if (digit.length !== 1 || row < 0) throw Error("digit");
  const tones = [rows[row], columns[keys[row].indexOf(digit)]];
  const pcm = Buffer.alloc(frames * FRAME * 2);
  for (let i = 0; i < frames * FRAME; i++) {
    const sum = tones.reduce(
      (total, hz) => total + Math.sin((2 * Math.PI * hz * i) / RATE),
      0,
    );
    pcm.writeInt16LE(Math.round(sum * 6000), i * 2);
  }
  const bytes = Buffer.from(pcm16LeToUlaw(pcm));
  return Array.from({ length: frames }, (_, i) =>
    bytes.subarray(i * FRAME, (i + 1) * FRAME),
  );
}

// Goertzel: how much of the frame's energy one frequency holds, 0 to 1.
function share(samples, energy, hz) {
  const factor = 2 * Math.cos((2 * Math.PI * hz) / RATE);
  let last = 0;
  let previous = 0;
  for (const sample of samples)
    [previous, last] = [last, sample + factor * last - previous];
  const power = last ** 2 + previous ** 2 - factor * last * previous;
  return (2 * power) / (samples.length * energy);
}

export function frameDigit(payload) {
  if (payload.length !== FRAME) return;
  const pcm = Buffer.from(ulawToPcm16Le(payload));
  const samples = Array.from({ length: FRAME }, (_, i) =>
    pcm.readInt16LE(i * 2),
  );
  const energy = samples.reduce((sum, sample) => sum + sample ** 2, 0);
  if (energy / FRAME < 500 ** 2) return;
  const strongest = (frequencies) =>
    frequencies
      .map((hz, index) => ({ index, part: share(samples, energy, hz) }))
      .reduce((a, b) => (b.part > a.part ? b : a));
  const row = strongest(rows);
  const column = strongest(columns);
  // Two clean tones and nothing else. Speech spreads its energy further.
  if (row.part < 0.25 || column.part < 0.25 || row.part + column.part < 0.85)
    return;
  return keys[row.index][column.index];
}

// Reports a key when it is released, with the time it was held.
export function keyDetector(onKey, minimumFrames = 3) {
  let held;
  return (payload) => {
    const digit = frameDigit(payload);
    if (digit !== undefined && digit === held?.digit) return void held.frames++;
    if (held && held.frames >= minimumFrames)
      onKey({ digit: held.digit, durationMs: held.frames * 20 });
    held = digit === undefined ? undefined : { digit, frames: 1 };
  };
}
