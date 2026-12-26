// Step 1 has one socket and exactly one read-only query. Neither the scripted
// choice nor an "ok" observed by the peer establishes an API execution.
import { createRequire } from "node:module";
import { digestBytes, manifestSha256 } from "../evidence/format.mjs";

const knowledge = "search_service_knowledge";
const requireApi = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
);

function check(ok, code) {
  if (!ok) throw Object.assign(Error(code), { code });
}

// Use the same tsx loader as isolatedSystem.loadProduct, lazily. The existing
// v2 collector deliberately omits the response ID and session acknowledgement.
// Feed it from ONE GAP3 projection so both views have the same connection ID.
export function createReadonlyTools(modules, clock) {
  const { require: load } = requireApi("tsx/cjs/api");
  const { createNativeProviderProjection } = load(
    "../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts",
    import.meta.filename,
  );
  const collector = modules.createNativeToolEvidenceCollector();
  const pairs = [];
  const argumentsHashes = [];
  const outputs = [];
  let acknowledged;
  const project = createNativeProviderProjection(
    "openai",
    (event) => {
      collector.observe(event, clock);
      if (
        event.event_type === "arguments_complete" ||
        event.event_type === "tool_result_sent"
      )
        pairs.push({ event, acknowledged });
    },
    (ack) => {
      // listenProvider validates the only permitted partial update (VAD).
      // It does not replace the acknowledged catalogue or instructions.
      if (ack.instructions_kind || ack.tool_names) acknowledged = ack;
    },
  );
  return {
    events: collector.events,
    failures: collector.failures,
    pairs,
    argumentsHashes,
    outputs,
    hook(phase, data) {
      project(phase, data);
      if (phase !== "sent" && phase !== "message") return;
      const frame = JSON.parse(data);
      if (
        phase === "message" &&
        frame.type === "response.function_call_arguments.done"
      )
        argumentsHashes.push(manifestSha256(JSON.parse(frame.arguments)));
      if (phase === "sent" && frame.item?.type === "function_call_output") {
        const { item } = frame;
        const result = JSON.parse(item.output);
        outputs.push({
          callHash: digestBytes(item.call_id),
          tool: result.tool,
          outcome: result.outcome,
          resultHash: digestBytes(item.output),
        });
      }
    },
  };
}

function successful(row) {
  return row?.status_code >= 200 && row.status_code < 300;
}

export function readonlyReceipt({
  state,
  api,
  session,
  channel,
  candidateSha,
}) {
  const { events, failures, pairs, outputs, argumentsHashes } = state.tools;
  const [call, output] = events;
  const [proposal, sent] = pairs;
  const ack = proposal?.acknowledged;
  const stats = state.peer.stats();
  check(
    !state.failed &&
      !failures.length &&
      stats.opened === 1 &&
      stats.open === 0 &&
      stats.toolResults.length === 1 &&
      stats.toolResults[0] === "ok" &&
      state.rewrite?.from === "request_handoff" &&
      state.rewrite.to === knowledge &&
      events.length === 2 &&
      call.kind === "tool_call" &&
      call.toolName === knowledge &&
      output.kind === "tool_output" &&
      call.sessionIdHash === output.sessionIdHash &&
      call.toolCallIdHash === output.toolCallIdHash &&
      pairs.length === 2 &&
      proposal.event.event_type === "arguments_complete" &&
      sent.event.event_type === "tool_result_sent" &&
      proposal.event.sequence < sent.event.sequence &&
      pairs.every(
        ({ event }) =>
          event.connection_sha256 === call.sessionIdHash &&
          event.call_id_sha256 === call.toolCallIdHash &&
          event.tool_name === knowledge &&
          event.provider_turn_sha256 === proposal.event.provider_turn_sha256,
      ) &&
      argumentsHashes.length === 1 &&
      outputs.length === 1 &&
      outputs[0].callHash === call.toolCallIdHash &&
      outputs[0].tool === knowledge &&
      outputs[0].outcome === "ok",
    "readonly_socket_mismatch",
  );
  const { instructions, tools } = state.content;
  check(
    ack?.acknowledgement === "session.updated" &&
      ack.protocol === "ga" &&
      ack.connection_sha256 === call.sessionIdHash &&
      ack.after_sequence < proposal.event.sequence &&
      ack.instructions_kind === "main_dialogue" &&
      ack.baseline_instructions_sha256 === digestBytes(instructions) &&
      ack.tool_names?.includes(knowledge) &&
      ack.tool_schema_sha256 ===
        manifestSha256(
          tools.map(({ name, description, parameters }) => ({
            name,
            description,
            parameters,
          })),
        ),
    "readonly_ack_mismatch",
  );

  const { admissions, requests, executions, exchanges, sha } = api;
  const [admission] = admissions;
  const [observed] = executions;
  const [exchange] = exchanges;
  const context = exchange?.context;
  const result = exchange?.data;
  const { voiceToolExecutionResultSchema } = requireApi("@drts/contracts");
  check(
    !sha.sha_mismatch_detected &&
      sha.last_observed_api_sha === candidateSha &&
      admissions.length === 1 &&
      successful(admission) &&
      admission.provider_call_sha256 === digestBytes(channel) &&
      admission.admitted_session_sha256 === digestBytes(session) &&
      requests.length === 1 &&
      executions.length === 1 &&
      exchanges.length === 1 &&
      call.atMs <= requests[0] &&
      requests[0] <= observed.atMs &&
      observed.atMs <= output.atMs &&
      successful(observed) &&
      observed.status_code === exchange.statusCode &&
      observed.outcome === "ok" &&
      !observed.error_code &&
      observed.has_receipt === false &&
      observed.session_sha256 === admission.admitted_session_sha256 &&
      exchange.session_id === session &&
      context?.voiceSessionId === session &&
      observed.generation === 1 &&
      context.providerConnectionGeneration === observed.generation &&
      observed.call_id_sha256 === call.toolCallIdHash &&
      context.providerCallId &&
      digestBytes(context.providerCallId) === call.toolCallIdHash &&
      context.providerResponseId &&
      observed.provider_turn_sha256 ===
        digestBytes(context.providerResponseId) &&
      proposal.event.provider_turn_sha256 ===
        digestBytes(call.sessionIdHash + ":" + context.providerResponseId) &&
      observed.tool_name === knowledge &&
      exchange.name === knowledge &&
      exchange.argumentsHash === argumentsHashes[0] &&
      exchange.requestIdHash &&
      voiceToolExecutionResultSchema.safeParse(result).success &&
      result.tool === knowledge &&
      result.outcome === "ok" &&
      !result.error_code &&
      result.correlation_ref === context.executionRef,
    "readonly_api_mismatch",
  );
  // VoiceApiClient preserves wire keys here. submitToolResult sends exactly
  // JSON.stringify(envelope.data), including data and correlation_ref.
  const resultHash = digestBytes(JSON.stringify(result));
  check(outputs[0].resultHash === resultHash, "readonly_result_mismatch");
  return {
    selection: "deterministic_peer_rewrite",
    from: state.rewrite.from,
    to: state.rewrite.to,
    modelSelected: false,
    connectionHash: ack.connection_sha256,
    acknowledgedAfter: ack.after_sequence,
    baselineHash: ack.baseline_instructions_sha256,
    toolSchemaHash: ack.tool_schema_sha256,
    callSequence: proposal.event.sequence,
    outputSequence: sent.event.sequence,
    toolCallIdHash: call.toolCallIdHash,
    turnHash: proposal.event.provider_turn_sha256,
    outputHash: outputs[0].resultHash,
    api: {
      source: "formal_api",
      requestIdHash: exchange.requestIdHash,
      channelHash: admission.provider_call_sha256,
      sessionHash: observed.session_sha256,
      toolCallIdHash: observed.call_id_sha256,
      responseHash: observed.provider_turn_sha256,
      generation: observed.generation,
      requestedTool: observed.tool_name,
      executedTool: result.tool,
      statusCode: observed.status_code,
      outcome: observed.outcome,
      resultHash,
    },
  };
}
