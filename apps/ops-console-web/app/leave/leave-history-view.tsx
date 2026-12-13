"use client";

import React, { useState } from "react";
import {
  CanvasCard as Card,
  CanvasEmptyState as EmptyState,
  CanvasPageHeader as PageHeader,
  CanvasTable as Table,
  type CanvasTableColumn,
  type CanvasTheme,
} from "@drts/ui-web";
import { OpsLeaveStatusChip, OpsLeaveTypeChip } from "./leave-chips";
import { fmtTaipei, type OpsLeaveRow } from "./leave-types";
import { formatLeaveRange } from "./leave-types";
import { useTranslation } from "../../lib/i18n";
import { LEAVE_OPS_TRANSLATIONS } from "./translations";

export interface LeaveHistoryViewProps {
  rows: OpsLeaveRow[];
  theme: CanvasTheme;
  onSelectLeave?: (leave: OpsLeaveRow) => void;
}

export function LeaveHistoryView({
  rows,
  theme,
  onSelectLeave,
}: LeaveHistoryViewProps) {
  const { locale } = useTranslation();
  const copy = LEAVE_OPS_TRANSLATIONS[locale];
  const [dateFilter, setDateFilter] = useState("all");
  const [decisionFilter, setDecisionFilter] = useState("all");

  const filteredRows = rows.filter((r) => {
    if (r.status === "pending") return false;
    if (decisionFilter !== "all" && r.status !== decisionFilter) return false;
    return true;
  });

  const columns: CanvasTableColumn<OpsLeaveRow>[] = [
    {
      h: copy.driver,
      w: 150,
      r: (r) => <span style={{ fontWeight: 600 }}>{r.driver}</span>,
    },
    {
      h: copy.request,
      w: 110,
      mono: true,
      r: (r) => (
        <span
          onClick={() => onSelectLeave?.(r)}
          style={{
            color: theme.accent,
            fontWeight: 600,
            cursor: onSelectLeave ? "pointer" : "default",
          }}
        >
          {r.leaveId}
        </span>
      ),
    },
    {
      h: copy.type,
      w: 110,
      r: (r) => <OpsLeaveTypeChip theme={theme} type={r.leaveType} />,
    },
    {
      h: copy.result,
      w: 110,
      r: (r) => <OpsLeaveStatusChip theme={theme} status={r.status} />,
    },
    {
      h: copy.periodTaipei,
      w: 220,
      r: (r) => formatLeaveRange(r.startTime, r.endTime, locale),
    },
    {
      h: copy.reviewer,
      w: 150,
      r: (r) =>
        r.reviewedByPrincipalId || (
          <span style={{ color: theme.textDim }}>{copy.withdrawnByDriver}</span>
        ),
    },
    {
      h: copy.reviewedAt,
      w: 150,
      r: (r) =>
        r.reviewedAt ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
            <span style={{ fontFamily: theme.monoFamily, fontSize: 11 }}>
              {fmtTaipei(r.reviewedAt)}
            </span>
            <span
              style={{
                fontFamily: theme.monoFamily,
                fontSize: 9,
                color: theme.textDim,
              }}
            >
              {r.reviewedAt} UTC
            </span>
          </div>
        ) : (
          <span style={{ color: theme.textDim }}>—</span>
        ),
    },
    {
      h: copy.notes,
      w: 240,
      r: (r) => r.reviewNotes || <span style={{ color: theme.textDim }}>—</span>,
    },
  ];

  return (
    <div>
      <PageHeader
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <select
              onChange={(e) => setDateFilter(e.target.value)}
              style={{
                background: theme.bgRaised,
                border: `1px solid ${theme.border}`,
                color: theme.text,
                borderRadius: 7,
                padding: "6px 10px",
                fontSize: 12.5,
              }}
              value={dateFilter}
            >
              <option value="all">{copy.timeRangeAll}</option>
              <option value="month">{copy.timeRangeMonth}</option>
              <option value="week">{copy.timeRangeWeek}</option>
            </select>
            <select
              onChange={(e) => setDecisionFilter(e.target.value)}
              style={{
                background: theme.bgRaised,
                border: `1px solid ${theme.border}`,
                color: theme.text,
                borderRadius: 7,
                padding: "6px 10px",
                fontSize: 12.5,
              }}
              value={decisionFilter}
            >
              <option value="all">{copy.decisionAll}</option>
              <option value="approved">{copy.decisionApproved}</option>
              <option value="rejected">{copy.decisionRejected}</option>
              <option value="withdrawn">{copy.decisionWithdrawn}</option>
            </select>
          </div>
        }
        subtitle={copy.historySubtitle}
        theme={theme}
        title={copy.historyTitle}
      />

      <div style={{ padding: 24 }}>
        {filteredRows.length === 0 ? (
          <EmptyState
            body={copy.emptyHistoryBody}
            theme={theme}
            title={copy.noHistoryTitle}
          />
        ) : (
          <Card padding={0} theme={theme}>
            <Table
              columns={columns}
              rows={filteredRows}
              theme={theme}
            />
          </Card>
        )}
      </div>
    </div>
  );
}
