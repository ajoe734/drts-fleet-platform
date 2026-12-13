import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import {
  VoiceCallbackService,
  type CreatePbxCallbackInput,
} from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import {
  VoiceHandoffService,
  type PbxCallbackConsentEvidence,
} from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { VoiceQueryExecutor } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { HandoffQueueItem } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { callbackTransport } from "../audit-voice-application-regression-20261018/callback-transport";

beforeEach(() => {
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION", "v1");
  vi.stubEnv("VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const f = callbackTransport();
  const query = f.db.query;
  const ledger: string[] = [];
  let callbackInsertFails = false;
  let sessionClosed = false;
  let transaction: { tasks: number; revisions: number } | undefined;
  f.db.query = async (sql, args) => {
    if (sql === "BEGIN") {
      ledger.push("begin");
      transaction = { tasks: f.tasks.length, revisions: f.revisions.length };
    } else if (sql === "COMMIT") {
      ledger.push("commit");
      transaction = undefined;
    } else if (sql === "ROLLBACK") {
      ledger.push("rollback");
      if (transaction) {
        f.tasks.length = transaction.tasks;
        f.revisions.length = transaction.revisions;
        transaction = undefined;
      }
    } else if (sql.includes("SELECT * FROM voice.session WHERE") && sql.includes("FOR UPDATE")) {
      ledger.push("lock session");
    } else if (sql.includes("INSERT INTO voice.contact_role_revision")) {
      ledger.push("seal contact and consent");
    } else if (sql.includes("INSERT INTO voice.callback_task_contact_binding")) {
      ledger.push("bind callback to consent");
    } else if (sql.includes("INSERT INTO voice.callback_task")) {
      ledger.push("insert callback and receipt");
      if (callbackInsertFails) throw new Error("fixture callback insert failed");
    }
    if (sql.includes("FROM voice.call_leg")) {
      expect(args).toEqual(["session-1", "provider-1", "carrier-1"]);
      return { rows: [{ leg_id: "leg-1" }], rowCount: 1 };
    }
    const result = await query(sql, args);
    if (sql.includes("FROM voice.session WHERE")) {
      return { ...result, rows: result.rows.map((row) => ({
        ...row, resource_scope_id: "scope-1", media_state: sessionClosed ? "ended" : "active",
        dialog_state: sessionClosed ? "closed" : "handoff_pending",
        control_owner: "handoff", call_id: "call-1", route_profile_version: 7, lease_epoch: 3,
        provider_account_id: "provider-1", provider_call_id: "carrier-1",
      })) };
    }
    return result;
  };
  await f.contacts.initializeContacts({
    voiceSessionId: "session-1", callerPhone: "0911000111", consentRef: "booking-contact-only",
    callbackRecipientRole: "custom", customCallbackRecipient: { name: "Different recipient", phone: "0922000222" },
  });
  const input: CreatePbxCallbackInput = {
    voiceSessionId: "session-1", resourceScopeId: "scope-1", handoffId: "handoff-1", bridgeAttempt: 2,
    callerRevision: 1, consentRef: "asterisk-callback:offer-fixture:event-fixture",
    consentProofHash: "a".repeat(64),
    scheduledAt: "2026-05-01T14:00:00Z", dueAt: "2026-05-01T14:15:00Z",
    authoriseHandoff: vi.fn(async (executor) => {
      expect(executor.query).toBe(f.db.query);
      expect(transaction).toBeDefined();
      ledger.push("authorise exact handoff");
    }),
  };
  ledger.length = 0;
  return {
    ...f, ledger, input,
    callback: () => new VoiceCallbackService(f.repo, f.db as never, new VoiceContactService(f.repo)),
    rejectInsert: () => { callbackInsertFails = true; },
    closeSession: () => { sessionClosed = true; },
  };
}

it("atomically binds the PBX consent to the original caller, callback task and immutable receipt", async () => {
  const f = await fixture();
  const originalRevisionCount = f.revisions.length;
  const created = await f.callback().createPbxCallback(f.input);
  expect(f.ledger).toEqual([
    "begin", "authorise exact handoff", "lock session", "seal contact and consent",
    "insert callback and receipt", "bind callback to consent", "commit",
  ]);
  expect(created.task).toMatchObject({
    contactPhone: "0911000111", contactRole: "callbackRecipient",
    consentRef: f.input.consentRef, scheduledAt: "2026-05-01T14:00:00.000Z",
  });
  expect(created.receipt).toMatchObject({ status: "succeeded", taskId: created.task.taskId });
  expect(f.revisions).toHaveLength(originalRevisionCount + 1);
  expect(f.tasks).toHaveLength(1);
  f.closeSession();
  const replay = await f.callback().createPbxCallback(f.input);
  expect(replay.replayed).toBe(true);
  expect(replay.receipt).toEqual(created.receipt);
  expect(f.input.authoriseHandoff).toHaveBeenCalledOnce();
  await expect(f.callback().createPbxCallback({ ...f.input, consentProofHash: "b".repeat(64) }))
    .rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
  expect(f.tasks).toHaveLength(1);
  expect(f.revisions).toHaveLength(originalRevisionCount + 1);
});

it("rejects a stale or foreign asserted-caller binding even if another callback recipient was configured", async () => {
  const f = await fixture();
  const originalRevisionCount = f.revisions.length;
  await expect(f.callback().createPbxCallback({ ...f.input, callerRevision: 2 }))
    .rejects.toMatchObject({ code: "CALLBACK_CONTACT_REVISION_CHANGED" });
  await expect(f.callback().createPbxCallback({
    ...f.input,
    authoriseHandoff: async () => {
      throw new ApiRequestError(409, "VOICE_HANDOFF_IDENTITY_MISMATCH", "Fixture rejects a different bridge.");
    },
  })).rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
  expect(f.tasks).toHaveLength(0);
  expect(f.revisions).toHaveLength(originalRevisionCount);
});

it("rolls back the sealed consent if inserting the callback fails", async () => {
  const f = await fixture();
  const originalRevisionCount = f.revisions.length;
  f.rejectInsert();
  await expect(f.callback().createPbxCallback(f.input)).rejects.toThrow("fixture callback insert failed");
  expect(f.ledger).toEqual([
    "begin", "authorise exact handoff", "lock session", "seal contact and consent", "insert callback and receipt", "rollback",
  ]);
  expect(f.tasks).toHaveLength(0);
  expect(f.revisions).toHaveLength(originalRevisionCount);
});

it.each(["before", "after"] as const)("rejects a new PBX callback claim or attempt %s the agreed window", async (when) => {
  const f = await fixture();
  const now = Date.now();
  const startsAt = now + (when === "before" ? 120_000 : -120_000);
  const service = f.callback();
  const { task } = await service.createPbxCallback({
    ...f.input, scheduledAt: new Date(startsAt).toISOString(), dueAt: new Date(startsAt + 60_000).toISOString(),
  });
  const command = { taskId: task.taskId, expectedVersion: task.version, operatorId: "fixture-operator" };
  await expect(service.claimCallbackDurable(command)).rejects.toMatchObject({ code: "CALLBACK_CONSENT_WINDOW_CLOSED" });
  await expect(service.recordAttemptDurable({ ...command, outcome: "answered" }))
    .rejects.toMatchObject({ code: "CALLBACK_CONSENT_WINDOW_CLOSED" });
});

/** Shared scaffolding for the protected worker-endpoint tests below. Unlike
 * the first such test, the handoff item starts already `unanswered` -- the
 * VOICE_SCOPE_DENIED / identity-mismatch probing is that test's own concern. */
function callbackHarness(f: Awaited<ReturnType<typeof fixture>>) {
  const hash = "a".repeat(64);
  vi.stubEnv("VOICE_PBX_CALLBACK_OFFER_POLICIES", JSON.stringify([
    { brandId: "brand-1", routeProfileVersion: 7, policyId: "callback-consent-v1",
      format: "ulaw", audioSha256: hash, windowSeconds: 900 },
  ]));
  const item = {
    handoffId: "handoff-1", voiceSessionId: "session-1", callId: "call-1", resourceScopeId: "scope-1",
    status: "unanswered", assignedAgentId: "agent-1", bridgeAttempts: 2, lastError: "pbx_dial:no_answer",
  } as HandoffQueueItem;
  const queue = {
    getHandoffItem: async () => item,
    updateSummaryWith: async <T>(
      handoffId: string,
      build: (current: HandoffQueueItem, executor: VoiceQueryExecutor) => Promise<{ result: T; summary?: unknown }>,
      executor?: VoiceQueryExecutor,
    ) => {
      expect(handoffId).toBe(item.handoffId);
      const tx = executor ?? { query: f.db.query } as unknown as VoiceQueryExecutor;
      const result = await build(item, tx);
      if (result.summary !== undefined) item.summary = result.summary;
      return result.result;
    },
  };
  const service = new VoiceHandoffService(
    f.repo, {} as never,
    { findResourceScopeById: async () => ({ brandId: "brand-1", status: "active" }) } as never,
    queue as never, undefined, undefined, f.callback(), f.contacts,
  );
  // `leaseEpoch` always comes from the verified capability token's claims
  // server-side (apps/api/.../voice-booking.controller.ts authorisePbxCallback),
  // never from the request body -- a takeover is simulated by advancing what
  // the *next* capability verification returns, not by changing the request.
  // A real takeover also advances the session's own stored lease_epoch (the
  // CAS fence `matchesActivePbxSession` checks), so keep both in lockstep.
  let currentLeaseEpoch = 3;
  const baseQuery = f.db.query;
  f.db.query = async (sql, args) => {
    const result = await baseQuery(sql, args);
    if (sql.includes("FROM voice.session WHERE")) {
      return { ...result, rows: result.rows.map((row) => ({ ...row, lease_epoch: currentLeaseEpoch })) };
    }
    return result;
  };
  const authenticate = async ({ authorization }: { authorization: string }) => {
    expect(authorization).toBe("Bearer callback-capability");
    return { servicePrincipalId: "media-worker", voiceSessionId: "session-1", resourceScopeId: "scope-1",
      routeProfileVersion: 7, leaseEpoch: currentLeaseEpoch, scopes: ["session_execute"] };
  };
  const controller = new VoiceBookingController(
    {} as never, {} as never, undefined, undefined, { authenticate } as never,
    undefined, undefined, undefined, service,
  );
  const identity = { actorType: "system", principalId: "media-worker", scopes: ["voice:capability:issue"] } as
    NonNullable<Parameters<VoiceBookingController["offerPbxCallback"]>[2]>;
  const binding = { agentId: "agent-1", expectedBridgeAttempt: 2, carrierChannelId: "carrier-1" };
  const client = new VoiceApiClient({
    baseUrl: "https://fixture-api.invalid",
    async fetchImpl(input, init) {
      const headers = new Headers(init?.headers);
      const token = headers.get("x-drts-voice-capability")!;
      const body = JSON.parse(String(init?.body));
      const operation = new URL(String(input)).pathname.split("/").at(-1);
      const result = operation === "pbx-callback-offer"
        ? await controller.offerPbxCallback("session-1", "handoff-1", identity, token, body)
        : await controller.acceptPbxCallback("session-1", "handoff-1", identity, token, body);
      return Response.json(result);
    },
  }, { getToken: async () => "callback-workload" });
  const reservation = { ...binding, voiceSessionId: "session-1", handoffId: "handoff-1",
    endpointName: "fixture-agent", leaseEpoch: 3, expectedSessionVersion: 1 };
  const signal = AbortSignal.timeout(2_000);
  const submit = <E extends PbxCallbackConsentEvidence>(event: E) => controller.acceptPbxCallback(
    "session-1", "handoff-1", identity, "Bearer callback-capability", { ...binding, evidence: event },
  );
  return {
    hash, item, controller, client, reservation, signal, submit,
    takeOver: (leaseEpoch: number) => { currentLeaseEpoch = leaseEpoch; },
  };
}

it("rejects callback consent evidence answered after the offer's own expiry window", async () => {
  const f = await fixture();
  const { hash, client, reservation, signal, submit } = callbackHarness(f);
  const offer = (await client.getPbxCallbackOffer(reservation, "callback-capability", signal)).offer!;
  expect(offer).toMatchObject({ audioSha256: hash, format: "ulaw" });
  try {
    // The offer's own TTL (45s from issuance) is independent of the caller's
    // wall clock; advance past it without touching the evidence timestamps'
    // own internal ordering (playback strictly before input).
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 46_000);
    const observed = Date.now();
    const carrier = { sessionId: "session-1", carrierChannelId: "carrier-1", carrierLegId: "leg-1", asteriskId: "fixture-pbx" };
    const playback = { ...carrier, connectionId: "carrier-media",
      markerId: "11111111-1111-4111-8111-111111111111", occurredAt: new Date(observed).toISOString() };
    const input = { ...carrier, digit: "1" as const, sourceEventId: `asterisk-dtmf:${hash}`,
      occurredAt: new Date(observed + 160).toISOString(), durationMs: 40 };
    await expect(submit({ ...offer, playback, input }))
      .rejects.toMatchObject({ status: 409, code: "CALLBACK_CONSENT_REQUIRED" });
    expect(f.tasks).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects a brand-new consent proof once an operator takeover has advanced the lease epoch past the offer's own epoch", async () => {
  const f = await fixture();
  const { hash, client, reservation, signal, submit, takeOver } = callbackHarness(f);
  const offer = (await client.getPbxCallbackOffer(reservation, "callback-capability", signal)).offer!;
  // A different operator claims the carrier leg (e.g. a redispatched
  // handoff) before any consent was ever submitted for this offer.
  takeOver(reservation.leaseEpoch + 1);
  const observed = Date.now();
  const carrier = { sessionId: "session-1", carrierChannelId: "carrier-1", carrierLegId: "leg-1", asteriskId: "fixture-pbx" };
  const playback = { ...carrier, connectionId: "carrier-media",
    markerId: "11111111-1111-4111-8111-111111111111", occurredAt: new Date(observed).toISOString() };
  const input = { ...carrier, digit: "1" as const, sourceEventId: `asterisk-dtmf:${hash}`,
    occurredAt: new Date(observed + 160).toISOString(), durationMs: 40 };
  await expect(submit({ ...offer, playback, input }))
    .rejects.toMatchObject({ status: 409, code: "CALLBACK_CONSENT_REQUIRED" });
  expect(f.tasks).toHaveLength(0);
});

it("preserves replay of an already-committed callback receipt across a later operator takeover", async () => {
  const f = await fixture();
  const { hash, client, reservation, signal, submit, takeOver, item } = callbackHarness(f);
  const offer = (await client.getPbxCallbackOffer(reservation, "callback-capability", signal)).offer!;
  const observed = Date.now();
  const carrier = { sessionId: "session-1", carrierChannelId: "carrier-1", carrierLegId: "leg-1", asteriskId: "fixture-pbx" };
  const playback = { ...carrier, connectionId: "carrier-media",
    markerId: "11111111-1111-4111-8111-111111111111", occurredAt: new Date(observed).toISOString() };
  const input = { ...carrier, digit: "1" as const, sourceEventId: `asterisk-dtmf:${hash}`,
    occurredAt: new Date(observed + 160).toISOString(), durationMs: 40 };
  const evidence = { ...offer, playback, input };
  const receipt = await client.submitPbxCallbackConsent(reservation, "callback-capability", evidence, signal);
  expect(receipt).toMatchObject({ taskId: expect.any(String), replayed: false });
  expect(f.tasks).toHaveLength(1);
  // A different operator claims the carrier leg after the commit (e.g. a
  // redispatched handoff): the coordinator's leaseEpoch advances.
  takeOver(reservation.leaseEpoch + 1);
  // Exact replay of the already-committed evidence must still return the
  // original receipt -- idempotent replay is keyed on the task's own action
  // key and is resolved before the (now-stale) offer leaseEpoch is ever
  // re-checked, so a later takeover cannot strand or duplicate the original.
  await expect(client.submitPbxCallbackConsent(reservation, "callback-capability", evidence, signal))
    .resolves.toEqual({ ...receipt, replayed: true });
  expect(f.tasks).toHaveLength(1);
  // A genuinely different consent proof for the same bridge attempt must not
  // mint a second callback or silently overwrite the committed receipt.
  const freshInput = { ...input, sourceEventId: `asterisk-dtmf:${"b".repeat(64)}`,
    occurredAt: new Date(observed + 320).toISOString() };
  await expect(submit({ ...evidence, input: freshInput }))
    .rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
  expect(f.tasks).toHaveLength(1);
  expect(item.summary).toMatchObject({ pbxCallbackConsent: { proofHash: expect.any(String) } });
});

it("uses the protected worker endpoints to bind the approved offer and accept only the same live carrier proof", async () => {
  const f = await fixture();
  const hash = "a".repeat(64);
  vi.stubEnv("VOICE_PBX_CALLBACK_OFFER_POLICIES", JSON.stringify([
    { brandId: "brand-1", routeProfileVersion: 7, policyId: "callback-consent-v1",
      format: "ulaw", audioSha256: hash, windowSeconds: 900 },
  ]));
  const item = {
    handoffId: "handoff-1", voiceSessionId: "session-1", callId: "call-1", resourceScopeId: "scope-1",
    status: "bridging", assignedAgentId: "agent-1", bridgeAttempts: 2, lastError: "pbx_dial:no_answer",
  } as HandoffQueueItem;
  const queue = {
    getHandoffItem: async () => item,
    updateSummaryWith: async <T>(
      handoffId: string,
      build: (current: HandoffQueueItem, executor: VoiceQueryExecutor) => Promise<{ result: T; summary?: unknown }>,
      executor?: VoiceQueryExecutor,
    ) => {
      expect(handoffId).toBe(item.handoffId);
      const tx = executor ?? { query: f.db.query } as unknown as VoiceQueryExecutor;
      const result = await build(item, tx);
      if (result.summary !== undefined) item.summary = result.summary;
      return result.result;
    },
  };
  const service = new VoiceHandoffService(
    f.repo, {} as never,
    { findResourceScopeById: async () => ({ brandId: "brand-1", status: "active" }) } as never,
    queue as never, undefined, undefined, f.callback(), f.contacts,
  );
  const authenticate = async ({ authorization }: { authorization: string }) => {
    expect(authorization).toBe("Bearer callback-capability");
    return { servicePrincipalId: "media-worker", voiceSessionId: "session-1", resourceScopeId: "scope-1",
      routeProfileVersion: 7, leaseEpoch: 3, scopes: ["session_execute"] };
  };
  const controller = new VoiceBookingController(
    {} as never, {} as never, undefined, undefined, { authenticate } as never,
    undefined, undefined, undefined, service,
  );
  const identity = { actorType: "system", principalId: "media-worker", scopes: ["voice:capability:issue"] } as
    NonNullable<Parameters<VoiceBookingController["offerPbxCallback"]>[2]>;
  const binding = { agentId: "agent-1", expectedBridgeAttempt: 2, carrierChannelId: "carrier-1" };
  await expect(controller.offerPbxCallback("session-1", "handoff-1", null, "", binding))
    .rejects.toMatchObject({ code: "VOICE_SCOPE_DENIED" });
  await expect(controller.offerPbxCallback("session-1", "handoff-1", identity, "Bearer callback-capability", binding))
    .rejects.toMatchObject({ code: "VOICE_HANDOFF_IDENTITY_MISMATCH" });
  item.status = "unanswered";
  const client = new VoiceApiClient({
    baseUrl: "https://fixture-api.invalid",
    async fetchImpl(input, init) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer callback-workload");
      const token = headers.get("x-drts-voice-capability")!;
      const body = JSON.parse(String(init?.body));
      const operation = new URL(String(input)).pathname.split("/").at(-1);
      const result = operation === "pbx-callback-offer"
        ? await controller.offerPbxCallback("session-1", "handoff-1", identity, token, body)
        : await controller.acceptPbxCallback("session-1", "handoff-1", identity, token, body);
      return Response.json(result);
    },
  }, { getToken: async () => "callback-workload" });
  const reservation = { ...binding, voiceSessionId: "session-1", handoffId: "handoff-1",
    endpointName: "fixture-agent", leaseEpoch: 3, expectedSessionVersion: 1 };
  const signal = AbortSignal.timeout(2_000);
  const offer = (await client.getPbxCallbackOffer(reservation, "callback-capability", signal)).offer!;
  expect(offer).toMatchObject({ audioSha256: hash, format: "ulaw" });
  await expect(client.getPbxCallbackOffer(reservation, "callback-capability", signal)).resolves.toEqual({ offer });
  const observed = Date.now();
  const carrier = { sessionId: "session-1", carrierChannelId: "carrier-1", carrierLegId: "leg-1", asteriskId: "fixture-pbx" };
  const playback = { ...carrier, connectionId: "carrier-media",
    markerId: "11111111-1111-4111-8111-111111111111", occurredAt: new Date(observed).toISOString() };
  const input = { ...carrier, digit: "1" as const, sourceEventId: `asterisk-dtmf:${hash}`,
    occurredAt: new Date(observed + 160).toISOString(), durationMs: 40 };
  const evidence = { ...offer, playback, input };
  const submit = (event: typeof evidence) => controller.acceptPbxCallback(
    "session-1", "handoff-1", identity, "Bearer callback-capability", { ...binding, evidence: event },
  );
  await expect(submit({ ...evidence, input: { ...input, carrierLegId: "different-leg" } }))
    .rejects.toMatchObject({ code: "CALLBACK_CONSENT_REQUIRED" });
  await expect(submit({ ...evidence, input: { ...input, occurredAt: new Date(observed + 25).toISOString() } }))
    .rejects.toMatchObject({ code: "CALLBACK_CONSENT_REQUIRED" });
  expect(f.tasks).toHaveLength(0);
  const receipt = await client.submitPbxCallbackConsent(reservation, "callback-capability", evidence, signal);
  expect(receipt).toMatchObject({ taskId: expect.any(String), commandId: expect.any(String), replayed: false });
  expect(item.summary).toMatchObject({ pbxCallbackConsent: { proofHash: expect.any(String) } });
  f.closeSession();
  await expect(client.submitPbxCallbackConsent(reservation, "callback-capability", evidence, signal))
    .resolves.toEqual({ ...receipt, replayed: true });
  expect(f.tasks).toHaveLength(1);
});
