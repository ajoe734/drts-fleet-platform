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

// A reassignment can leave multiple tasks for one order. An explicit batch
// answer (including null) wins, then a live trip, then an offer, then history.
const priority = { batch: 0, trip: 1, offer: 2, history: 3 };

function summarySource(task: UnifiedDriverTaskView): keyof typeof priority {
  if (task.orderSummary !== undefined) return "batch";
  const { localStatus, driverActionState } = task;
  if (driverActionState === "completed" || driverActionState === "read_only") {
    return "history";
  }
  switch (localStatus) {
    case "accepted":
    case "enroute_pickup":
    case "arrived_pickup":
    case "on_trip":
    case "proof_pending":
    case "confirmed_by_platform":
      return "trip";
    case "pending_acceptance":
    case "received":
    case "broadcasted":
    case "accept_pending":
      return "offer";
    default:
      // Older producers without status fields retain a bounded lookup.
      if (!localStatus)
        return driverActionState === "in_progress" ? "trip" : "offer";
      return "history";
  }
}

function groupOrders(tasks: UnifiedDriverTaskView[]) {
  const unique = new Map<string, UnifiedDriverTaskView>();
  for (const task of tasks) {
    if (!task.orderId) continue;
    const previous = unique.get(task.orderId);
    if (
      !previous ||
      priority[summarySource(task)] < priority[summarySource(previous)]
    ) {
      unique.set(task.orderId, task);
    }
  }
  const groups: Record<keyof typeof priority, UnifiedDriverTaskView[]> = {
    batch: [],
    trip: [],
    offer: [],
    history: [],
  };
  for (const task of unique.values()) groups[summarySource(task)].push(task);
  return groups;
}

/** Home and Jobs share the session's backoff, but always consume batch data. */
export async function loadDriverOrderSummaries(
  client: Pick<ApiClient, "getDriverTaskOrder" | "getOrder">,
  tasks: UnifiedDriverTaskView[],
  scope = getDriverJobsCacheScope(),
  options?: { includeCompletedFares: boolean },
): Promise<Record<string, DriverTaskOrderSummary>> {
  // The client proxy follows the current login. Stop before another request
  // and discard any response that arrives after sign-out or account change.
  const isCurrent = () =>
    getDriverJobsCacheScope().sessionEpoch === scope.sessionEpoch;
  if (!isCurrent()) return {};

  const result: Record<string, DriverTaskOrderSummary> = {};
  const { batch, trip, offer, history } = groupOrders(tasks);
  for (const { orderId, orderSummary } of batch) {
    if (orderSummary?.orderId === orderId) result[orderId] = orderSummary;
  }

  const cached =
    history.length && scope.ownerDriverId ? getDriverJobsSnapshot(scope) : null;
  if (cached) {
    const byTask = new Map(cached.tasks.map((task) => [task.taskId, task]));
    for (const { taskId, orderId, sourcePlatform } of history) {
      const previous = byTask.get(taskId);
      const summary = cached.orderMap[orderId];
      if (
        previous?.orderId === orderId &&
        previous.sourcePlatform === sourcePlatform &&
        summary?.orderId === orderId
      ) {
        result[orderId] = summary;
      }
    }
  }

  // Reserve a slot for an offer even if multiple trips precede it.
  const queue = trip.slice(0, MAX_DETAIL_READS - (offer.length ? 1 : 0));
  queue.push(...offer.slice(0, MAX_DETAIL_READS - queue.length));
  // Older successful task views omitted fares used by Home's estimate.
  // Fill those gaps only if they all fit after live work. A /tasks fallback
  // uses cached history exclusively, even for a single completed trip.
  if (options?.includeCompletedFares && queue.length < MAX_DETAIL_READS) {
    const missing = history.filter(
      (task) =>
        task.sourcePlatform === "drts" &&
        task.driverActionState === "completed" &&
        !result[task.orderId],
    );
    if (queue.length + missing.length <= MAX_DETAIL_READS)
      queue.push(...missing);
  }
  for (const task of queue) {
    if (
      backoff?.sessionEpoch === scope.sessionEpoch &&
      Date.now() < backoff.until
    ) {
      break;
    }
    try {
      const order =
        task.sourcePlatform === "drts"
          ? await client.getDriverTaskOrder(task.taskId)
          : await client.getOrder(task.orderId);
      if (!isCurrent()) return {};
      if (order.orderId === task.orderId) result[task.orderId] = order;
    } catch (error) {
      if (!isCurrent()) return {};
      if (isTaskReadRateLimited(error)) {
        backoff = {
          sessionEpoch: scope.sessionEpoch,
          until: Date.now() + DETAIL_BACKOFF_MS,
        };
        break;
      }
      // A missing order leaves its existing unavailable label in place.
    }
  }
  return result;
}
