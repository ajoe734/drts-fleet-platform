import assert from "node:assert/strict";
import test from "node:test";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
  gzipSync,
} from "node:zlib";
import { createApiObserverCore } from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { hashOpaqueId } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

const SHA = "a".repeat(40);
const CODECS = {
  gzip: { encode: gzipSync, decode: gunzipSync },
  br: { encode: brotliCompressSync, decode: brotliDecompressSync },
};
// Multi-byte text, so a character count cannot pass for a byte count.
const ADMITTED = Buffer.from(
  JSON.stringify({
    data: { session_id: "synthetic-session", note: "測試准入" },
  }),
);
const REFUSED = Buffer.from(
  JSON.stringify({ error: { code: "NOT_FOUND", message: "查無此路徑" } }),
);

/**
 * What fetch() hands back for an upstream response sent with `encoding`: the
 * body is already decoded, while the headers still describe the encoded bytes.
 */
function fetchedResponse({ encoding, status, body }) {
  const codec = CODECS[encoding];
  const wire = codec ? codec.encode(body) : body;
  return new Response(codec ? codec.decode(wire) : wire, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(wire.byteLength),
      "x-drts-candidate-sha": SHA,
      ...(codec ? { "content-encoding": encoding } : {}),
    },
  });
}

/** Reads a response as an HTTP client does, trusting its own headers. */
function receive({ headers, body }) {
  const codec = CODECS[headers["content-encoding"]];
  return codec ? codec.decode(body) : body;
}

async function admitThroughProxy(upstream) {
  const core = createApiObserverCore({
    upstreamBaseUrl: "https://upstream.example.invalid",
    expectedCandidateSha: SHA,
    fetchImpl: async () => fetchedResponse(upstream),
  });
  const result = await core.handleRequest({
    method: "POST",
    url: "/api/callcenter/voice/pbx/admissions",
    body: JSON.stringify({ providerCallId: "synthetic-call" }),
  });
  return { result, observations: core.getObservations() };
}

for (const encoding of ["gzip", "br"]) {
  test(`a decoded body still labelled ${encoding} cannot be read`, async () => {
    const response = fetchedResponse({ encoding, status: 201, body: ADMITTED });
    const relabelled = {
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    };
    assert.deepEqual(relabelled.body, ADMITTED);
    assert.throws(() => receive(relabelled));
  });
}

for (const encoding of ["gzip", "br", "uncompressed"]) {
  for (const { status, body } of [
    { status: 201, body: ADMITTED },
    { status: 404, body: REFUSED },
  ]) {
    test(`relays an admission the caller can read: ${encoding}, ${status}`, async () => {
      const { result, observations } = await admitThroughProxy({
        encoding,
        status,
        body,
      });

      assert.equal(result.statusCode, status);
      assert.deepEqual(receive(result), body);
      assert.deepEqual(result.body, body);
      assert.deepEqual(result.headers, {
        "content-type": "application/json; charset=utf-8",
        "x-drts-candidate-sha": SHA,
        "content-length": String(body.byteLength),
      });

      assert.equal(observations.length, 1);
      const [{ elapsed_ms: elapsedMs, ...row }] = observations;
      assert.ok(elapsedMs >= 0);
      assert.deepEqual(row, {
        kind: "pbx_admission",
        status_code: status,
        provider_call_sha256: hashOpaqueId("synthetic-call"),
        ...(status === 201
          ? { admitted_session_sha256: hashOpaqueId("synthetic-session") }
          : { error_code: "NOT_FOUND" }),
      });
    });
  }
}
