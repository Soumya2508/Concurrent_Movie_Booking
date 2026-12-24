import { EventEmitter } from 'node:events';
import type { ShowId } from '../../domain/ids.js';
import type { EventBus, SeatMapEvent } from '../../ports/EventBus.js';

/**
 * Single-instance fan-out for SSE. Swap for a Redis pub/sub adapter behind the same
 * port when running more than one app instance — no use case changes.
 */
export class InMemoryEventBus implements EventBus {
  private readonly emitter = new EventEmitter();
  constructor() { this.emitter.setMaxListeners(0); }

  async publish(event: SeatMapEvent): Promise<void> {
    this.emitter.emit(`show:${event.showId}`, event);
  }

  subscribe(showId: ShowId, handler: (e: SeatMapEvent) => void): () => void {
    const channel = `show:${showId}`;
    this.emitter.on(channel, handler);
    return () => this.emitter.off(channel, handler);
  }
}
