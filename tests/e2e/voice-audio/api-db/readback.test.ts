import { describe, expect, it } from "vitest";
import { hostedControlUrl, withVoiceAudioDatabase } from "./postgres-run";
import { assertHangupReplay } from "./readback";

const replayFixture: Parameters<typeof assertHangupReplay>[0] = {
  action: "create_owned_order",
  intentId: "intent",
  operationRef: "operation",
  confirmationId: "confirmation",
  proposalVersion: 1,
  draftVersion: 1,
  receiptId: "receipt",
  receiptVersion: 1,
  orderId: "order",
  orderVersion: 2,
  orderStatus: "assigned",
  callState: "awaiting_dispatch",
  dispatchWorkStatus: "completed",
  dispatchJobs: [{ id: "job", status: "assigned" }],
  offers: [
    {
      id: "assignment",
      jobId: "job",
      taskId: "task",
      status: "assigned",
      acceptanceDeadline: "2026-12-12T00:01:00.000Z",
    },
  ],
  driverTasks: [
    { id: "task", assignmentId: "assignment", status: "pending_acceptance" },
  ],
};

describe("voice audio PostgreSQL guard (offline)", () => {
  const control = "postgresql://synthetic@127.0.0.1:5432/voice_audio_control";
  it("rejects implicit activation before executing the run callback", async () => {
    const unreachable = async () => {
      throw new Error("run callback executed");
    };
    await expect(
      withVoiceAudioDatabase({ DATABASE_URL: control }, unreachable),
    ).rejects.toThrow("requires an authorized hosted run");
  });
  it("accepts the dedicated runner control target", () => {
    expect(
      hostedControlUrl({
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL: control,
      }).pathname,
    ).toBe("/voice_audio_control");
  });
  it.each([
    "postgresql://synthetic@db.example.com/voice_audio_control",
    "postgresql://synthetic@127.0.0.1/drts_fleet_platform",
    `${control}?host=db.example.com`,
    `${control}?dbname=another_database`,
  ])("rejects unrelated configuration %s", (url) => {
    expect(() =>
      hostedControlUrl({
        VOICE_AUDIO_HOSTED_PG: "1",
        VOICE_AUDIO_PG_CONTROL_URL: url,
      }),
    ).toThrow("dedicated loopback");
  });
});

describe("hangup readback comparison (offline)", () => {
  const closed = { ...replayFixture, callState: "closed" };
  it("accepts a closed session with the original durable business identities", () => {
    expect(() => assertHangupReplay(replayFixture, closed)).not.toThrow();
  });
  it("requires a durably closed call", () => {
    expect(() => assertHangupReplay(replayFixture, replayFixture)).toThrow(
      "persisted call closure",
    );
  });
  it("requires pre-close evidence", () => {
    expect(() => assertHangupReplay(closed, closed)).toThrow(
      "persisted call closure",
    );
  });
  it.each([
    { operationRef: "another-operation" },
    { confirmationId: "another-confirmation" },
    { receiptId: "another-receipt" },
    { receiptVersion: 2 },
    { orderId: "another-order" },
    { orderVersion: 3 },
    { dispatchJobs: [] },
    { offers: [] },
    { driverTasks: [] },
  ])("rejects changed replay evidence %j", (change) => {
    expect(() =>
      assertHangupReplay(replayFixture, { ...closed, ...change }),
    ).toThrow("changed the committed booking or dispatch");
  });
});
