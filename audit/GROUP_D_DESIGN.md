# Group D — Payment Lifecycle & Recovery (proposed design, NOT implemented)

F-01, F-04, F-05 and the newly found F-12 are one problem: **the system has no stable
identity for a logical payment, and cannot tell "definitely not charged" from "unknown".**

The headline proposal is a **deletion**, not an addition: `idempotency_keys` goes away.

---

## 1. Why the simplest design removes a table

`idempotency_keys` exists to answer "have I already done this request?". But the hold
*already* answers that — it is the resource being paid for, it is durable, and it has a
state machine. The extra table only duplicated that answer, and duplicating it is what
created F-04: an `IN_PROGRESS` row cleared solely by a `catch` that never runs on `SIGKILL`.

Delete the table and F-04 cannot occur. What the HTTP key provided is replaced by three
things that are enforced on the **resource** rather than on a client-supplied header:

| Guarantee | Old mechanism | New mechanism |
|---|---|---|
| Two concurrent pays → one charge | idempotency row race | `transition(HELD → PAYMENT_PENDING)` carries `AND status='HELD'`; one row, one winner |
| Never a second charge while one is unresolved | *(none — this was the F-01 hole)* | partial unique index: at most one `INITIATED` attempt per hold |
| Retry returns the original result | stored response JSON | the booking row itself |
| Gateway charges at most once per attempt | *(none — fresh UUID each time)* | **deterministic `provider_ref`** |

The `Idempotency-Key` header becomes optional and advisory. A client that forgets it is
still safe, which the old design could not promise.

---

## 2. Durable payment identity

```
provider_ref = `pay_${holdId}_${attemptNo}`
```

- Derived from the **hold**, not from a client header and not from `randomUUID()`.
- `attemptNo` increments **only after a definitive decline**, so a retry of an *unresolved*
  attempt reuses the same ref and the gateway dedupes it.
- `UNIQUE(provider_ref)` already exists. Two requests computing the same `attemptNo`
  collide on insert (`23505`) — one proceeds, one is told a payment is in flight.

This is what fixes the real hole behind F-01: today `providerRef` is a fresh UUID per
attempt, so the gateway has no key to dedupe on. Nothing double-charges only because the
state machine wedges the hold first — protection by accident.

---

## 3. Schema changes (two columns, one index, one table dropped)

```sql
DROP TABLE idempotency_keys;

ALTER TABLE payment_attempts
  ADD COLUMN attempt_no  INT NOT NULL DEFAULT 1,
  ADD COLUMN refunded_at TIMESTAMPTZ;          -- SUCCEEDED + refunded_at => compensated

-- At most ONE unresolved attempt per hold. This is the constraint that makes
-- "never issue an independent charge while the previous outcome is unresolved"
-- a database guarantee rather than an application convention.
CREATE UNIQUE INDEX uniq_unresolved_attempt
    ON payment_attempts (hold_id) WHERE status = 'INITIATED';

ALTER TABLE seat_holds
  ADD COLUMN pre_payment_expires_at TIMESTAMPTZ;   -- F-12: restore on decline
```

**Status model stays at three values.** No new enum: `INITIATED` (submitted, outcome
unknown), `SUCCEEDED` (captured; `refunded_at` distinguishes held from compensated),
`FAILED` (definitive decline). The eight outcomes the brief lists map onto
`(status, refunded_at, gateway lookup)` without further columns.

---

## 4. Three lifecycles, kept separate

```
HTTP request   ──►  may time out, be retried, or vanish.   Carries NO authority.
Reservation    ──►  HELD → PAYMENT_PENDING → CONFIRMED | HELD | EXPIRED | RELEASED
Payment        ──►  INITIATED → SUCCEEDED [→ refunded] | FAILED
```
An HTTP timeout says nothing about the payment. A successful payment says nothing about
the booking. A rolled-back booking transaction does not undo a charge.

---

## 5. Transaction boundaries

```
  TX-A  READ      hold + its unresolved attempt (one query)            ── decide START or RESUME
        ─────────────────────────────────────────────────────────────
  TX-B  START     transition HELD → PAYMENT_PENDING
                    pre_payment_expires_at := expires_at
                    expires_at := GREATEST(expires_at, now + window)
                  INSERT payment_attempts(ref, attempt_no, INITIATED)   ── 23505 ⇒ in flight
        COMMIT
        ─────────────────────────────────────────────────────────────
        gateway.charge(ref)        ★ NO TRANSACTION OPEN, NO withRetry ★
        ─────────────────────────────────────────────────────────────
  TX-C  CAPTURE   UPDATE attempt → SUCCEEDED  WHERE ref=$1 AND status='INITIATED'
                  transition PAYMENT_PENDING → CONFIRMED (requireUnexpired)
                  INSERT booking
        COMMIT                                      ── all three, or none
        ─────────────────────────────────────────────────────────────
  TX-D  DECLINE   UPDATE attempt → FAILED      WHERE ref=$1 AND status='INITIATED'
                  transition PAYMENT_PENDING → HELD
                    expires_at := pre_payment_expires_at     ── F-12
        COMMIT
        ─────────────────────────────────────────────────────────────
        gateway.refund(ref)        ★ NO TRANSACTION OPEN ★
  TX-E  COMPENSATE UPDATE attempt SET refunded_at=NOW() WHERE ref=$1 AND refunded_at IS NULL
```

Every state write carries its expected-from predicate, so a late or duplicated writer
affects zero rows instead of corrupting a newer state.

---

## 6. Recovery execution flow

One function, `resolvePayment(holdId)`, used by **both** the HTTP path and the reconciler.
Sharing it is what makes "two reconcilers racing a request" safe without leases.

```
resolvePayment(holdId):
  booking exists?                      → return it                        (replay)
  unresolved attempt?  ── no  ──────────► START  (TX-B → charge → TX-C/TX-D)
                       └─ yes ──────────► RESUME:
        ask gateway.getStatus(ref):
          NOT_CHARGED   → TX-D (mark FAILED, hold back to HELD, deadline restored)
          CHARGED       → hold still valid?  yes → TX-C  (confirm — F-01's lost booking)
                                             no  → refund + TX-E  (F-05's compensation)
          PROCESSING    → 409 PAYMENT_IN_PROGRESS, leave state untouched
          UNAVAILABLE   → 503, leave state untouched; reconciler retries later
```

**Crash coverage** — every window is resolved by the same path on the next touch:

| Process dies… | Durable state left behind | Resolution |
|---|---|---|
| before TX-B | nothing | nothing to do |
| after TX-B, before charge | attempt `INITIATED` | gateway says NOT_CHARGED → TX-D |
| **after charge, before TX-C** | attempt `INITIATED` | gateway says CHARGED → TX-C or refund |
| after TX-C, before HTTP response | booking exists | replay |
| after refund, before TX-E | `refunded_at` null | refund is idempotent; TX-E re-runs |

The F-04 stranding is gone because there is no `IN_PROGRESS` row to strand: the durable
state is the attempt row, and an attempt row is always resolvable by asking the gateway.

---

## 7. Why no leases, fences or extra workers

Asked for explicitly, so stated explicitly. Stale writers are neutralised by **conditional
updates on monotonic states**, not by ownership tokens:

- `WHERE status='INITIATED'` — a stale settle after someone else resolved affects 0 rows.
- `WHERE refunded_at IS NULL` — a duplicate refund records nothing twice.
- `uniq_unresolved_attempt` — a stale START cannot open a second charge.
- `gateway.getStatus` is a **read**, so two resolvers reach the same conclusion.

A lease would add a clock dependency and a new failure mode (lease expiry mid-work) to
solve a problem these predicates already solve. The reconciler stays a `setInterval` in the
existing process — no new worker, no queue.

---

## 8. Simulated gateway (persistent, independent)

Built on `tests/audit/RecordingGateway.ts`, promoted to `src/adapters/payment/`:

- Writes to its own table on its **own connection**, outside any booking transaction, so a
  booking rollback cannot erase a charge.
- `charge(ref, amount)` — **idempotent on `ref`**: a repeat returns the first outcome.
- `getStatus(ref)` → `CHARGED | NOT_CHARGED | PROCESSING | UNAVAILABLE`.
- `refund(ref)` — idempotent; refunding an unknown ref is a no-op.
- Injectable: latency, decline rate, **lost response** (charge commits, call throws),
  late success, duplicate callback, outage.
- Survives backend restart, which is the whole point — the in-memory mock made crash
  testing meaningless.

**Modelled:** lost responses, ambiguous outcomes, outages, duplicates, crash recovery.
**Not modelled:** real network partitions, provider-side reversals, settlement windows,
multi-currency.

---

## 9. Deterministic regression tests to be written

Each asserts the **gateway ledger** (net money), not local status.

| # | Scenario | Required outcome |
|---|---|---|
| D-1 | Charge succeeds, response lost, hold valid | resume confirms; 1 charge, 1 booking, net = price |
| D-2 | Charge succeeds, response lost, hold expired | resume refunds; 1 charge, 1 refund, **net 0**, 0 bookings |
| D-3 | **Hard kill** between charge and TX-C, then restart | reconciler resolves; net = price or 0, never 2 charges |
| D-4 | Definitive decline, then legitimate retry | 2 attempts, 1 success, net = price, deadline restored |
| D-5 | Two concurrent pays, same hold | 1 charge, 1 booking |
| D-6 | Two concurrent pays, **different** idempotency keys | 1 charge (the index, not the header, enforces it) |
| D-7 | Reconciler racing a live confirmation | exactly one resolution; no double charge, no double refund |
| D-8 | Two reconcilers, same attempt | one resolution |
| D-9 | Refund succeeds, response lost | idempotent; net 0, exactly 1 refund |
| D-10 | Gateway unavailable during resume | state untouched, 503, later retry resolves |
| D-11 | Decline restores pre-payment deadline (F-12) | `expires_at` back to its pre-payment value |
| D-12 | Late success after seat reallocated (F-05) | other user keeps the seat; net 0 for the loser |

Hard kill means `SIGKILL`, not a thrown exception.

---

## 10. Open decisions for you

1. **Dropping `idempotency_keys`** — it deletes a table and eliminates F-04 structurally,
   but removes same-key-different-body rejection and changes one passing test. I recommend
   it: the guarantee moves from a header the client may omit onto the resource itself.
2. **`PROCESSING` → 409 and let the client retry**, rather than blocking the request while
   polling the gateway. Simpler, and no request is held open on an external system.
3. **Payment window stays 10 min, now restored on decline.** Alternative is no extension at
   all plus sweeper exclusion, but that protects a seat indefinitely if the gateway never
   answers. I recommend keeping the bounded window.
