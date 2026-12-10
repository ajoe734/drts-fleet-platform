/** Canonical Driver preference values. This is client-local presentation state only. */
export type DriverLocale = "zh-TW" | "en";
export type DriverLocaleSnapshot = Readonly<{
  driverId: string | null;
  locale: DriverLocale;
  revision: number;
}>;
const defaultSnapshot: DriverLocaleSnapshot = {
  driverId: null,
  locale: "zh-TW",
  revision: 0,
};
let snapshot: DriverLocaleSnapshot = defaultSnapshot;
let ownerGeneration = 0;
export function getDriverLocaleOwnerGeneration(): number {
  return ownerGeneration;
}
const listeners = new Set<() => void>();

export function resolveDriverLocale(
  language: string | null | undefined,
): DriverLocale {
  return language === "en" || language === "en-US" ? "en" : "zh-TW";
}
export function getDriverLocale(): DriverLocale {
  return snapshot.locale;
}
export function getDriverLocaleSnapshot(): DriverLocaleSnapshot {
  return snapshot;
}
export function getDefaultDriverLocaleSnapshot(): DriverLocaleSnapshot {
  return defaultSnapshot;
}
export function subscribeDriverLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
/** Call only for the current owner's committed preference (read or successful save ACK). */
export function commitDriverLocale(
  language: string | null | undefined,
  driverId: string,
): void {
  const locale = resolveDriverLocale(language);
  if (snapshot.driverId !== driverId) ownerGeneration += 1;

  snapshot = { driverId, locale, revision: snapshot.revision + 1 };
  listeners.forEach((listener) => listener());
}
/** Existing identity/cache teardown must not leave another driver's preference behind. */
export function resetDriverLocale(): void {
  if (snapshot === defaultSnapshot) return;
  ownerGeneration += 1;
  snapshot = { ...defaultSnapshot, revision: snapshot.revision + 1 };
  listeners.forEach((listener) => listener());
}

/** Publish identity changes without letting a previous driver's preference leak. */
export function setDriverLocaleOwner(driverId: string | null): void {
  if (snapshot.driverId === driverId) return;
  ownerGeneration += 1;
  snapshot = { driverId, locale: "zh-TW", revision: snapshot.revision + 1 };
  listeners.forEach((listener) => listener());
}

/** The existing SDK returns unknown; read only the real same-driver preference fields. */
export function commitDriverLocaleRecord(
  record: unknown,
  driverId: string,
): boolean {
  if (
    typeof record !== "object" ||
    record === null ||
    !("driverId" in record) ||
    record.driverId !== driverId ||
    !("language" in record) ||
    typeof record.language !== "string"
  )
    return false;
  commitDriverLocale(record.language, driverId);
  return true;
}
