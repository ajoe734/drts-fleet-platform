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

const TIMING_MODE_MISMATCH_CLARIFICATION_ACTION =
  "請先向來電者確認是要現在出發，還是預約指定日期與時間，確認後再重新呼叫 prepare_booking。";
const TIMING_MODE_MISMATCH_ESCALATION_ACTION =
  "同一通已澄清三次仍未確認出發時間，請來電者說出確切日期與時間，或提供轉接真人客服；仍不得以 on_demand 呼叫 prepare_booking。";
const TIMING_MODE_MISMATCH_ERROR_MESSAGE =
  "Caller mentioned a reservation or future time clue, which requires clarification before timing.mode=on_demand. Do not create an on-demand proposal and do not retry prepare_booking with on_demand before the caller explicitly confirms they want a car right now. Ask the caller once whether they want a car right now or a scheduled reservation at a specific date and time.";
const TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE =
  "Caller timing has been clarified three times without an explicit request to depart right now. Do not call prepare_booking with timing.mode=on_demand. Ask the caller to state a specific date and time, or offer to transfer to a human agent (request_handoff).";
const LOCAL_TIMING_RESP_KEYS = new Set([
  "tool",
  "outcome",
  "error_message",
  "retryable",
  "suggested_next_actions",
  "data",
  "correlation_ref",
]);
const LOCAL_TIMING_DATA_KEYS_NO_TRANSCRIPT = new Set([
  "clarification_required",
  "reason",
  "requested_mode",
  "clarification_count",
  "escalation_recommended",
  "action_required",
]);
const LOCAL_TIMING_DATA_KEYS_WITH_TRANSCRIPT = new Set([
  ...LOCAL_TIMING_DATA_KEYS_NO_TRANSCRIPT,
  "expected_mode",
]);
const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const hasExactKeys = (obj, allowed) => {
  const keys = Object.keys(obj);
  return keys.length === allowed.size && keys.every((k) => allowed.has(k));
};

function isVerifiedLocalTimingInterception({
  g,
  main,
  mainHasInputTranscription,
  call,
  item,
  sent,
  prevLocalTimingSeq,
  prevLocalTimingCount,
}) {
  if (g !== main || main.own[0]?.sequence !== 1) return false;
  if (item.name !== "prepare_booking" || sent.name !== "prepare_booking")
    return false;
  if (
    item.args !== undefined &&
    !(
      isPlainObject(item.args) &&
      isPlainObject(item.args.timing) &&
      item.args.timing.mode === "on_demand"
    )
  ) {
    return false;
  }
  if (!(call.sequence > prevLocalTimingSeq)) return false;
  const resp = sent.response;
  if (!isPlainObject(resp) || !hasExactKeys(resp, LOCAL_TIMING_RESP_KEYS))
    return false;
  if (
    resp.tool !== "prepare_booking" ||
    resp.outcome !== "needs_input" ||
    resp.retryable !== true ||
    resp.correlation_ref !== `1:${item.id}`
  ) {
    return false;
  }
  const data = resp.data;
  if (
    !isPlainObject(data) ||
    !hasExactKeys(
      data,
      mainHasInputTranscription
        ? LOCAL_TIMING_DATA_KEYS_WITH_TRANSCRIPT
        : LOCAL_TIMING_DATA_KEYS_NO_TRANSCRIPT,
    )
  ) {
    return false;
  }
  if (mainHasInputTranscription && data.expected_mode !== "scheduled")
    return false;
  if (
    data.clarification_required !== true ||
    data.reason !== "timing_mode_mismatch" ||
    data.requested_mode !== "on_demand"
  ) {
    return false;
  }
  const count = data.clarification_count;
  if (!Number.isSafeInteger(count) || count < 1) return false;
  if (
    prevLocalTimingCount === 0
      ? count !== 1
      : count !== prevLocalTimingCount && count !== prevLocalTimingCount + 1
  ) {
    return false;
  }
  const escalated = count >= 3;
  if (data.escalation_recommended !== escalated) return false;
  if (
    resp.error_message !==
    (escalated
      ? TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE
      : TIMING_MODE_MISMATCH_ERROR_MESSAGE)
  ) {
    return false;
  }
  if (
    data.action_required !==
    (escalated
      ? TIMING_MODE_MISMATCH_ESCALATION_ACTION
      : TIMING_MODE_MISMATCH_CLARIFICATION_ACTION)
  ) {
    return false;
  }
  if (!Array.isArray(resp.suggested_next_actions)) return false;
  if (escalated) {
    return (
      resp.suggested_next_actions.length === 2 &&
      resp.suggested_next_actions[0] === "prepare_booking" &&
      resp.suggested_next_actions[1] === "request_handoff"
    );
  }
  return (
    resp.suggested_next_actions.length === 1 &&
    resp.suggested_next_actions[0] === "prepare_booking"
  );
}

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
  const mainSetup =
    main.frames.sent[0]?.setup ?? main.frames.sent.find((x) => x.setup)?.setup;
  const mainHasInputTranscription = Boolean(mainSetup?.inputAudioTranscription);
  need(
    calls.length > 0 &&
      calls.length === results.length &&
      toolExchanges.length > 0 &&
      toolExchanges.length <= calls.length &&
      exchanges.length === toolExchanges.length + 1 &&
      toolExchanges.length === api?.executions?.length &&
      toolExchanges.length === api?.requests?.length &&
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
  let localInterceptionCount = 0;
  let prevLocalTimingSeq = 0;
  let prevLocalTimingCount = 0;
  const matchedExchangeHashes = new Set();
  const matchedExecs = new Set();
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
    if (
      isVerifiedLocalTimingInterception({
        g,
        main,
        mainHasInputTranscription,
        call,
        item,
        sent,
        prevLocalTimingSeq,
        prevLocalTimingCount,
      })
    ) {
      const hasMatchingExchange = toolExchanges.some((x) => {
        const id = x.context?.providerCallId;
        return (
          typeof id === "string" &&
          /^\d+:.+$/u.test(id) &&
          hash(id.slice(id.indexOf(":") + 1)) === call.call_id_sha256
        );
      });
      const hasMatchingExec = api.executions.some(
        (x) =>
          x.call_id_sha256 === hash(`1:${item.id}`) ||
          x.call_id_sha256 === call.call_id_sha256,
      );
      need(!hasMatchingExchange && !hasMatchingExec, "unmatched_execution");
      localInterceptionCount += 1;
      prevLocalTimingSeq = call.sequence;
      prevLocalTimingCount = sent.response.data.clarification_count;
      return {
        role: "main",
        call: call.call_id_sha256,
        connection: g.id,
        output: output.output_sha256,
        outcome: "needs_input",
      };
    }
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
    need(
      !matchedExchangeHashes.has(exchange.requestIdHash),
      "unmatched_api_request",
    );
    matchedExchangeHashes.add(exchange.requestIdHash);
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
    need(!matchedExecs.has(exec), "unmatched_execution");
    matchedExecs.add(exec);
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
  const apiCallCount = calls.length - localInterceptionCount;
  need(
    apiCallCount === toolExchanges.length &&
      apiCallCount === api.executions.length &&
      apiCallCount === api.requests.length &&
      matchedExchangeHashes.size === toolExchanges.length &&
      matchedExecs.size === api.executions.length,
    "unmatched_execution",
  );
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
