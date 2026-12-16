import type { DriverTaskRecord, OwnedOrderRecord } from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../common/auth";
import {
  selectOpsRevenueRows,
  type OpsRevenueRow,
  type OpsRevenueSelection,
} from "./ops-revenue-selection";

type RevenueOrder = Pick<
  OwnedOrderRecord,
  | "orderId"
  | "tenantId"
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

/**
 * Callers must pass the auth layer's verified identity, never a bare string
 * taken from a request header/query param: `BootstrapRequestIdentity.tenantId`
 * is populated only after bootstrap/JWT verification, so it cannot be spoofed
 * the way a client-supplied tenant value could.
 */
export type ConfirmedTenantScope = Pick<BootstrapRequestIdentity, "tenantId">;

export interface OpsRevenueScopedInputs {
  orders: readonly RevenueOrder[];
  tasks: readonly RevenueTask[];
}

/**
 * Keeps only orders whose declared tenantId matches the caller's confirmed
 * tenant, and only tasks that join (by orderId) to one of those kept orders.
 * An orderId that disagrees with itself across entries (contradictory
 * attribution) is dropped entirely rather than guessed at, and a task with no
 * resolvable order (missing orderId, or an orderId absent from the kept set)
 * is dropped rather than treated as belonging to the confirmed tenant.
 */
export function scopeOpsRevenueOrdersAndTasks(
  orders: readonly RevenueOrder[],
  tasks: readonly RevenueTask[],
  identity: ConfirmedTenantScope,
): OpsRevenueScopedInputs {
  const tenantId = identity?.tenantId;
  if (!tenantId) {
    return { orders: [], tasks: [] };
  }

  const tenantByOrderId = new Map<string, string | null>();
  const contradictoryOrderIds = new Set<string>();
  for (const order of orders) {
    if (!order?.orderId) continue;
    if (!tenantByOrderId.has(order.orderId)) {
      tenantByOrderId.set(order.orderId, order.tenantId);
    } else if (tenantByOrderId.get(order.orderId) !== order.tenantId) {
      contradictoryOrderIds.add(order.orderId);
    }
  }

  const scopedOrders = orders.filter(
    (order) =>
      order?.orderId &&
      !contradictoryOrderIds.has(order.orderId) &&
      order.tenantId === tenantId,
  );
  const scopedOrderIds = new Set(scopedOrders.map((order) => order.orderId));

  const scopedTasks = tasks.filter(
    (task) => task?.orderId && scopedOrderIds.has(task.orderId),
  );

  return { orders: scopedOrders, tasks: scopedTasks };
}

/**
 * Scopes orders/tasks to the caller's confirmed tenant, then delegates to the
 * formal `selectOpsRevenueRows` for deduplication, period/service/vehicle
 * filtering, and fare-source resolution. Scoping never re-implements that
 * logic; it only decides which rows are eligible to be considered at all.
 */
export function selectScopedOpsRevenueRows(
  orders: readonly RevenueOrder[],
  tasks: readonly RevenueTask[],
  identity: ConfirmedTenantScope,
  selection: OpsRevenueSelection,
): OpsRevenueRow[] {
  const scoped = scopeOpsRevenueOrdersAndTasks(orders, tasks, identity);
  return selectOpsRevenueRows(scoped.orders, scoped.tasks, selection);
}
