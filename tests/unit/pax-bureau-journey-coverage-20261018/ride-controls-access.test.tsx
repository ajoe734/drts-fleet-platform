// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RideDetailPage from "../../../apps/passenger-app-web/app/rides/[id]/page";
import { authority } from "../pax-live-tracking-20261017/fixture";

vi.mock(
  "../../../apps/passenger-app-web/components/review-demo/review-context",
  () => ({ useReviewDemo: () => true, useTrialMode: () => false }),
);
vi.mock("../../../apps/passenger-app-web/node_modules/next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const first = "17171717-1717-4171-8171-171717171717";
const second = "28282828-2828-4282-8282-282828282828";
const detail = (id: string) => `/api/passenger-app/rides/${id}`;
const record = (id: string) =>
  `/api/passenger-app/review-demo/rides/${id}/record`;
const page = (id: string) =>
  RideDetailPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve({}),
  });

function ride(id: string) {
  const view = authority("completed");
  view.order.orderId = id;
  if (view.assignment) view.assignment.orderId = id;
  return Response.json({ data: { ride: view } });
}

function expectHidden() {
  expect(screen.queryByTestId("review-order-id")).toBeNull();
  expect(screen.queryByText("依既有政策重試演練付款")).toBeNull();
  expect(document.querySelector('a[href^="/review/records/"]')).toBeNull();
}

describe("ride detail rehearsal controls", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal(
      "EventSource",
      class extends EventTarget {
        close() {}
      },
    );
  });
  afterEach(() => {
    cleanup();
    fetch.mockReset();
    vi.unstubAllGlobals();
  });

  it.each([401, 403, 404, 500])(
    "does not display or query a record after HTTP %i",
    async (status) => {
      fetch.mockResolvedValue(
        Response.json({ error: { code: "UNAVAILABLE" } }, { status }),
      );
      render(await page(first));
      await screen.findByText(status === 401 ? "前往登入" : "無法取得行程資料");
      expectHidden();
      expect(document.body.textContent).not.toContain(first);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([detail(first)]);
    },
  );

  it("waits for a confirmed ride when recovering from a synthetic quote failure", async () => {
    fetch
      .mockImplementation(async () => ride(first))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "P5_QUOTE_PROVIDER_UNAVAILABLE" } },
          { status: 503 },
        ),
      );
    render(await page(first));
    await screen.findByText("目前無法取得正式報價");
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([detail(first)]);
    fireEvent.click(screen.getByText("重新取得報價"));
    expect((await screen.findByTestId("review-order-id")).textContent).toBe(
      first,
    );
    await waitFor(() =>
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        detail(first),
        detail(first),
        record(first),
      ]),
    );
    await act(async () => {});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      detail(first),
      detail(first),
      record(first),
    ]);
  });

  it("preserves the exact request sequence when quote recovery resolves asynchronously", async () => {
    fetch
      .mockImplementation(async (url) => {
        if (url === detail(first)) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          return ride(first);
        }
        return ride(first);
      })
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "P5_QUOTE_PROVIDER_UNAVAILABLE" } },
          { status: 503 },
        ),
      );
    render(await page(first));
    await screen.findByText("目前無法取得正式報價");
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([detail(first)]);
    fireEvent.click(screen.getByText("重新取得報價"));
    expect((await screen.findByTestId("review-order-id")).textContent).toBe(
      first,
    );
    await waitFor(() =>
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        detail(first),
        detail(first),
        record(first),
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      detail(first),
      detail(first),
      record(first),
    ]);
  });

  it("waits for a matching ride and drops its controls when the route changes", async () => {
    let confirm!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    fetch.mockImplementation(async (url) => {
      if (url === detail(first)) return pending;
      if (url === record(first)) return ride(first);
      return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    });
    const view = render(await page(first));
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([detail(first)]);
    await act(async () => confirm(ride(first)));
    const output = screen.getByTestId("review-order-id");
    expect(output.textContent).toBe(first);
    expect(output.closest("section")?.nextElementSibling?.tagName).toBe("MAIN");
    expect(screen.getByText("依既有政策重試演練付款")).toBeTruthy();
    expect(
      document.querySelector(`a[href="/review/records/${first}"]`),
    ).toBeTruthy();
    view.rerender(await page(second));
    expectHidden();
    await screen.findByText("無法取得行程資料");
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      detail(first),
      record(first),
      detail(second),
    ]);
  });

  it("does not accept an authority response for a different order", async () => {
    fetch.mockImplementation(async () => ride(second));
    render(await page(first));
    await screen.findByText("目前無法評分");
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([detail(first)]);
  });

  it("ignores a late success after navigating to an unavailable order", async () => {
    let confirm!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    fetch.mockImplementation(async (url) =>
      url === detail(first)
        ? pending
        : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 }),
    );
    const view = render(await page(first));
    view.rerender(await page(second));
    await screen.findByText("無法取得行程資料");
    await act(async () => confirm(ride(first)));
    expectHidden();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      detail(first),
      detail(second),
    ]);
  });
});
