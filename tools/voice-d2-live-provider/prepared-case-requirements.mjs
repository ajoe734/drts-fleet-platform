import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// These three inputs have their own acceptance owners and funding decisions.
// Keeping this list separate preserves the original eight-case hosted scope.
export const PREPARED_CASE_IDS = Object.freeze(["VA-C07", "VA-G08", "VA-G11"]);
const SCENARIOS = "tests/fixtures/voice-no-pbx-acceptance/scenario-inputs.json";
const CATALOG = "tests/fixtures/voice-customer-service/cases-86.json";
const CURRENT_CANDIDATE_URL = new URL(
  "./current-candidate.json",
  import.meta.url,
);
const PREPARED_SHA256 =
  "89d9d3e1caab240335a4df04dfbcdd3c7956fecfe661bf6b039e2e000d0d4f94";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Read only the checked-in preparer inputs. Public output contains the source
// references and hashes, never the fixture utterances, location or session IDs.
function loadPreparedCases(requested) {
  const selected = requested.filter((id) => PREPARED_CASE_IDS.includes(id));
  if (!selected.length) return [];
  try {
    const read = (path) =>
      readFileSync(new URL("../../" + path, import.meta.url));
    const fixture = read(SCENARIOS);
    if (digest(fixture) !== PREPARED_SHA256) throw new Error();
    const prepared = JSON.parse(fixture);
    const source = read(CATALOG);
    const catalogSha256 = digest(source);
    const catalog = JSON.parse(source);
    if (
      prepared.source !== CATALOG ||
      !prepared.synthetic ||
      !prepared.pii_redacted
    ) {
      throw new Error();
    }
    return selected.map((case_id) => {
      const matches = catalog.cases.filter((row) => row.case_id === case_id);
      const input = prepared.cases.find((row) => row.case_id === case_id);
      if (
        matches.length !== 1 ||
        !input ||
        !matches[0].required_evidence_levels.includes(
          "D2_formal_composition_live_provider",
        ) ||
        matches[0].required_environment.telephony_pbx !== "not_required"
      )
        throw new Error();
      const spec = matches[0];
      const needsGeo =
        spec.required_environment.geo_provider !== "not_required";
      return {
        input,
        requirements: {
          case_id,
          input_file: SCENARIOS,
          input_file_sha256: PREPARED_SHA256,
          catalog_sha256: catalogSha256,
          // Include the shared candidate list only for the two Geo cases.
          case_input_sha256: digest(
            JSON.stringify({
              scenario: input,
              ...(needsGeo ? { geo_candidates: prepared.geo_candidates } : {}),
            }),
          ),
          required_tools: spec.reproducible_inputs.expected_tools,
          required_domain_outcome: spec.expected_effects.domain_and_db_receipt,
          required_native_provider:
            spec.required_environment.native_voice_provider,
          required_database: spec.required_environment.database,
          required_geo_provider: spec.required_environment.geo_provider,
          critical_evidence_keys: spec.critical_evidence_keys,
          transport: prepared.hosted_handoff.transport,
          manifest_fields: prepared.hosted_handoff.required_manifest_fields,
          database_evidence: prepared.hosted_handoff.real_db_evidence,
          status: "not_run",
          evidence_refs: [],
        },
      };
    });
  } catch {
    throw new Error("prepared_case_inputs_invalid");
  }
}

export function preparedCaseRequirements(requested) {
  return loadPreparedCases(requested).map(({ requirements }) => requirements);
}

// Only the caller and the private wire projection consume fixture contents.
export function preparedScenario(caseId) {
  return loadPreparedCases([caseId])[0]?.input;
}

function denied() {
  throw new Error("separate_case_authorization_required");
}

function validateCurrentCandidate(candidate) {
  if (
    !candidate ||
    typeof candidate !== "object" ||
    Array.isArray(candidate) ||
    Object.getPrototypeOf(candidate) !== Object.prototype ||
    Object.keys(candidate).length !== 2 ||
    !Object.hasOwn(candidate, "release") ||
    !Object.hasOwn(candidate, "candidate_sha") ||
    typeof candidate.release !== "string" ||
    !/^F(?:[1-9]\d*)?$/.test(candidate.release) ||
    typeof candidate.candidate_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(candidate.candidate_sha)
  )
    denied();
  return Object.freeze({
    release: candidate.release,
    candidate_sha: candidate.candidate_sha,
  });
}

// Always read the checked-in candidate registry beside this module.
export function readCurrentCandidate() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CURRENT_CANDIDATE_URL, "utf8"));
  } catch {
    denied();
  }
  return validateCurrentCandidate(parsed);
}

// Pure grant validation helper so tests can exercise candidate transitions
// without mutating or overriding the official registry entrypoint.
export function validatePreparedGrant(
  candidateSha,
  cases,
  registeredCandidate,
  env = process.env,
) {
  const candidate = validateCurrentCandidate(registeredCandidate);
  if (!Array.isArray(cases)) denied();
  const encoded = env.D2_PREPARED_GRANT_BASE64;
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) denied();
  let receipt;
  try {
    receipt = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    denied();
  }
  const sha = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  const geo = cases.some((id) => id === "VA-G08" || id === "VA-G11");
  if (
    !receipt ||
    typeof receipt !== "object" ||
    Array.isArray(receipt) ||
    receipt.release !== candidate.release ||
    candidateSha !== candidate.candidate_sha ||
    receipt.candidate_sha !== candidate.candidate_sha ||
    !/^[0-9a-f]{40}$/.test(env.TOOL_SHA ?? "") ||
    receipt.tool_sha !== env.TOOL_SHA ||
    !Array.isArray(receipt.cases) ||
    JSON.stringify(receipt.cases) !== JSON.stringify(cases) ||
    !sha(receipt.approval_sha256) ||
    !sha(receipt.approver_sha256) ||
    !sha(receipt.runtime_principal_sha256) ||
    receipt.runtime_principal_sha256 !== env.D2_RUNTIME_PRINCIPAL_SHA256 ||
    !env.DEV_GCP_PROJECT_ID ||
    receipt.project_id !== env.DEV_GCP_PROJECT_ID ||
    !env.DEV_GCP_REGION ||
    receipt.region !== env.DEV_GCP_REGION ||
    receipt.provider !== "gemini_live" ||
    receipt.provider !== (env.VOICE_NATIVE_PROVIDER || "gemini_live") ||
    receipt.model !== "gemini-live-2.5-flash-native-audio" ||
    receipt.model !== (env.VOICE_NATIVE_GEMINI_MODEL_ID || receipt.model) ||
    receipt.hosted_pg !== true ||
    receipt.data_scope !== "isolated_synthetic" ||
    !(
      Date.parse(receipt.valid_from) <= Date.now() &&
      Date.now() < Date.parse(receipt.valid_until)
    ) ||
    !Number.isSafeInteger(receipt.max_micro_usd) ||
    receipt.max_micro_usd <= 0 ||
    receipt.max_micro_usd > 5_000_000 ||
    (geo &&
      (receipt.geo_scope !== "isolated_synthetic_sandbox" ||
        !Number.isSafeInteger(receipt.geo_quota_micro_usd) ||
        receipt.geo_quota_micro_usd <= 0 ||
        receipt.geo_quota_micro_usd >= receipt.max_micro_usd)) ||
    (geo && !sha(receipt.geo_reviewer_sha256)) ||
    (cases.includes("VA-C07") && !validC07Fixture(receipt.c07_fixture)) ||
    (cases.includes("VA-G08") &&
      !validGeoDescription(receipt.geo_sandbox_search_description)) ||
    (cases.includes("VA-G11") &&
      !validG11Descriptions(receipt.g11_geo_sandbox_search_descriptions))
  )
    denied();
  return receipt;
}

// This receipt is read from protected dev configuration, never from the
// dispatch input. One dispatch must match its entire approved case set.
// The Geo cap reserves the pre-enforced sandbox quota. Keep the grant's
// caller text private and expose only preparedBudget to public reports.
export function readPreparedGrant(candidateSha, cases, env = process.env) {
  return validatePreparedGrant(
    candidateSha,
    cases,
    readCurrentCandidate(),
    env,
  );
}

function validGeoDescription(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 60 &&
    !/\p{Cc}/u.test(value)
  );
}

function validG11Descriptions(descriptions) {
  if (
    !descriptions ||
    typeof descriptions !== "object" ||
    Object.keys(descriptions).length !== 3
  )
    return false;
  const { outward_pickup, return_pickup, outward_dropoff } = descriptions;
  const values = [outward_pickup, return_pickup, outward_dropoff];
  const scenario = preparedScenario("VA-G11");
  const placeholders = [
    ...scenario.searches.map(({ description }) => description),
    scenario.dropoff_description,
  ];
  return (
    new Set(values).size === values.length &&
    values.every(
      (value) =>
        validGeoDescription(value) &&
        value === value.trim() &&
        !placeholders.includes(value),
    )
  );
}

function validC07Fixture(fixture) {
  const channel = (value) =>
    typeof value === "string" && /^d2-c07-[a-z0-9-]{8,48}$/.test(value);
  const proposal = (value) =>
    typeof value === "string" && /^[a-z][a-z0-9_-]{3,31}$/.test(value);
  return (
    fixture &&
    Object.keys(fixture).length === 4 &&
    channel(fixture.probe_channel) &&
    channel(fixture.owner_channel) &&
    fixture.probe_channel !== fixture.owner_channel &&
    proposal(fixture.probe_proposal) &&
    proposal(fixture.owner_proposal) &&
    fixture.probe_proposal !== fixture.owner_proposal
  );
}

export function preparedBudget(candidateSha, cases, env = process.env) {
  const receipt = readPreparedGrant(candidateSha, cases, env);
  return {
    approval_sha256: receipt.approval_sha256,
    max_budget_usd: receipt.max_micro_usd / 1_000_000,
    geo_quota_usd: cases.some((id) => id === "VA-G08" || id === "VA-G11")
      ? receipt.geo_quota_micro_usd / 1_000_000
      : 0,
  };
}
