import { expect, it, vi } from "vitest";
import type { TrustedExecutionContext } from "@drts/contracts";
import {
  VoiceBookingRepository,
  type VoiceQueryExecutor,
  type VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { hasRebookAccess } from "../../../apps/api/src/modules/voice-booking/voice-rebook-confirmation";
import type { RebookBinding } from "../../../apps/api/src/modules/voice-booking/voice-rebook-preflight";
import { fixture } from "./fixture";

// Observe the real repository query at the executor boundary. No PG runtime.
function linkReader(h: ReturnType<typeof fixture>) {
  h.repo.listCallResourceLinks =
    VoiceBookingRepository.prototype.listCallResourceLinks;
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    expect(sql).toContain("FROM voice.call_resource_link");
    expect(values?.[0]).toBe(h.session.voiceSessionId);
    return {
      rows: [
        {
          link_id: "link",
          voice_session_id: h.session.voiceSessionId,
          call_id: h.session.callId,
          intent_id: null,
          resource_type: "order",
          resource_ref: h.order.orderId,
          ownership_source: "receipt_bound",
          created_at: new Date(),
        },
      ],
    };
  });
  return { query, tx: { query } as unknown as VoiceQueryExecutor };
}

it.each(["order", undefined] as const)(
  "keeps the D1 read-only snapshot free of row locks (filter %s)",
  async (filter) => {
    const h = fixture();
    const { query, tx } = linkReader(h);
    const links = await h.repo.listCallResourceLinks(
      h.session.voiceSessionId,
      filter,
      tx,
    );
    expect(links).toMatchObject([{ resourceRef: h.order.orderId }]);
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![0]).not.toMatch(
      /\bFOR\s+(?:KEY\s+|NO KEY\s+)?(?:SHARE|UPDATE)\b/i,
    );
  },
);

it("locks the same-call link when it authorizes a replacement", async () => {
  const h = fixture();
  const { oldRef } = await h.pair();
  const { query, tx } = linkReader(h);
  h.access.active = false;
  const binding = h.proposals.get(oldRef)!.payload.rebook as RebookBinding;
  const allowed = await hasRebookAccess(
    h.repo,
    tx,
    h.session as VoiceSessionRecord,
    binding,
    {
      voiceSessionId: h.session.voiceSessionId,
      resourceScopeId: h.session.resourceScopeId,
    } as TrustedExecutionContext,
  );
  expect(allowed).toBe(true);
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/\bFOR SHARE\b/i), [
    h.session.voiceSessionId,
    "order",
  ]);
});
