const { createHash } = require("node:crypto");
const { join, dirname } = require("node:path");

const digest = (value) => createHash("sha256").update(value).digest("hex");

// Observe the original adapter's synchronous rejection event while it handles
// the corresponding provider call. The iterator passes each input through
// unchanged. The candidate still owns validation, transport and tool dispatch.
function observeGeminiSchema({
  prototype,
  sessionHash,
  schema,
  groups,
  report,
}) {
  const receive = prototype.receiveTools;
  if (typeof receive !== "function") return () => {};
  const bindings = new WeakMap();
  prototype.receiveTools = function (connection, calls) {
    const binding = bindings.get(this);
    if (!binding || !Array.isArray(calls))
      return receive.call(this, connection, calls);
    const iterator = function* () {
      for (const call of calls) {
        binding.current = { call, generation: connection.generation };
        yield call;
      }
    };
    try {
      return receive.call(this, connection, { [Symbol.iterator]: iterator });
    } finally {
      binding.current = undefined;
    }
  };
  return (session, id) => {
    if (!(session instanceof prototype.constructor) || typeof id !== "string")
      return;
    const binding = {};
    bindings.set(session, binding);
    session.onEvent((event) => {
      if (
        event.kind !== "error" ||
        event.code !== "voice_tool_proposal_invalid" ||
        !binding.current
      )
        return;
      try {
        const { call, generation } = binding.current;
        const { id: callId, name, args } = call ?? {};
        const fieldGroups = Object.hasOwn(groups, name) && groups[name];
        if (
          !fieldGroups ||
          typeof callId !== "string" ||
          !callId ||
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          !Number.isSafeInteger(generation) ||
          generation < 1
        )
          return;
        const matches = fieldGroups.map((keys) =>
          keys.every((key) => Object.hasOwn(args, key)),
        );
        if (!matches.some(Boolean)) return;
        const base = { ...args };
        for (const keys of fieldGroups)
          for (const key of keys) delete base[key];
        if (!schema.safeParse({ name, args: base }).success) return;
        report({
          kind: "provider_schema_rejection",
          tool_name: name,
          session_sha256: sessionHash(id),
          call_id_sha256: digest(`${generation}:${callId}`),
          generation,
          forbidden_field_groups: matches,
        });
      } catch {
        // Observation failure leaves evidence missing and dispatch untouched.
      }
    });
  };
}

function install({
  composition,
  GeminiLiveDuplexSession,
  schema,
  input,
  report,
}) {
  const bind = observeGeminiSchema({
    prototype: GeminiLiveDuplexSession.prototype,
    sessionHash: digest,
    schema,
    groups: {
      respond_to_confirmation: input.forbidden_response_fields.map(Object.keys),
      prepare_booking: input.forbidden_booking_fields.map(Object.keys),
    },
    report,
  });
  const compose = composition.composeNativeVoiceDuplexSessionFactory;
  composition.composeNativeVoiceDuplexSessionFactory = function (...args) {
    const create = compose.apply(this, args);
    if (!create) return create;
    return function (sessionId, ...factoryArgs) {
      const session = create.call(this, sessionId, ...factoryArgs);
      bind(session, sessionId);
      return session;
    };
  };
}

if (typeof process.send === "function" && process.env.D2_C07_OBSERVE === "1") {
  const workerDist = dirname(process.argv[1]);
  try {
    const providerPath = join(
      workerDist,
      "providers/native-voice/gemini-live-duplex-session.js",
    );
    const { createRequire } = require("node:module");
    const input =
      require("../../tests/fixtures/voice-no-pbx-acceptance/scenario-inputs.json").cases.find(
        (entry) => entry.case_id === "VA-C07",
      );
    install({
      composition: require(
        join(workerDist, "dialogue/dialogue-provider-composition.js"),
      ),
      GeminiLiveDuplexSession: require(providerPath).GeminiLiveDuplexSession,
      schema:
        createRequire(providerPath)("@drts/contracts").voiceAgentToolCallSchema,
      input,
      report: (row) => {
        if (process.connected) process.send(row, () => {});
      },
    });
  } catch {
    // An incompatible product SHA yields missing evidence.
  }
}

module.exports = { install };
