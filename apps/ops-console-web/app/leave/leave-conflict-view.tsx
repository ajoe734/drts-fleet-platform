"use client";

import React from "react";
import {
  CanvasBanner as Banner,
  CanvasBtn as Btn,
  CanvasIcon,
  CanvasPageHeader as PageHeader,
  type CanvasTheme,
} from "@drts/ui-web";
import { useTranslation } from "../../lib/i18n";
import { LEAVE_OPS_TRANSLATIONS } from "./translations";

export type OpsConflictVariant = "invalid_state" | "overlap";

export interface LeaveConflictViewProps {
  variant?: OpsConflictVariant;
  onRefresh: () => void;
  onBack: () => void;
  theme: CanvasTheme;
}

const CONFLICT_CONFIG = {
  invalid_state: {
    code: "409 · LEAVE_INVALID_STATE_TRANSITION",
    title: "invalidStateTitle",
    body: "invalidStateBody",
  },
  overlap: {
    code: "409 · LEAVE_OVERLAPPING_REQUEST",
    title: "overlapTitle",
    body: "overlapBody",
  },
} as const;

export function LeaveConflictView({
  variant = "invalid_state",
  onRefresh,
  onBack,
  theme,
}: LeaveConflictViewProps) {
  const { locale } = useTranslation();
  const copy = LEAVE_OPS_TRANSLATIONS[locale];
  const cfg = CONFLICT_CONFIG[variant] ?? CONFLICT_CONFIG.invalid_state;

  return (
    <div>
      <PageHeader
        subtitle={copy.conflictSubtitle}
        theme={theme}
        title={copy.conflictTitle}
      />
      <div style={{ padding: 24, maxWidth: 760 }}>
        <div
          style={{
            border: "2px solid " + theme.danger,
            borderRadius: 12,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              background: theme.danger,
              color: "#fff",
              padding: "10px 16px",
              display: "flex",
              alignItems: "center",
              gap: 9,
            }}
          >
            <CanvasIcon name="warn" size={17} />
            <span style={{ fontSize: 14, fontWeight: 800 }}>{copy[cfg.title]}</span>
          </div>
          <div style={{ padding: 16, background: theme.bgRaised }}>
            <code
              style={{
                fontSize: 11,
                fontFamily: theme.monoFamily,
                color: theme.danger,
                background: theme.dangerBg,
                padding: "3px 10px",
                borderRadius: 999,
              }}
            >
              {cfg.code}
            </code>
            <div
              style={{
                marginTop: 10,
                fontSize: 13.5,
                color: theme.text,
                lineHeight: 1.65,
              }}
            >
              {copy[cfg.body]}
            </div>
            <div style={{ marginTop: 14, display: "flex", gap: 8 }}>
              <Btn icon="refresh" onClick={onRefresh} theme={theme} variant="primary">
                {copy.reloadLatestState}
              </Btn>
              <Btn onClick={onBack} theme={theme} variant="ghost">
                {copy.backToQueue}
              </Btn>
            </div>
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          <Banner
            body={copy.conflictInstructions}
            icon="lock"
            theme={theme}
            tone="info"
          />
        </div>
      </div>
    </div>
  );
}
