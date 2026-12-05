"use client";

import Link from "next/link";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  buildCanvasTheme,
  type CanvasRealm,
  type CanvasTheme,
  type CanvasTone,
} from "../canvas-tokens";
import { CANVAS_ICONS, CanvasIcon, type CanvasIconName } from "./icons";

export { CanvasIcon, CANVAS_ICONS, type CanvasIconName } from "./icons";
export {
  buildCanvasTheme,
  CANVAS_DARK_NAVY_PALETTE,
  CANVAS_DENSITY,
  CANVAS_LIGHT_PALETTE,
  CANVAS_REALM_DARK,
  CANVAS_REALM_LIGHT,
  CANVAS_REALM_NAMES,
  CANVAS_SURFACE_ACCENTS,
  CANVAS_TYPE,
  type CanvasDensity,
  type CanvasMode,
  type CanvasRealm,
  type CanvasRealmRamp,
  type CanvasSurface,
  type CanvasTheme,
  type CanvasTone,
} from "../canvas-tokens";

/**
 * Badge tone vocabulary for {@link Pill} — base canvas tones plus the actor
 * realm tones (cross-actor audit chips) sourced from the design canvas.
 */
export type CanvasPillTone = CanvasTone | CanvasRealm;

const REALM_TONES: ReadonlySet<string> = new Set<CanvasRealm>([
  "tenant",
  "ops",
  "platform",
  "system",
  "driver",
]);

function isRealmTone(tone: CanvasPillTone): tone is CanvasRealm {
  return REALM_TONES.has(tone);
}

const DEFAULT_THEME = buildCanvasTheme({
  surface: "tenant",
  density: "compact",
});

function resolveTheme(theme?: CanvasTheme) {
  return theme ?? DEFAULT_THEME;
}

function isCanvasIconName(icon: unknown): icon is CanvasIconName {
  return typeof icon === "string" && icon in CANVAS_ICONS;
}

function px(value?: string | number) {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "number" ? `${value}px` : value;
}

function toneStyles(theme: CanvasTheme, tone: CanvasPillTone) {
  if (isRealmTone(tone)) {
    return theme.realm[tone];
  }
  switch (tone) {
    case "success":
      return {
        fg: theme.success,
        bg: theme.successBg,
        bd: theme.successBorder,
      };
    case "warn":
      return { fg: theme.warn, bg: theme.warnBg, bd: theme.warnBorder };
    case "danger":
      return { fg: theme.danger, bg: theme.dangerBg, bd: theme.dangerBorder };
    case "info":
      return { fg: theme.info, bg: theme.infoBg, bd: theme.infoBorder };
    case "accent":
      return { fg: theme.accent, bg: theme.accentBg, bd: theme.accentBorder };
    case "neutral":
    default:
      return {
        fg: theme.textMuted,
        bg: theme.neutralBg,
        bd: theme.neutralBorder,
      };
  }
}

function renderIcon(
  icon: CanvasIconName | ReactNode | undefined,
  size = 15,
  stroke = 1.6,
) {
  if (!icon) {
    return null;
  }
  if (isCanvasIconName(icon)) {
    return <CanvasIcon name={icon} size={size} stroke={stroke} />;
  }
  // An icon slot never prints text: an unknown icon name used to render as
  // a word in front of the label (e.g. "refresh刷新").
  if (typeof icon === "string") {
    return null;
  }
  return icon;
}

export interface ShellNavItem {
  key?: string;
  href?: string;
  label?: ReactNode;
  icon?: CanvasIconName | ReactNode;
  badge?: ReactNode;
  badgeTone?: CanvasTone;
  divider?: string;
  matchPaths?: string[];
}

export interface ShellProps {
  theme?: CanvasTheme;
  nav: ShellNavItem[];
  active?: string;
  title?: ReactNode;
  brandLabel?: ReactNode;
  brandSubLabel?: ReactNode;
  brandMark?: ReactNode;
  breadcrumb?: ReactNode[];
  topRight?: ReactNode;
  env?: string;
  versionLabel?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  sidebarFooter?: ReactNode;
  hideEnv?: boolean;
  currentPath?: string;
  searchPlaceholder?: string;
  searchWidth?: number;
  avatarLabel?: ReactNode;
  headerControls?: ReactNode;
  style?: CSSProperties;
  /**
   * Opt-in: below 480px, hide the fixed sidebar column and let the header
   * (breadcrumb, then controls) wrap onto additional rows instead of being
   * squeezed and clipped by the shell's own `overflow: hidden`. Off by
   * default so existing desktop-only consoles keep their current layout.
   * A toggle button in the header reveals the same nav links in an overlay
   * drawer, so the sidebar's links stay keyboard-reachable even though the
   * fixed column itself is hidden at this width.
   */
  responsiveHeader?: boolean;
  navDrawerLabel?: string;
  navToggleOpenLabel?: string;
  navToggleCloseLabel?: string;
}

function isItemActive(
  item: ShellNavItem,
  active: string | undefined,
  currentPath: string | undefined,
) {
  if (active && item.key && item.key === active) {
    return true;
  }
  if (!currentPath || !item.href) {
    return false;
  }
  const matches = [item.href, ...(item.matchPaths ?? [])];
  return matches.some(
    (match) => currentPath === match || currentPath.startsWith(`${match}/`),
  );
}

function NavItem({
  theme,
  item,
  active,
}: {
  theme: CanvasTheme;
  item: ShellNavItem;
  active: boolean;
}) {
  const badgeTone = toneStyles(theme, item.badgeTone ?? "neutral");
  const itemStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 9,
    padding: "6px 9px",
    borderRadius: 7,
    color: active ? theme.accent : theme.text,
    background: active ? theme.accentBg : "transparent",
    fontSize: 12.5,
    fontWeight: active ? 600 : 450,
    position: "relative",
    cursor: item.href ? "pointer" : "default",
    textDecoration: "none",
  };

  const content = (
    <>
      <span
        style={{ display: "flex", color: active ? theme.accent : theme.text }}
      >
        {renderIcon(item.icon, 15, active ? 1.8 : 1.5)}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {item.label}
      </span>
      {item.badge !== undefined ? (
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            padding: "1px 5px",
            borderRadius: 6,
            background: badgeTone.bg,
            color: badgeTone.fg,
            border: `1px solid ${badgeTone.bd}`,
          }}
        >
          {item.badge}
        </span>
      ) : null}
    </>
  );

  if (item.href) {
    return (
      <Link href={item.href} style={itemStyle}>
        {content}
      </Link>
    );
  }

  return <div style={itemStyle}>{content}</div>;
}

function SearchBox({
  theme,
  width = 220,
  placeholder = "搜尋訂單、租戶、司機…",
}: {
  theme: CanvasTheme;
  width?: number;
  placeholder?: string;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 7,
        padding: "5px 10px",
        borderRadius: 7,
        background: theme.surfaceLo,
        border: `1px solid ${theme.border}`,
        width,
        color: theme.textMuted,
      }}
    >
      <CanvasIcon name="search" size={13} />
      <span style={{ fontSize: 12, color: theme.textDim }}>{placeholder}</span>
    </div>
  );
}

function Kbd({ theme, children }: { theme: CanvasTheme; children: ReactNode }) {
  return (
    <span
      style={{
        fontFamily: theme.monoFamily,
        fontSize: 10.5,
        padding: "2px 6px",
        borderRadius: 5,
        border: `1px solid ${theme.border}`,
        background: theme.surfaceLo,
        color: theme.textMuted,
        fontWeight: 600,
      }}
    >
      {children}
    </span>
  );
}

export function Shell({
  theme: providedTheme,
  nav,
  active,
  title,
  brandLabel,
  brandSubLabel,
  brandMark,
  breadcrumb = [],
  topRight,
  env = "production",
  versionLabel,
  children,
  footer,
  sidebarFooter,
  hideEnv = false,
  currentPath,
  searchPlaceholder,
  searchWidth = 220,
  avatarLabel = "YL",
  headerControls,
  style,
  responsiveHeader = false,
  navDrawerLabel = "Main navigation",
  navToggleOpenLabel = "Open navigation menu",
  navToggleCloseLabel = "Close navigation menu",
}: ShellProps) {
  const theme = resolveTheme(providedTheme);
  const resolvedBrandLabel = brandLabel ?? "DRTS";
  const resolvedBrandSubLabel =
    brandSubLabel === undefined ? theme.surfaceName : brandSubLabel;
  const resolvedBrandMark = brandMark ?? "D";
  const resolvedVersionLabel = versionLabel ?? "v2.14.3";
  const [navOpen, setNavOpen] = useState(false);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const navDrawerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!responsiveHeader || !navOpen) {
      return;
    }
    const firstFocusable = navDrawerRef.current?.querySelector<HTMLElement>(
      "a[href], button",
    );
    firstFocusable?.focus();
  }, [responsiveHeader, navOpen]);

  useEffect(() => {
    if (!responsiveHeader || typeof window.matchMedia !== "function") {
      return;
    }
    const narrowQuery = window.matchMedia("(max-width: 480px)");
    const closeIfWidened = (query: MediaQueryList | MediaQueryListEvent) => {
      if (!query.matches) {
        setNavOpen(false);
      }
    };
    closeIfWidened(narrowQuery);
    narrowQuery.addEventListener("change", closeIfWidened);
    return () => narrowQuery.removeEventListener("change", closeIfWidened);
  }, [responsiveHeader]);

  function closeNavDrawer() {
    setNavOpen(false);
    navToggleRef.current?.focus();
  }

  function trapNavDrawerTab(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Tab") {
      return;
    }
    const focusables = Array.from(
      navDrawerRef.current?.querySelectorAll<HTMLElement>(
        "a[href], button:not([disabled])",
      ) ?? [],
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) {
      return;
    }
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const navList = nav.map((item, index) =>
    item.divider ? (
      <div
        key={`${item.divider}-${index}`}
        style={{
          margin: "8px 8px 4px",
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: 0.6,
          color: theme.textDim,
          textTransform: "uppercase",
        }}
      >
        {item.divider}
      </div>
    ) : (
      <NavItem
        key={item.key ?? item.href ?? `nav-${index}`}
        theme={theme}
        item={item}
        active={isItemActive(item, active, currentPath)}
      />
    ),
  );

  return (
    <div
      className={
        responsiveHeader ? "canvas-shell canvas-shell--responsive" : "canvas-shell"
      }
      style={{
        width: "100%",
        height: "100%",
        display: "grid",
        gridTemplateColumns: "224px 1fr",
        gridTemplateRows: "46px 1fr",
        background: theme.bg,
        color: theme.text,
        fontFamily: theme.fontFamily,
        fontSize: theme.fz,
        overflow: "hidden",
        ...style,
      }}
    >
      {responsiveHeader ? (
        <style>{`
          @media (max-width: 768px) {
            .canvas-shell--responsive {
              grid-template-rows: auto 1fr !important;
            }
            .canvas-shell--responsive > .canvas-shell__header {
              height: auto !important;
              min-height: 46px !important;
              flex-wrap: wrap !important;
              row-gap: 6px !important;
              padding: 6px 12px !important;
            }
            .canvas-shell--responsive > .canvas-shell__header .canvas-shell__header-controls {
              flex-wrap: wrap !important;
              justify-content: flex-end !important;
              row-gap: 6px !important;
            }
          }
          @media (max-width: 480px) {
            .canvas-shell--responsive {
              grid-template-columns: 0 1fr !important;
            }
            .canvas-shell--responsive > .canvas-shell__aside {
              display: none !important;
            }
            .canvas-shell--responsive > .canvas-shell__header .canvas-shell__nav-toggle {
              display: inline-flex !important;
            }
          }
          @media (min-width: 481px) {
            .canvas-shell--responsive > .canvas-shell__nav-backdrop,
            .canvas-shell--responsive > .canvas-shell__nav-drawer {
              display: none !important;
            }
          }
        `}</style>
      ) : null}
      {responsiveHeader && navOpen ? (
        <div
          role="presentation"
          className="canvas-shell__nav-backdrop"
          onClick={closeNavDrawer}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.4)",
            zIndex: 40,
          }}
        />
      ) : null}
      {responsiveHeader && navOpen ? (
        <nav
          id="canvas-shell-nav-drawer"
          className="canvas-shell__nav-drawer"
          ref={navDrawerRef}
          aria-label={navDrawerLabel}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              closeNavDrawer();
              return;
            }
            trapNavDrawerTab(event);
          }}
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            bottom: 0,
            width: "min(82vw, 280px)",
            background: theme.surface,
            borderRight: `1px solid ${theme.border}`,
            zIndex: 41,
            overflow: "auto",
            padding: "8px 6px",
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          {navList}
        </nav>
      ) : null}
      <aside
        className="canvas-shell__aside"
        style={{
          gridRow: "1 / 3",
          background: theme.surface,
          borderRight: `1px solid ${theme.border}`,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "12px 14px",
            display: "flex",
            alignItems: "center",
            gap: 10,
            borderBottom: `1px solid ${theme.border}`,
            height: 46,
            boxSizing: "border-box",
          }}
        >
          <div
            style={{
              width: 24,
              height: 24,
              borderRadius: 7,
              background: `linear-gradient(135deg, ${theme.accent}, ${theme.accentHi})`,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#fff",
              fontWeight: 800,
              fontSize: 12,
              letterSpacing: -0.4,
            }}
          >
            {resolvedBrandMark}
          </div>
          <div
            style={{ display: "flex", flexDirection: "column", minWidth: 0 }}
          >
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 700,
                color: theme.text,
                lineHeight: 1.1,
                letterSpacing: -0.2,
              }}
            >
              {resolvedBrandLabel}
            </div>
            {resolvedBrandSubLabel ? (
              <div
                style={{
                  fontSize: 10,
                  color: theme.textMuted,
                  letterSpacing: 0.3,
                  lineHeight: 1.1,
                  textTransform: "uppercase",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {resolvedBrandSubLabel}
              </div>
            ) : null}
          </div>
        </div>

        <nav
          aria-label="Canvas navigation"
          style={{
            flex: 1,
            padding: "8px 6px",
            overflow: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 1,
          }}
        >
          {navList}
        </nav>

        {sidebarFooter ? (
          <div
            style={{
              padding: "8px 10px 10px",
              borderTop: `1px solid ${theme.border}`,
            }}
          >
            {sidebarFooter}
          </div>
        ) : null}

        {!hideEnv ? (
          <div
            style={{
              padding: "8px 12px 10px",
              borderTop: `1px solid ${theme.border}`,
              display: "flex",
              alignItems: "center",
              gap: 8,
              color: theme.textMuted,
              fontSize: 11,
            }}
          >
            <div
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                background:
                  env === "production"
                    ? theme.success
                    : env === "sandbox"
                      ? theme.warn
                      : theme.info,
              }}
            />
            <span
              style={{
                fontFamily: theme.monoFamily,
                textTransform: "uppercase",
                letterSpacing: 0.4,
                fontSize: 10,
              }}
            >
              {env}
            </span>
            <span style={{ marginLeft: "auto", color: theme.textDim }}>
              {resolvedVersionLabel}
            </span>
          </div>
        ) : null}
      </aside>

      <header
        className="canvas-shell__header"
        style={{
          gridColumn: 2,
          gridRow: 1,
          borderBottom: `1px solid ${theme.border}`,
          background: theme.surface,
          display: "flex",
          alignItems: "center",
          padding: "0 16px",
          gap: 12,
          height: 46,
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            flex: 1,
          }}
        >
          {breadcrumb.length > 0 ? (
            breadcrumb.map((crumb, index) => (
              <span
                key={`crumb-${index}`}
                style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
              >
                {index > 0 ? (
                  <CanvasIcon
                    name="chevR"
                    size={12}
                    style={{ color: theme.textDim }}
                  />
                ) : null}
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: index === breadcrumb.length - 1 ? 600 : 450,
                    color:
                      index === breadcrumb.length - 1
                        ? theme.text
                        : theme.textMuted,
                    whiteSpace: "nowrap",
                  }}
                >
                  {crumb}
                </span>
              </span>
            ))
          ) : (
            <span style={{ fontWeight: 600, fontSize: 14 }}>{title}</span>
          )}
        </div>

        <div
          className="canvas-shell__header-controls"
          style={{ display: "flex", alignItems: "center", gap: 8 }}
        >
          {responsiveHeader ? (
            <button
              ref={navToggleRef}
              type="button"
              className="canvas-shell__nav-toggle"
              data-testid="canvas-shell-nav-toggle"
              aria-expanded={navOpen}
              aria-controls="canvas-shell-nav-drawer"
              aria-label={navOpen ? navToggleCloseLabel : navToggleOpenLabel}
              onClick={() => setNavOpen((open) => !open)}
              style={{
                display: "none",
                width: 28,
                height: 28,
                flexShrink: 0,
                borderRadius: 7,
                background: "transparent",
                border: `1px solid ${theme.border}`,
                color: theme.textMuted,
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                cursor: "pointer",
              }}
            >
              <svg
                width={15}
                height={15}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                aria-hidden="true"
              >
                {navOpen ? (
                  <path d="M6 6l12 12M18 6L6 18" />
                ) : (
                  <path d="M4 6h16M4 12h16M4 18h16" />
                )}
              </svg>
            </button>
          ) : null}
          {headerControls ?? (
            <>
              <SearchBox
                theme={theme}
                width={searchWidth}
                placeholder={searchPlaceholder ?? "搜尋訂單、租戶、司機…"}
              />
              <Kbd theme={theme}>⌘K</Kbd>
              <button
                type="button"
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  background: "transparent",
                  border: "1px solid transparent",
                  color: theme.textMuted,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: 0,
                }}
              >
                <CanvasIcon name="bell" size={15} />
              </button>
              <div
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 13,
                  background: theme.accentBg,
                  color: theme.accent,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 11,
                  fontWeight: 700,
                  border: `1px solid ${theme.accentBorder}`,
                }}
              >
                {avatarLabel}
              </div>
            </>
          )}
          {topRight}
        </div>
      </header>

      <main
        style={{
          gridColumn: 2,
          gridRow: 2,
          overflow: "auto",
          background: theme.bg,
          color: theme.text,
        }}
      >
        {children}
        {footer}
      </main>
    </div>
  );
}

export interface PageHeaderProps {
  theme?: CanvasTheme;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode[];
  activeTab?: ReactNode;
  sticky?: boolean;
  style?: CSSProperties;
}

export function PageHeader({
  theme: providedTheme,
  title,
  subtitle,
  actions,
  tabs,
  activeTab,
  sticky = true,
  style,
}: PageHeaderProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div
      style={{
        padding: "18px 24px 0",
        borderBottom: `1px solid ${theme.border}`,
        background: theme.bg,
        position: sticky ? "sticky" : "static",
        top: 0,
        zIndex: 2,
        ...style,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 16,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h1
            style={{
              margin: 0,
              fontSize: theme.h1,
              fontWeight: 700,
              letterSpacing: -0.3,
              color: theme.text,
              lineHeight: 1.1,
            }}
          >
            {title}
          </h1>
          {subtitle ? (
            <p
              style={{
                margin: "6px 0 0",
                fontSize: 12.5,
                color: theme.textMuted,
                lineHeight: 1.4,
              }}
            >
              {subtitle}
            </p>
          ) : null}
        </div>
        {actions ? (
          <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
            {actions}
          </div>
        ) : null}
      </div>
      {tabs ? (
        <div style={{ display: "flex", gap: 0, marginTop: 14, marginLeft: -4 }}>
          {tabs.map((tab, index) => {
            const selected = tab === activeTab;
            return (
              <div
                key={`tab-${index}`}
                style={{
                  padding: "8px 12px",
                  fontSize: 12.5,
                  fontWeight: 500,
                  color: selected ? theme.text : theme.textMuted,
                  borderBottom: `2px solid ${
                    selected ? theme.accent : "transparent"
                  }`,
                  marginBottom: -1,
                  cursor: "default",
                }}
              >
                {tab}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export interface BtnProps {
  theme?: CanvasTheme;
  variant?: "primary" | "secondary" | "ghost";
  size?: "xs" | "sm" | "md";
  icon?: CanvasIconName | ReactNode;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  onClick?: () => void;
  style?: CSSProperties;
  "data-drt-operation"?: string;
}

export interface CanvasActionButtonProps {
  theme?: CanvasTheme;
  descriptor?: {
    action: string;
    enabled: boolean;
    disabledReasonCode?: string | null;
    requiresReason?: boolean;
    riskLevel?: "low" | "medium" | "high";
  } | null;
  label: ReactNode;
  en?: ReactNode;
  icon?: CanvasIconName | ReactNode;
  size?: "xs" | "sm" | "md";
  variant?: "primary" | "secondary" | "ghost";
  style?: CSSProperties;
}

export function Btn({
  theme: providedTheme,
  variant = "secondary",
  size = "sm",
  icon,
  children,
  danger = false,
  disabled = false,
  type = "button",
  onClick,
  style,
  "data-drt-operation": dataDrtOperation,
}: BtnProps) {
  const theme = resolveTheme(providedTheme);
  const sizing =
    size === "xs"
      ? { padding: "4px 8px", fontSize: 11.5, height: 24, icon: 12 }
      : size === "md"
        ? { padding: "8px 14px", fontSize: 13, height: 34, icon: 14 }
        : { padding: "5px 10px", fontSize: 12, height: 28, icon: 13 };
  const styles = danger
    ? { bg: theme.danger, fg: "#fff", bd: theme.danger, shadow: "none" }
    : variant === "primary"
      ? {
          bg: theme.accent,
          fg: "#fff",
          bd: theme.accent,
          shadow: "0 1px 0 rgba(0,0,0,.06)",
        }
      : variant === "ghost"
        ? {
            bg: "transparent",
            fg: theme.textMuted,
            bd: "transparent",
            shadow: "none",
          }
        : {
            bg: theme.surface,
            fg: theme.text,
            bd: theme.border,
            shadow: "none",
          };

  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      data-drt-operation={dataDrtOperation}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: sizing.padding,
        fontSize: sizing.fontSize,
        height: sizing.height,
        fontWeight: 500,
        background: styles.bg,
        color: styles.fg,
        border: `1px solid ${styles.bd}`,
        borderRadius: 7,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.55 : 1,
        boxShadow: styles.shadow,
        lineHeight: 1,
        fontFamily: theme.fontFamily,
        ...style,
      }}
    >
      {renderIcon(icon, sizing.icon)}
      {children}
    </button>
  );
}

export function CanvasActionButton({
  theme: providedTheme,
  descriptor,
  label,
  en,
  icon,
  size = "sm",
  variant,
  style,
}: CanvasActionButtonProps) {
  const theme = resolveTheme(providedTheme);
  if (!descriptor) {
    return null;
  }

  const isHigh = descriptor.riskLevel === "high";
  // Risk level drives the colour, matching the canvas ActionButton
  // (mgmt-auth.jsx): high -> danger (red, applied via the `danger` prop below),
  // medium -> primary (accent), low -> secondary (neutral outline). The previous
  // mapping down-shifted every tier (medium -> secondary, low -> ghost), which
  // stripped the accent off the bulk of action buttons and made dense action
  // tables read as flat/monotone.
  const resolvedVariant =
    variant ?? (descriptor.riskLevel === "medium" ? "primary" : "secondary");

  return (
    <Btn
      theme={theme}
      size={size}
      danger={isHigh}
      variant={resolvedVariant}
      disabled={!descriptor.enabled}
      {...(icon ? { icon } : {})}
      {...(style ? { style } : {})}
    >
      <span style={{ display: "inline-flex", alignItems: "baseline", gap: 5 }}>
        <span>{label}</span>
        {en ? (
          <span
            style={{
              fontSize: Math.max(size === "xs" ? 9 : 10, 9),
              opacity: 0.72,
              fontFamily: theme.monoFamily,
            }}
          >
            · {en}
          </span>
        ) : null}
      </span>
      {descriptor.requiresReason && descriptor.enabled ? (
        <span
          title="requires reason"
          style={{
            width: 5,
            height: 5,
            borderRadius: 999,
            background: "currentColor",
            opacity: 0.6,
            marginLeft: 2,
          }}
        />
      ) : null}
      {!descriptor.enabled && descriptor.disabledReasonCode ? (
        <span
          style={{
            fontSize: size === "xs" ? 9 : 10,
            color: theme.textDim,
            marginLeft: 2,
          }}
        >
          ({descriptor.disabledReasonCode})
        </span>
      ) : null}
    </Btn>
  );
}

export interface PillProps {
  theme?: CanvasTheme;
  tone?: CanvasPillTone;
  children: ReactNode;
  dot?: boolean;
  style?: CSSProperties;
}

export function Pill({
  theme: providedTheme,
  tone = "neutral",
  children,
  dot = false,
  style,
}: PillProps) {
  const theme = resolveTheme(providedTheme);
  const toneSet = toneStyles(theme, tone);

  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "2px 7px",
        fontSize: 10.5,
        fontWeight: 600,
        lineHeight: 1.4,
        color: toneSet.fg,
        background: toneSet.bg,
        border: `1px solid ${toneSet.bd}`,
        borderRadius: 5,
        letterSpacing: 0.1,
        whiteSpace: "nowrap",
        ...style,
      }}
    >
      {dot ? (
        <span
          style={{
            width: 5,
            height: 5,
            borderRadius: 3,
            background: toneSet.fg,
            flexShrink: 0,
          }}
        />
      ) : null}
      {children}
    </span>
  );
}

export interface ActionButtonProps {
  theme?: CanvasTheme;
  label: ReactNode;
  helper?: ReactNode;
  busy?: boolean;
  disabled?: boolean;
  variant?: "primary" | "secondary" | "ghost";
  size?: "xs" | "sm" | "md";
  icon?: CanvasIconName | ReactNode;
  danger?: boolean;
  type?: "button" | "submit" | "reset";
  onClick?: () => void;
  style?: CSSProperties;
  "data-drt-operation"?: string;
}

export function ActionButton({
  theme: providedTheme,
  label,
  helper,
  busy = false,
  disabled = false,
  variant = "secondary",
  size = "sm",
  icon,
  danger = false,
  type = "button",
  onClick,
  style,
  "data-drt-operation": dataDrtOperation,
}: ActionButtonProps) {
  const theme = resolveTheme(providedTheme);
  const isDisabled = busy || disabled;
  const buttonClickProps = onClick ? { onClick } : {};

  return (
    <div
      style={{
        border: `1px solid ${theme.border}`,
        borderRadius: 10,
        background: theme.surfaceLo,
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        ...style,
      }}
    >
      <Btn
        theme={theme}
        variant={variant}
        size={size}
        icon={icon}
        danger={danger}
        disabled={isDisabled}
        type={type}
        {...(dataDrtOperation
          ? { "data-drt-operation": dataDrtOperation }
          : {})}
        {...buttonClickProps}
        style={{ width: "100%", justifyContent: "center" }}
      >
        {label}
      </Btn>
      {helper ? (
        <div
          style={{
            fontSize: 11.5,
            lineHeight: 1.45,
            color: theme.textMuted,
          }}
        >
          {helper}
        </div>
      ) : null}
    </div>
  );
}

export interface EmptyStateProps {
  theme?: CanvasTheme;
  tone?: CanvasTone;
  title: ReactNode;
  body: ReactNode;
  action?: ReactNode;
  style?: CSSProperties;
}

export function EmptyState({
  theme: providedTheme,
  tone = "neutral",
  title,
  body,
  action,
  style,
}: EmptyStateProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div
      style={{
        border: `1px dashed ${toneStyles(theme, tone).bd}`,
        borderRadius: 10,
        padding: 16,
        background: theme.surfaceLo,
        display: "flex",
        flexDirection: "column",
        gap: 10,
        ...style,
      }}
    >
      <Pill theme={theme} tone={tone}>
        {title}
      </Pill>
      <div
        style={{
          fontSize: 11.5,
          lineHeight: 1.45,
          color: theme.textMuted,
        }}
      >
        {body}
      </div>
      {action}
    </div>
  );
}

export interface CardProps {
  theme?: CanvasTheme;
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  padding?: number | string;
  style?: CSSProperties;
}

export function Card({
  theme: providedTheme,
  title,
  subtitle,
  actions,
  children,
  padding = 16,
  style,
}: CardProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <section
      style={{
        background: theme.surface,
        border: `1px solid ${theme.border}`,
        borderRadius: 10,
        overflow: "hidden",
        ...style,
      }}
    >
      {title || actions ? (
        <header
          style={{
            padding: "12px 14px",
            borderBottom: `1px solid ${theme.border}`,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <div>
            {title ? (
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: theme.text,
                  lineHeight: 1.2,
                }}
              >
                {title}
              </div>
            ) : null}
            {subtitle ? (
              <div
                style={{
                  fontSize: 11.5,
                  color: theme.textMuted,
                  marginTop: 2,
                }}
              >
                {subtitle}
              </div>
            ) : null}
          </div>
          {actions ? (
            <div style={{ display: "flex", gap: 6 }}>{actions}</div>
          ) : null}
        </header>
      ) : null}
      <div style={{ padding: px(padding) }}>{children}</div>
    </section>
  );
}

// `Table` (CanvasTable) moved to ./table — a server-renderable module so
// RSC pages can pass `r:` render-function columns without a client boundary.

export interface BannerProps {
  theme?: CanvasTheme;
  tone?: Exclude<CanvasTone, "neutral">;
  icon?: CanvasIconName | ReactNode;
  title?: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
}

export function Banner({
  theme: providedTheme,
  tone = "info",
  icon = "warn",
  title,
  body,
  actions,
}: BannerProps) {
  const theme = resolveTheme(providedTheme);
  const toneSet = toneStyles(theme, tone);

  return (
    <div
      style={{
        display: "flex",
        gap: 10,
        padding: "10px 12px",
        background: toneSet.bg,
        border: `1px solid ${toneSet.bd}`,
        borderRadius: 8,
        color: toneSet.fg,
        fontSize: 12.5,
      }}
    >
      <span style={{ marginTop: 1, flexShrink: 0 }}>
        {renderIcon(icon, 15)}
      </span>
      <div style={{ flex: 1 }}>
        {title ? (
          <div style={{ fontWeight: 600, marginBottom: body ? 2 : 0 }}>
            {title}
          </div>
        ) : null}
        {body ? (
          <div style={{ color: theme.text, lineHeight: 1.4, fontWeight: 450 }}>
            {body}
          </div>
        ) : null}
      </div>
      {actions ? (
        <div style={{ display: "flex", gap: 6, alignSelf: "flex-start" }}>
          {actions}
        </div>
      ) : null}
    </div>
  );
}

export interface StaleBannerProps {
  theme?: CanvasTheme;
  freshness: "fresh" | "degraded" | "stale" | "unknown";
  title?: ReactNode;
  body?: ReactNode;
  actions?: ReactNode;
}

export function StaleBanner({
  theme,
  freshness,
  title,
  body,
  actions,
}: StaleBannerProps) {
  if (freshness === "fresh") {
    return null;
  }
  const bannerProps =
    theme === undefined
      ? {}
      : {
          theme,
        };
  return (
    <Banner
      {...bannerProps}
      tone={freshness === "degraded" ? "warn" : "info"}
      icon={freshness === "degraded" ? "warn" : "clock"}
      title={title}
      body={body}
      actions={actions}
    />
  );
}

export interface KPIProps {
  theme?: CanvasTheme;
  label: ReactNode;
  value: ReactNode;
  delta?: ReactNode;
  deltaTone?: "up" | "down" | "neutral";
  sub?: ReactNode;
  hint?: ReactNode;
}

export function KPI({
  theme: providedTheme,
  label,
  value,
  delta,
  deltaTone = "neutral",
  sub,
  hint,
}: KPIProps) {
  const theme = resolveTheme(providedTheme);
  const deltaColor =
    deltaTone === "up"
      ? theme.success
      : deltaTone === "down"
        ? theme.danger
        : theme.textMuted;

  return (
    <div
      style={{
        background: theme.surface,
        border: `1px solid ${theme.border}`,
        borderRadius: 10,
        padding: 14,
        minWidth: 0,
      }}
    >
      <div
        style={{
          fontSize: 11,
          fontWeight: 600,
          color: theme.textMuted,
          textTransform: "uppercase",
          letterSpacing: 0.4,
          marginBottom: 6,
        }}
      >
        {label}
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span
          style={{
            fontSize: 22,
            fontWeight: 700,
            color: theme.text,
            letterSpacing: -0.4,
            lineHeight: 1.05,
            fontFamily: theme.monoFamily,
          }}
        >
          {value}
        </span>
        {delta ? (
          <span style={{ fontSize: 11.5, fontWeight: 600, color: deltaColor }}>
            {delta}
          </span>
        ) : null}
      </div>
      {sub ? (
        <div style={{ fontSize: 11, color: theme.textMuted, marginTop: 4 }}>
          {sub}
        </div>
      ) : null}
      {hint ? (
        <div
          style={{
            fontSize: 10.5,
            color: theme.textDim,
            marginTop: 6,
            fontFamily: theme.monoFamily,
          }}
        >
          {hint}
        </div>
      ) : null}
    </div>
  );
}

export interface DLItem {
  k?: ReactNode;
  v?: ReactNode;
  label?: ReactNode;
  value?: ReactNode;
  mono?: boolean;
}

export interface DLProps {
  theme?: CanvasTheme;
  items: DLItem[];
  cols?: number;
  monoVal?: boolean;
}

export function DL({
  theme: providedTheme,
  items,
  cols = 2,
  monoVal = false,
}: DLProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${cols}, 1fr)`,
        gap: "10px 16px",
        fontSize: 12.5,
      }}
    >
      {items.map((item, index) => {
        const label = item.k ?? item.label;
        const value = item.v ?? item.value;

        return (
          <div key={`dl-${index}`} style={{ minWidth: 0 }}>
            <div
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                color: theme.textMuted,
                textTransform: "uppercase",
                letterSpacing: 0.4,
                marginBottom: 3,
              }}
            >
              {label}
            </div>
            <div
              style={{
                color: theme.text,
                fontFamily:
                  monoVal || item.mono ? theme.monoFamily : theme.fontFamily,
                fontSize: item.mono ? 11.5 : 12.5,
                overflowWrap: "anywhere",
              }}
            >
              {value}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface FieldProps {
  theme?: CanvasTheme;
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  required?: boolean;
}

export function Field({
  theme: providedTheme,
  label,
  hint,
  children,
  required = false,
}: FieldProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div style={{ marginBottom: 14 }}>
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          fontSize: 11.5,
          fontWeight: 600,
          color: theme.text,
          marginBottom: 5,
        }}
      >
        {label}
        {required ? <span style={{ color: theme.danger }}>*</span> : null}
      </label>
      {children}
      {hint ? (
        <div
          style={{
            fontSize: 11,
            color: theme.textMuted,
            marginTop: 4,
            lineHeight: 1.35,
          }}
        >
          {hint}
        </div>
      ) : null}
    </div>
  );
}

export interface InputProps {
  theme?: CanvasTheme;
  value?: ReactNode;
  ph?: ReactNode;
  mono?: boolean;
  suffix?: ReactNode;
  prefix?: ReactNode;
}

export function Input({
  theme: providedTheme,
  value,
  ph,
  mono = false,
  suffix,
  prefix,
}: InputProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        background: theme.bgRaised,
        border: `1px solid ${theme.border}`,
        borderRadius: 7,
        padding: "7px 10px",
        fontSize: 12.5,
        color: theme.text,
        fontFamily: mono ? theme.monoFamily : theme.fontFamily,
      }}
    >
      {prefix ? (
        <span style={{ color: theme.textDim, fontSize: 11.5 }}>{prefix}</span>
      ) : null}
      <span
        style={{
          flex: 1,
          color: value ? theme.text : theme.textDim,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {value ?? ph}
      </span>
      {suffix ? (
        <span style={{ color: theme.textDim, fontSize: 11 }}>{suffix}</span>
      ) : null}
    </div>
  );
}

export interface SelectProps {
  theme?: CanvasTheme;
  value?: ReactNode;
  ph?: ReactNode;
}

export function Select({ theme: providedTheme, value, ph }: SelectProps) {
  const theme = resolveTheme(providedTheme);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        background: theme.bgRaised,
        border: `1px solid ${theme.border}`,
        borderRadius: 7,
        padding: "7px 10px",
        fontSize: 12.5,
        color: theme.text,
      }}
    >
      <span style={{ flex: 1, color: value ? theme.text : theme.textDim }}>
        {value ?? ph}
      </span>
      <CanvasIcon name="chevD" size={12} style={{ color: theme.textDim }} />
    </div>
  );
}

export function TrafficLights({ style }: { style?: CSSProperties }) {
  const dot = (background: string) => (
    <div
      style={{
        width: 14,
        height: 14,
        borderRadius: "50%",
        background,
        border: "0.5px solid rgba(0,0,0,0.1)",
      }}
    />
  );

  return (
    <div style={{ display: "flex", gap: 9, alignItems: "center", ...style }}>
      {dot("#ff736a")}
      {dot("#febc2e")}
      {dot("#19c332")}
    </div>
  );
}

export interface WindowChromeProps {
  children: ReactNode;
  width?: number | string;
  height?: number | string;
  style?: CSSProperties;
  contentStyle?: CSSProperties;
  outerPadding?: number;
}

export function WindowChrome({
  children,
  width = 1440,
  height = 900,
  style,
  contentStyle,
  outerPadding = 24,
}: WindowChromeProps) {
  return (
    <div
      style={{
        width: px(width),
        height: px(height),
        padding: outerPadding,
        background: "#f0eee9",
        borderRadius: 30,
        boxSizing: "border-box",
        ...style,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          position: "relative",
          borderRadius: 26,
          overflow: "hidden",
          background: "#ffffff",
          boxShadow: "0 0 0 1px rgba(0,0,0,0.23), 0 16px 48px rgba(0,0,0,0.35)",
        }}
      >
        <TrafficLights
          style={{ position: "absolute", top: 18, left: 18, zIndex: 6 }}
        />
        <div style={{ width: "100%", height: "100%", ...contentStyle }}>
          {children}
        </div>
      </div>
    </div>
  );
}
