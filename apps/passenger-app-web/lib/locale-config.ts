export type PassengerLocale = "zh-TW" | "en-US";

/** Each language under its own name; the same in every display language. */
export const PASSENGER_LOCALE_NAMES: Record<PassengerLocale, string> = {
  "zh-TW": "繁體中文",
  "en-US": "English",
};

export const DEFAULT_PASSENGER_LOCALE: PassengerLocale = "zh-TW";
export const PASSENGER_LOCALE_COOKIE = "drts-locale-v2";
export const PASSENGER_LOCALE_STORAGE_KEY = "drts-locale-v2";

/** Preserve every resource key, tuple and function signature across locales. */
export type LocalizedResource<T> = T extends (
  ...args: infer Args
) => infer Result
  ? (...args: Args) => Result
  : T extends string
    ? string
    : T extends readonly unknown[]
      ? { readonly [Key in keyof T]: LocalizedResource<T[Key]> }
      : T extends object
        ? { readonly [Key in keyof T]: LocalizedResource<T[Key]> }
        : T;

export function resolvePassengerLocale(value: unknown): PassengerLocale {
  return value === "en" || value === "en-US" ? "en-US" : "zh-TW";
}

export function passengerLocalePreference(
  locale: PassengerLocale,
): "zh" | "en" {
  return locale === "en-US" ? "en" : "zh";
}
