import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function readIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8");
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * VA-A01 static source audit: maps formal main -> native route -> sole
 * /tool-executions endpoint and checks for absence of legacy intent/regex
 * business routers on the native voice route.
 * Static inspection alone is NEVER a D2 pass (must pair with hosted boot trace).
 */
export function inspectVaA01(candidateRoot) {
  const serverPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/server.ts",
  );
  const routePath = join(
    candidateRoot,
    "apps/voice-media-worker/src/server/native-voice-route.ts",
  );
  const wiringPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/server/native-confirmation-wiring.ts",
  );
  const apiClientPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/server/voice-api-client.ts",
  );
  const controllerPath = join(
    candidateRoot,
    "apps/api/src/modules/voice-booking/voice-booking.controller.ts",
  );

  const serverSrc = readIfExists(serverPath);
  const routeSrc = readIfExists(routePath);
  const wiringSrc = readIfExists(wiringPath);
  const apiClientSrc = readIfExists(apiClientPath);
  const controllerSrc = readIfExists(controllerPath);

  if (
    !serverSrc ||
    !routeSrc ||
    !wiringSrc ||
    !apiClientSrc ||
    !controllerSrc
  ) {
    return {
      ok: false,
      static_only_not_d2_pass: true,
      reason: "missing_candidate_source_files",
      caller_chain: [],
      legacy_business_router_detected: null,
    };
  }

  const mainCallsComposeProviders = serverSrc.includes(
    "composeVoiceMediaProviders(",
  );
  const mainCallsHostedAccess = serverSrc.includes(
    "createRuntimeHostedNativeVoiceAccess(",
  );
  const mainCallsSessionFactory = serverSrc.includes(
    "composeNativeVoiceDuplexSessionFactory(",
  );
  const mainCallsToolExecutor = serverSrc.includes(
    "createNativeToolCallExecutor(",
  );
  const mainAttachesNativeBridge = serverSrc.includes(
    "attachNativeVoiceCallBridge(",
  );
  const executorCallsSoleEndpoint =
    wiringSrc.includes("executeToolCall(") &&
    apiClientSrc.includes("/tool-executions");
  const controllerDefinesSoleEndpoint = controllerSrc.includes(
    '@Post("sessions/:sessionId/tool-executions")',
  );

  // Check native-voice-route.ts does not contain legacy regex/intent business routing.
  const legacyRouterPatterns = [
    /classifyIntent\s*\(/,
    /parseBookingIntent\s*\(/,
    /legacyIntentRouter/,
    /regexIntentRouter/,
  ];
  const legacyDetected = legacyRouterPatterns.some((p) => p.test(routeSrc));

  const caller_chain = [
    {
      step: "worker_main_entry",
      file: "apps/voice-media-worker/src/server.ts",
      present:
        mainCallsComposeProviders &&
        mainCallsHostedAccess &&
        mainCallsSessionFactory &&
        mainCallsToolExecutor &&
        mainAttachesNativeBridge,
    },
    {
      step: "native_voice_bridge_and_route",
      file: "apps/voice-media-worker/src/server/native-voice-route.ts",
      present:
        routeSrc.includes("export function attachNativeVoiceCallBridge") &&
        routeSrc.includes("executeToolCall"),
    },
    {
      step: "native_tool_call_executor",
      file: "apps/voice-media-worker/src/server/native-confirmation-wiring.ts",
      present: executorCallsSoleEndpoint,
    },
    {
      step: "sole_api_tool_execution_endpoint",
      file: "apps/api/src/modules/voice-booking/voice-booking.controller.ts",
      endpoint: "POST /callcenter/voice/sessions/:sessionId/tool-executions",
      present: controllerDefinesSoleEndpoint,
    },
  ];

  const allPresent = caller_chain.every((c) => c.present) && !legacyDetected;

  return {
    ok: allPresent,
    static_only_not_d2_pass: true,
    caller_chain,
    legacy_business_router_detected: legacyDetected,
    requires_hosted_boot_trace: true,
  };
}

// The probe image keeps this file at the same relative place (/app/harness and
// /tests/fixtures), see probe.Containerfile.
const VA_A02_BASELINE_URL = new URL(
  "../../tests/fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);

/**
 * The tools VA-A02 requires today: the 19 of the frozen case, which stays as it
 * is, plus contact_driver, which the product added later. Returns null when the
 * frozen case cannot be read or no longer lists 19 different tools.
 */
function readVaA02RequiredTools() {
  try {
    const rows = JSON.parse(
      readFileSync(VA_A02_BASELINE_URL, "utf8"),
    ).cases.filter((row) => row.case_id === "VA-A02");
    const frozen = rows[0].reproducible_inputs.expected_tools;
    if (rows.length !== 1 || frozen.length !== 19) return null;
    const required = new Set([...frozen, "contact_driver"]);
    return required.size === 20 ? required : null;
  } catch {
    return null;
  }
}

/**
 * Says why a recorded VA-A02 matrix is incomplete, or null when every required
 * tool has exactly one fully mapped row. The evaluator asks again, so an `ok`
 * flag or a setup ACK without the matrix behind it cannot pass.
 */
export function vaA02MatrixProblem(inspection) {
  const matrix = inspection?.handler_matrix;
  if (!Array.isArray(matrix)) return "tool_catalog_matrix_missing";
  const required = readVaA02RequiredTools();
  if (!required) return "frozen_tool_baseline_unavailable";
  const { tool_contract_version: version, tool_registry_sha256: digest } =
    inspection;
  const complete =
    typeof version === "string" &&
    !["", "unknown"].includes(version) &&
    typeof digest === "string" &&
    /^(?!0{64}$)[0-9a-f]{64}$/.test(digest) &&
    inspection.gemini_uses_shared_catalog === true &&
    inspection.openai_uses_shared_catalog === true &&
    inspection.tool_count === required.size &&
    matrix.length === required.size &&
    // delete() is false for an unknown tool and for a second row of the same one.
    matrix.every(
      (row) =>
        row?.in_contract_schema === true &&
        row.in_registry === true &&
        row.in_api_domain_ports === true &&
        required.delete(row.tool_name),
    );
  return complete ? null : "tool_catalog_matrix_mismatch";
}

const TOOL_SCHEMAS_RE =
  /export const voiceAgentToolArgsSchemas\s*=\s*\{([\s\S]*?)\n\}\s*as const;/;
const TOOL_REGISTRY_RE =
  /export const VOICE_AGENT_TOOL_REGISTRY[\s\S]*?=\s*\{([\s\S]*?)\n\};/;

// Commented-out code is not part of the candidate.
function withoutCommentLines(source) {
  return source
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

// First-level keys of an object literal. A spread or quoted key becomes a name
// that no required tool has, because a source scan cannot see what it adds.
function firstLevelKeys(body = "") {
  return [...body.matchAll(/^ {2}(\.{3}[\w.]+|[^\s.)}\]:]+)/gm)].map(
    (match) => match[1],
  );
}

// Providers are sent an entry's `name`, not its key, so the two must agree.
function selfNamedRegistryKeys(body = "") {
  return [...body.matchAll(/^ {2}(\w+): \{\n([\s\S]*?)^ {2}\},?$/gm)]
    .filter(
      ([, key, entry]) =>
        new RegExp(`^ {4}name: "${key}",$`, "m").test(entry) &&
        new RegExp(
          `^ {4}argSchema: voiceAgentToolArgsSchemas\\.${key},$`,
          "m",
        ).test(entry),
    )
    .map((match) => match[1]);
}

// Only the switch that runs a provider's tool call counts. The same file has
// other switches with the same case labels.
function dispatchedToolNames(source) {
  const dispatch = source.match(
    /^( *)switch \(toolCall\.name\) \{\n([\s\S]*?)^\1\}$/m,
  );
  if (!dispatch) return [];
  const label = new RegExp(`^${dispatch[1]} {2}case "([^"]+)":`, "gm");
  return [...dispatch[2].matchAll(label)].map((match) => match[1]);
}

/** True when every `tools:` an adapter sends has an accepted origin. */
function allToolListsFrom(source, isAccepted) {
  const values = [...source.matchAll(/^\s*tools:\s*(.+)$/gm)].map(
    (match) => match[1],
  );
  return values.length > 0 && values.every(isAccepted);
}

/**
 * VA-A02 static source audit: extracts the candidate's tool schemas from
 * packages/contracts/src/voice-agent-tools.ts, computes canonical registry
 * SHA-256, checks OpenAI/Gemini catalog builders and API domain handler matrix
 * against the frozen case plus contact_driver.
 * Requires live provider setup ACK for D2 pass.
 */
export function inspectVaA02(candidateRoot) {
  const contractPath = join(
    candidateRoot,
    "packages/contracts/src/voice-agent-tools.ts",
  );
  const geminiPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts",
  );
  const openaiPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts",
  );
  const sharedBridgePath = join(
    candidateRoot,
    "apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts",
  );
  const domainPortsPath = join(
    candidateRoot,
    "apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts",
  );

  const contractSrc = readIfExists(contractPath);
  const geminiSrc = readIfExists(geminiPath);
  const openaiSrc = readIfExists(openaiPath);
  const sharedBridgeSrc = readIfExists(sharedBridgePath);
  const domainPortsSrc = readIfExists(domainPortsPath);

  if (
    !contractSrc ||
    !geminiSrc ||
    !openaiSrc ||
    !sharedBridgeSrc ||
    !domainPortsSrc
  ) {
    return {
      ok: false,
      static_only_not_d2_pass: true,
      reason: "missing_tool_contract_or_provider_sources",
      tool_contract_version: "unknown",
      tool_registry_sha256: "0".repeat(64),
      tool_count: 0,
      tools: [],
    };
  }

  const versionMatch = contractSrc.match(
    /export const VOICE_TOOL_CONTRACT_VERSION\s*=\s*"([^"]+)"/,
  );
  const toolContractVersion = versionMatch ? versionMatch[1] : "unknown";

  // The digest covers the source text as written, comments included.
  const schemasMatch = contractSrc.match(TOOL_SCHEMAS_RE);
  const registryMatch = contractSrc.match(TOOL_REGISTRY_RE);

  const canonicalRegistryInput = [
    `version:${toolContractVersion}`,
    schemasMatch ? schemasMatch[0] : "",
    registryMatch ? registryMatch[0] : "",
  ].join("\n---\n");
  const toolRegistrySha256 = sha256(canonicalRegistryInput);

  const contractCode = withoutCommentLines(contractSrc);
  const registryBody = contractCode.match(TOOL_REGISTRY_RE)?.[1];
  const schemaNames = firstLevelKeys(contractCode.match(TOOL_SCHEMAS_RE)?.[1]);
  const registryNames = firstLevelKeys(registryBody);
  const selfNamed = selfNamedRegistryKeys(registryBody);
  const handlerNames = dispatchedToolNames(withoutCommentLines(domainPortsSrc));

  const geminiCode = withoutCommentLines(geminiSrc);
  const geminiUsesSharedCatalog =
    /\bfunctionDeclarations\s*=\s*buildProviderToolCatalog\(/.test(
      geminiCode,
    ) &&
    allToolListsFrom(
      geminiCode,
      (value) => value === "[{ functionDeclarations }],",
    );
  const bridgeUsesSharedCatalog = /\breturn buildProviderToolCatalog\(/.test(
    withoutCommentLines(sharedBridgeSrc),
  );
  const openaiUsesSharedCatalog = allToolListsFrom(
    withoutCommentLines(openaiSrc),
    (value) =>
      value.startsWith("buildProviderToolCatalog(") ||
      (value.startsWith("getRealtimeVoiceTools(") && bridgeUsesSharedCatalog),
  );

  const once = (names, name) =>
    names.filter((entry) => entry === name).length === 1;
  // A name known only to the registry or the API gets its own row, so a leftover
  // tool is visible in the report instead of being skipped.
  const extraNames = new Set(
    [...registryNames, ...handlerNames].filter(
      (name) => !schemaNames.includes(name),
    ),
  );
  const handlerMatrix = [...schemaNames, ...extraNames].map((name) => ({
    tool_name: name,
    in_contract_schema: once(schemaNames, name),
    in_registry: once(registryNames, name) && selfNamed.includes(name),
    in_api_domain_ports: once(handlerNames, name),
  }));

  const inspection = {
    static_only_not_d2_pass: true,
    tool_contract_version: toolContractVersion,
    tool_registry_sha256: toolRegistrySha256,
    tool_count: schemaNames.length,
    gemini_uses_shared_catalog: geminiUsesSharedCatalog,
    openai_uses_shared_catalog: openaiUsesSharedCatalog,
    handler_matrix: handlerMatrix,
    requires_live_provider_setup_ack: true,
  };
  const reason = vaA02MatrixProblem(inspection);
  return { ok: reason === null, ...(reason ? { reason } : {}), ...inspection };
}

/**
 * VA-A05 static caller-chain audit: maps inventory A/B/C/D/E to formal domain
 * callers and verifies no memory-only callback/booking fallback writers exist.
 */
export function inspectVaA05(candidateRoot) {
  const domainPortsPath = join(
    candidateRoot,
    "apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts",
  );
  const controllerPath = join(
    candidateRoot,
    "apps/api/src/modules/voice-booking/voice-booking.controller.ts",
  );
  const serverPath = join(
    candidateRoot,
    "apps/voice-media-worker/src/server.ts",
  );

  const domainPortsSrc = readIfExists(domainPortsPath);
  const controllerSrc = readIfExists(controllerPath);
  const serverSrc = readIfExists(serverPath);

  if (!domainPortsSrc || !controllerSrc || !serverSrc) {
    return {
      ok: false,
      static_only_not_d2_pass: true,
      reason: "missing_domain_caller_sources",
      inventory_matrix: [],
      unverified_branches: [],
    };
  }

  const inventory_matrix = [
    {
      inventory: "A_booking_and_ownership_transaction",
      formal_callers: [
        "OwnedMobilityService",
        "VoiceBookingDraftService",
        "VoiceBookingCommandService",
        "VoiceBookingRepository",
      ],
      present:
        domainPortsSrc.includes("OwnedMobilityService") &&
        domainPortsSrc.includes("VoiceBookingDraftService") &&
        domainPortsSrc.includes("VoiceBookingCommandService") &&
        domainPortsSrc.includes("VoiceBookingRepository"),
    },
    {
      inventory: "B_geo_and_location_resolution",
      formal_callers: ["GeoService", "VoiceLocationService"],
      present:
        domainPortsSrc.includes("GeoService") &&
        domainPortsSrc.includes("VoiceLocationService"),
    },
    {
      inventory: "C_case_refund_and_callback_domain",
      formal_callers: [
        "ComplaintService",
        "PaymentRefundService",
        "VoiceCallbackService",
      ],
      present:
        domainPortsSrc.includes("ComplaintService") &&
        domainPortsSrc.includes("PaymentRefundService") &&
        domainPortsSrc.includes("VoiceCallbackService"),
    },
    {
      inventory: "D_handoff_and_knowledge_rag",
      formal_callers: [
        "VoiceHandoffService",
        "VoiceHandoffToolPorts",
        "PassengerKnowledgeRetrievalService",
      ],
      present:
        domainPortsSrc.includes("VoiceHandoffService") &&
        domainPortsSrc.includes("VoiceHandoffToolPorts") &&
        domainPortsSrc.includes("PassengerKnowledgeRetrievalService"),
    },
    {
      inventory: "E_pbx_and_recording_continuation",
      formal_callers: [
        "createPbxGatewayFromEnv",
        "attachPbxHandoffWorker",
        "createVoiceRecordingContinuation",
        "createPbxRecordingContinuationSource",
      ],
      present:
        serverSrc.includes("createPbxGatewayFromEnv") &&
        serverSrc.includes("attachPbxHandoffWorker") &&
        serverSrc.includes("createVoiceRecordingContinuation") &&
        serverSrc.includes("createPbxRecordingContinuationSource"),
    },
  ];

  const memoryFallbackDetected =
    /InMemoryCallbackWriter|MemoryVoiceCallbackWriter|fakeMemoryBookingStore/.test(
      domainPortsSrc + "\n" + controllerSrc,
    );

  return {
    ok: inventory_matrix.every((row) => row.present) && !memoryFallbackDetected,
    static_only_not_d2_pass: true,
    memory_fallback_detected: memoryFallbackDetected,
    inventory_matrix,
    // Branches that synthetic harness runs do not exercise remain explicitly unverified.
    default_unverified_branches: [
      "real_pstn_pbx_carrier_activation",
      "real_psp_refund_settlement",
      "real_human_agent_audio_handoff",
      "real_pbx_paired_recording_spool",
    ],
  };
}

/**
 * Lists candidate SQL migrations under infra/migrations (read-only) and compares
 * against an optional list of already-applied hosted migration versions.
 * Never executes migrations.
 */
export function inspectCandidateMigrations(
  candidateRoot,
  appliedVersions = null,
) {
  const migrationsDir = join(candidateRoot, "infra/migrations");
  if (!existsSync(migrationsDir)) {
    return {
      ok: false,
      reason: "migrations_directory_missing",
      candidate_migration_count: 0,
      latest_version: null,
      unapplied_versions: [],
    };
  }
  const files = readdirSync(migrationsDir)
    .filter((f) => /^V.+\.sql$/.test(f))
    .sort();
  const versions = files.map((filename) => ({
    version: filename.split("__")[0],
    filename,
    sha256: sha256(readFileSync(join(migrationsDir, filename), "utf8")),
  }));
  const latestVersion =
    versions.length > 0 ? versions[versions.length - 1].version : null;

  if (!Array.isArray(appliedVersions)) {
    return {
      ok: true,
      applied_check_status: "hosted_schema_not_queried",
      candidate_migration_count: versions.length,
      latest_version: latestVersion,
      unapplied_versions: [],
    };
  }

  const appliedSet = new Set(appliedVersions);
  const unapplied = versions
    .filter((v) => !appliedSet.has(v.version))
    .map((v) => v.version);

  return {
    ok: unapplied.length === 0,
    reason: unapplied.length === 0 ? null : "schema_mismatch",
    applied_check_status:
      unapplied.length === 0 ? "compatible" : "unapplied_migrations_required",
    candidate_migration_count: versions.length,
    latest_version: latestVersion,
    unapplied_versions: unapplied,
  };
}

export function inspectCandidateSource(candidateRoot) {
  return {
    va_a01: inspectVaA01(candidateRoot),
    va_a02: inspectVaA02(candidateRoot),
    va_a05: inspectVaA05(candidateRoot),
    migrations: inspectCandidateMigrations(candidateRoot),
  };
}
