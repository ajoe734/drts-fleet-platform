import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { hashOpaqueId } from "./budget-and-privacy.mjs";

const serviceFile = "/var/run/drts-d2-g08/pg_service.conf";
const provider = "google";

// Change only the fixture columns on the fresh, unresolved row returned by
// this call's real provider search. Swap existing objects, retaining their refs
// and identity. The compare-and-set predicates protect concurrent tool writes.
const expireAndReorder = `
  UPDATE voice.location_task l
  SET expires_at = statement_timestamp() - interval '1 second',
      candidates = jsonb_set(
        jsonb_set(l.candidates, '{0}', l.candidates->1, false),
        '{1}', l.candidates->0, false)
  FROM voice.session s
  WHERE s.voice_session_id = l.voice_session_id
    AND s.provider_account_id = :'account'
    AND s.provider_call_id = :'channel'
    AND l.voice_session_id = :'session'::uuid
    AND l.task_ref = :'task' AND l.location_task_ref = :'location_task'
    AND l.field = 'pickup' AND l.resolution_state = 'selection_required'
    AND l.location_ref IS NULL AND l.selected_candidate_ref IS NULL
    AND l.resolution_version = :'version'::integer
    AND l.expires_at = :'expires'::timestamptz
    AND l.expires_at > statement_timestamp()
    AND l.candidates->0->>'candidate_ref' = :'selected'
    AND l.candidates->1->>'candidate_ref' = :'alternative'
    AND l.candidates->0->>'provider' = :'provider'
    AND l.candidates->1->>'provider' = :'provider'
    AND l.candidates->0->>'placeId' <> l.candidates->1->>'placeId'
    AND l.candidates->0->>'placeId' <> '' AND l.candidates->1->>'placeId' <> ''
  RETURNING jsonb_build_object(
    'expires_at', l.expires_at, 'version', l.resolution_version,
    'first_ref', l.candidates->0->>'candidate_ref',
    'second_ref', l.candidates->1->>'candidate_ref',
    'first_place', l.candidates->0->>'placeId',
    'second_place', l.candidates->1->>'placeId');
`;

// A second connection observes the product write. Read the actual provider
// address's place ID because resolved_location.placeId can fall back to the
// original candidate even when the provider response omits it.
const readback = `
  SELECT jsonb_build_object(
    'expires_at', expires_at, 'version', resolution_version,
    'selected_ref', selected_candidate_ref, 'location', location_ref,
    'provider_place', resolved_location->'address'->>'placeId',
    'provider_coordinates', resolved_location->'address'->>'coordinateSource' = 'provider_candidate')
  FROM voice.location_task
  WHERE voice_session_id = :'session'::uuid
    AND task_ref = :'task' AND location_task_ref = :'location_task'
    AND field = 'pickup';
`;

export function hostedG08Query() {
  return hostedPgFixtureQuery("voice_d2_g08", serviceFile);
}

export function hostedPgFixtureQuery(service, serviceFile) {
  if (!existsSync(serviceFile)) return null;
  return (sql, bindings = {}) =>
    new Promise((resolve, reject) => {
      const args = [
        "-XAtq",
        "-w",
        "-v",
        "ON_ERROR_STOP=1",
        ...Object.entries(bindings).flatMap(([key, value]) => [
          "-v",
          `${key}=${value}`,
        ]),
      ];
      const child = execFile(
        "psql",
        args,
        {
          env: {
            PATH: process.env.PATH,
            PGSERVICE: service,
            PGSERVICEFILE: serviceFile,
            PGCONNECT_TIMEOUT: "2",
            PGOPTIONS: "-c statement_timeout=2000",
          },
          timeout: 4000,
          maxBuffer: 16 * 1024,
        },
        (error, stdout) => {
          try {
            if (error) throw error;
            resolve(stdout.trim() ? JSON.parse(stdout) : null);
          } catch {
            reject(new Error("fixture_database_unavailable"));
          }
        },
      );
      child.stdin.on("error", () => {});
      child.stdin.end(sql);
    });
}

export function createG08Fixture({ query, dnis, account }) {
  let channel;
  let session;
  let staging = false;
  let staged;
  let selected = false;

  return {
    bindChannel(channelId) {
      channel = channelId;
    },
    isStaged: () => Boolean(staged),
    async observe({
      observation,
      requestBodyText,
      responseBodyText,
      startedAt,
    }) {
      if (
        !channel ||
        observation.status_code < 200 ||
        observation.status_code >= 300
      )
        return;
      const request = JSON.parse(requestBodyText);
      const response = JSON.parse(responseBodyText).data;
      if (observation.kind === "pbx_admission") {
        if (
          request.dnis === dnis &&
          request.providerAccountId === account &&
          request.providerCallId === channel &&
          typeof response?.sessionId === "string"
        )
          session ??= response.sessionId;
        return;
      }
      const operation = observation.operation;
      if (
        !session ||
        request.trustedContext?.voiceSessionId !== session ||
        observation.session_sha256 !== hashOpaqueId(session) ||
        !observation.call_id_sha256 ||
        observation.tool_name !== "resolve_location" ||
        operation?.field !== "pickup"
      )
        return;

      const args = request.toolCall.args;
      if (operation.mode === "search" && !staging) {
        const data = response?.data;
        const [first, second] = data?.candidates ?? [];
        if (
          observation.outcome !== "needs_input" ||
          args.task_ref !== undefined ||
          !operation.task ||
          !operation.location_task ||
          !operation.result_version ||
          operation.expires_ms <= operation.response_ms ||
          !first?.candidate_ref ||
          !second?.candidate_ref ||
          first.candidate_ref === second.candidate_ref
        )
          return;
        staging = true;
        const scope = {
          session,
          task: data.task_ref,
          location_task: data.location_task_ref,
        };
        const seeded = await query(expireAndReorder, {
          ...scope,
          account,
          channel,
          provider,
          version: data.resolution_version,
          expires: data.expires_at,
          selected: first.candidate_ref,
          alternative: second.candidate_ref,
        });
        const appliedAt = Date.now();
        const expiresAt = Date.parse(seeded?.expires_at);
        if (
          seeded?.version === data.resolution_version &&
          seeded.first_ref === second.candidate_ref &&
          seeded.second_ref === first.candidate_ref &&
          seeded.first_place &&
          seeded.second_place &&
          seeded.first_place !== seeded.second_place &&
          expiresAt <= appliedAt
        ) {
          staged = {
            scope,
            appliedAt,
            expiresAt,
            seeded,
            searchCall: observation.call_id_sha256,
          };
        }
        return;
      }

      if (
        !staged ||
        selected ||
        operation.mode !== "select" ||
        args.location_task_ref !== staged.scope.location_task ||
        args.candidate_ref !== staged.seeded.second_ref ||
        args.expected_resolution_version !== staged.seeded.version ||
        startedAt < staged.appliedAt ||
        observation.call_id_sha256 === staged.searchCall
      )
        return;
      selected = true;
      const saved = await query(readback, staged.scope);
      const placeHash = (place) =>
        typeof place === "string" && place
          ? hashOpaqueId(
              JSON.stringify([session, staged.scope.location_task, place]),
            )
          : null;
      return {
        search_call_sha256: staged.searchCall,
        stale_version: staged.seeded.version,
        stale_expires_ms: staged.expiresAt,
        select_started_ms: startedAt,
        selected_place_sha256: placeHash(staged.seeded.second_place),
        reordered_first_place_sha256: placeHash(staged.seeded.first_place),
        persisted_candidate_sha256: saved?.selected_ref
          ? hashOpaqueId(saved.selected_ref)
          : null,
        persisted_location_sha256: saved?.location
          ? hashOpaqueId(saved.location)
          : null,
        persisted_version: Number.isSafeInteger(saved?.version)
          ? saved.version
          : null,
        persisted_expires_ms: Date.parse(saved?.expires_at) || null,
        resolved_place_sha256:
          saved?.provider_coordinates === true
            ? placeHash(saved.provider_place)
            : null,
      };
    },
  };
}
