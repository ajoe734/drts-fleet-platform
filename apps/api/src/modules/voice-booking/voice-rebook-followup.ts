import { computePayloadHash } from "../../common/idempotency/canonical-json";
import type { VoiceBookingRepository } from "./voice-booking.repository";
import type { VoiceToolDomainPorts } from "./voice-tool-gateway.service";
import {
  hasRebookAccess,
  verifiedRebookAnswers,
} from "./voice-rebook-confirmation";
import {
  latestRequest,
  rebookRefs,
  verifiedBinding,
} from "./voice-rebook-preflight";
import {
  readRebookFollowupOnReconnect,
  syncRebookFollowupAfterCreation,
} from "./rebooking/followup-transaction";

type Context = Parameters<VoiceToolDomainPorts["executeToolCall"]>[1];

// Reconstruct the sealed pair from server records. Historical reads can
// outlive a proposal and its original lease. They still require the current
// owner, scope and entitlement, and never authorize a new command.
export async function rebookFollowup(
  repo: VoiceBookingRepository,
  context: Context,
  taskRef: string,
  operationRef: string,
  mode: "read" | "confirmed" | "replay",
) {
  const { claims, trustedContext: trusted } = context;
  const sid = claims.voiceSessionId;
  const session = await repo.findSessionById(sid);
  if (
    !session ||
    session.voiceSessionId !== sid ||
    session.dialogState === "closed" ||
    session.controlOwner !== "ai" ||
    trusted.controlOwner !== "ai" ||
    session.routeProfileVersion !== claims.routeProfileVersion ||
    session.routeProfileVersion !== trusted.routeProfileVersion ||
    session.resourceScopeId !== claims.resourceScopeId ||
    session.leaseEpoch !== claims.leaseEpoch ||
    session.leaseEpoch !== trusted.leaseEpoch ||
    (session.sessionVersion !== trusted.sessionVersion &&
      !(
        mode === "confirmed" &&
        session.sessionVersion === trusted.sessionVersion + 1
      ))
  )
    return null;

  const request = await latestRequest(repo, sid, { taskRef });
  if (!request?.attemptRef || request.taskRef !== taskRef) return null;
  const refs = rebookRefs(request.attemptRef);
  if (operationRef !== refs.createOp && operationRef !== refs.cancelOp)
    return null;
  const cancellation = await repo.findProposalByRef(refs.cancel);
  const creation = await repo.findProposalByRef(refs.create);
  if (
    !cancellation ||
    !creation ||
    cancellation.status !== "consumed" ||
    cancellation.payload.replacementHash !== creation.payloadHash
  )
    return null;
  const binding = await verifiedBinding(
    repo,
    cancellation,
    request,
    undefined,
    "history",
  );
  const scope = await repo.findResourceScopeById(session.resourceScopeId);
  if (
    !binding ||
    binding.callId !== session.callId ||
    (mode !== "read" && binding.lease !== session.leaseEpoch) ||
    !scope ||
    scope.brandId !== context.verifiedCallScope?.resourceScope.brandId ||
    request.publicProjection.scope_hash !==
      computePayloadHash({
        callId: binding.callId,
        lease: binding.lease,
        scopeId: scope.scopeId,
        scopeVersion: scope.version,
      }) ||
    !context.authorizedOrderIds.includes(binding.bookingRef) ||
    computePayloadHash(
      await verifiedBinding(repo, creation, request, undefined, "history"),
    ) !== computePayloadHash(binding) ||
    !(await verifiedRebookAnswers(
      repo,
      session,
      binding.lease,
      cancellation,
      creation,
    )) ||
    !(await hasRebookAccess(repo, undefined, session, binding, trusted))
  )
    return null;

  const run =
    mode === "read"
      ? readRebookFollowupOnReconnect
      : syncRebookFollowupAfterCreation;
  const { progress, response } = await run(
    repo,
    { ...trusted, sessionVersion: session.sessionVersion },
    { binding, cancellation, creation },
  );
  if (
    progress.kind === "undetermined" ||
    progress.attempt.brandId !== scope.brandId
  )
    return null;

  // Only return identifiers from persisted events. An intended key is not
  // a receipt, and registration does not imply customer-case acceptance.
  const data = {
    original_booking_ref: binding.bookingRef,
    original_status: "cancelled",
    cancellation_operation_ref: refs.cancelOp,
    replacement_operation_ref: refs.createOp,
    replacement_status: progress.creation?.state ?? "unknown",
    ...(progress.pendingEvent
      ? { followup_ref: progress.pendingEvent.eventRef }
      : {}),
    followup_status: progress.resolvedEvent
      ? "resolved"
      : progress.pendingEvent
        ? "pending"
        : progress.kind === "not_needed"
          ? "not_needed"
          : "unknown",
    message: response.message,
  };
  return {
    data,
    response,
    receipt:
      operationRef === refs.cancelOp
        ? progress.cancellation
        : progress.creation,
  };
}
