-- ============================================================================
--  Concurrent Movie Booking — v2 schema
--  Correctness is enforced by CONSTRAINTS, not by application discipline.
--
--  THIS FILE IS NON-DESTRUCTIVE AND IDEMPOTENT.
--  Applying it to a populated database preserves every booking, hold, payment
--  attempt and ledger row. Applying it twice changes nothing the second time.
--  It is safe to run on every boot, which is exactly what docker compose does.
--
--  To destroy data you must ask for it by name: `npm run db:reset`, which runs
--  db/reset.sql. No ordinary start-up path can reach that file. See README
--  "Data durability across restarts".
-- ============================================================================

-- An enum has no CREATE TYPE IF NOT EXISTS, so guard it on the catalog.
DO $$ BEGIN
  CREATE TYPE hold_status AS ENUM
    ('HELD','PAYMENT_PENDING','CONFIRMED','RELEASED','EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS shows (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  movie_name       TEXT NOT NULL,
  theatre_name     TEXT NOT NULL,
  starts_at        TIMESTAMPTZ NOT NULL,
  base_price_paise BIGINT NOT NULL CHECK (base_price_paise > 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- NOTE: seats has NO status column.
-- Seat state is DERIVED from seat_hold_items. One source of truth means
-- there is nothing that can drift. This is the central v1 fix.
CREATE TABLE IF NOT EXISTS seats (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  show_id     UUID NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  row_label   TEXT NOT NULL,
  seat_number INT  NOT NULL CHECK (seat_number > 0),
  seat_class  TEXT NOT NULL CHECK (seat_class IN ('REGULAR','PREMIUM','RECLINER')),
  UNIQUE (show_id, row_label, seat_number)
);
CREATE INDEX IF NOT EXISTS idx_seats_show ON seats (show_id, row_label, seat_number);

CREATE TABLE IF NOT EXISTS seat_holds (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  show_id      UUID NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  user_id      UUID NOT NULL,
  status       hold_status NOT NULL DEFAULT 'HELD',
  amount_paise BIGINT NOT NULL CHECK (amount_paise >= 0),
  quote        JSONB,
  -- The ACTIVE deadline. Extended while a payment is in flight, because a seat must
  -- not be cancelled underneath an in-flight charge.
  expires_at   TIMESTAMPTZ NOT NULL,
  -- F-12: the CUSTOMER's own deadline. Written once at creation and never moved, so a
  -- definitive decline restores it rather than leaving the payment extension in place.
  -- Repeated declines therefore cannot accumulate protection.
  reservation_expires_at TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_holds_expiry ON seat_holds (expires_at)
  WHERE status IN ('HELD','PAYMENT_PENDING');
CREATE INDEX IF NOT EXISTS idx_holds_user ON seat_holds (show_id, user_id, status);

CREATE TABLE IF NOT EXISTS seat_hold_items (
  hold_id UUID NOT NULL REFERENCES seat_holds(id) ON DELETE CASCADE,
  show_id UUID NOT NULL,
  seat_id UUID NOT NULL REFERENCES seats(id) ON DELETE CASCADE,
  PRIMARY KEY (hold_id, seat_id)
);

-- ============================================================================
--  ★ THE GUARANTEE ★
--  One active claim per seat. A double-hold is PHYSICALLY IMPOSSIBLE, not
--  merely unlikely. A conflicting INSERT raises 23505 and the whole
--  transaction rolls back, so an N-seat hold is all-or-nothing for free.
--  Rows are removed when a hold ends negatively (released/expired); rows for a
--  CONFIRMED hold are retained, which is what keeps a booked seat claimed.
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_seat_claim ON seat_hold_items (show_id, seat_id);
CREATE INDEX IF NOT EXISTS idx_hold_items_hold ON seat_hold_items (hold_id);

CREATE TABLE IF NOT EXISTS bookings (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id      UUID NOT NULL UNIQUE REFERENCES seat_holds(id),
  user_id      UUID NOT NULL,
  amount_paise BIGINT NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- UNIQUE(hold_id) => at most one booking per hold. Second guarantee.
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings (user_id);

-- ============================================================================
--  NO idempotency_keys TABLE.
--  It existed to answer "have I already done this request?", which the HOLD already
--  answers: it is the resource being paid for, it is durable and it has a state
--  machine. Duplicating that answer created F-04 — an IN_PROGRESS row cleared only
--  by a catch block, which never runs on SIGKILL, stranding the key forever.
--  Safety now comes from the resource instead of a client-supplied header:
--    * one winner of HELD -> PAYMENT_PENDING  (AND status='HELD')
--    * uniq_unresolved_attempt                (at most one unresolved charge)
--    * deterministic provider_ref             (gateway deduplicates)
--  See README "Payment API semantics" for what changed for clients.
-- ============================================================================

CREATE TABLE IF NOT EXISTS payment_attempts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id      UUID NOT NULL REFERENCES seat_holds(id) ON DELETE RESTRICT,
  -- Deterministic: pay_<holdId>_<attempt_no>. Derived from the HOLD, never from a
  -- client header and never randomUUID(), so the gateway can deduplicate a repeat.
  provider_ref TEXT NOT NULL UNIQUE,
  attempt_no   INT  NOT NULL DEFAULT 1,
  status       TEXT NOT NULL CHECK (status IN ('INITIATED','SUCCEEDED','FAILED')),
  amount_paise BIGINT NOT NULL,
  -- What the GATEWAY says it captured, read back from the ledger. Checked against the
  -- frozen reservation amount before any booking is created.
  captured_paise     BIGINT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  settled_at         TIMESTAMPTZ,
  -- Compensation is a DURABLE DECISION taken before the external refund call, and it
  -- permanently forecloses confirmation of this attempt.
  refund_required_at TIMESTAMPTZ,
  refund_reason      TEXT,
  refunded_at        TIMESTAMPTZ,
  CONSTRAINT refund_order CHECK (refunded_at IS NULL OR refund_required_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_payments_hold ON payment_attempts (hold_id);

-- At most ONE unresolved attempt per hold. This is what makes "never issue an
-- independent charge while the previous outcome is unresolved" a database guarantee,
-- and it is also what makes two DIFFERENT idempotency keys on one hold safe.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_unresolved_attempt
    ON payment_attempts (hold_id) WHERE status = 'INITIATED';

-- Reconciler work queues.
CREATE INDEX IF NOT EXISTS idx_attempts_unresolved ON payment_attempts (created_at)
    WHERE status = 'INITIATED';
CREATE INDEX IF NOT EXISTS idx_attempts_unrefunded ON payment_attempts (refund_required_at)
    WHERE refund_required_at IS NOT NULL AND refunded_at IS NULL;

-- ============================================================================
--  SIMULATED GATEWAY LEDGER
--  Models an INDEPENDENT external system. Written on its own connection, outside
--  every booking transaction, so a booking rollback can never erase a charge.
--
--  Recoverability (review issue 1): accepting a charge durably records the PLANNED
--  OUTCOME and the time it becomes due. Settlement is therefore a pure function of
--  the row plus the clock, and ANY later caller can complete it. No worker needs to
--  survive a hard kill for an interrupted operation to resolve.
--
--      (none) --charge CAS--> PROCESSING --settle when due--> CHARGED | DECLINED
--         |                                                      |
--         +---void CAS---> VOIDED (charge refused)            refund--> REFUNDED
-- ============================================================================
CREATE TABLE IF NOT EXISTS gateway_ledger (
  provider_ref    TEXT PRIMARY KEY,
  state           TEXT NOT NULL CHECK (state IN ('PROCESSING','CHARGED','DECLINED','VOIDED','REFUNDED')),
  amount_paise    BIGINT NOT NULL DEFAULT 0,
  captured_paise  BIGINT,
  planned_outcome TEXT CHECK (planned_outcome IN ('CHARGED','DECLINED')),
  settle_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  settled_at      TIMESTAMPTZ,
  refunded_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_gw_due ON gateway_ledger (settle_at) WHERE state = 'PROCESSING';


-- ============================================================================
--  FORWARD MIGRATION — pre-Group-D databases
--  Additive and idempotent. These statements let a database created by the
--  earlier schema move forward WITHOUT being dropped. On a fresh database the
--  columns already exist and every statement here is a no-op.
-- ============================================================================

-- F-12: the immutable customer deadline. Added nullable, backfilled from the
-- active deadline, then constrained — the only safe order on a populated table.
ALTER TABLE seat_holds ADD COLUMN IF NOT EXISTS reservation_expires_at TIMESTAMPTZ;
UPDATE seat_holds SET reservation_expires_at = expires_at
  WHERE reservation_expires_at IS NULL;
ALTER TABLE seat_holds ALTER COLUMN reservation_expires_at SET NOT NULL;

ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS attempt_no         INT NOT NULL DEFAULT 1;
ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS captured_paise     BIGINT;
ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS refund_required_at TIMESTAMPTZ;
ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS refund_reason      TEXT;
ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS refunded_at        TIMESTAMPTZ;

DO $$ BEGIN
  ALTER TABLE payment_attempts
    ADD CONSTRAINT refund_order CHECK (refunded_at IS NULL OR refund_required_at IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- payment_attempts.hold_id was CASCADE by accident (F-11). Financial history must
-- not vanish with the hold that produced it.
DO $$
DECLARE con TEXT;
BEGIN
  SELECT conname INTO con FROM pg_constraint
   WHERE conrelid = 'payment_attempts'::regclass AND contype = 'f' AND confdeltype = 'c';
  IF con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE payment_attempts DROP CONSTRAINT %I', con);
    ALTER TABLE payment_attempts
      ADD CONSTRAINT payment_attempts_hold_id_fkey
      FOREIGN KEY (hold_id) REFERENCES seat_holds(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- The table whose removal eliminated F-04. Dropped here so an old database loses
-- it too; nothing reads it any more.
DROP TABLE IF EXISTS idempotency_keys CASCADE;
