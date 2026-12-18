import { mkdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/**
 * Persistent store for the deployment's default boundary layers (see boundary-refresh.ts).
 * In production this is Vercel Blob; locally, BOUNDARY_STORE_DIR selects a folder (for testing).
 * Without either, the app works as before: local files, then live Overpass.
 */

/** Bump when boundary processing changes: every stored layer then counts as outdated. */
export const PROCESSING_VERSION = 1;

export type LayerStatus = {
	state: 'ready' | 'refreshing' | 'error';
	/** Where the current data lives (a public Blob URL, or an app URL for the folder store). */
	dataUrl?: string;
	/** Changes with every refresh; becomes the layer's version in the catalogue. */
	version?: string;
	features?: number;
	/** ISO times */
	refreshedAt?: string;
	startedAt?: string;
	error?: string;
	processing: number;
};

export interface BoundaryStore {
	getStatus(id: string): Promise<LayerStatus | null>;
	setStatus(id: string, status: LayerStatus): Promise<void>;
	/** Stores a new data file for the layer and returns its URL. */
	putData(id: string, json: string): Promise<string>;
	deleteData(url: string): Promise<void>;
}

const statusPath = (id: string) => `boundaries/${id.replace('-', '/')}.json`;
const dataPath = (id: string, stamp: number) =>
	`boundaries/${id.replace('-', '/')}-${stamp}.geojson`;

class BlobStore implements BoundaryStore {
	#blob = import('@vercel/blob');

	async getStatus(id: string) {
		const { get } = await this.#blob;
		// Straight from storage, not the CDN: status changes while a refresh runs.
		const res = await get(statusPath(id), { access: 'public', useCache: false });
		if (!res || res.statusCode !== 200) return null;
		return (await new Response(res.stream).json()) as LayerStatus;
	}

	async setStatus(id: string, status: LayerStatus) {
		const { put } = await this.#blob;
		await put(statusPath(id), JSON.stringify(status), {
			access: 'public',
			addRandomSuffix: false,
			allowOverwrite: true,
			contentType: 'application/json',
			cacheControlMaxAge: 60
		});
	}

	async putData(id: string, json: string) {
		const { put } = await this.#blob;
		// A new pathname per refresh, so the (long) CDN cache can never serve old data.
		const { url } = await put(dataPath(id, Date.now()), json, {
			access: 'public',
			addRandomSuffix: false,
			contentType: 'application/geo+json'
		});
		return url;
	}

	async deleteData(url: string) {
		const { del } = await this.#blob;
		await del(url);
	}
}

/** Local stand-in for Blob: files in a folder, data served by /api/boundaries/store/[...path]. */
class FsStore implements BoundaryStore {
	constructor(readonly dir: string) {}

	async getStatus(id: string) {
		try {
			return JSON.parse(await readFile(resolve(this.dir, statusPath(id)), 'utf8')) as LayerStatus;
		} catch {
			return null;
		}
	}

	async #write(path: string, data: string) {
		const file = resolve(this.dir, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file + '.tmp', data);
		await rename(file + '.tmp', file);
	}

	async setStatus(id: string, status: LayerStatus) {
		await this.#write(statusPath(id), JSON.stringify(status));
	}

	async putData(id: string, json: string) {
		const path = dataPath(id, Date.now());
		await this.#write(path, json);
		return `/api/boundaries/store/${path}`;
	}

	async deleteData(url: string) {
		const path = url.replace(/^\/api\/boundaries\/store\//, '');
		await rm(resolve(this.dir, path), { force: true });
	}

	/** Reads a data file for the local serving route; null if outside the folder or missing. */
	async readData(path: string) {
		const file = resolve(this.dir, path);
		if (!file.startsWith(resolve(this.dir) + '/') || !file.endsWith('.geojson')) return null;
		try {
			return await readFile(file);
		} catch {
			return null;
		}
	}
}

let cached: { key: string; store: BoundaryStore | null } | undefined;

/** The configured store: Vercel Blob if BLOB_READ_WRITE_TOKEN is set, a folder if BOUNDARY_STORE_DIR is. */
export function storeFromEnv(): BoundaryStore | null {
	const key = `${process.env.BLOB_READ_WRITE_TOKEN ? 'blob' : ''}|${process.env.BOUNDARY_STORE_DIR ?? ''}`;
	if (cached?.key !== key) {
		const store = process.env.BLOB_READ_WRITE_TOKEN
			? new BlobStore()
			: process.env.BOUNDARY_STORE_DIR
				? new FsStore(resolve(process.env.BOUNDARY_STORE_DIR))
				: null;
		cached = { key, store };
	}
	return cached.store;
}

export const isFsStore = (store: BoundaryStore | null): store is FsStore =>
	store instanceof FsStore;

const DAY = 24 * 60 * 60 * 1000;
const MAX_AGE = 7 * DAY;
/** A refresh that hasn't finished by then has died (functions stop after 300 s). */
const STUCK_AFTER = 6 * 60 * 1000;
const RETRY_ERROR_AFTER = 10 * 60 * 1000;

const age = (iso: string | undefined, now: number) => (iso ? now - Date.parse(iso) : Infinity);

/** Whether a layer should be (re)fetched now. */
export function needsRefresh(status: LayerStatus | null, now = Date.now()): boolean {
	if (!status) return true;
	if (status.state === 'refreshing') return age(status.startedAt, now) > STUCK_AFTER;
	if (status.state === 'error') return age(status.startedAt, now) > RETRY_ERROR_AFTER;
	return status.processing !== PROCESSING_VERSION || age(status.refreshedAt, now) > MAX_AGE;
}
