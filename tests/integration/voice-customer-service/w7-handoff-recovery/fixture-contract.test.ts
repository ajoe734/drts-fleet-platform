import { describe, expect, it, vi } from "vitest";
import { renderVoiceReadback } from "../../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { buildW7BookingSnapshot, seedW7Session } from "./harness";

// These checks inspect inputs only. They do not award PostgreSQL coverage.
describe("W7 handoff fixture contracts", () => {
  it("seeds the CRM call and isolates active units within the operator brand", async () => {
    const statements: { sql: string; args: unknown[] }[] = [];
    const query = vi.fn(async (sql: string, args: unknown[]) => {
      statements.push({ sql, args });
    });
    const first = await seedW7Session({ query }, { withCarrierLeg: true });
    const second = await seedW7Session(
      { query },
      { callerPhone: first.callerPhone },
    );
    expect(first.brandId).toBe(second.brandId);
    expect(first.scopeId).not.toBe(second.scopeId);
    const inserts = (table: string) =>
      statements.filter(({ sql }) =>
        sql.includes("INSERT INTO " + table + " ("),
      );
    const units = inserts("voice.resource_scope");
    expect(units).toHaveLength(2);
    expect(units[0]?.sql).toContain("operating_unit_id, granted_by");
    expect(units[0]?.args[3]).toBeTruthy();
    expect(units[0]?.args[3]).not.toBe(units[1]?.args[3]);
    const crm = inserts("crm.phase1_call_sessions");
    expect(crm).toHaveLength(2);
    for (const [i, session] of [first, second].entries()) {
      expect(session.routeProfileId).toMatch(
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
      );
      expect(JSON.parse(String(crm[i]?.args[1]))).toEqual({
        callId: session.callId,
        callerPhone: session.callerPhone,
      });
      const row = inserts("voice.session")[i]!;
      expect(statements.indexOf(crm[i]!)).toBeLessThan(statements.indexOf(row));
      expect(row.sql).not.toContain("caller_phone");
      expect(row.sql).toContain("last_resolved_input_epoch");
      expect(row.args[1]).toBe(session.callId);
      expect(row.args[6]).toBe(session.routeProfileId);
    }
    expect(inserts("voice.call_leg")).toHaveLength(1);
  });

  it.each(["on_demand", "scheduled"] as const)(
    "uses a valid %s command snapshot before seeding accepted evidence",
    async (timingMode) => {
      const session = await seedW7Session({
        query: vi.fn(async () => undefined),
      });
      const snapshot = buildW7BookingSnapshot(session, { timingMode });
      expect(snapshot.bookingQualification.resourceScopeId).toBe(
        session.scopeId,
      );
      expect(snapshot.bookingRequirements.passengerContact.phone).toBe(
        session.callerPhone,
      );
      expect(snapshot.bookingQualification.timingMode).toBe(timingMode);
      expect(() => renderVoiceReadback(snapshot)).not.toThrow();
      snapshot.bookingQualification.serviceArea.stops = [];
      expect(() => renderVoiceReadback(snapshot)).toThrow();
    },
  );
});
