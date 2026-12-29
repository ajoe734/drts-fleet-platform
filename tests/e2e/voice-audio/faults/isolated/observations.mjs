// Joins what the provider side, the Worker, the API listener and PostgreSQL saw
// of one call into the records that fault-policy.mjs judges. Every join is by an
// ID that both sides reported. A missing or second match is an error, never a
// value taken from the plan. Pure: no I/O, no clock.

import { createHash } from "node:crypto";

const CONFIRM = "respond_to_confirmation";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function only(rows, what) {
  if (rows.length !== 1)
    throw new Error(`Expected one ${what}, found ${rows.length}`);
  return rows[0];
}
function same(actual, expected, what) {
  if (actual === undefined || actual !== expected)
    throw new Error(`Observations disagree on ${what}`);
  return actual;
}

export const toolExchanges = (call) =>
  call.api.filter(({ kind }) => kind === "tool_execution");

/** Every provider session the call opened, by the side that accepted it. */
const peerSessions = (call) => [
  ...new Set(call.peer.map(({ session }) => session)),
];

/** The Worker names a connection by a digest. Its event IDs tell which it is. */
export function connectionHash(call, session) {
  const known = new Set(session.eventIds.map(sha256));
  const hashes = call.provider
    .filter(({ event }) => known.has(event.event_id_sha256))
    .map(({ event }) => event.connection_sha256);
  return only([...new Set(hashes)], "connection of this provider session");
}

/** The generation the Worker gave to this provider session. */
export const generationOf = (call, session) =>
  only(
    call.duplex.filter(
      ({ kind, sessionId }) =>
        kind === "session_ready" && sessionId === session.sessionId,
    ),
    "session_ready of this provider session",
  );

export function sessionIdHash(call, hashId) {
  return hashId("session", call.admission().session_id);
}

/**
 * The model's one confirming call of this phone call, as the provider sent it.
 * The Worker passes on what it did not take for an answer as "unclear".
 */
export function confirmingCall(call) {
  const passedOn = new Set(
    toolExchanges(call)
      .filter(({ request }) => request?.toolCall?.args.decision === "confirm")
      .map(({ request }) => request.trustedContext.providerCallId),
  );
  const { call: made, session } = only(
    call.peer.filter(
      ({ type, call: tool }) =>
        type === "called" &&
        tool.name === CONFIRM &&
        tool.args.decision === "confirm" &&
        passedOn.has(tool.done.call_id),
    ),
    "confirming tool call",
  );
  return { ...made, session };
}

/**
 * The 16 source fields and the tool events of the booking.
 *
 * @param booking The raw createdBooking result, read independently.
 * @param presentation Of readPresentation: read before the caller answered.
 */
export function bookingAuthority(
  call,
  { hashId, turnId, booking, presentation },
) {
  const { name, args, done, session } = confirmingCall(call);
  const { proposal } = presentation;
  const exchange = only(
    toolExchanges(call).filter(
      ({ request }) => request?.trustedContext?.providerCallId === done.call_id,
    ),
    "API request of the confirming call",
  );
  const { toolCall, trustedContext, reply } = {
    ...exchange.request,
    reply: exchange.reply?.data,
  };
  const { confirmationUtterance: heard } = trustedContext;
  same(toolCall.name, name, "the tool");
  same(toolCall.args.decision, args.decision, "the decision");
  same(toolCall.args.proposal_ref, proposal.proposalRef, "the proposal");
  same(
    trustedContext.providerResponseId,
    done.response_id,
    "the provider turn",
  );
  same(heard.providerItemId, done.item_id, "the provider item");
  same(heard.confirmationId, booking.confirmationId, "the confirmation");
  same(
    heard.playbackGeneration,
    presentation.playbackGeneration,
    "the playback generation",
  );
  same(reply?.data?.operation_ref, booking.operationRef, "the operation");
  same(reply.data.operation_ref, proposal.operationRef, "the operation");
  same(reply.data.task_ref, proposal.taskRef, "the task");
  same(reply.data.booking_ref, booking.orderId, "the order");
  same(booking.proposalVersion, proposal.proposalVersion, "the proposal");

  const connection = connectionHash(call, session);
  const turn = sha256(`${connection}:${done.response_id}`);
  same(
    generationOf(call, session).generation,
    trustedContext.providerConnectionGeneration,
    "the connection generation",
  );
  const callHash = sha256(done.call_id);
  const wire = call.provider.filter(
    ({ event }) => event.call_id_sha256 === callHash,
  );
  for (const { event } of wire) {
    same(event.connection_sha256, connection, "the connection");
    same(event.provider_turn_sha256, turn, "the provider turn");
  }

  const authority = {
    callIdHash: call.callIdHash,
    sessionIdHash: sessionIdHash(call, hashId),
    connectionIdHash: connection,
    providerTurnIdHash: turn,
    apiTurnIdHash: hashId("api_turn", trustedContext.providerResponseId),
    itemIdHash: hashId("provider_item", done.item_id),
    toolCallIdHash: hashId("tool_call", trustedContext.providerCallId),
    playbackIdHash: hashId("playback", presentation.playbackId),
    turnId,
    taskRef: proposal.taskRef,
    operationRef: booking.operationRef,
    receiptId: booking.receiptId,
    confirmationId: booking.confirmationId,
    generation: trustedContext.providerConnectionGeneration,
    proposalVersion: booking.proposalVersion,
    playbackGeneration: presentation.playbackGeneration,
  };
  const row = (type, atMs, fields) => ({
    type,
    atMs,
    toolName: CONFIRM,
    ...fields,
    ...authority,
  });
  const fromWire = (type) =>
    wire
      .filter(({ event }) => event.event_type === type)
      .map(({ atMs, event }) => row(type, atMs, { sequence: event.sequence }));
  const toolEvents = [
    ...fromWire("argument_delta"),
    ...fromWire("arguments_complete"),
    row("tool_dispatched", exchange.sentAtMs, {}),
    row("tool_execution", exchange.atMs, {
      statusCode: exchange.statusCode,
      outcome: reply.outcome,
    }),
    ...fromWire("tool_result_sent"),
  ];
  return {
    authority,
    toolEvents,
    exchange,
    session,
    confirmation: {
      ...authority,
      decision: args.decision,
      expiresMs: presentation.expiresMs,
      atMs: exchange.sentAtMs,
    },
  };
}

// A refusal has no result, and a lookup of a place no order. The fault store
// refuses a record with an undefined value.
const known = (row) =>
  Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  );

/**
 * Every tool request the Worker sent after `sinceMs`. An operation the run does
 * not know keeps its own reference, so that it cannot pass as the booking.
 */
export function dispatchesAfter(call, sinceMs, { hashId, authority }) {
  return toolExchanges(call)
    .filter(({ sentAtMs }) => sentAtMs >= sinceMs)
    .map((exchange) => {
      const { toolCall, trustedContext } = exchange.request;
      const generation = trustedContext.providerConnectionGeneration;
      const session = only(
        peerSessions(call).filter(
          (candidate) =>
            candidate.role === "dialogue" &&
            generationOf(call, candidate).generation === generation,
        ),
        "dialogue connection of this generation",
      );
      const reply = exchange.reply?.data;
      const { outcome, correlation_ref } = reply ?? {};
      const data = reply?.data ?? {};
      const operationRef = data.operation_ref ?? toolCall.args.operation_ref;
      return known({
        callIdHash: call.callIdHash,
        sessionIdHash: sessionIdHash(call, hashId),
        connectionIdHash: connectionHash(call, session),
        generation,
        atMs: exchange.sentAtMs,
        toolCallIdHash: hashId("tool_call", trustedContext.providerCallId),
        toolName: toolCall.name,
        taskRef: data.task_ref,
        operationRef,
        receiptId:
          operationRef === authority.operationRef
            ? authority.receiptId
            : `unknown:${operationRef}`,
        executionRef: trustedContext.executionRef,
        correlationRef: correlation_ref,
        statusCode: exchange.statusCode,
        outcome,
        effect: data.effect,
        status: data.status,
        resourceRef: data.resource_ref,
      });
    });
}
