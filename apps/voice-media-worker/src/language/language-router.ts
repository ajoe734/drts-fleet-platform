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
