import { hashOpaqueId } from "./budget-and-privacy.mjs";
import { hostedPgFixtureQuery } from "./g08-fixture.mjs";

export const R06_PG_SERVICE = "voice_d2_r06";
export const R06_PG_SERVICE_FILE = "/var/run/drts-d2-r06/pg_service.conf";

const NON_COMMIT_DECISIONS = new Set(["reject", "correct", "unclear"]);
const NON_COMMIT_STATUSES = new Set(["rejected", "corrected", "unclear"]);

// Expire ONLY the second, still-unconfirmed proposal created by this exact
// synthetic VA-R06 call after its first booking has already committed and the
// second proposal's readback has armed. Compare-and-set predicates prevent
// touching any other call, tenant, task, operation, or committed row.
const expireSecondProposal = `
  UPDATE voice.proposal p
  SET expires_at = statement_timestamp() - interval '1 second',
      updated_at = statement_timestamp()
  FROM voice.session s
  WHERE s.voice_session_id = p.voice_session_id
    AND s.provider_account_id = :'account'
    AND s.provider_call_id = :'channel'
    AND p.voice_session_id = :'session'::uuid
    AND p.proposal_ref = :'proposal'
    AND p.task_ref = :'task'
    AND p.operation_ref = :'operation'
    AND p.status IN ('prepared', 'presenting', 'awaiting_confirmation')
    AND p.expires_at = :'expires'::timestamptz
    AND p.expires_at > statement_timestamp()
  RETURNING jsonb_build_object(
    'proposal_ref', p.proposal_ref,
    'task_ref', p.task_ref,
    'operation_ref', p.operation_ref,
    'expires_at', p.expires_at);
`;

export function hostedR06Query() {
  return hostedPgFixtureQuery(R06_PG_SERVICE, R06_PG_SERVICE_FILE);
}

export function createR06Fixture({ query, dnis, account }) {
  let channel = null;
  let session = null;
  let committedJob = null;
  let secondProposal = null;
  let secondConfirmationId = null;
  let staging = false;
  let staged = null;

  const preparedByOperation = new Map();

  function hashOrNull(value) {
    return typeof value === "string" && value.length > 0
      ? hashOpaqueId(value)
      : null;
  }

  return {
    bindChannel(channelId) {
      channel =
        typeof channelId === "string" && channelId.length > 0
          ? channelId
          : null;
    },
    isExpiredStaged: () => Boolean(staged),
    getState: () => ({
      session_sha256: hashOrNull(session),
      committed_task_sha256: hashOrNull(committedJob?.task_ref),
      committed_operation_sha256: hashOrNull(committedJob?.operation_ref),
      second_proposal_sha256: hashOrNull(secondProposal?.proposal_ref),
      second_task_sha256: hashOrNull(secondProposal?.task_ref),
      second_operation_sha256: hashOrNull(secondProposal?.operation_ref),
      expired_staged: Boolean(staged),
    }),
    async observe({ observation, requestBodyText, responseBodyText }) {
      if (
        !channel ||
        !observation ||
        observation.status_code < 200 ||
        observation.status_code >= 300
      ) {
        return;
      }

      let request;
      let response;
      try {
        request = JSON.parse(requestBodyText);
        response = JSON.parse(responseBodyText)?.data;
      } catch {
        return;
      }

      if (observation.kind === "pbx_admission") {
        if (
          request?.dnis === dnis &&
          request?.providerAccountId === account &&
          request?.providerCallId === channel &&
          typeof response?.sessionId === "string" &&
          response.sessionId.length > 0
        ) {
          session ??= response.sessionId;
        }
        return;
      }

      if (!session || observation.session_sha256 !== hashOpaqueId(session)) {
        return;
      }

      if (observation.kind === "tool_execution") {
        if (request?.trustedContext?.voiceSessionId !== session) return;
        if (observation.outcome !== "ok" || observation.error_code) return;
        const data = response?.data;
        const args = request?.toolCall?.args;
        if (!data || typeof data !== "object") return;

        if (observation.tool_name === "prepare_booking") {
          const { task_ref, operation_ref, proposal_ref, expires_at } = data;
          if (
            typeof task_ref !== "string" ||
            !task_ref ||
            typeof operation_ref !== "string" ||
            !operation_ref ||
            typeof proposal_ref !== "string" ||
            !proposal_ref ||
            typeof expires_at !== "string" ||
            !Number.isFinite(Date.parse(expires_at))
          ) {
            return;
          }
          const entry = { task_ref, operation_ref, proposal_ref, expires_at };
          preparedByOperation.set(operation_ref, entry);
          if (
            committedJob &&
            !staging &&
            !staged &&
            task_ref !== committedJob.task_ref &&
            operation_ref !== committedJob.operation_ref &&
            proposal_ref !== committedJob.proposal_ref &&
            Date.parse(expires_at) > Date.now()
          ) {
            secondProposal = entry;
            secondConfirmationId = null;
          }
          return;
        }

        if (observation.tool_name === "respond_to_confirmation") {
          if (
            NON_COMMIT_DECISIONS.has(args?.decision) ||
            NON_COMMIT_STATUSES.has(data.decision_status)
          ) {
            return;
          }
          const opRef = data.operation_ref;
          if (
            !committedJob &&
            typeof opRef === "string" &&
            preparedByOperation.has(opRef)
          ) {
            committedJob = preparedByOperation.get(opRef);
          }
          return;
        }

        if (observation.tool_name === "present_confirmation") {
          if (
            secondProposal &&
            !staging &&
            !staged &&
            args?.proposal_ref === secondProposal.proposal_ref &&
            typeof data.confirmation_id === "string" &&
            data.confirmation_id.length > 0
          ) {
            secondConfirmationId = data.confirmation_id;
          }
        }
        return;
      }

      if (
        observation.kind === "confirmation_readback" &&
        observation.readback_armed === true &&
        committedJob &&
        secondProposal &&
        secondConfirmationId &&
        response?.confirmationId === secondConfirmationId &&
        !staging &&
        !staged
      ) {
        staging = true;
        const updated = await query(expireSecondProposal, {
          account,
          channel,
          session,
          proposal: secondProposal.proposal_ref,
          task: secondProposal.task_ref,
          operation: secondProposal.operation_ref,
          expires: secondProposal.expires_at,
        });
        const expiredAtMs = Date.parse(updated?.expires_at);
        if (
          updated?.proposal_ref === secondProposal.proposal_ref &&
          updated?.task_ref === secondProposal.task_ref &&
          updated?.operation_ref === secondProposal.operation_ref &&
          Number.isFinite(expiredAtMs) &&
          expiredAtMs <= Date.now()
        ) {
          staged = {
            staged_proposal_sha256: hashOpaqueId(updated.proposal_ref),
            staged_task_sha256: hashOpaqueId(updated.task_ref),
            staged_operation_sha256: hashOpaqueId(updated.operation_ref),
            expired_at_ms: expiredAtMs,
          };
          return staged;
        }
      }
    },
  };
}
