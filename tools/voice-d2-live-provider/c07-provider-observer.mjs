import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname, resolve } from "node:path";

const digest = (value) => createHash("sha256").update(value).digest("hex");

// Observe the original adapter's synchronous rejection event while it handles
// the corresponding provider call. The iterator passes each input through
// unchanged. The candidate still owns validation, transport and tool dispatch.
function observeGeminiSchema({ prototype, schema, groups, report }) {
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
    const observedCalls = new Proxy(calls, {
      get(target, property, receiver) {
        return property === Symbol.iterator
          ? iterator
          : Reflect.get(target, property, receiver);
      },
    });
    try {
      return receive.call(this, connection, observedCalls);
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
        const fieldGroups =
          typeof name === "string" &&
          Object.hasOwn(groups, name) &&
          groups[name];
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
        fieldGroups.forEach((keys, index) => {
          if (matches[index]) for (const key of keys) delete base[key];
        });
        if (!schema.safeParse({ name, args: base }).success) return;
        report({
          kind: "provider_schema_rejection",
          tool_name: name,
          session_sha256: digest(id),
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

export function install({
  composition,
  GeminiLiveDuplexSession,
  schema,
  input,
  report,
}) {
  const bind = observeGeminiSchema({
    prototype: GeminiLiveDuplexSession.prototype,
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
  try {
    const workerDist = dirname(resolve(process.argv[1]));
    const providerPath = join(
      workerDist,
      "providers/native-voice/gemini-live-duplex-session.js",
    );
    const loadWorkerModule = createRequire(providerPath);
    const fixture = new URL(
      "../../tests/fixtures/voice-no-pbx-acceptance/scenario-inputs.json",
      import.meta.url,
    );
    const input = JSON.parse(readFileSync(fixture, "utf8")).cases.find(
      (entry) => entry.case_id === "VA-C07",
    );
    install({
      composition: loadWorkerModule(
        join(workerDist, "dialogue/dialogue-provider-composition.js"),
      ),
      GeminiLiveDuplexSession:
        loadWorkerModule(providerPath).GeminiLiveDuplexSession,
      schema: loadWorkerModule("@drts/contracts").voiceAgentToolCallSchema,
      input,
      report: (row) => {
        if (process.connected) process.send(row, () => {});
      },
    });
  } catch {
    // An incompatible product SHA yields missing evidence.
  }
}
