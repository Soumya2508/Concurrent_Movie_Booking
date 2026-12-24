-- ============================================================================
--  Concurrent Movie Booking — v2 schema
--  Correctness is enforced by CONSTRAINTS, not by application discipline.
-- ============================================================================

DROP TABLE IF EXISTS payment_attempts    CASCADE;
DROP TABLE IF EXISTS idempotency_keys    CASCADE;
DROP TABLE IF EXISTS bookings            CASCADE;
DROP TABLE IF EXISTS seat_hold_items     CASCADE;
DROP TABLE IF EXISTS seat_holds          CASCADE;
DROP TABLE IF EXISTS seats               CASCADE;
DROP TABLE IF EXISTS shows               CASCADE;
DROP TYPE  IF EXISTS hold_status         CASCADE;

CREATE TYPE hold_status AS ENUM
  ('HELD','PAYMENT_PENDING','CONFIRMED','RELEASED','EXPIRED');

CREATE TABLE shows (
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
CREATE TABLE seats (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  show_id     UUID NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  row_label   TEXT NOT NULL,
  seat_number INT  NOT NULL CHECK (seat_number > 0),
  seat_class  TEXT NOT NULL CHECK (seat_class IN ('REGULAR','PREMIUM','RECLINER')),
  UNIQUE (show_id, row_label, seat_number)
);
CREATE INDEX idx_seats_show ON seats (show_id, row_label, seat_number);

CREATE TABLE seat_holds (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  show_id      UUID NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  user_id      UUID NOT NULL,
  status       hold_status NOT NULL DEFAULT 'HELD',
  amount_paise BIGINT NOT NULL CHECK (amount_paise >= 0),
  quote        JSONB,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_holds_expiry ON seat_holds (expires_at)
  WHERE status IN ('HELD','PAYMENT_PENDING');
CREATE INDEX idx_holds_user ON seat_holds (show_id, user_id, status);

CREATE TABLE seat_hold_items (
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
CREATE UNIQUE INDEX uniq_active_seat_claim ON seat_hold_items (show_id, seat_id);
CREATE INDEX idx_hold_items_hold ON seat_hold_items (hold_id);

CREATE TABLE bookings (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id      UUID NOT NULL UNIQUE REFERENCES seat_holds(id),
  user_id      UUID NOT NULL,
  amount_paise BIGINT NOT NULL,
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- UNIQUE(hold_id) => at most one booking per hold. Second guarantee.
CREATE INDEX idx_bookings_user ON bookings (user_id);

-- ============================================================================
--  Idempotency. NOTE: there is deliberately NO 'FAILED' status.
--  v1 recorded transient failures as terminal, so one Redis blip permanently
--  burned a request id and every correct retry was told ALREADY_PROCESSED.
--  Here a transient failure DELETES the IN_PROGRESS row; only COMPLETED sticks.
-- ============================================================================
CREATE TABLE idempotency_keys (
  key          TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED')),
  response     JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
--  FOREIGN KEY DELETION POLICY (F-11) — decided by what each record IS, not for
--  tidiness. Two categories:
--
--    TEMPORARY / DERIVED  -> CASCADE. Safe to vanish with their parent.
--      seat_hold_items -> seat_holds   (a claim has no meaning without its hold)
--      seat_hold_items -> seats
--      seats           -> shows
--      seat_holds      -> shows
--
--    HISTORICAL / FINANCIAL -> RESTRICT. Must NEVER vanish silently.
--      bookings         -> seat_holds  (a sold ticket is a record of a sale)
--      payment_attempts -> seat_holds  (money moved; deleting the evidence is worse
--                                       than being unable to delete the show)
--
--  Consequence, and it is intended: a show that has any booking or payment cannot be
--  deleted. Removing one requires an explicit decision about the financial records
--  first. payment_attempts was CASCADE and is now RESTRICT.
-- ============================================================================
CREATE TABLE payment_attempts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id      UUID NOT NULL REFERENCES seat_holds(id) ON DELETE RESTRICT,
  provider_ref TEXT NOT NULL UNIQUE,   -- duplicate gateway callbacks collapse here
  status       TEXT NOT NULL CHECK (status IN ('INITIATED','SUCCEEDED','FAILED')),
  amount_paise BIGINT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at   TIMESTAMPTZ
);
CREATE INDEX idx_payments_hold ON payment_attempts (hold_id);
