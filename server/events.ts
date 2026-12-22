import { EventEmitter } from 'node:events';

export type BusEvent =
  | { type: 'issue'; id: number }
  | { type: 'status' }
  | { type: 'session'; terminal: number }
  | { type: 'atlas' }
  | { type: 'data'; what: 'sources' | 'conversation' | 'stream' | 'stream_end' | 'query'; ref?: string; conversationId?: number; text?: string };

class Bus extends EventEmitter {
  publish(e: BusEvent): void { this.emit('event', e); }
}

export const bus = new Bus();
bus.setMaxListeners(50);
