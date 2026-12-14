import { HttpStatus, Injectable, OnModuleInit, Optional } from "@nestjs/common";

import type {
  AttendanceRecord,
  AuditLogRecord,
  ClockInCommand,
  ClockOutCommand,
  ShiftRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import { DriverLeaveService } from "../driver-leave/driver-leave.service";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import { ShiftAttendanceRepository } from "./shift-attendance.repository";

@Injectable()
export class ShiftAttendanceService implements OnModuleInit {
  private shiftSequence = 1;
  private attendanceSequence = 1;
  private shifts: ShiftRecord[] = [];
  private attendance: AttendanceRecord[] = [];

  constructor(
    private readonly auditNotificationService: AuditNotificationService,
    @Optional() private readonly repository?: ShiftAttendanceRepository,
    @Optional()
    private readonly regulatoryRegistryService?: RegulatoryRegistryService,
    // Required by Nest; optional only for existing direct unit construction.
    private readonly driverLeaveService?: DriverLeaveService,
  ) {}

  async onModuleInit() {
    if (!this.repository) return;
    try {
      const state = await this.repository.loadState();
      if (state.shifts.length === 0 && state.attendance.length === 0) return;
      this.shifts = state.shifts.map((s) => this.cloneShift(s));
      this.attendance = state.attendance.map((a) => this.cloneAttendance(a));
      this.shiftSequence = this.deriveNextShiftSequence(state.shifts);
      this.attendanceSequence = this.deriveNextAttendanceSequence(
        state.attendance,
      );
    } catch (error) {
      this.repository.reportPersistenceFailure(error, "module init");
    }
  }

  async clockIn(
    command: ClockInCommand,
    requestId?: string,
  ): Promise<ShiftRecord> {
    this.assertNonBlank(command.driverId, "driverId");

    const verifyEligibility = async () => {
      if (this.regulatoryRegistryService) {
        if (
          typeof this.regulatoryRegistryService.assertDriverAuthEligible ===
          "function"
        ) {
          this.regulatoryRegistryService.assertDriverAuthEligible(
            command.driverId,
          );
        }
      }

      if (command.vehicleId?.trim()) {
        if (this.regulatoryRegistryService) {
          const isDispatchable =
            this.regulatoryRegistryService.getVehicleDispatchability(
              command.vehicleId.trim(),
            );
          if (!isDispatchable) {
            throw new ApiRequestError(
              HttpStatus.BAD_REQUEST,
              "VEHICLE_NOT_DISPATCHABLE",
              "Vehicle is not eligible for dispatch.",
              { vehicleId: command.vehicleId },
            );
          }
        }
      }

      await this.driverLeaveService?.assertDriverCanClockIn(command.driverId);
    };

    const buildShift = (): ShiftRecord => {
      const now = new Date().toISOString();
      return {
        shiftId: this.nextShiftId(),
        driverId: command.driverId,
        vehicleId: command.vehicleId ?? null,
        status: "active",
        clockedInAt: now,
        clockedOutAt: null,
        startLocation: command.location ?? null,
        endLocation: null,
        startOdometer: command.odometer ?? null,
        endOdometer: null,
        notes: null,
        totalHours: null,
      };
    };

    if (this.repository?.isEnabled()) {
      const shift = await this.repository.executeClockInTransaction(
        command.driverId,
        async () => {
          await verifyEligibility();
          return buildShift();
        },
      );

      this.shifts = [
        shift,
        ...this.shifts.filter((s) => s.shiftId !== shift.shiftId),
      ];
      this.recordAudit(
        {
          actorId: command.driverId,
          actorType: "system",
          tenantId: null,
          moduleName: "shift-attendance",
          actionName: "clock_in",
          resourceType: "shift",
          resourceId: shift.shiftId,
          newValuesSummary: {
            driverId: command.driverId,
            vehicleId: command.vehicleId,
            location: command.location,
          },
        },
        requestId,
      );

      return this.cloneShift(shift);
    }

    // In-memory path (DB not enabled / direct unit tests)
    const activeShift = this.getActiveShiftInMemory(command.driverId);
    if (activeShift) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "SHIFT_ALREADY_ACTIVE",
        "Driver already has an active shift.",
        { shiftId: activeShift.shiftId },
      );
    }

    await verifyEligibility();

    const shift = buildShift();
    this.shifts = [shift, ...this.shifts];
    this.persist({ shifts: [shift] }, "clock_in");
    this.recordAudit(
      {
        actorId: command.driverId,
        actorType: "system",
        tenantId: null,
        moduleName: "shift-attendance",
        actionName: "clock_in",
        resourceType: "shift",
        resourceId: shift.shiftId,
        newValuesSummary: {
          driverId: command.driverId,
          vehicleId: command.vehicleId,
          location: command.location,
        },
      },
      requestId,
    );

    return this.cloneShift(shift);
  }

  async clockOut(
    command: ClockOutCommand,
    requestId?: string,
  ): Promise<{ shift: ShiftRecord; attendance: AttendanceRecord }> {
    this.assertNonBlank(command.driverId, "driverId");

    const buildUpdated = (activeShift: ShiftRecord) => {
      const now = new Date();
      const clockedInAt = new Date(activeShift.clockedInAt);
      const totalHours =
        Math.round(
          ((now.getTime() - clockedInAt.getTime()) / 3600000) * 100,
        ) / 100;

      const updated: ShiftRecord = {
        ...activeShift,
        status: "completed",
        clockedOutAt: now.toISOString(),
        endLocation: command.location ?? null,
        endOdometer: command.odometer ?? null,
        notes: command.notes ?? activeShift.notes,
        totalHours,
      };

      const attendance: AttendanceRecord = {
        attendanceId: this.nextAttendanceId(),
        driverId: command.driverId,
        shiftId: updated.shiftId,
        date: clockedInAt.toISOString().slice(0, 10),
        clockedInAt: activeShift.clockedInAt,
        clockedOutAt: now.toISOString(),
        totalHours,
        status: totalHours > 0 ? "present" : "partial",
      };

      return { shift: updated, attendance };
    };

    if (this.repository?.isEnabled()) {
      const result = await this.repository.executeClockOutTransaction(
        command.driverId,
        buildUpdated,
      );

      this.replaceShift(result.shift);
      this.attendance = [
        result.attendance,
        ...this.attendance.filter(
          (a) => a.attendanceId !== result.attendance.attendanceId,
        ),
      ];

      this.recordAudit(
        {
          actorId: command.driverId,
          actorType: "system",
          tenantId: null,
          moduleName: "shift-attendance",
          actionName: "clock_out",
          resourceType: "shift",
          resourceId: result.shift.shiftId,
          newValuesSummary: {
            totalHours: result.shift.totalHours,
            status: result.shift.status,
          },
        },
        requestId,
      );

      return {
        shift: this.cloneShift(result.shift),
        attendance: this.cloneAttendance(result.attendance),
      };
    }

    const activeShift = this.getActiveShiftInMemory(command.driverId);
    if (!activeShift) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "NO_ACTIVE_SHIFT",
        "No active shift found for this driver.",
        { driverId: command.driverId },
      );
    }

    const { shift: updated, attendance } = buildUpdated(activeShift);

    this.replaceShift(updated);
    this.attendance = [attendance, ...this.attendance];
    this.persist({ shifts: [updated], attendance: [attendance] }, "clock_out");
    this.recordAudit(
      {
        actorId: command.driverId,
        actorType: "system",
        tenantId: null,
        moduleName: "shift-attendance",
        actionName: "clock_out",
        resourceType: "shift",
        resourceId: updated.shiftId,
        newValuesSummary: {
          totalHours: updated.totalHours,
          status: updated.status,
        },
      },
      requestId,
    );

    return {
      shift: this.cloneShift(updated),
      attendance: this.cloneAttendance(attendance),
    };
  }

  // Only the no-DB path can make a synchronous decision from this state.
  // A database-backed service must never authorize from its startup cache.
  getActiveShiftInMemory(driverId: string): ShiftRecord | null {
    if (this.repository?.isEnabled()) return null;
    const active = this.shifts.find(
      (shift) => shift.driverId === driverId && shift.status === "active",
    );
    return active ? this.cloneShift(active) : null;
  }

  /**
   * Canonical read: when a repository-backed DB is enabled, reads go to the
   * shared table directly so an independent reader (another instance, or
   * the same instance after a restart) sees committed writes rather than
   * this instance's local cache. A failed canonical read propagates as a
   * failure — it is never reported as an ordinary empty list.
   */
  async listShifts(driverId?: string): Promise<ShiftRecord[]> {
    if (this.repository?.isEnabled()) {
      const rows = await this.repository.listShifts(driverId);
      return rows.map((s) => this.cloneShift(s));
    }

    let result = this.shifts.map((s) => this.cloneShift(s));
    if (driverId) {
      result = result.filter((s) => s.driverId === driverId);
    }
    return result;
  }

  async listAttendance(driverId?: string): Promise<AttendanceRecord[]> {
    if (this.repository?.isEnabled()) {
      const rows = await this.repository.listAttendance(driverId);
      return rows.map((a) => this.cloneAttendance(a));
    }

    let result = this.attendance.map((a) => this.cloneAttendance(a));
    if (driverId) {
      result = result.filter((a) => a.driverId === driverId);
    }
    return result;
  }

  async getShift(shiftId: string): Promise<ShiftRecord> {
    if (this.repository?.isEnabled()) {
      const row = await this.repository.getShiftById(shiftId);
      if (!row) {
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "NOT_FOUND",
          "Shift not found.",
          { shiftId },
        );
      }
      return this.cloneShift(row);
    }

    return this.cloneShift(this.requireShift(shiftId));
  }

  async abandonShift(
    shiftId: string,
    reason: string,
    requestId?: string,
  ): Promise<ShiftRecord> {
    const buildAbandoned = (shift: ShiftRecord): ShiftRecord => ({
      ...shift,
      status: "abandoned",
      clockedOutAt: new Date().toISOString(),
      notes: reason,
      updatedAt: new Date().toISOString(),
    });

    let updated: ShiftRecord;

    if (this.repository?.isEnabled()) {
      // Wait for the durable commit ACK before touching local cache/audit.
      // A rejected write (not found / already terminal) throws here and
      // leaves this instance's cache and audit trail untouched.
      updated = await this.repository.executeAbandonTransaction(
        shiftId,
        buildAbandoned,
      );
    } else {
      const shift = this.requireShift(shiftId);
      if (shift.status !== "active") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "SHIFT_NOT_ACTIVE",
          "Only active shifts can be abandoned.",
          { shiftId, currentStatus: shift.status },
        );
      }
      updated = buildAbandoned(shift);
      this.persist({ shifts: [updated] }, "abandon_shift");
    }

    this.replaceShift(updated);
    this.recordAudit(
      {
        actorId: null,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "shift-attendance",
        actionName: "abandon_shift",
        resourceType: "shift",
        resourceId: shiftId,
        newValuesSummary: { status: "abandoned", reason },
      },
      requestId,
    );

    return this.cloneShift(updated);
  }

  // --- Private helpers ---

  private requireShift(shiftId: string) {
    const shift = this.shifts.find((s) => s.shiftId === shiftId);
    if (!shift) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "NOT_FOUND",
        "Shift not found.",
        { shiftId },
      );
    }
    return shift;
  }

  private replaceShift(updated: ShiftRecord) {
    this.shifts = this.shifts.map((s) =>
      s.shiftId === updated.shiftId ? updated : s,
    );
  }

  private nextShiftId() {
    const seq = this.shiftSequence++;
    return `SFT-${String(seq).padStart(6, "0")}`;
  }

  private nextAttendanceId() {
    const seq = this.attendanceSequence++;
    return `ATT-${String(seq).padStart(6, "0")}`;
  }

  private deriveNextShiftSequence(shifts: readonly ShiftRecord[]) {
    const maxSeq = shifts.reduce((max, s) => {
      const num = Number.parseInt(s.shiftId.replace("SFT-", ""), 10);
      return Number.isInteger(num) ? Math.max(max, num) : max;
    }, 0);
    return maxSeq + 1;
  }

  private deriveNextAttendanceSequence(
    attendance: readonly AttendanceRecord[],
  ) {
    const maxSeq = attendance.reduce((max, a) => {
      const num = Number.parseInt(a.attendanceId.replace("ATT-", ""), 10);
      return Number.isInteger(num) ? Math.max(max, num) : max;
    }, 0);
    return maxSeq + 1;
  }

  private cloneShift(shift: ShiftRecord) {
    return { ...shift };
  }

  private cloneAttendance(attendance: AttendanceRecord) {
    return { ...attendance };
  }

  private persist(
    changes: {
      shifts?: readonly ShiftRecord[];
      attendance?: readonly AttendanceRecord[];
    },
    context: string,
  ) {
    if (!this.repository) return;
    const payload: {
      shifts?: ShiftRecord[];
      attendance?: AttendanceRecord[];
    } = {};
    if (changes.shifts) {
      payload.shifts = changes.shifts.map((s) => this.cloneShift(s));
    }
    if (changes.attendance) {
      payload.attendance = changes.attendance.map((a) =>
        this.cloneAttendance(a),
      );
    }
    void this.repository.persistChanges(payload).catch((error: unknown) => {
      this.repository!.reportPersistenceFailure(error, context);
    });
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId">,
    requestId?: string,
  ) {
    const log = { ...input };
    if (requestId) (log as any).requestId = requestId;
    this.auditNotificationService.recordAuditLog(log);
  }

  private assertNonBlank(value: string, fieldName: string) {
    if (!value.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        `${fieldName} is required.`,
        { field: fieldName },
      );
    }
  }
}
