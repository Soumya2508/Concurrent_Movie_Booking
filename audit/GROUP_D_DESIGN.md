# Group D — Payment Lifecycle & Recovery (revision 2)

**Status: IMPLEMENTED and verified.** Covers F-01, F-04, F-05, F-12. Results in
`ENGINEERING_AUDIT.md` §9; the final verification phase, including the four defects
found afterwards (F-14 … F-17), is in §10. This document is the design record; where
the implementation differs it is noted inline.

Revision 2 addresses the review. Its two central corrections — that `NOT_FOUND` is not a
definitive failure, and that confirmation and compensation must be mutually exclusive —
were first demonstrated by throwaway prototypes. Those prototypes have been **deleted**:
both properties are now covered by permanent regressions (`D-15`, `D-16`, `D-17`, `D-18`
in `tests/audit/D-races.ts`), and a design document should not point at files that no
longer exist.

**Scenario coverage.** All 26 scenarios below map to an executable test. Five of them
(D-8, D-9, D-10, D-21, D-24) were specified here but never exercised until the final
phase; the full mapping table is in `ENGINEERING_AUDIT.md` §10.

Retained from revision 1: hold-based payment identity, independently persisted gateway
effects, separate reservation and payment deadlines, the existing reconciliation worker,
and dropping `idempotency_keys`.

---

## 1. Gateway state machine

The previous design's fatal assumption was that an absent charge means no charge will
happen. It only means **none has been submitted yet**. The gateway therefore needs an
explicit way to close a reference, and that close must be atomic against a charge.

**Ledger row:** `(ref PRIMARY KEY, state, amount_paise, created_at, settled_at, refunded_at)`

```
          charge (CAS insert)                  settle
  (none) ───────────────────────► PROCESSING ─────────► CHARGED ──refund──► REFUNDED
     │                                 ▲                   │
     │ void (CAS insert)               │ later duplicate   │ (refund only from CHARGED)
     ▼                                 │ charge returns    │
  VOIDED ◄── charge REFUSED            │ the current state └──► DECLINED (definitive)
```

| Operation | Semantics |
|---|---|
| `charge(ref, amt)` | `INSERT … ON CONFLICT DO NOTHING`. Winner owns the ref, performs the external effect, then `UPDATE … WHERE state='PROCESSING'`. A loser reads and returns the existing state — so a duplicate charge is deduplicated, and a charge on a `VOIDED` ref is **refused**. |
| `void(ref)` | `INSERT … VOIDED … ON CONFLICT DO NOTHING`. Succeeds **only** on a ref the gateway has never seen. If a row exists it returns that state — so void cannot cancel a charge already in flight. |
| `getStatus(ref)` | `NOT_FOUND \| PROCESSING \| CHARGED \| DECLINED \| VOIDED \| REFUNDED`, plus injectable `UNAVAILABLE`. |
| `refund(ref)` | `UPDATE … SET state='REFUNDED' WHERE state='CHARGED'`. Idempotent; a second call matches zero rows and reads `REFUNDED`. |

**Exactly one of charge and void can win a never-touched ref**, because both are the same
`ON CONFLICT DO NOTHING` insert on the primary key. Measured with 20 concurrent racers:
one ledger row, one unambiguous terminal state, customer charged 0 or 1 times — never more.

### What each status licenses

| Gateway says | Attempt may become | Reservation may be released? |
|---|---|---|
| `DECLINED` | `FAILED` | yes — definitive, no future charge possible |
| `VOIDED` | `FAILED` | yes — we closed it; a later charge is refused |
| `CHARGED` | `SUCCEEDED` | no — resolve via confirm or compensate |
| `PROCESSING` | nothing | no — leave unresolved |
| `NOT_FOUND` | **nothing** | **no** — see below |
| `UNAVAILABLE` | nothing | no — leave unresolved |

**`NOT_FOUND` never justifies `FAILED`.** Two legal responses:

- **Reservation still eligible → resume the same ref.** Call `charge(ref)` ourselves. If the
  original worker later charges the same ref it is deduplicated. Verified: resume charges
  once, the late duplicate returns `deduped=true`, total charged = one unit.
- **Reservation no longer eligible → `void(ref)` first.** Only if void returns `VOIDED` may
  the attempt become `FAILED`. If void returns `PROCESSING` or `CHARGED`, someone charged
  after all: the attempt stays unresolved and is handled as a capture.

---

## 2. Confirmation and compensation are mutually exclusive

Revision 1 decided confirmability *before* acting, which is a stale-decision race. The
review also correctly caught that revision 1's TX-E only touched `refunded_at` while the
prose claimed the refund path had consumed `INITIATED` — those contradicted each other.

**Mechanism: one short transaction that locks the exact attempt row and takes one of two
permanent decisions.** No leases, no fencing tokens.

```
BEGIN
  SELECT * FROM payment_attempts WHERE id = $attempt FOR UPDATE   ← serialises both paths

  if refund_required_at IS NOT NULL      → COMMIT, return ALREADY_REFUND_REQUIRED
  if a booking exists for this hold      → COMMIT, return ALREADY_CONFIRMED   (never refund)
  if attempt.amount <> hold.amount       → go to COMPENSATE                   (amount check)

  UPDATE seat_holds SET status='CONFIRMED'
   WHERE id=$hold AND status='PAYMENT_PENDING' AND expires_at > NOW()

  if rowCount = 1:                        ── CONFIRM
      UPDATE payment_attempts SET status='SUCCEEDED' WHERE id=$attempt AND status='INITIATED'
      INSERT INTO bookings (...)
      COMMIT
  else:                                   ── COMPENSATE
      UPDATE payment_attempts
         SET status='SUCCEEDED', refund_required_at = clock_timestamp()
       WHERE id=$attempt AND refund_required_at IS NULL
      COMMIT
END

-- ONLY after the decision has committed:
gateway.refund(ref)
UPDATE payment_attempts SET refunded_at = clock_timestamp()
 WHERE id=$attempt AND refunded_at IS NULL
```

Why each guard exists:

- **`FOR UPDATE` on the attempt** is the whole mechanism. Two resolvers cannot be inside the
  decision at once, so the choice is made once and is durable before any external call.
- **`refund_required_at IS NOT NULL` → stop.** Compensation permanently forecloses confirmation.
- **booking-exists check → stop, do not refund.** This is the review's point: zero rows from
  the confirm update does *not* mean "refund". It may mean another worker already confirmed.
  The check is inside the lock, so the answer cannot change under us.
- **Amount check** against the frozen booking price; a mismatch forces compensation.

Measured: 10 concurrent resolvers on one captured attempt → exactly 1 `CONFIRMED`,
9 `ALREADY_CONFIRMED`, **0 chose refund**, 1 booking row. With the hold expired → exactly 1
`REFUND_REQUIRED`, the other `ALREADY_REFUND_REQUIRED`, 0 bookings. Confirm-then-late-worker
→ `ALREADY_CONFIRMED`, no refund flagged.

This is **transaction-enforced**, not database-enforced. Recorded as such; a cross-table
CHECK cannot express it.

---

## 3. Stale attempt operations

Reservation status alone cannot say *which* attempt owns the `PAYMENT_PENDING` phase. The
fix needs no new column, because `uniq_unresolved_attempt` already permits only one
`INITIATED` attempt per hold: a superseded attempt is by definition no longer `INITIATED`.

**Rule: mutate the attempt first, check `rowCount`, and abort before touching the
reservation or the booking if it did not succeed.**

```
TX-D (decline):
  UPDATE payment_attempts SET status='FAILED'
   WHERE id=$attempt AND status='INITIATED'        ← an old attempt matches 0 rows here
  if rowCount = 0 → ROLLBACK, re-read authoritative state, do nothing else
  UPDATE seat_holds SET status='HELD', expires_at = reservation_expires_at
   WHERE id=$hold AND status='PAYMENT_PENDING'
```

A delayed response from an older declined attempt therefore cannot move a newer attempt's
reservation: it fails at the first statement and never reaches the second. Every
conditional mutation in the payment path follows this order and checks `rowCount`.

---

## 4. Payment identity

```
provider_ref = `pay_${holdId}_${attemptNo}`
```

Derived from the hold, never from a client header, never `randomUUID()`. `attemptNo`
increments **only when the previous attempt is definitively incapable of producing a future
charge** — i.e. gateway `DECLINED`, or `VOIDED` by us. Never on `NOT_FOUND`, `PROCESSING`
or `UNAVAILABLE`.

---

## 5. Schema

```sql
DROP TABLE idempotency_keys;

ALTER TABLE payment_attempts
  ADD COLUMN attempt_no         INT NOT NULL DEFAULT 1,
  ADD COLUMN refund_required_at TIMESTAMPTZ,
  ADD COLUMN refunded_at        TIMESTAMPTZ,
  ADD CONSTRAINT refund_order CHECK (refunded_at IS NULL OR refund_required_at IS NOT NULL);

CREATE UNIQUE INDEX uniq_unresolved_attempt
    ON payment_attempts (hold_id) WHERE status = 'INITIATED';

-- Reconciler work queue: unresolved charges and unresolved refunds.
CREATE INDEX idx_attempts_unresolved ON payment_attempts (created_at)
    WHERE status = 'INITIATED';
CREATE INDEX idx_attempts_unrefunded ON payment_attempts (refund_required_at)
    WHERE refund_required_at IS NOT NULL AND refunded_at IS NULL;

-- F-12: the customer's own deadline, written once and never moved.
ALTER TABLE seat_holds ADD COLUMN reservation_expires_at TIMESTAMPTZ;
UPDATE seat_holds SET reservation_expires_at = expires_at
 WHERE reservation_expires_at IS NULL;                       -- backfill
ALTER TABLE seat_holds ALTER COLUMN reservation_expires_at SET NOT NULL;
```

Attempt status stays at three values. `refund_required_at` and `refunded_at` express the
compensation sub-states without a new enum:

| Meaning | Representation |
|---|---|
| Not submitted | no attempt row |
| Submitted, outcome unknown | `INITIATED` |
| Definitive decline / voided | `FAILED` |
| Captured, booking made | `SUCCEEDED`, both timestamps null |
| Refund decided, not yet executed | `SUCCEEDED`, `refund_required_at` set |
| Refund complete | `SUCCEEDED`, both set |

---

## 6. Deadline policy (F-12)

```
on hold creation      reservation_expires_at := expires_at            (immutable thereafter)
on payment start      expires_at := GREATEST(expires_at, clock_timestamp() + 600s)
                      reservation_expires_at UNCHANGED
on definitive failure expires_at := reservation_expires_at            ← restored
on unknown outcome    expires_at UNCHANGED                            ← protection continues
during reconciliation expires_at NEVER extended
```

Repeated declines cannot accumulate: every restore writes the same immutable value. Ten
declines leave the deadline exactly where one did. If that deadline has already passed, the
restore sets a past value and the hold expires immediately — correct.

Reservation eligibility is evaluated with `clock_timestamp()` **after** the relevant locks
are acquired (the F-13 pattern, already shipped in Group C).

---

## 7. Transaction boundaries

```
TX-A  READ       hold + its unresolved attempt                → decide START or RESUME
      ────────────────────────────────────────────────────────────────────────────
TX-B  START      HELD → PAYMENT_PENDING, extend expires_at only
                 INSERT attempt(ref, attempt_no, INITIATED)     → 23505 ⇒ already in flight
      COMMIT
      ─── gateway.charge(ref)   ★ no transaction open, never inside withRetry ★ ───
TX-C  RESOLVE    the single locked decision transaction of §2   → CONFIRM or REFUND_REQUIRED
      ─── gateway.refund(ref)   ★ only after TX-C committed ★ ───
TX-E  SETTLE     UPDATE attempt SET refunded_at WHERE refunded_at IS NULL
      ────────────────────────────────────────────────────────────────────────────
TX-D  DECLINE    attempt → FAILED (rowCount checked), then hold → HELD with deadline restored
```

`withRetry` wraps TX-B, TX-C, TX-D and TX-E — all pure SQL. It must never wrap `charge`,
`void` or `refund`: it re-executes its callback, so a deadlock retry would replay an
external effect.

---

## 8. Reconciliation

Runs on the **existing** `setInterval`. No new worker, no queue.

- **Every 20 s**, not "older than the payment window". Recovering a captured payment must
  happen *before* the reservation's protection lapses, so the customer gets the booking
  they paid for rather than a refund.
- Picks up two kinds of work:
  1. attempts `INITIATED` older than ~10 s → `resolveExistingAttempt`
  2. attempts with `refund_required_at` set and `refunded_at` null → retry the refund
- **Never starts a new payment attempt.** It resolves existing ones only; `START` is
  reachable solely from a client request.
- **Never extends `expires_at`.**
- `PROCESSING` and `UNAVAILABLE` leave state untouched and are retried next pass, so an
  operation interrupted by process termination is picked up after restart.

---

## 9. Recovery flow

One function, `resolveExistingAttempt(attemptId)`, shared by the HTTP path and the
reconciler. Sharing it is what makes their races safe.

```
booking exists for the hold?  → return it
load attempt:
  status FAILED              → nothing to do
  status SUCCEEDED
      refund_required_at set, refunded_at null → gateway.refund(ref); TX-E
      otherwise                                → nothing to do
  status INITIATED           → gateway.getStatus(ref):
        CHARGED              → TX-C   (confirm or record refund-required)
        DECLINED             → TX-D   (FAILED, deadline restored)
        VOIDED               → TX-D
        PROCESSING           → leave unresolved; retry next pass
        UNAVAILABLE          → leave unresolved; retry next pass
        NOT_FOUND            → reservation still eligible?
                                 yes → charge(ref) again  (resume the SAME ref)
                                 no  → void(ref):
                                         VOIDED                → TX-D
                                         CHARGED / PROCESSING  → treat as above
```

---

## 10. Crash recovery

| Process dies… | Durable state | Resolution |
|---|---|---|
| before TX-B | nothing | nothing to do |
| after TX-B, before `charge` | attempt `INITIATED`, gateway `NOT_FOUND` | eligible → resume same ref; else void → `FAILED` |
| **mid-charge** | gateway `PROCESSING` | left unresolved; settled on a later pass |
| **after charge, before TX-C** | `INITIATED`, gateway `CHARGED` | TX-C confirms, or records refund-required |
| after TX-C confirm | booking exists | replay returns it |
| **after TX-C refund-required, before `refund`** | `refund_required_at` set | reconciler executes the refund |
| after `refund`, before TX-E | gateway `REFUNDED`, `refunded_at` null | refund idempotent; TX-E re-runs |

No `IN_PROGRESS` row exists to strand, so F-04 cannot recur.

---

## 11. Changed API semantics (from dropping `idempotency_keys`)

To be documented in the README:

- `Idempotency-Key` becomes **optional and advisory**. Safety no longer depends on it;
  it is retained for request tracing only.
- `409 KEY_REUSED_WITH_DIFFERENT_BODY` **no longer exists**.
- Replay is by **resource**: re-posting a payment for a hold that is already booked returns
  that booking.
- **A retry after a definitive decline is a new payment attempt, not a replay.** It may
  legitimately produce a different outcome. This is a deliberate departure from classic
  HTTP idempotency semantics and must not be presented as preserving the original result.
- One existing integration test asserts the removed behaviour and will be replaced by
  D-7 (two different keys, one charge).

---

## 12. Deterministic regression tests

All assert the **gateway ledger** (exact charges, refunds, net), booking state, attempt
state and inventory protection. Hard kill means `SIGKILL`.

Carried over: D-1 lost response + hold valid → net = price · D-2 lost response + hold
expired → net 0 · D-3 hard kill between charge and TX-C · D-4 decline then retry ·
D-5 five repeated declines → deadline unmoved · D-6 concurrent pays same hold → 1 charge ·
D-7 concurrent pays different keys → 1 charge · D-8 reconciler racing confirm ·
D-9 two reconcilers · D-10 refund response lost · D-11 gateway unavailable ·
D-12 late success after reallocation · D-13 decline after reservation deadline.

Added from the review:

| # | Scenario | Required outcome |
|---|---|---|
| D-14 | Worker pauses before `charge`; another worker recovers | net ≤ 1 charge; the paused worker's later call deduplicates or is refused |
| D-15 | Gateway `NOT_FOUND`, original charge arrives late | exactly 1 charge total; no attempt marked FAILED on NOT_FOUND alone |
| D-16 | Old declined attempt's response arrives during a newer attempt | 0 rows on the attempt update; newer reservation untouched |
| D-17 | Confirmation races the refund decision | exactly one of CONFIRMED / REFUND_REQUIRED; never both |
| D-18 | Confirm succeeds in one worker, another's update affects 0 rows | the loser reports already-confirmed and does **not** refund |
| D-19 | Crash after `refund_required_at` commits, before `gateway.refund` | reconciler completes the refund; net 0 |
| D-20 | Refund succeeds, response or local write lost | exactly 1 refund; net 0 |
| D-21 | Reconciliation recovers a capture **before** reservation expiry | booking created without a client retry |
| D-22 | Reconciliation finds an unresolved refund | refund completed |
| D-23 | Reconciliation never creates a new attempt | attempt count unchanged across many passes |
| D-24 | Payment transaction waits on a lock across reservation expiry | no confirmation of an expired reservation; compensation instead |
| D-25 | Gateway `PROCESSING` survives backend termination | state preserved; resolved after restart |
| D-26 | Captured amount differs from the frozen booking price | compensation, never confirmation |

---

## 13. Open decisions

1. **Drop `idempotency_keys`** — eliminates F-04 structurally. Costs the semantics in §11.
   **Recommended.**
2. **`PROCESSING` → 409, client retries**; the reconciler resolves it regardless.
   **Recommended** — no request pinned to an external system.
3. **Keep the bounded 10-minute payment window**, with the reservation deadline restored on
   definitive failure only. **Recommended.**
4. **Add `void` to the gateway.** Not in revision 1; without it there is no way to make a
   `NOT_FOUND` attempt definitively dead, and abandoning one is unsafe. **Recommended** —
   it is one CAS insert and it is what a real provider's cancel operation does.
