/** Memory boundaries only. No SQL emulator, network, order writer or provider client. */
import type { OwnedOrderRecord, PreparedProposal, VoiceAgentToolCall, VoiceProposalEffect, VoiceToolExecutionResult } from '@drts/contracts';
import { VoiceDomainToolPorts } from '../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports';
import type { VoiceBookingRepository } from '../../../apps/api/src/modules/voice-booking/voice-booking.repository';
import { InMemoryVoiceConfirmationSlotStore, createVoiceConfirmationPort } from '../../../apps/api/src/modules/voice-booking/voice-confirmation.service';
import type { VoiceVerifiedExecutionContext } from '../../../apps/api/src/modules/voice-booking/voice-customer-service-ports';

export const SID = 'synthetic-replay-session';
export function context(ref = 'utt-synthetic'): VoiceVerifiedExecutionContext {
  return {
    trusted: { voiceSessionId: SID, resourceScopeId: 'synthetic-scope', routeProfileVersion: 1,
      controlOwner: 'ai', leaseEpoch: 1, sessionVersion: 1, providerConnectionGeneration: 1,
      providerResponseId: 'synthetic-response', providerCallId: 'synthetic-call', executionRef: ref,
      sourceUtteranceRefs: [ref], confirmationEvidenceRef: ref, inputEpoch: 1, lastProcessedInputSequence: 100 },
    conversationMode: 'active', grant: null, activeTaskRef: 'synthetic-task',
  };
}
export type Observation = { tool: string; input: unknown; output: unknown; effects: unknown[] };
export function confirmationSeam() {
  const store = new InMemoryVoiceConfirmationSlotStore();
  store.seedSession(SID);
  let now = Date.now();
  const port = createVoiceConfirmationPort({ store, now: () => now });
  const effects: { effect: VoiceProposalEffect; proposalRef: string; resourceRef: string }[] = [];
  let current: PreparedProposal | undefined;
  function seed(effect: VoiceProposalEffect, ref: string, readback: string, ttl = 120_000) {
    current = { proposalRef: ref, proposalVersion: 1, taskRef: 'synthetic-task', operationRef: `op-${ref}`,
      effect, resourceRefs: [], payloadHash: 'synthetic-payload-hash', resourceVersions: {},
      policyVersion: 'synthetic-policy-v1', locationEvidenceRefs: [], authoritativeReadback: readback,
      readbackVersion: 'v1', confirmationPurpose: effect, expiresAt: new Date(now + ttl).toISOString() };
    store.seedProposal(SID, current, current.expiresAt);
    return current;
  }
  async function present(proposal = current!) {
    return port.presentConfirmation({ proposal_ref: proposal.proposalRef }, context());
  }
  async function playback(sequence: number) {
    const slot = await store.getSlotByProposal(SID, current!.proposalRef);
    return port.markPlaybackCompleted({ voiceSessionId: SID, proposalRef: current!.proposalRef,
      readbackPlaybackId: slot!.readbackPlaybackId, playbackGeneration: 1, armedAfterPlaybackSeq: sequence });
  }
  async function respond(ref: string, sequence: number, decision: 'confirm' | 'correct' | 'unclear' | 'reject', opts: {
    echoFiltered?: boolean; startedAfter?: number; evidence?: boolean; proposal?: PreparedProposal;
  } = {}) {
    const proposal = opts.proposal ?? current!;
    if (opts.evidence !== false) store.seedUtteranceEvidence({ evidenceRef: ref, voiceSessionId: SID,
      callerLegId: 'synthetic-caller-leg', inputItemId: ref, inputSequence: sequence,
      echoFiltered: opts.echoFiltered ?? true, startedAfterPlaybackSeq: opts.startedAfter ?? sequence,
      capturedAt: new Date(now).toISOString() });
    return port.respondToConfirmation({ proposal_ref: proposal.proposalRef, decision }, context(ref), {
      effect: proposal.effect,
      // This is the external effect boundary of the production confirmation contract,
      // NOT createVoiceOrder, a DB receipt, refund execution or a successful journey.
      executeConfirmedEffect: async () => {
        const effect = { effect: proposal.effect, proposalRef: proposal.proposalRef, resourceRef: `synthetic-boundary-${effects.length + 1}` };
        effects.push(effect);
        return { operationRef: proposal.operationRef, taskRef: proposal.taskRef, actionKey: proposal.operationRef,
          effect: proposal.effect, state: 'succeeded', resourceType: 'synthetic_confirmation_boundary',
          resourceRef: effect.resourceRef, receiptVersion: 1, updatedAt: new Date(now).toISOString() };
      },
    });
  }
  return { store, port, effects, seed, present, playback, respond, advance: (ms: number) => { now += ms; }, current: () => current };
}

export function domainSeam(verified: boolean) {
  const proposals: Record<string, unknown>[] = [];
  const orders = new Map<string, OwnedOrderRecord>();
  let sequence = 0;
  const grants: Record<string, unknown>[] = [];
  const reads: string[] = [];
  const repository = {
    findSessionById: async () => ({ voiceSessionId: SID, resourceScopeId: 'synthetic-scope', controlOwner: 'ai', conversationMode: 'active', leaseEpoch: 1 }),
    findResolvedLocationByRef: async (_sid: string, ref: string) => ref.startsWith('synthetic-location-') ? ({ address: {
      address: ref, normalizedAddress: ref, lat: 25.04, lng: 121.51, coordinateSource: 'provider_candidate', geocodeConfidence: 'exact' } }) : null,
    createOrGetTaskIntent: async (input: Record<string, unknown>) => ({ ...input, intentId: `synthetic-intent-${++sequence}` }),
    createProposal: async (input: Record<string, unknown>) => { const p = { ...input, proposalId: `synthetic-proposal-${sequence}`, status: 'prepared' }; proposals.push(p); return p; },
    listActiveIdentityGrants: async (_sid: string, purpose?: string) => grants.filter(g => !purpose || purpose === g.purpose),
    listCallResourceLinks: async () => [],
  };
  const ports = new VoiceDomainToolPorts({} as never, undefined, undefined, {
    repository: repository as unknown as VoiceBookingRepository, sessions: {} as never, contacts: {} as never,
    drafts: {} as never, confirmation: {} as never, credential: 'synthetic',
  }, undefined, undefined, {
    ownedMobility: { getOrderForRead: async (ref: string) => { reads.push(ref); return orders.get(ref) ?? null; } } as never,
    // Deliberately no refund evaluator / PSP mock: an authorization failure must
    // stop before this trap; authorized eligibility needs the real DB fixture.
    paymentRefund: { evaluateVoiceRefundEligibility: async () => { throw new Error('REAL_PAYMENT_DB_REQUIRED'); } } as never,
    complaints: { getComplaintCaseForOps: async () => null } as never,
  });
  function addOrder(ref: string, overrides: Partial<OwnedOrderRecord> = {}) {
    const order = { orderId: ref, orderNo: ref, orderDomain: 'owned', orderSource: 'phone',
      status: 'created', aggregateVersion: 1, runtimeProfileCode: 'ordinary_taxi', serviceBucket: 'standard_taxi',
      pickup: { address: 'synthetic pickup', lat: 25.04, lng: 121.51 }, dropoff: { address: 'synthetic dropoff', lat: 25.05, lng: 121.52 },
      createdAt: new Date().toISOString(), ...overrides } as OwnedOrderRecord;
    orders.set(ref, order);
    return order;
  }
  async function call(call: VoiceAgentToolCall, authorized = verified ? [...orders.keys()] : []): Promise<VoiceToolExecutionResult> {
    const trusted = context(`synthetic-exec-${++sequence}`).trusted;
    return ports.executeToolCall(call, {
      claims: { iss: 'drts_voice_capability_issuer', aud: 'voice-tool-gateway', exp: Math.floor(Date.now()/1000)+300,
        iat: Math.floor(Date.now()/1000), servicePrincipalId: 'synthetic-worker', voiceSessionId: SID,
        resourceScopeId: 'synthetic-scope', routeProfileVersion: 1, leaseEpoch: 1, scopes: ['session_execute'] },
      trustedContext: trusted, authorizedOrderIds: authorized, signal: new AbortController().signal,
      verifiedCallScope: { lineBindingId: 'synthetic-line', resourceScope: { brandId: 'synthetic-brand', runtimeMapping: {} } },
    });
  }
  return { call, addOrder, orders, proposals, grants, reads };
}
