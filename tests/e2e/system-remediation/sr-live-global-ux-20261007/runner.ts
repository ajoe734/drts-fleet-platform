import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { strict as assert, AssertionError } from "node:assert";
import ts from "typescript";
import {
  cases,
  manualChecks,
  recipeKey,
  type CaseEvidence,
  type Deployment,
  type Inventory,
  type ManualEvidence,
  type Plan,
  type Recipe,
  type Session,
  type Applicability,
} from "./model";
import {
  fullSha,
  hash,
  inventoryAt,
  sourceAt,
  translationSourceAt,
} from "./inventory";
import {
  CONTROLLED_VIEWER,
  assertNonSecretBytes,
  classifyCase,
  gate,
  getIdentityField,
  isControlledViewer,
  missingSessionRoles,
  newCaseRow,
  origin,
  safeRelativePath,
  stoppedStatus,
  validateControlledOrigin,
  validateControlledViewerClosed,
  validateDeployment,
  validateInputManual,
  validatePlan,
  validateStoredSessions,
  validateApplicability,
  isolatedHeaders,
  type MissingSessionRole,
  type MissingSessionSummary,
} from "./guards";

export const output =
  process.env.GLOBAL_UX_OUTPUT ?? ".artifacts/live-global-ux";
export const readJson = <T>(file: string): T =>
  JSON.parse(readFileSync(file, "utf8")) as T;
export const writeJson = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
};
export const required = (name: string): string => {
  const value = process.env[name]?.trim();
  assert(value, `missing ${name}`);
  return value;
};
function gcloud(...args: string[]): unknown {
  return JSON.parse(
    execFileSync("gcloud", [...args, "--format=json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

export function collectDeployment(inventory: Inventory): Deployment {
  const project = required("DEV_GCP_PROJECT_ID");
  const region = required("DEV_GCP_REGION");
  const services = [
    ...inventory.surfaces,
    { app: "api", service: "drts-dev-api" },
  ].map((s) => {
    const service = gcloud(
      "run",
      "services",
      "describe",
      s.service,
      "--project",
      project,
      "--region",
      region,
    ) as {
      status: {
        url: string;
        traffic: Array<{ revisionName: string; percent: number }>;
      };
    };
    const revisions = service.status.traffic
      .filter((t) => t.percent > 0)
      .map((t) => {
        const revision = gcloud(
          "run",
          "revisions",
          "describe",
          t.revisionName,
          "--project",
          project,
          "--region",
          region,
        ) as {
          spec: {
            containers: Array<{
              image: string;
              env: Array<{ name: string; value?: string }>;
            }>;
          };
        };
        const container = revision.spec.containers[0]!;
        return {
          name: t.revisionName,
          percent: t.percent,
          sha:
            container.env.find((e) => e.name === "DRTS_CANDIDATE_SHA")?.value ??
            "",
          image: container.image,
        };
      });
    return {
      app: s.app,
      service: s.service,
      origin: origin(service.status.url),
      revisions,
    };
  });
  const deployment = {
    project,
    region,
    runtimeSha: inventory.runtimeSha,
    observedAt: new Date().toISOString(),
    services,
  };
  validateDeployment(deployment, inventory, project, region);
  return deployment;
}

export function reviewedApplicability(
  harnessSha: string,
  inventory: Inventory,
) {
  const rules = JSON.parse(
    sourceAt(
      harnessSha,
      "tests/e2e/system-remediation/sr-live-global-ux-20261007/applicability.json",
    ),
  ) as Applicability[];
  validateApplicability(rules, inventory);
  return rules;
}
type EnterpriseGateSpec = {
  kind:
    | "auth-required"
    | "suspended"
    | "approval-pending"
    | "approval-rejected"
    | "quota-blocked"
    | "no-supply"
    | "degraded";
  route: string;
  titleKey: string;
  text: { "zh-TW": string; "en-US": string };
  noFormatsReason: string;
  throwOnMismatch?: boolean;
};

const gateCardNoFormatsReason = (kind: string) =>
  `EnterpriseGatePage ${kind} card body has instructions/actions with no date or money amount; outer EnterpriseShell health badge title renders a locale time without explicit timeZone and remains unverified.`;

const ENTERPRISE_GATE_SPECS: readonly EnterpriseGateSpec[] = [
  {
    kind: "auth-required",
    route: "/auth-required",
    titleKey: "gate.authRequired.title",
    text: { "zh-TW": "需要重新登入", "en-US": "Sign-in required again" },
    noFormatsReason:
      "EnterpriseGatePage auth-required has instructions/actions, no date or money amount; verify against frozen source during review.",
    throwOnMismatch: true,
  },
  {
    kind: "suspended",
    route: "/suspended",
    titleKey: "gate.suspended.title",
    text: {
      "zh-TW": "目前沒有使用權限",
      "en-US": "Access is not available right now",
    },
    noFormatsReason: gateCardNoFormatsReason("suspended"),
  },
  {
    kind: "approval-pending",
    route: "/approval-pending",
    titleKey: "gate.approvalPending.title",
    text: {
      "zh-TW": "申請已送出，等待審批",
      "en-US": "Request submitted, waiting for approval",
    },
    noFormatsReason: gateCardNoFormatsReason("approval-pending"),
  },
  {
    kind: "approval-rejected",
    route: "/approval-rejected",
    titleKey: "gate.approvalRejected.title",
    text: { "zh-TW": "審批未通過", "en-US": "Approval rejected" },
    noFormatsReason: gateCardNoFormatsReason("approval-rejected"),
  },
  {
    kind: "quota-blocked",
    route: "/quota-blocked",
    titleKey: "gate.quotaBlocked.title",
    text: {
      "zh-TW": "額度或政策限制",
      "en-US": "Quota or policy restriction",
    },
    noFormatsReason: gateCardNoFormatsReason("quota-blocked"),
  },
  {
    kind: "no-supply",
    route: "/no-supply",
    titleKey: "gate.noSupply.title",
    text: {
      "zh-TW": "目前無法派車",
      "en-US": "No dispatch available right now",
    },
    noFormatsReason: gateCardNoFormatsReason("no-supply"),
  },
  {
    kind: "degraded",
    route: "/degraded",
    titleKey: "gate.degraded.title",
    text: {
      "zh-TW": "服務暫時降級",
      "en-US": "Service is temporarily degraded",
    },
    noFormatsReason: gateCardNoFormatsReason("degraded"),
  },
];

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function stringLiteralText(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function pageCallsEnterpriseGate(
  pageSource: string,
  expectedKind: string,
): boolean {
  const sourceFile = ts.createSourceFile(
    "page.tsx",
    pageSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let hasImport = false;
  let callsExpectedKind = false;

  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      stringLiteralText(node.moduleSpecifier) ===
        "@/components/enterprise-state-page" &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const specifier of node.importClause.namedBindings.elements) {
        if (
          !specifier.isTypeOnly &&
          specifier.name.text === "EnterpriseGatePage" &&
          (!specifier.propertyName ||
            specifier.propertyName.text === "EnterpriseGatePage")
        ) {
          hasImport = true;
        }
      }
    }
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "EnterpriseGatePage"
    ) {
      for (const attr of node.attributes.properties) {
        if (
          ts.isJsxAttribute(attr) &&
          ts.isIdentifier(attr.name) &&
          attr.name.text === "kind" &&
          attr.initializer
        ) {
          const value = ts.isStringLiteral(attr.initializer)
            ? attr.initializer.text
            : ts.isJsxExpression(attr.initializer) &&
                attr.initializer.expression
              ? stringLiteralText(unwrapExpression(attr.initializer.expression))
              : undefined;
          if (value === expectedKind) {
            callsExpectedKind = true;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return hasImport && callsExpectedKind;
}

function enterpriseGateTitleKeys(
  routeConfigSource: string,
): Map<string, string> {
  const titleKeys = new Map<string, string>();
  const sourceFile = ts.createSourceFile(
    "enterprise-route-config.ts",
    routeConfigSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  for (const statement of sourceFile.statements) {
    if (
      !ts.isFunctionDeclaration(statement) ||
      statement.name?.text !== "getEnterpriseGate" ||
      !statement.body
    ) {
      continue;
    }
    for (const inner of statement.body.statements) {
      if (!ts.isSwitchStatement(inner)) continue;
      for (const clause of inner.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue;
        const kind = stringLiteralText(unwrapExpression(clause.expression));
        if (!kind) continue;
        for (const stmt of clause.statements) {
          if (!ts.isReturnStatement(stmt) || !stmt.expression) continue;
          const expr = unwrapExpression(stmt.expression);
          if (!ts.isObjectLiteralExpression(expr)) continue;
          for (const prop of expr.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ((ts.isIdentifier(prop.name) && prop.name.text === "title") ||
                stringLiteralText(prop.name) === "title")
            ) {
              const init = unwrapExpression(prop.initializer);
              if (
                ts.isCallExpression(init) &&
                ts.isIdentifier(init.expression) &&
                init.expression.text === "t" &&
                init.arguments.length >= 1
              ) {
                const key = stringLiteralText(
                  unwrapExpression(init.arguments[0]!),
                );
                if (key) titleKeys.set(kind, key);
              }
            }
          }
        }
      }
    }
  }

  return titleKeys;
}

function extractDictionaryStrings(
  obj: ts.ObjectLiteralExpression,
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : stringLiteralText(prop.name);
    const value = stringLiteralText(unwrapExpression(prop.initializer));
    if (key && value !== undefined) {
      entries.set(key, value);
    }
  }
  return entries;
}

function enterpriseTranslationTitles(dictionarySource: string): {
  en: Map<string, string>;
  zh: Map<string, string>;
} {
  let en = new Map<string, string>();
  let zh = new Map<string, string>();
  const sourceFile = ts.createSourceFile(
    "translations.ts",
    dictionarySource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (decl.name.text !== "en" && decl.name.text !== "zh") continue;
      const expr = unwrapExpression(decl.initializer);
      if (!ts.isObjectLiteralExpression(expr)) continue;
      if (decl.name.text === "en") en = extractDictionaryStrings(expr);
      else zh = extractDictionaryStrings(expr);
    }
  }

  return { en, zh };
}

export function scaffoldPlan(inventory: Inventory): Plan {
  const recipes: Plan["recipes"] = {};
  const enterpriseGateMatches = ENTERPRISE_GATE_SPECS.map((spec) => ({
    spec,
    screen: inventory.screens.find(
      (s) => s.id === `enterprise-dispatch-web:${spec.route}`,
    ),
  })).filter(
    (
      entry,
    ): entry is {
      spec: EnterpriseGateSpec;
      screen: Inventory["screens"][number];
    } => Boolean(entry.screen),
  );
  if (enterpriseGateMatches.length) {
    const hasAuthRequired = enterpriseGateMatches.some(
      ({ spec }) => spec.throwOnMismatch,
    );
    let dictionary = "";
    try {
      dictionary = sourceAt(
        inventory.runtimeSha,
        "apps/enterprise-dispatch-web/lib/translations.ts",
      );
    } catch (error) {
      if (hasAuthRequired) throw error;
    }
    let routeConfig = "";
    try {
      routeConfig = sourceAt(
        inventory.runtimeSha,
        "apps/enterprise-dispatch-web/lib/enterprise-route-config.ts",
      );
    } catch {
      // Missing route config leaves routeConfigTitleKeys empty so each gate fails closed.
    }
    const routeConfigTitleKeys = enterpriseGateTitleKeys(routeConfig);
    const translationTitles = enterpriseTranslationTitles(dictionary);
    for (const { spec, screen } of enterpriseGateMatches) {
      const expectedSource = `apps/enterprise-dispatch-web/app/${spec.kind}/page.tsx`;
      let pageSource = "";
      try {
        pageSource = sourceAt(inventory.runtimeSha, screen.source);
      } catch {
        // Missing page source fails the gate check below.
      }
      const sourcePathMatches = screen.source === expectedSource;
      const pageMatches = pageCallsEnterpriseGate(pageSource, spec.kind);
      const routeConfigMatches =
        routeConfigTitleKeys.get(spec.kind) === spec.titleKey;
      const translationsMatch =
        translationTitles.en.get(spec.titleKey) === spec.text["en-US"] &&
        translationTitles.zh.get(spec.titleKey) === spec.text["zh-TW"];
      const matches =
        sourcePathMatches &&
        pageMatches &&
        routeConfigMatches &&
        translationsMatch;
      if (spec.throwOnMismatch) {
        assert(matches, "example source strings changed");
      } else if (!matches) {
        continue;
      }
      for (const role of screen.roles)
        recipes[recipeKey({ screen, role, state: "default" })] = {
          route: spec.route,
          finalPath: spec.route,
          ready: "h1",
          expectedStatus: 200,
          stateProof: {
            selector: "h1",
            text: { ...spec.text },
            source: screen.source,
          },
          steps: { "zh-TW": [], "en-US": [] },
          formats: { "zh-TW": [], "en-US": [] },
          noFormatsReason: spec.noFormatsReason,
          mask: [],
        };
    }
  }
  // Draft only the concrete public-page render paths below. Real role sessions,
  // review, deployment readback and manual evidence are still required by prepare/gate.
  const agencyScreens = inventory.screens.filter((s) =>
    ["agency-portal-web:/login", "agency-portal-web:/invite"].includes(s.id),
  );
  if (agencyScreens.length) {
    let dictionary = "";
    let languageSwitch = "";
    try {
      dictionary = sourceAt(
        inventory.runtimeSha,
        "apps/agency-portal-web/lib/translations.ts",
      ).replace(/\s+/g, " ");
      languageSwitch = sourceAt(
        inventory.runtimeSha,
        "apps/agency-portal-web/components/language-switch.tsx",
      );
    } catch {
      // Historical sources without these controls/dictionaries remain pending.
    }
    const text = {
      title: {
        "zh-TW": "主管機關唯讀查詢",
        "en-US": "Regulatory Agency Read-Only Portal",
      },
      cta: { "zh-TW": "使用 Google 帳號登入", "en-US": "Sign in with Google" },
      loginError: {
        "zh-TW": "登入狀態不符，請重新登入。",
        "en-US": "Authentication state mismatch. Please sign in again.",
      },
      inviteTitle: {
        "zh-TW": "接受機關帳號邀請",
        "en-US": "Accept Agency Account Invitation",
      },
      inviteError: {
        "zh-TW": "邀請連結無效。請向平台管理者確認。",
        "en-US":
          "Invalid invitation link. Please contact the platform administrator.",
      },
    };
    const translations = [
      ["login.title", text.title],
      ["login.cta", text.cta],
      ["login.error.stateMismatch", text.loginError],
      ["invite.title", text.inviteTitle],
      ["invite.invalidLink", text.inviteError],
    ] as const;
    const sourceMatches =
      translations.every(([key, values]) =>
        Object.values(values).every((value) =>
          dictionary.includes(
            `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
          ),
        ),
      ) &&
      languageSwitch.includes("<button") &&
      languageSwitch.includes("aria-label={ariaLabel}");
    if (sourceMatches)
      for (const agencyScreen of agencyScreens) {
        const page = sourceAt(inventory.runtimeSha, agencyScreen.source);
        if (
          !page.includes("<h1 ") ||
          !page.includes("<LanguageSwitch locale={locale} />")
        )
          continue;
        if (
          agencyScreen.route === "/login" &&
          page.includes('AUTH_STATE_MISMATCH: "login.error.stateMismatch"') &&
          page.includes("const error = firstParam(params.error)") &&
          page.includes("href={loginHref}") &&
          page.includes('<p role="alert"')
        ) {
          const login: Recipe = {
            route: "/login",
            finalPath: "/login",
            ready: "main h1",
            expectedStatus: 200,
            stateProof: {
              selector: "main h1",
              text: text.title,
              source: agencyScreen.source,
            },
            steps: {
              "zh-TW": [
                {
                  kind: "tab",
                  target: 'main a[href^="/api/auth/agency/login?"]',
                  max: 20,
                },
                {
                  kind: "visible",
                  target: 'main a[href^="/api/auth/agency/login?"]',
                  text: text.cta["zh-TW"],
                },
              ],
              "en-US": [
                {
                  kind: "tab",
                  target: 'main a[href^="/api/auth/agency/login?"]',
                  max: 20,
                },
                {
                  kind: "visible",
                  target: 'main a[href^="/api/auth/agency/login?"]',
                  text: text.cta["en-US"],
                },
              ],
            },
            formats: { "zh-TW": [], "en-US": [] },
            noFormatsReason:
              "The frozen Agency login page contains its heading, instructions, language button, Google link and optional static error; it renders no dates or money.",
            mask: [],
          };
          for (const role of agencyScreen.roles) {
            recipes[
              recipeKey({ screen: agencyScreen, role, state: "default" })
            ] = login;
            // This exercises the source's query-driven error display, not an OAuth attack or exchange.
            recipes[recipeKey({ screen: agencyScreen, role, state: "error" })] =
              {
                ...login,
                route: "/login?error=AUTH_STATE_MISMATCH",
                stateProof: {
                  selector: 'main [role="alert"]',
                  text: text.loginError,
                  source: agencyScreen.source,
                },
              };
          }
        } else if (
          agencyScreen.route === "/invite" &&
          page.includes("const token = firstParam(params.token)") &&
          page.includes("{token ? (") &&
          page.includes('<p role="alert">{t("invite.invalidLink"')
        ) {
          const invite: Recipe = {
            route: "/invite",
            finalPath: "/invite",
            ready: "main h1",
            expectedStatus: 200,
            stateProof: {
              selector: 'main [role="alert"]',
              text: text.inviteError,
              source: agencyScreen.source,
            },
            steps: {
              "zh-TW": [
                { kind: "tab", target: "main button[aria-label]", max: 20 },
                {
                  kind: "visible",
                  target: "main h1",
                  text: text.inviteTitle["zh-TW"],
                },
              ],
              "en-US": [
                { kind: "tab", target: "main button[aria-label]", max: 20 },
                {
                  kind: "visible",
                  target: "main h1",
                  text: text.inviteTitle["en-US"],
                },
              ],
            },
            formats: { "zh-TW": [], "en-US": [] },
            noFormatsReason:
              "With no token the frozen Agency invitation page renders its heading, language button and invalid-link alert; no invitation is redeemed and no dates or money are displayed.",
            mask: [],
          };
          for (const role of agencyScreen.roles)
            recipes[recipeKey({ screen: agencyScreen, role, state: "error" })] =
              invite;
        }
      }
  }
  return {
    runtimeSha: inventory.runtimeSha,
    approvalRef: "",
    expiresAt: "1970-01-01T00:00:00Z",
    sandboxOnly: true,
    recipes,
  };
}
export function buildReadiness(
  inventory: Inventory,
  plan: Pick<Plan, "recipes">,
  applicability: readonly Applicability[],
  missingRoleSessions: readonly MissingSessionRole[],
) {
  const all = cases(inventory);
  const naKeys = new Set(applicability.map((rule) => rule.key));
  const applicable = all.filter((c) => !naKeys.has(recipeKey(c)));
  const missingRecipes = [
    ...new Set(
      applicable.filter((c) => !plan.recipes[recipeKey(c)]).map(recipeKey),
    ),
  ];
  const sortedMissing = [...missingRoleSessions].sort((a, b) =>
    a.app !== b.app
      ? a.app < b.app
        ? -1
        : 1
      : a.role < b.role
        ? -1
        : a.role > b.role
          ? 1
          : 0,
  );
  const missingSessions: MissingSessionSummary[] = sortedMissing.map(
    ({ app, role }) => ({
      app,
      role,
      affectedCases: applicable.filter(
        (c) => c.screen.app === app && c.role === role,
      ).length,
    }),
  );
  return {
    status: "prepared" as const,
    totalCases: all.length,
    missingRecipes,
    missingSessions,
    missingSessionAffectedCases: missingSessions.reduce(
      (sum, entry) => sum + entry.affectedCases,
      0,
    ),
    manual: "pending" as const,
    design: "unverified" as const,
  };
}

export type CaseSelection = {
  /** Run with the login that second-tenant-session.ts lends to one command. */
  controlled: string[];
  /** Run with the sessions of GLOBAL_UX_SESSIONS_JSON. */
  stored: string[];
};
export const selectionFile = `${output}/case-selection.json`;
export const translationSources = (inventory: Inventory) =>
  new Map(
    inventory.surfaces.map(
      (s) => [s.app, translationSourceAt(inventory.runtimeSha, s.app)] as const,
    ),
  );

/**
 * Splits every case of the inventory into the two browser runs and the rows
 * that are final without a browser. A blocked case is recorded here because
 * Playwright starts a new worker after each failed test, about 0.75 seconds
 * each: 27,000 of them do not fit into the job's six hours.
 */
export function selectCases(
  inventory: Inventory,
  binding: { harnessSha: string; runId: string; planHash: string },
  input: Omit<Parameters<typeof classifyCase>[1], "translations"> & {
    translations?: Parameters<typeof classifyCase>[1]["translations"];
  },
): CaseSelection & { recorded: CaseEvidence[] } {
  const translations = input.translations ?? translationSources(inventory);
  const result: ReturnType<typeof selectCases> = {
    controlled: [],
    stored: [],
    recorded: [],
  };
  for (const c of cases(inventory)) {
    const start = classifyCase(c, { ...input, translations });
    if (start.kind === "ready") result.stored.push(c.id);
    else if (
      start.kind === "stopped" &&
      start.reason === "session-missing" &&
      isControlledViewer({ app: c.screen.app, role: c.role })
    )
      result.controlled.push(c.id);
    else
      result.recorded.push({
        ...newCaseRow(c, inventory, binding),
        status:
          start.kind === "not_applicable"
            ? "not_applicable"
            : stoppedStatus(start.reason),
        reason: start.reason,
      });
  }
  return result;
}

/**
 * The lent login can fail, or end before the last case. Those cases stay in the
 * denominator as blocked. Only they are filled in: a case missing for any other
 * reason must still be found by the gate.
 */
export function unrunControlledCases(
  inventory: Inventory,
  binding: { harnessSha: string; runId: string; planHash: string },
  controlled: readonly string[],
  rows: readonly CaseEvidence[],
  receipt: unknown,
): CaseEvidence[] {
  const steps = getIdentityField(receipt, "completedSteps");
  const lent = Array.isArray(steps) && steps.includes("read_back");
  const done = new Set(rows.map((row) => row.id));
  const open = new Set(controlled.filter((id) => !done.has(id)));
  return cases(inventory)
    .filter((c) => open.has(c.id))
    .map((c) => ({
      ...newCaseRow(c, inventory, binding),
      reason: lent ? "controlled-session-ended-before-case" : "session-missing",
    }));
}

export function buildCaseSummary(
  inventory: Inventory,
  rows: readonly CaseEvidence[],
) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.status !== "blocked") continue;
    const reason = row.reason?.trim() || "unknown";
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const blockedByReason = Object.fromEntries(
    [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return {
    expected: cases(inventory).length,
    received: rows.length,
    statuses: Object.fromEntries(
      ["passed", "failed", "blocked", "skipped", "not_applicable"].map(
        (status) => [
          status,
          rows.filter((row) => row.status === status).length,
        ],
      ),
    ),
    blockedByReason,
    liveAcceptance: "pending-gate" as const,
  };
}

async function prepare() {
  assert(
    process.env.GITHUB_ACTIONS === "true" &&
      process.env.GLOBAL_UX_HOSTED === "authorized-shared-dev",
    "hosted execution only",
  );
  const harnessSha = required("HARNESS_SHA");
  const runtimeSha = required("RUNTIME_SHA");
  assert(
    fullSha(harnessSha) && fullSha(runtimeSha),
    "full immutable SHAs required",
  );
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    harnessSha,
    "checkout mismatch",
  );
  const inventory = inventoryAt(runtimeSha);
  const applicability = reviewedApplicability(harnessSha, inventory);
  writeJson(`${output}/inventory.json`, inventory);
  const planFile = required("GLOBAL_UX_PLAN");
  const planHash = hash(readFileSync(planFile));
  assert.equal(
    planHash,
    required("PLAN_SHA256"),
    "fixture plan digest mismatch",
  );
  const plan = readJson<Plan>(planFile);
  validatePlan(plan, inventory);
  const deployment = collectDeployment(inventory);
  writeJson(`${output}/deployment-before.json`, deployment);
  const binding = {
    harnessSha,
    runId: required("GITHUB_RUN_ID") + "/" + required("GITHUB_RUN_ATTEMPT"),
    planHash,
  };
  const sessions = readJson<Session[]>(required("GLOBAL_UX_SESSIONS"));
  const { recorded, ...selection } = selectCases(inventory, binding, {
    applicability,
    plan,
    sessions,
  });
  const hasControlledCases = selection.controlled.length > 0;
  validateStoredSessions(sessions, deployment, inventory, hasControlledCases);
  if (hasControlledCases) validateControlledOrigin(deployment);
  // Invoker credentials are origin-bound transport credentials, never application identities.
  const tokens: Record<string, string> = {};
  for (const service of deployment.services) {
    tokens[service.origin] = execFileSync(
      "gcloud",
      [
        "auth",
        "print-identity-token",
        `--audiences=${service.origin}`,
        `--impersonate-service-account=${required("GLOBAL_UX_INVOKER_SA")}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  }
  writeJson(required("GLOBAL_UX_TOKENS"), tokens);
  const api = deployment.services.find((s) => s.app === "api")!.origin;
  const health = await fetch(new URL("/api/health", api), {
    headers: isolatedHeaders(api, api, tokens[api], {}),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  assert(
    health.ok && health.headers.get("x-drts-candidate-sha") === runtimeSha,
    "API health runtime SHA unavailable/mismatched",
  );
  const healthBody = (await health.json()) as { candidateSha?: string };
  assert.equal(
    healthBody.candidateSha,
    runtimeSha,
    "API health body runtime mismatch",
  );
  writeJson(`${output}/api-health.json`, {
    status: "passed",
    runtimeSha,
    origin: api,
  });
  writeJson(`${output}/binding.json`, binding);
  writeJson(`${output}/readiness.json`, {
    ...buildReadiness(
      inventory,
      plan,
      applicability,
      missingSessionRoles(inventory, [
        ...sessions,
        ...(hasControlledCases ? [CONTROLLED_VIEWER] : []),
      ]),
    ),
    controlledSessionCases: selection.controlled.length,
    storedSessionCases: selection.stored.length,
  });
  writeJson(selectionFile, selection);
  for (const row of recorded) writeRow(row);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `controlled_cases=${selection.controlled.length}\nstored_cases=${selection.stored.length}\n`,
    );
}

const writeRow = (row: CaseEvidence) =>
  writeJson(`${output}/cases/${hash(row.id)}.json`, row);
const readRows = () =>
  existsSync(`${output}/cases`)
    ? readdirSync(`${output}/cases`)
        .filter((f) => f.endsWith(".json"))
        .map((f) => readJson<CaseEvidence>(`${output}/cases/${f}`))
    : [];
const readReceipt = (name: string): unknown => {
  const file = path.join(
    process.env.GLOBAL_UX_LOGIN_RECEIPTS ??
      ".artifacts/shared-dev-second-tenant",
    name,
  );
  return existsSync(file) ? readJson(file) : null;
};

function finish() {
  const inventory = readJson<Inventory>(`${output}/inventory.json`);
  const before = readJson<Deployment>(`${output}/deployment-before.json`);
  const binding = readJson<{
    harnessSha: string;
    runId: string;
    planHash: string;
  }>(`${output}/binding.json`);
  const { controlled } = readJson<CaseSelection>(selectionFile);
  const receipt = readReceipt("receipt.json");
  const cleanup = readReceipt("cleanup.json");
  const rows = readRows();
  // First, so that the evidence is complete whatever fails below.
  for (const row of unrunControlledCases(
    inventory,
    binding,
    controlled,
    rows,
    receipt,
  )) {
    writeRow(row);
    rows.push(row);
  }
  writeJson(`${output}/case-summary.json`, buildCaseSummary(inventory, rows));
  if (controlled.length > 0)
    validateControlledViewerClosed(receipt, cleanup, inventory.runtimeSha);
  const after = collectDeployment(inventory);
  writeJson(`${output}/deployment-after.json`, after);
  assert.deepEqual(
    after.services,
    before.services,
    "runtime changed during suite",
  );
  const planFile = required("GLOBAL_UX_PLAN");
  assert.equal(
    hash(readFileSync(planFile)),
    binding.planHash,
    "plan changed during suite",
  );
  const plan = readJson<Plan>(planFile);
  validatePlan(plan, inventory);
  const applicability = reviewedApplicability(binding.harnessSha, inventory);
  for (const c of cases(inventory)) {
    const row = rows.find((row) => row.id === c.id);
    if (row?.status === "passed")
      assert.equal(
        row.route,
        plan.recipes[recipeKey(c)]?.route,
        "evidence route does not match reviewed plan",
      );
  }
  const manual = readJson<ManualEvidence[]>(required("GLOBAL_UX_MANUAL"));
  const artifactRoot = path.resolve(required("GLOBAL_UX_ARTIFACT_ROOT"));
  const evidence = gate(
    inventory,
    rows,
    manual,
    binding,
    (file) => {
      assert(
        !path.isAbsolute(file) && !file.split(/[\\/]/).includes(".."),
        "artifact path escaped bundle",
      );
      const candidate = realpathSync(path.resolve(artifactRoot, file));
      assert(
        candidate.startsWith(artifactRoot + path.sep),
        "artifact escaped root",
      );
      return readFileSync(candidate);
    },
    applicability,
  );
  // Also a release change that only the login command noticed.
  for (const value of controlled.length > 0 ? [receipt, cleanup] : [])
    assert.equal(
      getIdentityField(value, "outcome"),
      "passed",
      "controlled login command reported a failure",
    );
  writeJson(`${output}/acceptance.json`, evidence);
}

function safeWorkspaceSubpath(value: string, label: string): string {
  assert(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= 240 &&
      !value.startsWith("/") &&
      !value.startsWith("\\") &&
      !/[\\\0\r\n]/.test(value),
    `unsafe ${label} path`,
  );
  const segments = value.split("/");
  for (const seg of segments) {
    assert(
      seg.length > 0 && seg !== "." && seg !== ".." && seg !== ".git",
      `unsafe ${label} path`,
    );
  }
  const normalized = segments.join("/");
  assert(
    normalized !== ".local/global-ux-private" &&
      !normalized.startsWith(".local/global-ux-private/"),
    "private credential directory rejected",
  );
  const root = realpathSync(process.cwd());
  const resolved = path.resolve(root, normalized);
  assert(
    resolved.startsWith(root + path.sep),
    `${label} escaped repository root`,
  );
  return normalized;
}

function collectInputArtifacts(
  rootDir: string,
  prefix = "",
  files = new Map<string, Buffer>(),
): Map<string, Buffer> {
  const dirStat = lstatSync(rootDir);
  assert(!dirStat.isSymbolicLink(), "input bundle must not contain symlinks");
  assert(dirStat.isDirectory(), "artifacts entry must be a directory");
  const entries = readdirSync(rootDir);
  if (prefix) assert(entries.length > 0, "empty directory in input artifacts");
  for (const entry of entries) {
    assert(!entry.startsWith("."), "hidden file in input bundle");
    const fullPath = path.join(rootDir, entry);
    const relPath = prefix ? `${prefix}/${entry}` : entry;
    const st = lstatSync(fullPath);
    assert(!st.isSymbolicLink(), "input bundle must not contain symlinks");
    if (st.isDirectory()) {
      collectInputArtifacts(fullPath, relPath, files);
    } else {
      assert(st.isFile(), "unsupported file type in input bundle");
      const safeRel = safeRelativePath(relPath, "artifact");
      const bytes = readFileSync(fullPath);
      assertNonSecretBytes(bytes, "artifact");
      files.set(safeRel, bytes);
    }
  }
  return files;
}

export function materializeGitInput(
  inputRef: string,
  inputDir: string,
  destinationDir: string,
) {
  assert(fullSha(inputRef), "inputRef must be immutable full SHA");
  const cleanDir = safeWorkspaceSubpath(inputDir, "input directory");
  const listing = execFileSync(
    "git",
    ["ls-tree", "-r", "-z", `${inputRef}:${cleanDir}`],
    { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
  const records = listing.split("\0").filter(Boolean);
  assert(records.length > 0, "empty git input directory");
  rmSync(destinationDir, { recursive: true, force: true });
  mkdirSync(destinationDir, { recursive: true });
  for (const record of records) {
    const tabIndex = record.indexOf("\t");
    assert(tabIndex > 0, "malformed git tree entry");
    const meta = record.slice(0, tabIndex).trim().split(/\s+/);
    const relPath = record.slice(tabIndex + 1);
    const [mode, type, blob] = meta;
    assert(
      (mode === "100644" || mode === "100755") &&
        type === "blob" &&
        blob &&
        fullSha(blob),
      "input bundle must not contain symlinks or submodules",
    );
    assert(
      relPath === "plan.json" ||
        relPath === "manual.json" ||
        relPath.startsWith("artifacts/"),
      `unexpected input bundle entry: ${relPath}`,
    );
    if (relPath.startsWith("artifacts/")) {
      safeRelativePath(relPath.slice("artifacts/".length), "artifact");
    }
    const bytes = execFileSync("git", ["cat-file", "blob", blob], {
      maxBuffer: 50 * 1024 * 1024,
    });
    const target = path.join(destinationDir, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes, { mode: 0o600 });
  }
}

export function packageInput(options: {
  sourceDir: string;
  bundleDir: string;
  harnessSha: string;
  runtimeSha: string;
  expectedPlanSha256: string;
  inventory?: Inventory;
  applicability?: Applicability[];
  runId?: string;
}) {
  assert(
    fullSha(options.harnessSha) && fullSha(options.runtimeSha),
    "full immutable SHAs required",
  );
  assert(
    /^[a-f0-9]{64}$/.test(options.expectedPlanSha256),
    "invalid plan sha256",
  );
  assert(existsSync(options.sourceDir), "input source directory missing");
  const sourceStat = lstatSync(options.sourceDir);
  assert(
    !sourceStat.isSymbolicLink(),
    "input bundle must not contain symlinks",
  );
  assert(sourceStat.isDirectory(), "input source must be a directory");
  const resolvedSource = realpathSync(options.sourceDir);
  const resolvedBundle = path.resolve(options.bundleDir);
  assert(
    resolvedSource !== resolvedBundle &&
      !resolvedSource.startsWith(resolvedBundle + path.sep) &&
      !resolvedBundle.startsWith(resolvedSource + path.sep),
    "input source and bundle output directories must be distinct",
  );
  const entries = readdirSync(options.sourceDir);
  for (const entry of entries) {
    assert(
      entry === "plan.json" || entry === "manual.json" || entry === "artifacts",
      `unexpected input bundle entry: ${entry}`,
    );
    const st = lstatSync(path.join(options.sourceDir, entry));
    assert(!st.isSymbolicLink(), "input bundle must not contain symlinks");
  }
  assert(
    entries.includes("plan.json") && entries.includes("manual.json"),
    "input bundle requires plan.json and manual.json",
  );
  const planFile = path.join(options.sourceDir, "plan.json");
  const manualFile = path.join(options.sourceDir, "manual.json");
  assert(
    lstatSync(planFile).isFile() && lstatSync(manualFile).isFile(),
    "plan.json and manual.json must be regular files",
  );
  const planBytes = readFileSync(planFile);
  assertNonSecretBytes(planBytes, "plan.json");
  const planSha256 = hash(planBytes);
  assert.equal(
    planSha256,
    options.expectedPlanSha256,
    "fixture plan digest mismatch",
  );
  const plan = JSON.parse(planBytes.toString("utf8")) as Plan;
  assert(
    plan &&
      typeof plan === "object" &&
      !Array.isArray(plan) &&
      Object.keys(plan).sort().join(",") ===
        "approvalRef,expiresAt,recipes,runtimeSha,sandboxOnly",
    "unexpected plan fields",
  );
  const inventory = options.inventory ?? inventoryAt(options.runtimeSha);
  const applicability =
    options.applicability ??
    reviewedApplicability(options.harnessSha, inventory);
  validatePlan(plan, inventory);

  const manualBytes = readFileSync(manualFile);
  assertNonSecretBytes(manualBytes, "manual.json");
  const manualSha256 = hash(manualBytes);
  const manual = JSON.parse(manualBytes.toString("utf8")) as ManualEvidence[];
  const artifacts = entries.includes("artifacts")
    ? collectInputArtifacts(path.join(options.sourceDir, "artifacts"))
    : new Map<string, Buffer>();
  const referenced = validateInputManual(
    manual,
    inventory,
    { harnessSha: options.harnessSha, planHash: planSha256 },
    (file) => {
      const bytes = artifacts.get(file);
      assert(bytes, "manual artifact missing/corrupt");
      return bytes;
    },
    applicability,
  );
  for (const file of artifacts.keys()) {
    assert(referenced.has(file), `unreferenced input artifact: ${file}`);
  }

  rmSync(options.bundleDir, { recursive: true, force: true });
  mkdirSync(path.join(options.bundleDir, "artifacts"), { recursive: true });
  writeFileSync(path.join(options.bundleDir, "plan.json"), planBytes, {
    mode: 0o600,
  });
  writeFileSync(path.join(options.bundleDir, "manual.json"), manualBytes, {
    mode: 0o600,
  });
  for (const [rel, bytes] of artifacts.entries()) {
    const destination = path.join(options.bundleDir, "artifacts", rel);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes, { mode: 0o600 });
  }
  assert.equal(
    hash(readFileSync(path.join(options.bundleDir, "plan.json"))),
    planSha256,
    "packaged plan.json digest mismatch",
  );
  assert.equal(
    hash(readFileSync(path.join(options.bundleDir, "manual.json"))),
    manualSha256,
    "packaged manual.json digest mismatch",
  );
  for (const [rel, bytes] of artifacts.entries()) {
    assert.equal(
      hash(readFileSync(path.join(options.bundleDir, "artifacts", rel))),
      hash(bytes),
      "packaged artifact digest mismatch",
    );
  }

  const allCases = cases(inventory);
  const applicableCases = allCases.filter(
    (c) => !applicability.some((rule) => rule.key === recipeKey(c)),
  );
  const applicableRecipeKeys = [...new Set(applicableCases.map(recipeKey))];
  const missingRecipes = applicableRecipeKeys.filter(
    (key) => !plan.recipes[key],
  );
  const completeManualCases = manual.filter(
    (m) =>
      m.checks.length === manualChecks.length &&
      m.checks.every((check) => check.status === "passed"),
  ).length;

  return {
    status: "packaged-input-only" as const,
    artifactName: "global-ux-input" as const,
    bundleRunId: options.runId ?? process.env.GITHUB_RUN_ID ?? "local",
    harnessSha: options.harnessSha,
    runtimeSha: inventory.runtimeSha,
    planSha256,
    planBytes: planBytes.length,
    manualSha256,
    manualBytes: manualBytes.length,
    artifacts: [...artifacts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, bytes]) => ({
        path: file,
        bytes: bytes.length,
        sha256: hash(bytes),
      })),
    totalCases: allCases.length,
    applicableCases: applicableCases.length,
    configuredRecipes: Object.keys(plan.recipes).length,
    missingRecipeCount: missingRecipes.length,
    manualEvidenceRows: manual.length,
    completeManualCases,
    missingManualCases: applicableCases.length - completeManualCases,
    liveAcceptance: "not-run" as const,
  };
}

function packageCli() {
  const harnessSha = required("HARNESS_SHA");
  const runtimeSha = required("RUNTIME_SHA");
  const expectedPlanSha256 = required("PLAN_SHA256");
  assert(
    fullSha(harnessSha) && fullSha(runtimeSha),
    "full immutable SHAs required",
  );
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    harnessSha,
    "checkout mismatch",
  );
  const inputDir = safeWorkspaceSubpath(
    process.env.GLOBAL_UX_INPUT_SOURCE?.trim() ||
      "tests/e2e/system-remediation/sr-live-global-ux-20261007/input",
    "input directory",
  );
  const bundleDir = safeWorkspaceSubpath(
    process.env.GLOBAL_UX_INPUT_BUNDLE?.trim() ||
      ".local/global-ux-input-bundle",
    "bundle directory",
  );
  const inputRef = process.env.GLOBAL_UX_INPUT_REF?.trim();
  const stagingDir = ".local/global-ux-input-staging";
  try {
    let sourceDir = inputDir;
    if (inputRef && inputRef !== harnessSha) {
      materializeGitInput(inputRef, inputDir, stagingDir);
      sourceDir = stagingDir;
    } else if (inputRef === harnessSha && !existsSync(inputDir)) {
      materializeGitInput(inputRef, inputDir, stagingDir);
      sourceDir = stagingDir;
    }
    const receipt = packageInput({
      sourceDir,
      bundleDir,
      harnessSha,
      runtimeSha,
      expectedPlanSha256,
    });
    writeJson(`${output}/input-package.json`, receipt);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

// Import-safe for repository unit checks; only the explicit CLI entry mutates artifacts.
if (process.argv[1]?.endsWith("/runner.ts")) {
  void (async () => {
    if (process.argv[2] === "prepare") await prepare();
    else if (process.argv[2] === "gate") finish();
    else if (process.argv[2] === "inventory")
      writeJson(
        `${output}/inventory.json`,
        inventoryAt(required("RUNTIME_SHA")),
      );
    else if (process.argv[2] === "scaffold") {
      const inventory = inventoryAt(required("RUNTIME_SHA"));
      writeJson(`${output}/inventory.json`, inventory);
      writeJson(`${output}/plan.draft.json`, scaffoldPlan(inventory));
      writeJson(`${output}/recipe-obligations.json`, [
        ...new Set(cases(inventory).map(recipeKey)),
      ]);
    } else if (
      process.argv[2] === "package" ||
      process.argv[2] === "package-input"
    )
      packageCli();
    else
      throw new Error(
        "expected prepare, gate, inventory, scaffold or package-input",
      );
  })().catch((error: unknown) => {
    // Raw exceptions from navigation/gcloud may contain URLs, credentials or PII.
    writeJson(`${output}/failure-${process.argv[2]}.json`, {
      status: "blocked",
      phase: process.argv[2],
      reason:
        error instanceof AssertionError
          ? error.message.split("\n")[0]
          : "Required input/source/cloud readback unavailable; inspect protected inputs. Raw errors suppressed to protect credentials.",
    });
    process.exitCode = 1;
  });
}
