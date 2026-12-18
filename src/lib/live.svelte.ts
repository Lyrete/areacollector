import type { CollectorState } from './types';

type Handlers = { onTracks: () => void; onLayers: () => void };

/**
 * Live connection to the server (/api/events): the background collector's progress, plus
 * notifications when synced tracks or cached layers change. EventSource reconnects by itself.
 */
class LiveConnection {
	collector = $state<CollectorState>({ state: 'disabled' });
	connected = $state(false);

	start({ onTracks, onLayers }: Handlers) {
		if (typeof EventSource === 'undefined') return () => {};
		const source = new EventSource('/api/events');
		const debounced = (fn: () => void) => {
			let t: ReturnType<typeof setTimeout> | undefined;
			return () => {
				clearTimeout(t);
				t = setTimeout(fn, 300);
			};
		};
		const tracks = debounced(onTracks);
		const layers = debounced(onLayers);
		let opened = false;

		source.onopen = () => {
			// After a reconnect we may have missed events: refresh everything once.
			if (opened) {
				tracks();
				layers();
			}
			opened = true;
			this.connected = true;
		};
		source.onerror = () => (this.connected = false);
		source.addEventListener('collection', (e) => {
			this.collector = JSON.parse((e as MessageEvent).data);
		});
		source.addEventListener('tracks', tracks);
		source.addEventListener('layers', layers);
		return () => source.close();
	}
}

export const live = new LiveConnection();
