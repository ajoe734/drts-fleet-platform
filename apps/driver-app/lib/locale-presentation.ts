import { DRIVER_UI_MESSAGES, type DriverMessageKey } from "./translations";
import { getDriverStringResources } from "./strings";
import { getDriverLocale, type DriverLocale } from "./driver-locale";

export function getDriverLocaleTag(
  locale: DriverLocale = getDriverLocale(),
): "zh-TW" | "en-US" {
  return locale === "en" ? "en-US" : "zh-TW";
}
export function driverMessage(
  key: DriverMessageKey,
  args: readonly unknown[] = [],
  locale: DriverLocale = getDriverLocale(),
): string {
  const row = DRIVER_UI_MESSAGES[key];
  const template = locale === "en" ? row.en : row.zhTW;
  return template.replace(/\{(\d+)\}/g, (_match, index: string) =>
    String(args[Number(index)]),
  );
}
const pairs: Array<readonly [string, string]> = [];
function collect(left: unknown, right: unknown): void {
  if (typeof left === "string" && typeof right === "string") {
    if (left !== right) pairs.push([left, right]);
    return;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    left.forEach((value: unknown, index: number) =>
      collect(value, right[index]),
    );
    return;
  }
  if (
    typeof left === "object" &&
    left !== null &&
    typeof right === "object" &&
    right !== null
  ) {
    const lhs = left as Record<string, unknown>;
    const rhs = right as Record<string, unknown>;
    for (const key of Object.keys(lhs)) {
      if (
        ![
          "id",
          "value",
          "state",
          "status",
          "variant",
          "kind",
          "code",
          "key",
        ].includes(key)
      )
        collect(lhs[key], rhs[key]);
    }
  }
}
collect(getDriverStringResources("zh-TW"), getDriverStringResources("en"));
for (const row of Object.values(DRIVER_UI_MESSAGES))
  if (row.zhTW !== row.en) pairs.push([row.zhTW, row.en]);
const english = new Map(pairs);
const chinese = new Map(pairs.map(([zh, en]) => [en, zh]));
// A complete, recognized LOCAL message may have been produced before a locale
// change. Preserve captured raw arguments; do not translate arbitrary data or
// replace substrings in a rendered page.
function templatePattern(template: string): RegExp {
  return new RegExp(
    "^" +
      template
        .split(/(\{\d+\})/g)
        .map((part) =>
          /^\{\d+\}$/.test(part)
            ? "([\\s\\S]*?)"
            : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        )
        .join("") +
      "$",
  );
}
const templates = pairs
  .filter(([zh, en]) => /\{\d+\}/.test(zh) && /\{\d+\}/.test(en))
  .map(([zh, en]) => ({
    zh,
    en,
    zhPattern: templatePattern(zh),
    enPattern: templatePattern(en),
  }));

/** Call only for known local UI messages/labels, never names, addresses, codes or commands. */
export function localizeDriverText(
  value: string | (() => string),
  locale?: DriverLocale,
): string;
export function localizeDriverText(
  value: string | (() => string) | undefined,
  locale?: DriverLocale,
): string | undefined;
export function localizeDriverText(
  value: string | (() => string) | null,
  locale?: DriverLocale,
): string | null;
export function localizeDriverText(
  value: string | (() => string) | null | undefined,
  locale?: DriverLocale,
): string | null | undefined;
export function localizeDriverText(
  value: string | (() => string) | null | undefined,
  locale: DriverLocale = getDriverLocale(),
): string | null | undefined {
  if (value == null) return value;
  // External errors keep their raw provenance; only their local fallback is reevaluated.
  if (typeof value === "function") return value();
  const exact = (locale === "en" ? english : chinese).get(value);
  if (exact !== undefined) return exact;
  for (const template of templates) {
    const match = (
      locale === "en" ? template.zhPattern : template.enPattern
    ).exec(value);
    if (!match) continue;
    const source = locale === "en" ? template.zh : template.en;
    const slots = Array.from(source.matchAll(/\{(\d+)\}/g), (item) =>
      Number(item[1]),
    );
    const args = new Map(
      slots.map((slot, index) => [slot, match[index + 1] ?? ""]),
    );
    return (locale === "en" ? template.en : template.zh).replace(
      /\{(\d+)\}/g,
      (_placeholder, index: string) => args.get(Number(index)) ?? "",
    );
  }
  return value;
}
/** Locale-specific presentation of an existing number/date; no transport or stored values change. */
export function formatDriverDate(
  value: string | number | Date,
  options?: Intl.DateTimeFormatOptions,
  locale: DriverLocale = getDriverLocale(),
): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toLocaleString(getDriverLocaleTag(locale), options);
}
