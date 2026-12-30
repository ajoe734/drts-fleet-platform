// B01 offline join. This is a judge, not a live authorization or a collector.
// Inputs must come from independently captured Worker socket frames, API observer,
// and DB/readback observer. Raw frames stay in memory; return only digests.
import { createHash } from "node:crypto";
import { judgeConnection } from "../compose/native-readonly.mjs";

const hash = (v) => createHash("sha256").update(v).digest("hex");
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const need = (condition, code) => {
  if (!condition) fail(code);
};
const unique = (items, code) => {
  need(items.length === 1, code);
  return items[0];
};
const str = (v) => typeof v === "string" && !!v && v.trim() === v;
const success = (e) =>
  Number.isInteger(e?.status_code) &&
  e.status_code >= 200 &&
  e.status_code < 300;
const byType = (events, type) => events.filter((e) => e.event_type === type);
const canonical = (v) =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
          .join(",")}}`
      : JSON.stringify(v);
const schemaHash = (list) =>
  hash(
    `${canonical(list.map(({ name, description, parametersJsonSchema }) => ({ name, description, parameters: parametersJsonSchema })))}\n`,
  );
// Mirror NativeVoiceRoute.mainDialogueResult for the B01 prepare/present path.
// Idempotent receipts have a separate decision-dependent projection: refuse
// them until its full source and wire mapping are independently observed.
function mainResult(result) {
  if (
    result.tool === "respond_to_confirmation" &&
    result.outcome === "ok" &&
    result.data?.idempotent_replay === true
  )
    fail("unproven_receipt_projection");
  const presenting = result.tool === "present_confirmation";
  if (!presenting && !result.tool.startsWith("prepare_")) return result;
  const data = { ...result.data };
  delete data.authoritative_readback;
  delete data.readback_summary;
  if (result.outcome === "ok") {
    if (presenting)
      data.readback_instruction =
        "確認摘要由系統播放。請靜待來電者回答，不要重述摘要，也不要再呼叫 present_confirmation。";
    else if (
      typeof data.proposal_ref === "string" &&
      (!result.suggested_next_actions?.length ||
        result.suggested_next_actions.includes("present_confirmation"))
    )
      data.readback_instruction =
        result.tool === "prepare_booking_cancellation"
          ? "確認摘要由系統播放，不要自行朗讀摘要。若乘客只是詢問取消費用或取消條件，請依 policy_note 與費用欄位回答並等待乘客決定，不要呼叫 present_confirmation；只有在乘客明確表示要取消時，才呼叫 present_confirmation。"
          : "確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。";
  }
  return { ...result, data };
}
const playbackSeq = (v) =>
  Number.isSafeInteger(v) && v >= 0
    ? v
    : typeof v === "string" &&
        /^(0|[1-9][0-9]*)$/u.test(v) &&
        Number.isSafeInteger(Number(v))
      ? Number(v)
      : null;

/**
 * Fail closed on missing wire, API or readback provenance. `wire` is an
 * authenticated socket-observer capture keyed by the projection's connection
 * digest, NOT a reconstructed transcript or a peer's assertion. The observer
 * must attach the digest at the actual transport hook; mere event proximity
 * cannot bind a frame to a connection. The caller supplies the independently
 * approved main scope, judge prompt digest, readback, DB slot and API trace.
 * No network access, default tool execution, or permission to run D2 occurs.
 */
export function judgeNativeBooking({
  observation,
  approved,
  buildInstructions,
  judgePromptSha256,
  wire,
  exchanges,
  api,
  voiceSessionId,
  armed,
  slot,
  judgment,
}) {
  need(approved?.provider === "gemini_live", "openai_transcription_unproven");
  need(
    str(judgePromptSha256) &&
      str(approved?.candidateSha) &&
      typeof buildInstructions === "function",
    "missing_approval",
  );
  need(
    api?.sha?.sha_mismatch_detected === false &&
      api.sha.last_observed_api_sha === approved.candidateSha &&
      api.admissions?.length === 1 &&
      api.admissions[0].kind === "pbx_admission" &&
      success(api.admissions[0]) &&
      api.admissions[0].admitted_session_sha256 === hash(voiceSessionId),
    "unverified_api_origin",
  );
  need(
    Array.isArray(observation?.events) &&
      Array.isArray(observation?.sessions) &&
      !observation.failures?.length &&
      Array.isArray(wire) &&
      Array.isArray(exchanges),
    "incomplete_observation",
  );
  const { events, sessions } = observation;
  const connections = byType(events, "provider_connected");
  const ids = new Set(connections.map((e) => e.connection_sha256));
  need(
    ids.size === 2 &&
      connections.length === 2 &&
      wire.length === 2 &&
      sessions.length === 2 &&
      events.every((e) => ids.has(e.connection_sha256)),
    "unbounded_connections",
  );
  const grouped = [...ids].map((id) => {
    const own = events.filter((e) => e.connection_sha256 === id);
    need(
      own.every((e, i) => e.sequence === i + 1) &&
        byType(own, "provider_connected").length === 1 &&
        byType(own, "provider_disconnected").length <= 1,
      "native_sequence",
    );
    const session = unique(
      sessions.filter((s) => s.connection_sha256 === id),
      "session_not_acknowledged",
    );
    const frames = unique(
      wire.filter((w) => w.connection_sha256 === id),
      "unbound_wire",
    );
    need(
      Array.isArray(frames.sent) &&
        Array.isArray(frames.received) &&
        frames.received.filter((f) => f.setupComplete).length === 1 &&
        frames.sent.filter((f) => f.setup).length === 1,
      "unbound_wire",
    );
    return { id, own, session, frames };
  });
  const main = unique(
    grouped.filter(
      ({ session }) => session.instructions_kind === "main_dialogue",
    ),
    "main_role_unproven",
  );
  // Preserve the read-only judge's single-connection contract; never relax it
  // to accept the child. Apply it to the *complete* main-socket stream only.
  judgeConnection(
    { events: main.own, sessions: [main.session], failures: [] },
    approved,
    buildInstructions,
  );
  const judge = unique(
    grouped.filter((g) => g !== main),
    "judge_role_unproven",
  );
  const { session: s, frames: f } = judge;
  const setup = f.sent[0]?.setup ?? f.sent.find((x) => x.setup)?.setup;
  const declarations = setup?.tools?.[0]?.functionDeclarations;
  need(
    s.provider === "gemini_vertex" &&
      s.acknowledgement === "setupComplete" &&
      s.instructions_kind === "other" &&
      s.endpoint_host === main.session.endpoint_host &&
      s.protocol === main.session.protocol &&
      s.region === main.session.region &&
      s.model === main.session.model &&
      s.region_source === "provider_endpoint" &&
      s.tool_choice === "auto" &&
      s.after_sequence <
        (byType(judge.own, "arguments_complete")[0]?.sequence ?? 0) &&
      s.tool_names?.length === 1 &&
      s.tool_names[0] === "respond_to_confirmation" &&
      Array.isArray(declarations) &&
      declarations.length === 1 &&
      declarations[0].name === "respond_to_confirmation" &&
      s.tool_schema_sha256 === schemaHash(declarations) &&
      hash(setup?.systemInstruction?.parts?.[0]?.text ?? "") ===
        judgePromptSha256 &&
      setup?.realtimeInputConfig?.automaticActivityDetection?.disabled ===
        true &&
      !!setup?.inputAudioTranscription &&
      f.sent.some((x) => x.realtimeInput?.activityEnd) &&
      f.received.some((x) => x.setupComplete),
    "judge_session_unproven",
  );
  need(
    str(voiceSessionId) &&
      str(armed?.confirmation) &&
      str(armed?.proposalRef) &&
      str(armed?.requestId) &&
      str(armed?.sourceUtteranceRef) &&
      armed.session === voiceSessionId &&
      armed.callerLegId === voiceSessionId &&
      Number.isSafeInteger(armed.sequence) &&
      armed.sequence >= 0 &&
      Number.isSafeInteger(armed.generation) &&
      armed.generation > 0 &&
      armed.ack?.kind === "confirmation_readback" &&
      armed.ack.session_id === voiceSessionId &&
      armed.ack.confirmation_id === armed.confirmation &&
      armed.ack.data?.armed === true &&
      (armed.ack.data.playback_sequence ?? armed.ack.data.playbackSequence) ===
        armed.sequence &&
      (armed.ack.data.playback_generation ??
        armed.ack.data.playbackGeneration) === armed.generation &&
      slot?.voice_session_id === voiceSessionId &&
      slot.confirmation_id === armed.confirmation &&
      slot.proposal_ref === armed.proposalRef &&
      slot.playback_generation === armed.generation &&
      playbackSeq(slot.armed_after_playback_seq) === armed.sequence,
    "unbound_readback",
  );
  need(
    ["confirm", "reject"].includes(judgment?.decision) &&
      judgment?.requestId === armed.requestId &&
      judgment.confirmationId === armed.confirmation &&
      judgment.sourceUtteranceRef === armed.sourceUtteranceRef &&
      str(judgment.providerCallId) &&
      str(judgment.providerItemId) &&
      str(judgment.providerResponseId) &&
      judgment.echoFiltered === true &&
      judgment.callerLegId === voiceSessionId &&
      judgment.playbackGeneration === armed.generation &&
      judgment.startedAfterPlaybackSeq === armed.sequence &&
      judgment.decision === slot.decision &&
      (judgment.decision === "confirm"
        ? slot.state === "consumed" &&
          slot.receipt_status === "succeeded" &&
          str(slot.order_id)
        : slot.state === "invalidated" && !slot.order_id),
    "unbound_decision",
  );
  // Check each native call against its own raw frame, then one independent API
  // execution and its returned *bytes*. Do not count main-line text relays as
  // another tool result. No tool name/order/connection index selects a result.
  const calls = byType(events, "arguments_complete");
  const results = byType(events, "tool_result_sent");
  const readbacks = exchanges.filter((e) => e.kind === "confirmation_readback");
  const ack = unique(readbacks, "unbound_readback");
  need(
    ack.session_id === voiceSessionId &&
      ack.confirmation_id === armed.confirmation &&
      success({ status_code: ack.statusCode }) &&
      str(ack.requestIdHash) &&
      JSON.stringify(ack.data) === JSON.stringify(armed.ack.data) &&
      armed.ack.session_id === ack.session_id &&
      armed.ack.confirmation_id === ack.confirmation_id,
    "unbound_readback",
  );
  const toolExchanges = exchanges.filter((e) => e.kind === "tool_execution");
  // A cancelled call is not resurrected by a later API result; the projection
  // does not emit cancellation, so inspect the actual inbound wire as well.
  need(
    grouped.every(
      (g) =>
        !g.frames.received.some(
          (f) =>
            f.toolCallCancellation?.ids?.length ||
            f.serverContent?.interrupted === true ||
            f.goAway,
        ),
    ),
    "cancelled_native_call",
  );
  need(
    calls.length > 0 &&
      calls.length === results.length &&
      calls.length === toolExchanges.length &&
      exchanges.length === toolExchanges.length + 1 &&
      calls.length === api?.executions?.length &&
      calls.length === api?.requests?.length &&
      grouped.reduce(
        (n, g) =>
          n +
          g.frames.received.flatMap((f) => f.toolCall?.functionCalls ?? [])
            .length,
        0,
      ) === calls.length &&
      grouped.reduce(
        (n, g) =>
          n +
          g.frames.sent.flatMap((f) => f.toolResponse?.functionResponses ?? [])
            .length,
        0,
      ) === results.length &&
      new Set(exchanges.map((e) => e.requestIdHash)).size === exchanges.length,
    "unmatched_execution",
  );
  const keys = new Set();
  const linked = calls.map((call) => {
    const g = unique(
      grouped.filter((x) => x.id === call.connection_sha256),
      "foreign_native_record",
    );
    const raw = g.frames.received
      .flatMap((x) => x.toolCall?.functionCalls ?? [])
      .filter((x) => hash(x.id) === call.call_id_sha256);
    const item = unique(raw, "wire_call_unproven");
    const key = `${g.id}:${item.id}`;
    need(
      !keys.has(key) &&
        call.tool_name === item.name &&
        g.session.tool_names?.includes(item.name) &&
        g.session.after_sequence < call.sequence,
      "ambiguous_call",
    );
    keys.add(key);
    const output = unique(
      results.filter(
        (r) =>
          r.connection_sha256 === g.id &&
          r.call_id_sha256 === call.call_id_sha256,
      ),
      "missing_wire_result",
    );
    const sent = unique(
      g.frames.sent
        .flatMap((x) => x.toolResponse?.functionResponses ?? [])
        .filter((x) => x.id === item.id),
      "missing_wire_result",
    );
    need(
      output.sequence > call.sequence &&
        output.tool_name === item.name &&
        output.provider_turn_sha256 === call.provider_turn_sha256 &&
        sent.name === item.name &&
        output.output_sha256 === hash(JSON.stringify(sent.response)),
      "changed_wire_result",
    );
    const exchange = unique(
      toolExchanges.filter((x) => {
        const id = x.context?.providerCallId;
        return g === judge
          ? id === `confirmation_${armed.requestId}`
          : typeof id === "string" &&
              /^\d+:.+$/u.test(id) &&
              hash(id.slice(id.indexOf(":") + 1)) === call.call_id_sha256;
      }),
      "unmatched_api_request",
    );
    const ctx = exchange.context;
    need(
      exchange.kind === "tool_execution" &&
        exchange.name === item.name &&
        exchange.session_id === voiceSessionId &&
        ctx.voiceSessionId === voiceSessionId &&
        ctx.executionRef === `exec_${ctx.providerCallId}` &&
        exchange.data?.tool === item.name &&
        exchange.data.correlation_ref === ctx.executionRef &&
        // needs_input is an allowed intermediate; this is not an ok assertion.
        ["ok", "needs_input", "rejected", "pending"].includes(
          exchange.data.outcome,
        ) &&
        JSON.stringify(
          g === main ? mainResult(exchange.data) : exchange.data,
        ) === JSON.stringify(sent.response),
      "foreign_api_result",
    );
    const exec = unique(
      api.executions.filter(
        (x) => x.call_id_sha256 === hash(ctx.providerCallId),
      ),
      "unmatched_execution",
    );
    need(
      exec.kind === "tool_execution" &&
        success(exec) &&
        exec.tool_name === item.name &&
        exec.session_sha256 === hash(voiceSessionId) &&
        exec.generation === ctx.providerConnectionGeneration &&
        exec.status_code === exchange.statusCode &&
        exec.outcome === exchange.data.outcome &&
        (exec.error_code ?? null) === (exchange.data.error_code ?? null) &&
        api.requests.some(
          (ms) => Number.isSafeInteger(ms) && ms <= exec.atMs,
        ) &&
        str(exchange.requestIdHash),
      "unmatched_execution",
    );
    if (g === judge) {
      const u = ctx.confirmationUtterance;
      need(
        item.name === "respond_to_confirmation" &&
          ctx.providerCallId === `confirmation_${armed.requestId}` &&
          ctx.providerConnectionGeneration === main.own[0].sequence &&
          str(ctx.providerResponseId) &&
          ctx.providerCallId === judgment.providerCallId &&
          judgment.providerItemId === `1:${item.id}` &&
          Array.isArray(ctx.sourceUtteranceRefs) &&
          (judgment.decision === "confirm"
            ? ctx.sourceUtteranceRefs.length === 1 &&
              ctx.sourceUtteranceRefs[0] === armed.sourceUtteranceRef
            : ctx.sourceUtteranceRefs.length >= 1 &&
              ctx.sourceUtteranceRefs.length <= 8 &&
              new Set(ctx.sourceUtteranceRefs).size ===
                ctx.sourceUtteranceRefs.length &&
              ctx.sourceUtteranceRefs.includes(armed.sourceUtteranceRef)) &&
          (judgment.decision === "confirm"
            ? ctx.providerResponseId === judgment.providerResponseId &&
              u?.providerResponseId === ctx.providerResponseId &&
              u.providerCallId === ctx.providerCallId &&
              u.requestId === armed.requestId &&
              u.providerItemId === judgment.providerItemId &&
              u.confirmationId === armed.confirmation &&
              u.callerLegId === voiceSessionId &&
              u.echoFiltered === true &&
              u.sourceUtteranceRef === armed.sourceUtteranceRef &&
              u.playbackGeneration === armed.generation &&
              u.startedAfterPlaybackSeq === armed.sequence
            : !u && ctx.providerResponseId === `resp_${ctx.providerCallId}`) &&
          item.args?.proposal_ref === armed.proposalRef &&
          item.args.decision === judgment.decision &&
          exchange.decision === judgment.decision &&
          exchange.data.outcome === "ok",
        "unbound_judgment_call",
      );
    } else {
      need(
        ctx.providerConnectionGeneration === 1 &&
          ctx.providerCallId.startsWith("1:") &&
          !ctx.confirmationUtterance,
        "main_call_unbound",
      );
    }
    return {
      role: g === judge ? "judge" : "main",
      call: call.call_id_sha256,
      connection: g.id,
      output: output.output_sha256,
      outcome: exchange.data.outcome,
    };
  });
  need(
    linked.filter((x) => x.role === "judge").length === 1 &&
      results.every((r) =>
        calls.some(
          (c) =>
            c.connection_sha256 === r.connection_sha256 &&
            c.call_id_sha256 === r.call_id_sha256,
        ),
      ),
    "unmatched_wire_result",
  );
  return Object.freeze({
    liveAuthorized: false,
    selection: "native_frames_joined_not_model_proven",
    connections: grouped.map((g) => ({
      role: g === judge ? "judge" : "main",
      sha256: g.id,
    })),
    calls: linked,
  });
}
