import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  IAM_ACTOR_POLICY_DEFINITIONS,
  IAM_AGENCY_ROLE_POLICY_DEFINITIONS,
  getIamActorScopePreset,
  getIamScopeDefinition,
  isKnownIamScope,
} from "@drts/contracts";
import { resolveRouteAuthPolicy } from "../../apps/api/src/common/auth/auth.policy";

const ROOT_DIR = path.resolve(__dirname, "../../apps/api/src");

const HTTP_DECORATORS = new Map<string, string>([
  ["Get", "GET"],
  ["Post", "POST"],
  ["Put", "PUT"],
  ["Patch", "PATCH"],
  ["Delete", "DELETE"],
  ["Head", "HEAD"],
  ["Options", "OPTIONS"],
  ["Sse", "GET"],
]);

export interface DiscoveredRoute {
  file: string;
  controller: string;
  methodName: string;
  httpMethod: string;
  routePath: string;
  routeLabel: string;
  effectiveOpen: boolean;
  delegatesVoiceBearer: boolean;
  takesVoiceCapabilityHeader: boolean;
  effectiveRealms: string[];
  effectiveScopes: string[];
  hasCentralPolicy: boolean;
  isClassified: boolean;
}

export interface InventoryResult {
  controllersDiscovered: string[];
  routesDiscovered: DiscoveredRoute[];
  uncoveredRoutes: DiscoveredRoute[];
  unknownScopes: Array<{
    file: string;
    controller: string;
    methodName: string;
    scope: string;
    routePath: string;
  }>;
  realmMismatches: Array<{
    file: string;
    controller: string;
    methodName: string;
    scope: string;
    realm: string;
    allowedRealms: readonly string[];
    routePath: string;
  }>;
}

function getDecorators(node: ts.Node): readonly ts.Decorator[] {
  if (ts.canHaveDecorators(node)) {
    return ts.getDecorators(node) ?? [];
  }
  return [];
}

function getDecoratorName(decorator: ts.Decorator): string {
  const expression = decorator.expression;
  return ts.isCallExpression(expression)
    ? expression.expression.getText()
    : expression.getText();
}

function getStringDecoratorArg(decorator: ts.Decorator): string {
  const expression = decorator.expression;
  if (!ts.isCallExpression(expression) || expression.arguments.length === 0) {
    return "";
  }
  const argument = expression.arguments[0];
  if (
    argument &&
    (ts.isStringLiteral(argument) ||
      ts.isNoSubstitutionTemplateLiteral(argument))
  ) {
    return argument.text;
  }
  if (argument && ts.isObjectLiteralExpression(argument)) {
    for (const prop of argument.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        prop.name.getText() === "path" &&
        (ts.isStringLiteral(prop.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(prop.initializer))
      ) {
        return prop.initializer.text;
      }
    }
  }
  return "";
}

function getArrayDecoratorArgs(decorator: ts.Decorator): string[] {
  const expression = decorator.expression;
  if (!ts.isCallExpression(expression)) {
    return [];
  }
  const args: string[] = [];
  for (const argument of expression.arguments) {
    if (
      ts.isStringLiteral(argument) ||
      ts.isNoSubstitutionTemplateLiteral(argument)
    ) {
      args.push(argument.text);
    } else if (ts.isArrayLiteralExpression(argument)) {
      for (const element of argument.elements) {
        if (
          ts.isStringLiteral(element) ||
          ts.isNoSubstitutionTemplateLiteral(element)
        ) {
          args.push(element.text);
        }
      }
    }
  }
  return args;
}

function normalizeRoutePath(
  controllerPath: string,
  methodPath: string,
): string {
  const joined = [controllerPath, methodPath]
    .filter((segment) => segment && segment !== "/")
    .join("/");
  return `/${joined.replace(/^\/+|\/+$/g, "").replace(/\/+/g, "/")}`;
}

export function discoverControllersRecursively(dir: string): string[] {
  const results: string[] = [];

  function walk(currentDir: string) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".controller.ts")) {
        results.push(fullPath);
      }
    }
  }

  walk(dir);
  return results.sort();
}

export function analyzeSourceFile(
  sourceFile: ts.SourceFile,
  relativePath: string,
): {
  routes: DiscoveredRoute[];
  unknownScopes: InventoryResult["unknownScopes"];
  realmMismatches: InventoryResult["realmMismatches"];
} {
  const routes: DiscoveredRoute[] = [];
  const unknownScopes: InventoryResult["unknownScopes"] = [];
  const realmMismatches: InventoryResult["realmMismatches"] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isClassDeclaration(statement)) {
      continue;
    }

    const controllerDecorator = getDecorators(statement).find(
      (decorator) => getDecoratorName(decorator) === "Controller",
    );
    if (!controllerDecorator) {
      continue;
    }

    const controllerName = statement.name
      ? statement.name.getText(sourceFile)
      : "AnonymousController";
    const controllerPath = getStringDecoratorArg(controllerDecorator);

    const classRealmsDec = getDecorators(statement).find(
      (d) => getDecoratorName(d) === "RequireRealms",
    );
    const classScopesDec = getDecorators(statement).find(
      (d) => getDecoratorName(d) === "RequireScopes",
    );
    const classOpenDec = getDecorators(statement).find(
      (d) => getDecoratorName(d) === "OpenRoute",
    );

    const classRealms = classRealmsDec
      ? getArrayDecoratorArgs(classRealmsDec)
      : [];
    const classScopes = classScopesDec
      ? getArrayDecoratorArgs(classScopesDec)
      : [];
    const isClassOpen = Boolean(classOpenDec);

    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member)) {
        continue;
      }

      const routeDecorator = getDecorators(member).find((decorator) =>
        HTTP_DECORATORS.has(getDecoratorName(decorator)),
      );
      if (!routeDecorator) {
        continue;
      }

      const decoratorName = getDecoratorName(routeDecorator);
      const httpMethod = HTTP_DECORATORS.get(decoratorName);
      if (!httpMethod) {
        continue;
      }

      const methodName = member.name.getText(sourceFile);
      const methodRealmsDec = getDecorators(member).find(
        (d) => getDecoratorName(d) === "RequireRealms",
      );
      const methodScopesDec = getDecorators(member).find(
        (d) => getDecoratorName(d) === "RequireScopes",
      );
      const methodOpenDec = getDecorators(member).find(
        (d) => getDecoratorName(d) === "OpenRoute",
      );

      const methodRealms = methodRealmsDec
        ? getArrayDecoratorArgs(methodRealmsDec)
        : [];
      const methodScopes = methodScopesDec
        ? getArrayDecoratorArgs(methodScopesDec)
        : [];
      const isMethodOpen = Boolean(methodOpenDec);

      const effectiveRealms =
        methodRealms.length > 0 ? methodRealms : classRealms;
      const effectiveScopes =
        methodScopes.length > 0 ? methodScopes : classScopes;
      const effectiveOpen = isMethodOpen || isClassOpen;

      const delegatesVoiceBearer = getDecorators(member).some(
        (d) => getDecoratorName(d) === "VoiceCapabilityRoute",
      );
      const takesVoiceCapabilityHeader = member.parameters.some((parameter) =>
        getDecorators(parameter).some(
          (d) =>
            getDecoratorName(d) === "Headers" &&
            getStringDecoratorArg(d) === "x-drts-voice-capability",
        ),
      );

      // Nest registers each alias independently. An array is not the controller root.
      const paths = getArrayDecoratorArgs(routeDecorator);
      if (!paths.length) paths.push(getStringDecoratorArg(routeDecorator));
      for (const methodPath of paths) {
        const routePath = normalizeRoutePath(controllerPath, methodPath);
        const routeLabel = `${relativePath} :: ${controllerName}#${methodName} :: ${httpMethod} ${routePath}`;
        const centralPolicy = resolveRouteAuthPolicy(httpMethod, routePath);

        const isClassified =
          effectiveOpen ||
          effectiveRealms.length > 0 ||
          effectiveScopes.length > 0 ||
          Boolean(centralPolicy);

        routes.push({
          file: relativePath,
          controller: controllerName,
          methodName,
          httpMethod,
          routePath,
          routeLabel,
          effectiveOpen,
          delegatesVoiceBearer,
          takesVoiceCapabilityHeader,
          effectiveRealms,
          effectiveScopes,
          hasCentralPolicy: Boolean(centralPolicy),
          isClassified,
        });

        // Scope validation against IAM catalogue
        const declaredScopes = [...new Set([...classScopes, ...methodScopes])];
        for (const scope of declaredScopes) {
          if (!isKnownIamScope(scope)) {
            unknownScopes.push({
              file: relativePath,
              controller: controllerName,
              methodName,
              scope,
              routePath,
            });
          }
        }

        // Realm compatibility against IAM catalogue scope definitions
        for (const scope of declaredScopes) {
          const scopeDef = getIamScopeDefinition(scope);
          if (scopeDef) {
            for (const realm of effectiveRealms) {
              if (!scopeDef.allowedRealms.includes(realm as never)) {
                realmMismatches.push({
                  file: relativePath,
                  controller: controllerName,
                  methodName,
                  scope,
                  realm,
                  allowedRealms: scopeDef.allowedRealms,
                  routePath,
                });
              }
            }
          }
        }
      }
    }
  }

  return { routes, unknownScopes, realmMismatches };
}

export function runDynamicRouteInventory(
  rootDir: string = ROOT_DIR,
): InventoryResult {
  const controllerFiles = discoverControllersRecursively(rootDir);
  const routesDiscovered: DiscoveredRoute[] = [];
  const uncoveredRoutes: DiscoveredRoute[] = [];
  const unknownScopes: InventoryResult["unknownScopes"] = [];
  const realmMismatches: InventoryResult["realmMismatches"] = [];

  for (const filePath of controllerFiles) {
    const relativePath = path.relative(rootDir, filePath);
    const sourceText = readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(
      filePath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const result = analyzeSourceFile(sourceFile, relativePath);
    for (const route of result.routes) {
      routesDiscovered.push(route);
      if (!route.isClassified) {
        uncoveredRoutes.push(route);
      }
    }
    unknownScopes.push(...result.unknownScopes);
    realmMismatches.push(...result.realmMismatches);
  }

  return {
    controllersDiscovered: controllerFiles.map((f) =>
      path.relative(rootDir, f),
    ),
    routesDiscovered,
    uncoveredRoutes,
    unknownScopes,
    realmMismatches,
  };
}

/**
 * Known pre-existing scope defects discovered in controllers outside the 4 Wave A route groups:
 * - modules/assistant/assistant.controller.ts (assistant:write)
 * - modules/auth/break-glass.controller.ts (identity:break-glass:request/approve/activate)
 *
 * Per SD §6 and runbook execution prompt, verification tasks do not author de novo
 * authorization catalog decisions or change policies to make tests pass; these defects
 * are explicitly isolated and tracked here until their owning feature tasks land reviewed
 * catalog definitions and grants.
 *
 * Retired: multi_taxi_records:read/export now carry catalog definitions and
 * system/platform_admin grants (IAM_SCOPE_DEFINITIONS,
 * IAM_ACTOR_POLICY_DEFINITIONS). An allowlisted scope is unreachable in
 * production, not merely untested: every caller of the P5 operational-record
 * routes was denied by the bootstrap guard because no actor preset could hold
 * the scope. Entries here must stay paired with an owning task, and an entry
 * whose scope backs a shipped UI surface is a live outage, not a deferred one.
 *
 * Retired (FIX-IAM-UNGRANTABLE-002): assistant:write and identity:break-glass:*
 * now carry catalog definitions and appropriate grants across system,
 * platform_admin, and ops_user. The allowlist is now completely retired (empty).
 */
export const KNOWN_PRE_EXISTING_SCOPE_DEFECTS: ReadonlySet<string> = new Set(
  [],
);

/**
 * /callcenter/voice inventory, before (e7c5cccdd) → after. CC means
 * callcenter:read on GET or callcenter:write on POST. Issue means
 * voice:capability:issue. Replay refers to Google's one-use assertion ledger.
 *
 * Profile    | Before (effective realms, scopes, bearer, replay) → After
 * workload   | system+ops, CC+Issue, IAM only, strict → system, Issue, IAM or registered Google, cached Google allowed
 * dual       | workload transition above, plus x-drts-voice-capability (session_execute, same principal) on both sides
 * management | system+ops+platform, CC, IAM, strict → unchanged (Google fallback unavailable)
 * capability | no IAM realms/scopes, IAM precheck rejected voice bearer → no IAM identity, dedicated verifier only. No Google replay exception.
 *
 * Capability routes require session_execute except tool-specific scopes,
 * current receipt (order_read_bound), confirmation receipt (either scope)
 * and evidence (also accepts a sealed voice-command proof for its manifest).
 */
const VOICE_ROUTES: Record<
  string,
  "workload" | "dual" | "management" | "capability"
> = {
  "GET metrics/cohort": "management",
  "GET usage/records": "management",
  "GET usage/rate-cards": "management",
  "POST usage/reconcile": "management",
  "POST work-items/:workId/repair": "management",
  "GET sessions/:sessionId/contacts": "management",
  "POST sessions/:sessionId/contacts": "management",
  "POST sessions/:sessionId/handoffs/:handoffId/return-to-ai": "management",

  "POST capabilities": "workload",
  "POST pbx/admissions": "workload",
  "POST pbx/call-authority/verify": "workload",
  "POST pbx-carrier-recovery": "workload",
  "GET sessions/:sessionId": "workload",
  "GET sessions/:sessionId/recording-events": "workload",
  "POST sessions/:sessionId/recording-events": "workload",

  "POST sessions/:sessionId/pbx-carrier-recovery": "dual",
  "POST sessions/:sessionId/pbx-handoff-recovery": "dual",
  "POST sessions/:sessionId/pbx-handoff-reservation": "dual",
  "POST sessions/:sessionId/pbx-handoff-carrier-close": "dual",
  "POST sessions/:sessionId/pbx-recorded-disclosure": "dual",
  "POST sessions/:sessionId/pbx-booking-readback-evidence": "dual",
  "POST sessions/:sessionId/pbx-booking-confirmations": "dual",
  "POST sessions/:sessionId/pbx-booking-commands": "dual",
  "POST sessions/:sessionId/pbx-recording-events": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-owner/verify": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-dial-origin": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-completion-prepare": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-completion": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-dial-failure": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-drop": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-drop-receipt": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-callback-offer": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-callback-consent": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-takeover": "dual",
  "POST sessions/:sessionId/handoffs/:handoffId/pbx-media-ack": "dual",

  "POST sessions/:sessionId/recording-checkpoints": "capability",
  "POST sessions/:sessionId/input-resolutions": "capability",
  "POST sessions/:sessionId/events": "capability",
  "POST recording-confirmation-evidence/query": "capability",
  "GET sessions/:sessionId/pbx-booking-receipt": "capability",
  "GET sessions/:sessionId/pbx-booking-receipts/:confirmationId": "capability",
  "POST sessions/:sessionId/tool-executions": "capability",
  "POST sessions/:sessionId/confirmations/:confirmationId/readback-completed":
    "capability",
  "POST sessions/:sessionId/dialogue-snapshot": "capability",
  "POST sessions/:sessionId/dialogue-snapshot/resolve": "capability",
  "GET sessions/:sessionId/dialogue-snapshot": "capability",
};

describe("IAM dynamic route inventory and catalogue verification", () => {
  it("binds every voice path and alias to its exact credential boundary", () => {
    const { routesDiscovered } = runDynamicRouteInventory();
    const prefix = "/callcenter/voice/";
    const discovered: string[] = [];
    for (const route of routesDiscovered) {
      const { httpMethod, routePath, routeLabel } = route;
      const policy = resolveRouteAuthPolicy(httpMethod, routePath);
      if (!routePath.startsWith(prefix)) {
        if (
          route.delegatesVoiceBearer ||
          policy?.routeKey === "callcenter:voice:workload"
        )
          throw new Error("Unexpected voice authority on " + routeLabel);
        continue;
      }
      const key = httpMethod + " " + routePath.slice(prefix.length);
      discovered.push(key);
      const profile = VOICE_ROUTES[key];
      const workload = profile === "workload" || profile === "dual";
      const capability = profile === "capability";
      expect(route, routeLabel).toMatchObject({
        controller: "VoiceBookingController",
        effectiveOpen: capability,
        delegatesVoiceBearer: capability,
        takesVoiceCapabilityHeader: profile === "dual",
        effectiveRealms: workload
          ? ["system"]
          : capability
            ? []
            : ["ops", "platform"],
        effectiveScopes: workload ? ["voice:capability:issue"] : [],
      });
      expect(policy, routeLabel).toMatchObject(
        workload
          ? {
              routeKey: "callcenter:voice:workload",
              allowedRealms: ["system"],
              requiredScopes: ["voice:capability:issue"],
            }
          : {
              routeKey: "callcenter:" + httpMethod,
              allowedRealms: ["system", "ops"],
              requiredScopes: [
                httpMethod === "GET" ? "callcenter:read" : "callcenter:write",
              ],
            },
      );
    }
    expect(discovered.sort()).toEqual(Object.keys(VOICE_ROUTES).sort());
  });

  it.each([
    ["GET", "pbx/admissions"],
    ["DELETE", "sessions/s/recording-events"],
    ["POST", "sessions/s/handoffs/h/pbx-future"],
    ["POST", "sessions/s/handoffs/h/pbx-drop/extra"],
    ["POST", "pbx/admissions/extra"],
    ["POST", "sessions/s/contacts"],
  ])("does not give workload authority to %s %s", (method, path) => {
    expect(
      resolveRouteAuthPolicy(method, "/api/callcenter/voice/" + path),
    ).toMatchObject({
      routeKey: "callcenter:" + method,
      allowedRealms: ["system", "ops"],
      requiredScopes: [
        method === "GET" ? "callcenter:read" : "callcenter:write",
      ],
    });
  });

  it("discovers every controller recursively without an allowlist", () => {
    const result = runDynamicRouteInventory();

    expect(result.controllersDiscovered.length).toBeGreaterThanOrEqual(56);
    expect(result.routesDiscovered.length).toBeGreaterThan(150);
  });

  it("reports zero unclassified routes across all discovered controllers", () => {
    const result = runDynamicRouteInventory();

    expect(result.uncoveredRoutes).toEqual([]);
  });

  it("validates that all declared scopes exist in the IAM catalogue", () => {
    const result = runDynamicRouteInventory();

    const unexpectedUnknownScopes = result.unknownScopes.filter(
      (item) => !KNOWN_PRE_EXISTING_SCOPE_DEFECTS.has(item.scope),
    );
    expect(unexpectedUnknownScopes).toEqual([]);

    // Zero pre-existing unknown scope defects remain across all discovered controllers
    expect(result.unknownScopes).toHaveLength(0);
  });

  it("validates that every declared route scope is grantable to some actor", () => {
    const result = runDynamicRouteInventory();

    // BUREAU-R13: agency_exporter's export scope is granted only through an
    // explicit agency role binding (the agency_user actor ceiling is the
    // least-privileged viewer role), so agency role policies count as grants.
    const grantableScopes = new Set([
      ...IAM_ACTOR_POLICY_DEFINITIONS.flatMap(
        (definition) => definition.scopes,
      ),
      ...IAM_AGENCY_ROLE_POLICY_DEFINITIONS.flatMap(
        (definition) => definition.scopes,
      ),
    ]);

    // A scope that exists in the catalogue but sits in no actor preset is
    // unreachable: the bootstrap guard denies every caller, so the surface
    // behind it is dead in production while every catalogue test still passes.
    // multi_taxi_records:read shipped that way and 403'd the P5 records console
    // for all accounts, platform_admin included.
    const ungrantableScopes = result.routesDiscovered
      .flatMap((route) =>
        route.effectiveScopes.map((scope) => ({
          scope,
          routePath: route.routePath,
          controller: route.controller,
        })),
      )
      .filter(
        (item) =>
          !KNOWN_PRE_EXISTING_SCOPE_DEFECTS.has(item.scope) &&
          !grantableScopes.has(item.scope),
      );

    expect(ungrantableScopes).toEqual([]);
  });

  it("keeps the uncontrolled multi-taxi trip-records export route retired", () => {
    const result = runDynamicRouteInventory();

    // Granting multi_taxi_records:export made this scope reachable for the
    // first time. A raw `GET .../multi-taxi-trip-records/export` handler
    // returned masked export rows directly, with no purpose capture, no
    // step-up freshness check, and no actor-bound export audit entry -- unlike
    // the export-jobs preview/create/download flow, which ReportingFilingService
    // enforces those controls for. That handler was retired rather than exposed;
    // this guards against it (or an equivalent shortcut) reappearing.
    const uncontrolledExportRoutes = result.routesDiscovered.filter(
      (route) =>
        route.routePath === "/platform-admin/multi-taxi-trip-records/export",
    );

    expect(uncontrolledExportRoutes).toEqual([]);
  });

  it("classifies every BUREAU-R13 agency route with an explicit agency or platform boundary", () => {
    const result = runDynamicRouteInventory();
    const agencyPortalRoutes = result.routesDiscovered.filter(
      (route) => route.controller === "AgencyPortalController",
    );
    expect(
      agencyPortalRoutes
        .map((route) => `${route.httpMethod} ${route.routePath}`)
        .sort(),
    ).toEqual(
      [
        "GET /agency/qualifications/drivers",
        "GET /agency/qualifications/vehicles",
        "GET /agency/reports/complaint-monthly-statistics",
        "GET /agency/reports/daily-dispatch-records",
        "GET /agency/reports/monthly-operations-summaries",
        "GET /agency/reports/operations-summary",
        "GET /agency/trip-records",
        "GET /agency/trip-records/:recordId",
        "GET /agency/trip-records/export-jobs/:jobId",
        "GET /agency/trip-records/export-jobs/:jobId/download",
        "POST /agency/trip-records/export-jobs",
        "POST /agency/trip-records/export-jobs/preview",
      ].sort(),
    );
    for (const route of agencyPortalRoutes) {
      expect(route.effectiveRealms).toEqual(["agency"]);
      expect(route.effectiveScopes).toHaveLength(1);
      expect(route.effectiveScopes[0]).toMatch(/^agency:/);
      const policy = resolveRouteAuthPolicy(route.httpMethod, route.routePath);
      expect(policy?.allowedRealms).toEqual(["system", "agency"]);
      expect(policy?.requiredScopes).toEqual(route.effectiveScopes);
    }

    const platformAgencyRoutes = result.routesDiscovered.filter(
      (route) => route.controller === "PlatformAdminAgenciesController",
    );
    expect(platformAgencyRoutes.length).toBeGreaterThanOrEqual(10);
    for (const route of platformAgencyRoutes) {
      expect(route.effectiveRealms).toEqual(["platform"]);
      const policy = resolveRouteAuthPolicy(route.httpMethod, route.routePath);
      expect(policy?.allowedRealms).toEqual(["system", "platform"]);
      expect(policy?.allowedRealms).not.toContain("agency");
    }

    // Agency OIDC entry points are public OpenRoutes, like tenant/partner.
    const agencyAuthRoutes = result.routesDiscovered.filter((route) =>
      route.routePath.startsWith("/auth/agency/"),
    );
    expect(agencyAuthRoutes.map((route) => route.routePath).sort()).toEqual([
      "/auth/agency/callback-session",
      "/auth/agency/invitation-login",
    ]);
    for (const route of agencyAuthRoutes) {
      expect(route.effectiveOpen).toBe(true);
    }
  });

  it("validates that all declared realms are compatible with the scope catalogue", () => {
    const result = runDynamicRouteInventory();

    expect(result.realmMismatches).toEqual([]);
  });

  it("fails with file, controller, method, and route details when an unclassified route is present", () => {
    const syntheticSource = `
      import { Controller, Get } from "@nestjs/common";
      @Controller("test-unclassified")
      export class TestUnclassifiedController {
        @Get("unprotected-endpoint")
        unprotectedMethod() {
          return { ok: true };
        }
      }
    `;

    const sourceFile = ts.createSourceFile(
      "test.controller.ts",
      syntheticSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const result = analyzeSourceFile(sourceFile, "test.controller.ts");
    const unclassified = result.routes.filter((r) => !r.isClassified);

    expect(unclassified.length).toBe(1);
    expect(unclassified[0]).toMatchObject({
      file: "test.controller.ts",
      controller: "TestUnclassifiedController",
      methodName: "unprotectedMethod",
      httpMethod: "GET",
      routePath: "/test-unclassified/unprotected-endpoint",
      isClassified: false,
    });
  });

  it("fails with scope details when an unknown scope is declared", () => {
    const syntheticSource = `
      import { Controller, Get } from "@nestjs/common";
      import { RequireRealms, RequireScopes } from "../../common/auth";
      @Controller("test-unknown-scope")
      export class TestUnknownScopeController {
        @Get("bad-scope")
        @RequireRealms("platform")
        @RequireScopes("nonexistent:unknown:scope")
        badScopeMethod() {
          return { ok: true };
        }
      }
    `;

    const sourceFile = ts.createSourceFile(
      "bad-scope.controller.ts",
      syntheticSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const result = analyzeSourceFile(sourceFile, "bad-scope.controller.ts");

    expect(result.unknownScopes.length).toBe(1);
    expect(result.unknownScopes[0]).toMatchObject({
      file: "bad-scope.controller.ts",
      controller: "TestUnknownScopeController",
      methodName: "badScopeMethod",
      scope: "nonexistent:unknown:scope",
      routePath: "/test-unknown-scope/bad-scope",
    });
  });

  it("fails with realm mismatch details when an incompatible realm is declared for a scope", () => {
    const syntheticSource = `
      import { Controller, Get } from "@nestjs/common";
      import { RequireRealms, RequireScopes } from "../../common/auth";
      @Controller("test-realm-mismatch")
      export class TestRealmMismatchController {
        @Get("bad-realm")
        @RequireRealms("driver")
        @RequireScopes("foundation:read")
        badRealmMethod() {
          return { ok: true };
        }
      }
    `;

    const sourceFile = ts.createSourceFile(
      "bad-realm.controller.ts",
      syntheticSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const result = analyzeSourceFile(sourceFile, "bad-realm.controller.ts");

    expect(result.realmMismatches.length).toBe(1);
    expect(result.realmMismatches[0]).toMatchObject({
      file: "bad-realm.controller.ts",
      controller: "TestRealmMismatchController",
      methodName: "badRealmMethod",
      scope: "foundation:read",
      realm: "driver",
      routePath: "/test-realm-mismatch/bad-realm",
    });
  });

  it("ensures retired scopes assistant:write and identity:break-glass:* are catalogued and grantable to UI callers", () => {
    // 1. assistant:write
    const assistantScope = getIamScopeDefinition("assistant:write");
    expect(assistantScope).not.toBeNull();
    expect(assistantScope?.allowedRealms).toEqual(
      expect.arrayContaining(["system", "platform", "ops", "tenant"]),
    );
    // Principle of least privilege: only ops_user (the UI widget caller) and system hold assistant:write; platform_admin does not.
    expect(getIamActorScopePreset("platform_admin")).not.toContain(
      "assistant:write",
    );
    expect(getIamActorScopePreset("ops_user")).toContain("assistant:write");
    expect(getIamActorScopePreset("system")).toContain("assistant:write");

    // 2. identity:break-glass:*
    const breakGlassScopes = [
      "identity:break-glass:request",
      "identity:break-glass:approve",
      "identity:break-glass:activate",
    ];
    for (const scope of breakGlassScopes) {
      const scopeDef = getIamScopeDefinition(scope);
      expect(scopeDef).not.toBeNull();
      expect(scopeDef?.allowedRealms).toEqual(
        expect.arrayContaining(["system", "platform", "ops"]),
      );
      expect(getIamActorScopePreset("platform_admin")).toContain(scope);
      expect(getIamActorScopePreset("system")).toContain(scope);
    }

    // Principle of least privilege: ops_user must NOT hold emergency approve or activate
    expect(getIamActorScopePreset("ops_user")).not.toContain(
      "identity:break-glass:approve",
    );
    expect(getIamActorScopePreset("ops_user")).not.toContain(
      "identity:break-glass:activate",
    );

    // 3. Controller route discovery verification
    const result = runDynamicRouteInventory();
    const assistantRoutes = result.routesDiscovered.filter(
      (r) => r.controller === "AssistantController",
    );
    expect(assistantRoutes.length).toBe(5);
    for (const route of assistantRoutes) {
      expect(route.effectiveScopes).toContain("assistant:write");
    }

    const breakGlassRoutes = result.routesDiscovered.filter(
      (r) => r.controller === "BreakGlassController",
    );
    expect(breakGlassRoutes.length).toBe(6);

    // 4. New read-only routes (UI17-IAM-BREAK-GLASS-READ-CONTRACT-20260925):
    // additive GET routes carry no route-specific scope decorator (read
    // authorization is enforced in BreakGlassService, not the route policy),
    // but still inherit the controller's platform/ops realm restriction and
    // remain classified.
    const breakGlassGetRoutes = breakGlassRoutes.filter(
      (r) => r.httpMethod === "GET",
    );
    expect(breakGlassGetRoutes.length).toBe(2);
    for (const route of breakGlassGetRoutes) {
      expect(route.isClassified).toBe(true);
      expect(route.effectiveScopes).toEqual([]);
      expect(route.effectiveRealms).toEqual(
        expect.arrayContaining(["platform", "ops"]),
      );
    }
  });
});
