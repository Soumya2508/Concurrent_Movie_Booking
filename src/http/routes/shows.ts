import { Router } from 'express';
import { container } from '../container.js';
import { asyncRoute } from '../errorMapper.js';
import { asShowId, asUserId } from '../../domain/ids.js';
import { seatLabel } from '../../domain/seat.js';

export const showsRouter = Router();

showsRouter.get('/', asyncRoute(async (_req, res) => {
  const shows = await container.shows.listShows();
  res.json(shows.map((s) => ({
    id: s.id, movieName: s.movieName, theatreName: s.theatreName,
    startsAt: s.startsAt.toISOString(), basePricePaise: s.basePrice.paise,
    basePrice: s.basePrice.toString(),
  })));
}));

showsRouter.get('/:showId/seats', asyncRoute(async (req, res) => {
  const showId = asShowId(req.params.showId!);
  const userId = req.query.userId ? asUserId(String(req.query.userId)) : undefined;
  const map = await container.seatMap.execute(showId, userId);
  res.json(map.map((e) => ({
    id: e.seat.id,
    label: seatLabel(e.seat),
    row: e.seat.position.row,
    number: e.seat.position.number,
    seatClass: e.seat.seatClass,
    state: e.state,
    heldByMe: e.heldByMe ?? false,
    secondsRemaining: e.secondsRemaining ?? null,
  })));
}));

/** Server-Sent Events: the live seat map. Replaces v1's 2-second polling. */
showsRouter.get('/:showId/stream', (req, res) => {
  const showId = asShowId(req.params.showId!);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  const unsubscribe = container.events.subscribe(showId, (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);

  req.on('close', () => { clearInterval(keepAlive); unsubscribe(); res.end(); });
});
