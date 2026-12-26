import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createProviderStageFactory,
  sessionContent,
  sessionProfile,
} from "./provider-stage.mjs";
import { isolatedSystem } from "./isolated-wiring.mjs";

test("provider factory requires all three acquired dependencies and zero spend", async () => {
  const resources = new Map(
    ["api_db", "asterisk", "worker"].map((k) => [k, {}]),
  );
  let opened = 0,
    closed = 0;
  const factory = createProviderStageFactory({
    open: async (input) => {
      opened++;
      assert.equal(input.approvedScope, undefined);
      return {
        close() {
          closed++;
        },
      };
    },
    observeResources: () => ({}),
  });
  const scope = { provider: "deterministic", costCeilingUsdMicros: 0 };
  for (const bad of [
    { provider: "openai_realtime" },
    { costCeilingUsdMicros: 1 },
    { costCeilingUsdMicros: undefined },
  ]) {
    await assert.rejects(
      factory({ approvedScope: { ...scope, ...bad } }).acquireResource({
        resources,
      }),
      { code: "provider_not_authorized" },
    );
  }
  const stage = factory({ approvedScope: scope });
  for (const name of resources.keys()) {
    const incomplete = new Map(resources);
    incomplete.delete(name);
    await assert.rejects(stage.acquireResource({ resources: incomplete }), {
      code: "missing_dependency",
    });
  }
  assert.equal(opened, 0);
  await stage.releaseResource(await stage.acquireResource({ resources }));
  assert.deepEqual([opened, closed], [1, 1]);
});

test("the loaded instructions retain every baseline line and lose only the verified production time context", () => {
  const {
    buildMainDialogueSystemInstructions,
    formatTaipeiCurrentTimeContext,
  } = isolatedSystem.loadProduct().loadCallModules();
  const tools = [{ name: "resolve_location" }];
  const read = (instructions) =>
    sessionContent(
      { type: "realtime", tools, instructions },
      formatTaipeiCurrentTimeContext,
    );
  const first = buildMainDialogueSystemInstructions(
    () => new Date("2026-12-31T15:59:59Z"),
  );
  const second = buildMainDialogueSystemInstructions(
    () => new Date("2026-12-31T16:00:00Z"),
  );
  assert.notEqual(first, second);
  const actual = read(first);
  assert.ok(actual.instructions.length > 0);
  assert.equal(actual.tools, tools);
  assert.deepEqual(actual, read(second));
  assert.notDeepEqual(actual, read("changed\n" + first));
  assert.equal(read(first + " drift"), undefined);
  assert.equal(read(first.slice(0, first.lastIndexOf("\n"))), undefined);
  assert.equal(
    sessionContent(
      { type: "realtime", instructions: first, tools: [] },
      formatTaipeiCurrentTimeContext,
    ),
    undefined,
  );
});

test("an open deterministic socket and acknowledged GA session must agree with the Worker resolver", () => {
  const profile = isolatedSystem
    .loadProduct()
    .loadCallModules()
    .resolveWorkerProfile({
      NODE_ENV: "test",
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_REALTIME_API_KEY: "synthetic",
    });
  const side = { format: { type: "audio/pcmu" } };
  const state = {
    profile,
    model: "gpt-realtime",
    peer: { stats: () => ({ open: 1 }) },
    socket: { remoteAddress: "127.0.0.1" },
    session: { type: "realtime", audio: { input: side, output: side } },
  };
  assert.deepEqual(sessionProfile(state), {
    provider: "deterministic",
    model: "gpt-realtime",
    region: "offline",
    protocol: "ga",
  });
  for (const drift of [
    { model: undefined },
    { model: "wrong" },
    { session: undefined },
    { socket: { remoteAddress: "::1" } },
    { socket: { ...state.socket, destroyed: true } },
    { peer: { stats: () => ({ open: 0 }) } },
    { profile: { ...profile, hostedTransportConfigured: true } },
    { session: { type: "realtime", audio: { input: side } } },
    { profile: { ...profile, matchesProtocol: () => false } },
  ])
    assert.equal(sessionProfile({ ...state, ...drift }), undefined);
});
