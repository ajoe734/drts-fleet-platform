// @vitest-environment jsdom
import { act } from "react";
import {
  PASSENGER_FEE_CONTENT_HASH,
  PASSENGER_FEE_DISCLOSURE_VERSION,
} from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

vi.mock("next/link", async () => {
  const React = await import("react");
  return {
    default: ({ children, href, ...props }: any) =>
      React.createElement("a", { href, ...props }, children),
  };
});

// LanguageProvider calls next/navigation's useRouter(); outside a real
// Next.js app router this throws "invariant expected app router to be
// mounted". Only the router itself is mocked here, not the i18n logic
// under test.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

import {
  BookScreen,
  PassengerEmbed,
  referralUiMessage,
} from "../../components/passenger-embed";
import { LanguageProvider } from "../../lib/i18n";

let root: Root | undefined;
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => {
    root = createRoot(host);
    root.render(node);
  });
  return host;
}

function baseContext(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    entry: {
      entrySlug: "unit-entry",
      displayName: "測試社區",
      entryHost: "partner.example.test",
      brandingMetadata: {},
    },
    session: {
      handoffId: "unit-handoff",
      recoveryScope: "unit-scope",
      identityActive: true,
      partnerEntrySlug: "unit-entry",
      entryHost: "partner.example.test",
    },
    state: "handoff",
    screen: "book",
    requestedScreen: null,
    handoff: { apiKey: null, partnerUserRef: null },
    decision: { requestedEntryHost: "partner.example.test", block: false },
    accent: "#123456",
    strings: {
      appName: "測試社區",
      displayName: "測試社區",
      supportPhone: "0800-000-000",
    },
    issues: [],
    fallbackEntry: null,
    ...overrides,
  };
}

function withEnglish(node: React.ReactNode) {
  return <LanguageProvider defaultLocale="en">{node}</LanguageProvider>;
}

describe("referral embed identity screens render full English, not hardcoded Chinese", () => {
  it("handoff screen: English locale shows the English start-booking label, not the old 開始叫車 literal", async () => {
    const host = await mount(
      withEnglish(
        <PassengerEmbed context={baseContext() as never} liveData={null} />,
      ),
    );
    expect(host.textContent).toContain("Community ride booking");
    expect(host.textContent).toContain("Start booking");
    expect(host.textContent).not.toContain("開始叫車");
    const detail = host.querySelector<HTMLDetailsElement>(
      'details[data-drt-operation="referral-fee-read"]',
    )!;
    await act(async () => {
      detail.querySelector("summary")!.click();
    });
    expect(detail.open).toBe(true);
    const rows = Array.from(detail.querySelectorAll("dl > div"), (row) => [
      row.querySelector("dt")?.textContent,
      row.querySelector("dd")?.textContent,
    ]);
    expect(rows).toHaveLength(8);
    expect(rows).toContainEqual(["Cancellation fee", "No charge"]);
    expect(rows).toContainEqual([
      "Freeway tolls",
      "Actual tolls, with your consent",
    ]);
    expect(detail.textContent).toMatch(
      /Cancellation is free.*after driver assignment.*Once the trip starts/,
    );
    expect(detail.querySelector("dl")?.textContent).not.toMatch(/[㐀-鿿]/u);
  });

  it("reauth screen: English locale shows the English re-verification title, not the old 登入狀態已逾時 literal", async () => {
    const host = await mount(
      withEnglish(
        <PassengerEmbed
          context={baseContext({ state: "reauth" }) as never}
          liveData={null}
        />,
      ),
    );
    expect(host.textContent).toContain("Community ride booking");
    expect(host.textContent).toContain("Sign-in state expired");
    expect(host.textContent).not.toContain("登入狀態已逾時");
  });

  it("blocked (unsupported) screen: English locale shows the English blocked posture, not the old 已封鎖 literal", async () => {
    const host = await mount(
      withEnglish(
        <PassengerEmbed
          context={baseContext({ state: "unsupported" }) as never}
          liveData={null}
        />,
      ),
    );
    expect(host.textContent).toContain("Community ride booking");
    expect(host.textContent).toContain("Unsupported source");
    expect(host.textContent).not.toContain("不支援的來源");
  });

  it("consent screen: English locale shows the English consent title, not the old 授權使用叫車服務 literal", async () => {
    const host = await mount(
      withEnglish(
        <PassengerEmbed
          context={baseContext({ state: "consent" }) as never}
          liveData={null}
        />,
      ),
    );
    expect(host.textContent).toContain("Community ride booking");
    expect(host.textContent).toContain("Authorize ride-booking access");
    expect(host.textContent).not.toContain("授權使用叫車服務");
  });

  it("still renders the Traditional Chinese default when no English locale is requested", async () => {
    const host = await mount(
      <PassengerEmbed context={baseContext() as never} liveData={null} />,
    );
    expect(host.textContent).toContain("開始叫車");
  });
});

describe("referralUiMessage (the formal error-copy function the booking form calls) is locale-aware", () => {
  it("returns the English copy for a quote-expired code under the en locale", () => {
    expect(referralUiMessage("FARE_QUOTE_EXPIRED", false, "en")).toBe(
      "The previous fare quote has expired. Recalculate the fare before confirming your ride.",
    );
  });

  it("still returns the original Traditional Chinese copy when no locale is given (old default behavior)", () => {
    expect(referralUiMessage("FARE_QUOTE_EXPIRED")).toBe(
      "原車資試算已失效，請重新試算後確認叫車。",
    );
  });

  it("returns the English booking-reauth copy for a reauth code under the en locale", () => {
    expect(referralUiMessage("UNAUTHORIZED", true, "en")).toBe(
      "Please re-verify your identity, then resend the original ride request; it has been kept for you.",
    );
  });
});

describe("the booking form's saved places are real, clickable, and hidden when there is none", () => {
  function fieldValue(host: HTMLElement, name: string) {
    return host.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value;
  }

  function stubFetchWithHistory(items: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "/api/referral/history") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ ok: true, data: { items } }),
          });
        }
        // Every other call (fees, quote, bootstrap) is irrelevant to this
        // test and left pending so it cannot resolve into an unrelated
        // state change.
        return new Promise(() => {});
      }),
    );
  }

  it("fetches the passenger's real trip history and renders a clickable saved place from it", async () => {
    stubFetchWithHistory([
      {
        orderId: "ord-1",
        orderNo: "ORD-1",
        status: "completed",
        pickupAddress: "台北市中正區忠孝西路一段1號",
        dropoffAddress: "台北市信義區市府路1號",
        fareTotal: 200,
        formattedFare: "NT$200",
        completedAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]);
    const host = await mount(
      <BookScreen context={baseContext() as never} liveData={null} />,
    );
    // Flush the saved-places fetch effect's promise resolution.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chip = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "台北市中正區忠孝西路一段1號",
    );
    expect(chip).toBeTruthy();
    expect(fieldValue(host, "pickupAddress")).toBe("");

    await act(async () => {
      chip!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(fieldValue(host, "pickupAddress")).toBe(
      "台北市中正區忠孝西路一段1號",
    );
  });

  it("shows nothing when the passenger has no trip history (no saved places to offer)", async () => {
    stubFetchWithHistory([]);
    const host = await mount(
      <BookScreen context={baseContext() as never} liveData={null} />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).not.toContain("常用地點");
    expect(host.textContent).not.toContain("Saved places");
  });
});

describe("English fee agreement recovery", () => {
  const unsigned = {
    disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
    contentHash: PASSENGER_FEE_CONTENT_HASH,
    acknowledgedAt: null,
  };
  const signed = { ...unsigned, acknowledgedAt: "2026-10-21T02:00:00Z" };

  it.each([
    [
      "rejected acknowledgement",
      false,
      "Your agreement has not been confirmed.",
    ],
    ["mismatched readback", true, "Your fee agreement could not be verified."],
  ] as const)(
    "keeps booking gated after a %s",
    async (_case, ackOk, message) => {
      const fees = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ ok: true, data: unsigned }))
        .mockResolvedValueOnce(
          Response.json(
            { ok: ackOk, data: signed },
            { status: ackOk ? 200 : 409 },
          ),
        )
        .mockResolvedValueOnce(
          Response.json({
            ok: true,
            data: { ...signed, contentHash: "outdated" },
          }),
        );
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
        url === "/api/referral/fees"
          ? fees(url, init)
          : Promise.resolve(Response.json({ ok: true, data: { items: [] } })),
      );
      const host = await mount(
        withEnglish(
          <BookScreen context={baseContext() as never} liveData={null} />,
        ),
      );
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "We could not load your current fee agreement",
      );
      const reload = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent === "Reload fee agreement",
      )!;
      await act(async () => {
        reload.click();
      });
      const agree = host.querySelector<HTMLButtonElement>(
        '[data-drt-operation="referral-fee-agree"]',
      )!;
      expect(agree.disabled).toBe(false);
      await act(async () => {
        agree.click();
      });
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        message,
      );
      const posted = fees.mock.calls[2]?.[1];
      expect(posted?.method).toBe("POST");
      expect(JSON.parse(String(posted?.body))).toEqual({
        disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        acknowledged: true,
      });
      expect(fees).toHaveBeenCalledTimes(ackOk ? 4 : 3);
      expect(
        host.querySelector<HTMLButtonElement>(
          '[data-drt-operation="referral-create"]',
        )!.disabled,
      ).toBe(true);
    },
  );
});
