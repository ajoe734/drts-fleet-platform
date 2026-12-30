#!/usr/bin/env node

/**
 * Unattended Voice Booking - Pilot Acceptance Gate (UV-EXEC-029-PILOT-RUNNER).
 *
 * Aggregates and validates an already-submitted pilot evidence bundle against
 * the existing 32-FR/48-AC manifest (UV-EXEC-025) and the SHAs recorded for
 * this candidate. This gate is read-only: it never enables pilot traffic,
 * never contacts telephony providers, never flips rollout flags and never
 * fabricates approvals. A nonempty authorization string is not, by itself,
 * verified approval - every approval/drill field must carry a structured
 * record (who, when, outcome, artifact reference).
 *
 * The evidence bundle itself is an external operations artifact (see
 * docs/04-uat/unattended-voice-pilot-acceptance.md for its schema and
 * docs/03-runbooks/unattended-voice-operations.md for the submission runbook).
 * This script only validates/aggregates what has already been submitted; the
 * parent task's real PSTN pilot, operations authorization and all other
 * required acceptance fields remain pending until operations actually
 * performs and records them.
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export const DEFAULT_MANIFEST_PATH = path.join(
  REPO_ROOT,
  'docs',
  '04-uat',
  'unattended-voice-acceptance-manifest.json',
);
export const DEFAULT_EVIDENCE_PATH = path.join(
  REPO_ROOT,
  'docs',
  '04-uat',
  'unattended-voice-pilot-evidence.json',
);

export const SHA_PATTERN = /^[0-9a-f]{40}$/i;
export const AUTH_REF_PATTERN = /^AUTH-UV-PILOT-[A-Z0-9_-]+$/;
export const KNOWN_LANGUAGES = new Set(['zh-TW', 'nan-TW', 'hak-TW', 'en-mixed']);
export const KNOWN_STATUS_CATEGORIES = new Set(['conditional', 'live', 'pending', 'pass']);
export const RATE_EPSILON = 0.005;
export const DEFAULT_MAX_AGE_HOURS = 168;
export const DEFAULT_MAX_DRILL_AGE_HOURS = 720;

export function loadJson(filePath, label) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { value: null, error: `${label}_NOT_FOUND:${filePath}` };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return { value: JSON.parse(raw), error: null };
  } catch (err) {
    return { value: null, error: `${label}_INVALID_JSON:${err.message}` };
  }
}

export function resolveExpectedSha(explicitSha) {
  if (explicitSha) return explicitSha;
  try {
    return execSync('git rev-parse HEAD', { cwd: REPO_ROOT, encoding: 'utf-8' }).trim();
  } catch {
    return null;
  }
}

export function getApplicableAcs(manifest) {
  const acs = (manifest && Array.isArray(manifest.acceptance_criteria)) ? manifest.acceptance_criteria : [];
  return acs.filter((ac) => ac && ac.status_category !== 'pending');
}

export function getPendingAcs(manifest) {
  const acs = (manifest && Array.isArray(manifest.acceptance_criteria)) ? manifest.acceptance_criteria : [];
  return acs.filter((ac) => ac && ac.status_category === 'pending');
}

export function validateManifestAcs(manifest) {
  if (!Array.isArray(manifest?.acceptance_criteria)) {
    return ['MANIFEST_ACCEPTANCE_CRITERIA_MISSING_OR_INVALID'];
  }
  const failures = [];
  const seen = new Set();
  manifest.acceptance_criteria.forEach((ac, index) => {
    if (!isNonEmptyString(ac?.ac_id)) {
      failures.push(`MANIFEST_AC_ID_MISSING:index=${index}`);
      return;
    }
    if (!KNOWN_STATUS_CATEGORIES.has(ac.status_category)) {
      failures.push(`MANIFEST_AC_STATUS_CATEGORY_INVALID:${ac.ac_id}:status_category=${ac.status_category ?? '(none)'}`);
    }
    if (seen.has(ac.ac_id)) {
      failures.push(`MANIFEST_AC_DUPLICATE:${ac.ac_id}`);
    }
    seen.add(ac.ac_id);
  });
  return failures;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// ISO-8601, the only date format in the evidence schema. Date.parse also takes looser text and may
// read another day than the one written ("2026-02-28 Mar" becomes March 2).
const ISO_DATE_PATTERN =
  /^\d{4}(?:-\d{2}(?:-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?)?)?$/i;

function isParsableDate(value) {
  if (!isNonEmptyString(value) || !ISO_DATE_PATTERN.test(value)) return false;
  // Date.parse rolls a nonexistent day over (February 30 becomes March 2), so the written day has to
  // survive a round trip. It is checked without its offset, which may legitimately change the UTC day.
  const writtenDay = value.slice(0, 10);
  const parsedDay = Date.parse(writtenDay);
  if (!Number.isFinite(parsedDay) || !new Date(parsedDay).toISOString().startsWith(writtenDay)) return false;
  return Number.isFinite(Date.parse(value));
}

function isCallCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hoursSince(isoString, now) {
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) return Infinity;
  return (now.getTime() - parsed) / (1000 * 60 * 60);
}

export function validateShaConsistency(evidence, expectedSha) {
  const failures = [];
  if (!expectedSha || !SHA_PATTERN.test(expectedSha)) {
    failures.push(
      'SHA_UNRESOLVED: no valid expected candidate SHA available; pass --expected-sha or run inside a git checkout',
    );
    return failures;
  }

  const shaFields = {
    candidate_sha: evidence?.candidate_sha,
    dev_deploy_sha: evidence?.dev_deploy?.sha,
    operational_acceptance_sha: evidence?.operational_acceptance?.sha,
  };

  for (const [field, value] of Object.entries(shaFields)) {
    if (!isNonEmptyString(value) || !SHA_PATTERN.test(value)) {
      failures.push(`SHA_MISSING:${field}`);
      continue;
    }
    if (value.toLowerCase() !== expectedSha.toLowerCase()) {
      failures.push(`SHA_MISMATCH:${field}:expected=${expectedSha}:actual=${value}`);
    }
  }

  return failures;
}

function isRunUrl(value) {
  // The URL parser can silently strip controls, turn backslashes into slashes,
  // or read a path as the host in "https:///path". Check the submitted text first.
  if (typeof value !== 'string' || /[\s\p{Cc}\\]/u.test(value)) return false;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.endsWith(':')) return false;
  try {
    return new URL(value).hostname.length > 0;
  } catch {
    return false;
  }
}

export function validateDeployUrls(evidence) {
  const failures = [];
  const devUrl = evidence?.dev_deploy?.run_url;
  const opsUrl = evidence?.operational_acceptance?.run_url;
  if (!isRunUrl(devUrl)) {
    failures.push('DEV_DEPLOY_RUN_URL_MISSING');
  }
  if (!isRunUrl(opsUrl)) {
    failures.push('OPERATIONAL_ACCEPTANCE_RUN_URL_MISSING');
  }
  return failures;
}

export function validateFreshness(evidence, maxAgeHours, now) {
  const failures = [];
  const submittedAt = evidence?.submitted_at;
  if (!isParsableDate(submittedAt)) {
    failures.push('EVIDENCE_SUBMITTED_AT_MISSING_OR_INVALID');
    return failures;
  }
  const age = hoursSince(submittedAt, now);
  if (age < 0) {
    failures.push('EVIDENCE_SUBMITTED_AT_IN_FUTURE');
  } else if (age > maxAgeHours) {
    failures.push(`EVIDENCE_STALE:age_hours=${age.toFixed(1)}:max_age_hours=${maxAgeHours}`);
  }
  return failures;
}

export function validateAcEvidence(evidence, applicableAcs, expectedSha) {
  const failures = [];
  const entries = Array.isArray(evidence?.ac_evidence) ? evidence.ac_evidence : [];
  const byAcId = new Map();
  for (const entry of entries) {
    if (entry && isNonEmptyString(entry.ac_id)) {
      byAcId.set(entry.ac_id, [...(byAcId.get(entry.ac_id) ?? []), entry]);
    }
  }

  for (const [acId, acEntries] of byAcId) {
    if (acEntries.length > 1) {
      failures.push(`AC_DUPLICATE_EVIDENCE:${acId}:entries=${acEntries.length}`);
    }
  }

  if (applicableAcs.length === 0) {
    failures.push('AC_NONE_APPLICABLE');
  }

  for (const ac of applicableAcs) {
    const acEntries = byAcId.get(ac.ac_id) ?? [];
    // Duplicates are already rejected above; there is no telling which entry counts.
    if (acEntries.length > 1) continue;
    const [entry] = acEntries;
    if (!entry) {
      failures.push(`AC_MISSING:${ac.ac_id}`);
      continue;
    }
    if (entry.result !== 'pass') {
      failures.push(`AC_NOT_PASS:${ac.ac_id}:result=${entry.result ?? '(none)'}`);
    }
    if (!isNonEmptyString(entry.run_sha) || !SHA_PATTERN.test(entry.run_sha)) {
      failures.push(`AC_RUN_SHA_MISSING:${ac.ac_id}`);
    } else if (expectedSha && entry.run_sha.toLowerCase() !== expectedSha.toLowerCase()) {
      failures.push(`AC_WRONG_SHA:${ac.ac_id}:expected=${expectedSha}:actual=${entry.run_sha}`);
    }
    if (entry.mode !== 'fixture' && entry.mode !== 'live') {
      failures.push(`AC_MODE_INVALID:${ac.ac_id}:mode=${entry.mode ?? '(none)'}`);
    } else if (ac.status_category === 'live' && entry.mode !== 'live') {
      failures.push(`AC_FIXTURE_ONLY_FOR_LIVE_CATEGORY:${ac.ac_id}`);
    }
    if (!isNonEmptyString(entry.evidence_ref)) {
      failures.push(`AC_EVIDENCE_REF_MISSING:${ac.ac_id}`);
    }
  }

  return failures;
}

export function validateCohort(evidence, enabledLanguages) {
  const failures = [];
  const cohort = evidence?.cohort;
  if (!cohort || typeof cohort !== 'object') {
    failures.push('COHORT_MISSING');
    return failures;
  }

  const hasWindowStart = isParsableDate(cohort.window_start);
  const hasWindowEnd = isParsableDate(cohort.window_end);
  if (!hasWindowStart) failures.push('COHORT_WINDOW_START_MISSING_OR_INVALID');
  if (!hasWindowEnd) failures.push('COHORT_WINDOW_END_MISSING_OR_INVALID');
  if (hasWindowStart && hasWindowEnd && Date.parse(cohort.window_end) <= Date.parse(cohort.window_start)) {
    failures.push(`COHORT_WINDOW_END_NOT_AFTER_START:start=${cohort.window_start}:end=${cohort.window_end}`);
  }
  if (!isParsableDate(evidence.submitted_at)) {
    failures.push('COHORT_WINDOW_UNVERIFIABLE_WITHOUT_SUBMITTED_AT');
  } else if (hasWindowEnd && Date.parse(cohort.window_end) > Date.parse(evidence.submitted_at)) {
    failures.push(`COHORT_WINDOW_END_AFTER_SUBMISSION:end=${cohort.window_end}:submitted_at=${evidence.submitted_at}`);
  }

  const total = cohort.total_incoming_calls;
  // Even safe per-language counts can add up to a rounded, unsafe total.
  if (!isCallCount(total) || total === 0) {
    failures.push('COHORT_TOTAL_INVALID');
    return failures;
  }

  const perLanguage = cohort.per_language && typeof cohort.per_language === 'object' ? cohort.per_language : {};
  const perLanguageKeys = Object.keys(perLanguage);
  if (perLanguageKeys.length === 0) {
    failures.push('COHORT_PER_LANGUAGE_MISSING');
    return failures;
  }

  for (const lang of perLanguageKeys) {
    if (!KNOWN_LANGUAGES.has(lang)) {
      failures.push(`COHORT_UNKNOWN_LANGUAGE:${lang}`);
    } else if (enabledLanguages && !enabledLanguages.has(lang) && (perLanguage[lang]?.total ?? 0) > 0) {
      failures.push(`COHORT_LANGUAGE_NOT_IN_SCOPE:${lang}`);
    }
  }

  for (const lang of enabledLanguages ?? []) {
    if (!perLanguageKeys.includes(lang)) {
      failures.push(`COHORT_ENABLED_LANGUAGE_MISSING:${lang}`);
    } else if (perLanguage[lang]?.total === 0) {
      failures.push(`COHORT_ENABLED_LANGUAGE_HAS_NO_CALLS:${lang}`);
    }
  }

  let languageTotalSum = 0;
  let languageExceptionSum = 0;
  let countsValid = true;
  for (const [lang, stats] of Object.entries(perLanguage)) {
    const invalidFields = ['total', 'human_exceptions'].filter((field) => !isCallCount(stats?.[field]));
    if (invalidFields.length > 0) {
      countsValid = false;
      for (const field of invalidFields) {
        failures.push(`COHORT_LANGUAGE_COUNT_INVALID:${lang}:${field}=${JSON.stringify(stats?.[field]) ?? '(none)'}`);
      }
      continue;
    }
    if (stats.human_exceptions > stats.total) {
      failures.push(
        `COHORT_LANGUAGE_EXCEPTIONS_EXCEED_TOTAL:${lang}:human_exceptions=${stats.human_exceptions}:total=${stats.total}`,
      );
    }
    languageTotalSum += stats.total;
    languageExceptionSum += stats.human_exceptions;
  }

  // The sums are only comparable once every per-language count is usable.
  if (countsValid && languageTotalSum !== total) {
    failures.push(
      `COHORT_DENOMINATOR_MISMATCH:per_language_sum=${languageTotalSum}:total_incoming_calls=${total}`,
    );
  }

  const humanExceptionCount = cohort.human_exception_count;
  const hasValidExceptionCount = isCallCount(humanExceptionCount);
  if (!hasValidExceptionCount) {
    failures.push('COHORT_HUMAN_EXCEPTION_COUNT_INVALID');
  } else if (countsValid && humanExceptionCount !== languageExceptionSum) {
    failures.push(
      `COHORT_HUMAN_EXCEPTION_COUNT_MISMATCH:per_language_sum=${languageExceptionSum}:reported=${humanExceptionCount}`,
    );
  }

  const reportedRate = cohort.human_exception_rate;
  if (!Number.isFinite(reportedRate)) {
    failures.push('COHORT_HUMAN_EXCEPTION_RATE_MISSING');
  } else if (hasValidExceptionCount) {
    const expectedRate = humanExceptionCount / total;
    if (reportedRate < 0 || reportedRate > 1 || Math.abs(expectedRate - reportedRate) > RATE_EPSILON) {
      failures.push(
        `COHORT_HUMAN_EXCEPTION_RATE_NOT_FULL_COHORT:expected=${expectedRate.toFixed(4)}:reported=${reportedRate}`,
      );
    }
  }

  return failures;
}

export function validateEnabledScope(evidence) {
  const failures = [];
  const scope = evidence?.enabled_scope;
  if (!scope || typeof scope !== 'object') {
    failures.push('ENABLED_SCOPE_MISSING');
    return { failures, languages: new Set(), routes: new Set(), modelProfiles: new Set() };
  }

  const languages = Array.isArray(scope.languages) ? scope.languages : [];
  const routes = Array.isArray(scope.routes) ? scope.routes : [];
  const modelProfiles = Array.isArray(scope.model_profiles) ? scope.model_profiles : [];

  if (languages.length === 0) failures.push('ENABLED_SCOPE_LANGUAGES_EMPTY');
  if (routes.length === 0) failures.push('ENABLED_SCOPE_ROUTES_EMPTY');
  if (modelProfiles.length === 0) failures.push('ENABLED_SCOPE_MODEL_PROFILES_EMPTY');

  for (const lang of languages) {
    if (!KNOWN_LANGUAGES.has(lang)) {
      failures.push(`ENABLED_SCOPE_UNKNOWN_LANGUAGE:${lang}`);
    }
  }

  return {
    failures,
    languages: new Set(languages),
    routes: new Set(routes),
    modelProfiles: new Set(modelProfiles),
  };
}

export function validateLanguageRouteModelProfileSignoff(
  evidence,
  enabledLanguages,
  enabledRoutes,
  enabledModelProfiles,
  now,
) {
  const failures = [];
  const signoffs = Array.isArray(evidence?.language_route_model_profile_signoff)
    ? evidence.language_route_model_profile_signoff
    : [];

  if (signoffs.length === 0) {
    failures.push('SIGNOFF_LIST_EMPTY');
  }

  const validSignoffs = signoffs.filter(
    (s) =>
      s &&
      isNonEmptyString(s.language) &&
      isNonEmptyString(s.route) &&
      isNonEmptyString(s.model_profile) &&
      isNonEmptyString(s.approver) &&
      isParsableDate(s.approved_at),
  );

  for (const s of signoffs) {
    if (!validSignoffs.includes(s)) {
      failures.push(`SIGNOFF_ENTRY_INCOMPLETE:${JSON.stringify(s)}`);
    } else if (hoursSince(s.approved_at, now) < 0) {
      failures.push(`SIGNOFF_APPROVED_AT_IN_FUTURE:${JSON.stringify(s)}`);
    }
  }

  const signedOffLanguages = new Set(validSignoffs.map((s) => s.language));
  const signedOffRoutes = new Set(validSignoffs.map((s) => s.route));
  const signedOffProfiles = new Set(validSignoffs.map((s) => s.model_profile));

  for (const lang of enabledLanguages) {
    if (!signedOffLanguages.has(lang)) {
      failures.push(`SIGNOFF_MISSING_FOR_LANGUAGE:${lang}`);
    }
  }
  for (const route of enabledRoutes) {
    if (!signedOffRoutes.has(route)) {
      failures.push(`SIGNOFF_MISSING_FOR_ROUTE:${route}`);
    }
  }
  for (const profile of enabledModelProfiles) {
    if (!signedOffProfiles.has(profile)) {
      failures.push(`SIGNOFF_MISSING_FOR_MODEL_PROFILE:${profile}`);
    }
  }

  return failures;
}

export function validateAuthorization(evidence, now) {
  const failures = [];
  const auth = evidence?.pilot_operational_authorization;
  if (isNonEmptyString(auth)) {
    failures.push('AUTHORIZATION_IS_BARE_STRING_NOT_STRUCTURED_APPROVAL');
    return failures;
  }
  if (!auth || typeof auth !== 'object') {
    failures.push('AUTHORIZATION_MISSING');
    return failures;
  }
  if (auth.authorized !== true) {
    failures.push('AUTHORIZATION_NOT_GRANTED');
  }
  if (!isNonEmptyString(auth.approver)) {
    failures.push('AUTHORIZATION_APPROVER_MISSING');
  }
  if (!isParsableDate(auth.approved_at)) {
    failures.push('AUTHORIZATION_APPROVED_AT_MISSING_OR_INVALID');
  } else {
    if (hoursSince(auth.approved_at, now) < 0) {
      failures.push('AUTHORIZATION_APPROVED_AT_IN_FUTURE');
    }
    // Pilot traffic may only open after explicit authorization (operations runbook section 1, item 3).
    const windowStart = evidence.cohort?.window_start;
    if (!isParsableDate(windowStart)) {
      failures.push('AUTHORIZATION_UNVERIFIABLE_WITHOUT_COHORT_WINDOW_START');
    } else if (Date.parse(auth.approved_at) >= Date.parse(windowStart)) {
      failures.push(
        `AUTHORIZATION_NOT_BEFORE_COHORT_WINDOW:approved_at=${auth.approved_at}:window_start=${windowStart}`,
      );
    }
  }
  if (!isNonEmptyString(auth.reference) || !AUTH_REF_PATTERN.test(auth.reference)) {
    failures.push('AUTHORIZATION_REFERENCE_INVALID');
  }
  return failures;
}

function validateDrill(drill, fieldLabel, maxDrillAgeHours, now) {
  const failures = [];
  if (!drill || typeof drill !== 'object') {
    failures.push(`${fieldLabel}_MISSING`);
    return failures;
  }
  if (!isParsableDate(drill.drill_date)) {
    failures.push(`${fieldLabel}_DATE_MISSING_OR_INVALID`);
  } else {
    const age = hoursSince(drill.drill_date, now);
    if (age < 0) {
      failures.push(`${fieldLabel}_DATE_IN_FUTURE`);
    } else if (age > maxDrillAgeHours) {
      failures.push(`${fieldLabel}_STALE:age_hours=${age.toFixed(1)}:max_age_hours=${maxDrillAgeHours}`);
    }
  }
  if (!isNonEmptyString(drill.executor)) {
    failures.push(`${fieldLabel}_EXECUTOR_MISSING`);
  }
  if (!isNonEmptyString(drill.scenario)) {
    failures.push(`${fieldLabel}_SCENARIO_MISSING`);
  }
  if (drill.outcome !== 'pass') {
    failures.push(`${fieldLabel}_OUTCOME_NOT_PASS:outcome=${drill.outcome ?? '(none)'}`);
  }
  if (!isNonEmptyString(drill.artifact_ref)) {
    failures.push(`${fieldLabel}_ARTIFACT_REF_MISSING`);
  }
  return failures;
}

export function validateDrills(evidence, maxDrillAgeHours, now) {
  return [
    ...validateDrill(evidence?.staffing_callback_drill_evidence, 'STAFFING_CALLBACK_DRILL', maxDrillAgeHours, now),
    ...validateDrill(evidence?.kill_switch_rollback_drill_evidence, 'KILL_SWITCH_ROLLBACK_DRILL', maxDrillAgeHours, now),
  ];
}

/**
 * Runs the full pilot acceptance gate and returns an aggregate report whose
 * boolean keys mirror UV-EXEC-029's `required_acceptance` list, plus the full
 * set of failure codes that justify each `false`.
 */
export function runPilotAcceptanceGate(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const maxAgeHours = options.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  const maxDrillAgeHours = options.maxDrillAgeHours ?? DEFAULT_MAX_DRILL_AGE_HOURS;
  const manifestPath = options.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const evidencePath = options.evidencePath ?? DEFAULT_EVIDENCE_PATH;

  const manifestLoad = loadJson(manifestPath, 'MANIFEST');
  const evidenceLoad = loadJson(evidencePath, 'EVIDENCE');

  const globalFailures = [];
  // A non-finite limit makes every staleness comparison false, so no evidence would ever expire.
  if (!Number.isFinite(maxAgeHours)) globalFailures.push(`MAX_AGE_HOURS_INVALID:${maxAgeHours}`);
  if (!Number.isFinite(maxDrillAgeHours)) globalFailures.push(`MAX_DRILL_AGE_HOURS_INVALID:${maxDrillAgeHours}`);
  if (manifestLoad.error) globalFailures.push(manifestLoad.error);
  if (evidenceLoad.error) globalFailures.push(evidenceLoad.error);

  if (globalFailures.length > 0) {
    return {
      ok: false,
      failures: globalFailures,
      report: null,
    };
  }

  const manifest = manifestLoad.value;
  const evidence = evidenceLoad.value;
  const expectedSha = resolveExpectedSha(options.expectedSha);
  const applicableAcs = getApplicableAcs(manifest);
  const pendingAcIds = getPendingAcs(manifest).map((ac) => ac.ac_id);

  const shaFailures = validateShaConsistency(evidence, expectedSha);
  const urlFailures = validateDeployUrls(evidence);
  const freshnessFailures = validateFreshness(evidence, maxAgeHours, now);
  const acFailures = [
    ...validateManifestAcs(manifest),
    ...validateAcEvidence(evidence, applicableAcs, expectedSha),
  ];
  const scope = validateEnabledScope(evidence);
  const cohortFailures = validateCohort(evidence, scope.languages);
  const signoffFailures = validateLanguageRouteModelProfileSignoff(
    evidence,
    scope.languages,
    scope.routes,
    scope.modelProfiles,
    now,
  );
  const authorizationFailures = validateAuthorization(evidence, now);
  const drillFailures = validateDrills(evidence, maxDrillAgeHours, now);

  const allFailures = [
    ...shaFailures,
    ...urlFailures,
    ...freshnessFailures,
    ...acFailures,
    ...scope.failures,
    ...cohortFailures,
    ...signoffFailures,
    ...authorizationFailures,
    ...drillFailures,
  ];

  const requiredAcceptance = {
    pilot_operational_authorization: authorizationFailures.length === 0,
    dev_deploy_run_url: !urlFailures.includes('DEV_DEPLOY_RUN_URL_MISSING'),
    dev_deploy_sha: !shaFailures.some((f) => f.includes('dev_deploy_sha')),
    operational_acceptance_run_url: !urlFailures.includes('OPERATIONAL_ACCEPTANCE_RUN_URL_MISSING'),
    operational_acceptance_sha: !shaFailures.some((f) => f.includes('operational_acceptance_sha')),
    all_applicable_ac_evidence: acFailures.length === 0,
    human_exception_rate_full_cohort: cohortFailures.length === 0,
    language_route_model_profile_signoff: signoffFailures.length === 0 && scope.failures.length === 0,
    staffing_callback_drill_evidence: !drillFailures.some((f) => f.startsWith('STAFFING_CALLBACK_DRILL')),
    kill_switch_rollback_drill_evidence: !drillFailures.some((f) => f.startsWith('KILL_SWITCH_ROLLBACK_DRILL')),
  };

  const ok = allFailures.length === 0 && Object.values(requiredAcceptance).every(Boolean);

  return {
    ok,
    failures: allFailures,
    report: {
      evaluated_at: now.toISOString(),
      expected_sha: expectedSha,
      applicable_ac_ids: applicableAcs.map((ac) => ac.ac_id),
      pending_ac_ids: pendingAcIds,
      pending_ac_count: pendingAcIds.length,
      required_acceptance: requiredAcceptance,
    },
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--evidence' && i + 1 < argv.length) {
      options.evidencePath = path.resolve(argv[++i]);
    } else if (arg === '--manifest' && i + 1 < argv.length) {
      options.manifestPath = path.resolve(argv[++i]);
    } else if (arg === '--expected-sha' && i + 1 < argv.length) {
      options.expectedSha = argv[++i];
    } else if (arg === '--max-age-hours') {
      options.maxAgeHours = Number(argv[++i]);
    } else if (arg === '--max-drill-age-hours') {
      options.maxDrillAgeHours = Number(argv[++i]);
    } else if (arg === '--output' && i + 1 < argv.length) {
      options.output = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    }
  }
  return options;
}

function printHelp() {
  console.log(`
Usage: node check-unattended-voice-pilot.mjs --evidence <path> [options]

Read-only pilot acceptance gate for UV-EXEC-029. Validates a submitted pilot
evidence bundle against the existing acceptance manifest and candidate SHA.
Never enables pilot traffic, contacts telephony providers, or mutates flags.

Options:
  --evidence <path>          Path to the pilot evidence JSON bundle (required)
  --manifest <path>          Path to the acceptance manifest (default: docs/04-uat/unattended-voice-acceptance-manifest.json)
  --expected-sha <sha>       Candidate SHA to validate against (default: git rev-parse HEAD)
  --max-age-hours <n>        Max evidence submission age in hours, finite number (default: ${DEFAULT_MAX_AGE_HOURS})
  --max-drill-age-hours <n>  Max drill evidence age in hours, finite number (default: ${DEFAULT_MAX_DRILL_AGE_HOURS})
  --output <path>            Optional path to write the JSON aggregate report
  --help, -h                 Show this help message
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    process.exit(0);
  }
  if (!options.evidencePath) {
    console.error('[FAIL] --evidence <path> is required.');
    printHelp();
    process.exit(1);
  }

  console.log('======================================================================');
  console.log('  Unattended Voice Booking - Pilot Acceptance Gate (UV-EXEC-029)      ');
  console.log('======================================================================');
  console.log(`Evidence:  ${options.evidencePath}`);
  console.log(`Manifest:  ${options.manifestPath ?? DEFAULT_MANIFEST_PATH}`);
  console.log('----------------------------------------------------------------------');

  const { ok, failures, report } = runPilotAcceptanceGate(options);

  if (report) {
    console.log(`Expected SHA: ${report.expected_sha ?? '(unresolved)'}`);
    console.log(`Applicable ACs (non-pending): ${report.applicable_ac_ids.length}`);
    console.log(`Pending ACs not checked: ${report.pending_ac_count}`);
    if (report.pending_ac_count > 0) {
      console.log(`  ${report.pending_ac_ids.join(', ')}`);
    }
    console.log('Required acceptance fields:');
    for (const [key, value] of Object.entries(report.required_acceptance)) {
      console.log(`  ${value ? '[PASS]' : '[FAIL]'} ${key}`);
    }
  }

  if (failures.length > 0) {
    console.error('\nFailures:');
    for (const failure of failures) {
      console.error(`  [FAIL] ${failure}`);
    }
  }

  if (options.output && report) {
    fs.writeFileSync(options.output, JSON.stringify({ ok, failures, report }, null, 2), 'utf-8');
    console.log(`\nSaved aggregate report to ${options.output}`);
  }

  console.log('----------------------------------------------------------------------');
  console.log(ok ? '[PASS] Pilot acceptance gate passed.' : '[FAIL] Pilot acceptance gate rejected this evidence bundle.');
  console.log('This gate only validates/aggregates submitted evidence. It does not');
  console.log('enable pilot traffic, alter rollout flags, or contact telephone providers.');

  process.exit(ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (invokedDirectly) {
  main().catch((err) => {
    console.error('[ERROR] Pilot acceptance gate crashed:', err);
    process.exit(1);
  });
}
