import { z } from "zod";

// Keep precision consistent across JS, the editor and PostgreSQL.
const instant = z.iso
  .datetime({ offset: true })
  .refine(
    (value) =>
      !/\.\d{4}/.test(value) &&
      !value.startsWith("0000") &&
      Number.isFinite(Date.parse(value)),
  );
const period = {
  effectiveFrom: instant,
  effectiveTo: instant.nullish(),
};
function ordered({ effectiveFrom, effectiveTo }: z.infer<typeof periodSchema>) {
  return (
    effectiveTo == null || Date.parse(effectiveFrom) < Date.parse(effectiveTo)
  );
}
const periodSchema = z.strictObject(period);
const revision = z.int32().positive();

export const createSubsidyDraftSchema = periodSchema.refine(ordered);
export const updateSubsidyDraftSchema = periodSchema
  .extend({ revision })
  .refine(ordered);
export const publishSubsidyRuleSchema = z.strictObject({
  revision,
  reason: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !value.includes("\0")),
});
export type CreateSubsidyDraftCommand = z.infer<
  typeof createSubsidyDraftSchema
>;
export type UpdateSubsidyDraftCommand = z.infer<
  typeof updateSubsidyDraftSchema
>;
export type PublishSubsidyRuleCommand = z.infer<
  typeof publishSubsidyRuleSchema
>;

/**
 * Completed owned trips only. The platform pays the driver exactly the
 * platform-funded passenger discount (MoneyAmount in its original currency).
 * Partner benefits, external discounts and enterprise policies are separate.
 */
interface SubsidyRuleVersion {
  kind: "platform_discount_reimbursement";
  version: number;
  revision: number;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export interface SubsidyDraft extends SubsidyRuleVersion {
  status: "draft";
}

export interface PublishedSubsidyRule extends SubsidyRuleVersion {
  status: "published";
  publishedBy: string;
  publishedAt: string;
  publishReason: string;
  auditId: string;
}

export type SubsidyRuleRecord = SubsidyDraft | PublishedSubsidyRule;
