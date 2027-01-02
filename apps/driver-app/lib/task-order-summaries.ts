import type { ApiClient } from "@drts/api-client";
import type {
  DriverTaskOrderSummary,
  UnifiedDriverTaskView,
} from "@drts/contracts";
import {
  getDriverJobsCacheScope,
  getDriverJobsSnapshot,
} from "./driver-jobs-cache";

// Home and Jobs can poll together. Leave room for Trip's route read even
// when the inbox polls every five seconds and every summary is missing.
const MAX_DETAIL_READS = 4;
// ApiClientError exposes the status but not Retry-After. Match the server block.
const DETAIL_BACKOFF_MS = 5 * 60 * 1000;
let backoff: { sessionEpoch: number; until: number } | undefined;

export function isTaskReadRateLimited(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    error.statusCode === 429
  );
}

function isPastTask(task: UnifiedDriverTaskView) {
  switch (task.localStatus) {
    case "completed":
    case "rejected":
    case "cancelled":
    case "completed_synced":
    case "lost_race":
    case "cancelled_by_platform":
      return true;
    default:
      return (
        task.driverActionState === "completed" ||
        task.driverActionState === "read_only"
      );
  }
}

/** Home and Jobs share the session's backoff, but always consume batch data. */
export async function loadDriverOrderSummaries(
  client: Pick<ApiClient, "getDriverTaskOrder" | "getOrder">,
  tasks: UnifiedDriverTaskView[],
  scope = getDriverJobsCacheScope(),
): Promise<Record<string, DriverTaskOrderSummary>> {
  const result: Record<string, DriverTaskOrderSummary> = {};
  const supplied = new Set<string>();
  const trips = new Map<string, UnifiedDriverTaskView>();
  const offers = new Map<string, UnifiedDriverTaskView>();
  const past: UnifiedDriverTaskView[] = [];

  for (const task of tasks) {
    const { orderId, orderSummary } = task;
    if (!orderId) continue;
    if (orderSummary !== undefined) {
      // Explicit null is authoritative, even for a duplicate legacy row.
      supplied.add(orderId);
      if (orderSummary?.orderId === orderId) result[orderId] = orderSummary;
    } else if (isPastTask(task)) {
      past.push(task);
    } else if (
      task.driverActionState === "in_progress" ||
      task.localStatus === "proof_pending"
    ) {
      trips.set(orderId, task);
    } else {
      offers.set(orderId, task);
    }
  }

  const cached =
    past.length && scope.ownerDriverId ? getDriverJobsSnapshot(scope) : null;
  if (cached) {
    const byTask = new Map(cached.tasks.map((task) => [task.taskId, task]));
    for (const task of past) {
      const { orderId } = task;
      const previous = byTask.get(task.taskId);
      const summary = cached.orderMap[orderId];
      if (
        !supplied.has(orderId) &&
        !trips.has(orderId) &&
        !offers.has(orderId) &&
        previous?.orderId === orderId &&
        previous.sourcePlatform === task.sourcePlatform &&
        summary?.orderId === orderId
      ) {
        result[orderId] = summary;
      }
    }
  }

  for (const id of supplied) {
    trips.delete(id);
    offers.delete(id);
  }
  for (const id of trips.keys()) offers.delete(id);

  // Reserve a slot for an offer even if multiple trips precede it.
  const queue = [...trips.values()].slice(
    0,
    MAX_DETAIL_READS - (offers.size ? 1 : 0),
  );
  queue.push(...[...offers.values()].slice(0, MAX_DETAIL_READS - queue.length));

  for (const task of queue) {
    // The client proxy follows the current login. Never continue an old
    // batch with a replacement driver's identity.
    if (getDriverJobsCacheScope().sessionEpoch !== scope.sessionEpoch)
      return {};
    if (
      backoff?.sessionEpoch === scope.sessionEpoch &&
      Date.now() < backoff.until
    )
      break;
    try {
      const order =
        task.sourcePlatform === "drts"
          ? await client.getDriverTaskOrder(task.taskId)
          : await client.getOrder(task.orderId);
      if (order.orderId === task.orderId) result[task.orderId] = order;
    } catch (error) {
      if (isTaskReadRateLimited(error)) {
        if (getDriverJobsCacheScope().sessionEpoch === scope.sessionEpoch) {
          backoff = {
            sessionEpoch: scope.sessionEpoch,
            until: Date.now() + DETAIL_BACKOFF_MS,
          };
        }
        break;
      }
      // A missing order leaves its existing unavailable label in place.
    }
  }
  return result;
}
