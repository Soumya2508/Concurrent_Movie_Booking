-- ============================================================================
--  DESTRUCTIVE. DEVELOPMENT ONLY.
--  Drops every table and the hold_status enum. Every booking, reservation,
--  payment attempt and gateway ledger row is permanently lost.
--
--  Nothing imports this file automatically. It is reachable only through
--  `npm run db:reset`, which requires an explicit confirmation flag, and never
--  from migrate, seed, server start-up or docker compose.
-- ============================================================================
DROP TABLE IF EXISTS payment_attempts    CASCADE;
DROP TABLE IF EXISTS gateway_ledger      CASCADE;
DROP TABLE IF EXISTS idempotency_keys    CASCADE;
DROP TABLE IF EXISTS bookings            CASCADE;
DROP TABLE IF EXISTS seat_hold_items     CASCADE;
DROP TABLE IF EXISTS seat_holds          CASCADE;
DROP TABLE IF EXISTS seats               CASCADE;
DROP TABLE IF EXISTS shows               CASCADE;
DROP TYPE  IF EXISTS hold_status         CASCADE;
