import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceHandoffQueueRepository } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.repository";
import { VoiceHandoffQueueService } from "../../../apps/api/src/modules/callcenter/voice-handoff-queue.service";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import {
  resolvePublicHandoffStatus,
  VoiceHandoffService,
} from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceSessionService } from "../../../apps/api/src/modules/voice-booking/voice-session.service";

/**
 * DEV-FIX-A4315D7BD26D3C9D, for VCS-TELEPHONY-001-DEV-9: a caller may withdraw
 * until the takeover begins, and only one of the two succeeds
 * (`docs/02-architecture/target-voice-dialogue-and-tool-contracts.md` §8.1-8.3).
 *
 * The caller uses the AI's tools and the PBX worker uses its routes. The
 * PostgreSQL driver is a double with row locks and read committed: a test can
 * keep one transaction open and see the other one wait for it.
 */
const SESSION = "00000000-0000-4000-8000-000000000001";
const CARRIER = "1798052089.0";
const WORKLOAD = "media-worker";
const OPERATOR = "operator-1";
const OTHER_OPERATOR = "operator-2";

type Row = Record<string, unknown>;

function database() {
  const now = new Date().toISOString();
  const committed = new Map<string, Row>([
    [
      SESSION,
      {
        voice_session_id: SESSION,
        call_id: "call-1",
        provider_account_id: "trunk",
        provider_call_id: CARRIER,
        resource_scope_id: "scope-1",
        route_profile_version: 7,
        dialog_state: "collecting",
        media_state: "active",
        control_owner: "ai",
        conversation_mode: "active",
        recording_state: "pending",
        confirmation_state: "none",
        input_epoch: 0,
        pending_input: false,
        last_resolved_input_epoch: 0,
        last_applied_control_sequence: 0,
        lease_epoch: 0,
        session_version: 1,
        created_at: now,
        updated_at: now,
      },
    ],
  ]);
  const locks = new Map<string, Promise<void>>();
  let waiting = 0;
  let holdCommit: { reached: () => void; until: Promise<void> } | undefined;

  function transaction() {
    let writes = new Map<string, Row>();
    let releases = new Map<string, () => void>();
    const read = (id: unknown) => {
      const row = writes.get(String(id)) ?? committed.get(String(id));
      return row && { ...row };
    };
    const handoffs = () =>
      [...new Set([...committed.keys(), ...writes.keys()])]
        .filter((id) => id !== SESSION)
        .map((id) => read(id)!);
    const lock = async (id: string) => {
      if (releases.has(id)) return;
      while (locks.has(id)) {
        waiting += 1;
        await locks.get(id);
        waiting -= 1;
      }
      let release = () => {};
      locks.set(id, new Promise((resolve) => (release = resolve)));
      releases.set(id, () => {
        locks.delete(id);
        release();
      });
    };
    const end = () => {
      for (const release of releases.values()) release();
      writes = new Map();
      releases = new Map();
    };
    const answer = async (
      text: string,
      values: readonly unknown[],
    ): Promise<Row[]> => {
      const id = String(values[0]);
      if (/ FOR UPDATE$/.test(text)) await lock(id);
      if (text.startsWith("SELECT * FROM voice.session WHERE"))
        return [read(id)!];
      if (text.startsWith("SELECT leg_id FROM voice.call_leg"))
        return [{ leg_id: "leg-1" }];
      if (text.startsWith("SELECT * FROM voice.handoff WHERE handoff_id"))
        return [read(id)].filter((row) => row !== undefined);
      if (text.startsWith("SELECT * FROM voice.handoff WHERE voice_session_id"))
        return handoffs().filter(({ state }) =>
          ["queued", "claimed", "active"].includes(String(state)),
        );
      if (text.startsWith("SELECT handoff.* FROM voice.handoff"))
        return handoffs().filter(({ queue_status: status }) =>
          (values[1] as unknown[]).includes(status),
        );
      if (text.startsWith("UPDATE voice.session SET")) {
        await lock(id);
        const session = read(id)!;
        if (session.session_version !== values[1]) return [];
        [
          "dialog_state",
          "media_state",
          "control_owner",
          "lease_epoch",
          "commit_status",
          "recording_state",
          "confirmation_state",
          "outcome",
          "input_epoch",
          "pending_input",
          "last_resolved_input_epoch",
          "last_applied_control_sequence",
          "conversation_mode",
        ].forEach((column, index) => {
          session[column] = values[index + 2] ?? session[column];
        });
        session.session_version = Number(session.session_version) + 1;
        writes.set(id, session);
        return [{ ...session }];
      }
      if (text.startsWith("INSERT INTO voice.handoff")) {
        writes.set(id, {
          handoff_id: id,
          voice_session_id: values[1],
          call_id: values[2],
          resource_scope_id: values[3],
          reason: values[4],
          state: values[5],
          queue_status: values[6],
          agent_id: values[7],
          priority: values[8],
          target_kind: values[9],
          target: values[10],
          summary: JSON.parse(String(values[11])),
          enqueued_at: values[12],
          updated_at: values[12],
          redispatch_count: values[13],
          bridge_attempts: values[14],
          last_error: values[15],
          handoff_status: "queued",
          rebound_lease_epoch: null,
          media_ack_at: null,
          media_ack_version: null,
          cancelled_at: null,
          replaced_by_callback_id: null,
        });
        return [read(id)!];
      }
      if (text.startsWith("UPDATE voice.handoff SET")) {
        await lock(id);
        const item = read(id)!;
        // Follow the statement itself, so that a changed one is not missed.
        const [, assignments] = /SET (.*) WHERE handoff_id = \$1/.exec(text)!;
        for (const assignment of assignments!.split(/,(?![^(]*\))/)) {
          const match =
            /^\s*(\w+) = (COALESCE\()?\$(\d+)(?:::\w+)?(?:, \w+\))?\s*$/.exec(
              assignment,
            );
          if (!match) throw new Error(`Unexpected assignment: ${assignment}`);
          const [, column, coalesce, index] = match;
          const value = values[Number(index) - 1];
          if (coalesce && value === null) continue;
          item[column!] =
            column === "summary" ? JSON.parse(String(value)) : value;
        }
        writes.set(id, item);
        return [{ ...item }];
      }
      if (text.includes("FROM voice.resource_scope"))
        return [{ scope_id: "scope-1", brand_id: "brand", status: "active" }];
      if (
        text.startsWith("UPDATE voice.confirmation") ||
        (/^(SELECT|WITH)/.test(text) &&
          /voice\.(confirmation|dialogue_snapshot|command_receipt)/.test(text))
      )
        return [];
      if (/^(SELECT s\.call_id|INSERT INTO voice\.work_item)/.test(text))
        return [];
      console.log("UNEXPECTED", text.slice(0, 200));
      throw new Error(`Unexpected SQL: ${text.slice(0, 160)}`);
    };
    const query = async (sql: string, values: readonly unknown[] = []) => {
      const text = sql.trim().replace(/\s+/g, " ");
      if (text === "COMMIT") {
        const hold = releases.size > 0 ? holdCommit : undefined;
        if (hold) {
          holdCommit = undefined;
          hold.reached();
          await hold.until;
        }
        for (const [id, row] of writes) committed.set(id, row);
        end();
      } else if (text === "ROLLBACK") end();
      else if (text !== "BEGIN" && !text.startsWith("SET LOCAL")) {
        const rows = await answer(text, values);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    };
    return { query, release: end };
  }

  const db = {
    isEnabled: () => true,
    connect: async () => transaction(),
    query: async (sql: string, values?: readonly unknown[]) => {
      const { query } = transaction();
      const result = await query(sql, values);
      await query("COMMIT");
      return result;
    },
  } as unknown as DatabaseService;
  return {
    db,
    row: (id: string) => committed.get(id)!,
    waiting: () => waiting,
    /** Keeps the next transaction with a row lock open at its COMMIT. */
    holdNextCommit() {
      let release = () => {};
      const until = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => {
        holdCommit = { reached: resolve, until };
      });
      return { reached, release };
    },
  };
}

function api() {
  const data = database();
  const sessions = new VoiceSessionRepository(data.db);
  const bookings = new VoiceBookingRepository(data.db);
  const sessionService = new VoiceSessionService(sessions);
  const queue = new VoiceHandoffQueueService(
    new VoiceHandoffQueueRepository(data.db),
  );
  const service = new VoiceHandoffService(
    sessions,
    sessionService,
    bookings,
    queue,
  );
  const tools = new VoiceHandoffToolPorts(bookings, service);
  const controller = new VoiceBookingController(
    {} as never,
    {} as never,
    undefined,
    undefined,
    {
      authenticate: async ({ authorization }: { authorization?: string }) =>
        JSON.parse(String(authorization).replace(/^Bearer /, "")),
    } as never,
    sessionService,
    undefined,
    undefined,
    service,
  );
  const identity = {
    actorType: "system",
    principalId: WORKLOAD,
    scopes: ["voice:capability:issue"],
  } as NonNullable<Parameters<VoiceBookingController["reservePbxHandoff"]>[1]>;
  const session = () => data.row(SESSION);
  const lease = () => Number(session().lease_epoch);
  const capability = (leaseEpoch = lease()) =>
    `Bearer ${JSON.stringify({
      voiceSessionId: SESSION,
      resourceScopeId: "scope-1",
      routeProfileVersion: 7,
      servicePrincipalId: WORKLOAD,
      scopes: ["session_execute"],
      leaseEpoch,
    })}`;
  /** A tool call of the AI that holds `leaseEpoch`. */
  const tool = (name: string, args: Row, leaseEpoch = lease()) =>
    tools.executeHandoffTool(
      { name, args } as never,
      {
        claims: { voiceSessionId: SESSION, leaseEpoch },
        trustedContext: { executionRef: "execution-1" },
        signal: new AbortController().signal,
      } as never,
    );
  return {
    ...data,
    queue,
    service,
    session,
    lease,
    async request() {
      const { outcome, data: reply } = await tool("request_handoff", {
        initiated_by: "customer_request",
        reason_summary: "乘客要求真人",
        customer_goal: "找真人客服",
      });
      expect(outcome).toBe("ok");
      return String(reply.handoff_ref);
    },
    async status(handoffRef: string) {
      const { data: reply } = await tool("get_handoff_status", {
        handoff_ref: handoffRef,
      });
      return [reply.status, reply.can_cancel] as const;
    },
    withdraw: (handoffRef: string, leaseEpoch?: number) =>
      tool("cancel_handoff", { handoff_ref: handoffRef }, leaseEpoch),
    claim: (operatorId = OPERATOR) =>
      queue.claimSession({ callId: "call-1", operatorId }),
    /** The worker takes the claimed attempt and lets the phone ring. */
    reserve: async () =>
      (await controller.reservePbxHandoff(SESSION, identity, capability(), {
        carrierChannelId: CARRIER,
      } as never))!.data.reservation,
    takeover: (handoffRef: string, agentId = OPERATOR, leaseEpoch?: number) =>
      controller.beginPbxHandoffTakeover(
        SESSION,
        handoffRef,
        identity,
        capability(leaseEpoch),
        { agentId },
      ),
    fail: (
      handoffRef: string,
      reason = "no_answer",
      attempt = 1,
      leaseEpoch?: number,
    ) =>
      controller.reportPbxDialFailure(
        SESSION,
        handoffRef,
        identity,
        capability(leaseEpoch),
        {
          agentId: OPERATOR,
          carrierChannelId: CARRIER,
          expectedBridgeAttempt: attempt,
          reason,
        } as never,
      ),
    ack: (handoffRef: string, leaseEpoch?: number) =>
      controller.recordPbxMediaAck(
        SESSION,
        handoffRef,
        identity,
        capability(leaseEpoch),
        {
          mediaAckVersion: 1,
        },
      ),
    /** The human owns the call from here on. */
    complete: (handoffRef: string) =>
      service.completeHandoffToHuman({
        voiceSessionId: SESSION,
        handoffId: handoffRef,
        resourceScopeId: "scope-1",
        expectedLeaseEpoch: lease(),
        expectedSessionVersion: Number(session().session_version),
        expectedBridgeAttempt: Number(data.row(handoffRef).bridge_attempts),
        agentId: OPERATOR,
      }),
  };
}
type Api = ReturnType<typeof api>;

/** The caller asked for a person and the operator's phone rings. */
async function ringing() {
  const call = api();
  const ref = await call.request();
  await call.claim();
  expect(await call.reserve()).toMatchObject({
    handoffId: ref,
    expectedBridgeAttempt: 1,
  });
  return { call, ref };
}

/** Starts `second` while the transaction of `first` is still open. */
async function overlap<A, B>(
  call: Api,
  first: () => Promise<A>,
  second: () => Promise<B>,
) {
  const hold = call.holdNextCommit();
  const one = first();
  await hold.reached;
  const two = second();
  // The second one has begun and waits for a row of the first one.
  await vi.waitFor(() => expect(call.waiting()).toBe(1));
  hold.release();
  return await Promise.allSettled([one, two]);
}

beforeEach(() =>
  vi.stubEnv(
    "VOICE_PBX_HANDOFF_OPERATOR_ENDPOINTS",
    JSON.stringify(
      [OPERATOR, OTHER_OPERATOR].map((operatorId, index) => ({
        brandId: "brand",
        operatorId,
        endpointName: `seat-${index + 1}`,
      })),
    ),
  ),
);
afterEach(() => vi.unstubAllEnvs());

describe("what the caller hears about a handoff", () => {
  it("is ringing until the takeover and connecting until the media is confirmed", async () => {
    const { call, ref } = await ringing();
    expect(call.row(ref).queue_status).toBe("bridging");
    expect(await call.status(ref)).toEqual(["ringing", true]);

    await call.takeover(ref);
    expect(call.row(ref).queue_status).toBe("bridging");
    expect(await call.status(ref)).toEqual(["connecting", false]);

    await call.complete(ref);
    expect(call.row(ref).queue_status).toBe("connected");
    expect(await call.status(ref)).toEqual(["connecting", false]);

    await call.ack(ref);
    expect(await call.status(ref)).toEqual(["connected", false]);
  });

  it("offers a withdrawal exactly where one succeeds", async () => {
    const steps: Array<[string, (call: Api, ref: string) => Promise<unknown>]> =
      [
        ["queued", async () => undefined],
        ["ringing", (call) => call.claim()],
        ["ringing", (call) => call.reserve()],
        ["queued", (call, ref) => call.fail(ref)],
        ["ringing", (call) => call.claim()],
        ["ringing", (call) => call.reserve()],
        ["connecting", (call, ref) => call.takeover(ref)],
        ["recovering", (call, ref) => call.fail(ref, "setup_failed", 2)],
        ["ringing", (call) => call.claim()],
        ["ringing", (call) => call.reserve()],
        ["connecting", (call, ref) => call.takeover(ref)],
        ["connecting", (call, ref) => call.complete(ref)],
        ["connected", (call, ref) => call.ack(ref)],
      ];
    const seen: unknown[] = [];
    for (let last = 0; last < steps.length; last += 1) {
      const call = api();
      const ref = await call.request();
      for (const [, step] of steps.slice(0, last + 1)) await step(call, ref);
      const [status, canCancel] = await call.status(ref);
      const before = [{ ...call.session() }, { ...call.row(ref) }];
      const { outcome, error_code: error } = await call.withdraw(ref);
      seen.push([status, canCancel, outcome, error]);
      if (outcome !== "ok")
        expect([call.session(), call.row(ref)]).toEqual(before);
    }
    expect(seen).toEqual(
      steps.map(([status]) =>
        status === "connecting" || status === "connected"
          ? [status, false, "rejected", "TOO_LATE_CONNECTING"]
          : [status, true, "ok", undefined],
      ),
    );
  });

  it("does not carry the ACK of a dropped operator into the next attempt", async () => {
    const { call, ref } = await ringing();
    await call.takeover(ref);
    await call.complete(ref);
    await call.ack(ref);
    await call.queue.handleCallDrop(ref, "callee_hangup", true);
    await call.queue.redispatch(ref);
    expect(call.row(ref)).toMatchObject({
      queue_status: "queued",
      media_ack_at: null,
      media_ack_version: null,
    });
  });

  it("needs the session only to tell a coordinator's caller from one with the AI", () => {
    const item = { status: "bridging", mediaAckAt: null } as const;
    for (const [handoffStatus, controlOwner, expected] of [
      ["ringing", undefined, "ringing"],
      ["ringing", "ai", "ringing"],
      ["ringing", "coordinator", "connecting"],
      ["connecting", undefined, "connecting"],
      ["connecting", "coordinator", "connecting"],
    ] as const)
      expect(
        resolvePublicHandoffStatus(
          { ...item, handoffStatus },
          controlOwner && { controlOwner },
        ),
      ).toBe(expected);
  });
});

describe("a withdrawal and the takeover of the same ringing phone", () => {
  it("lets the withdrawal win when it comes first", async () => {
    const { call, ref } = await ringing();
    const [withdrawal, takeover] = await overlap(
      call,
      () => call.withdraw(ref),
      () => call.takeover(ref),
    );
    expect(withdrawal).toMatchObject({ value: { outcome: "ok" } });
    expect(takeover).toMatchObject({
      status: "rejected",
      reason: { code: "VOICE_HANDOFF_INVALID_STATE" },
    });
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      dialog_state: "collecting",
      conversation_mode: "active",
      lease_epoch: 0,
    });
    expect(call.row(ref)).toMatchObject({
      queue_status: "cancelled",
      handoff_status: "cancelled",
      agent_id: null,
      rebound_lease_epoch: null,
    });
  });

  it("lets the takeover win when it comes first", async () => {
    const { call, ref } = await ringing();
    const [takeover, withdrawal] = await overlap(
      call,
      () => call.takeover(ref),
      () => call.withdraw(ref, 0),
    );
    expect(takeover).toMatchObject({
      value: { data: { reboundLeaseEpoch: 1, expectedBridgeAttempt: 1 } },
    });
    expect(withdrawal).toMatchObject({
      value: { outcome: "rejected", error_code: "TOO_LATE_CONNECTING" },
    });
    expect(call.session()).toMatchObject({
      control_owner: "coordinator",
      dialog_state: "handoff_pending",
      lease_epoch: 1,
    });
    expect(call.row(ref)).toMatchObject({
      queue_status: "bridging",
      handoff_status: "connecting",
      agent_id: OPERATOR,
      cancelled_at: null,
    });
  });

  it("starts the phone or withdraws, and a phone that started can still be withdrawn", async () => {
    for (const withdrawnFirst of [true, false]) {
      const call = api();
      const ref = await call.request();
      await call.claim();
      const withdraw = () => call.withdraw(ref);
      const reserve = () => call.reserve().catch(() => null);
      const outcomes = withdrawnFirst
        ? (await overlap(call, withdraw, reserve)).reverse()
        : await overlap(call, reserve, withdraw);
      expect(outcomes).toMatchObject([
        { value: withdrawnFirst ? null : { handoffId: ref } },
        { value: { outcome: "ok" } },
      ]);
      expect(call.row(ref)).toMatchObject({
        queue_status: "cancelled",
        bridge_attempts: withdrawnFirst ? 0 : 1,
      });
      expect(call.session()).toMatchObject({
        control_owner: "ai",
        lease_epoch: 0,
      });
    }
  });

  it("does not let a withdrawal and an unanswered phone undo each other", async () => {
    const first = await ringing();
    expect(
      await overlap(
        first.call,
        () => first.call.withdraw(first.ref),
        () => first.call.fail(first.ref),
      ),
    ).toMatchObject([
      { value: { outcome: "ok" } },
      { status: "rejected", reason: { status: 409 } },
    ]);
    const second = await ringing();
    expect(
      await overlap(
        second.call,
        () => second.call.fail(second.ref),
        () => second.call.withdraw(second.ref),
      ),
    ).toMatchObject([{ status: "fulfilled" }, { value: { outcome: "ok" } }]);
    for (const { call, ref } of [first, second]) {
      expect(call.row(ref).queue_status).toBe("cancelled");
      expect(await call.status(ref)).toEqual(["cancelled", false]);
      expect(call.session()).toMatchObject({
        dialog_state: "collecting",
        lease_epoch: 0,
      });
    }
  });
});

describe("an attempt that is over", () => {
  it("cannot take over after a withdrawal and a second request", async () => {
    const { call, ref } = await ringing();
    await call.withdraw(ref);
    const again = await call.request();
    expect(again).not.toBe(ref);
    await call.claim();
    await call.reserve();
    const before = [{ ...call.session() }, { ...call.row(again) }];

    // The waiting caller still has lease 0, so only the attempt differs.
    await expect(call.takeover(ref)).rejects.toMatchObject({ status: 409 });
    await expect(call.fail(ref)).rejects.toMatchObject({ status: 409 });
    expect(await call.withdraw(ref)).toMatchObject({ outcome: "ok" });
    expect(call.row(again)).toEqual(before[1]);
    expect(await call.status(again)).toEqual(["ringing", true]);

    await call.takeover(again);
    expect(call.session()).toMatchObject({
      control_owner: "coordinator",
      lease_epoch: 1,
    });
  });

  it("cannot take over once nobody answered, or for another operator's phone", async () => {
    const { call, ref } = await ringing();
    await expect(call.takeover(ref, OTHER_OPERATOR)).rejects.toMatchObject({
      code: "VOICE_HANDOFF_INVALID_STATE",
    });
    await call.fail(ref);
    await expect(call.takeover(ref)).rejects.toMatchObject({
      code: "VOICE_HANDOFF_INVALID_STATE",
    });
    // The next operator's phone rings: the first one is no part of it.
    await call.claim(OTHER_OPERATOR);
    await call.reserve();
    await expect(call.takeover(ref)).rejects.toMatchObject({
      code: "VOICE_HANDOFF_INVALID_STATE",
    });
    await expect(call.fail(ref)).rejects.toMatchObject({ status: 409 });
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      lease_epoch: 0,
    });
    await call.takeover(ref, OTHER_OPERATOR);
    expect(call.row(ref)).toMatchObject({
      agent_id: OTHER_OPERATOR,
      bridge_attempts: 2,
    });
  });

  it("gives the caller back to the AI once, and to no holder of an older lease", async () => {
    const { call, ref } = await ringing();
    await call.takeover(ref);
    const [first, second] = await overlap(
      call,
      () => call.fail(ref, "setup_failed", 1, 1),
      () => call.fail(ref, "setup_failed", 1, 1),
    );
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({
      status: "rejected",
      reason: { status: 409 },
    });
    expect(call.session()).toMatchObject({
      control_owner: "ai",
      dialog_state: "handoff_wait",
      conversation_mode: "handoff_wait",
      lease_epoch: 2,
    });
    expect(await call.status(ref)).toEqual(["recovering", true]);

    const restored = { ...call.session() };
    for (const old of [0, 1]) {
      expect(await call.withdraw(ref, old)).toMatchObject({
        error_code: "OWNER_CHANGED",
      });
      await expect(call.takeover(ref, OPERATOR, old)).rejects.toMatchObject({
        status: 409,
      });
      await expect(call.ack(ref, old)).rejects.toMatchObject({ status: 409 });
    }
    expect(call.session()).toEqual(restored);
    // The AI under its new lease may end the wait.
    expect(await call.withdraw(ref)).toMatchObject({ outcome: "ok" });
    expect(call.session()).toMatchObject({
      dialog_state: "collecting",
      lease_epoch: 2,
    });
  });
});

describe("a caller the AI had already given up", () => {
  it("stays with the coordinator when the phone is not answered", async () => {
    const call = api();
    const { handoffId } = await call.service.initiateHandoff({
      voiceSessionId: SESSION,
      expectedSessionVersion: 1,
      expectedLeaseEpoch: 0,
      reason: "乘客要求真人",
    });
    await call.claim();
    await call.reserve();
    const owner = { control_owner: "coordinator", lease_epoch: call.lease() };
    expect(call.session()).toMatchObject(owner);
    expect(await call.status(handoffId)).toEqual(["connecting", false]);
    expect(await call.withdraw(handoffId)).toMatchObject({
      error_code: "TOO_LATE_CONNECTING",
    });

    await call.fail(handoffId);
    expect(call.session()).toMatchObject(owner);
    expect(call.row(handoffId).queue_status).toBe("unanswered");
    expect((await call.status(handoffId))[1]).toBe(false);
  });
});
