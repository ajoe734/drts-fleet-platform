import {
  isIso8601InstantWithTimezone,
  type DriverTaskRecord,
  type MoneyAmount,
  type OwnedOrderRecord,
} from "@drts/contracts";

type RevenueOrder = Pick<
  OwnedOrderRecord,
  | "orderId"
  | "serviceBucket"
  | "businessDispatchSubtype"
  | "partnerId"
  | "orderSource"
  | "quotedFare"
  | "quotedFareSource"
>;
type RevenueTask = Pick<
  DriverTaskRecord,
  "taskId" | "orderId" | "status" | "vehicleId" | "completedAt" | "fare"
>;

export interface OpsRevenueSelection {
  referenceMs: number;
  startMs: number;
  endMs: number;
  serviceBucket: RevenueOrder["serviceBucket"] | "all";
  vehicleId: RevenueTask["vehicleId"];
}

export interface OpsRevenueRow {
  taskId: string;
  orderId: string;
  vehicleId: string;
  completedAt: string;
  serviceBucket: RevenueOrder["serviceBucket"] | null;
  channelKey: "tenant" | "partner" | "phone" | "platform";
  isPartner: boolean;
  fare: MoneyAmount | null;
  fareSource: "task.fare" | "order.quotedFare" | null;
  quotedFareSource: RevenueOrder["quotedFareSource"];
}

function channelFor(
  order: RevenueOrder | undefined,
): OpsRevenueRow["channelKey"] {
  if (order?.businessDispatchSubtype === "enterprise_dispatch") return "tenant";
  if (order?.partnerId) return "partner";
  if (order?.orderSource === "phone") return "phone";
  return "platform";
}

/**
 * Both input lists must already be scoped by the caller. Supply the dashboard's
 * [startMs, endMs) for referenceMs explicitly. The range can include completions
 * after the reference, and yesterday can end before it. Completion timestamps
 * must identify instants without relying on the API host's local time zone.
 */
export function selectOpsRevenueRows(
  orders: readonly RevenueOrder[],
  tasks: readonly RevenueTask[],
  selection: OpsRevenueSelection,
): OpsRevenueRow[] {
  const { referenceMs, startMs, endMs, serviceBucket, vehicleId } = selection;
  if (
    ![referenceMs, startMs, endMs].every(Number.isFinite) ||
    startMs >= endMs
  ) {
    return [];
  }

  const ordersById = new Map<string, RevenueOrder>();
  for (const order of orders) {
    if (order?.orderId && !ordersById.has(order.orderId)) {
      ordersById.set(order.orderId, order);
    }
  }

  const rows: OpsRevenueRow[] = [];
  const seenTaskIds = new Set<string>();
  const seenOrderIds = new Set<string>();
  for (const task of tasks) {
    if (!task?.taskId || task.status !== "completed") continue;
    if (seenTaskIds.has(task.taskId)) continue;
    if (task.orderId && seenOrderIds.has(task.orderId)) continue;

    // As in buildRevenueInsights, only a winning pair consumes either ID,
    // even when that pair subsequently fails a filter.
    seenTaskIds.add(task.taskId);
    if (task.orderId) seenOrderIds.add(task.orderId);

    const { completedAt } = task;
    if (!completedAt || !isIso8601InstantWithTimezone(completedAt)) continue;
    const timestamp = Date.parse(completedAt);
    if (
      !Number.isFinite(timestamp) ||
      timestamp < startMs ||
      timestamp >= endMs
    ) {
      continue;
    }
    if (vehicleId !== "all" && task.vehicleId !== vehicleId) continue;

    const order = ordersById.get(task.orderId);
    if (serviceBucket !== "all" && order?.serviceBucket !== serviceBucket) {
      continue;
    }

    const fare = task.fare ?? order?.quotedFare ?? null;
    const fareSource =
      task.fare != null ? "task.fare" : fare ? "order.quotedFare" : null;
    rows.push({
      taskId: task.taskId,
      orderId: task.orderId,
      vehicleId: task.vehicleId,
      completedAt,
      serviceBucket: order?.serviceBucket ?? null,
      channelKey: channelFor(order),
      isPartner: Boolean(order?.partnerId),
      fare: fare && { ...fare },
      fareSource,
      quotedFareSource:
        fareSource === "order.quotedFare"
          ? (order?.quotedFareSource ?? null)
          : null,
    });
  }
  return rows;
}
