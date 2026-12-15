import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { voiceAgentToolCallSchema } from "@drts/contracts";
import { createPbxAdmissionPortFromEnv } from "../../../apps/voice-media-worker/src/pbx/pbx-admission-client";
import { GoogleMetadataIdentityTokenSource } from "../../../apps/voice-media-worker/src/server/workload-identity-token-source";

const caller = "+12025550123";
const call = {
  providerAccountId: "fixture-trunk",
  dnis: "1001",
  providerCallId: "fixture-leg",
  assertedCallerPhone: caller,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("sends ANI only in the POST body and accepts a legacy API response", async () => {
  vi.spyOn(
    GoogleMetadataIdentityTokenSource.prototype,
    "getToken",
  ).mockResolvedValue("fixture");
  const legacy = vi.fn(async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(init.method).toBe("POST");
    expect(url.pathname).toBe("/callcenter/voice/pbx/admissions");
    expect(
      [String(url), ...headers.values()].some((value) =>
        value.includes(caller),
      ),
    ).toBe(false);
    const { providerAccountId, dnis, providerCallId, assertedCallerPhone } =
      JSON.parse(String(init.body));
    expect(assertedCallerPhone === caller).toBe(true);
    // Pre-rollout controller projects only the three routing/call fields.
    expect([providerAccountId, dnis, providerCallId]).toEqual([
      call.providerAccountId,
      call.dnis,
      call.providerCallId,
    ]);
    expect(headers.get("idempotency-key")).toBe(
      createHash("sha256")
        .update(providerAccountId + "\0" + providerCallId)
        .digest("hex"),
    );
    return Response.json({
      data: {
        session_id: "legacy-session",
        call_authority_token: "fixture-token",
        line_capability: { token: "fixture-capability" },
      },
    });
  });
  vi.stubGlobal("fetch", legacy);
  const port = createPbxAdmissionPortFromEnv({
    VOICE_API_BASE_URL: "https://voice.invalid",
  });
  const result = await port!.admitCall(call);
  expect(result.sessionId).toBe("legacy-session");
  expect(result.lineCapability?.token).toBe("fixture-capability");
  expect(JSON.stringify(result).includes(caller)).toBe(false);
});

it("does not accept a model-supplied caller number as a booking input", () => {
  const args = {
    pickup_location_ref: "pickup",
    dropoff_location_ref: "dropoff",
    timing: { mode: "on_demand" },
    passenger_count: 1,
  };
  const accepts = (input: unknown) =>
    voiceAgentToolCallSchema.safeParse({ name: "prepare_booking", args: input })
      .success;
  expect(accepts(args)).toBe(true);
  for (const key of [
    "callerPhone",
    "assertedCallerPhone",
    "asserted_caller_phone",
    "ani",
  ]) {
    expect(accepts({ ...args, [key]: caller })).toBe(false);
  }
});

it("retains the API failure code without propagating an echoed admission body", async () => {
  vi.spyOn(
    GoogleMetadataIdentityTokenSource.prototype,
    "getToken",
  ).mockResolvedValue("fixture");
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) =>
    Response.json(
      { error: { code: "VOICE_LINE_NOT_BOUND", message: String(init.body) } },
      { status: 403 },
    ),
  );
  const port = createPbxAdmissionPortFromEnv({
    VOICE_API_BASE_URL: "https://voice.invalid",
  });
  const failure = await port!.admitCall(call).then(
    () => null,
    (error: Error & { code: string }) => error,
  );
  expect(failure?.code).toBe("VOICE_LINE_NOT_BOUND");
  expect(failure?.message.includes(caller)).toBe(false);
});
