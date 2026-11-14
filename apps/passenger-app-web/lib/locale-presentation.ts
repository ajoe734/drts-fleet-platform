import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { zhTW, enUS } from "./translations";
import type { PassengerLocale } from "./locale-config";

// Immutable translation resources only; no request or user locale is stored globally.
const toEnglish = new Map<string, string>();
const toChinese = new Map<string, string>();
function resourceObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function collectResourcePair(chinese: unknown, english: unknown): void {
  if (typeof chinese === "string" && typeof english === "string") {
    toEnglish.set(chinese, english);
    toChinese.set(english, chinese);
  } else if (Array.isArray(chinese) && Array.isArray(english)) {
    const left: readonly unknown[] = chinese;
    const right: readonly unknown[] = english;
    left.forEach((item, index) => collectResourcePair(item, right[index]));
  } else if (resourceObject(chinese) && resourceObject(english)) {
    for (const [key, value] of Object.entries(chinese))
      collectResourcePair(value, english[key]);
  }
}
const englishEntries = new Map(Object.entries<unknown>(enUS));
for (const [key, value] of Object.entries<unknown>(zhTW)) {
  collectResourcePair(value, englishEntries.get(key));
}

/** Use at known presentation boundaries, never on identities, addresses or commands. */
export function localizePassengerText(
  value: string,
  locale: PassengerLocale,
): string {
  return (locale === "en-US" ? toEnglish : toChinese).get(value) ?? value;
}

/** Only known UI copy inside a message boundary; inputs, props and handlers stay untouched. */
export function localizePassengerContent(
  children: ReactNode,
  locale: PassengerLocale,
): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") return localizePassengerText(child, locale);
    if (
      isValidElement<{ children?: ReactNode }>(child) &&
      child.props.children !== undefined
    ) {
      return cloneElement(
        child,
        undefined,
        localizePassengerContent(child.props.children, locale),
      );
    }
    return child;
  });
}
