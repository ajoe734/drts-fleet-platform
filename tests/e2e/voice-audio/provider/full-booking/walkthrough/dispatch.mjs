// What stops a booked order from being dispatched, by fixed codes only.
// With WALKTHROUGH_RECORDER=1 the call's recording is finished right after the
// first refusal, with the evidence D1's booking probe uses. No recorder made
// it, so such a run only shows what would happen next.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dispatchFile, recorderFile } from "./shared.mjs";

const load = (path) =>
  createRequire(import.meta.url)("../../../../../../apps/api/dist/" + path);
const note = (entry) =>
  appendFileSync(
    dispatchFile,
    JSON.stringify({ at: Date.now(), ...entry }) + "\n",
  );

export function observeDispatch() {
  const { OwnedAutonomousDispatchExecutorService: Executor } = load(
    "modules/owned-mobility/owned-autonomous-dispatch-executor.service.js",
  );
  const request = Executor.prototype.requestDispatch;
  let finished = !existsSync(recorderFile);
  Executor.prototype.requestDispatch = async function (...args) {
    try {
      const result = await request.apply(this, args);
      note({ dispatch: result.status });
      return result;
    } catch (error) {
      const details = error.getResponse?.().error?.details ?? {};
      note({
        dispatch: error.code ?? error.name,
        gates: details.gateTypes ?? details.gate_types,
      });
      if (!finished) {
        finished = true;
        note({ recording: await finishRecording().catch((e) => e.name) });
      }
      throw error;
    }
  };
}

const adapter = {
  async finalizeRecording({ scope }) {
    const manifest = Buffer.from(JSON.stringify(scope));
    const endedAt = new Date().toISOString();
    return {
      scope,
      recordingId: scope.recordingId,
      manifestRef: {
        objectKey: `synthetic/${scope.recordingId}/manifest`,
        objectVersion: "1",
        checksum: createHash("sha256").update(manifest).digest("hex"),
        byteLength: manifest.byteLength,
        durableAt: endedAt,
      },
      coverage: {
        startMs: 0,
        endMs: 1000,
        channels: ["inbound", "outbound"],
        closedEventId: randomUUID(),
        endedAt,
      },
      verifiedAt: endedAt,
    };
  },
};

async function finishRecording() {
  const { DatabaseService } = load("common/db/index.js");
  const { VoiceBookingRepository } = load(
    "modules/voice-booking/voice-booking.repository.js",
  );
  const { VoiceCommandRunnerService } = load(
    "modules/voice-booking/voice-command-runner.service.js",
  );
  const database = new DatabaseService();
  const repository = new VoiceBookingRepository(database);
  const runner = new VoiceCommandRunnerService(
    { repository },
    undefined,
    undefined,
    undefined,
    undefined,
    adapter,
  );
  try {
    const {
      rows: [call],
    } = await database.query(
      `SELECT s.voice_session_id AS id, s.call_id, l.leg_id
       FROM voice.session s JOIN voice.call_leg l USING (voice_session_id)`,
    );
    await repository.withTransaction((tx) =>
      runner.enqueueWorkItem(tx, {
        voiceSessionId: call.id,
        workType: "finalize_recording",
        dedupeKey: `finalize_recording:ai:${call.call_id}`,
        payloadRef: JSON.stringify({
          recordingId: `recording-${call.call_id}`,
          legId: call.leg_id,
        }),
      }),
    );
    const done = await runner.runOnce({
      supportedTypes: ["finalize_recording"],
    });
    return done?.success === true || String(done?.error).slice(0, 120);
  } finally {
    await database.onModuleDestroy();
  }
}
