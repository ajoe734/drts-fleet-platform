import {
  DRIVER_TASK_TRANSITIONS,
  PLATFORM_CODE_FORWARDER_SANDBOX,
  PLATFORM_CODES,
  type ActionReceipt,
  type DriverOpsInstruction,
  type PlatformBindingState,
  type ResourceActionDescriptor,
} from "@drts/contracts";
import type { DriverScenarioRecordInput } from "./evidence";

// The capture envelope is separate from the API DTO. Keep only the join keys
// and the fields actually displayed by DriverActionReceiptBanner. Never copy
// titles, messages, links, credentials or account details into this evidence.
type Capture = Pick<
  DriverScenarioRecordInput,
  | "platform"
  | "device_alias"
  | "build_receipt_ref"
  | "source_SHA"
  | "observed_runtime_SHA"
  | "synthetic_task_event_ref"
>;

type Instruction = Pick<
  DriverOpsInstruction,
  | "instructionId"
  | "kind"
  | "severity"
  | "driverId"
  | "platformCode"
  | "taskId"
  | "orderId"
  | "effectiveAt"
  | "expiresAt"
  | "availableActions"
>;

export interface OpsDetail {
  instruction: Capture & { observedAt: string; value: Instruction };
  screen: Capture & {
    instructionId: string;
    driverId: string;
    surface: "trip" | "platform-presence";
    action: ResourceActionDescriptor["action"];
    resourceType: string;
    resourceId: string;
    submittedAt: string;
    requestId: string; // captured from the mutation response
    displayedAt: string;
    banner: Pick<ActionReceipt, "actionId" | "auditId" | "status">;
  };
}

export type OpsReadback = Capture & {
  // Resource state read back independently of the displayed receipt.
  state: "offline" | "completed" | "proof_pending";
  actionReceipt: Required<
    Pick<
      ActionReceipt,
      | "actionId"
      | "auditId"
      | "resourceType"
      | "resourceId"
      | "status"
      | "requestId"
      | "actorId"
      | "actionName"
      | "createdAt"
    >
  >;
};

type Json = Record<string, unknown>;
type ParseUtc = (value: unknown) => bigint | null;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: unknown, keys: readonly string[]): value is Json {
  return (
    isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
  );
}

// Only the primary capture requires all six canonical fields. A retained
// projection can omit them, but every explicit alias must agree.
export const captureAliases = {
  platform: ["platform"],
  device_alias: ["device_alias", "deviceAlias"],
  build_receipt_ref: ["build_receipt_ref", "buildReceiptRef"],
  source_SHA: [
    "source_SHA",
    "sourceSha",
    "source_sha",
    "sourceSHA",
    "artifactSourceSha",
    "artifact_source_sha",
  ],
  observed_runtime_SHA: [
    "observed_runtime_SHA",
    "observedRuntimeSha",
    "observed_runtime_sha",
    "observedRuntimeSHA",
  ],
  synthetic_task_event_ref: [
    "synthetic_task_event_ref",
    "syntheticTaskEventRef",
  ],
} as const satisfies Record<keyof Capture, readonly string[]>;
const bindingKeys = Object.keys(captureAliases) as (keyof Capture)[];

export function conflictsWithOpsCapture(
  obj: Json,
  source: Json | Capture,
): boolean {
  return bindingKeys.some((key) =>
    captureAliases[key].some(
      (alias) => alias in obj && obj[alias] !== source[key],
    ),
  );
}

function matchesCapture(value: Json, row: Json | Capture): boolean {
  return bindingKeys.every(
    (key) =>
      typeof value[key] === "string" &&
      value[key] !== "" &&
      value[key] === row[key],
  );
}

// deriveDriverOpsInstructions issues these enabled writes. In jobs a platform
// instruction routes to platform-presence, where the driver confirms offline.
// The proof_required instruction offers complete only for an owned task.
export function checkOpsDetail(
  row: Json,
  parseUtc: ParseUtc,
  isReference: (value: unknown) => value is string,
): OpsDetail | string {
  const detail = row.ops_detail;
  if (
    !hasOnlyKeys(detail, ["instruction", "screen"]) ||
    !hasOnlyKeys(detail.instruction, [...bindingKeys, "observedAt", "value"]) ||
    !hasOnlyKeys(detail.screen, [
      ...bindingKeys,
      "instructionId",
      "driverId",
      "surface",
      "action",
      "resourceType",
      "resourceId",
      "submittedAt",
      "requestId",
      "displayedAt",
      "banner",
    ])
  ) {
    return "INVALID_OPS_DETAIL";
  }
  const { instruction, screen } = detail;
  if (!matchesCapture(instruction, row) || !matchesCapture(screen, row)) {
    return "OPS_CAPTURE_MISMATCH";
  }
  const validId = (id: unknown): id is string =>
    isReference(id) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id);
  const value = instruction.value;
  if (
    !hasOnlyKeys(value, [
      "instructionId",
      "kind",
      "severity",
      "driverId",
      "platformCode",
      "taskId",
      "orderId",
      "effectiveAt",
      "expiresAt",
      "availableActions",
    ]) ||
    value.severity !== "warning" ||
    !validId(value.driverId) ||
    screen.driverId !== value.driverId ||
    screen.instructionId !== value.instructionId
  ) {
    return "INVALID_OPS_INSTRUCTION";
  }

  if (value.kind === "proof_required") {
    if (
      row.scenario !== "proof_photo_capture_and_readback" ||
      !validId(value.taskId) ||
      value.orderId !== row.synthetic_task_event_ref ||
      value.platformCode != null ||
      value.instructionId !== `inst:task:${value.taskId}:proof_required` ||
      screen.surface !== "trip" ||
      screen.action !== "complete" ||
      screen.resourceType !== "driver_task" ||
      screen.resourceId !== value.taskId
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
  } else if (value.kind === "go_offline_required") {
    // The driver controller enforces self-service. Only SandboxAdapter is
    // wired for it. Other catalog entries remain valid for presence queries.
    if (
      row.scenario !== "auth_and_keyboard_input" ||
      value.platformCode !== PLATFORM_CODE_FORWARDER_SANDBOX ||
      value.taskId != null ||
      value.orderId != null ||
      value.instructionId !==
        `inst:platform:${value.driverId}:${value.platformCode}:go_offline_required` ||
      screen.surface !== "platform-presence" ||
      screen.action !== "go_offline" ||
      screen.resourceType !== "platform_presence" ||
      screen.resourceId !== `${value.driverId}:${value.platformCode}`
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
  } else {
    return "UNSUPPORTED_OPS_INSTRUCTION";
  }

  const actions = value.availableActions;
  if (
    !Array.isArray(actions) ||
    actions.length !== 1 ||
    !hasOnlyKeys(actions[0], [
      "action",
      "enabled",
      "riskLevel",
      "requiresReason",
    ]) ||
    !isEnabledDescriptor(actions[0], screen.action)
  ) {
    return "OPS_ACTION_NOT_ENABLED";
  }
  const effective = parseUtc(value.effectiveAt);
  const expires = parseUtc(value.expiresAt);
  const start = parseUtc(row.UTC_start);
  const observed = parseUtc(instruction.observedAt);
  const submitted = parseUtc(screen.submittedAt);
  const displayed = parseUtc(screen.displayedAt);
  const end = parseUtc(row.UTC_end);
  if (
    effective === null ||
    start === null ||
    observed === null ||
    submitted === null ||
    displayed === null ||
    end === null ||
    observed < start ||
    observed < effective ||
    submitted < observed ||
    (value.expiresAt != null && (expires === null || submitted >= expires)) ||
    displayed < submitted ||
    displayed > end
  ) {
    return "INVALID_OPS_TIMELINE";
  }
  const banner = screen.banner;
  if (
    !hasOnlyKeys(banner, ["actionId", "auditId", "status"]) ||
    !validId(banner.actionId) ||
    !validId(banner.auditId) ||
    banner.actionId.toLowerCase() === banner.auditId.toLowerCase() ||
    screen.requestId !== banner.actionId
  ) {
    return "INVALID_OPS_BANNER";
  }
  if (banner.status === "accepted") return "OPS_ACTION_PENDING";
  if (banner.status === "failed") return "OPS_ACTION_FAILED";
  if (banner.status !== "completed") return "INVALID_OPS_BANNER";
  return row.ops_detail as OpsDetail;
}

export interface OpsResponseLayer {
  source?: Json;
  opsDetail?: Json;
  presenceSummary?: Json;
  taskSummary?: Json;
  enclosingCaptureConflict?: boolean;
  envelopeError?: boolean;
  envelopeErrorRequestId?: string | null;
  envelopeErrorRetryable?: boolean;
  fromEnvelopeData?: boolean;
  enclosingRequestIds?: unknown[];
  enclosingResponseTimestamps?: unknown[];
  enclosingBodylessHttpStatus?: boolean;
  obj: Json;
  meta: Json | null;
  container?:
    | "resource"
    | "readback"
    | "screen"
    | "banner"
    | "ops_detail"
    | "other";
  observedAtUs?: bigint | null;
}

const ERROR_HTTP_STATUS_KEYS = [
  "status_code",
  "statusCode",
  "http_status",
  "httpStatus",
  "http_status_code",
  "httpStatusCode",
] as const;

export function hasErrorHttpStatusCode(obj: Record<string, unknown>): boolean {
  for (const statusKey of ERROR_HTTP_STATUS_KEYS) {
    if (!(statusKey in obj) || obj[statusKey] === undefined) {
      continue;
    }
    const raw = obj[statusKey];
    if (raw === null) {
      continue;
    }
    if (typeof raw === "number") {
      if (
        !Number.isFinite(raw) ||
        !Number.isInteger(raw) ||
        raw < 200 ||
        raw >= 300
      ) {
        return true;
      }
      continue;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        if (parsed < 200 || parsed >= 300) {
          return true;
        }
        continue;
      }
      return true;
    }
    return true;
  }
  return false;
}

const BODYLESS_SUCCESS_HTTP_STATUS_CODES = new Set<number>([204, 205]);

export function hasBodylessSuccessHttpStatus(
  obj: Record<string, unknown>,
  meta?: Record<string, unknown> | null,
): boolean {
  const targets: Record<string, unknown>[] = meta ? [obj, meta] : [obj];
  for (const target of targets) {
    for (const statusKey of ERROR_HTTP_STATUS_KEYS) {
      if (!(statusKey in target) || target[statusKey] === undefined) {
        continue;
      }
      const parsed = parseHttpStatusInteger(target[statusKey]);
      if (parsed !== null && BODYLESS_SUCCESS_HTTP_STATUS_CODES.has(parsed)) {
        return true;
      }
    }
  }
  return false;
}

export function hasExplicitApiError(obj: Record<string, unknown>): boolean {
  return (
    "error" in obj &&
    obj.error !== null &&
    obj.error !== undefined &&
    obj.error !== false
  );
}

const HTTP_BODY_KEYS = [
  "body",
  "rawBody",
  "raw_body",
  "responseBody",
  "response_body",
] as const;

export const HTTP_RESPONSE_CONTAINER_KEYS = [
  "response",
  "httpResponse",
  "http_response",
  ...HTTP_BODY_KEYS,
] as const;

function extractJsonRecordsFromString(raw: string): Json[] {
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.includes("{") && !trimmed.includes("["))) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) return [parsed];
    if (Array.isArray(parsed)) return parsed.filter(isRecord);
    return [];
  } catch {
    // Fall through to balanced JSON object scanning for prefixed/mixed bodies.
  }
  const records: Json[] = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const parsed: unknown = JSON.parse(trimmed.slice(start, i + 1));
          if (isRecord(parsed)) records.push(parsed);
        } catch {
          // Ignore non-JSON brace fragments.
        }
        start = -1;
      }
    }
  }
  return records;
}

function extractHttpBodyRecords(
  obj: Record<string, unknown>,
  maxDepth = 6,
): Json[] {
  const records: Json[] = [];
  const visited = new Set<object>([obj]);
  const queue: Array<{ rec: Record<string, unknown>; depth: number }> = [
    { rec: obj, depth: 0 },
  ];
  while (queue.length > 0) {
    const { rec, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;
    for (const key of HTTP_RESPONSE_CONTAINER_KEYS) {
      if (!(key in rec)) continue;
      const value = rec[key];
      const candidates = isRecord(value)
        ? [value]
        : typeof value === "string"
          ? extractJsonRecordsFromString(value)
          : [];
      for (const candidate of candidates) {
        if (visited.has(candidate)) continue;
        visited.add(candidate);
        records.push(candidate);
        queue.push({ rec: candidate, depth: depth + 1 });
      }
    }
  }
  return records;
}

function collectEnvelopeErrorTargets(
  obj: Record<string, unknown>,
  meta?: Record<string, unknown> | null,
): Record<string, unknown>[] {
  const targets: Record<string, unknown>[] = [obj];
  if (meta != null) targets.push(meta);
  for (const bodyRec of extractHttpBodyRecords(obj)) {
    targets.push(bodyRec);
    if (isRecord(bodyRec.meta)) {
      targets.push(bodyRec.meta);
    }
  }
  return targets;
}

export function hasApiEnvelopeError(
  obj: Record<string, unknown>,
  meta?: Record<string, unknown> | null,
): boolean {
  return collectEnvelopeErrorTargets(obj, meta).some(
    (target) => hasExplicitApiError(target) || hasErrorHttpStatusCode(target),
  );
}

const NON_RETRYABLE_COMPLETION_ERROR_CODES = new Set<string>([
  // Terminal completion errors (apps/driver-app/lib/api-client.ts:418-426)
  "MIN_PHOTO_COUNT_NOT_MET",
  "PROOF_REQUIRED",
  "EXPENSE_PROOF_REQUIRED",
  "TASK_ALREADY_COMPLETED",
  // Session auth failures (apps/driver-app/lib/api-client.ts:319-334)
  "UNAUTHORIZED",
  "JWT_INVALID",
  "DRIVER_DEVICE_REFRESH_INVALID",
  "DRIVER_DEVICE_SESSION_INVALID",
  "DRIVER_DEVICE_REUSE_DETECTED",
  // Forbidden / auth rejections (apps/driver-app/lib/api-client.ts:336-351)
  "FORBIDDEN",
  "ACTION_NOT_AUTHORIZED",
  "DRIVER_AUTH_SUSPENDED",
  "DRIVER_AUTH_REVOKED",
  "DRIVER_CERT_INVALID",
  "DRIVER_DEVICE_BINDING_FORBIDDEN",
]);

function parseHttpStatusInteger(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Number.isInteger(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
  }
  return null;
}

export function isRetryableApiEnvelopeError(
  obj: Record<string, unknown>,
  meta?: Record<string, unknown> | null,
): boolean {
  return isRetryableErrorResponse(collectEnvelopeErrorTargets(obj, meta));
}

function isRetryableErrorResponse(targets: Json[]): boolean {
  const statuses: number[] = [];
  for (const target of targets) {
    for (const statusKey of ERROR_HTTP_STATUS_KEYS) {
      if (!(statusKey in target) || target[statusKey] === undefined) {
        continue;
      }
      const raw = target[statusKey];
      if (raw === null) {
        continue;
      }
      const parsed = parseHttpStatusInteger(raw);
      if (
        parsed === null ||
        !(parsed === 408 || parsed === 429 || (parsed >= 500 && parsed <= 599))
      ) {
        return false;
      }
      statuses.push(parsed);
    }
  }
  if (statuses.length > 0 && new Set(statuses).size !== 1) {
    return false;
  }
  let sawRetryableError = false;
  for (const target of targets) {
    if (!hasExplicitApiError(target)) continue;
    const err = target.error;
    if (!isRecord(err) || err.retryable !== true) {
      return false;
    }
    if ("code" in err && err.code !== undefined) {
      if (
        typeof err.code !== "string" ||
        err.code.trim() === "" ||
        NON_RETRYABLE_COMPLETION_ERROR_CODES.has(err.code)
      ) {
        return false;
      }
    }
    sawRetryableError = true;
  }
  return statuses.length > 0 || sawRetryableError;
}

// A retained HTTP response can split transport fields, envelope and DTO
// across siblings. Evaluate every explicit constraint before using any DTO.
export function summarizeOpsHttpResponse(records: Json[], parseUtc: ParseUtc) {
  const requestIds = new Set<unknown>();
  const timestamps = new Set<unknown>();
  const statuses = new Set<number>();
  const targets: Json[] = [];
  let observedAtUs: bigint | null = null;
  let error = false;
  for (const record of records) {
    const meta = isRecord(record.meta) ? record.meta : null;
    if (meta && "data" in record && !aliases(meta, "requestId").length) {
      // A nested data.meta cannot repair an incomplete envelope.
      requestIds.add(undefined);
    }
    for (const target of meta ? [record, meta] : [record]) {
      targets.push(target);
      for (const request of aliases(target, "requestId"))
        requestIds.add(request);
      if (target.timestamp !== undefined) timestamps.add(target.timestamp);
      for (const raw of aliases(target, "observedAtUtc")) {
        const time = parseUtc(raw);
        if (time !== null && (observedAtUs === null || time < observedAtUs)) {
          observedAtUs = time;
        }
      }
      for (const key of ERROR_HTTP_STATUS_KEYS) {
        const status = parseHttpStatusInteger(target[key]);
        if (status !== null) statuses.add(status);
      }
      error ||= hasExplicitApiError(target) || hasErrorHttpStatusCode(target);
    }
  }
  // An unbound transport error cannot borrow a nested body's request ID
  // to exempt a later retry. An identified nested response can stand alone.
  const root = records[0]!;
  const unboundError =
    (hasExplicitApiError(root) || hasErrorHttpStatusCode(root)) &&
    getSingleExplicitRequestId(root, isRecord(root.meta) ? root.meta : null) ===
      null;
  const [requestId] = requestIds;
  const bodyless = [...statuses].some((status) =>
    BODYLESS_SUCCESS_HTTP_STATUS_CODES.has(status),
  );
  return {
    requestIds: [...requestIds],
    errorRequestId:
      !unboundError &&
      requestIds.size === 1 &&
      typeof requestId === "string" &&
      requestId.trim() !== ""
        ? requestId
        : null,
    timestamps: [...timestamps],
    observedAtUs,
    error,
    retryable: error && isRetryableErrorResponse(targets),
    bodyless,
    // A copy can still contradict the receipt, but incompatible transport
    // statuses cannot prove a successful SDK response after an earlier failure.
    canProveWrite: !error && !bodyless && statuses.size <= 1,
  };
}

export function getSingleExplicitRequestId(
  obj: Record<string, unknown>,
  ownMeta?: Record<string, unknown> | null,
): string | null {
  const values = [
    ...aliases(obj, "requestId"),
    ...(ownMeta ? aliases(ownMeta, "requestId") : []),
  ];
  if (values.length === 0) return null;
  if (values.some((v) => typeof v !== "string" || v.trim() === "")) {
    return null;
  }
  if (new Set(values).size !== 1) return null;
  return values[0] as string;
}

function aliases(obj: Json, key: string): unknown[] {
  const snake = key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
  const values = key in obj ? [obj[key]] : [];
  if (snake !== key && snake in obj) values.push(obj[snake]);
  return values;
}

function isEnabledDescriptor(descriptor: Json, action: string): boolean {
  const risks = aliases(descriptor, "riskLevel");
  return (
    descriptor.action === action &&
    descriptor.enabled === true &&
    risks.length > 0 &&
    risks.every((risk) => risk === "medium") &&
    aliases(descriptor, "requiresReason").every((flag) => flag === false)
  );
}

// Instructions contain only the offered action. A resource can also offer
// other actions (e.g. unbind). Redaction may omit the entire projection.
function contradictsAction(
  obj: Json,
  action: string,
  instruction = false,
): boolean {
  // A different instruction may name this resource but offer other actions.
  // Check its actions only when reconciling the instruction itself.
  if (!instruction && "kind" in obj && aliases(obj, "instructionId").length) {
    return false;
  }
  const descriptors = aliases(obj, "availableActions");
  // Trip blocks an explicitly empty task-view list even with an enabled
  // descriptor. Otherwise the backend falls back to allowedActions only
  // when the view omits availableActions.
  if (
    !instruction &&
    action === "complete" &&
    aliases(obj, "allowedActions").some(
      (allowed) =>
        !Array.isArray(allowed) ||
        allowed.length === 0 ||
        (!descriptors.length && !allowed.includes(action)),
    )
  ) {
    return true;
  }
  return descriptors.some((actions) => {
    if (!Array.isArray(actions) || (instruction && actions.length !== 1)) {
      return true;
    }
    const matching = actions.filter(
      (item: unknown): item is Json =>
        !!item &&
        typeof item === "object" &&
        "action" in item &&
        item.action === action,
    );
    return matching.length !== 1 || !isEnabledDescriptor(matching[0]!, action);
  });
}

export function matchesOpsRequest(meta: unknown, requestId: string): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const requests = aliases(meta as Json, "requestId");
  return requests.length > 0 && requests.every((id) => id === requestId);
}

// A platform result and a session can both have a status. Only a bound
// mutation or an explicit presence query can supply a platform status.
export function isPlatformPresenceResult(
  obj: Json,
  meta: unknown,
  detail: OpsDetail | null | undefined,
  hasSessionFields: boolean,
): boolean {
  if (!detail || detail.screen.action !== "go_offline") return false;
  const { screen, instruction } = detail;
  if (!aliases(obj, "driverId").includes(screen.driverId)) return false;
  const platforms = aliases(obj, "platformCode");
  if (
    matchesOpsRequest(meta, screen.requestId) ||
    aliases(obj, "actionReceipt").some((copy) =>
      matchesOpsRequest(copy, screen.requestId),
    )
  ) {
    return (
      obj.status === "offline" &&
      (platforms.includes(instruction.value.platformCode) ||
        (!hasSessionFields &&
          platforms.length === 0 &&
          (aliases(obj, "bindingState").length > 0 ||
            aliases(obj, "canReceiveOrders").length > 0)))
    );
  }
  return (
    !hasSessionFields &&
    !!meta &&
    typeof meta === "object" &&
    aliases(meta as Json, "requestId").some(
      (id) => typeof id === "string" && id.trim() !== "",
    ) &&
    PLATFORM_CODES.some((code) => platforms.includes(code)) &&
    (aliases(obj, "bindingState").length > 0 ||
      aliases(obj, "canReceiveOrders").length > 0) &&
    (obj.status === "offline" ||
      obj.status === "online" ||
      obj.status === "busy")
  );
}

// computeBindingState can prioritize suspension, reauthentication or
// adapter health over bound_offline, but bound_online requires a live status.
const offlineBindingStates = new Set<unknown>([
  "not_bound",
  "bound_offline",
  "reauth_required",
  "suspended",
  "incident_hold",
  "degraded",
] satisfies PlatformBindingState[]);

interface ResponseContext {
  sameCapture: boolean;
  relatedWrite: boolean;
  queried: bigint | null | undefined;
}

function includesInstruction(
  summary: Json | undefined,
  instruction: Instruction,
): boolean {
  if (!summary) return false;
  return aliases(summary, "opsInstructions").some(
    (list) =>
      Array.isArray(list) &&
      list.some(
        (item: unknown) =>
          !!item &&
          typeof item === "object" &&
          aliases(item as Json, "instructionId").includes(
            instruction.instructionId,
          ),
      ),
  );
}

function includesInstructionVersion(
  summary: Json | undefined,
  instruction: Instruction,
  parseUtc: ParseUtc,
): boolean {
  if (!summary) return false;
  const effective = parseUtc(instruction.effectiveAt);
  if (effective === null) return false;
  return aliases(summary, "opsInstructions").some(
    (list) =>
      Array.isArray(list) &&
      list.some((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return false;
        }
        const entry = item as Json;
        return (
          aliases(entry, "instructionId").includes(instruction.instructionId) &&
          aliases(entry, "effectiveAt").map(parseUtc).includes(effective)
        );
      }),
  );
}

function includesTaskProofInstruction(
  summary: Json | undefined,
  instruction: Instruction,
): boolean {
  if (!summary) return false;
  return aliases(summary, "opsInstructions").some(
    (list) =>
      Array.isArray(list) &&
      list.some((item: unknown) => {
        if (!item || typeof item !== "object") return false;
        const entry = item as Json;
        if (
          aliases(entry, "instructionId").includes(instruction.instructionId)
        ) {
          return true;
        }
        const taskIds = aliases(entry, "taskId");
        return (
          aliases(entry, "kind").includes("proof_required") &&
          (taskIds.includes(instruction.taskId) ||
            (!taskIds.length &&
              aliases(entry, "orderId").includes(instruction.orderId)))
        );
      }),
  );
}

function includesPlatformOfflineInstruction(
  summary: Json | undefined,
  instruction: Instruction,
): boolean {
  if (!summary) return false;
  return aliases(summary, "opsInstructions").some(
    (list) =>
      Array.isArray(list) &&
      list.some((item: unknown) => {
        if (!item || typeof item !== "object") return false;
        const entry = item as Json;
        if (
          aliases(entry, "instructionId").includes(instruction.instructionId)
        ) {
          return true;
        }
        const entryDrivers = aliases(entry, "driverId");
        return (
          aliases(entry, "kind").includes("go_offline_required") &&
          aliases(entry, "platformCode").includes(instruction.platformCode) &&
          (!entryDrivers.length || entryDrivers.includes(instruction.driverId))
        );
      }),
  );
}

function conflictsWithInstructionVersion(
  resource: Json,
  instruction: Instruction,
  parseUtc: ParseUtc,
): boolean {
  return aliases(resource, "updatedAt").some(
    (at) => parseUtc(at) !== parseUtc(instruction.effectiveAt),
  );
}

// deriveDriverOpsInstructions computes owned task proof_required effectiveAt
// as owned.startedAt ?? owned.acceptedAt ?? nowIso. Only check acceptedAt when
// startedAt is explicitly null so an omitted (redacted) startedAt cannot drift.
function conflictsWithOwnedInstructionVersion(
  resource: Json,
  instruction: Instruction,
  parseUtc: ParseUtc,
): boolean {
  const effective = parseUtc(instruction.effectiveAt);
  const started = aliases(resource, "startedAt");
  if (!started.length) return false;
  if (started.some((at) => at !== null)) {
    return started.some((at) => parseUtc(at) !== effective);
  }
  const accepted = aliases(resource, "acceptedAt");
  if (accepted.some((at) => at !== null)) {
    return accepted.some((at) => parseUtc(at) !== effective);
  }
  return false;
}

// deriveDriverOpsInstructions accepts either a degraded binding or a
// degraded/down adapter. Both projections must be present to rule out both
// causes. Never borrow health from a different summary at the same time.
function checkOfflineInstructionHealth(
  summary: Json,
  presence: Json,
  bindings: unknown[],
  instruction: Instruction,
  parseUtc: ParseUtc,
): string | null {
  for (const statuses of aliases(summary, "adapterStatuses")) {
    if (!Array.isArray(statuses)) continue;
    for (const entry of statuses as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const adapter = entry as Json;
      if (
        !aliases(adapter, "platformCode").includes(instruction.platformCode)
      ) {
        continue;
      }
      if (
        "status" in adapter &&
        adapter.status !== "degraded" &&
        adapter.status !== "down" &&
        bindings.some((state) => state !== "degraded")
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
      // deriveDriverOpsInstructions falls back only on a known null sync.
      // A redacted sync time could still take precedence over updatedAt.
      for (const at of aliases(adapter, "lastSyncAt")) {
        if (
          at === null
            ? includesInstruction(summary, instruction) &&
              conflictsWithInstructionVersion(presence, instruction, parseUtc)
            : parseUtc(at) !== parseUtc(instruction.effectiveAt)
        ) {
          return "INVALID_OPS_TIMELINE";
        }
      }
    }
  }
  return null;
}

type PresenceBindingKey =
  | "accountId"
  | "maskedAccountId"
  | "bindingEpoch"
  | "bindingState";
type PresenceBindingMap = Map<PresenceBindingKey, string | null>;

function mergePresenceBindingFields(
  obj: Json,
  binding: PresenceBindingMap,
): string | null {
  for (const key of [
    "accountId",
    "maskedAccountId",
    "bindingEpoch",
    "bindingState",
  ] as const) {
    for (const value of aliases(obj, key)) {
      if (
        typeof value !== "string" &&
        !(key === "bindingEpoch" && value === null)
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
      const normalized =
        value === null
          ? null
          : key === "accountId" || key === "bindingEpoch"
            ? (value as string).trim()
            : (value as string);
      if (normalized === "") {
        return "OPS_RESOURCE_MISMATCH";
      }
      if (binding.has(key) && binding.get(key) !== normalized) {
        return "OPS_RESOURCE_MISMATCH";
      }
      binding.set(key, normalized);
    }
  }
  return null;
}

function checkSummaryPresenceBinding(
  obj: Json,
  presenceSummary: Json | undefined,
  timeline: OpsTimeline,
): string | null {
  let summaryBinding: PresenceBindingMap;
  if (presenceSummary) {
    const summaries = (timeline.summaryBindings ??= new Map());
    summaryBinding = summaries.get(presenceSummary) ?? new Map();
    summaries.set(presenceSummary, summaryBinding);
  } else {
    summaryBinding = new Map();
  }
  return mergePresenceBindingFields(obj, summaryBinding);
}

function checkPresenceInstructionConsistency(
  obj: Json,
  presenceSummary: Json | undefined,
  bindings: unknown[],
  instruction: Instruction,
  parseUtc: ParseUtc,
): string | null {
  if (
    contradictsAction(obj, "go_offline") ||
    aliases(obj, "driverSelfServiceBinding").some((flag) => flag !== true)
  ) {
    return "OPS_ACTION_NOT_ENABLED";
  }
  if (
    ("status" in obj && obj.status !== "online") ||
    aliases(obj, "canReceiveOrders").some((flag) => flag !== false) ||
    bindings.some(
      (state) => state === "not_bound" || state === "bound_offline",
    ) ||
    aliases(obj, "accountId").some(
      (value) => typeof value !== "string" || value.trim() === "",
    ) ||
    aliases(obj, "maskedAccountId").some(
      (value) => typeof value !== "string" || value.trim() === "",
    )
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  const healthSummary = presenceSummary ?? obj;
  return checkOfflineInstructionHealth(
    healthSummary,
    obj,
    bindings,
    instruction,
    parseUtc,
  );
}

function checkPresenceResponse(
  { obj, meta, container, presenceSummary }: OpsResponseLayer,
  instruction: Instruction,
  timeline: OpsTimeline,
  parseUtc: ParseUtc,
  { relatedWrite, queried }: ResponseContext,
): string | null {
  const platformCodes = aliases(obj, "platformCode");
  const objDrivers = aliases(obj, "driverId");
  const summaryDrivers = presenceSummary
    ? aliases(presenceSummary, "driverId")
    : [];
  const drivers = [...objDrivers, ...summaryDrivers];
  // PlatformPresenceSummary.matchingSuppressions has a separate status.
  const suppressionStatus =
    aliases(obj, "suppressionId").length > 0 &&
    (obj.status === "active" || obj.status === "released");
  const isInstructionObj =
    "kind" in obj && aliases(obj, "instructionId").length > 0;
  const directResourceObj =
    !suppressionStatus &&
    !isInstructionObj &&
    container !== "readback" &&
    !("data" in obj);
  // PlatformPresenceSummary derives opsInstructions under summary.driverId.
  // A summary carrying this exact instruction version cannot belong to a
  // different driver, even when child presence rows omit or swap driverId.
  if (
    (presenceSummary &&
      includesInstructionVersion(presenceSummary, instruction, parseUtc) &&
      summaryDrivers.some((driver) => driver !== instruction.driverId)) ||
    (!suppressionStatus &&
      !isInstructionObj &&
      !("data" in obj) &&
      !platformCodes.length &&
      includesInstructionVersion(obj, instruction, parseUtc) &&
      objDrivers.some((driver) => driver !== instruction.driverId))
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  const sameDriver =
    drivers.includes(instruction.driverId) &&
    drivers.every((driver) => driver === instruction.driverId);
  const samePlatform =
    platformCodes.includes(instruction.platformCode) &&
    platformCodes.every((code) => code === instruction.platformCode);
  // A response at any time that carries this exact version of go_offline_required
  // must not contradict it on the same driver/platform resource in that response.
  const sameVersionInstruction =
    !relatedWrite &&
    directResourceObj &&
    samePlatform &&
    drivers.every((driver) => driver === instruction.driverId) &&
    (includesInstructionVersion(obj, instruction, parseUtc) ||
      includesInstructionVersion(presenceSummary, instruction, parseUtc));
  // deriveDriverOpsInstructions explicitly excludes status === "offline" when
  // deriving go_offline_required. Reject a summary or offline write that
  // carries this driver/platform's go_offline_required while already offline.
  if (
    directResourceObj &&
    (relatedWrite ||
      (obj.status === "offline" &&
        samePlatform &&
        (sameDriver || sameVersionInstruction))) &&
    (includesPlatformOfflineInstruction(obj, instruction) ||
      includesPlatformOfflineInstruction(presenceSummary, instruction))
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  const bindings = aliases(obj, "bindingState");
  if (sameVersionInstruction) {
    const issue = checkPresenceInstructionConsistency(
      obj,
      presenceSummary,
      bindings,
      instruction,
      parseUtc,
    );
    if (issue) return issue;
    const bindingIssue = checkSummaryPresenceBinding(
      obj,
      presenceSummary,
      timeline,
    );
    if (bindingIssue) return bindingIssue;
  } else if (
    !relatedWrite &&
    directResourceObj &&
    !platformCodes.length &&
    drivers.every((driver) => driver === instruction.driverId) &&
    includesInstructionVersion(obj, instruction, parseUtc) &&
    aliases(obj, "adapterStatuses").length > 0
  ) {
    const issue = checkOfflineInstructionHealth(
      obj,
      {},
      [],
      instruction,
      parseUtc,
    );
    if (issue) return issue;
  }
  // A separate request can report either the actionable presence at display
  // or the persisted result at readback, even in another capture's history.
  if (
    !relatedWrite &&
    ((queried !== timeline.shown && queried !== timeline.readbackAt) ||
      !drivers.includes(instruction.driverId) ||
      !platformCodes.includes(instruction.platformCode))
  ) {
    return null;
  }
  const atDisplay = !relatedWrite && queried === timeline.shown;
  const directResource =
    container === "resource" || (meta !== null && obj.meta === meta);
  if (
    platformCodes.some((code) => code !== instruction.platformCode) ||
    drivers.some((driver) => driver !== instruction.driverId) ||
    // The attachment wrapper has a separate readback status (e.g. confirmed).
    ("status" in obj &&
      !suppressionStatus &&
      container !== "readback" &&
      !("data" in obj) &&
      (platformCodes.length > 0 ||
        aliases(obj, "actionReceipt").length > 0 ||
        (relatedWrite && directResource)) &&
      obj.status !== (atDisplay ? "online" : "offline"))
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  // Neither an unhealthy presence prompting go_offline_required nor the
  // resulting offline record can receive orders.
  if (aliases(obj, "canReceiveOrders").some((flag) => flag !== false)) {
    return "OPS_RESOURCE_MISMATCH";
  }
  // Both the enabled action and setOffline require a bound account with
  // self-service enabled. A subsequent query may already reflect an unbind.
  if (atDisplay || relatedWrite) {
    if (bindings.includes("not_bound")) return "OPS_RESOURCE_MISMATCH";
    if (
      !suppressionStatus &&
      container !== "readback" &&
      !("data" in obj) &&
      (aliases(obj, "accountId").some(
        (value) => typeof value !== "string" || value.trim() === "",
      ) ||
        aliases(obj, "maskedAccountId").some(
          (value) => typeof value !== "string" || value.trim() === "",
        ))
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
    if (
      aliases(obj, "driverSelfServiceBinding").some((flag) => flag !== true)
    ) {
      return "OPS_ACTION_NOT_ENABLED";
    }
  }
  if (atDisplay) {
    if (bindings.includes("bound_offline")) {
      return "OPS_RESOURCE_MISMATCH";
    }
    if (contradictsAction(obj, "go_offline")) {
      return "OPS_ACTION_NOT_ENABLED";
    }
    if (!sameVersionInstruction && directResourceObj) {
      const bindingIssue = checkSummaryPresenceBinding(
        obj,
        presenceSummary,
        timeline,
      );
      if (bindingIssue) return bindingIssue;
    }
    return presenceSummary
      ? checkOfflineInstructionHealth(
          presenceSummary,
          obj,
          bindings,
          instruction,
          parseUtc,
        )
      : null;
  }
  if (bindings.some((state) => !offlineBindingStates.has(state))) {
    return "OPS_RESOURCE_MISMATCH";
  }

  // An independent read can describe a different binding or offline interval.
  if (!relatedWrite) return null;
  const directWriteResource = container !== "readback" && !("data" in obj);
  // setOffline writes one account and binding epoch and returns a single result.
  // Compare explicit binding fields across copies and same-request command
  // confirmation fields (expectedAccountId / expectedBindingEpoch).
  const binding = (timeline.offlineBinding ??= new Map());
  if (directWriteResource) {
    const bindingIssue = mergePresenceBindingFields(obj, binding);
    if (bindingIssue) return bindingIssue;
    for (const value of aliases(obj, "eligibility")) {
      if (
        value !== "eligible" &&
        value !== "ineligible" &&
        value !== "pending"
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
      if (
        timeline.offlineEligibility !== undefined &&
        timeline.offlineEligibility !== value
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
      timeline.offlineEligibility = value;
    }
    for (const value of aliases(obj, "reauthRequired")) {
      if (typeof value !== "boolean") {
        return "OPS_RESOURCE_MISMATCH";
      }
      if (
        timeline.offlineReauthRequired !== undefined &&
        timeline.offlineReauthRequired !== value
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
      timeline.offlineReauthRequired = value;
    }
  }
  if (!suppressionStatus && !isInstructionObj) {
    for (const [field, bindingKey] of [
      ["expectedAccountId", "accountId"],
      ["expectedBindingEpoch", "bindingEpoch"],
    ] as const) {
      for (const value of aliases(obj, field)) {
        if (
          typeof value !== "string" &&
          !(bindingKey === "bindingEpoch" && value === null)
        ) {
          return "OPS_RESOURCE_MISMATCH";
        }
        const normalized = value === null ? null : (value as string).trim();
        if (normalized === "") {
          return "OPS_RESOURCE_MISMATCH";
        }
        if (binding.has(bindingKey) && binding.get(bindingKey) !== normalized) {
          return "OPS_RESOURCE_MISMATCH";
        }
        binding.set(bindingKey, normalized);
      }
    }
  }
  // buildAvailableActions for a bound offline presence can offer go_online
  // (possibly disabled) and unbind. Redaction may omit either or both.
  // Any non-bound_offline binding state, ineligible status, or reauthRequired
  // disables go_online and must agree with computeBindingState.
  const recordedBinding = timeline.offlineBinding?.get("bindingState");
  if (
    (timeline.offlineEligibility === "ineligible" &&
      recordedBinding !== undefined &&
      recordedBinding !== "suspended" &&
      recordedBinding !== "incident_hold") ||
    (timeline.offlineEligibility !== undefined &&
      timeline.offlineEligibility !== "ineligible" &&
      (recordedBinding === "suspended" ||
        recordedBinding === "incident_hold")) ||
    (timeline.offlineReauthRequired === true &&
      recordedBinding !== undefined &&
      recordedBinding !== "reauth_required" &&
      recordedBinding !== "suspended" &&
      recordedBinding !== "incident_hold") ||
    (timeline.offlineReauthRequired === false &&
      recordedBinding === "reauth_required")
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  const blocksGoOnline =
    bindings.some((state) => state !== "bound_offline") ||
    (recordedBinding !== undefined && recordedBinding !== "bound_offline") ||
    timeline.offlineEligibility === "ineligible" ||
    timeline.offlineReauthRequired === true;
  if (!isInstructionObj) {
    for (const actions of aliases(obj, "availableActions")) {
      if (
        !Array.isArray(actions) ||
        actions.some(
          (item: unknown) =>
            !item ||
            typeof item !== "object" ||
            !("action" in item) ||
            (item.action !== "go_online" && item.action !== "unbind"),
        )
      ) {
        return "OPS_ACTION_NOT_ENABLED";
      }
      if (
        actions.some(
          (item: unknown) =>
            !!item &&
            typeof item === "object" &&
            (item as Json).action === "go_online" &&
            (item as Json).enabled === true,
        )
      ) {
        timeline.offlineGoOnlineEnabled = true;
      }
    }
  }
  if (blocksGoOnline && timeline.offlineGoOnlineEnabled) {
    return "OPS_ACTION_NOT_ENABLED";
  }
  // setOffline persists lastOfflineAt before the controller issues the receipt.
  for (const raw of aliases(obj, "lastOfflineAt")) {
    const offlineAt = parseUtc(raw);
    if (
      offlineAt === null ||
      offlineAt < timeline.submitted ||
      offlineAt > timeline.created ||
      (timeline.offlineAt !== undefined && timeline.offlineAt !== offlineAt) ||
      (typeof timeline.offlineLastOnlineAt === "bigint" &&
        timeline.offlineLastOnlineAt > offlineAt)
    ) {
      return "INVALID_OPS_READBACK_TIMELINE";
    }
    timeline.offlineAt = offlineAt;
  }
  // setOffline updates DB updated_at with NOW() before the controller issues
  // the receipt and response. Do not require equality with lastOfflineAt.
  if (directWriteResource) {
    const responseAt = meta ? parseUtc(meta.timestamp) : timeline.created;
    for (const raw of aliases(obj, "updatedAt")) {
      const updatedAt = parseUtc(raw);
      if (
        updatedAt === null ||
        updatedAt < timeline.submitted ||
        responseAt === null ||
        updatedAt > responseAt ||
        (timeline.offlineUpdatedAt !== undefined &&
          timeline.offlineUpdatedAt !== updatedAt) ||
        (typeof timeline.offlineLastOnlineAt === "bigint" &&
          timeline.offlineLastOnlineAt > updatedAt)
      ) {
        return "INVALID_OPS_READBACK_TIMELINE";
      }
      timeline.offlineUpdatedAt = updatedAt;
    }
    // setOffline preserves any prior lastOnlineAt (nullable), which cannot be
    // later than the offline write, audit receipt, or API response.
    for (const raw of aliases(obj, "lastOnlineAt")) {
      if (raw === null) {
        if (
          timeline.offlineLastOnlineAt !== undefined &&
          timeline.offlineLastOnlineAt !== null
        ) {
          return "INVALID_OPS_READBACK_TIMELINE";
        }
        timeline.offlineLastOnlineAt = null;
        continue;
      }
      const onlineAt = parseUtc(raw);
      if (
        onlineAt === null ||
        responseAt === null ||
        onlineAt > timeline.created ||
        onlineAt > responseAt ||
        (timeline.offlineAt !== undefined && onlineAt > timeline.offlineAt) ||
        (timeline.offlineUpdatedAt !== undefined &&
          onlineAt > timeline.offlineUpdatedAt) ||
        (timeline.offlineLastOnlineAt !== undefined &&
          timeline.offlineLastOnlineAt !== onlineAt)
      ) {
        return "INVALID_OPS_READBACK_TIMELINE";
      }
      timeline.offlineLastOnlineAt = onlineAt;
    }
  }
  return null;
}

function taskStatuses({ obj, container }: OpsResponseLayer): unknown[] {
  // The write returns DriverTaskRecord. Its status belongs to the task,
  // unlike the attachment's "confirmed" or a nested compliance gate's status.
  const statuses = ["taskStatus", "localStatus", "orderStatus"].flatMap((key) =>
    aliases(obj, key),
  );
  if (
    "status" in obj &&
    container !== "readback" &&
    (container === "resource" ||
      aliases(obj, "taskId").length > 0 ||
      aliases(obj, "orderId").length > 0 ||
      aliases(obj, "actionReceipt").length > 0)
  ) {
    statuses.push(obj.status);
  }
  return statuses;
}

const unsuccessfulTerminalStatuses = new Set<unknown>(
  Object.entries(DRIVER_TASK_TRANSITIONS)
    .filter(([status, next]) => status !== "completed" && !next.length)
    .map(([status]) => status),
);

interface OpsTimeline {
  shown: bigint;
  submitted: bigint;
  created: bigint;
  displayed: bigint;
  readbackAt: bigint;
  completedAt?: bigint;
  offlineAt?: bigint;
  offlineUpdatedAt?: bigint;
  offlineLastOnlineAt?: bigint | null;
  offlineBinding?: PresenceBindingMap;
  summaryBindings?: Map<Json, PresenceBindingMap>;
  offlineEligibility?: "eligible" | "ineligible" | "pending";
  offlineReauthRequired?: boolean;
  offlineGoOnlineEnabled?: boolean;
  lastIncompleteAt?: bigint;
}

function checkInstructionFields(
  obj: Json,
  detail: OpsDetail,
  timeline: OpsTimeline,
  parseUtc: ParseUtc,
): string | null {
  const { value } = detail.instruction;
  const effective = parseUtc(value.effectiveAt);
  const starts = aliases(obj, "effectiveAt").map(parseUtc);
  for (const key of [
    "instructionId",
    "kind",
    "severity",
    "driverId",
    "taskId",
    "orderId",
    "platformCode",
  ] as const) {
    if (
      aliases(obj, key).some(
        (field) => (field ?? null) !== (value[key] ?? null),
      )
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
  }
  if (starts.some((start) => start === null || start !== effective)) {
    return "INVALID_OPS_TIMELINE";
  }
  for (const raw of aliases(obj, "expiresAt")) {
    const end = parseUtc(raw);
    if (
      (raw !== null && (end === null || end <= timeline.submitted)) ||
      (value.expiresAt !== undefined && end !== parseUtc(value.expiresAt))
    ) {
      return "INVALID_OPS_TIMELINE";
    }
  }
  return contradictsAction(obj, detail.screen.action, true)
    ? "OPS_ACTION_NOT_ENABLED"
    : null;
}

function checkRetainedInstruction(
  obj: Json,
  detail: OpsDetail,
  queried: bigint | null | undefined,
  timeline: OpsTimeline,
  parseUtc: ParseUtc,
): string | null {
  const { value } = detail.instruction;
  // IDs are derived from the resource and kind and can recur. A different
  // query identifies this version only when effectiveAt also agrees.
  const effective = parseUtc(value.effectiveAt);
  const starts = aliases(obj, "effectiveAt").map(parseUtc);
  if (queried !== timeline.shown && !starts.includes(effective)) return null;
  return checkInstructionFields(obj, detail, timeline, parseUtc);
}

function checkProofInstructionConsistency(
  layer: OpsResponseLayer,
  statuses: unknown[],
  instruction: Instruction,
  parseUtc: ParseUtc,
  checkVersion: boolean,
): string | null {
  const { obj } = layer;
  if (contradictsAction(obj, "complete")) return "OPS_ACTION_NOT_ENABLED";
  if (!checkVersion) return null;
  // A UnifiedDriverTaskView derives proof_required from localStatus and
  // updatedAt. Owned task records use status and startedAt/acceptedAt.
  const localStatuses = aliases(obj, "localStatus");
  if (
    localStatuses.includes("proof_pending") &&
    conflictsWithInstructionVersion(obj, instruction, parseUtc)
  ) {
    return "INVALID_OPS_TIMELINE";
  }
  if (
    !localStatuses.length &&
    statuses.includes("proof_pending") &&
    aliases(obj, "driverId").every((id) => id === instruction.driverId)
  ) {
    // deriveDriverOpsInstructions copies owned.sourcePlatform and emits no
    // complete action when it is non-null. Only a null sourcePlatform on
    // DriverTaskRecord can produce this enabled complete instruction.
    if (
      !aliases(obj, "orderDomain").length &&
      aliases(obj, "sourcePlatform").some((code) => code !== null)
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
    if (conflictsWithOwnedInstructionVersion(obj, instruction, parseUtc)) {
      return "INVALID_OPS_TIMELINE";
    }
  }
  return null;
}

function checkProofResponse(
  layer: OpsResponseLayer,
  instruction: Instruction,
  timeline: OpsTimeline,
  parseUtc: ParseUtc,
  { sameCapture, relatedWrite, queried }: ResponseContext,
): string | null {
  const { obj, meta } = layer;
  const taskIds = aliases(obj, "taskId");
  const orderIds = aliases(obj, "orderId");
  // reassignDispatch cancels the old task and keeps the order. An explicit
  // task ID takes precedence on a query. A write must match all supplied IDs.
  const sameTask =
    relatedWrite ||
    taskIds.includes(instruction.taskId) ||
    (!taskIds.length && orderIds.includes(instruction.orderId));
  // Only the capture and its readback can describe the proof's origin
  // implicitly. List items and platform summaries have their own identities.
  const captureOrigin =
    sameCapture &&
    (obj === layer.source || layer.container === "readback") &&
    !taskIds.length &&
    !orderIds.length;
  const isInstructionObj =
    "kind" in obj && aliases(obj, "instructionId").length > 0;
  if (!sameTask && !captureOrigin) {
    const carriesThisInstruction =
      !relatedWrite &&
      !isInstructionObj &&
      layer.container !== "readback" &&
      !("data" in obj) &&
      (includesInstructionVersion(obj, instruction, parseUtc) ||
        (queried === timeline.shown && includesInstruction(obj, instruction)));
    if (
      carriesThisInstruction &&
      (taskIds.some((id) => id !== instruction.taskId) ||
        orderIds.some((id) => id !== instruction.orderId) ||
        aliases(obj, "driverId").some((id) => id !== instruction.driverId) ||
        aliases(obj, "orderDomain").some((domain) => domain !== "owned") ||
        aliases(obj, "sourcePlatform").some(
          (code) => code !== null && code !== "drts",
        ) ||
        aliases(obj, "platformCode").some(
          (code) => code !== null && code !== "drts",
        ))
    ) {
      return "OPS_RESOURCE_MISMATCH";
    }
    return null;
  }

  // UnifiedDriverTaskView uses owned/drts. DriverTaskRecord can have
  // a null sourcePlatform. A forwarded mirror cannot execute complete.
  if (
    aliases(obj, "orderDomain").some((domain) => domain !== "owned") ||
    aliases(obj, "sourcePlatform").some(
      (code) => code !== null && code !== "drts",
    ) ||
    (sameTask &&
      aliases(obj, "platformCode").some(
        (code) => code !== null && code !== "drts",
      ))
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  if (!sameTask) return null;

  const statuses = taskStatuses(layer);
  if (!relatedWrite && queried === timeline.shown) {
    const sameResponseInstruction =
      includesInstruction(obj, instruction) ||
      includesInstruction(layer.taskSummary, instruction);
    const issue = checkProofInstructionConsistency(
      layer,
      statuses,
      instruction,
      parseUtc,
      sameResponseInstruction,
    );
    if (issue) return issue;
  }

  const incomplete = statuses.some((status) => status !== "completed");
  if (
    taskIds.some((id) => id !== instruction.taskId) ||
    orderIds.some((id) => id !== instruction.orderId) ||
    aliases(obj, "driverId").some((id) => id !== instruction.driverId) ||
    (relatedWrite && incomplete)
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }

  // deriveDriverOpsInstructions emits proof_required only when the task is
  // proof_pending; any other same-response status (e.g. on_trip or completed)
  // or a completed write cannot carry this task's proof_required instruction.
  const completedResponse =
    statuses.includes("completed") ||
    (relatedWrite &&
      !isInstructionObj &&
      layer.container !== "readback" &&
      !("data" in obj));
  const nonProofPendingStatus =
    !isInstructionObj && statuses.some((status) => status !== "proof_pending");
  if (
    (nonProofPendingStatus || completedResponse || relatedWrite) &&
    (includesTaskProofInstruction(obj, instruction) ||
      includesTaskProofInstruction(layer.taskSummary, instruction))
  ) {
    return "INVALID_TASK_STATUS_TRANSITION";
  }
  if (
    completedResponse &&
    !isInstructionObj &&
    (aliases(obj, "availableActions").some(
      (actions) => !Array.isArray(actions) || actions.length > 0,
    ) ||
      aliases(obj, "allowedActions").some(
        (allowed) => !Array.isArray(allowed) || allowed.length > 0,
      ))
  ) {
    return "OPS_ACTION_NOT_ENABLED";
  }
  if (
    !relatedWrite &&
    !isInstructionObj &&
    queried !== timeline.shown &&
    (includesInstructionVersion(obj, instruction, parseUtc) ||
      includesInstructionVersion(layer.taskSummary, instruction, parseUtc))
  ) {
    const issue = checkProofInstructionConsistency(
      layer,
      statuses,
      instruction,
      parseUtc,
      true,
    );
    if (issue) return issue;
  }

  // Historical snapshots may predate the enclosing capture or be listed
  // out of order. Compare the latest incomplete snapshot after collecting
  // all explicit completion times, even if they come from another response.
  if (!relatedWrite && statuses.length) {
    // deriveDriverOpsInstructions emits proof_required only in proof_pending.
    // Once shown, the only path to this receipt is proof_pending → completed.
    // A cancelled or rejected task cannot enter that path at any time.
    if (
      statuses.some(
        (status) =>
          unsuccessfulTerminalStatuses.has(status) ||
          (queried != null &&
            queried >= timeline.shown &&
            status !== "proof_pending" &&
            status !== "completed"),
      )
    ) {
      return "INVALID_TASK_STATUS_TRANSITION";
    }
    if (
      (meta && "timestamp" in meta && queried === null) ||
      (queried != null &&
        queried < timeline.displayed &&
        statuses.includes("completed"))
    ) {
      return "INVALID_OPS_READBACK_TIMELINE";
    }
    if (
      queried != null &&
      incomplete &&
      (timeline.lastIncompleteAt === undefined ||
        queried > timeline.lastIncompleteAt)
    ) {
      timeline.lastIncompleteAt = queried;
    }
  }

  // Trip submits completedAt with the command. finalizeCompletion persists
  // that value before the audit used to construct the successful receipt.
  for (const raw of [
    ...aliases(obj, "completedAt"),
    ...aliases(obj, "completedAtUtc"),
  ]) {
    if (
      raw === null &&
      !relatedWrite &&
      !statuses.includes("completed") &&
      (queried == null || queried < timeline.created)
    ) {
      continue;
    }
    const completed = parseUtc(raw);
    if (
      completed === null ||
      incomplete ||
      completed <= timeline.shown ||
      completed < timeline.submitted ||
      completed > timeline.created ||
      (queried != null && completed > queried)
    ) {
      return "INVALID_TASK_STATUS_TRANSITION";
    }
    if (
      timeline.completedAt !== undefined &&
      timeline.completedAt !== completed
    ) {
      return "INCONSISTENT_TASK_COMPLETED_AT";
    }
    timeline.completedAt = completed;
  }
  return null;
}

function sharesReceiptId(ids: unknown[], receipt: Json): boolean {
  return ids.some(
    (id) =>
      id === receipt.actionId ||
      id === receipt.auditId ||
      id === receipt.requestId,
  );
}

// Both controllers project these optional fields from one audit log. Keep
// only explicit values for this receipt. A null tenant is distinct from an
// omitted tenant. Never write these values to the result or error messages.
type AuditIdentity = Map<"actorType" | "tenantId", string | null>;

interface RetainedContext {
  receipt: Json;
  detail: OpsDetail;
  identity: AuditIdentity;
  timeline: OpsTimeline;
  parseUtc: ParseUtc;
  hasDeferredRetryableAttempt: boolean;
  hasSuccessfulWriteResponse: boolean;
}

// platform-presence.controller.ts resolves driver_user/system to "system".
// owned-mobility.controller.ts can reuse complete_trip ("ops_user") or
// fall back to resolveAuditLogActorType ("system").
function allowedReceiptActorTypes(
  action: OpsDetail["screen"]["action"],
): readonly string[] {
  return action === "complete" ? ["system", "ops_user"] : ["system"];
}

function matchesAuditIdentity(
  fields: Json,
  identity: AuditIdentity,
  action: OpsDetail["screen"]["action"],
): boolean {
  const allowedActorTypes = allowedReceiptActorTypes(action);
  for (const key of ["actorType", "tenantId"] as const) {
    for (const value of aliases(fields, key)) {
      if (
        typeof value !== "string" &&
        !(key === "tenantId" && value === null)
      ) {
        return false;
      }
      if (
        key === "actorType" &&
        (typeof value !== "string" || !allowedActorTypes.includes(value))
      ) {
        return false;
      }
      if (identity.has(key) && identity.get(key) !== value) return false;
      identity.set(key, value);
    }
  }
  return true;
}

// DriverActionReceiptBanner exposes only actionId, auditId and status. Join
// the screen, its banner and any sibling instruction from the same ops_detail
// group before checking any projection: the request can identify a replaced
// banner and the banner can identify a wrong screen or swapped instruction.
function checkRetainedScreen(
  layer: OpsResponseLayer,
  { receipt, detail, identity, timeline, parseUtc }: RetainedContext,
  sameCapture: boolean,
): string | null {
  const { obj, source, observedAtUs, meta } = layer;
  const { screen, instruction } = detail;
  const isOpsDetailGroup =
    layer.container === "ops_detail" ||
    ("screen" in obj && "instruction" in obj);
  const opsDetailNode = isOpsDetailGroup ? obj : (layer.opsDetail ?? null);
  const parts: Json[] = [];
  if (isOpsDetailGroup) {
    parts.push(obj);
    const screenNode = isRecord(obj.screen) ? obj.screen : null;
    if (screenNode) parts.push(screenNode);
    const bannerNode =
      screenNode && isRecord(screenNode.banner)
        ? screenNode.banner
        : isRecord(obj.banner)
          ? obj.banner
          : null;
    if (bannerNode) parts.push(bannerNode);
  } else {
    parts.push(obj);
    if (isRecord(obj.banner)) parts.push(obj.banner);
  }
  const ids = parts.flatMap((part) =>
    ["actionId", "auditId", "requestId"].flatMap((key) => aliases(part, key)),
  );
  if (!sharesReceiptId(ids, receipt)) return null;
  if (
    !sameCapture ||
    layer.enclosingCaptureConflict ||
    (meta && conflictsWithOpsCapture(meta, screen)) ||
    (opsDetailNode && conflictsWithOpsCapture(opsDetailNode, screen))
  ) {
    return "OPS_CAPTURE_MISMATCH";
  }
  for (const part of parts) {
    if (conflictsWithOpsCapture(part, screen)) return "OPS_CAPTURE_MISMATCH";
    for (const key of [
      "instructionId",
      "driverId",
      "surface",
      "action",
      "resourceType",
      "resourceId",
    ] as const) {
      if (aliases(part, key).some((value) => value !== screen[key])) {
        return "OPS_RESOURCE_MISMATCH";
      }
    }
    for (const key of ["taskId", "orderId", "platformCode"] as const) {
      if (
        aliases(part, key).some(
          (value) => (value ?? null) !== (instruction.value[key] ?? null),
        )
      ) {
        return "OPS_RESOURCE_MISMATCH";
      }
    }
    for (const key of [
      "actionId",
      "auditId",
      "requestId",
      "status",
      "actorId",
      "actionName",
    ] as const) {
      if (aliases(part, key).some((value) => value !== receipt[key])) {
        return "OPS_RECEIPT_MISMATCH";
      }
    }
    if (!matchesAuditIdentity(part, identity, screen.action)) {
      return "OPS_RECEIPT_MISMATCH";
    }
    for (const [key, time] of [
      ["submittedAt", timeline.submitted],
      ["displayedAt", timeline.displayed],
      ["createdAt", timeline.created],
    ] as const) {
      if (aliases(part, key).some((value) => parseUtc(value) !== time)) {
        return "INVALID_OPS_TIMELINE";
      }
    }
  }
  if (
    opsDetailNode &&
    "instruction" in opsDetailNode &&
    opsDetailNode.instruction !== undefined
  ) {
    if (!isRecord(opsDetailNode.instruction)) return "INVALID_OPS_INSTRUCTION";
    const inst = opsDetailNode.instruction;
    if (conflictsWithOpsCapture(inst, screen)) return "OPS_CAPTURE_MISMATCH";
    if (
      aliases(inst, "observedAt").some((at) => parseUtc(at) !== timeline.shown)
    ) {
      return "INVALID_OPS_TIMELINE";
    }
    const instIssue = checkInstructionFields(inst, detail, timeline, parseUtc);
    if (instIssue) return instIssue;
    if ("value" in inst && inst.value !== undefined) {
      if (!isRecord(inst.value)) return "INVALID_OPS_INSTRUCTION";
      if (conflictsWithOpsCapture(inst.value, screen)) {
        return "OPS_CAPTURE_MISMATCH";
      }
      const valueIssue = checkInstructionFields(
        inst.value,
        detail,
        timeline,
        parseUtc,
      );
      if (valueIssue) return valueIssue;
    }
  }
  const { displayed } = timeline;
  const end = parseUtc(source?.UTC_end);
  return (end !== null && end < displayed) ||
    (observedAtUs != null && observedAtUs < displayed)
    ? "INVALID_OPS_READBACK_TIMELINE"
    : null;
}

function checkPriorRetryableCompletionAttempt(
  layer: OpsResponseLayer,
  context: RetainedContext,
  sameCapture: boolean,
  copies: unknown[],
  ui: boolean,
  standaloneReceipt: boolean,
  hasAction: boolean,
  hasAudit: boolean,
): string | null {
  const { detail, timeline, parseUtc } = context;
  const { obj, meta, source } = layer;
  const instruction = detail.instruction.value;
  if (
    !sameCapture ||
    layer.enclosingCaptureConflict ||
    conflictsWithOpsCapture(obj, detail.screen) ||
    (meta && conflictsWithOpsCapture(meta, detail.screen))
  ) {
    return "OPS_CAPTURE_MISMATCH";
  }
  if (detail.screen.action !== "complete") {
    return "OPS_RECEIPT_MISMATCH";
  }
  if (
    copies.length > 0 ||
    ui ||
    standaloneReceipt ||
    hasAction ||
    hasAudit ||
    "banner" in obj ||
    layer.container === "resource" ||
    layer.container === "readback" ||
    ("data" in obj && obj.data !== null && obj.data !== undefined) ||
    "state" in obj ||
    (meta != null && "state" in meta) ||
    aliases(obj, "status").length > 0 ||
    aliases(obj, "localStatus").length > 0 ||
    aliases(obj, "completedAt").length > 0 ||
    aliases(obj, "completedAtUtc").length > 0 ||
    (meta != null &&
      (aliases(meta, "status").length > 0 ||
        aliases(meta, "localStatus").length > 0))
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  const bodyRecords = extractHttpBodyRecords(obj);
  for (const bodyRec of bodyRecords) {
    if (
      aliases(bodyRec, "actionReceipt").length > 0 ||
      aliases(bodyRec, "actionId").length > 0 ||
      aliases(bodyRec, "auditId").length > 0 ||
      "banner" in bodyRec ||
      ("data" in bodyRec &&
        bodyRec.data !== null &&
        bodyRec.data !== undefined) ||
      "state" in bodyRec ||
      aliases(bodyRec, "status").length > 0 ||
      aliases(bodyRec, "localStatus").length > 0 ||
      aliases(bodyRec, "completedAt").length > 0 ||
      aliases(bodyRec, "completedAtUtc").length > 0 ||
      (isRecord(bodyRec.meta) &&
        (aliases(bodyRec.meta, "actionReceipt").length > 0 ||
          "state" in bodyRec.meta ||
          aliases(bodyRec.meta, "status").length > 0 ||
          aliases(bodyRec.meta, "localStatus").length > 0))
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
  }
  const metaRequests = meta ? aliases(meta, "requestId") : [];
  const objRequests = aliases(obj, "requestId");
  const enclosingRequests = layer.enclosingRequestIds ?? [];
  const bodyRequests = bodyRecords.flatMap((bodyRec) => [
    ...aliases(bodyRec, "requestId"),
    ...(isRecord(bodyRec.meta) ? aliases(bodyRec.meta, "requestId") : []),
  ]);
  const allRequests = [
    ...metaRequests,
    ...objRequests,
    ...enclosingRequests,
    ...bodyRequests,
  ];
  const scopedEnvelopeRequest =
    allRequests.length === 0 &&
    layer.envelopeErrorRequestId === detail.screen.requestId;
  if (
    (!scopedEnvelopeRequest && allRequests.length === 0) ||
    allRequests.some((req) => req !== detail.screen.requestId)
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  if (aliases(obj, "instructionId").length > 0) {
    return "OPS_RECEIPT_MISMATCH";
  }
  if (
    aliases(obj, "taskId").some((id) => id !== instruction.taskId) ||
    aliases(obj, "orderId").some((id) => id !== instruction.orderId) ||
    aliases(obj, "driverId").some((id) => id !== instruction.driverId) ||
    aliases(obj, "orderDomain").some((domain) => domain !== "owned") ||
    aliases(obj, "sourcePlatform").some(
      (code) => code !== null && code !== "drts",
    ) ||
    aliases(obj, "platformCode").some(
      (code) => code !== null && code !== "drts",
    )
  ) {
    return "OPS_RESOURCE_MISMATCH";
  }
  if (layer.envelopeError === true && layer.envelopeErrorRetryable !== true) {
    return "OPS_RECEIPT_MISMATCH";
  }
  if (
    hasApiEnvelopeError(obj, meta) &&
    !isRetryableApiEnvelopeError(obj, meta)
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  const objObservedRaw = aliases(obj, "observedAtUtc");
  const objTsRaw =
    "timestamp" in obj && obj.timestamp !== undefined ? [obj.timestamp] : [];
  const metaObservedRaw = meta ? aliases(meta, "observedAtUtc") : [];
  const metaTsRaw =
    meta && "timestamp" in meta && meta.timestamp !== undefined
      ? [meta.timestamp]
      : [];
  const enclosingTsRaw = layer.enclosingResponseTimestamps ?? [];
  const bodyObservedRaw = bodyRecords.flatMap((bodyRec) => [
    ...aliases(bodyRec, "observedAtUtc"),
    ...(isRecord(bodyRec.meta) ? aliases(bodyRec.meta, "observedAtUtc") : []),
  ]);
  const bodyTsRaw = bodyRecords.flatMap((bodyRec) => [
    ...("timestamp" in bodyRec && bodyRec.timestamp !== undefined
      ? [bodyRec.timestamp]
      : []),
    ...(isRecord(bodyRec.meta) &&
    "timestamp" in bodyRec.meta &&
    bodyRec.meta.timestamp !== undefined
      ? [bodyRec.meta.timestamp]
      : []),
  ]);
  const parseAll = (raws: unknown[]): bigint[] | null => {
    const out: bigint[] = [];
    for (const raw of raws) {
      const parsed = parseUtc(raw);
      if (parsed === null) return null;
      out.push(parsed);
    }
    return out;
  };
  const parsedObjObserved = parseAll(objObservedRaw);
  const parsedObjTs = parseAll(objTsRaw);
  const parsedMetaObserved = parseAll(metaObservedRaw);
  const parsedMetaTs = parseAll(metaTsRaw);
  const parsedEnclosingTs = parseAll(enclosingTsRaw);
  const parsedBodyObserved = parseAll(bodyObservedRaw);
  const parsedBodyTs = parseAll(bodyTsRaw);
  if (
    parsedObjObserved === null ||
    parsedObjTs === null ||
    parsedMetaObserved === null ||
    parsedMetaTs === null ||
    parsedEnclosingTs === null ||
    parsedBodyObserved === null ||
    parsedBodyTs === null ||
    (parsedObjObserved.length > 1 && new Set(parsedObjObserved).size !== 1) ||
    (parsedMetaObserved.length > 1 && new Set(parsedMetaObserved).size !== 1) ||
    (parsedBodyObserved.length > 1 && new Set(parsedBodyObserved).size !== 1)
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  const end = parseUtc(source?.UTC_end);
  const explicitTimes = [
    ...parsedObjObserved,
    ...parsedObjTs,
    ...parsedMetaObserved,
    ...parsedMetaTs,
    ...parsedEnclosingTs,
    ...parsedBodyObserved,
    ...parsedBodyTs,
  ];
  if (explicitTimes.length > 0) {
    for (const ts of explicitTimes) {
      if (
        ts < timeline.submitted ||
        ts >= timeline.created ||
        (end !== null && ts > end) ||
        (layer.observedAtUs != null && ts > layer.observedAtUs)
      ) {
        return "OPS_RECEIPT_MISMATCH";
      }
    }
    if (
      parsedMetaTs.length > 0 &&
      parsedObjObserved.length > 0 &&
      parsedMetaTs[0]! > parsedObjObserved[0]!
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
  } else {
    if (
      layer.observedAtUs == null ||
      layer.observedAtUs < timeline.submitted ||
      layer.observedAtUs >= timeline.created ||
      (end !== null && layer.observedAtUs > end)
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
  }
  return null;
}

function checkRetainedResponse(
  layer: OpsResponseLayer,
  context: RetainedContext,
): string | null {
  const { receipt, detail, identity, timeline, parseUtc } = context;
  const { created, displayed } = timeline;
  const { obj, meta, source } = layer;
  const instruction = detail.instruction.value;
  const sameCapture = !source || matchesCapture(source, detail.screen);
  const expectedState =
    instruction.kind === "proof_required" ? "completed" : "offline";
  const metaRequests = meta ? aliases(meta, "requestId") : [];
  const objRequests = aliases(obj, "requestId");
  const enclosingRequests = layer.enclosingRequestIds ?? [];
  const allLayerRequests = [
    ...metaRequests,
    ...objRequests,
    ...enclosingRequests,
  ];
  if (
    allLayerRequests.includes(detail.screen.requestId) &&
    allLayerRequests.some((request) => request !== detail.screen.requestId)
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  let relatedWrite = matchesOpsRequest(meta, detail.screen.requestId);
  let matchedObjReceiptCopy = false;
  const objCopies = aliases(obj, "actionReceipt");
  const hasAction = aliases(obj, "actionId").length > 0;
  const hasAudit = aliases(obj, "auditId").length > 0;
  const isOpsDetailGroup =
    layer.container === "ops_detail" ||
    ("screen" in obj && "instruction" in obj);
  const ui =
    isOpsDetailGroup ||
    layer.container === "screen" ||
    layer.container === "banner";
  const standaloneReceipt =
    !ui && hasAction && hasAudit && aliases(obj, "resourceId").length > 0;
  if (
    ui ||
    "banner" in obj ||
    (!standaloneReceipt && (hasAction || hasAudit))
  ) {
    const issue = checkRetainedScreen(layer, context, sameCapture);
    if (issue) return issue;
  }
  const copyEntries: Array<{ raw: unknown; fromObjField: boolean }> =
    objCopies.map((raw) => ({ raw, fromObjField: true }));
  if (standaloneReceipt) {
    copyEntries.push({ raw: obj, fromObjField: false });
  }
  // A nested ComplianceGateRecord also has a state and inherits the API
  // request metadata. Only compare state on the receipt and its resource.
  const carriesState =
    copyEntries.length > 0 || layer.container !== "other" || obj.meta === meta;
  // ApiSuccessEnvelope also permits the receipt on meta itself.
  if (meta) {
    for (const raw of aliases(meta, "actionReceipt")) {
      copyEntries.push({ raw, fromObjField: false });
    }
  }
  const copies = copyEntries.map((entry) => entry.raw);
  for (const { raw, fromObjField } of copyEntries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      if (sameCapture) return "OPS_RECEIPT_MISMATCH";
      continue;
    }
    const fields = raw as Json;
    const requests = allLayerRequests;
    // A separate write (e.g. accepting the task) can appear in the same
    // capture. Any shared request, action or audit ID binds this copy.
    const actions = aliases(fields, "actionId");
    const audits = aliases(fields, "auditId");
    const ids = [
      ...actions,
      ...audits,
      ...aliases(fields, "requestId"),
      ...requests,
    ];
    if (!sharesReceiptId(ids, receipt)) {
      if (!sameCapture) continue;
      // An incomplete copy cannot establish that it belongs to another write.
      if (
        actions.length &&
        audits.length &&
        ids.every((id) => typeof id === "string" && id.trim() !== "") &&
        (!aliases(fields, "actionName").includes(receipt.actionName) ||
          aliases(fields, "resourceId").some((id) => id !== receipt.resourceId))
      ) {
        continue;
      }
    }
    if (
      (meta && metaRequests.length === 0) ||
      requests.some((request) => request !== receipt.requestId)
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
    for (const [key, value] of Object.entries(receipt)) {
      const values = aliases(fields, key);
      if (!values.length || values.some((copy) => copy !== value)) {
        return "OPS_RECEIPT_MISMATCH";
      }
    }
    if (!matchesAuditIdentity(fields, identity, detail.screen.action)) {
      return "OPS_RECEIPT_MISMATCH";
    }
    if (conflictsWithOpsCapture(fields, detail.screen)) {
      return "OPS_CAPTURE_MISMATCH";
    }
    if ("state" in fields && fields.state !== expectedState) {
      return "OPS_RECEIPT_MISMATCH";
    }
    relatedWrite = true;
    if (fromObjField) {
      matchedObjReceiptCopy = true;
    }
  }
  if (relatedWrite) {
    if (
      !sameCapture ||
      layer.enclosingCaptureConflict ||
      conflictsWithOpsCapture(obj, detail.screen) ||
      (meta && conflictsWithOpsCapture(meta, detail.screen))
    ) {
      return "OPS_CAPTURE_MISMATCH";
    }
    if (
      objRequests.some((request) => request !== receipt.requestId) ||
      metaRequests.some((request) => request !== receipt.requestId) ||
      enclosingRequests.some((request) => request !== receipt.requestId)
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
    if (
      (carriesState && "state" in obj && obj.state !== expectedState) ||
      (meta && "state" in meta && meta.state !== expectedState)
    ) {
      return "OPS_RECEIPT_MISMATCH";
    }
  }
  const hasEnvelopeError =
    layer.envelopeError === true || hasApiEnvelopeError(obj, meta);
  if (
    hasEnvelopeError &&
    (relatedWrite ||
      objRequests.includes(detail.screen.requestId) ||
      enclosingRequests.includes(detail.screen.requestId) ||
      layer.envelopeErrorRequestId === detail.screen.requestId)
  ) {
    const retryIssue = checkPriorRetryableCompletionAttempt(
      layer,
      context,
      sameCapture,
      copies,
      ui,
      standaloneReceipt,
      hasAction,
      hasAudit,
    );
    if (retryIssue) return retryIssue;
    context.hasDeferredRetryableAttempt = true;
    return null;
  }
  const queried =
    meta && "timestamp" in meta ? parseUtc(meta.timestamp) : layer.observedAtUs;
  const instructionIds = aliases(obj, "instructionId");
  if (instructionIds.includes(instruction.instructionId)) {
    const issue = checkRetainedInstruction(
      obj,
      detail,
      queried,
      timeline,
      parseUtc,
    );
    if (issue) return issue;
  }
  const checkResource =
    instruction.kind === "proof_required"
      ? checkProofResponse
      : checkPresenceResponse;
  const issue = checkResource(layer, instruction, timeline, parseUtc, {
    sameCapture,
    relatedWrite,
    queried,
  });
  if (issue) return issue;
  if (!relatedWrite) return null;
  // Both mutation handlers await the audited write before generating the
  // response, and both screens await the response before showing the banner.
  // A later row can repeat this receipt, but an earlier row cannot know it.
  const end = parseUtc(source?.UTC_end);
  const hasMeta = meta !== null;
  const hasFlatTimestamp = "timestamp" in obj && obj.timestamp !== undefined;
  const responseTimestamps: bigint[] = [];
  if (hasMeta) {
    const metaResponded = parseUtc(meta.timestamp);
    if (metaResponded === null) return "INVALID_OPS_READBACK_TIMELINE";
    responseTimestamps.push(metaResponded);
  }
  if (hasFlatTimestamp) {
    const flatResponded = parseUtc(obj.timestamp);
    if (flatResponded === null) return "INVALID_OPS_READBACK_TIMELINE";
    responseTimestamps.push(flatResponded);
  }
  for (const rawTs of layer.enclosingResponseTimestamps ?? []) {
    const enclosingResponded = parseUtc(rawTs);
    if (enclosingResponded === null) return "INVALID_OPS_READBACK_TIMELINE";
    responseTimestamps.push(enclosingResponded);
  }
  const timesToCheck =
    responseTimestamps.length > 0 ? responseTimestamps : [created];
  for (const responded of timesToCheck) {
    if (
      responded < created ||
      responded > displayed ||
      (end !== null && responded > end) ||
      (layer.observedAtUs != null && responded > layer.observedAtUs)
    ) {
      return "INVALID_OPS_READBACK_TIMELINE";
    }
  }
  if (
    !ui &&
    layer.fromEnvelopeData === true &&
    layer.enclosingBodylessHttpStatus !== true &&
    !hasBodylessSuccessHttpStatus(obj, meta) &&
    matchedObjReceiptCopy &&
    hasMeta &&
    matchesOpsRequest(meta, detail.screen.requestId)
  ) {
    context.hasSuccessfulWriteResponse = true;
  }
  return null;
}

// Both controllers pass resolvedRequestId as actionId and return requestId,
// actionName, actorId and createdAt from the audit. These fields are optional
// on generic ActionReceipt, but present on both of these driver writes.
export function checkOpsReadback(
  detail: OpsDetail,
  readback: unknown,
  readbackAt: bigint | null,
  parseUtc: ParseUtc,
  responseLayers: OpsResponseLayer[] = [],
  recordCompletedAt?: (atUs: bigint) => void,
): string | null {
  const { screen } = detail;
  if (
    !hasOnlyKeys(readback, [...bindingKeys, "state", "actionReceipt"]) ||
    !matchesCapture(readback, screen) ||
    !hasOnlyKeys(readback.actionReceipt, [
      "actionId",
      "auditId",
      "requestId",
      "resourceType",
      "resourceId",
      "status",
      "actorId",
      "actionName",
      "createdAt",
    ])
  ) {
    return "INVALID_OPS_READBACK";
  }
  const receipt = readback.actionReceipt;
  const proof = screen.action === "complete";
  if (
    receipt.resourceId !== screen.resourceId ||
    receipt.resourceType !== screen.resourceType ||
    receipt.actorId !== screen.driverId ||
    receipt.actionName !==
      (proof ? "driver_complete_task" : "set_platform_offline") ||
    readback.state !== (proof ? "completed" : "offline") ||
    receipt.actionId !== screen.banner.actionId ||
    receipt.auditId !== screen.banner.auditId ||
    receipt.requestId !== screen.requestId ||
    receipt.status !== screen.banner.status
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  const shown = parseUtc(detail.instruction.observedAt);
  const created = parseUtc(receipt.createdAt);
  const submitted = parseUtc(screen.submittedAt);
  const displayed = parseUtc(screen.displayedAt);
  if (
    shown === null ||
    created === null ||
    submitted === null ||
    displayed === null ||
    readbackAt === null ||
    created < submitted ||
    created > displayed
  ) {
    return "INVALID_OPS_READBACK_TIMELINE";
  }
  // Compare retained API responses only against a validated projection.
  const timeline: OpsTimeline = {
    shown,
    submitted,
    created,
    displayed,
    readbackAt,
  };
  const context: RetainedContext = {
    receipt,
    detail,
    identity: new Map(),
    timeline,
    parseUtc,
    hasDeferredRetryableAttempt: false,
    hasSuccessfulWriteResponse: false,
  };
  for (const layer of responseLayers) {
    const issue = checkRetainedResponse(layer, context);
    if (issue) return issue;
  }
  if (
    context.hasDeferredRetryableAttempt &&
    !context.hasSuccessfulWriteResponse
  ) {
    return "OPS_RECEIPT_MISMATCH";
  }
  // Check the observation only after classifying the retained response.
  // A wrong request on the write is a receipt conflict, not a query.
  if (readbackAt < displayed) return "INVALID_OPS_READBACK_TIMELINE";
  if (
    timeline.lastIncompleteAt !== undefined &&
    timeline.lastIncompleteAt >= (timeline.completedAt ?? created)
  ) {
    return "INVALID_TASK_STATUS_TRANSITION";
  }
  if (timeline.completedAt !== undefined) {
    recordCompletedAt?.(timeline.completedAt);
  }
  return null;
}
