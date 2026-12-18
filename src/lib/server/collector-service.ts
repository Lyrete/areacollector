import { existsSync, statSync, watch } from 'node:fs';
import { sep } from 'node:path';
import { collectPending } from './collection';
import { emit } from './events';
import { DATA_DIR } from './paths';

const DEBOUNCE_MS = 1000;
const LOCKED_RETRY_MS = 5000;
const PROGRESS_THROTTLE_MS = 500;

const g = globalThis as typeof globalThis & { __areacollectorCollector?: boolean };

/**
 * Background collector (a stand-in for a future backend worker): watches the local data cache
 * and collects synced activities against any boundary layers they haven't been collected
 * against yet. Changes are pushed to browsers via the event bus (/api/events).
 */
export function startCollector() {
	if (g.__areacollectorCollector) return;
	if (!existsSync(DATA_DIR)) return;
	g.__areacollectorCollector = true;

	/** mtimes of manifests we wrote ourselves, so the watcher can ignore them. */
	const ownWrites = new Map<string, number>();
	let running = false;
	let rerun = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const changed = { layers: false, tracks: false };

	const schedule = (delay = DEBOUNCE_MS) => {
		clearTimeout(timer);
		timer = setTimeout(flush, delay);
	};

	function flush() {
		if (changed.layers) emit({ type: 'layers', data: {} });
		if (changed.tracks) emit({ type: 'tracks', data: {} });
		changed.layers = changed.tracks = false;
		void run();
	}

	async function run() {
		if (running) {
			rerun = true;
			return;
		}
		running = true;
		const started = Date.now();
		let lastEmit = 0;
		try {
			const result = await collectPending({
				onSave: (path) => ownWrites.set(path, statSync(path).mtimeMs),
				onProgress: (p) => {
					const now = Date.now();
					if (p.done !== 0 && p.done !== p.total && now - lastEmit < PROGRESS_THROTTLE_MS) return;
					lastEmit = now;
					emit({
						type: 'collection',
						data: {
							state: 'running',
							connector: p.connector,
							done: p.done,
							total: p.total,
							layers: p.layers
						}
					});
				}
			});
			if (result.processed)
				console.log(
					`[collector] collected ${result.processed} activities against ${result.collectedLayers.join(', ')} in ${((Date.now() - started) / 1000).toFixed(1)}s (${result.changed} changed)`
				);
			if (result.changed) emit({ type: 'tracks', data: {} });
			emit({
				type: 'collection',
				data: {
					state: 'idle',
					processed: result.processed,
					changed: result.changed,
					finishedAt: new Date().toISOString()
				}
			});
			// A sync holds the lock: try again once it's done.
			if (result.skipped.length) schedule(LOCKED_RETRY_MS);
		} catch (e) {
			console.error('[collector] failed', e);
			emit({
				type: 'collection',
				data: { state: 'error', message: e instanceof Error ? e.message : String(e) }
			});
		} finally {
			running = false;
			if (rerun) {
				rerun = false;
				void run();
			}
		}
	}

	try {
		watch(DATA_DIR, { recursive: true }, (_event, filename) => {
			if (!filename) return;
			const parts = filename.split(sep);
			if (parts[0] === 'boundaries' && /^\d+\.geojson$/.test(parts[2] ?? '')) {
				changed.layers = true;
				schedule();
			} else if (
				parts[0] === 'tracks' &&
				parts.length === 3 &&
				(parts[2] === 'manifest.json' || parts[2] === 'combined.geojson')
			) {
				const path = `${DATA_DIR}${sep}${filename}`;
				try {
					if (ownWrites.get(path) === statSync(path).mtimeMs) return;
				} catch {
					return; // renamed away mid-write
				}
				changed.tracks = true;
				schedule();
			}
		}).unref();
	} catch (e) {
		console.warn('[collector] cannot watch data directory; collecting at startup only', e);
	}

	emit({ type: 'collection', data: { state: 'idle' } });
	console.log(`[collector] watching ${DATA_DIR}`);
	void run();
}
