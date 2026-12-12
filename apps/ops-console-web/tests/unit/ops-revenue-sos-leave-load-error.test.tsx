// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider, useTranslation } from "../../lib/i18n";
import SosBoardPage from "../../app/sos/board/page";
import SosRecordsPage from "../../app/sos/records/page";
import SosTripsPage from "../../app/sos/trips/page";

const boundary = vi.hoisted(() => ({
  get: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../lib/api-client", () => ({
  getOpsClient: () => ({ get: boundary.get }),
  createOpsDispatchEventSource: () => ({
    addEventListener: (name: string, callback: () => void) =>
      boundary.listeners.set(name, callback),
    close() {},
  }),
}));

function SwitchLocale() {
  const { setLocale } = useTranslation();
  return <button onClick={() => setLocale("zh")}>Chinese</button>;
}

beforeEach(() => {
  localStorage.clear();
  boundary.listeners.clear();
  boundary.get.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pages = [
  {
    Page: SosBoardPage,
    label: "dispatch board",
    failingPath: "/api/driver/tasks",
  },
  { Page: SosRecordsPage, label: "audit records", failingPath: "/api/audit" },
  { Page: SosTripsPage, label: "trips", failingPath: "/api/orders" },
];

describe.each(pages)("SOS $label failure handling", ({ Page, failingPath }) => {
  it("renders an error instead of an empty table and recovers through the actual retry button", async () => {
    let failing = true;
    boundary.get.mockImplementation(async (path: string) => {
      if (failing && path === failingPath)
        throw new Error("upstream unavailable");
      return { items: [] };
    });
    render(
      <LanguageProvider defaultLocale="en">
        <SwitchLocale />
        <Page />
      </LanguageProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not be loaded");
    expect(screen.queryByRole("table")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Chinese" }));
    expect(screen.getByRole("alert").textContent).toContain("無法載入");
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "重試" }));
    await screen.findByRole("table");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks an SSE refresh failure visibly and restores the table on the next successful refresh", async () => {
    boundary.get.mockResolvedValue({ items: [] });
    render(
      <LanguageProvider defaultLocale="en">
        <Page />
      </LanguageProvider>,
    );
    await screen.findByRole("table");
    boundary.get.mockRejectedValue(new Error("refresh unavailable"));
    await act(async () => boundary.listeners.get("message")?.());
    await screen.findByRole("alert");
    expect(screen.queryByRole("table")).toBeNull();
    boundary.get.mockResolvedValue({ items: [] });
    await act(async () => boundary.listeners.get("message")?.());
    await screen.findByRole("table");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
