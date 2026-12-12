"use server";

import { revalidatePath } from "next/cache";
import { getTenantClient } from "@/lib/api-client";
import {
  buildApproveCommand,
  buildEscalateCommand,
  buildRejectCommand,
} from "./approval-request-view";

export type ApprovalRequestActionResult =
  | { ok: true }
  | { ok: false; message: string };

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : "UNKNOWN_ERROR";
}

export async function approveTenantApprovalRequestAction(
  approvalRequestId: string,
  reasonNote: string,
): Promise<ApprovalRequestActionResult> {
  if (!approvalRequestId.trim()) {
    return { ok: false, message: "MISSING_APPROVAL_REQUEST_ID" };
  }
  try {
    const client = await getTenantClient();
    await client.approveApprovalRequest(
      approvalRequestId,
      buildApproveCommand(reasonNote),
    );
  } catch (error) {
    return { ok: false, message: toMessage(error) };
  }
  revalidatePath(`/approval-requests/${approvalRequestId}`);
  return { ok: true };
}

export async function rejectTenantApprovalRequestAction(
  approvalRequestId: string,
  reasonNote: string,
): Promise<ApprovalRequestActionResult> {
  if (!approvalRequestId.trim() || !reasonNote.trim()) {
    return { ok: false, message: "MISSING_APPROVAL_REQUEST_OR_REASON" };
  }
  try {
    const client = await getTenantClient();
    await client.rejectApprovalRequest(
      approvalRequestId,
      buildRejectCommand(reasonNote),
    );
  } catch (error) {
    return { ok: false, message: toMessage(error) };
  }
  revalidatePath(`/approval-requests/${approvalRequestId}`);
  return { ok: true };
}

export async function escalateTenantApprovalRequestAction(
  approvalRequestId: string,
  reasonNote: string,
): Promise<ApprovalRequestActionResult> {
  if (!approvalRequestId.trim()) {
    return { ok: false, message: "MISSING_APPROVAL_REQUEST_ID" };
  }
  try {
    const client = await getTenantClient();
    await client.escalateApprovalRequest(
      approvalRequestId,
      buildEscalateCommand(reasonNote),
    );
  } catch (error) {
    return { ok: false, message: toMessage(error) };
  }
  revalidatePath(`/approval-requests/${approvalRequestId}`);
  return { ok: true };
}
