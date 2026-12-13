import { createHash } from "node:crypto";

import {
  PAIRED_RECORDING_CAPTURE_ID_PATTERN,
  PAIRED_RECORDING_FRAME_SAMPLES,
  PAIRED_RECORDING_MAX_SAMPLES,
  PAIRED_RECORDING_SAMPLE_RATE_HZ,
  type PairedRecordingCursorWire,
} from "./paired-recording-contract";

/**
 * Reference implementation of the `DRTS_PAIRED_RECORDING()` provider's
 * capture state machine — the logic
 * `infra/gcp/voice-pbx/asterisk-modules/func_drts_paired_recording.c`
 * ports into a real, loadable Asterisk dialplan function. It is kept here,
 * in plain TypeScript, so the exact sample-cursor/digest/gap/consent
 * discipline can be driven deterministically by offline fixtures
 * (tests/unit/voice-native-sip-gcp/uv-rec-002-pbx-paired-source.test.ts)
 * without an Asterisk process, a real carrier call, or any network access
 * — none of which this VM may start for this task (see AGENTS.md's VM
 * restriction and this task's own acceptance text).
 *
 * Both legs of one carrier channel are captured by two independent
 * audiohook directions (RX = inbound, TX = outbound) at
 * PAIRED_RECORDING_SAMPLE_RATE_HZ, 20ms/160-sample frames each. A stereo
 * sample pair is only ever committed to the prefix once BOTH legs have
 * delivered their frame at the same sample offset — the shared timebase
 * the consumer's cursor depends on is therefore enforced by construction,
 * not inferred after the fact from wall-clock arrival time or either
 * file's length.
 */

export type PairedRecordingLeg = "inbound" | "outbound";

export interface PairedRecordingFrame {
  leg: PairedRecordingLeg;
  /** The sample offset, within this leg's own frame sequence, where this frame's first sample begins (frameIndex * PAIRED_RECORDING_FRAME_SAMPLES). */
  sampleOffset: number;
  /** Exactly PAIRED_RECORDING_FRAME_SAMPLES 16-bit PCM samples, one leg, one frame. */
  pcm: Int16Array;
  /**
   * Wall-clock arrival time (ISO-8601, millisecond precision). Used only
   * once, to stamp sampleZeroUtc on the very first frame actually
   * committed to the prefix — never to compute committedSamples, cursor
   * advancement, or the carrier cutoff. Doing the latter is exactly the
   * false-common-origin-closure bug this task exists to replace (see
   * .local/supervisor-monitor-20261202/1755-rec-002-false-common-origin-closure-replay.json).
   */
  arrivedAtUtc: string;
}

export interface PairedRecordingArmRequest {
  captureId: string;
  carrierChannelId: string;
  /**
   * True only once the dialplan has already verified a post-consent gate
   * for this exact channel (e.g. a prior `DRTS_RECORDING_CONSENT` channel
   * variable == "granted") before arming this capture. The producer
   * refuses to accept or commit any audio frame without it.
   */
  consentGranted: boolean;
}

function toFrameBytesLE(pcm: Int16Array): Buffer {
  const out = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i]!, i * 2);
  return out;
}

/**
 * One armed paired capture. Outlives the carrier channel on purpose: the
 * registry below (PairedRecordingRegistry) keeps this object alive by
 * captureId after `onCarrierHangup()`, independent of any Asterisk channel
 * pointer's own lifecycle, so the final cursor/digest stay readable after
 * the carrier leg is gone (this task's acceptance requirement #3).
 */
export class PairedRecordingCapture {
  readonly captureId: string;
  readonly carrierChannelId: string;
  private readonly consentGranted: boolean;

  private sampleZeroUtc: string | null = null;
  private committedSamples = 0;
  private prefixBytes: Buffer = Buffer.alloc(0);
  private nextInboundOffset = 0;
  private nextOutboundOffset = 0;
  private pendingInbound: Int16Array | null = null;
  private pendingInboundAtUtc: string | null = null;
  private pendingOutbound: Int16Array | null = null;
  private pendingOutboundAtUtc: string | null = null;
  /** Set on the first consent failure, wrong-leg delivery, truncated frame, unresolved gap, or corrupted retransmit. Freezing stops the prefix from growing further, but never erases what was already committed. */
  private frozen = false;

  constructor(req: PairedRecordingArmRequest) {
    if (!PAIRED_RECORDING_CAPTURE_ID_PATTERN.test(req.captureId)) {
      throw new Error(`invalid captureId "${req.captureId}"`);
    }
    if (!req.carrierChannelId.trim()) {
      throw new Error("carrierChannelId must be non-empty");
    }
    this.captureId = req.captureId;
    this.carrierChannelId = req.carrierChannelId;
    this.consentGranted = req.consentGranted;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  /**
   * Feeds one leg's one frame, tagged with the channel it was actually
   * captured from. Returns true only if the frame was accepted (committed
   * as new data, or recognized as a harmless exact retransmit of already-
   * committed data); false on any rejection (unconsented, wrong leg,
   * truncated, gap, or corrupted retransmit) — none of which ever un-does
   * previously committed data.
   */
  acceptFrame(frame: PairedRecordingFrame, observedChannelId: string): boolean {
    if (this.frozen) return false;
    if (!this.consentGranted) {
      this.frozen = true;
      return false;
    }
    if (observedChannelId !== this.carrierChannelId) {
      this.frozen = true;
      return false;
    }
    if (frame.pcm.length !== PAIRED_RECORDING_FRAME_SAMPLES) {
      this.frozen = true;
      return false;
    }
    const expected =
      frame.leg === "inbound" ? this.nextInboundOffset : this.nextOutboundOffset;
    if (frame.sampleOffset < expected) {
      return this.acceptRetransmit(frame, expected);
    }
    if (frame.sampleOffset !== expected) {
      // A forward jump is a gap: freeze at the last committed boundary
      // instead of ever stitching non-adjacent audio together.
      this.frozen = true;
      return false;
    }
    if (frame.leg === "inbound") {
      this.pendingInbound = frame.pcm;
      this.pendingInboundAtUtc = frame.arrivedAtUtc;
    } else {
      this.pendingOutbound = frame.pcm;
      this.pendingOutboundAtUtc = frame.arrivedAtUtc;
    }
    if (this.pendingInbound && this.pendingOutbound) {
      // Sample zero's own wall-clock moment is whichever leg's audio for
      // that sample position was actually captured first, never the later
      // leg's arrival (that would be the "equal WAV length, duplicate
      // pre-arm time" false-common-origin bug this task replaces — see
      // .local/supervisor-monitor-20261202/1755-rec-002-false-common-origin-closure-replay.json).
      const earliestAtUtc =
        Date.parse(this.pendingInboundAtUtc!) <= Date.parse(this.pendingOutboundAtUtc!)
          ? this.pendingInboundAtUtc!
          : this.pendingOutboundAtUtc!;
      this.commitFrame(this.pendingInbound, this.pendingOutbound, earliestAtUtc);
      this.pendingInbound = null;
      this.pendingInboundAtUtc = null;
      this.pendingOutbound = null;
      this.pendingOutboundAtUtc = null;
    }
    return true;
  }

  private commitFrame(
    inbound: Int16Array,
    outbound: Int16Array,
    arrivedAtUtc: string,
  ): void {
    const inboundBytes = toFrameBytesLE(inbound);
    const outboundBytes = toFrameBytesLE(outbound);
    const interleaved = Buffer.alloc(PAIRED_RECORDING_FRAME_SAMPLES * 4);
    for (let i = 0; i < PAIRED_RECORDING_FRAME_SAMPLES; i++) {
      interleaved[i * 4] = inboundBytes[i * 2]!;
      interleaved[i * 4 + 1] = inboundBytes[i * 2 + 1]!;
      interleaved[i * 4 + 2] = outboundBytes[i * 2]!;
      interleaved[i * 4 + 3] = outboundBytes[i * 2 + 1]!;
    }
    this.prefixBytes = Buffer.concat([this.prefixBytes, interleaved]);
    this.nextInboundOffset += PAIRED_RECORDING_FRAME_SAMPLES;
    this.nextOutboundOffset += PAIRED_RECORDING_FRAME_SAMPLES;
    const nextCommitted = this.committedSamples + PAIRED_RECORDING_FRAME_SAMPLES;
    if (nextCommitted > PAIRED_RECORDING_MAX_SAMPLES) {
      // Cap reached: stop extending rather than publish a cursor the
      // consumer's own MAX_PAIRED_CAPTURE_SAMPLES bound would reject.
      this.prefixBytes = this.prefixBytes.subarray(0, this.prefixBytes.length - interleaved.length);
      this.frozen = true;
      return;
    }
    this.committedSamples = nextCommitted;
    if (this.sampleZeroUtc === null) {
      const ms = Date.parse(arrivedAtUtc);
      this.sampleZeroUtc = new Date(ms).toISOString();
    }
  }

  /** A duplicate/out-of-order resend of already-committed data is a benign no-op only if its content matches exactly what was already committed at that position; a mismatching retransmit is treated as a data-integrity violation (freeze), since a published digest can never be retroactively revised. */
  private acceptRetransmit(
    frame: PairedRecordingFrame,
    alreadyCommittedThrough: number,
  ): boolean {
    if (frame.sampleOffset % PAIRED_RECORDING_FRAME_SAMPLES !== 0) {
      this.frozen = true;
      return false;
    }
    const frameIndex = frame.sampleOffset / PAIRED_RECORDING_FRAME_SAMPLES;
    const byteBase = frameIndex * PAIRED_RECORDING_FRAME_SAMPLES * 4;
    const legByteOffset = frame.leg === "inbound" ? 0 : 2;
    const candidate = toFrameBytesLE(frame.pcm);
    for (let i = 0; i < PAIRED_RECORDING_FRAME_SAMPLES; i++) {
      const committedLo = this.prefixBytes[byteBase + i * 4 + legByteOffset];
      const committedHi = this.prefixBytes[byteBase + i * 4 + legByteOffset + 1];
      if (committedLo !== candidate[i * 2] || committedHi !== candidate[i * 2 + 1]) {
        this.frozen = true;
        return false;
      }
    }
    void alreadyCommittedThrough;
    return true;
  }

  /** Marks carrier teardown. Only stops future frame acceptance — the committed prefix, cursor, and digest already produced remain intact and readable afterward. */
  onCarrierHangup(): void {
    this.frozen = true;
  }

  /** The structured cursor, or null if nothing gap-free has been committed yet (empty source / lost continuity before any valid boundary — "reject evidence" per this task's acceptance text). */
  cursor(): PairedRecordingCursorWire | null {
    if (this.committedSamples < PAIRED_RECORDING_FRAME_SAMPLES || this.sampleZeroUtc === null) {
      return null;
    }
    return {
      captureId: this.captureId,
      carrierChannelId: this.carrierChannelId,
      rateHz: PAIRED_RECORDING_SAMPLE_RATE_HZ,
      sampleZeroUtc: this.sampleZeroUtc,
      committedSamples: this.committedSamples,
      prefixSha256: createHash("sha256").update(this.prefixBytes).digest("hex"),
      gapFree: true,
    };
  }

  /** The exact wire string `DRTS_PAIRED_RECORDING()`'s GET would return, or null when there is nothing to publish yet. */
  cursorWireValue(): string | null {
    const cursor = this.cursor();
    return cursor === null ? null : JSON.stringify(cursor);
  }

  /** The committed interleaved PCM bytes, as they would be read back from the stored-recording file endpoint. */
  rawPrefixBytes(): Buffer {
    return Buffer.from(this.prefixBytes);
  }
}

/**
 * Keys live captures by captureId, independent of channel lifecycle —
 * standing in for the C module's own static hash table
 * (func_drts_paired_recording.c). A GET for a captureId that was never
 * armed (function-absent) or whose channel no longer matches
 * (carrier-gone's channelId check happens at the HTTP layer, already
 * covered by the cited consumer's own verifyLiveRecording/variable-get
 * behavior) returns null here, standing in for Asterisk's 404.
 */
export class PairedRecordingRegistry {
  private readonly captures = new Map<string, PairedRecordingCapture>();

  arm(req: PairedRecordingArmRequest): PairedRecordingCapture {
    const capture = new PairedRecordingCapture(req);
    this.captures.set(req.captureId, capture);
    return capture;
  }

  get(captureId: string): PairedRecordingCapture | null {
    return this.captures.get(captureId) ?? null;
  }
}
