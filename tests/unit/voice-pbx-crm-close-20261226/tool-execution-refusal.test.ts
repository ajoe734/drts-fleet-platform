/**
 * VCS-TELEPHONY-001-DEV-11: what `POST sessions/:id/tool-executions` answers
 * once the caller has hung up. The controller, the gateway and the exception
 * filter are the real ones. Storage and the capability check are simulated.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";

type Host = Parameters<SnakeCaseExceptionFilter["catch"]>[1];

const sessionId = "00000000-0000-4000-8000-000000000001";
const claims = {
  voiceSessionId: sessionId,
  resourceScopeId: "00000000-0000-4000-8000-000000000002",
  routeProfileVersion: 1,
  leaseEpoch: 1,
  scopes: ["order_read_bound", "session_execute"],
};

/** One request, with the session and the resource scope that storage holds. */
async function send(
  session: Record<string, unknown> | Error | null,
  scope: Record<string, unknown> = {},
) {
  const findSessionById = vi.fn(async () => {
    if (session instanceof Error) throw session;
    return (
      session && {
        ...claims,
        lineBindingId: "line",
        dialogState: "resolving",
        conversationMode: "active",
        controlOwner: "ai",
        ...session,
      }
    );
  });
  const listAuthorizedOrderIds = vi.fn(async () => []);
  const controller = new VoiceBookingController(
    ...([
      {},
      {},
      undefined,
      undefined,
      { authenticate: async () => claims },
      undefined,
      {
        findSessionById,
        findResourceScopeById: async () => ({
          brandId: "brand",
          status: "active",
          runtimeMapping: {},
          ...scope,
        }),
      },
      { listAuthorizedOrderIds },
      {},
    ] as unknown as ConstructorParameters<typeof VoiceBookingController>),
  );
  const request = Object.assign(new EventEmitter(), { complete: true });
  const response = new EventEmitter();
  const error = await controller
    .executeToolCall(
      sessionId,
      {},
      {
        toolCall: { name: "list_bookings", args: {} },
        trustedContext: {
          voiceSessionId: sessionId,
          resourceScopeId: claims.resourceScopeId,
          routeProfileVersion: 1,
          controlOwner: "ai",
          leaseEpoch: 1,
          sessionVersion: 1,
          providerConnectionGeneration: 1,
          providerResponseId: "response",
          providerCallId: "call",
          executionRef: "execution",
          sourceUtteranceRefs: [],
          inputEpoch: 0,
          lastProcessedInputSequence: 0,
        },
      },
      "request",
      request as never,
      response as never,
    )
    .then(() => undefined)
    .catch((thrown: unknown) => thrown);
  // Nothing of this request is left on the connection, whatever the answer.
  expect([request.eventNames(), response.eventNames()]).toEqual([[], []]);

  let answer: { status: number; code: string } | undefined;
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        status: (status: number) => ({
          json: (body: { error: { code: string } }) => {
            answer = { status, code: body.error.code };
          },
        }),
      }),
    }),
  } as unknown as Host;
  if (error) new SnakeCaseExceptionFilter().catch(error, host);
  return { error, answer, ran: listAuthorizedOrderIds.mock.calls.length > 0 };
}

describe("a tool call to a session that is not the AI's any more", () => {
  it.each([
    ["has ended", { dialogState: "closed", conversationMode: "closed" }],
    ["is with a person", { controlOwner: "human" }],
    ["was taken over by another worker", { leaseEpoch: 2 }],
    ["is unknown", null],
  ])("answers 409 and runs nothing: the call %s", async (_, session) => {
    const { error, answer, ran } = await send(session);
    expect(answer).toEqual({ status: 409, code: "VOICE_SESSION_NOT_OWNER" });
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(ran).toBe(false);
  });

  it.each([
    ["a storage fault", new Error("connection terminated")],
    ["a fault that quotes the refusal", new Error("voice_session_not_owner?")],
  ])("keeps %s a server fault", async (_, fault) => {
    const { error, answer, ran } = await send(fault);
    expect(error).toBe(fault);
    expect(answer).toEqual({ status: 500, code: "INTERNAL_SERVER_ERROR" });
    expect(ran).toBe(false);
  });

  it("keeps another refusal of the gateway as it was", async () => {
    const { error, answer } = await send({}, { status: "revoked" });
    expect(error).toMatchObject({ message: "voice_scope_denied" });
    expect(answer).toEqual({ status: 500, code: "INTERNAL_SERVER_ERROR" });
  });

  it("keeps the status and code that a service chose", async () => {
    const chosen = new ApiRequestError(503, "VOICE_PROVIDER_UNAVAILABLE", "x");
    const { error, answer } = await send(chosen);
    expect(error).toBe(chosen);
    expect(answer).toEqual({ status: 503, code: "VOICE_PROVIDER_UNAVAILABLE" });
  });

  it("still runs the tool while the call is up", async () => {
    const { error, ran } = await send({});
    expect(error).toBeUndefined();
    expect(ran).toBe(true);
  });
});
