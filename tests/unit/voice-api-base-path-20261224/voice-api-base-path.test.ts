import { afterEach, describe, expect, it, vi } from "vitest";

import {
  VoiceApiClient,
  resolveVoiceApiUrl,
} from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { createVoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client-factory";

const CAPABILITY_COMMAND = {
  voiceSessionId: "sess-1",
  resourceScopeId: "scope-1",
  routeProfileVersion: 1,
  leaseEpoch: 1,
  scopes: ["session_execute"],
} as const;

const ADMISSION = {
  providerAccountId: "fixture-trunk",
  dnis: "1001",
  providerCallId: "fixture-leg",
};

const RESOLVE_INPUT_COMMAND = {
  expectedSessionVersion: 1,
  inputEpoch: 1,
  resolution: "relevant",
} as const;

function jsonOk(data: unknown): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function captureRequestUrl(
  baseUrl: string,
  invoke: (client: VoiceApiClient) => Promise<unknown>,
  data: unknown = {},
): Promise<string> {
  const capturedUrls: string[] = [];
  const client = new VoiceApiClient(
    {
      baseUrl,
      fetchImpl: async (input) => {
        capturedUrls.push(String(input));
        return jsonOk(data);
      },
    },
    { getToken: async () => "workload-token" },
  );
  await invoke(client);
  expect(capturedUrls).toHaveLength(1);
  return capturedUrls[0]!;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DEV-FIX-C949CABDB4A09ADF: VoiceApiClient base path preservation", () => {
  it("sends issueCapability to https://host/api/callcenter/voice/capabilities when baseUrl is https://host/api", async () => {
    const url = await captureRequestUrl("https://host/api", (client) =>
      client.issueCapability(CAPABILITY_COMMAND),
    );
    expect(url).toBe("https://host/api/callcenter/voice/capabilities");
  });

  it.each([
    ["https://host/api", "https://host/api"],
    ["https://host/api/", "https://host/api"],
    ["https://host/api///", "https://host/api"],
    ["https://host/v1/api", "https://host/v1/api"],
    ["https://host/v1/api/", "https://host/v1/api"],
  ])(
    "produces identical URLs for baseUrl %s with or without trailing slashes",
    async (baseUrl, expectedPrefix) => {
      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.issueCapability(CAPABILITY_COMMAND),
        ),
      ).toBe(`${expectedPrefix}/callcenter/voice/capabilities`);

      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.admitPbxCall(ADMISSION),
        ),
      ).toBe(`${expectedPrefix}/callcenter/voice/pbx/admissions`);

      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.resolveInput("sess-1", "cap-token", RESOLVE_INPUT_COMMAND),
        ),
      ).toBe(
        `${expectedPrefix}/callcenter/voice/sessions/sess-1/input-resolutions`,
      );
    },
  );

  it.each([
    "https://host",
    "https://host/",
    "http://127.0.0.1:4100",
    "http://127.0.0.1:4100/",
  ])(
    "keeps origin-only baseUrl %s identical to new URL(path, baseUrl)",
    async (baseUrl) => {
      const capPath = "/callcenter/voice/capabilities";
      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.issueCapability(CAPABILITY_COMMAND),
        ),
      ).toBe(new URL(capPath, baseUrl).toString());

      const rawSessionId = "sess/1?a=b#c";
      const sessionPath = `/callcenter/voice/sessions/${encodeURIComponent(rawSessionId)}`;
      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.getSession(rawSessionId),
        ),
      ).toBe(new URL(sessionPath, baseUrl).toString());
    },
  );

  it.each([
    ["https://host/api", "https://host/api"],
    ["https://host/api/", "https://host/api"],
    ["https://host", "https://host"],
    ["https://host/", "https://host"],
  ])(
    "preserves encoded sessionId and path segments verbatim for %s",
    async (baseUrl, expectedPrefix) => {
      const rawSessionId = "sess/1?a=b&c=3#frag 20%";
      const encodedSessionId = "sess%2F1%3Fa%3Db%26c%3D3%23frag%2020%25";
      expect(
        await captureRequestUrl(baseUrl, (client) =>
          client.getSession(rawSessionId),
        ),
      ).toBe(`${expectedPrefix}/callcenter/voice/sessions/${encodedSessionId}`);
    },
  );

  it.each(["https://host/api", "https://host/api/"])(
    "preserves encoded sessionId and confirmationId on nested routes for %s",
    async (baseUrl) => {
      expect(
        await captureRequestUrl(
          baseUrl,
          (client) =>
            client.readPbxBookingReceipt("sess/1", "cap-token", "conf/2?x=1"),
          { receipt: null },
        ),
      ).toBe(
        "https://host/api/callcenter/voice/sessions/sess%2F1/pbx-booking-receipts/conf%2F2%3Fx%3D1",
      );
    },
  );

  it("preserves query strings and encoded path segments in resolveVoiceApiUrl", () => {
    const path =
      "/callcenter/voice/sessions/sess%2F1?cursor=a%2Fb%20c&tag=1&tag=2&empty=&next=/api/x";
    expect(resolveVoiceApiUrl("https://host/api", path).toString()).toBe(
      `https://host/api${path}`,
    );
    expect(resolveVoiceApiUrl("https://host/api/", path).toString()).toBe(
      `https://host/api${path}`,
    );
    expect(resolveVoiceApiUrl("https://host", path).toString()).toBe(
      new URL(path, "https://host").toString(),
    );
    expect(resolveVoiceApiUrl("https://host/", path).toString()).toBe(
      new URL(path, "https://host/").toString(),
    );
  });

  it("avoids duplicating base path when resolving a relative path without a leading slash", () => {
    const relativePath = "callcenter/voice/capabilities?foo=bar";
    expect(
      resolveVoiceApiUrl("https://host/api", relativePath).toString(),
    ).toBe("https://host/api/callcenter/voice/capabilities?foo=bar");
    expect(
      resolveVoiceApiUrl("https://host/api/", relativePath).toString(),
    ).toBe("https://host/api/callcenter/voice/capabilities?foo=bar");
  });

  it("keeps workload identity audience at the API origin while sending API requests under /api", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("http://metadata.google.internal/")) {
        return new Response("header.payload.sig", { status: 200 });
      }
      return jsonOk({ token: "cap-token" });
    });

    const client = createVoiceApiClient({
      VOICE_API_BASE_URL: "https://drts-dev-api.example.run.app/api",
      VOICE_API_WORKLOAD_AUDIENCE: "https://drts-dev-api.example.run.app",
    });
    expect(client).toBeInstanceOf(VoiceApiClient);

    await client!.issueCapability(CAPABILITY_COMMAND);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(
      `audience=${encodeURIComponent("https://drts-dev-api.example.run.app")}`,
    );
    expect(calls[1]).toBe(
      "https://drts-dev-api.example.run.app/api/callcenter/voice/capabilities",
    );
  });
});
