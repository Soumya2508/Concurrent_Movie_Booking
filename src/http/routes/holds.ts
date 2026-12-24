import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { container } from '../container.js';
import { asyncRoute } from '../errorMapper.js';
import { config } from '../../infra/config.js';
import { hashRequest } from '../../application/hashRequest.js';
import { ValidationError } from '../../domain/errors.js';
import { resolveHoldTtlSeconds } from '../../domain/reservationPolicy.js';
import { asHoldId, asSeatId, asShowId, asUserId } from '../../domain/ids.js';

export const holdsRouter = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requireUuid = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new ValidationError(`${field} must be a UUID`);
  return v;
};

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
 * POST /holds/:id/pay — the payment saga.
 * Requires an Idempotency-Key header; one is generated if absent so curl still works,
 * but a real client MUST send a stable key so retries are safe.
 */
holdsRouter.post('/:holdId/pay', asyncRoute(async (req, res) => {
  const holdId = asHoldId(requireUuid(req.params.holdId, 'holdId'));
  const body = req.body ?? {};
  const userId = asUserId(requireUuid(body.userId, 'userId'));
  const key = String(req.header('Idempotency-Key') ?? `gen_${randomUUID()}`);

  const { booking, replayed } = await container.payAndConfirm.execute(
    holdId, userId, key, hashRequest({ holdId, userId }));

  res.status(replayed ? 200 : 201).json({
    bookingId: booking.id,
    holdId: booking.holdId,
    seatIds: booking.seatIds,
    amountPaise: booking.amount.paise,
    amount: booking.amount.toString(),
    confirmedAt: booking.confirmedAt.toISOString(),
    replayed,
  });
}));
