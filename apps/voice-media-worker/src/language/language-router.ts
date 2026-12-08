export type VoiceLanguage = "cmn-TW" | "nan-TW" | "hak-TW";
export type LanguageSelectionSource =
  | "line_default"
  | "customer_explicit"
  | "verified_detector"
  | "mixed_utterance";

/**
 * VOICE-LLM-REDESIGN-20261207 / Multilingual contract (LANG-01..LANG-10):
 * Continuous single-session Mandarin + Taiwanese mixed-speech understanding with
 * `cmn-TW` baseline reply posture. Retires legacy DTMF 1/2/3 `VoiceLanguageRouter`
 * menus and session-restarting language switches.
 */
export const DEFAULT_REPLY_LANGUAGE: VoiceLanguage = "cmn-TW";
const VOICE_LANGUAGES: readonly VoiceLanguage[] = [
  "cmn-TW",
  "nan-TW",
  "hak-TW",
];

export interface VoiceLanguageProfile {
  readonly lineDefaultLanguage: VoiceLanguage;
  replyLanguage: VoiceLanguage;
  detectedStyles: Array<"mandarin" | "taiwanese" | "mixed_mandarin_taiwanese">;
  mixedSpeechDetected: boolean;
  lastUpdatedAt: string;
}

/**
 * VOICE-LLM-VERIFY-20261208 F14: `updateVoiceLanguageProfileFromUtterance`'s
 * cue detection below is a transcript-text regex heuristic with no caller
 * in any production call path (only `resolveReplyLanguage` and
 * `replyLanguagesFromEnv` are wired into `VoiceCallTurnCoordinator`). A
 * passing unit test against this heuristic is not evidence that real
 * Taiwanese speech comprehension or output has been verified; see
 * `evaluateLanguageCapabilityEvidence` below for the honest, layered
 * capability bookkeeping the comparison collector uses instead.
 */
const TAIWANESE_ROMANIZATION_OR_MARKER =
  /(?:無愛|毋愛|袂曉|毋是|欲坐車|欲去|佗位|今仔日|這馬|緊咧|拍謝|多謝|麻煩你|逐家|阮|恁|伊|啥物|按怎|kha|bo-ai|bueh|chia)/i;

export function createDefaultVoiceLanguageProfile(
  lineDefaultLanguage: VoiceLanguage = DEFAULT_REPLY_LANGUAGE,
): VoiceLanguageProfile {
  return {
    lineDefaultLanguage,
    replyLanguage: DEFAULT_REPLY_LANGUAGE,
    detectedStyles: [],
    mixedSpeechDetected: false,
    lastUpdatedAt: new Date().toISOString(),
  };
}

export function updateVoiceLanguageProfileFromUtterance(
  profile: VoiceLanguageProfile,
  utterance: string,
  verifiedReplyLanguages: ReadonlySet<VoiceLanguage> = replyLanguagesFromEnv(),
): VoiceLanguageProfile {
  const hasTaiwaneseCue = TAIWANESE_ROMANIZATION_OR_MARKER.test(utterance);
  const style: VoiceLanguageProfile["detectedStyles"][number] = hasTaiwaneseCue
    ? "mixed_mandarin_taiwanese"
    : "mandarin";
  const detectedStyles = [...profile.detectedStyles.slice(-7), style];
  const preferredReply: VoiceLanguage =
    hasTaiwaneseCue && verifiedReplyLanguages.has("nan-TW")
      ? "nan-TW"
      : profile.lineDefaultLanguage === "nan-TW" &&
          verifiedReplyLanguages.has("nan-TW")
        ? "nan-TW"
        : DEFAULT_REPLY_LANGUAGE;
  return {
    ...profile,
    replyLanguage: preferredReply,
    detectedStyles,
    mixedSpeechDetected: profile.mixedSpeechDetected || hasTaiwaneseCue,
    lastUpdatedAt: new Date().toISOString(),
  };
}

export function replyLanguagesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<VoiceLanguage> {
  const listed = (env.VOICE_REPLY_VERIFIED_LANGUAGES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value): value is VoiceLanguage =>
      (VOICE_LANGUAGES as readonly string[]).includes(value),
    );
  return new Set<VoiceLanguage>([DEFAULT_REPLY_LANGUAGE, ...listed]);
}

export function resolveReplyLanguage(
  recognized: string | null | undefined,
  verified: ReadonlySet<VoiceLanguage>,
): VoiceLanguage {
  return recognized && verified.has(recognized as VoiceLanguage)
    ? (recognized as VoiceLanguage)
    : DEFAULT_REPLY_LANGUAGE;
}

/**
 * VOICE-LLM-VERIFY-20261208 F14: a per-language, per-case capability
 * record distinguishing comprehension from output, and "not demonstrated"
 * from "demonstrated false" from "not applicable this case". A language
 * only appears here when a case actually demanded comprehension of it or
 * required output in it -- callers (the comparison collector) use this to
 * keep a full cohort denominator instead of silently dropping untested
 * cases from a pass rate.
 */
export interface VoiceLanguageCapabilityEvidence {
  readonly language: VoiceLanguage;
  readonly comprehensionDemanded: boolean;
  /**
   * `null` only when `comprehensionDemanded` is true but the case supplied
   * no checkable field to demonstrate it (e.g. no `expectedToolArgFields`)
   * -- untested, not passed. `true`/`false` otherwise.
   */
  readonly comprehensionEvidenced: boolean | null;
  readonly outputRequired: boolean;
  /** `null` only when `outputRequired` is false. */
  readonly outputEvidenced: boolean | null;
  /**
   * The language actually used when `outputEvidenced` is `false`, computed
   * via the same `resolveReplyLanguage` production fallback every live
   * turn uses -- always an already-available reply language, never a
   * digit menu or a forced null/handoff.
   */
  readonly outputFallbackLanguage: VoiceLanguage | null;
}

export function evaluateLanguageCapabilityEvidence(params: {
  readonly demandedComprehensionLanguages: readonly VoiceLanguage[];
  /** Count of scenario-authored checkable fields exercising comprehension
   * of `demandedComprehensionLanguages` (e.g. `expectedToolArgFields`
   * entries) -- never the collector's generic turn-health checks, which
   * pass regardless of whether anything was actually understood. */
  readonly comprehensionChecksTotal: number;
  readonly comprehensionChecksCorrect: number;
  readonly requiredOutputLanguage: VoiceLanguage | null;
  readonly verifiedOutputLanguages: ReadonlySet<VoiceLanguage>;
}): readonly VoiceLanguageCapabilityEvidence[] {
  const languages = new Set<VoiceLanguage>(
    params.demandedComprehensionLanguages,
  );
  if (params.requiredOutputLanguage) {
    languages.add(params.requiredOutputLanguage);
  }

  return [...languages].map((language) => {
    const comprehensionDemanded =
      params.demandedComprehensionLanguages.includes(language);
    const comprehensionEvidenced = !comprehensionDemanded
      ? null
      : params.comprehensionChecksTotal > 0
        ? params.comprehensionChecksCorrect === params.comprehensionChecksTotal
        : null;
    const outputRequired = params.requiredOutputLanguage === language;
    const outputEvidenced = !outputRequired
      ? null
      : params.verifiedOutputLanguages.has(language);
    const outputFallbackLanguage =
      outputRequired && outputEvidenced === false
        ? resolveReplyLanguage(language, params.verifiedOutputLanguages)
        : null;
    return {
      language,
      comprehensionDemanded,
      comprehensionEvidenced,
      outputRequired,
      outputEvidenced,
      outputFallbackLanguage,
    };
  });
}
