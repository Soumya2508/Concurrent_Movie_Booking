# Engineering Audit — Concurrent Movie Booking

One consolidated record. Every result below was produced by running code against real
PostgreSQL 16 and Redis 7. Each finding was reproduced by an executable test BEFORE it
was fixed, and those tests stay in `tests/audit/` as regressions.

**Status: complete.** Rounds 1–2, Groups A–D and the final verification phase are all
implemented and verified. Every confirmed finding (**F-01 … F-17**) is resolved;
accepted limitations are listed in §10. Design record in `GROUP_D_DESIGN.md`.

Run everything with `./scripts/regression.sh` (and `SHEDDER=redis ./scripts/regression.sh`
for the optional shedder). 20 suites, both configurations, all passing — §10.

---

## 1. Severity summary

| ID | Finding | Severity | State |
|---|---|---|---|
| **F-07** | One request can hold an **entire auditorium** (seat-count cap bypass) | **P1** | **FIXED** |
| F-01 | Payment failure wedges the reservation; retry impossible, customer refunded instead of booked | P1 | **FIXED (D)** |
| F-03 | No `lock_timeout` / `statement_timeout` / `idle_in_transaction_session_timeout` | P1 | **FIXED** |
| F-04 | `IN_PROGRESS` idempotency records stranded forever after a hard kill | P1 | **FIXED (D)** — table removed |
| **F-08** | A show that already started/ended can still be booked | P1 | **FIXED** |
| **F-09** | `ttlSeconds` unvalidated — 1-year holds accepted, `"abc"` returns HTTP 500 | P1 | **FIXED** |
| F-02 | Multi-row INSERT deadlocks under reversed seat order (11/25 trials) | P2 | **FIXED** |
| **F-10** | Duplicate seat ids return `409 SEATS_UNAVAILABLE` (false reason) instead of `400` | P2 | **FIXED** |
| **F-11** | FK deletion policy was accidental rather than decided | P3 | **DECIDED** |
| F-05 | Late payment after reallocation: inventory safe, money recovered only via reconciliation | — | Pass w/ caveat |
| F-06 | `uniq_active_seat_claim` survives `HELD → CONFIRMED` | — | **Refuted (claim holds)** |
| F-12 | A declined payment keeps the extended deadline | P2 | **FIXED** |
| F-13 | Cutoff used frozen `NOW()` and ran before lock acquisition | P3 | **FIXED** |
| **F-14** | In-flight refunds reported as hard invariant violations | **P2** | **FIXED** — §10 |
| **F-15** | A lost refund response treated as a refund failure; money back, nothing recorded | **P1** | **FIXED** — §10 |
| **F-16** | Load-shedder rejection reported a seat conflict that did not exist | **P2** | **FIXED** — §10 |
| **F-17** | "Amount not recorded yet" read as "gateway and application disagree" | **P2** | **FIXED** — §10 |

---

## 2. Round 2 — fundamental business logic

`node tests/audit/P2-fundamentals.mjs` — each test resets the world and takes fresh seats.

| ID | Scenario | Result | Verdict |
|---|---|---|---|
| B-01 | Hold against a nonexistent show | 400 VALIDATION_ERROR | PASS |
| B-03 | Seat belonging to a different show | 409 NO_ALLOCATION | PASS |
| B-04 | One request mixing seats from two shows | 409 NO_ALLOCATION | PASS |
| B-05 | Book a show that started 3 days ago | **201 — hold created** | **FAIL (F-08)** |
| B-07 | Duplicate seat id `[X,X]` | 409 SEATS_UNAVAILABLE | **FAIL (F-10)** |
| B-09 | `quantity:1` + 96 explicit seat ids | **201 — 96 seats held** | **FAIL (F-07)** |
| B-10 | `ttlSeconds = 31536000` (1 year) | 201, expires 2027-12-24 | **FAIL (F-09)** |
| B-11 | `ttlSeconds = "abc"` | **500 INTERNAL** | **FAIL (F-09)** |
| B-12 | Mixed available + held seats | 409, zero partial claims | PASS |
| B-13 | User B releases User A's hold | 404 HOLD_NOT_FOUND | PASS |
| B-14 | User B pays for User A's hold | 404 HOLD_NOT_FOUND | PASS |
| B-15 | Release an already-released hold | 204 then 409 | PASS |
| B-16 | Pay for a released hold | 409 HOLD_NO_LONGER_VALID | PASS |
| B-17 | Re-pay with a **different** idempotency key | 201 then 200; 1 booking, 1 charge | PASS |
| B-18 | Release a confirmed booking | 409 HOLD_NO_LONGER_VALID | PASS |
| B-19 | Client submits its own price fields | server charged its own price | PASS |
| B-20 | Show price ×10 after hold, then pay | held 28320, booked 28320 | PASS — price frozen at hold |

**Reading:** ownership, lifecycle, state-machine and pricing logic are sound. Every failure is
at the **HTTP input boundary**, which is hand-rolled and incomplete. That is a single
localised weakness, not a design problem.

### F-07 — entire-auditorium hold (P1)
`src/http/routes/holds.ts` computes `quantity: Number(body.quantity ?? explicitSeats?.length ?? 1)`.
`HoldSeatsUseCase` validates `quantity` is 1–10, but `ExplicitSeatStrategy` ignores `quantity`
and allocates **every id in `explicitSeats`**. Sending `{quantity: 1, seatIds: [...96 ids]}`
passes validation and claims the hall.
```
requested 15 explicit seats with quantity=1 -> HTTP 201, held 15
requested 96 explicit seats with quantity=1 -> HTTP 201, held 96
```
*Fix:* validate `explicitSeats.length` against the cap, not the client-supplied `quantity`.

### F-08 — bookable after the show has ended (P1)
`startsAt` is read only for display and the peak-surcharge rule. No code path compares it to
now. *Fix:* reject holds where `starts_at <= now()` (plus a cutoff), enforced in SQL so a
concurrent clock change cannot slip past a read-then-act gap.

### F-09 — `ttlSeconds` unvalidated (P1)
Negative → hold already expired. 1 year → seat locked until 2027. `"abc"` → `NaN` reaches
`make_interval` → **HTTP 500**. *Fix:* integer bounds check, clamp to a server maximum.

### F-10 — duplicate seat ids misreported (P2)
`[X, X]` violates `seat_hold_items_pkey` and is surfaced as `SEATS_UNAVAILABLE`, telling the
client someone else holds a seat that is free. *Fix:* de-duplicate and reject at the boundary;
distinguish the PK violation from the unique-claim violation by `constraint` name.

### F-11 — inconsistent FK cascade topology (P3)
```
bookings.hold_id         -> seat_holds   NO ACTION
payment_attempts.hold_id -> seat_holds   CASCADE
seat_hold_items.hold_id  -> seat_holds   CASCADE
seat_holds.show_id       -> shows        CASCADE
```
Deleting a show cascades to `seat_holds` and then fails on `bookings`. Safe by accident,
unintentional by design. *Decision needed:* bookings should probably be `RESTRICT` deliberately
(you must not silently delete financial records), with the cascade chain documented.

---

## 3. Round 1 — adversarial scenarios

### F-01 (P1) — payment failure wedges the reservation

Originally reproduced by `tests/audit/T1-double-charge.ts`. That file has since been
**deleted**: it instantiated `PayAndConfirmUseCase`, `ReconcilePaymentsUseCase` and the
idempotency store, none of which survived Group D, so it could no longer run. The
property it protected — one charge however the request is repeated — is now covered by
D-6, D-7 and S7, which exercise the replacement design. Output below is the original
reproduction, kept as the record of the defect:
```
attempt 1 -> gateway charged ₹396.48, settle() failed
   idempotency row: DELETED (abandon)
attempt 2 (same key) -> HOLD_NO_LONGER_VALID  (hold is PAYMENT_PENDING, TX1 needs HELD)
reconciliation -> refunded
   bookings created: 0   NET PAID: ₹0.00
```
**Root cause.** Three interacting faults: (a) the catch only refunds when the attempt is
`SUCCEEDED`, but the failure *was* `settle()`, so the attempt is still `INITIATED` and the
compensation branch is skipped; (b) `abandon()` deletes the idempotency row, permitting a
retry; (c) the retry's TX1 requires `status='HELD'` and the hold is `PAYMENT_PENDING`, so it
can never succeed. The customer is charged, refunded 120 s later, and never gets the seat.

The predicted **double charge did not occur** — but only because the state machine blocks
re-entry before the gateway is reached. `providerRef` is still a fresh UUID per attempt
(`PayAndConfirmUseCase.ts:63`), so the gateway has no stable key to dedupe on. The protection
is accidental and disappears if `PAYMENT_PENDING → HELD` becomes reachable on a non-decline.

### F-02 (P2) — single-statement INSERT does not eliminate deadlock
`node tests/audit/T2-deadlock.mjs`. `unnest()` preserves caller array order.

| Array order | ok | 40P01 deadlock | 55P03 lock timeout |
|---|---|---|---|
| Reversed `[A1,A2]` vs `[A2,A1]` | 25 | **11** | 14 |
| Sorted | 25 | **0** | 25 |
| 3-way cycle, unsorted | 25 | 1 | 49 |
| 3-way cycle, sorted | 25 | **0** | 50 |

The README claim *"no application-level lock ordering to get right"* is **false**. Single-statement
insertion removes partial acquisition and cleanup; it does **not** remove the need for ordering.
Sorting is necessary but must not be claimed to eliminate every deadlock in the system —
`sweepExpired`, `dropClaims` and reconciliation take locks on other paths that were not analysed.

### F-03 (P1) — unbounded database waiting
```
lock_timeout = 0   statement_timeout = 0   idle_in_transaction_session_timeout = 0
```
Observed during F-02: one `idle in transaction` session blocked another indefinitely.
A single stalled client can hold a seat claim and exhaust the 20-connection pool.

### F-04 (P1) — stranded idempotency records
`node tests/audit/T3-T4-fixed.mjs`
```
retry 1 / 2 / 3 (after sweep + reconcile): HTTP 409 REQUEST_IN_FLIGHT
idempotency row still: IN_PROGRESS
```
`IN_PROGRESS` is cleared only by `abandon()` inside a `catch` — **which does not run on SIGKILL**.
No TTL, no sweeper coverage, no recovery path. A timeout alone would not be a safe fix: it does
not prove the original operation stopped running.

### F-05 — late payment after reallocation: PASS with caveat
B keeps the seat, exactly one booking, no double booking. A's money is recovered only by
reconciliation (≥120 s), not by the immediate catch — same root cause as F-01.

### F-06 — confirmed-seat protection: REFUTED (the claim holds)
Claim rows are retained through `HELD → CONFIRMED`; a direct SQL double-claim bypassing all
application code is rejected (`23505 uniq_active_seat_claim`); neither sweeper nor reconciliation
strips it.

---

## 4. Verified guarantees (do not regress these)

- Database-enforced: one active claim per `(show_id, seat_id)`; one booking per hold.
- Multi-seat holds are all-or-nothing, including the mixed available/held case (zero partial rows).
- Ownership checks hold for release and pay across simulated identities.
- Price is frozen at hold creation; a later show-price change does not alter the booking amount.
- The client cannot influence price.
- Correctness is identical with `SHEDDER=noop` (Redis entirely absent).
- Terminal states are terminal: a confirmed booking cannot be released.

---

## 5. Audit-quality notes (the tests lied four times)

Recorded because it is the most transferable lesson here.

1. Deadlock harness rolled each transaction back as soon as its *own* insert settled → the two
   sides rarely overlapped → read 1/30 instead of 11/25.
2. Stranded-key test used a fabricated `request_hash` → hit the `HASH_MISMATCH` branch and
   reported "recovered" when the real branch was never reached.
3. Late-payment test ran with the shedder on → a stale shed key blocked user B → zero bookings,
   which the script mislabelled as a double booking.
4. Round 2 ran without per-test isolation → B-09's bulk grab starved eight later tests into
   meaningless `400`s; and a leftover past-dated `Old Film` show sorted first in `listShows()`
   (ordered by `starts_at`) so `shows[0]` silently became a 5-seat stub. A BIGINT compared as a
   string also turned a passing price-freeze test into a false FAIL.

Every one of these reported a confident wrong answer. **A test that does not reach the code it
names is worse than no test.**

---

## 6. Proposed remediation order (not yet applied)

**Group A — input boundary (F-07, F-08, F-09, F-10).** Small, independent, no concurrency
interaction. Fix together, one regression test each.

**Group B — bounded waiting (F-03).** Set `lock_timeout`, `statement_timeout`,
`idle_in_transaction_session_timeout`; map `55P03`/`57014` to a distinct response, **not** 409.

**Group C — deterministic ordering (F-02).** Sort seat ids before insert; audit lock order on
`sweepExpired`, `dropClaims` and reconciliation before claiming anything broader.

**Group D — payment lifecycle (F-01, F-04, F-05 together).** The largest piece and the only one
needing design before code: durable payment identity, resumable operations, and distinguishing
*definitely not charged* from *unknown*. Must not be patched piecemeal.

Groups A–C are mechanical. Group D is a design decision and should be written down before
implementation.


---

## 7. Remediation — Groups A, B, C (applied and verified)

Verified 2026-12-24 against PostgreSQL 16 + Redis 7. Full suite run twice: with Redis
and with `SHEDDER=noop`.

### Group A — fundamental business correctness

The central change is **where** the rules live. Every invariant moved into
`src/domain/reservationPolicy.ts` and is enforced by the use case, not the route, so the
Simulation Lab, a test or any future entry point gets the same rules. F-07 existed
precisely because the route derived `quantity` from the client, the use case validated
that derived number, and `ExplicitSeatStrategy` then ignored it.

| Finding | Fix | Evidence |
|---|---|---|
| F-07 | Count is taken from `explicitSeats.length` when present, never the client's `quantity`; `assertAllocationWithinCap` re-checks the **actual allocation** after the strategy runs | 96-seat request → `400` |
| F-08 | Cutoff policy with three rules: HOLD refused within 15 min of start; PAYMENT_START refused once started; **PAYMENT_COMPLETE always allowed** (the charge is in flight — refusing takes money and gives nothing). Enforced in SQL inside the hold transaction, so a clock crossing cannot slip between read and write | 6/6 boundary cases at −3 days, −1 min, +5, +14, +16, +1440 min |
| F-09 | Customers never set hold duration; server default only. Override honoured solely where the lab surface is enabled, and clamped to 1–1800 s | 1-year → `400`, `"abc"` → `400` (was `500`) |
| F-10 | Duplicates **rejected, not de-duplicated** — silently collapsing `[A1,A1]` would charge for one seat while the client believes it bought two. Backstop distinguishes `seat_hold_items_pkey` (caller error → 400) from `uniq_active_seat_claim` (real conflict → 409) | `[X,X]` → `400` |
| F-11 | FK policy decided by what each record **is**: temporary/derived → CASCADE; historical/financial → RESTRICT. `payment_attempts` changed CASCADE → RESTRICT. Consequence is intended: a show with bookings or payments cannot be deleted without an explicit decision about the financial records | policy documented in `db/schema.sql` |

**Result: 17/17 fundamentals pass** (was 11/17), plus 6/6 transactional cutoff cases.

### Group B — bounded resource consumption

Postgres defaults all three waits to 0, i.e. *forever*. One stalled transaction holding a
seat claim could block every competing request, each pinning a pool connection.

Timeouts are passed as **libpq startup options**, not issued as a `SET` from a pool
`connect` handler. The handler version raced the pool's own first query on the same client
and a connection could briefly serve traffic before its `SET` landed.

```
lock_timeout = 5000   statement_timeout = 15000   idle_in_transaction_session_timeout = 30000
connectionTimeoutMillis = 5000   (bounded pool acquisition)
```

Infrastructure pressure is now `503 SERVICE_BUSY` + `Retry-After`, never `409`. Conflating
them would tell a user a free seat was taken during a lock wait.

```
external transaction holds the seat lock, uncommitted
  request terminated (did not hang)              5025ms
  bounded by lock_timeout                        5025ms
  reported as 503 SERVICE_BUSY, not 409          HTTP 503 pg=55P03
  pool after:  size=1 idle=1 queued=0
  seat bookable once the blocker releases        HTTP 201
```
**9/9 pass.** The scenario that hung indefinitely during the F-02 work now terminates in
~5 s and the pool recovers with no leaked connections.

### Group C — concurrency correctness

`unnest()` preserves caller array order, so `[A1,A2]` against `[A2,A1]` took the
unique-index locks in opposite orders. Seat ids are now **sorted before insert**.

Three other paths took row locks and were audited:
- **lazy expiry** in `createHold` — now locks `seat_holds` through an ordered
  `SELECT … ORDER BY id FOR UPDATE` subquery
- **sweeper** — now `FOR UPDATE SKIP LOCKED`; it is hygiene, so stepping over a row another
  transaction owns is correct, and removes it from every lock cycle
- **`dropClaims`** — scoped to a single `hold_id`; left as is, noted as unanalysed

`withRetry` re-executes its callback, so an external effect inside it would be replayed and
a deadlock would become a double charge. Audited: no `gateway.*` call appears inside any
`withRetry`/`withTransaction` scope, and the rule is documented at the function.

| Measurement | Before | After |
|---|---|---|
| Deadlocks, reversed 2-seat order (25 trials) | **11** | — |
| 200 overlapping reversed-order API requests | — | **0 deadlocks, 0 5xx** |
| `pg_stat_database.deadlocks` after the run | — | **0** |

**Not claimed:** that sorting removes every possible deadlock. `dropClaims` and
reconciliation were not exhaustively analysed.

### Full regression after A + B + C

| Suite | With Redis | No Redis |
|---|---|---|
| Unit (domain, databases stopped) | 7/7 | 7/7 |
| Integration | 8/8 | 8/8 |
| Fundamentals | 17/17 | 17/17 |
| Transactional cutoff | 6/6 | — |
| Bounded waiting | 9/9 | — |
| Invariant harness | 300 runs, **0 violations**, p99 36.6 ms | 150 runs, **0 violations**, p99 36.8 ms |

### Defect introduced and fixed during this work
The first Group B implementation set timeouts from a `pool.on('connect')` handler, which
raced the pool's own startup query (`client.query() when the client is already executing a
query`) and left a window where a connection served traffic without timeouts. Replaced with
libpq startup options. Recorded because it is exactly the class of bug this audit exists to
catch — a fix that introduced its own race.


---

## 8. Post-acceptance checks on Groups A–C

| # | Check | Result |
|---|---|---|
| 1 | PAYMENT_COMPLETE bypasses only the show-start cutoff | **PASS** — expired hold 409, other user 404, released hold 409; only the cutoff is bypassed |
| 2 | Cutoff vs transaction timestamp | **PASS with caveat** — `NOW()` is frozen at transaction start (measured: 0 ms drift over 1201 ms). Slop bounded by `lock_timeout` (5 s). Immaterial against a 900 s HOLD margin; **F-13** for PAYMENT_START |
| 3 | Pool exhaustion, 40 blocked vs pool of 20 | **PASS** — 39×409 + 1×503, max 5051 ms; 8 unrelated bookings all succeeded in ≤19 ms. No overall request deadline exists (bound = 5 s acquire + 5 s lock) |
| 4 | Reversed-order deadlock, progress asserted | **PASS** — exactly one winner in **30/30** rounds, winner holds its seats, 0 5xx, `pg_stat_database.deadlocks = 0` |
| 5 | FK RESTRICT vs expired-hold cleanup | **PASS** — sweeper expires the hold, releases claims, retains the payment record, seat reclaimable. (First run's 409 was a bounded shedder false-rejection, not an FK problem) |
| 6 | Outdated claims corrected | **DONE** — README's false deadlock claim replaced with the measurement and the correction |

### F-12 (P2, new) — a declined payment keeps the extended deadline
Entering payment extends `expires_at` to +10 min. A decline returns the hold to `HELD`
**without restoring the original deadline**.
```
hold TTL requested       : 20s
expires_at after decline : +580s  (status HELD)
```
A user who triggers a decline converts a 20-second hold into a ten-minute one. Mild
denial-of-inventory. Folded into Group D, where the deadline policy lives.

### F-13 (P3) — FIXED: cutoff clock semantics and check ordering
Two defects in one. `NOW()` is `transaction_timestamp()`, so a transaction waiting on a lock
evaluated the cutoff against when it *began*; and the check ran **before** the contended seat
locks were acquired, so the show could cross its cutoff during the wait.

Fix: the cutoff now uses `clock_timestamp()`, and is **re-validated after the seat claims are
inserted** — i.e. after lock acquisition — so the decision reflects the moment the seats were
actually secured.

Expiry deliberately **keeps `NOW()`**. A transaction must not see a hold expire underneath it
mid-flight, and the real guard against a stale actor is the `AND status = <from>` predicate
plus the row lock on `seat_holds`, which serialises a confirm against a concurrent lazy
expiry: whichever commits first wins and the other matches zero rows. The two clocks answer
different questions — "has the show started in the real world?" versus "was this hold valid
when I began?" — so they are deliberately different.

Regression: `tests/audit/F13-clock-semantics.ts`. A hold is started while the show is open,
blocks on an externally-held seat lock, the show crosses its cutoff during the wait, and the
hold is correctly rejected with `SHOW_NOT_BOOKABLE` leaving zero claim rows. 3/3.

### Not fixed, recorded accurately: no end-to-end request deadline
Earlier wording in this document implied an overall bound of "5 s pool acquisition + 5 s lock
wait". **That was wrong and is withdrawn.** Per-statement timeouts do not compose into a
request bound:

- pool acquisition ≤ 5 s, **per connection attempt**
- each statement ≤ 15 s (`statement_timeout`), and a transaction runs several
- `withRetry` makes up to **3 attempts** of a whole transaction on `40001`/`40P01`, with
  backoff between them
- the gateway call sits outside all of it with its own latency

So the true worst case is the sum of those, not the maximum, and no single value bounds it.
What *is* bounded: every individual database wait, and the retry count. What is not: the
request as a whole. Measured behaviour under full pool pressure (40 blocked requests against
a pool of 20) showed unrelated bookings still completing in ≤19 ms, so this is a tail-latency
gap rather than an availability risk — but it is a gap, and an explicit end-to-end deadline
is the correct fix if it ever matters.


---

## 9. Group D — payment lifecycle and recovery (implemented)

Verified 2026-12-24 against PostgreSQL 16 + Redis 7. Full suite run with `SHEDDER=noop`
first, then with Redis.

### What was built

**`idempotency_keys` was deleted.** It duplicated an answer the hold already gives, and
that duplication *was* F-04: an `IN_PROGRESS` row cleared only by a `catch`, which never
runs on `SIGKILL`. Removing the table makes the defect unreachable. Safety moved onto the
resource — one winner of `HELD → PAYMENT_PENDING`, a partial unique index permitting at
most one unresolved attempt per hold, and a `provider_ref` derived from the hold so the
gateway deduplicates a repeat.

**The gateway became recoverable.** Accepting a charge commits `planned_outcome` and
`settle_at` in the same statement that creates the ledger row, so settlement is a pure
function of the row and the clock. `settleDue()` completes any operation whose time has
come, from any process. Nothing about an outcome lives in worker memory.

**`NOT_FOUND` is no longer treated as failure.** It means *not submitted yet*. Either the
same ref is resumed (the gateway deduplicates the original worker's late call), or the ref
is `void`ed first — and only a `VOIDED` return licenses marking the attempt `FAILED`.
`void` and `charge` are the same `ON CONFLICT DO NOTHING` insert, so exactly one can win a
never-touched reference.

**Confirmation and compensation are mutually exclusive**, decided in one transaction that
locks the exact attempt. Zero rows from the confirm update is never read as "refund": the
booking-exists check inside the lock distinguishes "someone else confirmed" from
"reservation is dead". The compensation decision is committed *before* any external refund
call, and `refunded_at` is written only after the gateway verifiably reports `REFUNDED`.

**Captured amount is read from the gateway**, not from our own row, and compared against
the frozen reservation price. A mismatch forces compensation.

**Expiry semantics unified on `clock_timestamp()`.** Revision 1 of the design kept `NOW()`
for expiry and contradicted its own deadline section. Every eligibility comparison now uses
the wall clock, evaluated after the relevant locks.

**Lock ordering**, reviewed across initiation, confirmation, decline, expiry and
compensation: `payment_attempts → seat_holds → seat_hold_items → bookings`. Payment paths
always take the attempt first; non-payment paths never touch `payment_attempts`, so the two
families cannot form a cycle.

### Results

| Suite | SHEDDER=noop | SHEDDER=redis |
|---|---|---|
| Unit (domain, databases stopped) | 7/7 | 7/7 |
| Integration | 8/8 | 8/8 |
| Fundamentals (Group A) | 17/17 | 17/17 |
| Transactional cutoff (Group A) | 6/6 | — |
| Bounded waiting (Group B) | 9/9 | 9/9 |
| Deterministic ordering (Group C) | 0 deadlocks / 200 requests | — |
| F-13 clock semantics | 3/3 | — |
| **D-suite (D-1 … D-26)** | **12/12** | **12/12** |
| **D-races (real gateway)** | **7/7** | **7/7** |
| **Hard kill (SIGKILL)** | **10/10** | — |
| Invariant harness | 200 runs, 0 violations, p99 39.9 ms | 200 runs, 0 violations, p99 36.2 ms |

Hard-kill evidence, with the kill *verified* before asserting recovery:

```
D-25  gateway PROCESSING is durable before the kill      processing=1
D-3   the server is genuinely dead (kill verified)       health unreachable
D-25  attempt stays unresolved across the kill           attempt=INITIATED
D-3   interrupted charge settles without the original worker
D-3   reconciler confirms the booking it paid for        bookings=1 net=28320
        report={"scanned":1,"confirmed":1,"gatewaySettled":1}
D-3   never charged twice                                charges=1 refunds=0
D-19  reconciler completes the refund after restart      refunds=1 net=0
D-20  repeat reconciliation does not double-refund       refunds=1
```

### Invariants extended

I4 was wrong after Group D: a compensated attempt is `SUCCEEDED` with no booking *by
design*. It now reads "money KEPT without a booking" (`refunded_at IS NULL`). Three added:

- **I5** a confirmed booking is never refunded
- **I6** gateway and application agree on every captured amount
- **I7** refunds never exceed captures

### Removed API semantics

`KEY_REUSED_WITH_DIFFERENT_BODY` is gone, and the integration test asserting it was
replaced by one asserting the stronger property: three different keys plus one request with
no key, fired together, produce exactly one charge. Documented in README "Payment API
semantics", together with the fact that a retry after a definitive decline is a new attempt
rather than a replay.

**Migration:** not backwards compatible (drops a table, adds a `NOT NULL` column). No
incremental migration — a development database reset is required and `docker compose up`
performs it on boot.

### Test defects found during this work

Two more, both of which produced confident wrong answers before being caught — the fifth
and sixth instances in this audit:

1. **The hard-kill test was not killing anything.** `spawn('npx', ['tsx', …])` creates a
   process *tree*; killing the `npx` parent left the real server running, and it quietly
   finished the booking itself. The result looked like successful recovery. Fixed by
   spawning the binary directly, detached, killing the process group — and the test now
   **asserts the server is unreachable** before asserting anything about recovery.
2. **Fixture shows hijacked `shows[0]` again.** A crashed F-13 run left `Clock Probe` rows
   behind; `listShows()` orders by `starts_at`, so a near-start fixture sorted first and
   every test reaching for `shows[0]` silently booked against a show inside its cutoff.
   Fixed structurally: `bookableShowId()` picks a show at least an hour out, no test
   reaches for `shows[0]`, and fixture cleanup runs in `finally`.

---

## 10. Final verification phase

Four requirements: prove restarts are non-destructive, prove every D-1..D-26 scenario
is exercised, settle the Redis question, and finish the Simulation Lab. Four new
defects surfaced while doing it.

### F-14 (P2) — in-flight refunds reported as invariant violations

I4 read `status='SUCCEEDED' AND refunded_at IS NULL AND no booking`. A compensated
attempt is `SUCCEEDED` with `refund_required_at` set and `refunded_at` still null until
the external refund completes — which is exactly the state a `SIGKILL` in D-19 leaves
behind. Recoverable, bounded, in-flight work was reported as a hard violation.

Reproduced by constructing the post-compensation / pre-refund state directly:

```
I4 violations=1  "No money is KEPT without a booking"
>> a refund that is merely IN PROGRESS is reported as a violation
```

**Fixed** by splitting the check into two kinds, which is the distinction the dashboard
was missing:

| kind | meaning | examples |
|---|---|---|
| **invariant** | the books do not balance and will not fix themselves | I1–I9 |
| **pending** | bounded work still in flight | P1 payments awaiting an outcome · P2 refunds decided, awaiting execution · P3 gateway operations not yet settled |

I4 now fires only on money kept with **no refund decision recorded**. Two invariants
were added so nothing can hide in `pending` indefinitely: **I8** (a recorded refund
decision is carried out within the recovery window) and **I9** (a payment reaches a
definite outcome within the recovery window). The window defaults to 120s and is
overridable per request so tests can reach the escalation without waiting.

### F-15 (P1) — a lost refund response was treated as a refund failure

`executeRefund`'s catch block assumed the refund had not happened. The refund takes
effect in the ledger *before* the response returns, so a lost response left the money
already back with `refunded_at` never written. P2 never drained and I8 would eventually
report a permanent inconsistency over money that had in fact been returned.

This is the **same mistake** as the original "gateway `NOT_FOUND` means definitive
failure" bug on the charge side: inferring an outcome from an exception rather than
asking the gateway. The catch now re-reads gateway state and records completion when it
reports `REFUNDED`, `VOIDED` or `DECLINED`.

Found by writing D-10, one of the five scenarios that had never been exercised.

### F-16 (P2) — a shed rejection reported a seat conflict that did not exist

The load shedder threw `SeatsUnavailableError`, so an admission refusal was answered
`409 SEATS_UNAVAILABLE`. The shedder is advisory and can reject a seat Postgres
considers free; a stale key from an abandoned request does exactly that. Demonstrated
with a planted key on a seat holding **zero** claims in the database:

```
whileKeyHeld=503 SERVICE_BUSY  dbClaims=0  afterExpiry=201
```

Telling a user "someone else has that seat" when nobody does is the same lie this
project already refuses to tell during a lock wait (`errorMapper`, F-03). A shed
rejection is now `503 SERVICE_BUSY` with `Retry-After`, carrying `shed: true`.

**Accepted trade-off, stated plainly.** With the shedder enabled a loser is told "retry"
rather than "taken", which is honest but less informative, and it invites a retry where
a 409 would have ended the attempt. The shedder is off by default, so the default
configuration always gives the truthful 409. Three integration tests encoded 409 as the
only acceptable rejection and were updated to accept either.

### F-17 (P2) — "not recorded yet" read as "the two systems disagree"

Found by the randomized invariant harness, not by a hand-written test: run 252 of 300
reported an I6 violation while the final state was entirely consistent.

I6 compared `p.captured_paise IS DISTINCT FROM g.captured_paise`. `IS DISTINCT FROM`
makes `NULL ≠ 28320`, so in the window between the gateway settling to `CHARGED` and
the application writing the amount back, an attempt with nothing recorded yet read as a
disagreement between gateway and application.

```
I6 violations=1  sample={"captured_paise":null,"gateway_paise":28320}
P1 (payments awaiting outcome) = 1        <- the correct description of that state
```

**Fixed**: I6 compares only values the application has actually written. "Not written
yet" is P1, escalated by I9 if it persists. F-8 in the regression pins the other half —
an amount that genuinely differs is still caught.

### Restart durability

The boot path destroyed data. `db/schema.sql` opened with nine `DROP TABLE` statements
and `seed.ts` with a `TRUNCATE`, so every `docker compose up` silently wiped the
previous run's bookings, reservations, payment attempts and ledger rows.

| before | after |
|---|---|
| `schema.sql` drops nine tables | idempotent `CREATE ... IF NOT EXISTS`, plus an additive forward migration for pre-Group-D databases |
| `seed.ts` begins `TRUNCATE ... CASCADE` | no-op when a catalogue already exists |
| destruction reachable from the boot command | only `npm run db:reset -- --yes`, which no boot path invokes |

Proven by `tests/audit/E-durability.mjs` (15 checks): state survives a graceful
restart, a re-run of the exact compose boot command, and a `SIGKILL`; an unresolved
payment survives a kill and is resolved afterwards by a process that never saw the
charge; `db:reset` refuses without `--yes`; and no boot file executes a drop or a
truncate. E-6 scans **code with comments stripped** — the first version of that check
matched its own explanatory prose.

### Scenario coverage: D-1 to D-26

The earlier report of "D-suite 12/12" counted tests in one file, not coverage of the
26 specified scenarios. **Five were specified and never exercised.** They are now, and
writing them was worthwhile: D-10 is what exposed F-15.

| # | Scenario | Test | Result |
|---|---|---|---|
| D-1 | Lost response, hold valid | `D-suite` | net = price |
| D-2 | Lost response, hold expired | `D-suite` | refunded, net 0 |
| D-3 | Hard kill between charge and TX-C | `D-hardkill` | recovered, 1 charge |
| D-4 | Decline then retry | `D-suite` | 2 attempts, 1 charge |
| D-5 | Five repeated declines | `D-suite` | deadline unmoved |
| D-6 | Concurrent pays, same hold | `D-suite` | 1 charge |
| D-7 | Concurrent pays, different keys | `D-suite` | 1 charge |
| **D-8** | **Reconciler racing an in-flight confirm** | **`G-missing-scenarios`** | **1 booking, 1 charge, 1 attempt** |
| **D-9** | **Two (six) reconcilers concurrently** | **`G-missing-scenarios`** | **1 booking, 1 charge** |
| **D-10** | **Refund takes effect, response lost** | **`G-missing-scenarios`** | **1 refund, net 0 — exposed F-15** |
| D-11 | Gateway unavailable | `D-suite` | no charge, reservation intact |
| D-12 | Late success after reallocation | `D-suite` | compensated |
| D-13 | Decline after reservation deadline | `D-suite` | no confirmation |
| D-14 | Worker pauses before charge | `D-races` | ≤ 1 charge |
| D-15 | `NOT_FOUND`, original charge late | `D-suite`, `D-races` | exactly 1 charge |
| D-16 | Old declined response during a newer attempt | `D-races` | 0 rows; newer untouched |
| D-17 | Confirmation races the refund decision | `D-races` | exactly one of the two |
| D-18 | Confirm wins, loser affects 0 rows | `D-races` | loser does not refund |
| D-19 | Crash after `refund_required_at`, before refund | `D-hardkill` | refund completed, net 0 |
| D-20 | Refund succeeds, response lost | `D-hardkill` | exactly 1 refund |
| **D-21** | **Capture recovered before expiry** | **`G-missing-scenarios`** | **booked with ONE client call** |
| D-22 | Reconciliation finds an unresolved refund | `D-hardkill` | refund completed |
| D-23 | Reconciliation never creates an attempt | `D-suite` | count unchanged |
| **D-24** | **Payment waits on a lock across expiry** | **`G-missing-scenarios`** | **compensated, never confirmed** |
| D-25 | Gateway `PROCESSING` survives termination | `D-hardkill`, `D-races` | resolved after restart |
| D-26 | Captured amount differs from the frozen price | `D-suite` | compensation, not confirmation |

**Recovery requires no client retry** (D-21): the client makes exactly one HTTP call for
the whole lifecycle, and the background reconciler books the seat. Asserted by counting
the client's calls, not by inspection.

### Two more tests that passed for the wrong reason

That brings the count of harness defects in this project to eight. Both of these
passed their assertions while never establishing the situation they claimed to test.

1. **D-9 raced nothing.** With only `lostResponseRate` set, the HTTP worker recovered
   the payment in-process before any reconciler ran, so six "concurrent reconcilers"
   contended over an already-settled attempt. Fixed with a slow charge, and the premise
   (`INITIATED=1 PROCESSING=1`) is now asserted before the race.
2. **D-24 never reached the code it was about.** Locking `seat_holds` before the
   transition produced a refusal with no charge at all — a correct outcome, but not the
   post-capture decision the scenario exists to test. The money must be captured first
   and the lock taken on the **attempt** row, which TX-C acquires before the hold. The
   test now asserts `captured=1` and a real lock waiter before judging the outcome.

The same mistake appeared a third time in the lab: scenario S8 reported "reconciliation
confirmed it" when the request had in fact recovered itself, because the reconcile
report showed `0 confirmed` and nothing checked. It now takes the gateway offline during
the charge so the worker genuinely cannot resolve it.

### Five routes deleted in silence

An edit to `lab.ts` replaced a larger block than intended and removed `GET /config`,
`POST /config`, `GET /pg-settings`, `POST /reset` and `GET /state-machine`. Nothing
failed: the typechecker was clean, the backend started, the UI rendered. It had simply
stopped being able to read its own configuration.

Two guards were added. `tests/audit/I-api-surface.mjs` asks every endpoint the frontend
and the suites depend on, and `tsconfig.tests.json` typechecks the tests — which
immediately found `T1-double-charge.ts` still importing three classes deleted in Group D
(it would have crashed if run) and four other stale type errors. The tests had never
been typechecked, which is how that file rotted unseen.

Typechecking does not catch a `.mjs` file, so the audit directory was also swept by
running every file in it. `T3-T4-fixed.mjs` failed with
`relation "idempotency_keys" does not exist` — it tested the semantics of the table
Group D removed. Both it and `T1-double-charge.ts` were **deleted** rather than repaired:
the properties they protected are now covered by D-6, D-7 and lab scenario S7 against
the replacement design. `RecordingGateway.ts` went with them, having no remaining users.
Three one-off scripts that still run and still measure something (`T2-deadlock.mjs` for
the F-02 evidence, `D0-targeted-checks.mjs`, `D0b-recheck.mjs`) were added to
`scripts/regression.sh` instead, so they cannot rot unnoticed either.

### Redis: retained, off by default

`SHEDDER` defaults to `noop`, and the Redis client is now constructed on first use, so
a default process opens no connection at all. Verified against a **real** `redis-server`
kill rather than an adapter swap — swapping to the no-op adapter is a configuration
change made by a cooperative process, which proves nothing about losing Redis.

| check | result |
|---|---|
| default config opens no Redis connection | `shedder=noop adapter=noop connectionOpened=false` |
| Redis killed mid-flight | bookings continue, no invariant violated |
| 40 racers, one seat, Redis dead | exactly 1 winner, 39 × 409, 0 × 5xx |
| Redis restarted | shedder resumes, no intervention |
| stale shed key | 503 + Retry-After, never a false 409 |
| 60-way contention | Postgres-only 91ms vs shedder 71ms (≈20–30%, variable) |

**Decision: keep it, opt-in.** It is ~90 lines, fails open on every path, and is
provably removable. It earns its place as a demonstration that an advisory component
can be removed without touching correctness — not as a performance requirement.

### Final regression

Both configurations, same results.

| suite | checks | noop | redis |
|---|---|---|---|
| typecheck (src + tests) | — | PASS | PASS |
| unit / domain (databases stopped) | 7 | PASS | PASS |
| integration | 8 | PASS | PASS |
| I api surface | 18 | PASS | PASS |
| P2 fundamentals | 17 | PASS | PASS |
| A transactional cutoff | 6 | PASS | PASS |
| B bounded waiting | 9 | PASS | PASS |
| C lock ordering | 200 req, 0 deadlocks | PASS | PASS |
| T2 deadlock measurement | sorted vs reversed | PASS | PASS |
| D0 targeted checks | 18 | PASS | PASS |
| D0b resource pressure | pool saturation | PASS | PASS |
| F13 clock semantics | 3 | PASS | PASS |
| D suite | 12 | PASS | PASS |
| D races | 7 | PASS | PASS |
| G missing scenarios | 6 | PASS | PASS |
| F invariant classes | 8 | PASS | PASS |
| H redis reality | 7 | PASS | PASS |
| invariant harness | 300 runs, 0 violations | PASS | PASS |
| D hard kill (SIGKILL) | 10 | PASS | PASS |
| E restart durability | 15 | PASS | PASS |
| **20 suites** | | **all pass** | **all pass** |

Plus `tests/ui/parity.py`: Normal Booking Mode and the Simulation Lab touch an
identical set of booking endpoints (`POST /api/holds`, `POST /api/holds/:id/pay`,
`GET /api/shows/:id/seats`), recorded from real browser traffic. The lab's only extra
calls are `/api/lab/*` controls, none of which create or confirm a reservation.

### Known limitations (accepted, not defects)

1. **No end-to-end request deadline.** `lock_timeout` and `statement_timeout` bound
   individual database operations, not a whole request. Several bounded waits can still
   add up. Stated in §8 and not claimed otherwise anywhere.
2. **Deadlocks are not eliminated, only handled.** Sorting seat ids removed the
   measured deadlocks (11/25 → 0/200), but the system does not claim deadlock freedom.
   `withRetry` retries `40P01` and `40001` three times with jittered backoff;
   exhaustion is counted and surfaced, never hidden. The dashboard shows both counts.
3. **The shedder trades information for throughput** (F-16): a shed loser is told
   "retry", not "taken". Off by default.
4. **Single process.** No multi-instance test. Correctness rests on database
   constraints that are indifferent to process count, but that is reasoning, not a
   measurement, and it is not claimed as one.
5. **Simulated payment gateway.** It models durability, settlement delay, lost
   responses and unavailability, but it is not a real payment integration and no real
   money moves.
6. **The lab and chaos endpoints are unauthenticated** and must not be exposed
   publicly. Set `LAB_ENABLED=false` to remove the entire router.
7. **No authentication.** `userId` is a client-supplied UUID. Ownership checks compare
   that value; they are not a security boundary. Out of scope by instruction.
8. **`POST /api/lab/expire-hold/:id`** exists so the browser can reach the compensation
   path, because starting a payment deliberately extends the reservation deadline. It
   is a lab control, inside the same router as the other chaos endpoints.
