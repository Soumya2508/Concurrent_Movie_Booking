# Concurrent Movie Booking — v2

A seat-reservation backend where **PostgreSQL is the sole authority for correctness**
and **Redis is an optional load shedder — off by default — that can be killed outright
without changing a single outcome**.

```bash
docker compose up --build        # → http://localhost:3000
```

That is the whole setup. Migration and seeding run on boot, and **both are
non-destructive**: restarting the stack keeps every booking, reservation, payment
attempt and ledger row from the previous run.

---

## The demo, in 60 seconds

1. Open <http://localhost:3000> in **two** browser windows. Hold a seat in one — it greys
   out in the other instantly (Server-Sent Events).
2. Switch to **Simulation Lab** → *Fire 200 concurrent requests*. One green bar, 199 grey
   409s, zero red. Every invariant stays green.
3. Run the nine **Scenarios**. Each drives the real endpoints and reads the gateway
   ledger and invariant checks back afterwards; nothing is asserted from the browser.
   `S8 Recovery & compensation` is the one to watch: one capture becomes a booking
   without the client ever retrying, the other becomes a refund.
4. Hit **Restore Redis shedder**, fire again. Identical correctness, different speed
   and a different rejection code (503 "retry" instead of 409 "taken" — see F-16).
5. Start **Autonomous virtual users** with a 35% abandon rate and watch abandoned seats
   free themselves when their deadline passes — with no sweeper running.

---

## What was wrong with v1

v1's `docs/ARCHITECTURE.md` line 51 said *"Redis is advisory, PostgreSQL is
authoritative."* The code did not do that. The hold path wrote:

```sql
UPDATE seats SET status='HELD', held_by=$1, held_until=$2 WHERE id=$3
```

No predicate. No constraint. **Postgres could not reject a conflicting hold**, so the
Redis `SET NX` was the only mutual exclusion in the system. The same document contradicted
itself 128 lines later: *"the Redis lock is the gatekeeper for holds."* Lose the Redis
keyspace on a restart or a failover and two users both hold seat H12, each believing they
own it, discovering otherwise only at payment time.

Three further defects, all now covered by regression tests:

| v1 defect | Consequence | v2 fix |
|---|---|---|
| Idempotency rows written `FAILED` on **transient** errors (`isLockOwnedBy` returns `false` on any Redis error) | One Redis blip permanently burned a request id; every correct retry got `REQUEST_ALREADY_PROCESSED` while the seat was still held | No `FAILED` status exists. A transient failure **deletes** the row (`IdempotencyStore.abandon`), so retries re-execute |
| `releaseSeatLock` inside the `try`, after `COMMIT` | If it threw, the request was marked failed for a booking that had **committed** — permanent client/DB disagreement | Lock release moved out of the committed path; compensation is explicit |
| `getSeatsForShow` awaited `getLockTTL` inside a `for` loop | One sequential Redis round trip per held seat on the endpoint the UI polled every 2s — the real cause of v1's 182 ms p50 | One SQL query for the whole map; SSE instead of polling |

---

## Architecture

```
HTTP routes ──▶ Application use cases ──▶ Domain (pure, zero I/O)
                         │
                         ▼
                      Ports  ◀── Postgres · Redis · Payment · Clock · EventBus
```

`src/domain/` imports nothing from `pg`, `ioredis`, `express` or `node:*`. The proof is
executable: **`npm run test:unit` passes with both databases stopped.**

### Where correctness lives

```sql
CREATE UNIQUE INDEX uniq_active_seat_claim ON seat_hold_items (show_id, seat_id);
```

That index is the guarantee. A double-hold is physically impossible, not merely unlikely.
`seats` has **no status column** — availability is derived from `seat_hold_items`, so
there is no second source of truth to drift.

### Multi-seat holds are one statement

```sql
INSERT INTO seat_hold_items (hold_id, show_id, seat_id)
SELECT $1, $2, s FROM unnest($3::uuid[]) AS s;
-- 23505 → someone holds one of these → ROLLBACK → 409
```

All-or-nothing across N seats by construction: no partial-acquire window and no cleanup
path to leak from.

**Correction (audit F-02).** An earlier version of this README claimed the single statement
also removed deadlock. That was false and measured as such: `unnest()` preserves caller
array order, so `[A1,A2]` against `[A2,A1]` took the unique-index locks in opposite orders
and deadlocked in **11 of 25 trials**. Seat ids are now **sorted before insert**, which gives
every transaction the same acquisition order; the same workload then produced 0 deadlocks
across 200 requests with `pg_stat_database.deadlocks = 0`. Lock ordering is still required —
the statement does not remove it, it only removes partial acquisition.

### Expiry is a predicate, not a job

Every read filters on `expires_at`, and a contending writer reclaims stale holds itself
before claiming:

```sql
UPDATE seat_holds SET status='EXPIRED'
 WHERE status IN ('HELD','PAYMENT_PENDING') AND expires_at <= NOW()
   AND EXISTS (SELECT 1 FROM seat_hold_items i WHERE i.hold_id = h.id AND i.seat_id = ANY($2));
```

The background sweeper is **hygiene**. Stop it for a week and the system stays correct.

### Hold lifecycle

```
HELD ──▶ PAYMENT_PENDING ──▶ CONFIRMED (terminal)
  │            │
  │            └──▶ HELD   (payment failed, not expired)
  ├──▶ RELEASED (terminal)
  └──▶ EXPIRED  (terminal, passive)
```

Two guards on every transition: `assertTransition(from, to)` in the domain, and
`AND status = $from` in the SQL. `rowCount === 0` means someone moved it first → 409.
`PAYMENT_PENDING` exists because **you cannot cancel a seat while a card charge is in
flight**; entering it extends the deadline to 10 minutes.

---

## Design patterns, and why each one is there

| Pattern | Where | Why it is justified |
|---|---|---|
| **State machine** | `domain/holdStateMachine.ts` | Five states, explicit transition table. Makes v1's unconditional status write unwritable. |
| **Strategy** | `domain/allocation/` | Two real policies: exact seats, or best-available contiguous block (sliding window, scored by centrality). |
| **Chain of responsibility** | `domain/pricing/` | Five ordered rules producing an itemised quote. Adding a loyalty discount touches one new file. |
| **Ports & adapters** | `ports/` + `adapters/` | What makes `SHEDDER=noop` a one-line change and the domain testable with no infrastructure. |
| **Value objects** | `money.ts`, `ids.ts` | `Money` in integer paise, never a float. Branded ids make `seatId`/`showId` mix-ups a compile error. |
| **Saga + compensation** | `PaymentService` | The charge runs with no DB transaction open; an unconfirmable capture is compensated, and invariants I4/I8 prove no money is kept without a booking or a refund. |

---

## Invariants, and what is merely in flight

Checked live at `GET /api/lab/invariants`, and after **every** randomized run in the harness.

A violation means the books do not balance and will not fix themselves. In-flight work
is a different thing and is reported separately — conflating the two was F-14.

| | Invariant (must always be zero) |
|---|---|
| **I1** | No seat is claimed by more than one hold |
| **I2** | Every booking has a `CONFIRMED` hold |
| **I3** | No seat claim belongs to a released or expired hold (no leaked inventory) |
| **I4** | No money is kept without a booking **and without a refund decision** |
| **I5** | A confirmed booking is never refunded |
| **I6** | Gateway and application agree on every **recorded** captured amount |
| **I7** | Refunds never exceed captures |
| **I8** | Every recorded refund decision is carried out within the recovery window |
| **I9** | Every payment reaches a definite outcome within the recovery window |

| | In flight (expected; escalates via I8 / I9) |
|---|---|
| **P1** | Payments awaiting a definite outcome |
| **P2** | Refunds decided, awaiting execution at the gateway |
| **P3** | Gateway operations not yet settled |

---

## Results (measured, 2-core container)

```
./scripts/regression.sh                 # PostgreSQL-only (the default)
SHEDDER=redis ./scripts/regression.sh   # with the optional shedder

20 suites, both configurations, all passing:

  typecheck (src + tests)            unit 7/7 (databases STOPPED)
  integration 8/8                    api surface 18/18
  fundamentals 17/17                 transactional cutoff 6/6
  bounded waiting 9/9                lock ordering: 200 req, 0 deadlocks
  deadlock measurement               targeted checks 18/18 + resource pressure
  clock semantics 3/3                D-suite 12/12
  D-races 7/7                        missing scenarios 6/6   (D-8,9,10,21,24)
  invariant classes 8/8              redis reality 7/7       (real redis-server kill)
  hard kill 10/10 (SIGKILL)          restart durability 15/15
  invariant harness: 300 randomized runs, 0 violations, 0 double bookings

200 concurrent requests for ONE seat, through the browser
  1 winner · 199 × 409 · 0 errors · p50 303ms · p99 452ms

60 concurrent requests for ONE seat, backend
  PostgreSQL-only   91ms   1 winner · 59 × 409
  with shedder      71ms   1 winner · 59 × 503 retry      (~20–30%, variable)
```

All 26 Group D scenarios map to an executable test — the table is in
`audit/ENGINEERING_AUDIT.md` §10.

The harness takes a seed — a failure prints the seed that reproduces it. That is how
F-17 was found: run 252 of 300 reported an inconsistency the final state did not have.

The ~25% latency gain from the shedder only appeared after it was moved **in front of**
the allocation query and pricing chain. Behind them it was architecturally pointless:
measured p50 went 750 ms → 435 ms purely from reordering.

---

## Payment API semantics (changed in Group D)

`idempotency_keys` was **removed**. It existed to answer "have I already done this
request?", which the hold already answers — and duplicating that answer created a defect
where an `IN_PROGRESS` row was cleared only by a `catch` block, which never runs on
`SIGKILL`, stranding the key permanently.

Safety now comes from the **resource**, not from a client-supplied header:

| Guarantee | Mechanism |
|---|---|
| Concurrent payments → one charge | `HELD → PAYMENT_PENDING` carries `AND status='HELD'`: one winner |
| No second charge while one is unresolved | `uniq_unresolved_attempt` partial unique index |
| A repeat never double-charges the gateway | `provider_ref = pay_<holdId>_<attemptNo>`, derived from the hold |
| Retry returns the original result | the booking row |

What changed for clients:

- **`Idempotency-Key` is optional and advisory.** A client that omits it is still safe.
- **`KEY_REUSED_WITH_DIFFERENT_BODY` no longer exists.**
- **A retry after a definitive decline is a NEW attempt, not a replay.** It may
  legitimately produce a different outcome. This is a deliberate departure from classic
  HTTP idempotency and is not presented as preserving the original response.
- New responses: `402 PAYMENT_FAILED`, `409 PAYMENT_IN_PROGRESS`, `409 REFUND_PENDING`,
  `409 PAYMENT_COMPENSATED`, `503 GATEWAY_UNAVAILABLE`.

The integration test that asserted the removed behaviour was replaced by one asserting the
stronger property: three different keys plus one request with no key, fired together,
produce exactly one charge.

---

## Data durability across restarts

**Restarting preserves everything.** This was not always true: `schema.sql` used to open
with nine `DROP TABLE` statements and `seed.ts` with a `TRUNCATE`, so every
`docker compose up` silently destroyed the previous run's bookings.

| command | effect |
|---|---|
| `docker compose up` / `npm run migrate` | idempotent and additive — nothing is lost |
| `npm run seed` | no-op when a catalogue already exists |
| `npm run db:reset -- --yes` | **destroys everything.** Refuses without `--yes` |
| `npm run db:rebuild` | reset + migrate + seed, in one explicit step |

A database created before Group D migrates **forward** rather than being dropped:
`reservation_expires_at` is added nullable, backfilled from `expires_at`, then made
`NOT NULL`; the payment-attempt columns are added with `IF NOT EXISTS`; the accidental
`CASCADE` on `payment_attempts.hold_id` is replaced with `RESTRICT`; and the obsolete
`idempotency_keys` table is dropped.

Proven by `tests/audit/E-durability.mjs` — 15 checks covering a graceful restart, a
re-run of the exact compose boot command, a `SIGKILL`, an unresolved payment recovered
after a restart by a process that never saw the charge, and a scan proving no boot path
executes a drop or a truncate.

---

## Running the tests

```bash
./scripts/regression.sh                  # everything, PostgreSQL-only
SHEDDER=redis ./scripts/regression.sh    # everything, with the optional shedder
npm run typecheck                        # src AND tests
npm run test:unit                        # domain only — works with both databases stopped
npm run test:integration
npm run test:invariants                  # randomized harness, seeded
npm run test:ui                          # browser: Booking / Lab use-case parity
```

Individual audit suites live in `tests/audit/` and each prints its own table:

| file | covers |
|---|---|
| `P2-fundamentals.mjs` | business rules: seat caps, cutoffs, TTL validation |
| `A-cutoff-transactional.ts` | the show-start cutoff under concurrency |
| `B-bounded-waiting.mjs` | timeouts, 503 vs 409, pool saturation |
| `C-ordering-api.mjs` | deterministic lock ordering |
| `F13-clock-semantics.ts` | `clock_timestamp()` vs frozen `NOW()` |
| `D-suite.mjs`, `D-races.ts` | the payment lifecycle and its races |
| `D-hardkill.mjs` | `SIGKILL` recovery, with the kill itself asserted |
| `G-missing-scenarios.mjs` | D-8, D-9, D-10, D-21, D-24 |
| `F-invariant-classes.mjs` | violation vs in-flight, and the escalation |
| `H-redis-reality.mjs` | a real `redis-server` kill, not an adapter swap |
| `E-durability.mjs` | restart durability |
| `I-api-surface.mjs` | every endpoint answers |

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/shows` | |
| `GET` | `/api/shows/:id/seats?userId=` | Whole map, one query |
| `GET` | `/api/shows/:id/stream` | SSE live updates |
| `POST` | `/api/holds` | `{showId, userId, seatIds[]}` or `{quantity, preferContiguous}` |
| `GET` | `/api/holds/:id` | Reservation, booking, attempts, and `recovery` when an outcome is still being worked out |
| `DELETE` | `/api/holds/:id?userId=` | |
| `POST` | `/api/holds/:id/pay` | `Idempotency-Key` optional (see above) |
| `GET` | `/api/lab/invariants?recoverySlaSeconds=` | Violations **and** in-flight states, separately |
| `GET` | `/api/lab/stats?showId=` | Show-scoped inventory and money; process counters under `global` |
| `GET` | `/api/lab/config` \| `/ledger` \| `/pg-settings` \| `/state-machine` | Lab (disable with `LAB_ENABLED=false`) |
| `POST` | `/api/lab/config` \| `/reset` \| `/sweep` \| `/reconcile` \| `/expire-hold/:id` | Chaos controls |

Status codes worth knowing:

| code | meaning |
|---|---|
| `409 SEATS_UNAVAILABLE` | the seat really is claimed by someone else |
| `503 SERVICE_BUSY` | **retry** — a lock/statement timeout, or the load shedder refusing admission. Never used to mean "taken" (F-16) |
| `402 PAYMENT_FAILED` | a definitive decline; the reservation survives and may be retried |
| `409 PAYMENT_IN_PROGRESS` | an attempt for this hold is unresolved; do not start another |

---

## Considered and deferred

- **No-orphan-seat rules** — refuse an allocation that strands a single seat. The scorer
  is the right place; the policy is a product decision.
- **Real payment gateway.** The mock injects latency, failures and duplicate callbacks so
  compensation paths are deterministically testable. A real provider implements the same
  `PaymentGateway` port.
- **Redis pub/sub for SSE** — needed only beyond one app instance; `EventBus` is already
  the seam.
- **Auth.** `userId` is a per-tab id so two browser windows behave as two people. A signed
  session is the obvious next step; it changes no use case. Ownership checks compare that
  value and are **not** a security boundary.
- **Multi-instance.** Correctness rests on database constraints that are indifferent to
  how many processes run, but that is reasoning, not a measurement, and it is not claimed
  as one. The lab and the harness run against a single backend.
- **An end-to-end request deadline.** `lock_timeout` and `statement_timeout` bound
  individual database operations; several bounded waits can still add up. No overall
  bound is claimed.
- **Deadlock freedom.** Sorting seat ids took the measured deadlock rate from 11/25 to
  0/200, but the system does not claim to be deadlock-free. `40P01` and `40001` are
  retried three times with jittered backoff; both the deadlock count and the
  retry-exhaustion count are on the dashboard.

Full list of accepted limitations: `audit/ENGINEERING_AUDIT.md` §10.
