"use client";

import { useState, type FormEvent } from "react";
import { CanvasPill } from "@drts/ui-web";
import { t, type Locale } from "@/lib/translations";
import type { BankConsoleRole } from "@/lib/session";

export interface StatementDisputeActionProps {
  period: string;
  tripId: string;
  bankCode: string;
  role: BankConsoleRole;
  locale: Locale;
  canReportDispute: boolean;
  initialDisputed: boolean;
  initialIssueId?: string | null;
  initialSummary?: string | null;
}

export function StatementDisputeAction({
  period,
  tripId,
  bankCode,
  role,
  locale,
  canReportDispute,
  initialDisputed,
  initialIssueId = null,
  initialSummary = null,
}: StatementDisputeActionProps) {
  const [disputed, setDisputed] = useState(initialDisputed);
  const [issueId, setIssueId] = useState<string | null>(initialIssueId);
  const [summary, setSummary] = useState<string | null>(initialSummary);
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [detail, setDetail] = useState("");
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  if (disputed) {
    return (
      <div className="cell-stack" data-drt-dispute-state="disputed">
        <CanvasPill tone="warn" dot>
          {t("statements.actions.disputed", locale)}
        </CanvasPill>
        {issueId ? (
          <span title={summary ?? undefined} style={{ fontSize: "0.75rem" }}>
            {issueId}
          </span>
        ) : null}
        {statusMessage ? (
          <span role="status" aria-live="polite" style={{ fontSize: "0.75rem" }}>
            {statusMessage}
          </span>
        ) : null}
      </div>
    );
  }

  if (!canReportDispute) {
    return (
      <span
        className="statement-link is-disabled"
        data-drt-dispute-state="restricted"
        style={{
          opacity: 0.5,
          pointerEvents: "none",
          cursor: "not-allowed",
        }}
      >
        {t("statements.actions.reportDispute", locale)}
      </span>
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setErrorMessage(t("statements.dispute.reasonRequired", locale));
      return;
    }

    setPending(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await fetch(
        `/statements/${encodeURIComponent(period)}/disputes?bank=${encodeURIComponent(bankCode)}&role=${encodeURIComponent(role)}`,
        {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `bank-dispute:${bankCode}:${period}:${tripId}`,
          },
          body: JSON.stringify({
            tripId,
            reason: trimmedReason,
            ...(detail.trim() ? { detail: detail.trim() } : {}),
          }),
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        data?: { issueId?: string; summary?: string };
        error?: { code?: string; message?: string };
      } | null;

      if (!response.ok || !payload?.ok) {
        setErrorMessage(
          payload?.error?.message || t("statements.dispute.failed", locale),
        );
        return;
      }

      const createdIssueId = payload.data?.issueId ?? null;
      setDisputed(true);
      setIssueId(createdIssueId);
      setSummary(payload.data?.summary ?? trimmedReason);
      setIsOpen(false);
      setStatusMessage(
        t("statements.dispute.submitted", locale, {
          issueId: createdIssueId ?? tripId,
        }),
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : t("statements.dispute.failed", locale),
      );
    } finally {
      setPending(false);
    }
  }

  if (!isOpen) {
    return (
      <button
        type="button"
        className="statement-link"
        data-drt-operation="bank-statement-report-dispute"
        data-drt-trip-id={tripId}
        onClick={() => {
          setErrorMessage(null);
          setIsOpen(true);
        }}
      >
        {t("statements.actions.reportDispute", locale)}
      </button>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      data-drt-dispute-form={tripId}
      style={{ display: "flex", flexDirection: "column", gap: "6px" }}
    >
      <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
        <span style={{ fontSize: "0.75rem" }}>
          {t("statements.dispute.reasonLabel", locale)}
        </span>
        <input
          name="reason"
          type="text"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder={t("statements.dispute.reasonPlaceholder", locale)}
          required
          maxLength={500}
          disabled={pending}
        />
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
        <span style={{ fontSize: "0.75rem" }}>
          {t("statements.dispute.detailLabel", locale)}
        </span>
        <input
          name="detail"
          type="text"
          value={detail}
          onChange={(event) => setDetail(event.target.value)}
          maxLength={2000}
          disabled={pending}
        />
      </label>
      {errorMessage ? (
        <span role="alert" style={{ fontSize: "0.75rem", color: "#b91c1c" }}>
          {errorMessage}
        </span>
      ) : null}
      <div style={{ display: "flex", gap: "6px" }}>
        <button type="submit" className="statement-link" disabled={pending}>
          {pending
            ? t("statements.dispute.submitting", locale)
            : t("statements.dispute.submit", locale)}
        </button>
        <button
          type="button"
          className="statement-link"
          disabled={pending}
          onClick={() => {
            setIsOpen(false);
            setErrorMessage(null);
          }}
        >
          {t("statements.dispute.cancel", locale)}
        </button>
      </div>
    </form>
  );
}
