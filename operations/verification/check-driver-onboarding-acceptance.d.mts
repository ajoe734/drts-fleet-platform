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
}

export interface BindingOutcome {
  bound: boolean;
  one_time_enforced: boolean;
  replay_rejected: boolean | null;
  existing_session_preserved: boolean | null;
}

export interface OnboardingCase {
  case_id: string;
  invitation_ref: string;
  scenario: string;
  test_type: "real" | "drill";
  platform: string | null;
  app_version_sha: string | null;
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
}

export interface GateOptions {
  evidencePath?: string;
  expectedSha?: string | null;
  output?: string;
  // Test-only override for where resolveExpectedSha runs `git rev-parse
  // HEAD`; not a CLI flag.
  repoRoot?: string;
}

export function exactFields(value: unknown, keys: string[]): boolean;
export function isFullSha(value: unknown): boolean;
export function isOpaqueId(value: unknown): boolean;
export function isHttpsUrl(value: unknown): boolean;
export function isGithubActionsRunUrl(value: unknown): boolean;
export function resolveExpectedSha(
  explicitSha?: string | null,
  repoRoot?: string,
): string | null;
export function validateProvenance(bundle: unknown): string[];
export function evaluateCases(
  cases: unknown[],
  candidateSha: string,
): EvaluateCasesResult;
export function buildScenarioCoverage(
  evaluatedCases: CaseReport[],
): Record<string, boolean>;
export function evaluateBundle(
  bundle: unknown,
  options?: EvaluateBundleOptions,
): GateResult;
export function runDriverOnboardingAcceptanceGate(
  options?: GateOptions,
): GateResult;
