// @vitest-environment jsdom
import { Buffer } from "node:buffer";
import { resolve } from "node:path";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "@drts/api-client";
import * as ui from "../../../packages/ui-web/src/index";
import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../../apps/api/src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { StepUpProofService } from "../../../apps/api/src/common/auth/step-up-proof.service";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { createUiModuleLoader } from "../system-remediation/sr-wire-001/ui-module-loader";

const client = new sdk.ApiClient({ baseUrl: "https://offline.invalid" });
const route = { batchId: "" };
const folder = resolve("apps/platform-admin-web");
const load = createUiModuleLoader(folder, {
  react: React,
  "react/jsx-runtime": jsx,
  "@drts/ui-web": ui,
  "@drts/api-client": sdk,
  "@/lib/admin-client": {
    usePlatformAdminClient: () => client,
    formatDateTime: String,
  },
  "next/link": ({ children }: React.PropsWithChildren) => <a>{children}</a>,
  "next/navigation": { useParams: () => route },
});
const Detail = load<{ default: React.ComponentType }>(
  resolve(folder, "app/payments/reimbursements/[batchId]/page.tsx"),
).default;

beforeEach(() => {
  // PDFKit must see the Node typed arrays used by the statement font loader.
  const Bytes = Object.getPrototypeOf(Buffer.prototype)
    .constructor as Uint8ArrayConstructor;
  vi.stubGlobal("Uint8Array", Bytes);
  vi.stubGlobal("ArrayBuffer", new Bytes().buffer.constructor);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function createBatch() {
  const audit = new AuditNotificationService();
  const service = new BillingSettlementService(audit);
  const controller = new BillingSettlementController(service);
  await service.publishDriverFeePlan({
    planName: "C080",
    version: "c080-v1",
    serviceFeeBps: 1000,
    reimbursementMode: "platform_funded",
  });
  await service.generateDriverStatements({
    periodMonth: "2026-03",
    driverId: "drv-demo-001",
  });
  const batch = service.listReimbursementBatches()[0]!;
  expect(batch.totalAmount.amountMinor).toBe(20000);
  expect(batch.items.map((item) => item.orderId)).toEqual(["order-demo-032"]);
  const approvals = () =>
    audit
      .getAuditLogsSnapshot()
      .filter(
        (log) =>
          log.resourceId === batch.batchId &&
          log.actionName === "approve_reimbursement_batch",
      );
  return { controller, service, batch, approvals };
}

const reason = "原始補貼與訂單已核對";

function connectBatch(
  controller: BillingSettlementController,
  batchId: string,
  options: {
    loseFirstReply?: boolean;
    identity?: Partial<BootstrapRequestIdentity>;
  } = {},
) {
  route.batchId = batchId;
  const identity: BootstrapRequestIdentity = {
    authMode: "jwt_bearer",
    actorType: "platform_admin",
    actorId: "c080-admin",
    sessionId: "c080-session",
    realm: "platform",
    tenantId: null,
    authTime: new Date().toISOString(),
    amr: ["mfa"],
    roleFamilies: ["platform"],
    roles: [],
    scopes: ["billing:write"],
    requestId: null,
    ...options.identity,
  };
  const stepUp = new StepUpProofService();
  const requests: unknown[] = [];
  const issued: (string | null)[] = [];
  const posts: {
    body: unknown;
    key: string | null;
    reference: string | null;
  }[] = [];
  const wire = (reply: unknown, status = 200) =>
    Response.json(deepToSnakeCase(reply), { status });
  const target = "/api/reimbursements/" + encodeURIComponent(batchId);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/api/reimbursements")
      return wire(await controller.listReimbursementBatches());
    if (path === target + "/proof")
      return wire(await controller.getReimbursementProof(batchId));
    if (init.method !== "POST") throw new Error("Unexpected request " + url);
    const body = JSON.parse(String(init.body));
    try {
      if (path === "/api/identity/step-up-proofs") {
        requests.push(body);
        const proof = stepUp.createProof(identity, body);
        issued.push(proof.stepUpReference);
        return wire(toApiSuccessEnvelope(proof));
      }
      if (path !== target + "/approve")
        throw new Error("Unexpected request " + url);
      const headers = new Headers(init.headers);
      const key = headers.get("idempotency-key");
      posts.push({
        body,
        key,
        reference: headers.get("x-drts-step-up-reference"),
      });
      stepUp.assertRequestSatisfied(identity, {
        method: init.method,
        originalUrl: path,
        headers: Object.fromEntries(headers),
        body,
      });
      const reply = await controller.approveReimbursementBatch(
        batchId,
        body,
        key ?? undefined,
      );
      if (options.loseFirstReply && posts.length === 1)
        throw new Error("Simulated reply loss");
      return wire(reply);
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error;
      return wire(error.getResponse(), error.getStatus());
    }
  });
  return { requests, issued, posts };
}

async function openBatch() {
  const page = render(<Detail />);
  const view = within(page.container);
  const box = await view.findByLabelText<HTMLTextAreaElement>("核准原因");
  const button = view.getByRole<HTMLButtonElement>("button", { name: "核准" });
  return { page, view, box, button };
}

it.each<[string, Partial<BootstrapRequestIdentity>]>([
  ["MFA_REQUIRED", { amr: [] }],
  ["STEP_UP_REQUIRED", { sessionId: null }],
])(
  "keeps the draft and sends no approval on %s",
  async (code, identity) => {
    vi.stubEnv("DRTS_DEV_MFA_WAIVED", "false");
    const { controller, batch, approvals } = await createBatch();
    const { requests, posts } = connectBatch(controller, batch.batchId, {
      identity,
    });
    const { box, button, view } = await openBatch();
    fireEvent.change(box, { target: { value: reason } });
    fireEvent.click(button);
    await view.findByText(new RegExp(code));
    expect(requests).toHaveLength(1);
    expect(posts).toHaveLength(0);
    expect(approvals()).toHaveLength(0);
    expect(box.value).toBe(reason);
    expect(box.readOnly).toBe(false);
    expect(button.disabled).toBe(false);
  },
  20_000,
);

it.each(["lost response", "edited retry", "already approved"])(
  "retains the first reason across a remount after %s",
  async (mode) => {
    const { controller, service, batch, approvals } = await createBatch();
    const { batchId, statementId } = batch;
    const draft = mode === "already approved" ? "另一個頁面輸入的文字" : reason;
    const { posts, requests, issued } = connectBatch(controller, batchId, {
      loseFirstReply: mode !== "already approved",
    });

    const { page, view, box, button } = await openBatch();
    fireEvent.change(box, { target: { value: "  " + draft + "  " } });
    if (mode === "already approved") {
      await service.approveReimbursementBatch(batchId, {
        statementId,
        approvalReason: reason,
      });
    }
    fireEvent.click(button);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.key).toBeTruthy();
    expect(posts[0]!.body).toEqual({ statementId, approvalReason: draft });
    if (mode !== "already approved") {
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(page.container.textContent).toContain("Simulated reply loss");
      expect(approvals()).toHaveLength(1);
      expect(page.container.textContent).not.toContain("已記錄核准原因");
      if (mode === "edited retry") {
        fireEvent.change(box, { target: { value: "重送的新文字" } });
      }
      fireEvent.click(button);
    }
    await view.findByText("已記錄核准原因：" + reason);
    expect(posts).toHaveLength(mode === "already approved" ? 1 : 2);
    expect(requests).toEqual(
      posts.map(() => ({
        method: "POST",
        path: `/api/reimbursements/${encodeURIComponent(batchId)}/approve`,
      })),
    );
    expect(issued).not.toContain(null);
    expect(new Set(issued).size).toBe(posts.length);
    expect(posts.map((post) => post.reference)).toEqual(issued);
    if (mode === "lost response") {
      expect(posts[1]!.key).toBe(posts[0]!.key);
      expect(posts[1]!.body).toEqual(posts[0]!.body);
    }
    if (mode === "edited retry") {
      expect(posts[1]!.key).not.toBe(posts[0]!.key);
      expect(posts[1]!.body).toEqual({
        statementId,
        approvalReason: "重送的新文字",
      });
    }
    expect(box.value).toBe(reason);
    const saved = await service.getReimbursementBatchFresh(batchId);
    expect(saved).toMatchObject({
      batchId,
      statementId,
      approvalReason: reason,
      approvedAt: expect.any(String),
      workflowState: "approved",
      status: "pending",
      paidAt: null,
      remittanceProofId: null,
      totalAmount: batch.totalAmount,
      items: batch.items,
    });
    expect(approvals()).toHaveLength(1);
    expect(approvals()[0]!.newValuesSummary).toMatchObject({
      statementId,
      approvalReason: reason,
      approvedAt: saved.approvedAt,
    });
    page.unmount();
    const reopened = await openBatch();
    expect(reopened.box.readOnly).toBe(true);
    expect(reopened.box.value).toBe(reason);
    expect(reopened.button.disabled).toBe(true);
  },
  // Includes the real statement PDF renderer and two full detail page mounts.
  20_000,
);

it("binds the retry key to the trimmed reason and preserves the original on a new key", async () => {
  const { controller, batch, approvals } = await createBatch();
  const submit = (approvalReason: string, key = "first") =>
    controller.approveReimbursementBatch(
      batch.batchId,
      { statementId: batch.statementId, approvalReason },
      key,
    );
  const first = await submit("  " + reason + "  ");
  expect(first.data.approvalReason).toBe(reason);
  expect((await submit(reason)).data).toEqual(first.data);
  await expect(submit("其他原因")).rejects.toMatchObject({
    status: 409,
    code: "IDEMPOTENCY_KEY_REUSED",
  });
  expect((await submit("其他原因", "different")).data).toEqual(first.data);
  expect(approvals()).toHaveLength(1);
});

it("rejects malformed reasons without approving and never backfills an old approval", async () => {
  const { controller, batch, approvals } = await createBatch();
  const { batchId, statementId } = batch;
  for (const value of ["   ", 123]) {
    await expect(
      controller.approveReimbursementBatch(
        batchId,
        {
          statementId,
          approvalReason: value as string,
        },
        "invalid",
      ),
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
  }
  expect(approvals()).toHaveLength(0);
  const old = await controller.approveReimbursementBatch(
    batchId,
    { statementId },
    "old",
  );
  const later = await controller.approveReimbursementBatch(
    batchId,
    { statementId, approvalReason: reason },
    "later",
  );
  expect(later.data).toEqual(old.data);
  expect(later.data.approvalReason).toBeUndefined();
  expect(approvals()).toHaveLength(1);
  expect(approvals()[0]!.newValuesSummary).not.toHaveProperty("approvalReason");
});
