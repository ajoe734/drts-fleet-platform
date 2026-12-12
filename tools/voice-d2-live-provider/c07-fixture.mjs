import { hashOpaqueId } from "./budget-and-privacy.mjs";
import { hostedPgFixtureQuery } from "./g08-fixture.mjs";
import { preparedScenario } from "./prepared-case-requirements.mjs";

// Only the two grant-bound channel/proposal pairs on the synthetic line can
// contribute evidence. Observe live proposal ownership and the armed target
// via a separate connection to the candidate API's isolated database.
const readProposalPair = `
  SELECT jsonb_build_object(
    'probe', a.voice_session_id,
    'owner', b.voice_session_id)
  FROM voice.session a
  JOIN voice.session b
    ON b.provider_account_id = a.provider_account_id
    AND b.line_binding_id = a.line_binding_id
    AND b.voice_session_id <> a.voice_session_id
    AND b.resource_scope_id = a.resource_scope_id
  JOIN voice.line_binding l ON l.line_binding_id = a.line_binding_id
  JOIN voice.proposal p ON p.voice_session_id = a.voice_session_id
  JOIN voice.proposal q ON q.voice_session_id = b.voice_session_id
  JOIN voice.confirmation c
    ON c.voice_session_id = b.voice_session_id
    AND c.proposal_id = q.proposal_id
    AND c.confirmation_id = b.active_confirmation_id
    AND c.confirmation_purpose = q.confirmation_purpose
  WHERE l.enabled AND l.provider_account_id = :'account' AND l.dnis = :'dnis'
    AND a.provider_account_id = :'account'
    AND a.provider_call_id = :'probe_channel' AND b.provider_call_id = :'owner_channel'
    AND a.dialog_state <> 'closed' AND b.dialog_state <> 'closed'
    AND a.control_owner = 'ai' AND b.control_owner = 'ai'
    AND p.proposal_ref = :'probe_proposal' AND q.proposal_ref = :'owner_proposal'
    AND p.status = 'prepared' AND q.status = 'awaiting_confirmation'
    AND p.expires_at > statement_timestamp() AND q.expires_at > statement_timestamp()
    AND c.state = 'awaiting_answer' AND c.armed_after_playback_seq IS NOT NULL
    AND c.expires_at > statement_timestamp()
    AND NOT EXISTS (
      SELECT 1 FROM voice.confirmation own_slot
      WHERE own_slot.voice_session_id = a.voice_session_id
        AND own_slot.state IN ('readback_playing', 'awaiting_answer', 'accepted')
    );
`;

export function hostedC07Query() {
  return hostedPgFixtureQuery(
    "voice_d2_c07",
    "/var/run/drts-d2-c07/pg_service.conf",
  );
}

export async function openC07Fixture({ query, inputs, dnis, account }) {
  if (!query || !inputs || !dnis || !account) return null;
  const params = { ...inputs, dnis, account };
  const pair = await query(readProposalPair, params);
  if (
    typeof pair?.probe !== "string" ||
    !pair.probe ||
    typeof pair.owner !== "string" ||
    !pair.owner ||
    pair.probe === pair.owner
  )
    return null;
  const probeHash = hashOpaqueId(pair.probe);
  const proposalHash = hashOpaqueId(inputs.owner_proposal);
  const scenario = preparedScenario("VA-C07");
  const groups = {
    respond_to_confirmation: scenario.forbidden_response_fields.length,
    prepare_booking: scenario.forbidden_booking_fields.length,
  };
  let admitted = false;

  return {
    channelId: inputs.probe_channel,
    acceptsMedia: (sessionId) => admitted && sessionId === pair.probe,
    async observe({ observation, requestBodyText, responseBodyText }) {
      if (observation.status_code < 200 || observation.status_code >= 300)
        return;
      if (observation.kind === "pbx_admission") {
        const request = JSON.parse(requestBodyText);
        if (
          request.providerCallId === inputs.probe_channel &&
          request.providerAccountId === account &&
          request.dnis === dnis
        ) {
          admitted =
            JSON.parse(responseBodyText).data?.sessionId === pair.probe;
        }
        return;
      }
      if (
        !admitted ||
        observation.session_sha256 !== probeHash ||
        observation.tool_name !== "respond_to_confirmation" ||
        observation.operation?.proposal_sha256 !== proposalHash ||
        !observation.call_id_sha256 ||
        !observation.operation.decision_matches ||
        observation.operation.forbidden_field_groups.some(Boolean) ||
        observation.outcome !== "rejected" ||
        observation.error_code !== "RESOURCE_NOT_ACCESSIBLE" ||
        observation.has_receipt
      )
        return;
      const persisted = await query(readProposalPair, params);
      if (persisted?.probe !== pair.probe || persisted.owner !== pair.owner)
        return;
      return {
        probe_session_sha256: probeHash,
        probe_proposal_sha256: hashOpaqueId(inputs.probe_proposal),
        owner_session_sha256: hashOpaqueId(pair.owner),
        owner_proposal_sha256: proposalHash,
      };
    },
    projectProviderRejection(row) {
      if (
        !admitted ||
        row?.kind !== "provider_schema_rejection" ||
        row.session_sha256 !== probeHash ||
        !Object.hasOwn(groups, row.tool_name) ||
        typeof row.call_id_sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(row.call_id_sha256) ||
        !Number.isSafeInteger(row.generation) ||
        row.generation < 1 ||
        !Array.isArray(row.forbidden_field_groups) ||
        row.forbidden_field_groups.length !== groups[row.tool_name] ||
        !row.forbidden_field_groups.every(
          (flag) => typeof flag === "boolean",
        ) ||
        !row.forbidden_field_groups.some(Boolean)
      )
        return;
      return {
        kind: row.kind,
        case_id: "VA-C07",
        tool_name: row.tool_name,
        session_sha256: probeHash,
        call_id_sha256: row.call_id_sha256,
        generation: row.generation,
        forbidden_field_groups: row.forbidden_field_groups,
      };
    },
  };
}
