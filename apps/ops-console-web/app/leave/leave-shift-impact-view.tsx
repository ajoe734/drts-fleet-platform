"use client";

import React from "react";
import {
  CanvasBanner as Banner,
  CanvasCard as Card,
  CanvasPageHeader as PageHeader,
  CanvasPill as Pill,
  CanvasTable as Table,
  type CanvasTableColumn,
  type CanvasTheme,
} from "@drts/ui-web";
import { type OpsShiftBoardRow } from "./leave-types";
import { useTranslation } from "../../lib/i18n";
import { LEAVE_OPS_TRANSLATIONS } from "./translations";

export interface LeaveShiftImpactViewProps {
  board?: Array<
    Omit<OpsShiftBoardRow, "elig"> & {
      elig: OpsShiftBoardRow["elig"] | "unknown";
    }
  >;
  theme: CanvasTheme;
}

export function LeaveShiftImpactView({
  board = [],
  theme,
}: LeaveShiftImpactViewProps) {
  const { locale } = useTranslation();
  const copy = LEAVE_OPS_TRANSLATIONS[locale];
  const columns: CanvasTableColumn<
    NonNullable<LeaveShiftImpactViewProps["board"]>[number]
  >[] = [
    {
      h: copy.shiftId,
      w: 120,
      r: (r) => (
        <span style={{ fontFamily: theme.monoFamily, fontSize: 11.5 }}>
          {r.shift}
        </span>
      ),
    },
    {
      h: copy.driver,
      w: 140,
      r: (r) => (
        <Pill dot theme={theme} tone="driver">
          {r.driver}
        </Pill>
      ),
    },
    {
      h: copy.leavePeriod,
      w: 200,
      r: (r) => r.zh,
    },
    {
      h: copy.reassignment,
      w: 130,
      r: (r) =>
        r.tagged ? (
          <Pill dot theme={theme} tone="warn">
            {copy.shiftReassigned}
            <span
              style={{
                marginLeft: 4,
                opacity: 0.6,
                fontFamily: theme.monoFamily,
                fontSize: 9,
              }}
            >
              leaveReassigned
            </span>
          </Pill>
        ) : r.pendingReview ? (
          <Pill theme={theme} tone="neutral">
            {copy.pendingReview}
          </Pill>
        ) : (
          <Pill theme={theme} tone="success">
            {copy.regularShift}
          </Pill>
        ),
    },
    {
      h: copy.dispatchEligibility,
      w: 130,
      r: (r) =>
        r.elig === "unknown" ? (
          <Pill theme={theme} tone="neutral">
            {copy.eligibilityNotEvaluated}
          </Pill>
        ) : r.elig === "ineligible" ? (
          <Pill dot theme={theme} tone="danger">
            {copy.ineligibleStatus}
          </Pill>
        ) : (
          <Pill dot theme={theme} tone="success">
            {copy.eligibleStatus}
          </Pill>
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        subtitle="ops.phase1_driver_shifts.record.leaveReassigned × ops.phase1_driver_matching_suppressions"
        theme={theme}
        title={copy.shiftSuppressionTitle}
      />
      <div style={{ padding: 24 }}>
        <Card padding={0} theme={theme}>
          <Table columns={columns} rows={board} theme={theme} />
        </Card>
        <div style={{ marginTop: 12 }}>
          <Banner
            body={copy.autoSyncBody}
            icon="warn"
            theme={theme}
            title={copy.autoSyncNotice}
            tone="warn"
          />
        </div>
      </div>
    </div>
  );
}
