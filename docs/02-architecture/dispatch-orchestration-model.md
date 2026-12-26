# Dispatch Orchestration Model

Task: OPX-DP-001
Status: in_progress
Owner: Codex

## 1. Scope

This document defines queue-entry policy, reservation hold state machine, and
exception-hold criteria for the owned-mobility dispatch domain.

## 2. Queue-Entry Policy

Queue entry is governed by a per-dispatch-semantics policy defined in
`packages/contracts/src/index.ts` as `QUEUE_ENTRY_POLICY_MAP`.

| Dispatch Semantics    | Allows Queue Entry | Requires Site Check-In | Requires Vehicle Dispatchable |
| --------------------- | ------------------ | ---------------------- | ----------------------------- |
| `realtime`            | Yes                | Yes                    | Yes                           |
| `reservation`         | No                 | No                     | No                            |
| `queue`               | Yes                | Yes                    | Yes                           |
| `forwarder_broadcast` | No                 | No                     | No                            |

Reservation orders do not use site-based queue entry. Their queueing behavior
is managed through the reservation hold state machine (redispatch queue).

### Order Source to Dispatch Semantics

Each order source maps to a default dispatch semantics via
`ORDER_SOURCE_DISPATCH_SEMANTICS_MAP`:

| Order Source | Default Dispatch Semantics |
| ------------ | -------------------------- |
| `app`        | `realtime`                 |
| `web`        | `realtime`                 |
| `phone`      | `realtime`                 |
| `portal`     | `reservation`              |
| `api`        | `reservation`              |
| `concierge`  | `realtime`                 |

## 3. Reservation Hold State Machine

The reservation hold lifecycle tracks supply confirmation for reservation
orders. States and valid transitions are defined in
`RESERVATION_HOLD_VALID_TRANSITIONS`:

```
none ──► requested

requested ─────────┬──► released            assignment, cancellation
                   ├──► redispatch_queue    no supply before the window
                   └──► exception_hold      no supply inside the window

released ──────────┬──► redispatch_queue    offer rejected or lapsed, then no
                   │                        supply before the window
                   └──► exception_hold      offer rejected or lapsed, then no
                                            supply inside the window

redispatch_queue ──┬──► requested           retry dispatch
                   ├──► released            assignment, cancellation
                   └──► exception_hold      window reached without supply

exception_hold ────┬──► requested           operator releases to dispatch
                   └──► released            operator cancels
```

### State Descriptions

| State              | Meaning                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `none`             | Order has no reservation hold (realtime orders default to this)                                          |
| `requested`        | Hold created at booking time, awaiting supply confirmation                                               |
| `released`         | No hold is active — a driver is assigned (the offer may still be unanswered), or the order was cancelled |
| `redispatch_queue` | Dispatch failed before confirmation window; waiting for retry                                            |
| `exception_hold`   | Dispatch failed inside confirmation window; requires operator action                                     |

### Transition Rules

- `none` may only transition to `requested` (at booking creation).
- `requested` may transition to `released` (assignment), `redispatch_queue`
  (no supply before window), or `exception_hold` (no supply inside window).
- `redispatch_queue` may transition to `requested` (retry dispatch),
  `released` (cancel/assign), or `exception_hold` (window reached).
- `exception_hold` may transition to `requested` (operator chooses
  `release_to_dispatch`) or `released` (the order is cancelled, including
  operator `cancel_order` or order cancellation).
- `released` may transition to `redispatch_queue` or `exception_hold`, and only
  as a no-supply outcome. Assignment releases the hold before the driver
  answers, so an offer that is rejected or lapses leaves the order in
  `redispatch_required` or `dispatch_timeout` with a `released` hold. If the
  next round finds a driver, the hold stays `released`. If it finds nobody, the
  hold is taken back according to the confirmation window (section 4). This
  applies to autonomous retries and to operator redispatch alike.

Invalid transitions are rejected with `INVALID_HOLD_TRANSITION` error.

The hold does not decide whether an order is closed or in an active trip; the
order status does. Redispatch refuses `cancelled`, `completed`, and
`proof_pending` orders with `ORDER_NOT_READY_FOR_DISPATCH` before any hold
transition is evaluated. For an active-trip reservation (`driver_accepted`,
`enroute_pickup`, `arrived_pickup`, or `on_trip`), operator redispatch checks
eligible replacement supply before cancelling the active assignment or task: the
driver currently assigned to the active trip does not count as a replacement
driver, so if no other eligible driver is available, redispatch refuses with
`ORDER_NOT_READY_FOR_DISPATCH` and leaves the order, active assignment, driver
task, and resource reservations untouched instead of moving the hold to
`redispatch_queue` or `exception_hold`. Active-trip reservations that do have an
eligible replacement driver and realtime orders retain their existing behavior.
An autonomous no-supply round for an order that has closed, entered an active
trip, or still has an active assignment (including `proof_pending`, whose
assignment remains `accepted`) is refused with `DISPATCH_ROUND_SUPERSEDED`.

`reservationHoldExpiresAt` starts as the booked pickup window and is overwritten
with the current time whenever the hold is released or an operator sends the
order back to dispatch. It is not refreshed when the hold returns to
`redispatch_queue`. Nothing uses it to expire a reservation; escalation depends
only on the confirmation window.

## 4. Exception-Hold Criteria

An order enters `exception_hold` when all of the following are true:

1. `dispatchSemantics === "reservation"`
2. The current time is within the confirmation window
   (reservation start minus `confirmationWindowMinutes`)
3. No eligible supply is available

The confirmation window is defined per `businessDispatchSubtype`, with an
explicit rule for `ordinary_taxi` + `taxi_reservation`:

| Scope / Subtype                                           | Confirmation Window  |
| --------------------------------------------------------- | -------------------- |
| `enterprise_dispatch`                                     | 30 minutes           |
| `credit_card_airport_transfer`                            | 60 minutes           |
| `travel_agency_transfer`                                  | 90 minutes           |
| `insurance_replacement_vehicle`                           | 120 minutes          |
| `ordinary_taxi` + `taxi_reservation` (subtype `null`)     | 30 minutes           |
| `multi_taxi_direct` + `taxi_reservation` (subtype `null`) | None (no escalation) |

`ordinary_taxi` + `taxi_reservation` uses 30 minutes to align with
`enterprise_dispatch` and the existing 30-minute modification/cancellation
cutoff for scheduled taxis. `multi_taxi_direct` + `taxi_reservation` remains
unchanged: without a `businessDispatchSubtype`, it has no confirmation-window
escalation and stays in `redispatch_queue` when no supply is available.

### Exception-Hold Reason Codes

Defined in `EXCEPTION_HOLD_REASON_CODES`:

- `no_eligible_supply` — dispatch attempted, no candidates found
- `confirmation_window_expired` — redispatch queue reached the window boundary
- `driver_rejected_in_window` — driver rejected assignment inside the window
- `manual_escalation` — operator escalated manually

### Exception-Hold Resolution

Operators resolve exception holds via `POST /orders/:orderId/resolve-exception-hold`:

```json
{
  "resolution": "release_to_dispatch" | "cancel_order",
  "operatorId": "ops-user-001",
  "reason": "Supply confirmed manually"
}
```

- `release_to_dispatch`: sets order back to `ready_for_dispatch`, hold to
  `requested` so the reservation can re-enter dispatch legally
- `cancel_order`: cancels the order, hold to `released`

Both resolutions produce audit logs and dispatch trace entries.

## 5. Verification Anchors

- `packages/contracts/src/index.ts` — contract types and policy constants
- `apps/api/src/modules/owned-mobility/owned-mobility.service.ts` — enforcement
- `apps/api/src/modules/owned-mobility/owned-mobility.controller.ts` — endpoint
- `apps/api/tests/unit/owned-mobility.service.test.ts` — test coverage
- `tests/unit/reservation-reject-no-supply-20261225/` and
  `tests/integration/voice-customer-service/r03-reservation-reject-no-supply.integration.test.ts`
  — a released hold returning to the queue or to exception hold
- `tests/unit/voice-scheduled-hold-20261225/voice-scheduled-hold.test.ts` and
  `tests/integration/voice-customer-service/r03-voice-scheduled-hold.integration.test.ts`
  — voice scheduled reservation holds, `taxi_reservation` qualification
  dispatch, 30-minute confirmation window boundary, and scheduler escalation
