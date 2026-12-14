// Owned dispatch and provider mirrors compete for the same driver, even
// when there is no mirror or presence row to lock yet.
export function driverAcceptanceLockKey(driverId: string) {
  return `dispatch-driver-acceptance:${driverId}`;
}
