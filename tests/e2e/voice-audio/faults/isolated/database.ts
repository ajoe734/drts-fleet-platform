// The product's TypeScript that the runner uses, behind one entry so that every
// part shares the same classes. See asterisk/isolated/database.ts.
import {
  VoiceCapabilityGuard,
  VoiceCapabilityService,
} from "../../../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ServiceAreaRepository } from "../../../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductRepository } from "../../../../../apps/api/src/modules/service-product/service-product.repository";
import { ServiceProductService } from "../../../../../apps/api/src/modules/service-product/service-product.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../../../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingCommandService } from "../../../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceCheckpointRepository } from "../../../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceEvidenceService } from "../../../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { VoiceBookingRepository } from "../../../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceAudioDatabaseRun } from "../../api-db/postgres-run";
import { bindVoiceAudioReadback } from "../../api-db/readback";
import type { VoiceAudioFixture } from "../../api-db/run-fixture";

export { VoicePolicyService } from "../../../../../apps/api/src/modules/voice-booking/voice-policy.service";
export { withVoiceAudioDatabase } from "../../api-db/postgres-run";
export { seedVoiceAudioRun } from "../../api-db/run-fixture";

interface CallRow {
  sessionId: string;
  callId: string;
  carrierLegId: string | null;
  callerPhone: string | null;
  inputEpoch: number;
  controlSequence: number;
  dialogState: string;
  mediaState: string;
  confirmationId: string | null;
  confirmationState: string | null;
  playbackId: string | null;
  playbackGeneration: number | null;
  playbackSequence: string | null;
  intentId: string | null;
  proposalRef: string | null;
  operationRef: string | null;
  expiresMs: number | null;
  receiptId: string | null;
  receiptStatus: string | null;
  orderId: string | null;
}

/** The call on this PBX channel, with its last booking confirmation. */
export async function readCall(
  { database }: VoiceAudioDatabaseRun,
  providerAccountId: string,
  channelId: string,
) {
  const { rows } = await database.query<CallRow>(
    `SELECT s.voice_session_id AS "sessionId", s.call_id AS "callId",
            l.leg_id AS "carrierLegId", crm.record->>'callerPhone' AS "callerPhone",
            s.input_epoch AS "inputEpoch",
            s.last_applied_control_sequence AS "controlSequence", s.dialog_state AS "dialogState",
            s.media_state AS "mediaState",
            c.confirmation_id AS "confirmationId", c.state AS "confirmationState",
            c.readback_playback_id AS "playbackId",
            c.playback_generation AS "playbackGeneration",
            c.armed_after_playback_seq AS "playbackSequence",
            p.intent_id AS "intentId", p.proposal_ref AS "proposalRef",
            p.operation_ref AS "operationRef",
            floor(extract(epoch FROM c.expires_at) * 1000)::float8 AS "expiresMs",
            r.command_id AS "receiptId", r.status AS "receiptStatus",
            r.order_id AS "orderId"
       FROM voice.session s
       JOIN crm.phase1_call_sessions crm USING (call_id)
       LEFT JOIN voice.call_leg l ON l.voice_session_id = s.voice_session_id
       LEFT JOIN LATERAL (
         SELECT * FROM voice.confirmation
          WHERE voice_session_id = s.voice_session_id
            AND confirmation_purpose = 'create_booking'
          ORDER BY created_at DESC LIMIT 1) c ON true
       LEFT JOIN voice.proposal p ON p.proposal_id = c.proposal_id
       LEFT JOIN voice.command_receipt r ON r.intent_id = p.intent_id
      WHERE s.provider_account_id = $1 AND s.provider_call_id = $2`,
    [providerAccountId, channelId],
  );
  if (rows.length > 1) throw new Error("More than one row for this call");
  return rows[0];
}

/**
 * What createdBooking compares the committed confirmation with. It has to be
 * read while the question is still open, not from the finished confirmation.
 */
export async function readPresentation(
  { database }: VoiceAudioDatabaseRun,
  call: CallRow,
) {
  if (call.confirmationState !== "awaiting_answer" || !call.proposalRef)
    throw new Error("The readback is not waiting for an answer");
  const proposal = await new VoiceBookingRepository(database).findProposalByRef(
    call.proposalRef,
  );
  if (proposal?.status !== "awaiting_confirmation")
    throw new Error("The proposal is not waiting for an answer");
  const { policy, record: product } = await new ServiceProductRepository(
    database,
  ).findRuntimeContext("ordinary_taxi", "taxi_realtime");
  if (!policy || !product) throw new Error("No catalog for this proposal");
  const catalog = {
    runtimePolicyUpdatedAt: policy.updatedAt,
    serviceProductUpdatedAt: product.updatedAt,
  };
  return {
    callId: call.callId,
    playbackId: call.playbackId,
    playbackGeneration: call.playbackGeneration,
    playbackSequence: Number(call.playbackSequence),
    expiresMs: call.expiresMs,
    armedAtInputEpoch: call.inputEpoch,
    catalog,
    proposal: { ...proposal, payload: { ...catalog, ...proposal.payload } },
  };
}

type Readback = ReturnType<typeof bindVoiceAudioReadback>;

/**
 * createdBooking, for a booking that the model prepared. The reader compares
 * the order with the catalog revisions named in the proposal. D1's probe stores
 * them there, the product's prepare_booking does not. So a stored proposal that
 * names none is read with the ones that readPresentation saw in the catalog.
 */
export function readCreatedBooking(
  run: VoiceAudioDatabaseRun,
  fixture: VoiceAudioFixture,
  input: Parameters<Readback["createdBooking"]>[0],
  catalog: Record<string, string>,
) {
  const { database } = run;
  const named = new Proxy(database, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "query") return value.bind(target);
      return async (...query: Parameters<typeof database.query>) => {
        const result = await target.query(...query);
        for (const row of result.rows)
          if (row.proposal_ref === input.proposalRef && row.payload)
            row.payload = { ...catalog, ...row.payload };
        return result;
      };
    },
  });
  return bindVoiceAudioReadback(
    { ...run, database: named },
    fixture,
  ).createdBooking(input);
}

/** Everything the run may have written, whichever call it was written for. */
export async function countEffects({ database }: VoiceAudioDatabaseRun) {
  const { rows } = await database.query<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM ops.phase1_owned_orders) AS orders,
            (SELECT count(*)::int FROM voice.command_receipt) AS receipts,
            (SELECT count(*)::int FROM voice.work_item
              WHERE work_type = 'request_dispatch') AS dispatches,
            (SELECT count(*)::int FROM ops.phase1_dispatch_jobs) AS jobs,
            (SELECT count(*)::int FROM voice.confirmation
              WHERE state = 'consumed') AS confirmations,
            (SELECT count(*)::int FROM voice.handoff) AS handoffs`,
  );
  return rows[0];
}

/** The product's authorized receipt query, with the session's own capability. */
export function createReceiptQuery({ database }: VoiceAudioDatabaseRun) {
  const voice = new VoiceBookingRepository(database);
  const capabilities = new VoiceCapabilityService();
  const commands = new VoiceBookingCommandService(
    voice,
    new VoiceEvidenceService(new VoiceCheckpointRepository(database), voice),
    new ServiceProductService(
      new AuditNotificationService(),
      new ServiceProductRepository(database),
    ),
    new ServiceAreaService(new ServiceAreaRepository(database)),
    createVoiceBookingCommandAccess(
      capabilities,
      new VoiceCapabilityGuard(capabilities, voice),
      voice,
      new VoiceCommandCheckpointAuthority(voice),
    ),
  );
  return (credential: string, sessionId: string, intentId: string) =>
    commands.query(credential, sessionId, intentId);
}
