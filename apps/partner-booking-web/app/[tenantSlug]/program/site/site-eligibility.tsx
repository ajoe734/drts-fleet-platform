"use client";

import { useState, useTransition, type ReactNode } from "react";
import type { PartnerEligibilityMode } from "@drts/contracts";
import { t, type Locale } from "@/lib/translations";

type Result =
  | { status: "ready"; form: ReactNode }
  | { status: "failed" | "manual_review" | "ineligible" };

export function SiteEligibility({
  mode,
  locale,
  verifyAction,
}: {
  mode: PartnerEligibilityMode;
  locale: Locale;
  verifyAction: (code: string) => Promise<Result>;
}) {
  const [result, setResult] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  const inline = mode === "bank_card_inline";
  if (result?.status === "ready") return result.form;
  return (
    <form
      method="post"
      className="grid gap-4 justify-items-start"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const value = String(
          new FormData(event.currentTarget).get("code") ?? "",
        );
        setResult(null);
        start(async () => {
          try {
            setResult(await verifyAction(value));
          } catch {
            setResult({ status: "failed" });
          }
        });
      }}
    >
      {mode !== "none" && (
        <label className="grid gap-2">
          {t(
            inline
              ? "eligibility.verify.cardLast4"
              : "eligibility.verify.reference",
            undefined,
            locale,
          )}
          <input
            required
            disabled={pending}
            name="code"
            type="password"
            autoComplete="off"
            {...(inline
              ? ({
                  inputMode: "numeric",
                  maxLength: 4,
                  pattern: "[0-9]{4}",
                } as const)
              : {})}
            className="rounded-lg border p-3"
          />
        </label>
      )}
      <button
        disabled={pending}
        type="submit"
        className="rounded-lg bg-[var(--pbk-accent)] px-5 py-3 font-semibold text-white"
      >
        {t(
          pending
            ? "eligibility.verify.submitting"
            : mode === "none"
              ? "eligibility.verify.continue"
              : "eligibility.verify.submit",
          undefined,
          locale,
        )}
      </button>
      {result && (
        <p role="status" data-verification-status={result.status}>
          {t("eligibility.verify." + result.status, undefined, locale)}
        </p>
      )}
    </form>
  );
}
