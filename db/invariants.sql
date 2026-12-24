-- The four global invariants. Asserted after EVERY randomized run.
-- Each query must return zero rows / zero count.

-- I1  No seat claimed twice. (Enforced by uniq_active_seat_claim; verified anyway,
--     because a guarantee you never check is a guarantee you are merely hoping for.)
-- name: i1_double_claim
SELECT show_id, seat_id, COUNT(*) AS claims
  FROM seat_hold_items
 GROUP BY show_id, seat_id
HAVING COUNT(*) > 1;

-- I2  No booking whose hold is not CONFIRMED.
-- name: i2_booking_without_confirmed_hold
SELECT b.id AS booking_id, h.status
  FROM bookings b
  JOIN seat_holds h ON h.id = b.hold_id
 WHERE h.status <> 'CONFIRMED';

-- I3  Conservation: a seat is claimed by at most one hold, and every claim points
--     at a hold that is either active-unexpired or CONFIRMED. A claim belonging to
--     a terminal-negative hold is leaked inventory.
-- name: i3_leaked_claims
SELECT i.seat_id, h.status
  FROM seat_hold_items i
  JOIN seat_holds h ON h.id = i.hold_id
 WHERE h.status IN ('RELEASED','EXPIRED');

-- I4  No money kept without a confirmed booking.
-- name: i4_payment_without_booking
SELECT p.id AS payment_id, p.hold_id
  FROM payment_attempts p
  LEFT JOIN bookings b ON b.hold_id = p.hold_id
 WHERE p.status = 'SUCCEEDED' AND b.id IS NULL;
