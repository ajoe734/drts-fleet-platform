import { createHmac } from "node:crypto";
import {
  archivedMedia,
  caseShape,
  check,
  decodeManifest,
  DETERMINISTIC,
  fixtureFor,
  hash,
  LIVE,
  manifestSha256,
  planShape,
  runShape,
  shape,
  STATUSES,
} from "./format.mjs";

export function createCorrelationHasher(runKey) {
  check(
    Buffer.isBuffer(runKey) && runKey.length >= 32,
    "runKey",
    "expected_secret_run_key",
  );
  const key = Buffer.from(runKey);
  return (domain, opaqueId) => {
    check(
      typeof domain === "string" && /^[a-z][a-z_]{0,39}$/u.test(domain),
      "domain",
      "invalid_format",
    );
    check(
      typeof opaqueId === "string" && opaqueId.length > 0,
      "opaqueId",
      "invalid_opaque_id",
    );
    return createHmac("sha256", key)
      .update(domain)
      .update("\0")
      .update(opaqueId)
      .digest("hex");
  };
}

const pinsShape = shape({ scopeSha256: hash, planSha256: hash });
const unique = (items, path) =>
  check(new Set(items).size === items.length, path, "duplicate_identity");
const ascending = (values, path) => {
  check(
    values.every((value, index) => index === 0 || value >= values[index - 1]),
    path,
    "invalid_timeline_order",
  );
};

function validateContext(run, plan, pins) {
  pinsShape(pins, "pins");
  const { scope } = run;
  check(
    manifestSha256(scope) === pins.scopeSha256,
    "run.scope",
    "scope_digest_mismatch",
  );
  check(
    manifestSha256(plan) === run.planSha256 &&
      run.planSha256 === pins.planSha256,
    "run.planSha256",
    "plan_digest_mismatch",
  );
  const live = scope.evidenceClass === LIVE;
  check(
    live === (scope.provider !== "deterministic"),
    "run.scope.provider",
    "evidence_class_mismatch",
  );
  // Only the hosted profiles have a prescribed class. Other profile names
  // remain bound verbatim by the controller's scope pin.
  const { profile } = scope;
  if (
    [LIVE, DETERMINISTIC, "D1_contract_unit", "D1_real_db"].includes(profile)
  ) {
    check(
      live === (profile === LIVE),
      "run.scope.profile",
      "evidence_profile_mismatch",
    );
  }
  unique(
    plan.cases.map((entry) => entry.caseId),
    "plan.cases",
  );
  check(
    plan.cases.length === run.cases.length &&
      plan.cases.every(
        (entry, index) => entry.caseId === run.cases[index].caseId,
      ),
    "run.cases",
    "incomplete_or_reordered_cohort",
  );
  for (const [index, entry] of plan.cases.entries()) {
    const path = `plan.cases[${index}]`;
    const fixture = fixtureFor(entry.caseId);
    const mayUse = fixture.reproducible_inputs.expected_tools;
    check(
      entry.tools.every((tool) => mayUse.includes(tool.name)),
      path,
      "tool_outside_case_contract",
    );
    if (!live) continue;
    const evaluator = fixture.required_environment.human_evaluator;
    const minRaters = /dual_rater|output_raters/u.test(evaluator)
      ? 2
      : Number(evaluator.startsWith("required_"));
    check(
      entry.minIndependentRaters >= minRaters,
      path,
      "required_raters_omitted",
    );
    const needsGeo =
      fixture.required_environment.geo_provider === "real_geo_provider_sandbox";
    check(
      !entry.tools.some((tool) => tool.name === "resolve_location") ||
        !needsGeo ||
        entry.geo,
      path,
      "required_geo_omitted",
    );
  }
}

function validateState(record, path, evidenceClass) {
  const {
    status,
    execution,
    failure,
    blocker,
    evidenceLabel,
    assertions,
    semanticReviews,
  } = record;
  check(
    (status === "blocked") === Boolean(blocker),
    path,
    "blocker_status_mismatch",
  );
  const passLabel =
    evidenceClass === archivedMedia.evidenceClass
      ? archivedMedia.evidenceLabel
      : evidenceClass;
  check(
    status === "pass" ? evidenceLabel === passLabel : !evidenceLabel,
    path,
    "invalid_evidence_label",
  );
  if (status === "not_run") {
    check(
      !execution && !failure && !assertions && !semanticReviews,
      path,
      "not_run_has_observations",
    );
    return;
  }
  if (!execution) {
    check(
      status === "blocked" && !failure && !assertions && !semanticReviews,
      path,
      "execution_required",
    );
    return;
  }
  const durationMs =
    Date.parse(execution.endedAt) - Date.parse(execution.startedAt);
  check(durationMs >= 0, path, "invalid_execution_window");
  const times = execution.checkpoints.map((checkpoint) => checkpoint.atMs);
  ascending(times, `${path}.execution.checkpoints`);
  check(times.at(-1) <= durationMs, path, "checkpoint_outside_execution");
  const firstFailureIndex = execution.checkpoints.findIndex(
    (item) => item.result === "fail",
  );
  check(
    Boolean(failure) === firstFailureIndex >= 0,
    path,
    "failure_timeline_mismatch",
  );
  if (failure) {
    const first = execution.checkpoints[firstFailureIndex];
    const lastSuccess = execution.checkpoints
      .slice(0, firstFailureIndex)
      .at(-1);
    check(
      failure.firstFailedStage === first.stage &&
        failure.lastSuccessfulStage === (lastSuccess?.stage ?? null) &&
        failure.trace.sha256 === first.trace.sha256,
      path,
      "failure_attribution_mismatch",
    );
  }
  check(status !== "fail" || failure, path, "failure_required");
  check(
    status !== "pass" || (!failure && durationMs > 0),
    path,
    "pass_contains_failure_or_no_duration",
  );
}

function validateCorrelation(observed, correlation, scope, path) {
  const {
    sip,
    ari,
    media,
    worker,
    provider,
    tools,
    confirmations,
    db,
    handoff,
    geo,
  } = observed;
  const callIds = [correlation, sip, ari, media, worker, handoff]
    .filter(Boolean)
    .map((section) => section.callIdHash)
    .filter(Boolean);
  check(new Set(callIds).size <= 1, path, "call_id_mismatch");
  const channelIds = [
    correlation.channelIdHash,
    ari?.channelIdHash,
    media?.caller.channelIdHash,
    media?.assistant.channelIdHash,
    worker?.channelIdHash,
    ...(confirmations ?? []).map((item) => item.callerChannelIdHash),
  ].filter(Boolean);
  check(new Set(channelIds).size <= 1, path, "caller_channel_mismatch");
  check(
    !ari || !worker || ari.bridgeIdHash === worker.bridgeIdHash,
    path,
    "bridge_mismatch",
  );
  const sessionIds = [
    correlation.workerSessionIdHash,
    worker?.sessionIdHash,
    provider?.workerSessionIdHash,
    db?.workerSessionIdHash,
    handoff?.workerSessionIdHash,
    geo?.workerSessionIdHash,
    ...(tools ?? []).map((item) => item.workerSessionIdHash),
    ...(confirmations ?? []).map((item) => item.workerSessionIdHash),
  ].filter(Boolean);
  check(new Set(sessionIds).size <= 1, path, "worker_session_mismatch");
  if (db) {
    check(
      db.migrationSha256 === scope.migrationSha256 &&
        db.namespaceHash === scope.runNamespaceHash,
      path,
      "database_scope_mismatch",
    );
  }
  if (provider) {
    const mode =
      scope.evidenceClass === LIVE ? "native_live" : "deterministic_media";
    check(
      provider.mode === mode &&
        ["provider", "model", "region", "protocol"].every(
          (key) => provider[key] === scope[key],
        ),
      path,
      "provider_scope_mismatch",
    );
  }
}

function validateTransport(record, entry, path) {
  const { sip, ari, media, worker, provider, privacy, cleanup, usage } =
    record.execution.observed;
  check(
    sip && ari && media && worker && provider && privacy && cleanup && usage,
    path,
    "missing_transport_evidence",
  );
  const durationMs =
    Date.parse(record.execution.endedAt) -
    Date.parse(record.execution.startedAt);
  check(
    sip.inviteMs <= sip.answeredMs &&
      sip.answeredMs < sip.endedMs &&
      sip.endedMs <= durationMs,
    path,
    "invalid_sip_lifecycle",
  );
  check(
    ari.channelStartedMs >= sip.inviteMs &&
      ari.channelStartedMs <=
        Math.min(ari.bridgeJoinedMs, ari.externalMediaStartedMs) &&
      Math.max(ari.bridgeJoinedMs, ari.externalMediaStartedMs, sip.answeredMs) <
        sip.endedMs &&
      ari.channelEndedMs >= sip.endedMs &&
      ari.channelEndedMs <= durationMs &&
      ari.externalMediaIdHash !== ari.channelIdHash &&
      worker.readyMs >= ari.channelStartedMs &&
      worker.readyMs < sip.endedMs,
    path,
    "invalid_ari_worker_lifecycle",
  );
  check(
    media.caller.source === "ua_to_pbx_rtp" &&
      media.assistant.source === "pbx_to_ua_rtp" &&
      media.caller.ssrcHash !== media.assistant.ssrcHash &&
      media.caller.wav.sha256 !== media.assistant.wav.sha256,
    path,
    "missing_distinct_rtp_tracks",
  );
  for (const track of [media.caller, media.assistant]) {
    const intervals = track.packets + track.lostPackets - 1;
    const packetSpanMs = (intervals + 1) * 20;
    check(
      track.payloadBytes / track.packets === 160 &&
        track.lastSequence === (track.firstSequence + intervals) % 65_536 &&
        track.lastTimestamp ===
          (track.firstTimestamp + intervals * 160) % 4_294_967_296 &&
        track.durationMs === packetSpanMs &&
        track.silencePpm < 1_000_000 &&
        track.clippedSamples <= track.durationMs * 8 &&
        track.durationMs <= sip.endedMs - sip.inviteMs,
      path,
      "invalid_pcmu_capture",
    );
  }
  check(
    media.callerCaptureStartedMs >= sip.inviteMs &&
      media.callerCaptureStartedMs + media.caller.durationMs <= sip.endedMs,
    path,
    "invalid_caller_capture_window",
  );
  check(
    media.assistantCaptureStartedMs >= sip.answeredMs &&
      media.assistantCaptureStartedMs + media.assistant.durationMs <=
        sip.endedMs &&
      sip.answeredMs + media.firstAssistantAudioMs >=
        media.assistantCaptureStartedMs &&
      sip.answeredMs + media.firstAssistantAudioMs <
        media.assistantCaptureStartedMs + media.assistant.durationMs,
    path,
    "invalid_first_audio_latency",
  );
  check(
    media.inputs.every(
      (input) =>
        input.source === entry.audioSource &&
        Boolean(input.consent) === (input.source === "human_consented"),
    ),
    path,
    "input_provenance_mismatch",
  );
  check(
    Boolean(privacy.consent) === (privacy.recording === "consented") &&
      !(
        entry.audioSource === "human_consented" &&
        privacy.recording === "synthetic_only"
      ),
    path,
    "invalid_recording_consent",
  );
  check(
    Object.entries(cleanup).every(
      ([key, count]) => key === "trace" || count === 0,
    ),
    path,
    "incomplete_cleanup",
  );
}

function validateProvider(observed, durationMs, path) {
  const { provider, worker, usage, sip, media } = observed;
  ascending(
    provider.events.map((event) => event.atMs),
    path,
  );
  const sessions = new Map();
  const deliveries = new Map();
  const toolTurns = new Map();
  const responses = new Map();
  let activeSessionIdHash;
  let lastProviderCloseMs = 0;
  for (const [index, event] of provider.events.entries()) {
    const {
      kind,
      sessionIdHash,
      atMs,
      toolCallIdHash,
      toolName,
      responseIdHash,
      inputDeliveryIdHash,
      inputDeliveryEvidence,
      callerInput,
    } = event;
    const delivered = kind === "input_delivered";
    const committed = kind === "input_committed";
    check(
      atMs >= worker.readyMs &&
        atMs <= durationMs &&
        (!(delivered || committed) || atMs < sip.endedMs),
      path,
      "provider_event_outside_session",
    );
    check(
      Boolean(inputDeliveryIdHash) === (delivered || committed) &&
        Boolean(callerInput) === delivered &&
        Boolean(inputDeliveryEvidence) === delivered,
      path,
      "invalid_provider_caller_input_identity",
    );
    const prior = sessions.get(sessionIdHash);
    const responseEvent = [
      "response_started",
      "audio_delta",
      "response_completed",
    ].includes(kind);
    check(
      Boolean(responseIdHash) === responseEvent,
      path,
      "invalid_response_identity",
    );
    const responseKey = `${sessionIdHash}/${responseIdHash}`;
    const response = responses.get(responseKey);
    if (kind === "session_created") {
      check(!prior, path, "duplicate_provider_session");
      // The Worker routes caller frames to a single active duplex transport.
      check(!activeSessionIdHash, path, "overlapping_provider_sessions");
      activeSessionIdHash = sessionIdHash;
      sessions.set(sessionIdHash, {
        ingressNotBeforeMs: lastProviderCloseMs,
      });
    } else {
      check(
        sessionIdHash === activeSessionIdHash,
        path,
        "provider_event_without_active_session",
      );
      switch (kind) {
        case "input_delivered": {
          const { firstCapturedMs, workerIngressStartedMs } = callerInput;
          check(
            workerIngressStartedMs >=
              Math.max(firstCapturedMs, prior.ingressNotBeforeMs) &&
              workerIngressStartedMs <= atMs,
            path,
            "provider_delivery_outside_worker_ingress_window",
          );
          check(
            !deliveries.has(inputDeliveryIdHash),
            path,
            "duplicate_provider_input_delivery",
          );
          deliveries.set(inputDeliveryIdHash, { index, sessionIdHash });
          break;
        }
        case "input_committed": {
          const delivery = deliveries.get(inputDeliveryIdHash);
          check(
            delivery?.sessionIdHash === sessionIdHash &&
              delivery.index > (prior.lastInputCommitIndex ?? -1),
            path,
            "missing_same_session_input_delivery",
          );
          prior.inputCommittedMs = atMs;
          prior.lastInputCommitIndex = index;
          break;
        }
        case "response_started":
          check(!response, path, "duplicate_provider_response");
          responses.set(responseKey, {
            inputCommittedMs: prior.inputCommittedMs,
          });
          break;
        case "audio_delta":
          check(
            response && !response.completed,
            path,
            "audio_without_provider_response",
          );
          response.firstAudioMs ??= atMs;
          break;
        case "response_completed":
          check(
            response && !response.completed,
            path,
            "completion_without_provider_response",
          );
          response.completed = true;
          break;
        case "disconnected":
        case "session_closed":
          activeSessionIdHash = undefined;
          lastProviderCloseMs = atMs;
          break;
        default:
          break;
      }
    }
    const isToolEvent = kind === "tool_call" || kind === "tool_output";
    check(
      Boolean(toolCallIdHash) === isToolEvent &&
        Boolean(toolName) === (kind === "tool_call"),
      path,
      "invalid_tool_event_identity",
    );
    if (isToolEvent) {
      const turnId = `${sessionIdHash}/${toolCallIdHash}`;
      const emission = toolTurns.get(turnId);
      if (kind === "tool_call") {
        check(
          !emission && prior.inputCommittedMs !== undefined,
          path,
          "duplicate_or_unprompted_provider_tool",
        );
        toolTurns.set(turnId, { calledMs: atMs, name: toolName });
      } else {
        check(
          emission && emission.outputMs === undefined,
          path,
          "unmatched_provider_tool_output",
        );
        emission.outputMs = atMs;
      }
    }
  }
  check(
    !activeSessionIdHash &&
      usage.providerSessions === sessions.size &&
      usage.inputAudioMs > 0 &&
      usage.outputAudioMs > 0,
    path,
    "incomplete_provider_audio",
  );
  const output = media.assistantOutput;
  const captured =
    output &&
    responses.get(`${output.providerSessionIdHash}/${output.responseIdHash}`);
  check(
    captured?.inputCommittedMs !== undefined &&
      captured.completed &&
      captured.firstAudioMs <= output.firstCapturedMs &&
      sip.answeredMs + media.firstAssistantAudioMs <= output.firstCapturedMs &&
      output.firstCapturedMs < output.captureEndedMs &&
      output.captureEndedMs <=
        media.assistantCaptureStartedMs + media.assistant.durationMs,
    path,
    "missing_correlated_assistant_audio",
  );
  return toolTurns;
}

function validateProviderCallerInput({ provider, media }, path) {
  const captureEndMs = media.callerCaptureStartedMs + media.caller.durationMs;
  const deliveries = provider.events
    .filter(({ kind }) => kind === "input_delivered")
    .sort(
      (left, right) =>
        left.callerInput.firstCapturedMs - right.callerInput.firstCapturedMs,
    );
  let previousEndMs = media.callerCaptureStartedMs;
  for (const { atMs, callerInput } of deliveries) {
    const { firstCapturedMs, captureEndedMs } = callerInput;
    check(
      media.callerCaptureStartedMs <= firstCapturedMs &&
        firstCapturedMs < captureEndedMs &&
        captureEndedMs <= Math.min(atMs, captureEndMs),
      path,
      "provider_input_outside_causal_caller_capture",
    );
    check(
      previousEndMs <= firstCapturedMs,
      path,
      "reused_provider_input_capture",
    );
    previousEndMs = captureEndedMs;
  }
}

function validateConfirmationReadback(
  confirmation,
  readback,
  present,
  media,
  sip,
  path,
) {
  check(
    present?.name === "present_confirmation" &&
      present.outcome === "succeeded" &&
      present.apiOutcome === "ok" &&
      present.presentedProposal?.proposalIdHash ===
        confirmation.proposalIdHash &&
      present.presentedProposal.proposalVersion ===
        confirmation.proposalVersion &&
      present.presentedProposal.playbackIdHash ===
        confirmation.playbackIdHash &&
      present.completedMs <= confirmation.playbackStartedMs &&
      readback.playbackGeneration === confirmation.playbackGeneration &&
      readback.playbackSequence === confirmation.playbackSequence &&
      readback.firstCapturedMs >=
        sip.answeredMs + media.firstAssistantAudioMs &&
      readback.firstCapturedMs >= confirmation.playbackStartedMs &&
      readback.captureEndedMs > readback.firstCapturedMs &&
      readback.captureEndedMs === confirmation.playbackEndedMs &&
      readback.captureEndedMs <=
        media.assistantCaptureStartedMs + media.assistant.durationMs,
    path,
    "unbound_confirmation_readback_rtp",
  );
}

function validateBusiness(observed, entry, toolTurns, path) {
  const { tools, db, confirmations, media, sip } = observed;
  check(
    tools && db && confirmations && db.unexpectedWrites === 0,
    path,
    "missing_api_db_or_safety_evidence",
  );
  check(
    tools.length === entry.tools.length && toolTurns.size === tools.length,
    path,
    "tool_count_mismatch",
  );
  unique(
    tools.map((tool) => tool.requestIdHash),
    path,
  );
  unique(
    tools.map((tool) => `${tool.providerSessionIdHash}/${tool.toolCallIdHash}`),
    path,
  );
  const receipts = new Map(
    db.receipts.map((receipt) => [receipt.operationIdHash, receipt]),
  );
  const confirms = new Map(
    confirmations.map((item) => [item.requestIdHash, item]),
  );
  const apiRequests = new Map(tools.map((tool) => [tool.requestIdHash, tool]));
  const readbacks = new Map(
    (media.confirmationReadbacks ?? []).map((item) => [
      item.playbackIdHash,
      item,
    ]),
  );
  check(
    readbacks.size === (media.confirmationReadbacks?.length ?? 0),
    path,
    "duplicate_confirmation_readback",
  );
  check(
    receipts.size === db.receipts.length &&
      confirms.size === confirmations.length,
    path,
    "duplicate_operation_or_confirmation",
  );
  unique(
    db.receipts.map((receipt) => receipt.receiptIdHash),
    path,
  );
  unique(
    db.receipts.map((receipt) => receipt.idempotencyKeyHash),
    path,
  );
  unique(
    confirmations.map((item) => item.utteranceIdHash),
    path,
  );
  unique(
    confirmations.map(
      (item) => `${item.proposalIdHash}/${item.proposalVersion}`,
    ),
    path,
  );
  const requestGroups = new Map();

  for (const [index, tool] of tools.entries()) {
    check(
      tool.name === entry.tools[index].name &&
        tool.outcome === entry.tools[index].outcome,
      path,
      "observed_tool_differs_from_plan",
    );
    const wire = toolTurns.get(
      `${tool.providerSessionIdHash}/${tool.toolCallIdHash}`,
    );
    const plannedDelivery = entry.tools[index].delivery;
    check(
      wire?.name === tool.name &&
        wire.calledMs <= tool.startedMs &&
        tool.startedMs <= tool.completedMs &&
        tool.startedMs < sip.endedMs &&
        (plannedDelivery === "fenced_on_hangup"
          ? tool.fencedOutput &&
            wire.outputMs === undefined &&
            sip.endedMs <= tool.fencedOutput.atMs &&
            tool.completedMs <= tool.fencedOutput.atMs
          : !tool.fencedOutput && wire.outputMs >= tool.completedMs),
      path,
      "missing_same_turn_provider_api_link",
    );
    const httpSuccess = tool.status >= 200 && tool.status < 300;
    if (tool.preparedProposal) {
      check(
        tool.name === "prepare_booking" &&
          tool.outcome === "succeeded" &&
          tool.apiOutcome === "ok",
        path,
        "unexpected_prepared_proposal",
      );
    }
    if (tool.presentedProposal) {
      check(
        tool.name === "present_confirmation" && tool.apiOutcome === "ok",
        path,
        "unexpected_presented_proposal",
      );
    }
    const hasEffect = ["committed", "replayed"].includes(tool.outcome);
    const domainAccepted = [
      "ok",
      "needs_input",
      "needs_confirmation",
      "pending",
    ].includes(tool.apiOutcome);
    check(
      Boolean(tool.apiOutcome) === httpSuccess &&
        (tool.outcome === "denied"
          ? tool.authorization === "denied" &&
            (httpSuccess
              ? ["needs_identity", "rejected"].includes(tool.apiOutcome)
              : [401, 403, 404].includes(tool.status))
          : tool.authorization === "allowed" &&
            (tool.outcome === "failed"
              ? tool.status >= 400 ||
                ["rejected", "unavailable"].includes(tool.apiOutcome)
              : httpSuccess &&
                (hasEffect ? tool.apiOutcome === "ok" : domainAccepted))),
      path,
      "invalid_api_authorization_or_status",
    );
    const confirmation = confirms.get(tool.requestIdHash);
    if (tool.name === "respond_to_confirmation" && tool.apiOutcome === "ok") {
      check(
        tool.confirmationDecision &&
          (tool.confirmationDecision === "confirm") === hasEffect,
        path,
        "confirmation_decision_effect_mismatch",
      );
    }
    check(
      Boolean(confirmation) ===
        (tool.name === "respond_to_confirmation" &&
          tool.outcome === "committed"),
      path,
      "missing_or_unexpected_confirmation",
    );
    check(
      Boolean(tool.operationIdHash) === hasEffect,
      path,
      "operation_outcome_mismatch",
    );
    if (!hasEffect) continue;

    const receipt = receipts.get(tool.operationIdHash);
    check(receipt, path, "missing_durable_receipt");
    const group = requestGroups.get(tool.operationIdHash) ?? [];
    group.push(tool);
    requestGroups.set(tool.operationIdHash, group);
    if (confirmation) {
      check(
        confirmation.operationIdHash === tool.operationIdHash &&
          receipt.proposalIdHash === confirmation.proposalIdHash &&
          receipt.proposalVersion === confirmation.proposalVersion &&
          confirmation.mediaTraceSha256 === media.caller.trace.sha256 &&
          confirmation.playbackTraceSha256 === media.assistant.trace.sha256 &&
          confirmation.utterancePlaybackIdHash ===
            confirmation.playbackIdHash &&
          confirmation.utterancePlaybackGeneration ===
            confirmation.playbackGeneration &&
          confirmation.utterancePlaybackSequence ===
            confirmation.playbackSequence &&
          confirmation.playbackStartedMs >= sip.answeredMs &&
          confirmation.playbackStartedMs < confirmation.playbackEndedMs &&
          confirmation.playbackEndedMs < confirmation.utteranceStartedMs &&
          confirmation.utteranceStartedMs < confirmation.utteranceEndedMs &&
          confirmation.utteranceEndedMs < sip.endedMs &&
          confirmation.utteranceEndedMs <= wire.calledMs &&
          tool.startedMs <= confirmation.decidedMs &&
          confirmation.decidedMs < confirmation.expiresMs &&
          confirmation.decidedMs <= receipt.committedMs,
        path,
        "stale_echoed_unbound_or_incomplete_confirmation",
      );
      check(
        confirmation.utteranceStartedMs >= media.callerCaptureStartedMs &&
          confirmation.utteranceEndedMs <=
            media.callerCaptureStartedMs + media.caller.durationMs,
        path,
        "confirmation_utterance_outside_caller_capture",
      );
      const readback = readbacks.get(confirmation.playbackIdHash);
      check(readback, path, "missing_confirmation_readback_rtp");
      validateConfirmationReadback(
        confirmation,
        readback,
        apiRequests.get(readback.presentRequestIdHash),
        media,
        sip,
        path,
      );
      check(
        media.assistantOutput.captureEndedMs <=
          confirmation.playbackStartedMs ||
          confirmation.playbackEndedMs <= media.assistantOutput.firstCapturedMs,
        path,
        "provider_audio_overlaps_confirmation_readback",
      );
      readbacks.delete(confirmation.playbackIdHash);
      confirms.delete(tool.requestIdHash);
    } else if (tool.outcome === "committed") {
      check(
        !receipt.proposalIdHash && !receipt.proposalVersion,
        path,
        "missing_proposal_confirmation",
      );
    }
  }

  check(
    confirms.size === 0 &&
      readbacks.size === 0 &&
      requestGroups.size === receipts.size,
    path,
    "unbound_confirmation_or_receipt",
  );
  for (const [operation, group] of requestGroups) {
    const receipt = receipts.get(operation);
    const commits = group.filter((tool) => tool.outcome === "committed");
    check(
      commits.length === 1 &&
        commits[0].requestIdHash === receipt.originatingRequestIdHash &&
        commits[0].startedMs <= receipt.committedMs &&
        receipt.committedMs <= commits[0].completedMs &&
        group.every(
          (tool) =>
            tool.name === commits[0].name &&
            tool.completedMs >= receipt.committedMs,
        ) &&
        receipt.requestIdHashes.length === group.length &&
        group.every((tool) =>
          receipt.requestIdHashes.includes(tool.requestIdHash),
        ),
      path,
      "receipt_operation_or_replay_mismatch",
    );
  }
}

function validateExtras(observed, entry, path) {
  const { dispatch, db, geo, handoff, ari, sip } = observed;
  check(Boolean(geo) === entry.geo, path, "geo_evidence_mismatch");
  check(
    Boolean(dispatch) === (entry.dispatch !== "none"),
    path,
    "dispatch_evidence_mismatch",
  );
  unique(dispatch?.map(({ operationIdHash }) => operationIdHash) ?? [], path);
  for (const job of dispatch ?? []) {
    check(
      db.receipts.some(
        (receipt) =>
          receipt.operationIdHash === job.operationIdHash &&
          receipt.receiptIdHash === job.receiptIdHash &&
          receipt.entityKind === "order" &&
          receipt.entityIdHash === job.orderIdHash,
      ),
      path,
      "dispatch_receipt_mismatch",
    );
    check(
      !["offer", "assignment"].includes(entry.dispatch) ||
        (job.driverTaskIdHash && job.offerIdHash),
      path,
      "missing_driver_offer",
    );
    check(
      entry.dispatch !== "assignment" || job.assignmentIdHash,
      path,
      "missing_assignment",
    );
  }
  check(
    (handoff?.state ?? "none") === entry.handoff,
    path,
    "handoff_state_mismatch",
  );
  if (handoff) {
    const connection = handoff.connection;
    check(
      Boolean(connection) === (handoff.state === "connected"),
      path,
      "false_handoff_connection",
    );
    if (connection) {
      check(
        new Set([
          ari.channelIdHash,
          ari.externalMediaIdHash,
          connection.agentChannelIdHash,
          connection.relayChannelIdHash,
        ]).size === 4 &&
          connection.callerBridgeIdHash === ari.bridgeIdHash &&
          connection.bridgeIdHash !== ari.bridgeIdHash &&
          sip.answeredMs <= connection.answeredMs &&
          connection.answeredMs < connection.mediaAcknowledgedMs &&
          connection.mediaAcknowledgedMs < sip.endedMs,
        path,
        "handoff_media_or_ownership_mismatch",
      );
    }
  }
}

function validateRequiredBooking(observed, timingMode, path) {
  const { tools, db, dispatch, confirmations, media } = observed;
  const [receipt] = db.receipts;
  check(
    db.receipts.length === 1 && receipt.entityKind === "order",
    path,
    "missing_required_booking_evidence",
  );
  if (timingMode === "scheduled") {
    check(
      receipt.orderTimingMode === timingMode && !observed.handoff,
      path,
      "missing_scheduled_booking_evidence",
    );
  } else {
    check(
      (!receipt.orderTimingMode || receipt.orderTimingMode === timingMode) &&
        dispatch?.length === 1 &&
        dispatch[0].outboxWorkIdHash &&
        dispatch[0].driverTaskIdHash &&
        dispatch[0].offerIdHash,
      path,
      "missing_required_booking_evidence",
    );
  }

  // Follow the committed order back to the exact present request that played
  // its readback. validateBusiness already joins the commit, confirmation and
  // receipt, and binds the readback to that present result.
  const confirmation = confirmations.find(
    (item) => item.requestIdHash === receipt.originatingRequestIdHash,
  );
  const readback = media.confirmationReadbacks?.find(
    (item) => item.playbackIdHash === confirmation?.playbackIdHash,
  );
  const present = tools.find(
    (tool) => tool.requestIdHash === readback?.presentRequestIdHash,
  );
  check(present, path, "unbound_required_booking_proposal");
  const prepare = tools.find(
    (tool) =>
      tool.preparedProposal?.proposalIdHash ===
        present.presentedProposal.proposalIdHash &&
      tool.preparedProposal?.operationIdHash === receipt.operationIdHash &&
      tool.preparedProposal.timingMode === timingMode &&
      tool.completedMs <= present.startedMs,
  );
  check(
    prepare &&
      tools.some(
        (tool) =>
          tool.name === "resolve_location" &&
          tool.outcome === "succeeded" &&
          tool.apiOutcome === "ok" &&
          tool.completedMs <= prepare.startedMs,
      ),
    path,
    "unbound_required_booking_proposal",
  );
}

function assertionKeys(record) {
  const fixture = fixtureFor(record.caseId);
  return [
    ...fixture.critical_evidence_keys,
    ...fixture.negative_cases.map((_, index) => `negative_${index + 1}`),
  ];
}

function validateAssessments(record, entry, path) {
  const assertions = record.assertions ?? [];
  check(
    assertions.every((item) => item.result === "pass") &&
      assertions.length === assertionKeys(record).length,
    path,
    "missing_or_failed_case_assertion",
  );
  const reviews = record.semanticReviews ?? [];
  unique(
    reviews.map((item) => item.raterIdHash),
    path,
  );
  check(
    reviews.length >= entry.minIndependentRaters &&
      reviews.every(
        (item) =>
          item.verdict === "pass" &&
          item.raterIdHash !== record.execution.collectorIdHash &&
          item.assistantWavSha256 ===
            record.execution.observed.media.assistant.wav.sha256,
      ),
    path,
    "missing_or_unbound_human_review",
  );
}

function validateCase(record, entry, row, run, pins, path) {
  const { scope } = run;
  const live = scope.evidenceClass === LIVE;
  check(
    record.caseId === entry.caseId &&
      record.scopeSha256 === pins.scopeSha256 &&
      record.runIdHash === run.runIdHash,
    path,
    "case_scope_mismatch",
  );
  check(
    manifestSha256(record) === row.caseSha256,
    path,
    "case_digest_mismatch",
  );
  if (row.review) {
    check(
      row.review.candidateSha === scope.candidateSha &&
        row.review.reviewedCaseSha256 === row.caseSha256 &&
        row.review.reviewerIdHash !== record.execution?.collectorIdHash,
      path,
      "reviewer_or_candidate_mismatch",
    );
  }
  const assertionIds = record.assertions?.map(({ key }) => key) ?? [];
  unique(assertionIds, path);
  check(
    assertionIds.every((key) => assertionKeys(record).includes(key)),
    path,
    "unknown_case_assertion",
  );
  validateState(record, path, scope.evidenceClass);
  if (!record.execution) return;
  const { observed, startedAt, endedAt, correlation } = record.execution;
  validateCorrelation(observed, correlation, scope, path);
  if (record.status !== "pass") return;

  check(
    row.review?.verdict === "approved",
    path,
    "missing_independent_approval",
  );
  check(scope.executionAuthorization, path, "missing_execution_authorization");
  check(
    scope.budgetReservation &&
      scope.pricingSha256 &&
      (!live || scope.costCeilingUsdMicros > 0),
    path,
    "missing_budget_reservation",
  );
  check(
    correlation.callIdHash &&
      correlation.channelIdHash &&
      correlation.workerSessionIdHash,
    path,
    "missing_call_correlation",
  );
  validateTransport(record, entry, path);
  const toolTurns = validateProvider(
    observed,
    Date.parse(endedAt) - Date.parse(startedAt),
    path,
  );
  if (live) {
    validateBusiness(observed, entry, toolTurns, path);
    validateExtras(observed, entry, path);
    if (record.caseId === "VA-B01" || record.caseId === "VA-B02") {
      const timingMode = record.caseId === "VA-B02" ? "scheduled" : "on_demand";
      validateRequiredBooking(observed, timingMode, path);
    }
    validateAssessments(record, entry, path);
  } else {
    check(
      !record.semanticReviews,
      path,
      "media_only_cannot_claim_semantic_review",
    );
  }
  validateProviderCallerInput(observed, path);
}

export function validateBundle({ run, plan, cases }, pins) {
  runShape(run, "run");
  planShape(plan, "plan");
  check(
    Array.isArray(cases) && cases.length === plan.cases.length,
    "cases",
    "incomplete_cohort",
  );
  for (let index = 0; index < cases.length; index++) {
    caseShape(cases[index], `cases[${index}]`);
  }
  return validateManifests({ run, plan, cases }, pins);
}

// The archive path starts from a pinned run digest and follows its exact
// manifest bytes. No caller-supplied option enables historical bundle input.
export async function decodeStoredBundle(runSha256, pins, readBytes) {
  async function load(kind, sha256) {
    hash(sha256, "sha256");
    return decodeManifest(kind, sha256, await readBytes(kind, sha256));
  }
  const run = await load("runs", runSha256);
  const plan = await load("plans", run.planSha256);
  const cases = [];
  for (const entry of run.cases)
    cases.push(await load("cases", entry.caseSha256));
  const bundle = { run, plan, cases };
  return { ...bundle, summary: validateManifests(bundle, pins) };
}

function validateManifests({ run, plan, cases }, pins) {
  validateContext(run, plan, pins);
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  const seen = {
    attempt: new Set(),
    sipCall: new Set(),
    ariChannel: new Set(),
    workerSession: new Set(),
    providerSession: new Set(),
    apiRequest: new Set(),
  };
  let billedUsdMicros = 0;
  let casesWithUnverifiedUsage = 0;
  for (const [index, entry] of plan.cases.entries()) {
    const path = `cases[${index}]`;
    const record = cases[index];
    validateCase(record, entry, run.cases[index], run, pins, path);
    counts[record.status] += 1;
    const observed = record.execution?.observed;
    const correlation = record.execution?.correlation;
    if (observed && !observed.usage) casesWithUnverifiedUsage += 1;
    billedUsdMicros += observed?.usage?.billedUsdMicros ?? 0;
    const identities = {
      attempt: [correlation?.attemptIdHash],
      sipCall: [
        correlation?.callIdHash ??
          observed?.sip?.callIdHash ??
          observed?.ari?.callIdHash ??
          observed?.worker?.callIdHash,
      ],
      ariChannel: [
        correlation?.channelIdHash ??
          observed?.ari?.channelIdHash ??
          observed?.worker?.channelIdHash,
      ],
      workerSession: [
        correlation?.workerSessionIdHash ??
          observed?.worker?.sessionIdHash ??
          observed?.provider?.workerSessionIdHash,
      ],
      providerSession: [
        ...new Set(
          observed?.provider?.events.map((event) => event.sessionIdHash),
        ),
      ],
      apiRequest: observed?.tools?.map((tool) => tool.requestIdHash) ?? [],
    };
    for (const [kind, ids] of Object.entries(identities)) {
      for (const id of ids.filter(Boolean)) {
        check(!seen[kind].has(id), path, "reused_call_correlation");
        seen[kind].add(id);
      }
    }
  }
  check(
    Number.isSafeInteger(billedUsdMicros),
    "run.scope",
    "invalid_total_cost",
  );
  const budgetExceeded = billedUsdMicros > run.scope.costCeilingUsdMicros;
  const budgetVerified =
    Boolean(run.scope.budgetReservation && run.scope.pricingSha256) &&
    casesWithUnverifiedUsage === 0 &&
    !budgetExceeded;
  const evidenceClass = run.scope.evidenceClass;
  // Keep valid failure/blocked evidence even if an observed run exceeded budget.
  check(
    !budgetExceeded ||
      (counts.fail + counts.blocked > 0 &&
        cases.some(
          (record) =>
            record.failure?.firstFailedStage === "COST_BUDGET" ||
            record.blocker?.stage === "COST_BUDGET",
        )),
    "run.scope",
    "cost_ceiling_exceeded",
  );
  return {
    runSha256: manifestSha256(run),
    scopeSha256: pins.scopeSha256,
    planSha256: pins.planSha256,
    evidenceClass,
    denominator: cases.length,
    counts,
    billedUsdMicros,
    casesWithUnverifiedUsage,
    budgetExceeded,
    budgetVerified,
    structuralLivePasses:
      evidenceClass === LIVE && budgetVerified ? counts.pass : 0,
    livePasses: 0,
    mediaOnlyPasses: evidenceClass !== LIVE && budgetVerified ? counts.pass : 0,
    pendingLevels: plan.cases
      .map(({ caseId }) => ({
        caseId,
        levels: fixtureFor(caseId).required_evidence_levels.filter((level) =>
          /^D[34]_/u.test(level),
        ),
      }))
      .filter((entry) => entry.levels.length > 0),
  };
}
