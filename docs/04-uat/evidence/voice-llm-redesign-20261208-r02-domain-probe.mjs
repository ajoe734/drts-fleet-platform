import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Direct production-class consumer probe, not full API/DB/provider acceptance.
// Upstream confirmation responses and repository/domain I/O are controlled doubles.
// No VoiceDomainToolPorts handler/effect/scheduling logic is copied or replaced.
const root = process.argv[2];
if (!root) throw new Error('Pass the audited repository root as the first argument.');
const sourcePath = root.replace(/\/$/, '') + '/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts';
const sourceUrl = pathToFileURL(sourcePath).href;
const source = readFileSync(sourcePath, 'utf8');
const sourceHash = createHash('sha256').update(source).digest('hex');
if (sourceHash !== 'ceb3618059035380f889cd577557cfac535f739c20a38add4166fbcab302138d') {
  throw new Error('Audited source changed; review the new candidate before reusing this diagnosis.');
}
const classNames = ['GeoService','VoiceLocationService','OwnedMobilityService','ComplaintService','PaymentRefundService','PassengerOtpService','PassengerKnowledgeRetrievalService','VoiceBookingRepository','VoiceBookingDraftService','VoiceBookingCommandService','VoiceCallbackService','VoiceConfirmationService','VoiceContactService','VoiceDispatchProjectionService','VoiceHandoffToolPorts','VoiceHandoffService','VoicePolicyService','VoiceSessionRepository','VoiceSessionService'];
const functionNames = ['deriveTrustedPassengerKnowledgeScope','defaultPassengerKnowledgeAuditSink','sanitizePassengerKnowledgeToolResult','sourceVersionsOf'];
const dependencySource = [
  'export class ApiRequestError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }',
  ...classNames.map(name => `export class ${name} {}`),
  ...functionNames.map(name => `export function ${name}() { throw new Error('Unexpected knowledge boundary call'); }`)
].join('\n');
const dependencyUrl = 'data:text/javascript,' + encodeURIComponent(dependencySource);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === sourceUrl && !specifier.startsWith('node:')) {
      return { url: dependencyUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === sourceUrl) return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl }), shortCircuit: true };
    return nextLoad(url, context);
  }
});
const { VoiceDomainToolPorts } = await import(sourceUrl);
const sid = 'audit-session';
const context = {
  claims: { voiceSessionId: sid, resourceScopeId: 'audit-scope', leaseEpoch: 1, routeProfileVersion: 1, servicePrincipalId: 'audit-principal' },
  trustedContext: { executionRef: 'audit-execution', voiceSessionId: sid, sourceUtteranceRefs: ['audit-utterance'], leaseEpoch: 1, inputEpoch: 1 },
  authorizedOrderIds: ['audit-order'],
  verifiedCallScope: { lineBindingId: 'audit-line', resourceScope: { brandId: 'audit-brand', runtimeMapping: {} } },
  signal: new AbortController().signal
};
function fixture(proposal, replay = false) {
  let createCaseCalls = 0, refundCalls = 0, cancelCalls = 0, otpCalls = 0;
  const repo = {
    findSessionById: async () => ({ voiceSessionId: sid, callId: 'audit-call' }),
    bindIntentResource: async () => {}, upsertCallResourceLink: async () => {}, appendApplicationEvent: async () => {},
    listActiveIdentityGrants: async () => [{ grantRef: 'audit-grant', allowedResourceRefs: ['audit-order'], expiresAt: '2099-01-01T00:00:00Z', revokedAt: null }]
  };
  const confirmation = { respondToProposalConfirmation: async input => {
    if (replay) return { ok: true, status: 'accepted', proposal, confirmationId: 'audit-confirmation', idempotentReplay: true, recoveredReceipt: { state: 'succeeded', operationRef: proposal.operationRef, resourceRef: 'already-created-case' } };
    const executionResult = await input.onConfirmed({ query: async () => { throw new Error('Unexpected outer transaction query'); } }, proposal, 'audit-confirmation');
    return { ok: true, status: 'accepted', proposal, confirmationId: 'audit-confirmation', executionResult };
  } };
  const booking = { repository: repo, confirmation };
  const domain = {
    complaints: { createComplaintCase: async () => ({ caseNo: `new-case-${++createCaseCalls}` }) },
    paymentRefund: { executeVoicePolicyRefund: async () => { refundCalls++; return { refundId: 'audit-refund', amountMinor: 100, success: true }; } },
    ownedMobility: { getOrderForRead: async () => { throw new Error('Controlled read failure'); }, cancelOwnedOrder: async () => { cancelCalls++; return { orderId: 'audit-order', status: 'cancelled' }; } },
    otp: new Proxy({}, { get() { return async () => { otpCalls++; return {}; }; } })
  };
  const make = () => new VoiceDomainToolPorts({}, undefined, undefined, booking, undefined, undefined, domain);
  return { make, counts: () => ({ createCaseCalls, refundCalls, cancelCalls, otpCalls }) };
}
const proposalBase = { proposalRef: 'audit-proposal', proposalId: 'audit-proposal-id', taskRef: 'audit-task', intentId: 'audit-intent', operationRef: 'audit-operation', status: 'consumed', policyVersion: 'audit-policy' };
const confirmationCall = { name: 'respond_to_confirmation', args: { proposal_ref: 'audit-proposal', decision: 'confirm' } };
const replay = fixture({ ...proposalBase, effect: 'create_customer_case', payload: { category: 'general_inquiry', description: 'Synthetic audit case' } }, true);
const replayResults = [];
for (let i = 0; i < 2; i++) replayResults.push(await replay.make().executeToolCall(confirmationCall, context));
const identity = fixture(proposalBase);
const begin = await identity.make().executeToolCall({ name: 'begin_identity_verification', args: { purpose: 'booking_access', method: 'sms_otp', target: { kind: 'claimed_contact', phone: '+886900000001' } } }, context);
const complete = await identity.make().executeToolCall({ name: 'complete_identity_verification', args: { challenge_ref: begin.data.challenge_ref, code: '123456' } }, context);
const refund = fixture({ ...proposalBase, effect: 'execute_policy_refund', amountMinor: 100, payload: { bookingRef: 'audit-order', grantRef: 'audit-grant', reason: 'Synthetic audit refund', policyAutoMaxMinor: 500, refundableAmountMinor: 100 } });
const refundResult = await refund.make().executeToolCall(confirmationCall, context);
const cancellation = fixture({ ...proposalBase, effect: 'cancel_booking', amountMinor: 100, payload: { bookingRef: 'audit-order', expectedAggregateVersion: 1, reason: 'Synthetic cancellation', feeKnown: true, feeMinor: 100 } });
const cancelResult = await cancellation.make().executeToolCall(confirmationCall, context);
console.log(JSON.stringify({
  source_commit: '56aa5fa16f571559016e13d3b6448fb303658cfc', source_path: 'apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts', source_sha256: sourceHash, runtime: process.version,
  evidence_kind: 'production_domain_port_consumer_probe_with_controlled_upstream_and_io',
  limits: 'No real DB, OTP, PSP, telephone, or full confirmation transaction was executed. Only the real domain ports handlers/effects were exercised.',
  recovered_confirmation_replay: { expected_new_case_effect_calls: 0, observed: replay.counts(), returned_case_refs: replayResults.map(r => r.data.case_ref) },
  identity_cross_request: { begin_outcome: begin.outcome, complete_outcome: complete.outcome, complete_error: complete.error_code, observed: identity.counts(), note: 'Second port instance matches controller per-request construction; injected OTP boundary never called.' },
  refund_policy_limit_removed: { current_runtime_mapping: {}, prior_proposal_limit: 500, expected_refund_effect_calls: 0, observed: refund.counts(), outcome: refundResult.outcome },
  cancellation_read_failure: { expected_cancel_effect_calls: 0, observed: cancellation.counts(), outcome: cancelResult.outcome }
}, null, 2));
