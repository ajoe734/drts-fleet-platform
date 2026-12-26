export interface FinishLineAcceptanceConfig {
  apiOrigin?: string;
  bankOrigin?: string;
  channelOrigin?: string;
  opsOrigin?: string;
  platformAdminOrigin?: string;
  bankCode?: string;
  expectedRuntimeSha?: string | null;
  apiIdToken?: string;
  bankIdToken?: string;
  channelIdToken?: string;
  opsIdToken?: string;
  tenantAdminToken?: string;
  tenantOpsToken?: string;
  driverSessionToken?: string;
  secretNames?: string[];
}

export interface SecretGroupStatus {
  complete: boolean;
  present: string[];
  missing: string[];
}

export interface IsolationProbe {
  name: string;
  httpStatus: number;
  expected: number[];
  ok: boolean;
}

export interface FinishLineAcceptanceReceipt {
  schema: string;
  generatedAt: string;
  runtimeBinding: {
    ok: boolean;
    beforeSha: string | null;
    afterSha: string | null;
    expectedSha: string | null;
    drifted: boolean;
    expectedMatch: boolean;
  };
  f02_f03_readback: {
    providersStatus: number;
    activeProviders: string[];
    secretGroups: Record<string, SecretGroupStatus>;
  };
  f11_driver_earnings_statements: {
    mode: string;
    status: string;
    reason?: string;
    summaryStatus?: number;
    byPlatformStatus?: number;
    statementsStatus?: number;
    detailStatus?: number | null;
    statementCount?: number;
    hasArtifactField?: boolean;
    artifactDownload?: {
      httpStatus: number | null;
      ok: boolean;
      reason: string | null;
      contentType?: string;
      bytes?: number;
      computedSha256?: string;
      manifestHashMatch?: boolean;
    };
    reconciliations?: Array<Record<string, unknown>>;
    crossDriverDenial?: { status: number; denied: boolean } | null;
  };
  f14_statement_reconciliation: {
    bank: {
      loginOk: boolean;
      loginStatus: number;
      pdfCheck: Record<string, unknown> | null;
      bankCsvReconciliation: Record<string, unknown> | null;
      status: string;
    };
    channel: {
      listStatus: number;
      statementCount: number;
      reconciliation: Record<string, unknown> | null;
      status: string;
    };
  };
  f18_isolation: {
    ok: boolean;
    total: number;
    passed: number;
    failed: number;
    probes: IsolationProbe[];
  };
  overallPassed: boolean;
}

export function sha256Hex(buffer: Buffer | Uint8Array | string): string;
export function normalizeOrigin(raw: unknown, label: string): string;
export function parseCsvLine(line: string): string[];
export function parseAmountMinor(text: unknown): {
  currency: string;
  amountMinor: number;
};
export function parseDecimalToCents(text: unknown): number;
export function reconcileChannelStatementCsv(
  csvText: string,
  statement: Record<string, unknown> | null | undefined,
): Record<string, unknown>;
export function reconcileBankStatementCsvs(
  summaryCsv: string,
  detailCsv: string,
  targetPeriod?: string | null,
): Record<string, unknown>;
export function reconcileSettlementStatementTotals(
  statement: Record<string, unknown> | null | undefined,
): Record<string, unknown>;
export function reconcileDriverStatementRecord(
  statement: Record<string, unknown> | null | undefined,
): Record<string, unknown>;
export function resolveControlledDownloadUrl(
  rawUrl: string | null | undefined,
  apiOrigin: string,
): string | null;
export function verifyControlledPdfDownload(
  bytes: Buffer,
  headers: Headers,
  expectedManifestHash: string | null | undefined,
): {
  ok: boolean;
  reason: string | null;
  contentType: string;
  bytes: number;
  computedSha256: string;
  manifestHashMatch: boolean;
};
export function verifyPdfArtifactDigest(
  bytes: Buffer,
  headers: Headers,
): {
  ok: boolean;
  reason: string | null;
  contentType: string;
  bytes: number;
  computedSha256: string;
  declaredSha256: string | null;
  responseCandidateSha: string | null;
};
export interface SecretGroupsMap {
  f02_google_oauth: SecretGroupStatus;
  f02_line_oauth: SecretGroupStatus;
  f02_facebook_oauth: SecretGroupStatus;
  f03_ecpay_psp: SecretGroupStatus;
  w01_mitake_sms: SecretGroupStatus;
}

export function classifySecretGroups(
  secretNames?: Array<string | null | undefined>,
): SecretGroupsMap;
export function evaluateRuntimeBinding(
  beforeSha: string | null | undefined,
  afterSha: string | null | undefined,
  expectedSha?: string | null,
): {
  ok: boolean;
  beforeSha: string | null;
  afterSha: string | null;
  expectedSha: string | null;
  drifted: boolean;
  expectedMatch: boolean;
};
export function summarizeIsolationChecks(probes: IsolationProbe[]): {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  probes: IsolationProbe[];
};
export function extractBankStatementLinks(html: string): string[];
export function runFinishLineAcceptance(
  config: FinishLineAcceptanceConfig,
  fetchImpl?: typeof fetch,
): Promise<FinishLineAcceptanceReceipt>;
export function renderSummaryMarkdown(
  receipt: FinishLineAcceptanceReceipt,
): string;
