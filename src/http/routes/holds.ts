import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { container } from '../container.js';
import { asyncRoute } from '../errorMapper.js';
import { config } from '../../infra/config.js';
import { ValidationError } from '../../domain/errors.js';
import { resolveHoldTtlSeconds } from '../../domain/reservationPolicy.js';
import { asHoldId, asSeatId, asShowId, asUserId } from '../../domain/ids.js';

export const holdsRouter = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requireUuid = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new ValidationError(`${field} must be a UUID`);
  return v;
};

/**
 * GET /holds/:holdId — read a reservation and its outcome.
 *
 * The client keeps the holdId, so this is how it learns what happened when the
 * answer to its own POST /pay was lost. `recovery` is the honest word for the state
 * between "charged" and "resolved": not failed, not confirmed, being worked out.
 */
holdsRouter.get('/:holdId', asyncRoute(async (req, res) => {
  const holdId = asHoldId(requireUuid(req.params.holdId, 'holdId'));
  const hold = await container.holds.findHold(holdId);
  if (!hold) { res.status(404).json({ error: 'HOLD_NOT_FOUND' }); return; }

  const booking = await container.bookings.findByHold(holdId);
  const attempts = await container.payments.listForHold(holdId);
  const unresolved = attempts.find((a) => a.status === 'INITIATED');
  const refundPending = attempts.find((a) => a.refundRequiredAt && !a.refundedAt);

  res.json({
    holdId,
    showId: hold.showId,
    userId: hold.userId,
    status: hold.status,
    amountPaise: hold.amount.paise,
    seatIds: hold.seatIds,
    expiresAt: hold.expiresAt.toISOString(),
    booking: booking ? { bookingId: booking.id, confirmedAt: booking.confirmedAt.toISOString() } : null,
    // A reservation in recovery is NOT a failure and NOT an invariant violation.
    // The lab and the UI both key off this rather than guessing from status alone.
    recovery: unresolved
      ? { state: 'PAYMENT_UNRESOLVED', since: unresolved.createdAt.toISOString() }
      : refundPending
        ? { state: 'REFUND_PENDING', since: refundPending.refundRequiredAt!.toISOString() }
        : null,
    attempts: attempts.map((a) => ({
      attemptNo: a.attemptNo, status: a.status,
      capturedPaise: a.capturedPaise, refunded: !!a.refundedAt,
      refundReason: a.refundReason,
    })),
  });
}));

/** POST /holds — claim seats. Explicit seats, or auto-allocate N together. */
holdsRouter.post('/', asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const showId = asShowId(requireUuid(body.showId, 'showId'));
  const userId = asUserId(requireUuid(body.userId, 'userId'));
  const explicitSeats = Array.isArray(body.seatIds)
    ? body.seatIds.map((s: unknown, i: number) => asSeatId(requireUuid(s, `seatIds[${i}]`)))
    : undefined;

  const result = await container.holdSeats.execute({
    showId,
    userId,
    quantity: Number(body.quantity ?? explicitSeats?.length ?? 1),
    explicitSeats,
    preferContiguous: body.preferContiguous !== false,
    coupon: body.couponCode ? { code: String(body.couponCode), percentOff: 10 } : undefined,
    // F-09: a customer does NOT choose how long they may sit on inventory. The server
    // decides. An override is honoured only where the lab/test surface is enabled, and
    // the policy clamps it even then.
    ttlSeconds: resolveHoldTtlSeconds(
      body.ttlSeconds, config.holdTtlSeconds, process.env.LAB_ENABLED !== 'false'),
  });

  res.status(201).json({
    holdId: result.hold.id,
    seatIds: result.hold.seatIds,
    status: result.hold.status,
    expiresAt: result.hold.expiresAt.toISOString(),
    amountPaise: result.hold.amount.paise,
    amount: result.hold.amount.toString(),
    quote: {
      total: (result.quote as { total: { paise: number } }).total.paise,
      components: (result.quote as { components: { label: string; amount: { paise: number } }[] })
        .components.map((c) => ({ label: c.label, paise: c.amount.paise })),
    },
  });
}));

/** DELETE /holds/:id — user changed their mind. */
holdsRouter.delete('/:holdId', asyncRoute(async (req, res) => {
  const holdId = asHoldId(requireUuid(req.params.holdId, 'holdId'));
  const userId = asUserId(requireUuid(req.query.userId, 'userId'));
  await container.releaseHold.execute(holdId, userId);
  res.status(204).end();
}));

/**
 * POST /holds/:id/pay
 *
 * API CHANGE (Group D): `Idempotency-Key` is now OPTIONAL and advisory. Safety comes
 * from the resource — the HELD -> PAYMENT_PENDING transition has one winner, at most one
 * unresolved attempt may exist per hold, and the gateway reference is derived from the
 * hold so a repeat is deduplicated. `KEY_REUSED_WITH_DIFFERENT_BODY` no longer exists.
 * A retry AFTER a definitive decline is a NEW attempt, not a replay, and may legitimately
 * produce a different outcome. See README "Payment API semantics".
 */
holdsRouter.post('/:holdId/pay', asyncRoute(async (req, res) => {
  const holdId = asHoldId(requireUuid(req.params.holdId, 'holdId'));
  const userId = asUserId(requireUuid((req.body ?? {}).userId, 'userId'));

  const r = await container.paymentService.pay(holdId, userId);

  switch (r.kind) {
    case 'CONFIRMED':
    case 'ALREADY_CONFIRMED': {
      const b = r.booking;
      res.status(r.kind === 'CONFIRMED' ? 201 : 200).json({
        bookingId: b.id, holdId: b.holdId, seatIds: b.seatIds,
        amountPaise: b.amount.paise, amount: b.amount.toString(),
        confirmedAt: b.confirmedAt.toISOString(),
        replayed: r.kind === 'ALREADY_CONFIRMED',
      });
      return;
    }
    case 'DECLINED':
      res.status(402).json({ error: 'PAYMENT_FAILED', message: r.reason });
      return;
    case 'COMPENSATED':
      res.status(409).json({ error: 'PAYMENT_COMPENSATED', message: r.reason });
      return;
    case 'REFUND_PENDING':
      res.status(409).json({ error: 'REFUND_PENDING', message: r.reason });
      return;
    default:
      res.status(409).json({ error: 'PAYMENT_UNRESOLVED', message: r.reason });
  }
}));
