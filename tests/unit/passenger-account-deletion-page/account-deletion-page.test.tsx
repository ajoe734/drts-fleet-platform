// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PASSENGER_SUPPORT_PHONE } from "@drts/passenger-client";
import AccountDeletionPage from "../../../apps/passenger-app-web/app/account-deletion/page";
import { t } from "../../../apps/passenger-app-web/lib/auth/translations";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AccountDeletionPage", () => {
  it("renders unauthenticated without calling any account or network API", () => {
    const fetchMock = vi.fn(() => {
      throw new Error("Account deletion page must not call fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AccountDeletionPage />);

    expect(
      screen.getByRole("heading", {
        level: 1,
        name: t("accountDeletionHeading"),
      }),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists App and Web deletion steps with links to login, account, payment methods, home, and support phone", () => {
    render(<AccountDeletionPage />);

    const text = document.body.textContent ?? "";
    expect(text).toContain("智行乘客 App");
    expect(text).toContain("確認刪除帳號");
    expect(text).toContain("保留帳號");
    expect(text).toContain("確定刪除帳號");
    expect(text).toContain("自動回到「我的帳號」");
    expect(text).not.toContain("（/account）");
    expect(text).not.toContain("導向叫車首頁");

    expect(
      screen
        .getByRole("link", { name: t("accountDeletionGoLogin") })
        .getAttribute("href"),
    ).toBe("/login?returnTo=account");
    expect(
      screen
        .getByRole("link", { name: t("accountDeletionGoAccount") })
        .getAttribute("href"),
    ).toBe("/account");
    expect(
      screen.getByRole("link", { name: t("payments") }).getAttribute("href"),
    ).toBe("/account/payment-methods");
    expect(
      screen.getByRole("link", { name: t("home") }).getAttribute("href"),
    ).toBe("/");

    const telLinks = screen
      .getAllByRole("link")
      .filter(
        (link) =>
          link.getAttribute("href") === `tel:${PASSENGER_SUPPORT_PHONE}`,
      );
    expect(telLinks.length).toBeGreaterThanOrEqual(2);
  });

  it("matches deleteAccount and anonymize behavior without overpromising data deletion", () => {
    render(<AccountDeletionPage />);

    const text = document.body.textContent ?? "";
    expect(text).toContain(t("deleteWarning"));
    // Cleared fields
    expect(text).toContain("顯示名稱");
    expect(text).toContain("聯絡手機");
    expect(text).toContain("已驗證手機");
    expect(text).toContain("已驗證 Email");
    expect(text).toContain("所有登入方式綁定");
    expect(text).toContain("撤銷所有登入工作階段");
    expect(text).toContain("User-Agent");
    // Retained records and accurate limitations
    expect(text).toContain("內部帳號識別碼");
    expect(text).toContain("版本號");
    expect(text).toContain("乘客聯絡姓名與電話快照");
    expect(text).toContain("電子乘車證明");
    expect(text).toContain("不會自動向金流商發起解除綁卡");
    expect(text).toContain("客訴案件");
    expect(text).toContain("系統稽核日誌");
    expect(text).toContain("所有活躍推播裝置標記為停用");
    expect(text).toContain("本機推播裝置紀錄");
    expect(text).toContain("刪除失敗時維持保留");
    expect(text).toContain("OTP 雜湊驗證紀錄");
    expect(text).toContain("不刪除資料列亦不清除裝置推播 token");
    expect(text).not.toContain("其他裝置之推播紀錄不會於此流程自動清除");
  });

  it("explains unpaid-payment and active-ride blocking plus remediation steps", () => {
    render(<AccountDeletionPage />);

    const text = document.body.textContent ?? "";
    expect(text).toContain(t("debt"));
    expect(text).toContain("尚未完成且未取消的行程");
    expect(text).toContain("尚未成功扣款／退款");
    expect(text).toContain("回滾操作");
    expect(text).toContain("更新卡片不會自動重新扣款既有的未付款行程");
  });

  it("omits retention day counts and statute citations while marking retention period pending publisher decision", () => {
    render(<AccountDeletionPage />);

    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(
      /\d+\s*(?:天|日|個月|年)|(?:兩|三|一|五|七|十)年|(?:三|六|十二)個月/,
    );
    expect(text).not.toMatch(
      /依據法規|法定年限|依法|汽車運輸業|計程車客運服務業|個人資料保護法|法規|法令|條例/,
    );
    expect(text).toContain("尚未定案");
    expect(text).toContain("發版方決定");
  });
});
