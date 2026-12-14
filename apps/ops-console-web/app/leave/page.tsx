"use client";

import React, { useCallback, useEffect, useState } from "react";
import type {
  DriverLeaveQueryFilter,
  DriverLeaveRecord,
  ReviewDriverLeaveCommand,
} from "@drts/contracts";
import {
  ActionButton,
  CanvasBtn as Btn,
  CanvasCard as Card,
  CanvasEmptyState as EmptyState,
  CanvasPageHeader as PageHeader,
  CanvasPill as Pill,
  CanvasTable as Table,
  buildCanvasTheme,
  type CanvasTableColumn,
} from "@drts/ui-web";
import { getOpsClient } from "../../lib/api-client";
import { OpsLeaveTypeChip } from "./leave-chips";
import {
  LeaveConflictView,
  type OpsConflictVariant,
} from "./leave-conflict-view";
import { LeaveDetailView } from "./leave-detail-view";
import { LeaveHistoryView } from "./leave-history-view";
import { LeaveShiftImpactView } from "./leave-shift-impact-view";
import { fmtTaipei, formatLeaveRange, formatLeaveRangeZh, type OpsLeaveRow } from "./leave-types";
import { useTranslation } from "../../lib/i18n";
import { LEAVE_OPS_TRANSLATIONS } from "./translations";

const theme = buildCanvasTheme({
  surface: "ops",
  dark: true,
  density: "compact",
});

type QueueTab =
  | "pending"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "history"
  | "shift_impact";

function toLeaveRow(item: DriverLeaveRecord): OpsLeaveRow {
  return {
    ...item,
    driver: item.driverId,
    zhRange: formatLeaveRangeZh(item.startTime, item.endTime),
  };
}

export default function OpsLeavePage() {
  const { locale } = useTranslation();
  const copy = LEAVE_OPS_TRANSLATIONS[locale];
  const [activeTab, setActiveTab] = useState<QueueTab>("pending");
  const [leaves, setLeaves] = useState<OpsLeaveRow[]>([]);
  const [selectedLeave, setSelectedLeave] = useState<OpsLeaveRow | null>(null);
  const [conflictVariant, setConflictVariant] =
    useState<OpsConflictVariant | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<"loadError" | "reviewError" | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [typeFilter, setTypeFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");

  const fetchLeaves = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const client = getOpsClient();
      const query: DriverLeaveQueryFilter = {};
      const res = await client.listDriverLeaves(query);
      if (!res || !Array.isArray(res.items)) {
        throw new Error("Invalid leave response");
      }
      setLeaves(res.items.map(toLeaveRow));
    } catch {
      setLeaves([]);
      setError("loadError");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchLeaves();
  }, [fetchLeaves]);

  // Review (approve / reject)
  const handleReview = async (
    leaveId: string,
    command: ReviewDriverLeaveCommand,
  ) => {
    setIsSubmitting(true);
    setError(null);
    try {
      const client = getOpsClient();
      const updated = await client.reviewDriverLeave(leaveId, command);
      // Reviewer identity, decision time and affected shifts come from the
      // authoritative persisted response, never a predicted local record.
      setLeaves((prev) =>
        prev.map((leave) =>
          leave.leaveId === updated.leaveId ? toLeaveRow(updated) : leave,
        ),
      );
      setSelectedLeave(null);
      setConflictVariant(null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("LEAVE_INVALID_STATE_TRANSITION")) {
        setConflictVariant("invalid_state");
      } else if (msg.includes("LEAVE_OVERLAPPING_REQUEST")) {
        setConflictVariant("overlap");
      } else {
        setError("reviewError");
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Filter rows for current queue tab
  const rows = leaves.filter((r) => {
    if (
      activeTab === "pending" ||
      activeTab === "approved" ||
      activeTab === "rejected" ||
      activeTab === "withdrawn"
    ) {
      if (r.status !== activeTab) return false;
    }
    if (typeFilter !== "all" && r.leaveType !== typeFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      const matchDriver =
        r.driver.toLowerCase().includes(q) ||
        r.driverId.toLowerCase().includes(q);
      const matchReason = r.reason.toLowerCase().includes(q);
      const matchId = r.leaveId.toLowerCase().includes(q);
      if (!matchDriver && !matchReason && !matchId) return false;
    }
    return true;
  });

  const pendingCount = leaves.filter((r) => r.status === "pending").length;

  const tabList = [
    { id: "pending", label: `${copy.pending} (${pendingCount})` },
    { id: "approved", label: copy.approved },
    { id: "rejected", label: copy.rejected },
    { id: "withdrawn", label: copy.withdrawn },
    { id: "history", label: copy.historyTab },
    { id: "shift_impact", label: copy.shiftImpactTab },
  ] as const;

  const tabNodes = tabList.map((t) => (
    <span
      key={t.id}
      onClick={() => setActiveTab(t.id as QueueTab)}
      style={{ cursor: "pointer" }}
    >
      {t.label}
    </span>
  ));
  const activeTabNode = tabNodes.find(
    (_, idx) => tabList[idx]?.id === activeTab,
  );

  if (error) {
    return (
      <div>
        <PageHeader title={copy.pageTitle} theme={theme} />
        <div role="alert" style={{ padding: 24 }}>
          <EmptyState
            title={copy.errorTitle}
            body={copy[error]}
            theme={theme}
          />
          <ActionButton
            label={copy.reloadLatestState}
            onClick={() => {
              setSelectedLeave(null);
              void fetchLeaves();
            }}
            theme={theme}
            variant="secondary"
          />
        </div>
      </div>
    );
  }

  if (conflictVariant) {
    return (
      <LeaveConflictView
        onBack={() => {
          setConflictVariant(null);
          setSelectedLeave(null);
        }}
        onRefresh={() => {
          void fetchLeaves();
          setConflictVariant(null);
          setSelectedLeave(null);
        }}
        theme={theme}
        variant={conflictVariant}
      />
    );
  }

  if (selectedLeave) {
    return (
      <LeaveDetailView
        isSubmitting={isSubmitting}
        leave={selectedLeave}
        onBack={() => setSelectedLeave(null)}
        onDecision={handleReview}
        theme={theme}
      />
    );
  }

  if (activeTab === "history") {
    return (
      <div>
        <PageHeader
          activeTab={activeTabNode}
          subtitle={copy.pageSubtitle}
          tabs={tabNodes}
          theme={theme}
          title={copy.pageTitle}
        />
        <LeaveHistoryView
          onSelectLeave={(lv) => setSelectedLeave(lv)}
          rows={leaves}
          theme={theme}
        />
      </div>
    );
  }

  if (activeTab === "shift_impact") {
    return (
      <div>
        <PageHeader
          activeTab={activeTabNode}
          subtitle={copy.pageSubtitle}
          tabs={tabNodes}
          theme={theme}
          title={copy.pageTitle}
        />
        <LeaveShiftImpactView
          board={leaves.flatMap((leave) =>
            leave.impactedShiftIds.map((shift) => ({
              shift,
              driver: leave.driverId,
              zh: formatLeaveRange(leave.startTime, leave.endTime, locale),
              tagged: leave.status === "approved",
              pendingReview: leave.status === "pending",
              elig: "unknown" as const,
            })),
          )}
          theme={theme}
        />
      </div>
    );
  }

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
        <span style={{ color: theme.accent, fontWeight: 600 }}>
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
      h: copy.periodTaipei,
      w: 220,
      r: (r) => formatLeaveRange(r.startTime, r.endTime, locale),
    },
    {
      h: copy.reason,
      w: 260,
      r: (r) => r.reason,
    },
    {
      h: copy.affectedShifts,
      w: 100,
      r: (r) =>
        r.impactedShiftIds.length > 0 ? (
          <Pill dot theme={theme} tone="warn">
            {r.impactedShiftIds.length} {copy.unitRecords}
          </Pill>
        ) : (
          <span style={{ color: theme.textDim }}>—</span>
        ),
    },
    {
      h: copy.submittedAt,
      w: 150,
      r: (r) => (
        <span style={{ fontFamily: theme.monoFamily, fontSize: 11 }}>
          {fmtTaipei(r.createdAt)}
        </span>
      ),
    },
    {
      h: copy.actions,
      w: 180,
      r: (r) =>
        r.status === "pending" ? (
          <div style={{ display: "flex", gap: 6 }}>
            <ActionButton
              disabled={isSubmitting}
              label={copy.approve}
              onClick={() => handleReview(r.leaveId, { decision: "approve" })}
              size="xs"
              theme={theme}
              variant="primary"
            />
            <ActionButton
              danger
              disabled={isSubmitting}
              label={copy.reject}
              onClick={() => handleReview(r.leaveId, { decision: "reject" })}
              size="xs"
              theme={theme}
              variant="secondary"
            />
            <Btn
              icon="ext"
              onClick={() => setSelectedLeave(r)}
              size="xs"
              theme={theme}
              variant="ghost"
            >
              {copy.detailsAction}
            </Btn>
          </div>
        ) : (
          <Btn
            icon="ext"
            onClick={() => setSelectedLeave(r)}
            size="xs"
            theme={theme}
            variant="ghost"
          >
            {copy.detailsAction}
          </Btn>
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        actions={
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              onChange={(e) => setTypeFilter(e.target.value)}
              style={{
                background: theme.bgRaised,
                border: `1px solid ${theme.border}`,
                color: theme.text,
                borderRadius: 7,
                padding: "6px 10px",
                fontSize: 12.5,
              }}
              value={typeFilter}
            >
              <option value="all">{copy.filterTypeAll}</option>
              <option value="annual">{copy.filterTypeAnnual}</option>
              <option value="sick">{copy.filterTypeSick}</option>
              <option value="personal">
                {copy.filterTypePersonal}
              </option>
              <option value="bereavement">
                {copy.filterTypeFuneral}
              </option>
              <option value="emergency">
                {copy.filterTypeEmergency}
              </option>
            </select>
            <input
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={copy.searchPlaceholder}
              style={{
                width: 180,
                background: theme.bgRaised,
                border: `1px solid ${theme.border}`,
                color: theme.text,
                borderRadius: 7,
                padding: "6px 10px",
                fontSize: 12.5,
              }}
              value={searchQuery}
            />
          </div>
        }
        activeTab={activeTabNode}
        subtitle={copy.pageSubtitle}
        tabs={tabNodes}
        theme={theme}
        title={copy.pageTitle}
      />

      <div style={{ padding: 24 }}>
        {isLoading ? (
          <EmptyState
            body={copy.loadingSubtitle}
            theme={theme}
            title={copy.loadingTitle}
          />
        ) : rows.length === 0 ? (
          <EmptyState
            body={copy.emptyRequestsSubtitle}
            theme={theme}
            title={copy.emptyRequestsTitle}
          />
        ) : (
          <Card padding={0} theme={theme}>
            <Table columns={columns} rows={rows} theme={theme} />
          </Card>
        )}
      </div>
    </div>
  );
}
