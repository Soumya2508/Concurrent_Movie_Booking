import Redis from 'ioredis';
import { config } from '../../infra/config.js';
import type { SeatId, ShowId, UserId } from '../../domain/ids.js';
import type { SeatLockShedder } from '../../ports/SeatLockShedder.js';

let redisDown = false;
let client: Redis | null = null;

/**
 * Created on FIRST USE, not at import. With SHEDDER=noop — the default — the process
 * never opens a Redis connection at all, so "PostgreSQL-only" means exactly that
 * rather than "Postgres plus an idle Redis socket logging connection errors".
 */
export function redisClient(): Redis {
  if (client) return client;
  client = new Redis({
    host: config.redis.host,
    port: config.redis.port,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 200, 3000),
    lazyConnect: false,
  });
  client.on('error', (e) => { if (!redisDown) console.error('[redis]', e.message); redisDown = true; });
  client.on('ready', () => { redisDown = false; });
  return client;
}

export const isRedisDown = () => redisDown;
/** True only once something has actually asked for a connection. */
export const redisEverUsed = () => client !== null;

/** Acquire N keys atomically, releasing any partial set. Keys are sorted for determinism. */
const CLAIM = `
local acquired = {}
for i, key in ipairs(KEYS) do
  if redis.call('SET', key, ARGV[1], 'NX', 'PX', ARGV[2]) then
    acquired[#acquired+1] = key
  else
    for _, k in ipairs(acquired) do redis.call('DEL', k) end
    return 0
  end
end
return 1`;

/** Compare-and-delete: never release a key that now belongs to someone else. */
const RELEASE = `
for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then redis.call('DEL', key) end
end
return 1`;

/**
 * Redis as a LOAD SHEDDER. It holds no authoritative state.
 *
 * Every failure path returns `true` — "let it through to Postgres". Losing Redis
 * costs throughput under contention and nothing else. v1 returned 503 when Redis was
 * unreachable, which made an "advisory" component a hard dependency.
 */
export class RedisShedder implements SeatLockShedder {
  readonly name = 'redis';
  constructor(private readonly maxTtlMs = 5_000) {}

  private keys(showId: ShowId, seatIds: readonly SeatId[]): string[] {
    return [...seatIds].sort().map((s) => `shed:${showId}:${s}`);
  }

  async tryClaim(
    showId: ShowId, seatIds: readonly SeatId[], userId: UserId, claimTtlMs: number,
  ): Promise<boolean> {
    if (redisDown) return true;
    try {
      const keys = this.keys(showId, seatIds);
      // Capped by the claim it shadows: a shed key must never outlive its hold.
      const ttl = Math.max(1, Math.min(this.maxTtlMs, claimTtlMs));
      const ok = await redisClient().eval(CLAIM, keys.length, ...keys, userId, String(ttl));
      return ok === 1;
    } catch {
      return true; // fail OPEN. Postgres is the authority; never block a booking on the shedder.
    }
  }

  /** Lab/demo only: drop every shed key so a reset starts from a clean slate.
   *  Never called on a request path. */
  static async flushAll(): Promise<number> {
    if (redisDown || !redisEverUsed()) return 0;
    try {
      const r = redisClient();
      const keys = await r.keys('shed:*');
      if (keys.length) await r.del(...keys);
      return keys.length;
    } catch { return 0; }
  }

  async release(showId: ShowId, seatIds: readonly SeatId[], userId: UserId): Promise<void> {
    if (redisDown) return;
    try {
      const keys = this.keys(showId, seatIds);
      await redisClient().eval(RELEASE, keys.length, ...keys, userId);
    } catch { /* the TTL will clean up */ }
  }
}
