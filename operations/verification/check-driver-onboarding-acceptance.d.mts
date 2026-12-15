// Hand-written declaration for the plain-JS gate script so
// tests/unit/driver-onboarding-acceptance/ can import it under `allowJs: false`.
// Keep this in sync with the exports in check-driver-onboarding-acceptance.mjs.

export const MAX_EVIDENCE_BYTES: number;

export const SHA_PATTERN: RegExp;
export const OPAQUE_ID_PATTERN: RegExp;
export const HTTPS_URL_PATTERN: RegExp;
export const GITHUB_ACTIONS_RUN_URL_PATTERN: RegExp;

export const PLATFORMS: string[];
export const CHANNEL_NAMES: string[];
export const PROVIDER_STATUSES: string[];
export const SCENARIOS: string[];

export interface ChannelEvidence {
  attempted: boolean;
  masked_status: "masked" | "not_applicable";
  provider_status: string | null;
  actual_receipt: boolean | null;
  // De-identified index tying this channel's own delivery/receipt event to
  // the case's invitation_ref: `${invitation_ref}__${channel}__<suffix>`.
  // Required (non-null) exactly when attempted is true.
  receipt_ref: string | null;
}

export interface BindingOutcome {
  bound: boolean;
  one_time_enforced: boolean;
  replay_rejected: boolean | null;
  existing_session_preserved: boolean | null;
  // De-identified index for a completed bind: `${invitation_ref}__bind__<suffix>`.
  // Required (non-null) exactly when bound is true.
  binding_ref: string | null;
  // Only meaningful on a replay_rejection case: must equal the sibling
  // original bind's own binding_ref, and must itself structurally name
  // *this* case's own invitation_ref (checked independently of whether that
  // sibling exists). Null on every other scenario.
  replay_of_binding_ref: string | null;
}

export interface OnboardingCase {
  case_id: string;
  invitation_ref: string;
  scenario: string;
  test_type: "real" | "drill";
  platform: string | null;
  app_version_sha: string | null;
  // The case's own claim of which platform signing artifact it ran
  // against; must equal signing_artifacts[platform].build_ref. Null exactly
  // when platform is null.
  expected_build_ref: string | null;
  cold_start: boolean | null;
  background_return: boolean | null;
  signing_relation_verified: boolean;
  channel_used: "sms" | "email" | "manual_code" | null;
  channels: Record<string, ChannelEvidence>;
  binding_outcome: BindingOutcome;
  wrong_invitation_attempted: boolean;
  duplicate_receipt_observed: boolean;
}

export interface RunReference {
  run_url: string;
  sha: string;
}

export interface SigningArtifact {
  build_ref: string;
  source_sha: string;
}

export interface EvidenceBundle {
  schema_version: number;
  candidate_sha: string;
  shared_dev_deploy: RunReference;
  operational_acceptance: RunReference;
  signing_artifacts: Record<string, SigningArtifact>;
  cases: OnboardingCase[];
}

export interface CaseReport {
  case_id: string | null;
  scenario: string | null;
  status: "verified" | "excluded" | "incomplete" | "contradictory" | "invalid";
  exclusions: string[];
  contradictions: string[];
  missing: string[];
}

export interface EvaluateCasesResult {
  cases: CaseReport[];
  failures: string[];
  replayDirections: Set<string>;
}

export interface BundleReport {
  evaluated_at: string;
  candidate_sha: string;
  scenario_coverage: Record<string, boolean>;
  missing_scenarios: string[];
  cases: CaseReport[];
}

export interface GateResult {
  ok: boolean;
  failures: string[];
  report: BundleReport | null;
}

export interface EvaluateBundleOptions {
  expectedSha?: string | null;
  expectedRepo?: string | null;
}

export interface GateOptions {
  evidencePath?: string;
  expectedSha?: string | null;
  expectedRepo?: string | null;
  output?: string;
  // Test-only override for where resolveExpectedSha/resolveExpectedGithubRepo
  // run their `git` commands; not a CLI flag.
  repoRoot?: string;
}

export function exactFields(value: unknown, keys: string[]): boolean;
export function isFullSha(value: unknown): boolean;
export function isOpaqueId(value: unknown): boolean;
export function isCaseIdentifier(value: unknown): boolean;
export function isHttpsUrl(value: unknown): boolean;
export function isGithubActionsRunUrl(value: unknown): boolean;
export function isStrictFormatValue(value: unknown): boolean;
export function resolveExpectedSha(
  explicitSha?: string | null,
  repoRoot?: string,
): string | null;
export function resolveExpectedGithubRepo(
  explicitRepo?: string | null,
  repoRoot?: string,
): string | null;
export function validateProvenance(
  bundle: unknown,
  options?: { expectedRepo?: string | null },
): string[];
export function evaluateCases(
  cases: unknown[],
  candidateSha: string,
  signingArtifacts?: Record<string, SigningArtifact>,
): EvaluateCasesResult;
export function buildScenarioCoverage(
  evaluatedCases: CaseReport[],
  replayDirections?: Set<string>,
): Record<string, boolean>;
export function evaluateBundle(
  bundle: unknown,
  options?: EvaluateBundleOptions,
): GateResult;
export function runDriverOnboardingAcceptanceGate(
  options?: GateOptions,
): GateResult;
