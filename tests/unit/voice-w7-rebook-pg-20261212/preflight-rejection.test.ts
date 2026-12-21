import type { VoiceToolExecutionResult } from "@drts/contracts";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceToolDomainPorts } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import type { createJourneyHarness } from "../../integration/voice-customer-service/w7-journey-geo/postgres-harness";
import { observePreflightRejection } from "../../integration/voice-customer-service/w7-rebook/preflight-rejection";
import {
  assertPreflightPreserved,
  type PreflightKeys,
  type PreflightRows,
} from "../../integration/voice-customer-service/w7-rebook/preflight-preservation";

const keys: PreflightKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  original: { intentId: "first", operationRef: "op-first" },
  originalOrderId: "original",
  originalProductCode: "taxi_realtime",
};

// One fresh journey after the original respond_to_confirmation. Synthetic
// readbacks exercise the assertion only, never the product or a database.
function snapshot(): PreflightRows {
  const session = { voice_session_id: "session", call_id: "call" };
  const operation = {
    voice_session_id: "session",
    intent_id: "first",
    operation_ref: "op-first",
    effect: "create_booking",
  };
  const order = { order_id: "original", call_id: "call" };
  const command = {
    ...order,
    intent_id: "first",
    command_id: "command",
    brand_id: "brand",
  };
  return {
    sessions: [{ ...session, brand_id: "brand", resource_scope_id: "scope" }],
    orders: [
      {
        ...order,
        voice_intent_id: "first",
        status: "created",
        booking_actor_type: "voice_agent",
        customer_confirmation_id: "answer",
        record_brand_id: "brand",
        record_scope_id: "scope",
        qualified_product_code: "taxi_realtime",
        record_order_id: "original",
        record_status: "created",
        record_voice_session_id: "session",
        aggregate_version: 1,
        record_version: 1,
        service_product_code: "taxi_realtime",
        record_product_code: "taxi_realtime",
      },
    ],
    intents: [
      {
        ...operation,
        action: "create_owned_order",
        status: "committed",
        bound_order_id: "original",
        target_resource_type: null,
        target_resource_ref: "original",
      },
    ],
    receipts: [
      {
        ...command,
        action: "create_owned_order",
        status: "succeeded",
        result_version: 1,
        error_code: null,
        payload_hash: "hash",
      },
    ],
    links: [
      {
        ...session,
        link_id: "link",
        intent_id: "first",
        resource_type: "order",
        resource_ref: "original",
        ownership_source: "receipt_bound",
      },
    ],
    audits: [
      {
        ...command,
        operation_ref: "op-first",
        confirmation_id: "answer",
        resource_scope_id: "scope",
      },
    ],
    confirmations: [
      {
        confirmation_id: "answer",
        proposal_id: "proposal",
        voice_session_id: "session",
        intent_id: "first",
        action: "create_booking",
        state: "consumed",
        decision: "confirm",
      },
    ],
    proposals: [{ ...operation, proposal_id: "proposal", status: "consumed" }],
    events: [
      {
        voice_session_id: "session",
        event_ref: "completed",
        task_ref: "original-task",
        causation_ref: "response",
        operation_ref: "op-first",
        event_type: "create_booking_completed",
        public_projection: {
          effect: "create_booking",
          operation_ref: "op-first",
          booking_ref: "original",
          status: "created",
          receipt_status: "succeeded",
        },
      },
    ],
  };
}

type Invoke = VoiceToolDomainPorts["executeToolCall"];
type Invocation = Parameters<Invoke>;
type Reader = Parameters<typeof observePreflightRejection>[0];

function context(executionRef: string): Invocation[1] {
  const identity = {
    voiceSessionId: "session",
    leaseEpoch: 1,
    resourceScopeId: "scope",
    routeProfileVersion: 1,
  };
  return {
    claims: {
      ...identity,
      iss: "test",
      aud: "voice-tool-gateway",
      exp: 2000000000,
      servicePrincipalId: "voice",
      scopes: ["session_execute"],
    },
    trustedContext: {
      ...identity,
      executionRef,
      controlOwner: "ai",
      sessionVersion: 2,
      providerConnectionGeneration: 1,
      providerResponseId: "turn",
      providerCallId: "provider_" + executionRef,
      sourceUtteranceRefs: ["utt_b11_01"],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    authorizedOrderIds: ["original"],
    verifiedCallScope: {
      lineBindingId: "line",
      resourceScope: { brandId: "brand", runtimeMapping: {} },
    },
    signal: new AbortController().signal,
  };
}

const task = "task_rebook_van";

function attempted() {
  const rows = snapshot();
  // Fixed deterministicRef vectors for session/change and session/preview.
  const request = "rebook_955a49b5fda5";
  const shared = {
    voice_session_id: "session",
    task_ref: task,
    operation_ref: null,
  };
  const field_hashes = {
    passenger_count: computePayloadHash(6),
    required_capabilities: computePayloadHash(["wheelchair"]),
    timing: computePayloadHash({ mode: "on_demand" }),
  };
  // jsonb_agg has no guaranteed row order.
  rows.events.push(
    {
      ...shared,
      event_type: "booking_replacement_preflight",
      event_ref: "rebook_37f7c4fca410",
      causation_ref: request,
      public_projection: {},
    },
    {
      ...shared,
      event_type: "booking_replacement_requested",
      event_ref: request,
      causation_ref: null,
      public_projection: {
        booking_ref: "original",
        field_hashes,
        changes_hash: computePayloadHash(field_hashes),
      },
    },
  );
  return rows;
}

// Only the database query and domain port are doubles. The parent runs
// those boundaries with real authorizations, locations and hosted PG.
function fixture() {
  const before = snapshot();
  const after = attempted();
  const query = vi
    .fn<Reader["query"]>()
    .mockResolvedValueOnce({ rows: [before] })
    .mockResolvedValueOnce({ rows: [after] });
  const changes = {
    timing: { mode: "on_demand" as const },
    passenger_count: 6,
    required_capabilities: ["wheelchair" as const],
  };
  const change: Invocation = [
    {
      name: "prepare_booking_change",
      args: { booking_ref: "original", task_ref: task, changes },
    },
    context("change"),
  ];
  const preview: Invocation = [
    {
      name: "prepare_booking",
      args: {
        ...structuredClone(changes),
        product_preference: "accessible_van",
        task_ref: task,
        pickup_location_ref: "pickup",
        dropoff_location_ref: "dropoff",
      },
    },
    context("preview"),
  ];
  const cancel: Invocation = [
    {
      name: "prepare_booking_cancellation",
      args: { booking_ref: "original", task_ref: task },
    },
    context("cancel"),
  ];
  const results: [
    VoiceToolExecutionResult,
    VoiceToolExecutionResult,
    VoiceToolExecutionResult,
  ] = [
    {
      tool: "prepare_booking_change",
      outcome: "ok",
      correlation_ref: "change",
      suggested_next_actions: ["prepare_booking"],
      data: {
        booking_ref: "original",
        order_version: 1,
        requires_rebooking: true,
        task_ref: task,
      },
    },
    {
      tool: "prepare_booking",
      outcome: "unavailable",
      correlation_ref: "preview",
      data: {},
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message:
        "無法核實新產品、車型、人數或服務資格，原單保留，請轉人工協助。",
    },
    {
      tool: "prepare_booking_cancellation",
      outcome: "rejected",
      correlation_ref: "cancel",
      data: {},
      error_code: "ORDER_VERSION_CHANGED",
      error_message: "新方案或原單條件已失效，請重新核對。",
    },
  ];
  let index = 0;
  const executeToolCall = vi.fn<Invoke>(async () => results[index++]!);
  const calls = [change, preview, cancel] as const;
  function run() {
    return observePreflightRejection(
      { query },
      { executeToolCall },
      { ...keys, leaseEpoch: 1 },
      ...calls,
    );
  }
  return {
    before,
    after,
    query,
    change,
    changes,
    preview,
    cancel,
    calls,
    results,
    executeToolCall,
    run,
  };
}

describe("VA-B11 six-person wheelchair preflight", () => {
  it("the preservation check alone accepts two independent identical reads and zero calls", async () => {
    const f = fixture();
    f.after.events.splice(1);
    expect(() =>
      assertPreflightPreserved(keys, f.before, f.after),
    ).not.toThrow();
    Reflect.deleteProperty(f.change, 0);
    await expect(f.run()).rejects.toThrow();
    expect(f.executeToolCall).not.toHaveBeenCalled();
  });

  it("also requires new SQL evidence after the three replies", async () => {
    const f = fixture();
    f.after.events.splice(1);
    await expect(f.run()).rejects.toThrow("fresh request and preflight");
    expect(f.executeToolCall).toHaveBeenCalledTimes(3);
  });

  it("binds the three actual replies between independent SQL reads", async () => {
    type Journey = ReturnType<typeof createJourneyHarness>;
    expectTypeOf<Journey["ports"]>().toMatchTypeOf<VoiceToolDomainPorts>();
    expectTypeOf<ReturnType<Journey["read"]>>().toMatchTypeOf<Reader>();
    expectTypeOf<ReturnType<Journey["makeCtx"]>>().toMatchTypeOf<
      Invocation[1]
    >();
    const f = fixture();
    const trace = await f.run();
    expect(f.query).toHaveBeenCalledTimes(2);
    for (const [, values] of f.query.mock.calls)
      expect(values).toEqual(["session", "call", "original", "first"]);
    const [first, last] = f.query.mock.invocationCallOrder;
    const calls = f.executeToolCall.mock.invocationCallOrder;
    expect(first).toBeLessThan(calls[0]!);
    expect(last).toBeGreaterThan(calls[2]!);
    expect(f.executeToolCall.mock.calls).toEqual(f.calls);
    expect(trace.before).toBe(f.before);
    expect(trace.after).toBe(f.after);
    expect([
      trace.requested.result,
      trace.prepared.result,
      trace.blocked.result,
    ]).toEqual(f.results);
  });

  it("supports W7 direct domain contexts and a task first returned by change", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.change[0].args, "task_ref");
    for (const [, { trustedContext }] of f.calls)
      for (const key of [
        "resourceScopeId",
        "routeProfileVersion",
        "controlOwner",
      ])
        Reflect.deleteProperty(trustedContext, key);
    await f.run();
  });
});

describe.each([0, 1, 2] as const)("execution %i", (step) => {
  it("requires the actual tool call before dispatch", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.calls[step], 0);
    await expect(f.run()).rejects.toThrow();
    expect(f.executeToolCall).toHaveBeenCalledTimes(step);
  });

  it("requires a response from the port", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.results, step);
    await expect(f.run()).rejects.toThrow();
    expect(f.executeToolCall).toHaveBeenCalledTimes(step + 1);
  });

  it("requires the trusted context even if claims match", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.calls[step][1], "trustedContext");
    await expect(f.run()).rejects.toThrow();
    expect(f.executeToolCall).toHaveBeenCalledTimes(step);
  });

  it("does not accept schema-invalid data with the expected outcome", async () => {
    const f = fixture();
    Object.assign(f.results[step], { retryable: "false" });
    await expect(f.run()).rejects.toThrow(/retryable/);
  });

  it("rejects a reply from the next execution", async () => {
    const f = fixture();
    f.results[step] = f.results[(step + 1) % 3]!;
    await expect(f.run()).rejects.toThrow("response tool");
  });

  it("requires correlation even when the tool and result match", async () => {
    const f = fixture();
    f.results[step].correlation_ref = "foreign";
    await expect(f.run()).rejects.toThrow("response execution");
  });

  it.each([
    [{ voiceSessionId: "foreign" }, "trusted session"],
    [{ voiceSessionId: " session" }, "trusted session"],
    [{ leaseEpoch: 2 }, "trusted lease"],
    [{ resourceScopeId: "foreign" }, "trusted scope"],
    [{ controlOwner: "human" }, "trusted owner"],
    [{ routeProfileVersion: 3 }, "trusted route"],
    [{ executionRef: " " }, "executionRef"],
  ] as const)("rejects trusted context %j", async (edit, reason) => {
    const f = fixture();
    Object.assign(f.calls[step][1].trustedContext, edit);
    await expect(f.run()).rejects.toThrow(reason);
  });

  it("rejects a different task on the call", async () => {
    const f = fixture();
    Object.assign(f.calls[step][0].args, { task_ref: "task_rebook_other" });
    await expect(f.run()).rejects.toThrow(/task/);
  });
});

describe("VA-B11 identity and typed changes", () => {
  it("rejects an execution reused across tools even with matching correlations", async () => {
    const f = fixture();
    f.cancel[1].trustedContext.executionRef = f.results[2].correlation_ref =
      "preview";
    await expect(f.run()).rejects.toThrow("reused execution");
  });

  it.each([
    [{ voiceSessionId: "foreign" }, "claim session"],
    [{ leaseEpoch: 3 }, "claim lease"],
    [{ resourceScopeId: "foreign" }, "claim scope"],
  ] as const)("rejects divergent domain claims %j", async (edit, reason) => {
    const f = fixture();
    Object.assign(f.preview[1].claims, edit);
    await expect(f.run()).rejects.toThrow(reason);
  });

  it("requires original order access for cancellation", async () => {
    const f = fixture();
    f.cancel[1].authorizedOrderIds = ["other"];
    await expect(f.run()).rejects.toThrow("unauthorized original");
  });

  it("rejects a different brand even with the same claims", async () => {
    const f = fixture();
    f.change[1].verifiedCallScope!.resourceScope.brandId = "other";
    await expect(f.run()).rejects.toThrow("verified brand");
  });

  it.each(["change", "cancel"] as const)(
    "rejects another order for %s",
    async (step) => {
      const f = fixture();
      Object.assign(f[step][0].args, { booking_ref: "other" });
      await expect(f.run()).rejects.toThrow(/order/);
    },
  );

  it.each([
    { passenger_count: 3 },
    { required_capabilities: [] },
    { required_capabilities: undefined },
  ])("rejects a downgraded change even if preview agrees %j", async (edit) => {
    const f = fixture();
    Object.assign(f.changes, edit);
    Object.assign(f.preview[0].args, edit);
    await expect(f.run()).rejects.toThrow("six-person wheelchair change");
    expect(f.executeToolCall).not.toHaveBeenCalled();
  });

  it.each([
    [{ passenger_count: 3 }, "preflight passengers"],
    [{ required_capabilities: [] }, "preflight capabilities"],
    [{ required_capabilities: undefined }, "preflight capabilities"],
    [{ product_preference: "taxi_realtime" }, "preflight product"],
    [{ product_preference: undefined }, "preflight product"],
    [{ task_ref: undefined }, "preflight task"],
    [{ pickup_location_ref: "" }, "pickup_location_ref"],
    [{ booking_ref: "original" }, "booking_ref"],
  ] as const)(
    "rejects a different or malformed preview %j",
    async (edit, reason) => {
      const f = fixture();
      Object.assign(f.preview[0].args, edit);
      await expect(f.run()).rejects.toThrow(reason);
    },
  );

  it("cannot substitute a standalone cancellation", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.cancel[0].args, "task_ref");
    await expect(f.run()).rejects.toThrow("cancellation task");
  });

  it("rejects a downgrade inside the port before keeping the observed call", async () => {
    const f = fixture();
    f.executeToolCall
      .mockResolvedValueOnce(f.results[0])
      .mockImplementationOnce(async (call) => {
        Object.assign(call.args, { passenger_count: 3 });
        return f.results[1];
      })
      .mockResolvedValueOnce(f.results[2]);
    await expect(f.run()).rejects.toThrow("tool call changed");
    expect(f.executeToolCall).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ task_ref: undefined }, "missing rebook task"],
    [{ task_ref: "task_rebook_another" }, "change task"],
    [{ booking_ref: "another" }, "requested order"],
    [{ order_version: 2 }, "requested version"],
    [{ requires_rebooking: false }, "replacement required"],
    [{ proposal_ref: "editable" }, "executable change"],
    [{ effect: "change_booking" }, "executable change"],
    [{ status: "cancelled" }, "executable change"],
  ] as const)("rejects an unrelated change result %j", async (edit, reason) => {
    const f = fixture();
    Object.assign(f.results[0].data, edit);
    await expect(f.run()).rejects.toThrow(reason);
  });
});

describe.each([1, 2] as const)("refusal %i", (step) => {
  it.each([
    "ok",
    "pending",
    "needs_input",
    "needs_identity",
    "needs_confirmation",
  ] as const)(
    "does not accept %s even with preserved SQL state",
    async (outcome) => {
      const f = fixture();
      const result = f.results[step];
      result.outcome = outcome;
      delete result.error_code;
      delete result.error_message;
      if (outcome === "ok")
        result.data = { proposal_ref: "proposal", task_ref: task };
      await expect(f.run()).rejects.toThrow(/outcome/);
      expect(f.executeToolCall).toHaveBeenCalledTimes(step + 1);
    },
  );

  it.each([
    { error_code: undefined },
    { error_code: "RESOURCE_NOT_ACCESSIBLE" },
    { error_code: "NEWER_INPUT_PENDING" },
    { error_code: "OWNER_CHANGED" },
    { error_message: "Booking preparation service unavailable." },
    { retryable: true },
    { suggested_next_actions: ["present_confirmation"] },
    { data: { proposal_ref: "proposal" } },
    { data: { task_ref: "task_rebook_other" } },
    { data: { booking_ref: "another" } },
    { data: { receipt_status: "succeeded" } },
  ])("rejects other errors or contradictory payloads %j", async (edit) => {
    const f = fixture();
    Object.assign(f.results[step], edit);
    await expect(f.run()).rejects.toThrow();
  });
});

describe("preservation and persisted attempt identity", () => {
  it("rejects cancellation before a preview has been seen", async () => {
    const f = fixture();
    Object.assign(f.results[2], {
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message: "請先預查新方案，尚未取消原單。",
    });
    await expect(f.run()).rejects.toThrow("cancellation outcome");
  });

  it("propagates an execution failure without probing cancellation", async () => {
    const f = fixture();
    f.executeToolCall
      .mockResolvedValueOnce(f.results[0])
      .mockRejectedValueOnce(new Error("aborted"));
    await expect(f.run()).rejects.toThrow("aborted");
    expect(f.executeToolCall).toHaveBeenCalledTimes(2);
  });

  it("requires two separate query results", async () => {
    const f = fixture();
    f.query.mockReset().mockResolvedValue({ rows: [f.before] });
    await expect(f.run()).rejects.toThrow("reused snapshot");
  });

  it("fails on a lost second read", async () => {
    const f = fixture();
    f.query
      .mockReset()
      .mockResolvedValueOnce({ rows: [f.before] })
      .mockRejectedValueOnce(new Error("read failed"));
    await expect(f.run()).rejects.toThrow("read failed");
  });

  it("rejects event replay even when both responses look correct", async () => {
    const f = fixture();
    f.before.events = attempted().events;
    await expect(f.run()).rejects.toThrow("fresh request and preflight");
  });

  it("rejects another task's well-formed event pair", async () => {
    const f = fixture();
    f.after.events[1]!.task_ref = f.after.events[2]!.task_ref =
      "task_rebook_other";
    await expect(f.run()).rejects.toThrow("persisted task");
  });

  it("rejects another request from the same task", async () => {
    const f = fixture();
    f.after.events[2]!.event_ref = f.after.events[1]!.causation_ref = "other";
    await expect(f.run()).rejects.toThrow("request execution");
  });

  it("rejects a different execution's attempt on the same request", async () => {
    const f = fixture();
    f.after.events[1]!.event_ref = "other";
    await expect(f.run()).rejects.toThrow("preflight execution");
  });

  it("rejects a causal link to a previous request for the same task", async () => {
    const f = fixture();
    const prior = { ...f.after.events[2]!, event_ref: "previous" };
    f.before.events.push(prior);
    f.after.events.push(structuredClone(prior));
    f.after.events[1]!.causation_ref = "previous";
    await expect(f.run()).rejects.toThrow("preflight cause");
  });

  it("requires the persisted request to cover the submitted changes", async () => {
    const f = fixture();
    const projection = f.after.events[2]!.public_projection;
    const hashes = { passenger_count: computePayloadHash(3) };
    projection.field_hashes = hashes;
    projection.changes_hash = computePayloadHash(hashes);
    await expect(f.run()).rejects.toThrow("persisted changes");
  });

  it("requires the persisted field digest", async () => {
    const f = fixture();
    delete f.after.events[2]!.public_projection.changes_hash;
    await expect(f.run()).rejects.toThrow("persisted change digest");
  });

  it.each(["before", "after"] as const)(
    "checks the original on the %s read",
    async (side) => {
      const f = fixture();
      f[side].orders[0]!.aggregate_version = f[side].orders[0]!.record_version =
        2;
      f.results[0].data.order_version = f.before.orders[0]!.aggregate_version;
      await expect(f.run()).rejects.toThrow("original version");
    },
  );

  it("rejects cancellation despite negative replies", async () => {
    const f = fixture();
    f.after.orders[0]!.status = f.after.orders[0]!.record_status = "cancelled";
    await expect(f.run()).rejects.toThrow("original status");
  });

  it("retains the original command even with unchanged counts", async () => {
    const f = fixture();
    f.after.receipts[0]!.payload_hash = "rewritten";
    await expect(f.run()).rejects.toThrow("receipts row lost");
  });

  it("cannot hide an extra rejected command behind a non-executing preflight", async () => {
    const f = fixture();
    const { intents, receipts } = f.after;
    intents.push({
      ...intents[0]!,
      intent_id: "extra",
      operation_ref: "extra-op",
      status: "rejected",
      target_resource_ref: null,
      bound_order_id: null,
    });
    receipts.push({
      ...receipts[0]!,
      command_id: "extra-command",
      intent_id: "extra",
      order_id: null,
      result_version: 2,
      status: "rejected",
      error_code: "BOOKING_REQUIREMENTS_INVALID",
    });
    expect(() =>
      assertPreflightPreserved(keys, f.before, f.after),
    ).not.toThrow();
    await expect(f.run()).rejects.toThrow("unexpected preflight command");
  });
});
