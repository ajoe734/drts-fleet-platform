// Only for the loopback PBX and its per-run migrated database. The caller
// asks to replace a queue. There is no callback dialler in this adapter.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { digestBytes } from "../evidence/format.mjs";
import { matchesHeardNoticeAudio } from "../scenario/ua-caller.mjs";
import { SEAT_TONE } from "../scenario/seat-audio.mjs";
import { observeDuplexReadback } from "./booking-integration.mjs";

export const RACES = Object.freeze([
  "callback_first",
  "agent_first",
  "withdrawal_failed",
]);
export function diagnostics(rows) {
  return rows.flatMap(({ id }) =>
    id === "VA-H11"
      ? RACES.map((race) => ({ id, race, file: id + "-" + race }))
      : [{ id, file: id }],
  );
}

function check(ok, code) {
  if (!ok) throw Object.assign(Error(code), { code });
}
const ok = (reply) => reply.statusCode >= 200 && reply.statusCode < 300;
const syntheticAni = "+886900000123";

// VA-H11 starts with a call-scoped callback contact. Seed just that fixture
// through the production repository, never a proposal, decision or receipt.
export function originalContactFixture(crypto, environment) {
  const key = crypto.resolveDialogueSnapshotEncryptionKey(environment);
  if (key?.version !== "isolated") return;
  return async (repo, { sessionId, callerPhone }) => {
    check(callerPhone === syntheticAni, "trigger_foreign_ani");
    const contactRef = "cref_" + randomUUID();
    const maskedDestination =
      callerPhone.slice(0, 4) + "***" + callerPhone.slice(-3);
    const sealed = crypto.encryptDialogueSnapshotContent(
      { contactRef, phone: callerPhone },
      key,
      sessionId + ":" + contactRef,
    );
    const grant = await repo.createIdentityGrant({
      grantRef: "grant_" + randomUUID(),
      voiceSessionId: sessionId,
      purpose: "callback_contact",
      subjectRef: null,
      actorRole: "callback_recipient",
      contactRef,
      maskedDestination,
      verifiedMethod: "isolated_original_ani",
      accountVerified: false,
      allowedResourceRefs: [],
      expiresAt: new Date(Date.now() + 180000).toISOString(),
    });
    const eventRef = "evt_" + randomUUID();
    await repo.appendApplicationEvent({
      eventRef,
      voiceSessionId: sessionId,
      operationRef: contactRef,
      causationRef: "isolated_h11",
      eventType: "identity_verification_contact_verified",
      publicProjection: {
        contact_ref: contactRef,
        masked_destination: maskedDestination,
        sealed_payload: {
          keyVersion: sealed.keyVersion,
          nonce: sealed.nonce.toString("base64"),
          ciphertext: sealed.ciphertext.toString("base64"),
          authTag: sealed.authTag.toString("base64"),
        },
      },
      occurredAt: new Date().toISOString(),
    });
    return {
      contactRef,
      grantRef: grant.grantRef,
      maskedDestination,
      eventRef,
    };
  };
}

// Wait for BOTH real Worker requests at the SHA-checking proxy before either
// reaches the API. Keep the second in flight until the first transaction has
// finished. No assumption about socket arrival order or wall-clock sleeps.
export function createBarrier(race, wait, answer, log) {
  check(RACES.includes(race), "trigger_unknown_race");
  const first = race === "agent_first" ? "agent" : "callback";
  const arrived = new Set();
  let released = false;
  return async (side, forward) => {
    check(
      ["agent", "callback"].includes(side) && !arrived.has(side),
      "trigger_duplicate_contender",
    );
    arrived.add(side);
    log.push(side + "_ready");
    if (side === "callback") answer();
    await wait(
      () => arrived.size === 2 && (side === first || released),
      "trigger_barrier_timeout",
      4000,
    );
    log.push(side + "_sent");
    const reply = await forward();
    log.push(side + "_returned");
    if (side === first) released = true;
    return reply;
  };
}

// createCallbackDurable uses a savepoint, so row xmin can identify a
// subtransaction. Collect the top-level xid at the actual writes instead.
// The evidence rolls back with the product. Only the fault counter survives.
async function observeWrites(db, session, handoff, failWithdrawal) {
  for (const id of [session, handoff])
    check(/^[0-9a-f-]{36}$/u.test(id), "trigger_invalid_handoff");
  const tables = [
    [
      "handoff",
      "UPDATE",
      `NEW.handoff_id='${handoff}' AND NEW.queue_status='cancelled' AND OLD.queue_status IS DISTINCT FROM NEW.queue_status`,
    ],
    [
      "confirmation",
      "UPDATE",
      "NEW.state='consumed' AND OLD.state IS DISTINCT FROM NEW.state",
    ],
    [
      "proposal",
      "UPDATE",
      "NEW.status='consumed' AND OLD.status IS DISTINCT FROM NEW.status",
    ],
    ["callback_task", "INSERT", "true"],
    ["callback_task_contact_binding", "INSERT", "true"],
  ];
  // Each DDL batch is a single, transactional simple query. Only the
  // disposable voice_audio_<run> database may install this observer.
  await db.query(`CREATE TABLE voice.h11_writes (relation text, txn xid8);
    CREATE SEQUENCE voice.h11_fault;
    CREATE FUNCTION voice.h11_observe() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${failWithdrawal ? "true" : "false"} AND TG_TABLE_NAME='handoff' THEN
          PERFORM nextval('voice.h11_fault');
          RAISE EXCEPTION 'isolated_h11_withdrawal';
        END IF;
        INSERT INTO voice.h11_writes VALUES (TG_TABLE_NAME, pg_current_xact_id());
        RETURN NEW;
      END $$;
    ${tables
      .map(
        ([
          name,
          operation,
          condition,
        ]) => `CREATE TRIGGER h11_observe AFTER ${operation} ON voice.${name}
      FOR EACH ROW WHEN (NEW.voice_session_id='${session}' AND ${condition})
      EXECUTE FUNCTION voice.h11_observe();`,
      )
      .join("\n")}`);
  return async () => {
    await db.query(`${tables.map(([name]) => `DROP TRIGGER h11_observe ON voice.${name};`).join("\n")}
      DROP FUNCTION voice.h11_observe(); DROP SEQUENCE voice.h11_fault;
      DROP TABLE voice.h11_writes`);
  };
}

// Preflight only. Exercise the candidate's handoff fence on a disposable
// authorized media socket. Its wire never reaches a PBX. The actual SIP leg
// must still produce a terminal recording and both immutable objects.
export async function observesPairedFence(Gateway) {
  if (typeof Gateway !== "function") return false;
  const sent = [];
  const media = Object.assign(new EventTarget(), {
    send: (frame) => sent.push(frame),
    close() {},
  });
  const external = {
    id: "h11-media",
    name: "WebSocket/h11/1",
    channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: "h11" },
  };
  const sessionId = "h11-probe",
    application = "h11";
  const noop = async () => {};
  const forbidden = () => {
    throw Error("unexpected_fence_io");
  };
  const gateway = new Gateway(
    {
      stasisAppName: application,
      carrierEndpointName: "h11",
      negotiatedFormat: "ulaw",
      pairedRecording: true,
      ariWsBaseUrl: "ws://127.0.0.1",
    },
    {
      answerChannel: noop,
      hangupChannel: noop,
      createBridge: async (id) => ({ id }),
      destroyBridge: noop,
      addChannelToBridge: noop,
      removeChannelFromBridge: noop,
      createExternalMediaChannel: async () => external,
      verifyPairedRecordingBridge: noop,
      armPairedRecording: noop,
      readPairedRecording: forbidden,
      readFinalPairedRecording: forbidden,
    },
    {
      admitCall: async () => ({
        sessionId,
        carrierLegId: "probe",
        lineCapability: { token: "h11-memory" },
        recordingEligible: true,
      }),
    },
    () => media,
    forbidden,
    async () => ({ close() {} }),
  );
  try {
    const start = { application, type: "StasisStart" };
    await gateway.controller.handleEvent({
      ...start,
      asterisk_id: "pbx-1",
      args: ["100", "200"],
      channel: {
        id: "h11-in",
        name: "PJSIP/h11-00000001",
        creationtime: new Date().toISOString(),
      },
    });
    await gateway.controller.handleEvent({
      ...start,
      args: [sessionId],
      channel: external,
    });
    media.dispatchEvent(
      new MessageEvent("message", {
        data: "MEDIA_START connection_id:h11 channel:WebSocket/h11/1 channel_id:h11-media format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      }),
    );
    await gateway.activateAuthorizedRecording(sessionId, "probe");
    const clocked = () =>
      sent.length > 0 &&
      sent.every(
        (f) =>
          f instanceof Uint8Array &&
          f.length === 160 &&
          f.every((b) => b === 255),
      );
    if (!clocked()) return false;
    sent.length = 0;
    if (!gateway.fencePendingHumanHandoff(sessionId)) return false;
    // A physical clear empties chan_websocket immediately. The next
    // paired tick can arrive before any timer or agent relay is ready.
    if (sent[0] !== "FLUSH_MEDIA") return false;
    sent.shift();
    return clocked();
  } catch {
    return false;
  } finally {
    gateway.stop();
  }
}

// The recorder ends with the original caller, not with the change of speaker.
// Compare its persisted length with the PBX's own event for that channel.
export function callerEndLag({ ends, consent, disclosure, durationMs }) {
  const [end] = ends;
  const lag =
    Date.parse(end?.timestamp) -
    Date.parse(disclosure.captureStartedAt) -
    durationMs;
  check(
    ends.length === 1 &&
      consent.asteriskId &&
      end.asterisk_id === consent.asteriskId &&
      lag >= 0,
    "trigger_callback_stasis_end",
  );
  return lag;
}

function nextWindow() {
  const start = new Date();
  // 14:00 to 16:00 in Taipei, at the next occurrence.
  start.setUTCHours(6, 0, 0, 0);
  if (+start <= Date.now()) start.setUTCDate(start.getUTCDate() + 1);
  return [start.toISOString(), new Date(+start + 7200000).toISOString()];
}

export async function callbackAdapter({ run, modules, current, race }) {
  const db = run.database;
  const fixture = current.triggerFixture;
  if (
    !RACES.includes(race) ||
    typeof db?.query !== "function" ||
    !run.runId ||
    current.batch
  )
    return;
  const {
    rows: [pre],
  } = await db.query(`SELECT current_database() AS name,
    inet_server_addr()=inet '127.0.0.1' AS isolated`);
  if (
    !pre?.isolated ||
    pre.name !== "voice_audio_" + run.runId.replaceAll("-", "")
  )
    return;
  const {
    rows: [baseline],
  } = await db
    .query(
      `SELECT
      (SELECT count(*)::int FROM voice.callback_task) AS tasks,
      (SELECT count(*)::int FROM voice.callback_attempt) AS attempts,
      has_table_privilege('voice.callback_task_contact_binding','SELECT') AS binding,
      has_schema_privilege('voice', 'CREATE') AND NOT EXISTS (
        SELECT FROM unnest(ARRAY['voice.handoff','voice.confirmation','voice.proposal',
          'voice.callback_task','voice.callback_task_contact_binding']) AS t(name)
        WHERE NOT has_table_privilege(t.name,'TRIGGER')
      ) AS observable`,
    )
    .catch((error) => {
      // A missing or unreadable receipt source is a pre-dial gap. Surface
      // unrelated database errors to the harness.
      if (["42P01", "42501"].includes(error.code)) return { rows: [] };
      throw error;
    });
  const repo = modules.VoiceBookingRepository
    ? new modules.VoiceBookingRepository(db)
    : {};
  const wire = observeDuplexReadback();
  let runtime,
    arm,
    contact,
    handoff,
    sessionId,
    prepared,
    presented,
    seatLease,
    barrier,
    receipt,
    cleanup;
  const window = nextWindow();
  const audit = { race, order: [] };
  const adapter = {
    wire,
    race,
    handoffRecordingClock:
      race !== "callback_first" &&
      (await observesPairedFence(modules.PbxGateway)),
    reservation:
      fixture?.agentEndpoint &&
      fixture.scopeId &&
      fixture.agentId &&
      fixture.handoffQueueTarget &&
      modules.VoiceHandoffQueueRepository &&
      modules.VoiceHandoffQueueService &&
      function (seat, event) {
        const { trace, hashId } = runtime.context;
        const key = handoff + "/" + seat?.expected_bridge_attempt;
        seatLease = seat?.lease_epoch;
        check(
          seat?.voice_session_id === sessionId &&
            seat.handoff_id === handoff &&
            seat.agent_id === fixture.agentId &&
            Number.isSafeInteger(seatLease) &&
            seatLease >= 0 &&
            event.attemptIdHash === hashId("handoff_attempt", key) &&
            event.leaseIdHash === hashId("lease", key + "/" + seatLease),
          "trigger_callback_lease",
        );
        audit.lease = seatLease;
        audit.attempt = seat.expected_bridge_attempt;
        audit.handoff = hashId("handoff", handoff);
        trace.callback = audit;
      },
    originalContact:
      typeof current.originalContact === "function" &&
      repo.createIdentityGrant &&
      repo.appendApplicationEvent &&
      async function (row) {
        sessionId = row.sessionId;
        contact = await current.originalContact(repo, row);
      },
    pairedRecording:
      current.recordingStore?.objects &&
      modules.readSettlement &&
      modules.ObjectStoreRecorderObjectStore &&
      modules.ImmutableRecordingManifests &&
      modules.FinalRecordingManifests &&
      modules.matchPbxRecordedAudio &&
      repo.readRecordingContinuation &&
      function (recording, call) {
        check(
          recording?.durationMs > 0 &&
            recording.inboundSha256 &&
            recording.outboundSha256 &&
            recording.inboundSha256 !== recording.outboundSha256,
          "trigger_callback_recording",
        );
        audit.stasisLagMs = callerEndLag({
          ...call,
          durationMs: recording.durationMs,
        });
      },
    armedReadback:
      modules.createNativeToolEvidenceConnection &&
      modules.createNativeProviderProjection &&
      repo.findConfirmationById &&
      repo.findProposalByRef &&
      function (command) {
        const {
          frames,
          context: { hashId },
        } = runtime;
        const end = frames.findLast((f) => f.type === "speech_ended");
        check(
          arm &&
            !audit.readback &&
            command.proposalIdHash ===
              hashId("proposal", prepared.proposal_ref) &&
            command.playbackIdHash ===
              hashId("playback", presented.readback_playback_id) &&
            command.playbackGeneration === arm.playbackGeneration &&
            end?.audio &&
            end.atMs <= command.atMs,
          "trigger_callback_unarmed",
        );
        const received = readFileSync(end.audio.path);
        check(
          digestBytes(received) === end.audio.sha256 &&
            matchesHeardNoticeAudio(received, arm.renderedPcmu).matched,
          "trigger_partial_callback_readback",
        );
        audit.readback = {
          proposal: command.proposalIdHash,
          playback: command.playbackIdHash,
          generation: command.playbackGeneration,
          confirmation: hashId("confirmation", presented.confirmation_id),
          script: arm.scriptSha256,
          audio: end.audio.sha256,
          marker: digestBytes(arm.renderedPcmu),
          ended: end.atMs,
        };
      },
    callbackReceipt:
      baseline?.binding &&
      modules.triggerDb?.readCall &&
      modules.triggerDb.countEffects &&
      modules.effects &&
      async function (input) {
        check(
          receipt &&
            input.sessionId === sessionId &&
            input.proposalRef === prepared.proposal_ref &&
            input.confirmationId === presented.confirmation_id &&
            input.operationRef === prepared.operation_ref &&
            input.data.callback_ref === receipt.task_id,
          "trigger_foreign_callback_receipt",
        );
        return {
          receiptId: receipt.create_command_id,
          operationRef: input.operationRef,
        };
      },
    raceBarrier:
      baseline?.observable &&
      current.observer?.onVoice &&
      current.observer?.onDisclosure &&
      current.emptyPbx &&
      async function (url, request, forward) {
        const tool =
          url.endsWith("/tool-executions") && JSON.parse(request.body).toolCall;
        const takeover = url.endsWith("/pbx-takeover");
        const answering = tool?.name === "respond_to_confirmation";
        if (answering || takeover) {
          const {
            seat,
            peer,
            context: { plan, hashId },
            session,
          } = runtime;
          check(
            barrier &&
              audit.readback &&
              seat.seen("ringing") &&
              url.includes("/sessions/" + sessionId + "/"),
            "trigger_early_contender",
          );
          if (takeover)
            check(
              url.endsWith("/handoffs/" + handoff + "/pbx-takeover") &&
                JSON.parse(request.body).agentId === fixture.agentId &&
                seat.seen("answered"),
              "trigger_foreign_takeover",
            );
          else {
            const judged = peer.state.notes.filter((n) => n.type === "judged");
            const transcripts = peer.state.notes.filter(
              (n) => n.type === "transcribed",
            );
            const { trustedContext: trusted } = JSON.parse(request.body);
            const evidence = trusted.confirmationUtterance;
            const call = session.calls.find(
              (item) => item.done.call_id === trusted.providerCallId,
            );
            check(
              judged.length === 1 &&
                judged[0].session === session &&
                judged[0].decision === "confirm" &&
                judged[0].clip === plan.turns[2].key &&
                transcripts.length === 1 &&
                transcripts[0].clip === judged[0].clip &&
                trusted.voiceSessionId === sessionId &&
                call?.name === tool.name &&
                call.done.response_id === trusted.providerResponseId &&
                call.args.decision === "confirm" &&
                call.args.proposal_ref === prepared.proposal_ref &&
                evidence?.providerCallId === trusted.providerCallId &&
                evidence.providerResponseId === trusted.providerResponseId &&
                evidence.confirmationId === presented.confirmation_id &&
                evidence.playbackGeneration === arm.playbackGeneration &&
                evidence.startedAfterPlaybackSeq === arm.sequence &&
                trusted.sourceUtteranceRefs?.length === 1 &&
                trusted.sourceUtteranceRefs[0] ===
                  evidence.sourceUtteranceRef &&
                tool.args.decision === "confirm" &&
                tool.args.proposal_ref === prepared.proposal_ref,
              "trigger_foreign_callback_answer",
            );
            audit.request = hashId("tool_call", trusted.providerCallId);
          }
          const reply = await barrier(takeover ? "agent" : "callback", forward);
          const body = JSON.parse(reply.body);
          const code = body.error?.code ?? body.data?.error_code;
          if (takeover) {
            audit.takeover = ok(reply) ? body.data.rebound_lease_epoch : code;
            check(
              race === "callback_first"
                ? !ok(reply) && code === "VOICE_HANDOFF_INVALID_STATE"
                : ok(reply) && audit.takeover === seatLease + 1,
              "trigger_takeover_outcome",
            );
          } else {
            audit.response = {
              status: reply.statusCode,
              code,
              outcome: body.data?.outcome,
            };
            if (race === "callback_first") {
              const result = body.data?.data;
              check(
                ok(reply) &&
                  body.data?.outcome === "ok" &&
                  result?.effect === "schedule_callback" &&
                  result.receipt_status === "succeeded" &&
                  result.replaced_handoff_ref === handoff &&
                  result.operation_ref === prepared.operation_ref &&
                  result.callback_ref &&
                  !result.idempotent_replay,
                "trigger_callback_refused",
              );
              receipt = await readState(result.callback_ref);
              audit.receipt = hashId("receipt", receipt.create_command_id);
              audit.task = hashId("callback", receipt.task_id);
            } else {
              if (race === "withdrawal_failed") {
                const {
                  rows: [fault],
                } = await db.query(
                  "SELECT is_called,last_value FROM voice.h11_fault",
                );
                check(
                  fault.is_called &&
                    Number(fault.last_value) === 1 &&
                    reply.statusCode === 500,
                  "trigger_withdrawal_not_failed",
                );
                audit.withdrawalFailed = true;
              } else
                check(
                  [
                    "VOICE_SESSION_NOT_OWNER",
                    "OWNER_CHANGED",
                    "TOO_LATE_CONNECTING",
                  ].includes(code),
                  "trigger_callback_not_fenced",
                );
              check(
                body.data?.outcome !== "ok" && !body.data?.data?.callback_ref,
                "trigger_rejected_success",
              );
              await readState();
            }
          }
          return reply;
        }
        const reply = await forward();
        if (tool && tool.name !== "request_handoff") {
          const result = JSON.parse(reply.body).data;
          check(
            ok(reply) && result?.tool === tool.name && result.outcome === "ok",
            "trigger_refused_" + tool.name,
          );
          const data = result.data;
          if (tool.name === "get_handoff_status") {
            check(
              data.handoff_ref === handoff &&
                data.can_cancel &&
                !data.media_acked &&
                data.conversation_mode === "handoff_wait",
              "trigger_callback_not_waiting",
            );
            audit.waiting = data.status;
          } else if (tool.name === "prepare_callback") {
            check(
              !prepared &&
                tool.args.contact_ref === contact.contactRef &&
                tool.args.replace_handoff_ref === handoff &&
                data.effect === "schedule_callback" &&
                data.proposal_ref &&
                data.operation_ref,
              "trigger_foreign_callback_proposal",
            );
            prepared = data;
          } else if (tool.name === "present_confirmation") {
            check(
              prepared &&
                !presented &&
                data.proposal_ref === prepared.proposal_ref &&
                tool.args.proposal_ref === prepared.proposal_ref &&
                data.effect === "schedule_callback" &&
                data.authoritative_readback === prepared.authoritative_readback,
              "trigger_foreign_presentation",
            );
            presented = data;
          } else check(false, "trigger_unexpected_callback_tool");
        }
        if (url.endsWith("/readback-completed")) {
          const ack = JSON.parse(reply.body).data;
          check(
            presented &&
              !arm &&
              ok(reply) &&
              ack.armed &&
              url.endsWith(
                "/confirmations/" +
                  presented.confirmation_id +
                  "/readback-completed",
              ),
            "trigger_callback_ack",
          );
          const proposal = await repo.findProposalByRef(prepared.proposal_ref);
          const c = await repo.findConfirmationById(presented.confirmation_id);
          const rendered = wire.rendered(
            c.confirmationId,
            runtime.peer.state.notes.filter((n) => n.prompt === "readback"),
          );
          check(
            proposal.voiceSessionId === sessionId &&
              proposal.effect === "schedule_callback" &&
              proposal.operationRef === prepared.operation_ref &&
              proposal.identityGrantRef === contact.grantRef &&
              proposal.payload.contactRef === contact.contactRef &&
              proposal.payload.verificationEventRef === contact.eventRef &&
              proposal.payload.maskedDestination ===
                contact.maskedDestination &&
              proposal.payload.callbackWindow === window.join("..") &&
              proposal.payload.replaceHandoffRef === handoff &&
              proposal.payload.waitingLeaseEpoch === seatLease &&
              proposal.authoritativeReadback.includes(
                contact.maskedDestination,
              ) &&
              proposal.authoritativeReadback.includes("取消目前專員排隊等候") &&
              rendered.scriptSha256 ===
                digestBytes(proposal.authoritativeReadback) &&
              c.voiceSessionId === sessionId &&
              c.proposalId === proposal.proposalId &&
              c.state === "awaiting_answer" &&
              c.confirmationPurpose === "schedule_callback" &&
              c.readbackPlaybackId === presented.readback_playback_id &&
              c.playbackGeneration === ack.playback_generation &&
              c.leaseEpoch === seatLease &&
              c.armedAfterPlaybackSeq != null &&
              c.armedAfterPlaybackSeq === ack.playback_sequence,
            "trigger_callback_binding",
          );
          await readState();
          arm = {
            ...rendered,
            playbackGeneration: c.playbackGeneration,
            sequence: c.armedAfterPlaybackSeq,
          };
        }
        return reply;
      },
    async run(input) {
      runtime = input;
      const {
        session,
        peer,
        context,
        seat,
        wait,
        line,
        request,
        reserved,
        heard,
        reservation,
      } = input;
      const { trace, plan } = context;
      handoff = request.handoff_ref;
      adapter.reservation(reservation, reserved);
      const asked = await heard(plan.turns[1]);
      check(
        asked.session === session &&
          asked.atMs >= reserved.atMs &&
          !seat.seen("answered"),
        "trigger_foreign_callback_request",
      );
      cleanup = await observeWrites(
        db,
        sessionId,
        handoff,
        race === "withdrawal_failed",
      );
      barrier = createBarrier(race, wait, () => seat.answer(), audit.order);

      // The synthetic peer supplies only model turns. It waits for the actual
      // tool result before choosing its next call. The Worker's separate
      // readback and answer sessions keep the peer's own audio recognizer.
      const dialogue = session.asDialogue();
      dialogue.next = (metadata) => {
        const last = peer.state.notes.findLast(
          (n) => n.session === session && n.type === "result",
        );
        if (
          last?.call?.name === "get_handoff_status" &&
          audit.waiting &&
          !prepared
        )
          return session.call(
            "prepare_callback",
            {
              contact_ref: contact.contactRef,
              callback_window: window.join(".."),
              pending_goal: "Synthetic route assistance",
              replace_handoff_ref: handoff,
            },
            metadata,
          );
        if (last?.call?.name === "prepare_callback" && prepared && !presented)
          return session.call(
            "present_confirmation",
            { proposal_ref: prepared.proposal_ref },
            metadata,
          );
        return session.respond(metadata, () => []);
      };
      session.call("get_handoff_status", { handoff_ref: handoff });
      await wait(
        () => audit.response && audit.takeover,
        "trigger_callback_not_settled",
        15000,
      );
      const winner = race === "callback_first";
      if (winner) {
        const delivered = await wait(
          () =>
            peer.state.notes.find(
              (note) =>
                note.session === session &&
                note.type === "result" &&
                note.call?.name === "respond_to_confirmation",
            ),
          "trigger_callback_undelivered",
        );
        check(
          delivered.output.outcome === "ok" &&
            delivered.output.data?.callback_ref === receipt.task_id,
          "trigger_callback_result_drift",
        );
      }
      await wait(
        () =>
          winner
            ? seat.seen("ended")
            : line.recording().some((e) => e.type === "handoff_media_ack"),
        "trigger_callback_media_not_settled",
      );
      const state = await readState(receipt?.task_id);
      check(
        winner
          ? state.control_owner === "ai" &&
              state.lease_epoch === seatLease &&
              !state.media_ack_at
          : state.control_owner === "human" &&
              state.lease_epoch > seatLease &&
              state.media_ack_at &&
              state.agent_id === fixture.agentId &&
              state.handoff_status === "connected" &&
              state.queue_status === "connected" &&
              state.state === "active",
        "trigger_callback_media_conflict",
      );
      if (!winner) {
        seat.play(SEAT_TONE);
        await wait(() => seat.seen("played"), "trigger_callback_seat_silent");
      }
      trace.transfer.queue = state.queue_status;
      audit.finalLease = state.lease_epoch;
      audit.owner = state.control_owner;
      audit.acked = Boolean(state.media_ack_at);
      audit.answered = seat.seen("answered");
      audit.scheduled = Number(Boolean(receipt));
      check(
        peer.state.notes
          .filter((n) => n.type === "spoke")
          .map((n) => n.prompt)
          .join(",") === "other,readback",
        "trigger_conflicting_speech",
      );
    },
    async closed() {
      const state = await readState(receipt?.task_id);
      check(
        !["queued", "claimed", "active"].includes(state.state) &&
          !["connecting", "connected"].includes(state.handoff_status),
        "trigger_callback_still_active",
      );
      audit.closed = state.queue_status;
    },
    dispose: async () => cleanup?.(),
  };
  return adapter;

  async function readState(task) {
    const { rows } = await db.query(
      `SELECT h.handoff_id,h.queue_status,h.handoff_status,h.state,h.agent_id,
        h.bridge_attempts,h.media_ack_at,s.control_owner,s.lease_epoch,
        c.state AS confirmation,c.confirmation_id,c.decision,p.proposal_ref,p.operation_ref,
        t.task_id,t.create_command_id,t.create_action_key,t.create_payload_hash,t.status,t.resource_scope_id,
        t.scheduled_at,t.due_at,b.task_id AS bound,i.target_resource_ref,
        (SELECT count(*)=5 AND count(DISTINCT relation)=5 AND count(DISTINCT txn)=1
           FROM voice.h11_writes) AS atomic,
        NOT EXISTS (SELECT 1 FROM voice.h11_writes) AS no_writes,
        (SELECT count(*)::int FROM voice.callback_task) AS tasks,
        (SELECT count(*)::int FROM voice.callback_attempt) AS attempts
      FROM voice.session s JOIN voice.handoff h USING (voice_session_id)
      JOIN voice.confirmation c ON c.voice_session_id=s.voice_session_id
      JOIN voice.proposal p ON p.proposal_id=c.proposal_id AND p.voice_session_id=s.voice_session_id
      JOIN voice.intent i ON i.intent_id=p.intent_id AND i.voice_session_id=s.voice_session_id
      LEFT JOIN voice.callback_task t ON t.voice_session_id=s.voice_session_id
      LEFT JOIN voice.callback_task_contact_binding b ON b.task_id=t.task_id AND b.voice_session_id=s.voice_session_id
      WHERE s.voice_session_id=$1`,
      [sessionId],
    );
    const [r] = rows;
    check(
      rows.length === 1 &&
        r.handoff_id === handoff &&
        r.bridge_attempts === audit.attempt &&
        r.confirmation_id === presented.confirmation_id &&
        r.proposal_ref === prepared.proposal_ref &&
        r.operation_ref === prepared.operation_ref &&
        r.attempts === baseline.attempts &&
        r.tasks === baseline.tasks + Number(Boolean(task)),
      "trigger_callback_count",
    );
    if (task) {
      check(
        r.task_id === task &&
          r.status === "pending" &&
          r.create_command_id &&
          r.create_payload_hash &&
          r.resource_scope_id === fixture.scopeId &&
          r.bound === task &&
          r.target_resource_ref === task &&
          r.create_action_key ===
            sessionId + ":create_callback:" + prepared.operation_ref &&
          new Date(r.scheduled_at).toISOString() === window[0] &&
          new Date(r.due_at).toISOString() === window[1] &&
          r.confirmation === "consumed" &&
          r.decision === "confirm" &&
          r.queue_status === "cancelled" &&
          r.handoff_status === "cancelled" &&
          r.state === "abandoned" &&
          !r.agent_id &&
          !r.media_ack_at &&
          r.atomic &&
          (!receipt || r.create_command_id === receipt.create_command_id),
        "trigger_nonatomic_callback",
      );
      audit.atomic = true;
    } else
      check(
        r.no_writes &&
          !r.task_id &&
          r.confirmation !== "consumed" &&
          r.decision !== "confirm",
        "trigger_unexpected_callback",
      );
    return r;
  }
}

// Re-evaluate the independent CLI trace. SIP answer on a reserved seat only
// starts contention. Only the rebound lease + media ACK enables a human.
export function checkCallbackRace(trace) {
  const { callback: a, transfer, commands, events, recording, race } = trace;
  const hash = (v) => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
  const all = (type) => events.filter((e) => e.type === type);
  const one = (type) => all(type).length === 1 && all(type)[0];
  const reserved = one("handoff_requested"),
    answered = one("handoff_connected"),
    presented = one("proposal_presented");
  const confirm = commands[2],
    rb = a?.readback;
  const starts = all("tool_call_started");
  const results = all("tool_call_completed");
  const expected = [
    "request_handoff",
    "get_handoff_status",
    "prepare_callback",
    "present_confirmation",
    "respond_to_confirmation",
  ];
  check(
    a &&
      RACES.includes(race) &&
      race === a.race &&
      a.answered &&
      transfer?.ringing &&
      hash(transfer.attempt) &&
      hash(transfer.lease) &&
      hash(trace.seatChannel) &&
      trace.channel !== trace.seatChannel &&
      reserved?.attemptIdHash === transfer.attempt &&
      reserved.leaseIdHash === transfer.lease &&
      hash(reserved.ownerIdHash) &&
      answered?.attemptIdHash === transfer.attempt &&
      answered.leaseIdHash === transfer.lease &&
      answered.ownerIdHash === reserved.ownerIdHash &&
      answered.agentChannelIdHash === trace.seatChannel &&
      reserved.atMs >= commands[0].atMs &&
      reserved.atMs <= commands[1].atMs &&
      hash(trace.prompt) &&
      hash(commands[1].playbackIdHash) &&
      hash(a.handoff) &&
      Number.isSafeInteger(a.attempt) &&
      a.attempt > 0 &&
      Number.isSafeInteger(a.lease) &&
      a.lease >= 0 &&
      a.waiting === "ringing" &&
      expected.length === starts.length &&
      starts.length === results.length &&
      new Set(starts.map((e) => e.toolCallIdHash)).size === starts.length &&
      starts.every(
        (e, i) =>
          e.name === expected[i] &&
          e.workerSessionIdHash === trace.sessionIdHash &&
          results[i].workerSessionIdHash === trace.sessionIdHash &&
          (i === 4 || results[i].outcome === "succeeded") &&
          hash(e.toolCallIdHash) &&
          e.toolCallIdHash === results[i].toolCallIdHash &&
          results[i].name === e.name &&
          e.atMs >= (i ? results[i - 1].atMs : commands[0].atMs) &&
          e.atMs <= results[i].atMs,
      ) &&
      starts[1].atMs >= commands[1].atMs &&
      starts[4].atMs >= confirm.atMs &&
      answered.atMs >= starts[4].atMs &&
      answered.atMs <= results[4].atMs &&
      starts[4].toolCallIdHash === a.request &&
      hash(rb?.confirmation) &&
      hash(rb.script) &&
      hash(rb.marker) &&
      hash(rb.audio) &&
      hash(rb.playback) &&
      hash(rb.proposal) &&
      rb.proposal === confirm.proposalIdHash &&
      rb.proposal === starts[3].proposalIdHash &&
      rb.proposal === starts[4].proposalIdHash &&
      rb.playback === confirm.playbackIdHash &&
      rb.playback === presented?.playbackIdHash &&
      rb.proposal === presented.proposalIdHash &&
      rb.generation === presented.playbackGeneration &&
      Number.isSafeInteger(rb.generation) &&
      rb.generation > 0 &&
      rb.generation === confirm.playbackGeneration &&
      rb.ended <= confirm.atMs &&
      rb.ended >= results[3].atMs &&
      presented.atMs >= results[3].atMs &&
      presented.atMs <= confirm.atMs &&
      results[4].atMs <= one("sip_bye")?.atMs &&
      hash(recording?.manifestSha256) &&
      hash(recording.captureSha256) &&
      hash(recording.versionSha256) &&
      hash(recording.inboundSha256) &&
      hash(recording.outboundSha256) &&
      recording.inboundSha256 !== recording.outboundSha256 &&
      recording.durationMs > 0 &&
      Number.isFinite(a.stasisLagMs) &&
      a.stasisLagMs >= 0,
    "trigger_callback_trace",
  );
  const first = race === "agent_first" ? "agent" : "callback";
  const last = first === "agent" ? "callback" : "agent";
  check(
    a.order.join(",") ===
      [
        "callback_ready",
        "agent_ready",
        first + "_sent",
        first + "_returned",
        last + "_sent",
        last + "_returned",
      ].join(","),
    "trigger_callback_order",
  );
  const ack = one("handoff_media_ack");
  const committed = one("receipt_committed");
  const success = race === "callback_first";
  if (success) {
    check(
      a.scheduled === 1 &&
        a.atomic === true &&
        hash(a.task) &&
        hash(a.receipt) &&
        a.response?.outcome === "ok" &&
        a.response.status >= 200 &&
        a.response.status < 300 &&
        results[4].outcome === "committed" &&
        a.takeover === "VOICE_HANDOFF_INVALID_STATE" &&
        one("confirmation_decided")?.proposalIdHash === rb.proposal &&
        committed?.receiptIdHash === a.receipt &&
        committed.proposalIdHash === rb.proposal &&
        committed.atMs >= starts[4].atMs &&
        committed.atMs <= results[4].atMs &&
        !all("handoff_media_ack").length &&
        !a.acked &&
        !a.withdrawalFailed &&
        transfer.queue === "cancelled" &&
        a.closed === "cancelled" &&
        a.owner === "ai" &&
        a.finalLease === a.lease,
      "trigger_callback_receipt",
    );
  } else {
    check(
      a.scheduled === 0 &&
        !a.task &&
        !a.receipt &&
        !a.atomic &&
        !all("confirmation_decided").length &&
        !all("receipt_committed").length &&
        a.takeover === a.lease + 1 &&
        a.finalLease >= a.takeover &&
        a.acked &&
        ack?.attemptIdHash === transfer.attempt &&
        ack.leaseIdHash === transfer.lease &&
        ack.ownerIdHash === reserved.ownerIdHash &&
        ack.agentChannelIdHash === trace.seatChannel &&
        ack.atMs >= starts[4].atMs &&
        ack.atMs <= one("sip_bye").atMs &&
        transfer.queue === "connected" &&
        a.owner === "human" &&
        ["completed", "caller_dropped"].includes(a.closed) &&
        a.response?.outcome !== "ok" &&
        ["failed", "denied"].includes(results[4].outcome) &&
        (race === "agent_first"
          ? !a.withdrawalFailed &&
            [
              "VOICE_SESSION_NOT_OWNER",
              "OWNER_CHANGED",
              "TOO_LATE_CONNECTING",
            ].includes(a.response.code)
          : a.withdrawalFailed === true && a.response.status === 500),
      "trigger_callback_rejection",
    );
  }
}
