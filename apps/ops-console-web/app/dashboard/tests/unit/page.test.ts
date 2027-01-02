import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import * as ui from "@drts/ui-web";
import { createUiModuleLoader } from "../../../../../../tests/unit/system-remediation/sr-wire-001/ui-module-loader";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const orders = Array.from({ length: 9 }, (_, index) => ({
  orderId: "order-" + index,
  orderNo: "ORDER-" + index,
  status:
    index === 0
      ? "completed"
      : index === 1
        ? "cancelled"
        : "ready_for_dispatch",
  updatedAt: new Date(Date.UTC(2026, 0, 20 - index)).toISOString(),
  pickup: { address: "Depot" },
}));
const jobs = orders.slice(2).map(({ orderId }, index) => ({
  orderId,
  status: index === 6 ? "matching" : "queued",
  latestEtaMinutes: index === 6 ? 19 : 5,
}));
const tasks = jobs.flatMap(({ orderId }) => [
  { orderId, driverId: "old", status: "cancelled" },
  { orderId, driverId: "driver-" + orderId, status: "accepted" },
]);
const timestamp = "2027-01-02T00:00:00Z";

afterEach(() => {
  vi.unstubAllGlobals();
});

// Only the upstream client and request context are fixtures. Exercise the
// real server component, queue ordering, analytics and failure rendering.
async function render(scenario = "ok") {
  const requests: string[] = [];
  const client = {
    getIdentityContext: async () => ({ realm: "ops", actorType: "ops_user" }),
    getEnvelope: async () => {
      throw new Error("metrics unavailable");
    },
    getListEnvelope: async (path: string) => {
      requests.push(path);
      const { pathname, searchParams } = new URL(path, "https://ops.test");
      const id = searchParams.get("orderId");
      const envelope = (items: unknown[]) => ({
        data: { items },
        meta: { timestamp },
      });
      if (pathname === "/api/orders") {
        if (scenario === "partial")
          return {
            data: {
              items: orders.slice(0, 4),
              pageInfo: { page: 1, totalPages: 3, totalItems: 9 },
            },
            meta: { timestamp },
          };
        return envelope(scenario === "closed" ? orders.slice(0, 2) : orders);
      }
      if (pathname === "/api/dispatch/tasks") {
        if (scenario === "partialJobs")
          return {
            data: {
              items: jobs.slice(1),
              pageInfo: { page: 2, totalPages: 2, totalItems: jobs.length },
            },
            meta: { timestamp },
          };
        return envelope(jobs);
      }
      if (pathname === "/api/reports/jobs" && scenario === "reportFailure")
        throw new Error("report read unavailable");
      if (pathname === "/api/driver/tasks") {
        if (id === "order-8" && scenario === "denied") throw { status: 403 };
        return envelope(tasks.filter((task) => !id || task.orderId === id));
      }
      return envelope([]);
    },
  };
  vi.stubGlobal("fetch", async () =>
    Response.json({ status: "healthy", timestamp }),
  );
  const load = createUiModuleLoader(root, {
    "@drts/ui-web": ui,
    "@/lib/api-client.server": { getServerOpsClient: async () => client },
    "@/lib/server-locale": { getServerLocale: async () => "en" },
  });
  const page = load<{ default: () => Promise<ReactNode> }>(
    resolve(root, "app/dashboard/page.tsx"),
  );
  const dom = new JSDOM(renderToStaticMarkup(await page.default()));
  const text = dom.window.document.body.textContent!.replace(/\s+/g, " ");
  const rows = Array.from(
    dom.window.document.querySelectorAll("tr"),
    (row) => row.textContent,
  );
  dom.window.close();
  return {
    text,
    rows,
    requests,
    taskReads: requests.filter((path) => path.startsWith("/api/driver/tasks")),
  };
}

it("counts every active order and pending job before selecting the five visible assignments", async () => {
  const { text, requests, taskReads } = await render();
  expect(requests).toEqual(
    expect.arrayContaining([
      "/api/orders?recentDays=30&view=dashboard",
      "/api/dispatch/tasks?recentDays=30&view=dashboard",
      "/api/reports/jobs?view=dashboard",
    ]),
  );
  expect(text).toContain("In-Progress Orders7");
  expect(text).toContain("Dispatch Queue7");
  expect(text).toContain("Avg ETA 7 min");
  expect(text).toContain("1 broadcasting");
  expect(text).not.toContain("ORDER-0");
  expect(text).not.toContain("ORDER-1");
  expect(text).not.toContain("ORDER-6");
  for (const index of [8, 2, 3, 4, 5])
    expect(text).toContain("driver-order-" + index);
  expect(taskReads).toEqual(
    [8, 2, 3, 4, 5].map((index) => "/api/driver/tasks?orderId=order-" + index),
  );
});

it("keeps the queue and other assignments when one driver's read is denied", async () => {
  const { text, rows } = await render("denied");
  expect(text).toContain("Current driver task");
  expect(rows.find((row) => row?.includes("ORDER-8"))).toContain("Unavailable");
  expect(text).toContain("driver-order-2");
  expect(text).not.toContain("driver-order-8");
});

it("skips driver history when there are no open orders", async () => {
  const { text, taskReads } = await render("closed");
  expect(text).toContain("In-Progress Orders0");
  expect(taskReads).toEqual([]);
});

it("does not present a partial page as a complete count or queue", async () => {
  const { text, taskReads } = await render("partial");
  expect(text).toContain("In-Progress Orders—");
  expect(text).not.toContain("ORDER-2");
  expect(taskReads).toEqual([]);
});

it("does not use a partial dispatch page for counts, ETA or queue ranking", async () => {
  const { text, taskReads } = await render("partialJobs");
  expect(text).toContain("In-Progress Orders7");
  expect(text).toContain("Dispatch Queue—");
  expect(text).not.toContain("Avg ETA");
  expect(taskReads).toEqual([]);
});

it("reports failed status reads without discarding the queue", async () => {
  const { text } = await render("reportFailure");
  expect(text).toContain("Reports · Unavailable");
  expect(text).toContain("Dispatch Queue7");
});
