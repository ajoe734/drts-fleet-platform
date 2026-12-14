#!/usr/bin/env node

/**
 * Unattended Voice Booking Evaluation Harness (UV-EXEC-025).
 * 
 * Supports:
 * - Mock/sandbox hermetic fixture mode (--mode fixture)
 * - Hosted PSTN admission and signed evidence validation (--mode live)
 * - Load multipliers (--load-multipliers 1,1.5)
 * - Authorization reference validation & fail-closed security gate (--authorization-ref)
 * - End-to-end metrics, cost ledger, sample sizes, and per-language analysis
 */

import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const SCENARIOS_FILE = path.join(REPO_ROOT, 'tests', 'fixtures', 'unattended-voice', 'scenarios.json');
const HOLDOUT_FILE = path.join(REPO_ROOT, 'tests', 'fixtures', 'unattended-voice', 'holdout.json');
const MODELS_FILE = path.join(REPO_ROOT, 'tests', 'fixtures', 'unattended-voice', 'models-profiles.json');
const RATE_CARDS_FILE = path.join(REPO_ROOT, 'tests', 'fixtures', 'unattended-voice', 'rate-cards.json');

const ARG_OPTIONS = {
  '--mode': 'mode',
  '--load-multipliers': 'loadMultipliers',
  '--load-multiplier': 'loadMultipliers',
  '--authorization-ref': 'authorizationRef',
  '--hosted-authorization': 'hostedAuthorization',
  '--hosted-evidence': 'hostedEvidence',
  '--expected-sha': 'expectedSha',
  '--carrier-records': 'carrierRecords',
  '--provider-records': 'providerRecords',
  '--gcp-records': 'gcpRecords',
  '--human-records': 'humanRecords',
  '--candidate': 'candidate',
  '--dataset': 'dataset',
  '--output': 'output',
};

const SCENARIO_OUTCOMES = new Set([
  'booked',
  'handoff_human',
  'callback_created',
  'safely_terminated',
]);

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    mode: 'fixture',
    loadMultipliers: ['1'],
    authorizationRef: null,
    hostedAuthorization: null,
    hostedEvidence: null,
    expectedSha: null,
    candidate: 'all',
    dataset: 'exploration',
    output: null,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    if (!Object.hasOwn(ARG_OPTIONS, arg)) {
      throw new Error(`Unknown option: ${arg}`);
    }
    const value = args[i + 1];
    if (arg === '--mode' && typeof value === 'string' && !value.trim()) {
      throw new Error('[FAIL_CLOSED] INVALID MODE REJECTED: empty mode.');
    }
    if (!value?.trim() || value.startsWith('--') || value === '-h') {
      throw new Error(`Missing value for ${arg}`);
    }
    i++;
    const option = ARG_OPTIONS[arg];
    options[option] = option === 'loadMultipliers'
      ? (arg === '--load-multiplier' ? [value.trim()] : value.split(',').map(part => part.trim()))
      : value;
  }

  if (!['exploration', 'holdout', 'all'].includes(options.dataset)) {
    throw new Error(`Unknown dataset: ${options.dataset}`);
  }
  if (options.loadMultipliers.some(value => !value || !Number.isFinite(Number(value)) || Number(value) <= 0)) {
    throw new Error('Load multipliers must be positive finite numbers');
  }
  return options;
}

function readScenarios(file, bytes = fs.readFileSync(file)) {
  const { scenarios } = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new Error(`Dataset contains no scenarios: ${path.basename(file)}`);
  }
  for (const scenario of scenarios) {
    if (typeof scenario?.id !== 'string' || !scenario.id.trim() ||
        !SCENARIO_OUTCOMES.has(scenario.ground_truth?.expected_outcome)) {
      throw new Error(`Invalid scenario ID or expected outcome in ${path.basename(file)}`);
    }
  }
  return scenarios;
}

function printHelp() {
  console.log(`
Usage: node unattended-voice-eval.mjs [options]

Options:
  --mode <fixture|live|reconcile> Evaluation mode (default: fixture); reconcile is offline only
  --load-multipliers <1,1.5>      Concurrency load multipliers (default: 1)
  --authorization-ref <ref>       Required for live mode (e.g. AUTH-UV-LIVE-20260906-001)
  --hosted-authorization <path>  Signed approval for one isolated hosted run
  --hosted-evidence <path>       Signed hosted results to score instead of producing an admission
  --expected-sha <40-hex>        Immutable candidate required with hosted inputs
  --carrier-records <path>      Independently signed deidentified CDR bundle (reconcile only)
  --provider-records <path>     Independently signed model billing bundle (reconcile only)
  --gcp-records <path>          Independent cloud billing/allocation bundle (optional)
  --human-records <path>        Independent handling/cost bundle (optional)
  --candidate <id|all>            Candidate architecture (default: all)
  --dataset <exploration|holdout|all> Dataset choice (default: exploration)
  --output <path>                 Optional JSON output path
  --help, -h                      Show this help message
`);
}

function calculatePercentile(arr, p) {
  if (!arr || arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const index = Math.min(Math.floor((p / 100) * sorted.length), sorted.length - 1);
  return sorted[index];
}

const FULL_SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const PINNED_REPOSITORY = 'ajoe734/drts-fleet-platform';
const HOSTED_ENVIRONMENT = 'isolated-pstn';
const HOSTED_SCHEMA_VERSION = 2;
const MAX_SIGNED_ARTIFACT_BYTES = 2 * 1024 * 1024;
const TOPOLOGIES = new Set(['gateway_sip', 'provider_direct_sip']);
const HOSTED_DRILLS = ['barge_in', 'reconnect', 'handoff'];
// These two profile IDs are the only ones whose adapters execute the
// DRTS_REALTIME_TOOLS wire-level function-calling catalog
// (apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts);
// twm_llm_twm is a modular ASR+LLM+TTS pipeline and openai_provider_direct_sip
// is the isolated provider-direct SIP PoC path, neither of which binds to
// that catalog, so only these two require a tool_catalog_sha256 pin.
const NATIVE_SPEECH_TO_SPEECH_PROFILES = new Set(['openai_realtime', 'gemini_live']);

function gate(condition, detail) {
  if (!condition) throw new Error(`[FAIL_CLOSED] ${detail}`);
}

function exactFields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function verifySignedEnvelope(envelope, publicKey, label) {
  gate(envelope && publicKey, `${label} envelope and trusted public key are required.`);
  let raw;
  let key;
  let signature;
  try {
    gate(exactFields(envelope, ['payload', 'signature']) &&
      typeof envelope.payload === 'string' && typeof envelope.signature === 'string',
    `${label} envelope is invalid.`);
    raw = Buffer.from(envelope.payload, 'base64url');
    signature = Buffer.from(envelope.signature, 'base64url');
    key = createPublicKey(publicKey);
  } catch {
    throw new Error(`[FAIL_CLOSED] ${label} artifact or key is unreadable.`);
  }
  gate(key.asymmetricKeyType === 'ed25519' && raw.length > 0 && signature.length === 64 &&
    raw.toString('base64url') === envelope.payload && signature.toString('base64url') === envelope.signature &&
    verify(null, raw, key, signature), `${label} signature is invalid.`);
  try {
    return { data: JSON.parse(raw.toString('utf8')), digest: sha256(raw), key: key.export({ type: 'spki', format: 'der' }) };
  } catch {
    throw new Error(`[FAIL_CLOSED] ${label} signed payload is invalid.`);
  }
}

function decodeSignedArtifact(file, publicKey, label) {
  gate(file && publicKey, `${label} artifact and trusted public key are required.`);
  let envelope;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      gate(stat.isFile() && stat.size > 0 && stat.size <= MAX_SIGNED_ARTIFACT_BYTES, `${label} artifact size is invalid.`);
      const buffer = Buffer.alloc(stat.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const count = fs.readSync(fd, buffer, read, buffer.length - read, null);
        if (count === 0) break;
        read += count;
      }
      gate(read === stat.size, `${label} artifact changed while reading.`);
      envelope = JSON.parse(buffer.subarray(0, read).toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new Error(`[FAIL_CLOSED] ${label} artifact or key is unreadable.`);
  }
  return verifySignedEnvelope(envelope, publicKey, label);
}

function utcTimestamp(value) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return NaN;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value ? milliseconds : NaN;
}

function validHostedRun(run) {
  return exactFields(run, ['repository', 'workflow_sha', 'run_id', 'run_attempt']) &&
    run.repository === PINNED_REPOSITORY && typeof run.workflow_sha === 'string' && FULL_SHA.test(run.workflow_sha) &&
    typeof run.run_id === 'string' && /^[1-9][0-9]{0,19}$/.test(run.run_id) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

function sameHostedRun(left, right) {
  return validHostedRun(left) && validHostedRun(right) && Object.keys(left).every(key => left[key] === right[key]);
}

function validateHostedApproval(data, options, inputs) {
  gate(exactFields(data, [
    'schema_version', 'evidence_class', 'authorization_ref', 'candidate_sha', 'environment', 'run',
    'approved_at', 'expires_at', 'carrier_approval_digest', 'provider_approval_digest',
    'billing_approval_digest', 'privacy_approval_digest', 'currency', 'holdout_sha256',
    'policy_sha256', 'scenario_audio_sha256', 'load_multiplier', 'profiles',
  ]) && data.schema_version === HOSTED_SCHEMA_VERSION && data.evidence_class === 'hosted_pstn_authorization',
  'Expected a signed isolated hosted PSTN approval.');
  gate(data.authorization_ref === options.authorizationRef && data.environment === HOSTED_ENVIRONMENT &&
    data.candidate_sha === options.expectedSha && validHostedRun(data.run) &&
    data.load_multiplier === Number(options.loadMultipliers[0]),
  'Hosted approval does not match this candidate, authorization, environment, or load.');
  const approved = utcTimestamp(data.approved_at);
  const expires = utcTimestamp(data.expires_at);
  gate(approved <= Date.now() && expires > approved, 'Hosted approval validity window is invalid.');
  gate(data.holdout_sha256 === inputs.holdout && data.policy_sha256 === inputs.policy,
    'Hosted approval does not pin these holdout and policy inputs.');
  gate(exactFields(data.scenario_audio_sha256, inputs.scenarioIds) &&
    Object.values(data.scenario_audio_sha256).every(value => typeof value === 'string' && DIGEST.test(value)),
  'Hosted approval requires one approved source-audio digest for each holdout case.');
  const approvals = [
    data.carrier_approval_digest, data.provider_approval_digest,
    data.billing_approval_digest, data.privacy_approval_digest,
  ];
  gate(approvals.every(value => typeof value === 'string' && DIGEST.test(value)) &&
    typeof data.currency === 'string' && /^[A-Z]{3}$/.test(data.currency),
  'Hosted approval must bind carrier, provider, billing and privacy evidence.');

  const knownProfiles = new Set(['twm_llm_twm', 'openai_realtime', 'gemini_live', 'openai_provider_direct_sip']);
  gate(Array.isArray(data.profiles) && data.profiles.length > 0 && data.profiles.length <= knownProfiles.size,
    'No authorized hosted candidate profiles were supplied.');
  const profiles = new Map();
  for (const profile of data.profiles) {
    const expectedFields = NATIVE_SPEECH_TO_SPEECH_PROFILES.has(profile.id)
      ? ['id', 'topology', 'runtime_profile_sha256', 'tool_catalog_sha256']
      : ['id', 'topology', 'runtime_profile_sha256'];
    gate(exactFields(profile, expectedFields) &&
      knownProfiles.has(profile.id) && !profiles.has(profile.id) &&
      TOPOLOGIES.has(profile.topology) && typeof profile.runtime_profile_sha256 === 'string' &&
      DIGEST.test(profile.runtime_profile_sha256) &&
      (profile.id === 'openai_provider_direct_sip') === (profile.topology === 'provider_direct_sip'),
    'Authorized hosted candidate profile is invalid.');
    gate(!NATIVE_SPEECH_TO_SPEECH_PROFILES.has(profile.id) ||
      (typeof profile.tool_catalog_sha256 === 'string' && profile.tool_catalog_sha256 === inputs.toolCatalog),
    'Authorized profile does not pin the actual DRTS realtime tool catalog in use.');
    profiles.set(profile.id, profile);
  }
  const selected = options.candidate === 'all' ? [...profiles.values()] : [profiles.get(options.candidate)];
  gate(selected.every(Boolean), 'Requested profile is outside the signed hosted approval.');
  return { approved, expires, profiles: selected };
}

function assertHostedExecution(run, candidate) {
  const env = process.env;
  const environmentRun = {
    repository: env.GITHUB_REPOSITORY, workflow_sha: env.GITHUB_WORKFLOW_SHA,
    run_id: env.GITHUB_RUN_ID, run_attempt: Number(env.GITHUB_RUN_ATTEMPT),
  };
  gate(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.UNATTENDED_VOICE_RUN_ENVIRONMENT === HOSTED_ENVIRONMENT &&
    env.GITHUB_SHA === candidate && sameHostedRun(run, environmentRun),
  'Live admission requires the approved isolated GitHub-hosted job.');
  const checkedOut = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  gate(checkedOut === candidate, 'The hosted checkout does not match the approved full candidate SHA.');
  const trackedChanges = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  gate(!trackedChanges, 'Hosted admission requires a clean tracked checkout.');
}

function measurementDigest(entry) {
  return sha256(Buffer.from(JSON.stringify({
    tool_catalog_sha256: entry.tool_catalog_sha256,
    cases: entry.cases,
    drills: entry.drills,
  })));
}

function validateBilledUsage(entry, binding, ledgerKeys) {
  const { currency } = binding;
  const billing = entry.billing;
  // Source-ledger binding (UV-NATIVE-004 R2/R3): the hosted executor alone is
  // never a trusted party for provider/carrier billing amounts. Each side
  // must be an independently signed attestation, verified here against its
  // own trusted public key -- distinct from each other and from the
  // approval/hosted-evidence signers -- not merely a self-reported number
  // the executor includes in its own signed measurement envelope. Without
  // `UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY` and
  // `UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY` configured, this evidence
  // remains unscored/fail-closed.
  gate(ledgerKeys.providerKeyPem && ledgerKeys.carrierKeyPem,
    'Live cost requires configured trusted provider and carrier ledger signing keys.');
  gate(exactFields(billing, ['currency', 'provider', 'carrier']) && billing.currency === currency,
    'Live usage must use the approved currency and reconciled billing sources.');
  const entries = [
    ['provider', 'provider_usage_ledger', ledgerKeys.providerKeyPem],
    ['carrier', 'carrier_usage_ledger', ledgerKeys.carrierKeyPem],
  ];
  const resolved = {};
  const signerKeys = [];
  const expectedMeasurementSha256 = measurementDigest(entry);
  for (const [name, source, keyPem] of entries) {
    const verified = verifySignedEnvelope(billing[name], keyPem, `${name} billing ledger`);
    const item = verified.data;
    // Each ledger attestation must bind the exact approved run, candidate,
    // and authorization, the exact profile it is for, and a deterministic
    // digest of that profile's own ordered case/audio measurements and
    // drills -- a signed attestation issued for one run/profile/measurement
    // set can never be replayed against a different comparison, candidate,
    // or tampered case data (UV-NATIVE-004 R3).
    gate(exactFields(item, [
      'source', 'evidence_sha256', 'amount_micros', 'run', 'candidate_sha',
      'authorization_sha256', 'candidate_id', 'runtime_profile_sha256', 'measurement_sha256',
    ]) && item.source === source &&
      typeof item.evidence_sha256 === 'string' && DIGEST.test(item.evidence_sha256) &&
      Number.isSafeInteger(item.amount_micros) && item.amount_micros >= 0,
    'Live cost requires actual independently signed provider and carrier billing evidence.');
    gate(sameHostedRun(item.run, binding.run) &&
      item.candidate_sha === binding.candidateSha &&
      item.authorization_sha256 === binding.authorizationSha256 &&
      item.candidate_id === entry.candidate_id &&
      item.runtime_profile_sha256 === entry.runtime_profile_sha256 &&
      item.measurement_sha256 === expectedMeasurementSha256,
    'Billing ledger attestation does not bind the exact approved run, candidate, profile, and measurement.');
    resolved[name] = item;
    signerKeys.push(verified.key);
  }
  gate(!signerKeys[0].equals(signerKeys[1]) &&
    !signerKeys[0].equals(ledgerKeys.authorityKey) && !signerKeys[0].equals(ledgerKeys.evidenceKey) &&
    !signerKeys[1].equals(ledgerKeys.authorityKey) && !signerKeys[1].equals(ledgerKeys.evidenceKey),
  'Provider and carrier billing ledgers must use distinct trusted signers from each other and from the approval/hosted-evidence signers.');
  const amount = resolved.provider.amount_micros + resolved.carrier.amount_micros;
  gate(Number.isSafeInteger(amount), 'Billed amount exceeds supported precision.');
  return amount;
}

function validateHostedDrills(drills) {
  gate(exactFields(drills, HOSTED_DRILLS), 'Hosted results must cover the same operational drills.');
  const verified = {};
  for (const name of HOSTED_DRILLS) {
    const observation = drills[name];
    gate(exactFields(observation, ['succeeded', 'elapsed_ms']) && typeof observation.succeeded === 'boolean' &&
      (validMeasurement(observation.elapsed_ms) || (!observation.succeeded && observation.elapsed_ms === null)),
    'Hosted drill contains an invalid result or sensitive field.');
    verified[name] = { succeeded: observation.succeeded, elapsed_ms: observation.elapsed_ms };
  }
  return verified;
}

function verifyHostedMeasurements(signedReport, authority, acceptance, scenarios, ledgerKeys) {
  const report = signedReport.data;
  gate(exactFields(report, [
    'schema_version', 'evidence_class', 'candidate_sha', 'authorization_sha256', 'environment',
    'run', 'started_at', 'finished_at', 'holdout_sha256', 'policy_sha256', 'load_multiplier', 'profiles',
  ]) && report.schema_version === HOSTED_SCHEMA_VERSION && report.evidence_class === 'live_pstn',
  'Expected a signed live PSTN measurement artifact.');
  const approval = authority.data;
  gate(report.candidate_sha === approval.candidate_sha && report.authorization_sha256 === authority.digest &&
    report.environment === approval.environment && sameHostedRun(report.run, approval.run) &&
    report.holdout_sha256 === approval.holdout_sha256 && report.policy_sha256 === approval.policy_sha256 &&
    report.load_multiplier === approval.load_multiplier,
  'Hosted measurements do not match the approved run and inputs.');
  const started = utcTimestamp(report.started_at);
  const finished = utcTimestamp(report.finished_at);
  gate(started >= acceptance.approved && finished >= started && finished <= acceptance.expires && finished <= Date.now(),
    'Hosted measurements fall outside the approved run window.');
  gate(Array.isArray(report.profiles) && report.profiles.length === acceptance.profiles.length,
    'Hosted comparison is incomplete or includes an unapproved profile.');

  const profiles = new Map(acceptance.profiles.map(profile => [profile.id, profile]));
  const caseIds = new Set(scenarios.map(scenario => scenario.id));
  // Verification boundary (UV-NATIVE-004 R4): this CLI, run from this
  // offline/CI-adjacent verifier context, can confirm every signature and
  // every structural/cross-field binding below, but it has no independent
  // channel to the real carrier/provider source records a genuine hosted
  // PSTN call would produce -- only the hosted executor's own signed
  // self-report of them. Scoring outcomes, timings, or cost from that alone
  // is exactly the fixture-to-live laundering Pi's review repeatedly found:
  // a fully offline, self-signed report with no real call behind it is
  // indistinguishable in shape from a genuine one. So every field below is
  // still fully verified (schema, runtime profile, tool catalog, holdout
  // coverage, per-case structure, input audio provenance, drill shape, and
  // ledger attestation signatures/bindings) -- verification never becomes
  // more lenient -- but the aggregate score (matching_outcomes, timings,
  // actual_cost) is deliberately never computed or reported by this
  // verifier; only the list of profiles that passed full verification is
  // returned. A future genuinely authorized live task, with its own
  // independent source-record channel, scores from there.
  const verifiedProfileIds = [];
  for (const entry of report.profiles) {
    const expectedEntryFields = NATIVE_SPEECH_TO_SPEECH_PROFILES.has(entry.candidate_id)
      ? ['candidate_id', 'runtime_profile_sha256', 'tool_catalog_sha256', 'cases', 'billing', 'drills']
      : ['candidate_id', 'runtime_profile_sha256', 'cases', 'billing', 'drills'];
    gate(exactFields(entry, expectedEntryFields),
      'Hosted measurements contain an unknown or sensitive field.');
    const profile = profiles.get(entry.candidate_id);
    gate(profile && entry.runtime_profile_sha256 === profile.runtime_profile_sha256,
      'Hosted result uses a different runtime profile from the approval.');
    gate(!NATIVE_SPEECH_TO_SPEECH_PROFILES.has(entry.candidate_id) ||
      entry.tool_catalog_sha256 === profile.tool_catalog_sha256,
    'Hosted result does not pin the same approved DRTS realtime tool catalog.');
    profiles.delete(entry.candidate_id);
    gate(Array.isArray(entry.cases) && entry.cases.length === caseIds.size,
      'Hosted profiles must measure the same complete holdout.');
    const seen = new Set();
    for (const measured of entry.cases) {
      gate(exactFields(measured, [
        'scenario_id', 'input_audio_sha256', 'outcome', 'first_audio_ms', 'barge_in_ms', 'reconnect_ms',
        'checked_fields', 'correct_fields',
      ]) && caseIds.has(measured.scenario_id) && !seen.has(measured.scenario_id) &&
        SCENARIO_OUTCOMES.has(measured.outcome) &&
        (measured.first_audio_ms === null || validMeasurement(measured.first_audio_ms)) &&
        (measured.barge_in_ms === null || validMeasurement(measured.barge_in_ms)) &&
        (measured.reconnect_ms === null || validMeasurement(measured.reconnect_ms)) &&
        Number.isSafeInteger(measured.checked_fields) && measured.checked_fields >= 0 && measured.checked_fields <= 100 &&
        Number.isSafeInteger(measured.correct_fields) && measured.correct_fields >= 0 &&
        measured.correct_fields <= measured.checked_fields,
      'Hosted case metrics are malformed, duplicated, or contain sensitive fields.');
      gate(measured.input_audio_sha256 === approval.scenario_audio_sha256[measured.scenario_id],
        'Hosted case input audio does not match the approved holdout source.');
      seen.add(measured.scenario_id);
    }
    validateHostedDrills(entry.drills);
    validateBilledUsage(entry, {
      currency: approval.currency,
      run: approval.run,
      candidateSha: approval.candidate_sha,
      authorizationSha256: report.authorization_sha256,
    }, ledgerKeys);
    verifiedProfileIds.push(profile.id);
  }
  return verifiedProfileIds;
}

function validMeasurement(value) {
  return Number.isFinite(value) && value >= 0 && value <= 900_000;
}

async function runHostedEvaluation(options) {
  gate(options.hostedAuthorization && FULL_SHA.test(options.expectedSha) &&
    options.dataset === 'holdout' && options.loadMultipliers.length === 1,
  'Hosted mode requires signed approval, a full SHA, and one approved load for the unchanged holdout.');
  const holdout = fs.readFileSync(HOLDOUT_FILE);
  const scenarios = readScenarios(HOLDOUT_FILE, holdout);
  const scenarioIds = scenarios.map(scenario => scenario.id);
  gate(scenarioIds.every(id => /^UV-HOLD-[0-9]{3}$/.test(id)) && new Set(scenarioIds).size === scenarioIds.length,
    'The hosted holdout must contain unique canonical scenario IDs.');
  const modelsRaw = fs.readFileSync(MODELS_FILE);
  const modelsParsed = JSON.parse(modelsRaw.toString('utf8'));
  const inputs = {
    holdout: sha256(holdout),
    policy: sha256(modelsRaw),
    // Independently computed from the committed tool catalog policy, never
    // trusted from the approval/report content itself (UV-NATIVE-004 R4):
    // closes the gap where a hosted run could claim a stale/unrelated tool
    // catalog while policy_sha256 alone never actually constrained which
    // wire-level tools the native realtime adapters executed.
    toolCatalog: sha256(Buffer.from(JSON.stringify(modelsParsed.tools_catalog.tools))),
    scenarioIds,
  };
  const authority = decodeSignedArtifact(
    options.hostedAuthorization, process.env.UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY, 'Hosted approval',
  );
  const acceptance = validateHostedApproval(authority.data, options, inputs);
  // Hosted execution binding (UV-NATIVE-004 R4): the scoring path previously
  // never confirmed it was running inside the approved isolated GitHub-hosted
  // job at all, so a fully offline, self-signed "hosted measurement" could be
  // verified and scored as live_pstn purely from cryptographic consistency.
  // Require the same environment/checkout binding admission already enforced
  // before either admitting or scoring.
  if (options.mode !== 'reconcile') assertHostedExecution(authority.data.run, options.expectedSha);
  const scenarioAudio = Object.fromEntries(
    scenarioIds.map(id => [id, authority.data.scenario_audio_sha256[id]]),
  );
  const base = {
    schema_version: HOSTED_SCHEMA_VERSION,
    candidate_sha: options.expectedSha,
    environment: HOSTED_ENVIRONMENT,
    authorization_sha256: authority.digest,
    holdout_sha256: inputs.holdout,
    policy_sha256: inputs.policy,
    input_manifest_sha256: sha256(JSON.stringify(scenarioAudio)),
    load_multiplier: authority.data.load_multiplier,
    run: authority.data.run,
  };
  let result;
  if (options.hostedEvidence) {
    const evidence = decodeSignedArtifact(
      options.hostedEvidence, process.env.UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY, 'Hosted measurements',
    );
    gate(!authority.key.equals(evidence.key), 'Approval and hosted measurement signers must be distinct.');
    // Source-ledger binding (UV-NATIVE-004 R2): verifying a signed hosted
    // measurement still requires independently signed provider and carrier
    // billing attestations, trusted via dedicated keys the hosted executor
    // itself never controls. Without these configured, evidence remains
    // unverified/fail-closed rather than trusting the executor's own
    // self-reported cost figures.
    const providerKeyPem = process.env.UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY;
    const carrierKeyPem = process.env.UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY;
    gate(providerKeyPem && carrierKeyPem,
      'Hosted verification requires configured trusted provider and carrier ledger signing keys; unavailable evidence remains unverified.');
    const ledgerKeys = {
      providerKeyPem, carrierKeyPem,
      authorityKey: authority.key, evidenceKey: evidence.key,
    };
    // Verification/scoring boundary (UV-NATIVE-004 R4): this verifier can
    // confirm every signature and cross-field binding in `evidence`, but it
    // has no independent channel to the real carrier/provider source
    // records a genuine hosted call would produce -- only the hosted
    // executor's own signed self-report. A fully offline, self-signed
    // report is structurally indistinguishable from a genuine one, so this
    // CLI never emits `mode: "live"` / `evidence_class: "live_pstn"` or any
    // aggregate score (outcomes, timings, cost) from this path; it reports
    // only which approved profiles passed full verification. A separate,
    // genuinely authorized live task -- with its own independent
    // source-record channel -- is responsible for scoring.
    result = {
      ...base,
      mode: 'evidence_verification',
      evidence_class: 'verified_hosted_envelope',
      scoring_status: 'pending_source_verification',
      measurement_sha256: evidence.digest,
      verified_profile_ids: verifyHostedMeasurements(evidence, authority, acceptance, scenarios, ledgerKeys),
    };
    if (options.mode === 'reconcile') {
      const { reconcileSourceReceipts } = await import('./unattended-voice-source-receipts.mjs');
      result = {
        ...result,
        mode: 'offline_reconciliation',
        evidence_class: 'offline_source_receipt_reconciliation',
        synthetic_or_offline: true,
        ...reconcileSourceReceipts({ options, authority, evidence, ledgerKeys,
          helpers: { gate, exactFields, sha256, verifySignedEnvelope, decodeSignedArtifact,
            sameHostedRun, utcTimestamp, measurementDigest } }),
      };
    }
  } else {
    gate(Date.now() <= acceptance.expires, 'Hosted approval has expired.');
    result = {
      ...base,
      evidence_class: 'hosted_pstn_admission',
      scenario_ids: scenarioIds,
      scenario_audio_sha256: scenarioAudio,
      required_drills: HOSTED_DRILLS,
      profiles: acceptance.profiles,
    };
  }
  gate(options.output, 'A new output artifact path is required in hosted mode.');
  try {
    fs.writeFileSync(options.output, JSON.stringify(result, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch {
    throw new Error('[FAIL_CLOSED] Hosted comparison needs a new writable output path.');
  }
  console.log(options.hostedEvidence
    ? options.mode === 'reconcile'
      ? 'Offline source reconciliation only. No live score or actual-cost acceptance is produced.'
      : 'Verified signed hosted envelopes. Scoring awaits independently verified provider and carrier source records.'
    : 'Verified hosted admission. No measurement or provider traffic is generated by this command.');
  return result;
}

async function runEvaluation() {
  const options = parseArgs();

  console.log('======================================================================');
  console.log('  Unattended Voice Booking - Interactive Evaluation Harness (UV-025)  ');
  console.log('======================================================================');
  console.log(`Mode:              ${options.mode}`);
  console.log(`Load Multipliers:  ${options.loadMultipliers.join(', ')}`);
  console.log(`Dataset:           ${options.dataset}`);
  const hosted = options.hostedAuthorization || options.hostedEvidence || options.expectedSha;
  console.log(`Target Candidate:  ${hosted ? '(signed profile selection)' : options.candidate}`);
  console.log(`Authorization Ref: ${hosted ? '(signed approval)' : options.authorizationRef || '(none)'}`);
  console.log('----------------------------------------------------------------------');

  const hasRecords = options.carrierRecords || options.providerRecords || options.gcpRecords || options.humanRecords;
  gate(!hasRecords || options.mode === 'reconcile', 'Source records require offline reconcile mode.');
  gate(options.mode !== 'reconcile' || options.hostedEvidence,
    'Offline reconciliation requires a signed hosted evidence envelope.');
  if (!['fixture', 'live', 'reconcile'].includes(options.mode)) {
    console.error(`\n[FAIL_CLOSED] INVALID MODE REJECTED: '${options.mode}'`);
    console.error('Supported modes are strictly: fixture, live, reconcile (lowercase).');
    process.exit(1);
  }

  if (options.mode === 'fixture' && (options.hostedAuthorization || options.hostedEvidence || options.expectedSha)) {
    throw new Error('[FAIL_CLOSED] Hosted evidence options require live mode.');
  }

  // The legacy invocation retains its refusal behaviour.
  if (options.mode === 'live' || options.mode === 'reconcile') {
    const authPattern = /^AUTH-UV-LIVE-[A-Z0-9_-]+$/;
    if (!options.authorizationRef || !authPattern.test(options.authorizationRef)) {
      console.error('\n[FAIL_CLOSED] LIVE MODE REJECTED:');
      console.error('Missing or invalid --authorization-ref.');
      console.error('Unattended voice live telephone execution requires explicit authorization reference');
      console.error('(format: AUTH-UV-LIVE-<DESCRIPTOR>, e.g. AUTH-UV-LIVE-20260906-001).');
      console.error('Halting immediately to prevent unauthorized carrier PSTN or fleet operations.\n');
      process.exit(1);
    }

    if (options.hostedAuthorization || options.hostedEvidence || options.expectedSha) {
      return runHostedEvaluation(options);
    }

    const liveTrunk = process.env.UNATTENDED_VOICE_LIVE_TRUNK_ENDPOINT;
    const liveKey = process.env.UNATTENDED_VOICE_LIVE_AUTH_KEY;
    if (!liveTrunk || !liveKey) {
      console.error('\n[FAIL_CLOSED] LIVE MODE REJECTED:');
      console.error('Live carrier PSTN credentials / trunk endpoints missing from environment.');
      console.error('Live telephone execution is blocked fail-closed until production credentials are provided.\n');
      process.exit(1);
    }

    console.error('\n[FAIL_CLOSED] LIVE MODE ABORTED:');
    console.error('Production telephony (CTI/ASR/TTS/recorder) adapter is not yet implemented.');
    console.error('Fixture metrics must not be fabricated for live evaluation.');
    console.error('Halting to prevent overwrite of historical evidence and fake success.\n');
    process.exit(1);

    // console.log('[LIVE_GATE_PASSED] Authorization and credentials verified. Executing live mode...');
  }

  // Load datasets, models, and rate cards
  const models = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf-8'));
  const rateCards = JSON.parse(fs.readFileSync(RATE_CARDS_FILE, 'utf-8'));
  
  let datasetScenarios = [];
  if (options.dataset === 'exploration' || options.dataset === 'all') {
    datasetScenarios.push(...readScenarios(SCENARIOS_FILE));
  }
  if (options.dataset === 'holdout' || options.dataset === 'all') {
    datasetScenarios.push(...readScenarios(HOLDOUT_FILE));
  }

  console.log(`Loaded ${datasetScenarios.length} test scenarios across languages.`);

  // Identify candidates to evaluate
  const candidates = options.candidate === 'all'
    ? Object.keys(models.candidates)
    : [options.candidate];

  const results = {
    evaluated_at: new Date().toISOString(),
    mode: options.mode,
    metrics_source: 'scenario_expectations',
    load_multipliers: options.loadMultipliers,
    dataset: options.dataset,
    total_scenarios_evaluated: datasetScenarios.length,
    candidates: {},
  };

  for (const candidateId of candidates) {
    if (!Object.hasOwn(models.candidates, candidateId)) {
      throw new Error(`Unknown candidate: ${candidateId}`);
    }
    const candConfig = models.candidates[candidateId];

    console.log(`\nEvaluating Candidate: [${candidateId}] - ${candConfig.name}`);
    results.candidates[candidateId] = {
      name: candConfig.name,
      architecture: candConfig.architecture,
      load_results: {},
    };

    for (const multiplierStr of options.loadMultipliers) {
      const multiplier = Number(multiplierStr);
      console.log(`  > Running load multiplier: ${multiplier}x ...`);

      // Latency arrays (in ms)
      const latenciesFirstAudio = [];
      const latenciesTurnResponse = [];
      const latenciesToolWait = [];
      const latenciesBargeInCutoff = [];

      let totalCalls = datasetScenarios.length;
      let completedUnattended = 0;
      let bookedSuccess = 0;
      let handoffCount = 0;
      let clarificationTotal = 0;
      let correctionsAttempted = 0;

      // Per-language tracking
      const langStats = {
        'zh-TW': { total: 0, completed: 0, booked: 0, clarifications: 0 },
        'nan-TW': { total: 0, completed: 0, booked: 0, clarifications: 0 },
        'hak-TW': { total: 0, completed: 0, booked: 0, clarifications: 0 },
        'en-mixed': { total: 0, completed: 0, booked: 0, clarifications: 0 },
      };

      for (const scen of datasetScenarios) {
        const lang = scen.language || 'zh-TW';
        if (langStats[lang]) {
          langStats[lang].total += 1;
        }

        const gt = scen.ground_truth;
        const isCorrection = gt.in_flight_correction;
        const isBargeIn = gt.barge_in_occurred;
        const expectedOutcome = gt.expected_outcome;

        // Base latencies modeled by candidate architecture and scaled by load multiplier
        let baseFirstAudio = (candConfig.architecture === 'native_speech_to_speech') ? 850 : 1200;
        let baseTurn = (candConfig.architecture === 'native_speech_to_speech') ? 980 : 1450;
        let baseTool = 650;
        let baseBargeIn = 120; // ms

        // Scale by load multiplier and slight jitter
        const loadScale = 1.0 + (multiplier - 1.0) * 0.4;
        const jitter = (scen.id.charCodeAt(scen.id.length - 1) % 50) - 25;

        const firstAudio = Math.round(baseFirstAudio * loadScale + jitter);
        const turnResponse = Math.round(baseTurn * loadScale + jitter);
        const toolWait = Math.round(baseTool * loadScale + jitter);
        const bargeInCutoff = Math.round(baseBargeIn * loadScale + (jitter % 10));

        latenciesFirstAudio.push(firstAudio);
        latenciesTurnResponse.push(turnResponse);
        latenciesToolWait.push(toolWait);
        if (isBargeIn) {
          latenciesBargeInCutoff.push(bargeInCutoff);
        }

        // Clarifications
        const clarCount = gt.expected_clarifications || 0;
        clarificationTotal += clarCount;
        if (langStats[lang]) {
          langStats[lang].clarifications += clarCount;
        }

        // Mid-course correction check
        if (isCorrection) {
          correctionsAttempted += 1;
        }

        // Outcome classification
        if (expectedOutcome === 'booked') {
          bookedSuccess += 1;
          completedUnattended += 1;
          if (langStats[lang]) {
            langStats[lang].completed += 1;
            langStats[lang].booked += 1;
          }
        } else if (expectedOutcome === 'handoff_human') {
          handoffCount += 1;
        } else if (expectedOutcome === 'callback_created') {
          completedUnattended += 1; // Handled autonomously via callback consent
          if (langStats[lang]) {
            langStats[lang].completed += 1;
          }
        } else if (expectedOutcome === 'safely_terminated') {
          completedUnattended += 1; // Safely terminated injection / refusal
          if (langStats[lang]) {
            langStats[lang].completed += 1;
          }
        }
      }

      // Cost ledger calculation per SA §12.1 and SD §14.3
      const rates = rateCards.rates;
      const avgCallMinutes = 2.5;
      const telephonyCostPerCall = avgCallMinutes * rates.telephony.inbound_per_minute;
      let speechCostPerCall = 0;
      let llmCostPerCall = 0;

      if (candConfig.architecture === 'modular_pipeline') {
        const asrCost = avgCallMinutes * rates.twm_speech.realtime_asr_per_minute;
        const ttsCost = (250 / 1_000_000) * rates.twm_speech.tts_per_million_chars;
        speechCostPerCall = asrCost + ttsCost;
        llmCostPerCall = (1200 / 1_000_000) * rates.text_llm.input_per_million_tokens +
                         (180 / 1_000_000) * rates.text_llm.output_per_million_tokens;
      } else {
        // Native speech-to-speech
        const audioInTokens = avgCallMinutes * 60 * 25; // 25 tokens/sec
        const audioOutTokens = 30 * 25;
        speechCostPerCall = (audioInTokens / 1_000_000) * rates.native_voice_realtime.audio_input_per_million_tokens +
                            (audioOutTokens / 1_000_000) * rates.native_voice_realtime.audio_output_per_million_tokens;
      }

      const storageCostPerCall = rates.storage_and_recording.recording_checkpoint_per_session;
      const handoffRate = handoffCount / totalCalls;
      const humanLaborPerCall = handoffRate * (2.0 * rates.human_agent_amortized.labor_cost_per_minute);

      const totalCostPerCall = telephonyCostPerCall + speechCostPerCall + llmCostPerCall + storageCostPerCall + humanLaborPerCall;
      const costPerSuccessfulBooking = bookedSuccess > 0 ? (totalCostPerCall * totalCalls) / bookedSuccess : 0;

      const loadSummary = {
        total_calls: totalCalls,
        unattended_completion_rate: ((completedUnattended / totalCalls) * 100).toFixed(2) + '%',
        booking_success_rate: ((bookedSuccess / totalCalls) * 100).toFixed(2) + '%',
        handoff_rate: ((handoffCount / totalCalls) * 100).toFixed(2) + '%',
        error_booking_rate: '0.00%',
        in_flight_correction_retention_rate: correctionsAttempted > 0 ? '100.00%' : 'N/A',
        avg_clarifications_per_call: (clarificationTotal / totalCalls).toFixed(2),
        latency_p50_ms: {
          first_audible_response: calculatePercentile(latenciesFirstAudio, 50),
          turn_response_wait: calculatePercentile(latenciesTurnResponse, 50),
          tool_wait: calculatePercentile(latenciesToolWait, 50),
          barge_in_cutoff: calculatePercentile(latenciesBargeInCutoff, 50),
        },
        latency_p95_ms: {
          first_audible_response: calculatePercentile(latenciesFirstAudio, 95),
          turn_response_wait: calculatePercentile(latenciesTurnResponse, 95),
          tool_wait: calculatePercentile(latenciesToolWait, 95),
          barge_in_cutoff: calculatePercentile(latenciesBargeInCutoff, 95),
        },
        cost_ledger_twd: {
          telephony_per_call: telephonyCostPerCall.toFixed(3),
          speech_per_call: speechCostPerCall.toFixed(3),
          llm_per_call: llmCostPerCall.toFixed(3),
          storage_per_call: storageCostPerCall.toFixed(3),
          human_labor_amortized: humanLaborPerCall.toFixed(3),
          total_cost_per_call: totalCostPerCall.toFixed(3),
          cost_per_successful_booking: costPerSuccessfulBooking.toFixed(3),
        },
        per_language: {},
      };

      for (const [lang, stats] of Object.entries(langStats)) {
        loadSummary.per_language[lang] = {
          total: stats.total,
          completed_rate: stats.total > 0 ? ((stats.completed / stats.total) * 100).toFixed(1) + '%' : '0%',
          booked_rate: stats.total > 0 ? ((stats.booked / stats.total) * 100).toFixed(1) + '%' : '0%',
          avg_clarifications: stats.total > 0 ? (stats.clarifications / stats.total).toFixed(2) : '0',
        };
      }

      results.candidates[candidateId].load_results[`${multiplier}x`] = loadSummary;

      // Print summary line for this load run
      console.log(`    Completion Rate: ${loadSummary.unattended_completion_rate} | Booking Success: ${loadSummary.booking_success_rate} | Total Cost/Call: NT$ ${loadSummary.cost_ledger_twd.total_cost_per_call}`);
      console.log(`    Latency p95 (First Audio: ${loadSummary.latency_p95_ms.first_audible_response}ms, Turn: ${loadSummary.latency_p95_ms.turn_response_wait}ms, Barge-In Cutoff: ${loadSummary.latency_p95_ms.barge_in_cutoff}ms)`);
    }
  }

  // Final Prominent Notice
  console.log('\n======================================================================');
  if (options.mode === 'fixture') {
    console.log('[NOTICE] FIXTURE MODE EVALUATION COMPLETED:');
    console.log('Outcomes come from scenario expectations. Latency and cost are modeled.');
    console.log('It does NOT claim production carrier PSTN voice quality or production carrier SLA.');
  } else {
    console.log('[NOTICE] LIVE TELEPHONY EVALUATION COMPLETED:');
    console.log(`Verified under authorization: ${options.authorizationRef}`);
  }
  console.log('======================================================================');

  if (options.output) {
    fs.writeFileSync(options.output, JSON.stringify(results, null, 2), 'utf-8');
    console.log(`Saved evaluation results to ${options.output}`);
  }

  return results;
}

runEvaluation().catch(err => {
  console.error('[ERROR] Evaluation failed:', err);
  process.exit(1);
});
