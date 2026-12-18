import { EventEmitter } from 'node:events';
import type { CollectorState, ServerEvent } from '../types';

// Kept on globalThis so dev-mode module reloads share one bus and state.
const g = globalThis as typeof globalThis & {
	__areacollectorBus?: EventEmitter;
	__areacollectorState?: CollectorState;
};
const bus = (g.__areacollectorBus ??= new EventEmitter().setMaxListeners(0));

export function emit(event: ServerEvent) {
	if (event.type === 'collection') g.__areacollectorState = event.data;
	bus.emit('event', event);
}

export function subscribe(fn: (event: ServerEvent) => void) {
	bus.on('event', fn);
	return () => {
		bus.off('event', fn);
	};
}

export function collectorState(): CollectorState {
	return g.__areacollectorState ?? { state: 'disabled' };
}
