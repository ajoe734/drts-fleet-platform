import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import ts from "typescript";
import type { Inventory, Locale, Surface } from "./model";

export const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export const fullSha = (value: string) => /^[0-9a-f]{40}$/.test(value);
const git = (...args: string[]) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  }).trim();
export const sourceAt = (sha: string, file: string) =>
  git("show", `${sha}:${file}`);

export type TranslationSource =
  | {
      app: string;
      kind: "dictionary";
      source: string;
      locales: readonly Locale[];
      keys: string[];
    }
  | {
      app: string;
      kind: "inline-locale";
      source: string;
      locales: readonly Locale[];
      keys: string[];
      unsupportedLocaleReason: string;
    }
  | {
      app: string;
      kind: "unsupported";
      source: string;
      locales: readonly [];
      keys: string[];
      reason: string;
    };

export function translationSourceAt(
  runtimeSha: string,
  app: string,
): TranslationSource {
  if (!fullSha(runtimeSha))
    throw new Error("runtimeSha must be immutable full SHA");
  const dictionaryPath = `apps/${app}/lib/translations.ts`;
  try {
    const dictionary = sourceAt(runtimeSha, dictionaryPath);
    const keys = [
      ...new Set(
        [...dictionary.matchAll(/"([a-zA-Z][\w.-]*\.[\w.-]+)"\s*:/g)].map(
          (m) => m[1]!,
        ),
      ),
    ];
    const hasZh =
      /\b(?:const|let|var)\s+(?:zh|zhTW)\b|["']zh(?:-TW)?["']\s*:/m.test(
        dictionary,
      );
    const hasEn =
      /\b(?:const|let|var)\s+(?:en|enUS)\b|["']en(?:-US)?["']\s*:/m.test(
        dictionary,
      );
    const locales: Locale[] = [
      ...(hasZh ? (["zh-TW"] as const) : []),
      ...(hasEn ? (["en-US"] as const) : []),
    ];
    if (keys.length === 0 || locales.length === 0) {
      return {
        app,
        kind: "unsupported",
        source: dictionaryPath,
        locales: [],
        keys: [],
        reason: "translation-dictionary-empty",
      };
    }
    return {
      app,
      kind: "dictionary",
      source: dictionaryPath,
      locales,
      keys,
    };
  } catch {
    if (app === "agency-portal-web") {
      const layoutPath = "apps/agency-portal-web/app/layout.tsx";
      try {
        const layout = sourceAt(runtimeSha, layoutPath);
        const loginPage = sourceAt(
          runtimeSha,
          "apps/agency-portal-web/app/login/page.tsx",
        );
        if (
          /lang=["'](?:zh-Hant|zh-TW|zh)["']/i.test(layout) &&
          /[\u4e00-\u9fff]/.test(loginPage)
        ) {
          return {
            app,
            kind: "inline-locale",
            source: layoutPath,
            locales: ["zh-TW"],
            keys: [],
            unsupportedLocaleReason: "agency-en-us-translation-source-missing",
          };
        }
      } catch {
        // Fall through to unsupported source adapter reason below.
      }
    }
    if (app === "passenger-app-web") {
      const layoutPath = "apps/passenger-app-web/app/layout.tsx";
      const authTranslationsPath =
        "apps/passenger-app-web/lib/auth/translations.ts";
      try {
        const layout = sourceAt(runtimeSha, layoutPath);
        const authTranslations = sourceAt(runtimeSha, authTranslationsPath);
        const hasZh =
          /\b(?:const|let|var)\s+(?:zh|zhTW)\b|["']zh(?:-TW)?["']\s*:/m.test(
            authTranslations,
          ) && /[\u4e00-\u9fff]/.test(authTranslations);
        const hasEn =
          /\b(?:const|let|var)\s+(?:en|enUS)\b|["']en(?:-US)?["']\s*:/m.test(
            authTranslations,
          );
        if (
          /lang=["'](?:zh-Hant|zh-TW|zh)["']/i.test(layout) &&
          hasZh &&
          !hasEn
        ) {
          return {
            app,
            kind: "inline-locale",
            source: layoutPath,
            locales: ["zh-TW"],
            keys: [],
            unsupportedLocaleReason:
              "passenger-en-us-translation-source-missing",
          };
        }
      } catch {
        // Fall through to unsupported source adapter reason below.
      }
    }
    return {
      app,
      kind: "unsupported",
      source: dictionaryPath,
      locales: [],
      keys: [],
      reason: "translation-source-adapter-missing",
    };
  }
}

export function translationKeysForCase(
  source: TranslationSource | undefined,
  locale: Locale,
): string[] {
  if (!source) {
    throw new Error("translation-source-adapter-missing");
  }
  if (source.kind === "unsupported") {
    throw new Error(source.reason);
  }
  if (!source.locales.includes(locale)) {
    throw new Error(
      source.kind === "inline-locale"
        ? source.unsupportedLocaleReason
        : `translation-locale-${locale.toLowerCase()}-missing`,
    );
  }
  return source.keys;
}
// Parse the immutable requested source, not the catalog exported by this
// checkout: a historical deployment can have a different role inventory.
function tenantRolesAt(runtimeSha: string, policy: string): string[] {
  const source = ts.createSourceFile(
    policy,
    sourceAt(runtimeSha, policy),
    ts.ScriptTarget.Latest,
    true,
  );
  const changed = () =>
    new Error("tenant role source changed; review inventory parser");
  // TypeScript exposes parser diagnostics at runtime, but not in SourceFile's
  // public interface; refuse a recovered/partial AST rather than accepting it.
  if (
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics.length
  )
    throw changed();
  const declarations = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .filter(
      (declaration) =>
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === "IAM_TENANT_ROLE_POLICY_DEFINITIONS",
    );
  if (declarations.length !== 1) throw changed();
  const initializer = declarations[0]!.initializer;
  if (!initializer || !ts.isArrayLiteralExpression(initializer))
    throw changed();
  const roles = initializer.elements.map((element) => {
    if (!ts.isObjectLiteralExpression(element)) throw changed();
    const value = (name: string) => {
      const properties = element.properties.filter(
        (property) =>
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(property.name) &&
          property.name.text === name,
      );
      if (properties.length !== 1) throw changed();
      const property = properties[0] as ts.PropertyAssignment;
      if (!ts.isStringLiteral(property.initializer)) throw changed();
      return property.initializer.text;
    };
    if (value("roleFamily") !== "tenant") throw changed();
    const role = value("roleCode");
    if (!/^[a-z_]+$/.test(role)) throw changed();
    return role;
  });
  if (roles.length < 4 || new Set(roles).size !== roles.length) throw changed();
  return roles;
}

// Partner booking uses the normal ingress identity, not a tenant role or the
// referral embed's recovery-scope reader. Bind its role to this exact method in
// the requested commit, so an unrelated literal cannot mask a changed contract.
function partnerIngressRolesAt(
  runtimeSha: string,
  roleSource: string,
): string[] {
  const source = ts.createSourceFile(
    roleSource,
    sourceAt(runtimeSha, roleSource),
    ts.ScriptTarget.Latest,
    true,
  );
  const changed = () =>
    new Error(
      "partner ingress identity source changed; review inventory parser",
    );
  if (
    (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics.length
  )
    throw changed();
  const classes = source.statements
    .filter(ts.isClassDeclaration)
    .filter((declaration) => declaration.name?.text === "TenantPartnerService");
  if (classes.length !== 1) throw changed();
  const methods = classes[0]!.members
    .filter(ts.isMethodDeclaration)
    .filter(
      (method) =>
        ts.isIdentifier(method.name) &&
        method.name.text === "issuePartnerIngressHandoff",
    );
  const returns = methods[0]?.body?.statements.filter(ts.isReturnStatement);
  if (methods.length !== 1 || returns?.length !== 1) throw changed();
  const result = returns[0]!.expression;
  if (!result || !ts.isObjectLiteralExpression(result)) throw changed();
  const property = (object: ts.ObjectLiteralExpression, name: string) => {
    const matches = object.properties.filter(
      (entry) =>
        ts.isPropertyAssignment(entry) &&
        ts.isIdentifier(entry.name) &&
        entry.name.text === name,
    );
    if (matches.length !== 1) throw changed();
    return (matches[0] as ts.PropertyAssignment).initializer;
  };
  const identity = property(result, "identity");
  if (!ts.isObjectLiteralExpression(identity)) throw changed();
  const actor = property(identity, "actorType");
  const realm = property(identity, "realm");
  const roles = property(identity, "roles");
  if (
    !ts.isStringLiteral(actor) ||
    actor.text !== "referral_passenger" ||
    !ts.isStringLiteral(realm) ||
    realm.text !== "partner" ||
    !ts.isArrayLiteralExpression(roles) ||
    roles.elements.length !== 1
  )
    throw changed();
  const role = roles.elements[0];
  if (!role || !ts.isStringLiteral(role) || role.text !== actor.text)
    throw changed();
  return [role.text];
}

export function inventoryAt(runtimeSha: string): Inventory {
  if (!fullSha(runtimeSha))
    throw new Error("runtimeSha must be immutable full SHA");
  const policy = "packages/contracts/src/iam-policy-catalog.ts";
  const tenantRoles = tenantRolesAt(runtimeSha, policy);
  const passengerSource = "packages/contracts/src/passenger-app.ts";
  const passengerIdentity = sourceAt(runtimeSha, passengerSource);
  const passengerRealm = /^export const PASSENGER_REALM = "([^"]+)";/m.exec(
    passengerIdentity,
  )?.[1];
  const passengerActor =
    /^export const FIRST_PARTY_PASSENGER_ACTOR_TYPE = "([^"]+)";/m.exec(
      passengerIdentity,
    )?.[1];
  if (
    passengerRealm !== "passenger" ||
    passengerActor !== "first_party_passenger"
  )
    throw new Error(
      "passenger identity source changed; review inventory parser",
    );
  const surface = (
    app: string,
    roles: string[],
    roleSource = policy,
  ): Surface => ({
    app,
    roles,
    roleSource,
    service:
      app === "channel-partner-portal-web" ? `drts-${app}` : `drts-dev-${app}`,
  });
  const workflow = sourceAt(runtimeSha, ".github/workflows/deploy-dev.yml");
  const deployed = [
    ...workflow.matchAll(/assert_exact_active_service ([a-z-]+) /g),
  ]
    .map((m) => m[1]!)
    .filter((app) => app !== "api")
    .sort();
  const partnerBookingActive = deployed.includes("partner-booking-web");
  const partnerRoleSource =
    "apps/api/src/modules/tenant-partner/tenant-partner.service.ts";
  const surfaces = [
    surface("tenant-console-web", tenantRoles),
    surface("enterprise-dispatch-web", tenantRoles),
    surface("platform-admin-web", ["platform_admin"]),
    surface("ops-console-web", ["ops_user", "ops_observer"]),
    surface(
      "bank-console-web",
      ["bank_program_admin", "bank_ops_viewer", "bank_finance"],
      "apps/bank-console-web/lib/session.ts",
    ),
    surface("fleet-partner-portal-web", ["partner_api_key", "partner_user"]),
    surface("channel-partner-portal-web", ["partner_api_key"]),
    surface("referral-embed-web", ["referral_passenger"]),
    ...(partnerBookingActive
      ? [
          surface(
            "partner-booking-web",
            partnerIngressRolesAt(runtimeSha, partnerRoleSource),
            partnerRoleSource,
          ),
        ]
      : []),
    // Harness roles are case/session labels. This actor is not a legacy IAM
    // role or a JWT roles claim; passenger JWTs reject legacy roles/scopes.
    surface("passenger-app-web", [passengerActor], passengerSource),
    surface("agency-portal-web", ["agency_viewer", "agency_exporter"]),
  ];
  if (
    JSON.stringify(deployed) !==
    JSON.stringify(surfaces.map((s) => s.app).sort())
  )
    throw new Error(
      "deployment active surface inventory changed; review required",
    );
  for (const s of surfaces)
    for (const role of s.roles) {
      if (!sourceAt(runtimeSha, s.roleSource).includes(`"${role}"`))
        throw new Error(`role source missing: ${s.app}/${role}`);
    }
  const files = git("ls-tree", "-r", "--name-only", runtimeSha, "apps").split(
    "\n",
  );
  const screens = surfaces.flatMap((s) =>
    files
      .filter(
        (file) =>
          file.startsWith(`apps/${s.app}/app/`) && /\/page\.tsx$/.test(file),
      )
      .map((source) => {
        const route =
          "/" +
          source
            .slice(`apps/${s.app}/app/`.length)
            .replace(/(^|\/)page\.tsx$/, "")
            .replace(/\/$/, "");
        return {
          id: `${s.app}:${route}`,
          app: s.app,
          route,
          source,
          sourceBlob: git("rev-parse", `${runtimeSha}:${source}`),
          sourceCommit: runtimeSha,
          roles: s.roles,
          design: "unverified" as const,
        };
      }),
  );
  // Referral is a real multi-screen client, not just its single Next route.
  const referral = screens.find(
    (s) => s.id === "referral-embed-web:/embed/[entrySlug]",
  );
  if (!referral) throw new Error("referral screen source missing");
  const embedSource = "apps/referral-embed-web/components/passenger-embed.tsx";
  const embed = sourceAt(runtimeSha, embedSource);
  const contextSource = sourceAt(
    runtimeSha,
    "apps/referral-embed-web/lib/embed-context.ts",
  );
  const screenType = /export type EmbedScreen =([\s\S]*?);/.exec(
    contextSource,
  )?.[1];
  const fallbackType =
    /export const EMBED_TRIP_FALLBACK_SCREENS = \[([\s\S]*?)\]/.exec(
      sourceAt(runtimeSha, "apps/referral-embed-web/lib/embed-fixtures.ts"),
    )?.[1];
  if (!screenType || !fallbackType)
    throw new Error("referral screen catalog changed");
  const referralScreens = [
    ...(screenType + fallbackType).matchAll(/"([a-z_]+)"/g),
  ].map((m) => m[1]!);
  for (const screen of referralScreens) {
    if (
      !embed.includes(`"${screen}"`) &&
      !(
        fallbackType.includes(`"${screen}"`) &&
        embed.includes("isFallbackScreen(context.screen)")
      )
    )
      throw new Error(`referral screen changed: ${screen}`);
    screens.push({
      ...referral,
      id: `${referral.id}?screen=${screen}`,
      route: `${referral.route}?screen=${screen}`,
      source: embedSource,
      sourceBlob: git("rev-parse", `${runtimeSha}:${embedSource}`),
    });
  }
  if (screens.length < 100) throw new Error("incomplete page inventory");
  return {
    runtimeSha,
    surfaces,
    screens,
    excluded: {
      ...(!partnerBookingActive
        ? {
            "partner-booking-web":
              ".github/workflows/deploy-dev.yml: paused-partner-booking-cleanup",
          }
        : {}),
      "passenger-web":
        ".github/workflows/deploy-dev.yml: retired-service-cleanup; legacy passenger-web remains retired",
      "concierge-portal-web":
        "docs/03-runbooks/smarttransport-tw-custom-domains.md: retired",
      "assisted-entry-web":
        "docs/03-runbooks/smarttransport-tw-custom-domains.md: retired",
      "driver-app":
        "SR-LIVE-GLOBAL-UX-20261007 task spec: native lifecycle separate; raw driver17/18/20/21 designs unverified",
      "roc-console-web":
        "C128 scope boundary; not in deploy-dev active service inventory",
      "tenant-portal-web":
        ".github/workflows/deploy-dev.yml: not an active service; tenant-console-web is the active tenant surface",
    },
  };
}
