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
	/** Store path of the current data (served by /api/boundaries/<CC>/<level>). */
	dataPath?: string;
	/** Changes with every refresh; becomes the layer's version in the catalogue. */
	version?: string;
	features?: number;
	/** ISO times */
	refreshedAt?: string;
	startedAt?: string;
	error?: string;
	processing: number;
	/** Where the current data came from (missing: Overpass, from before this was recorded). */
	source?: 'overpass' | 'geofabrik';
	/** md5 of the Geofabrik extract the data was built from (see scripts/geofabrik-upload.ts). */
	sourceMd5?: string;
};

export interface BoundaryStore {
	getStatus(id: string): Promise<LayerStatus | null>;
	setStatus(id: string, status: LayerStatus): Promise<void>;
	/** Stores the layer's data under its content hash and returns its path. */
	putData(id: string, json: string, hash: string): Promise<string>;
	/** The data at a path, or null if it doesn't exist. */
	readData(path: string): Promise<ReadableStream<Uint8Array> | null>;
	deleteData(path: string): Promise<void>;
}

const statusPath = (id: string) => `boundaries/${id.replace('-', '/')}.json`;
/** Named by content hash: identical data keeps its path (and its cached responses). */
const dataPath = (id: string, hash: string) => `boundaries/${id.replace('-', '/')}-${hash}.geojson`;

/**
 * Vercel Blob, private store: blobs have no public URL, so the app serves layer data itself
 * (with a per-version CDN cache, see /api/boundaries/[country]/[level]).
 */
class BlobStore implements BoundaryStore {
	#blob = import('@vercel/blob');
	/** An explicit read-write token wins over the SDK's own lookup (which prefers VERCEL_OIDC_TOKEN). */
	#auth: { token?: string };

	constructor(token?: string) {
		this.#auth = token ? { token } : {};
	}

	async getStatus(id: string) {
		const { get } = await this.#blob;
		// Straight from storage, not the cache: status changes while a refresh runs.
		const res = await get(statusPath(id), { ...this.#auth, access: 'private', useCache: false });
		if (!res || res.statusCode !== 200) return null;
		return (await new Response(res.stream).json()) as LayerStatus;
	}

	async setStatus(id: string, status: LayerStatus) {
		const { put } = await this.#blob;
		await put(statusPath(id), JSON.stringify(status), {
			...this.#auth,
			access: 'private',
			addRandomSuffix: false,
			allowOverwrite: true,
			contentType: 'application/json',
			cacheControlMaxAge: 60
		});
	}

	async putData(id: string, json: string, hash: string) {
		const { put } = await this.#blob;
		// The path names the content hash, so a version's cached responses never see other data.
		const { pathname } = await put(dataPath(id, hash), json, {
			...this.#auth,
			access: 'private',
			addRandomSuffix: false,
			allowOverwrite: true,
			contentType: 'application/geo+json'
		});
		return pathname;
	}

	async readData(path: string) {
		const { get } = await this.#blob;
		const res = await get(path, { ...this.#auth, access: 'private' });
		return res?.statusCode === 200 ? res.stream : null;
	}

	async deleteData(path: string) {
		const { del } = await this.#blob;
		await del(path, this.#auth);
	}
}

/** Local stand-in for Blob (BOUNDARY_STORE_DIR): files in a folder. For testing. */
class FsStore implements BoundaryStore {
	constructor(readonly dir: string) {}

	#file(path: string) {
		const file = resolve(this.dir, path);
		if (!file.startsWith(resolve(this.dir) + '/'))
			throw new Error(`Path outside the store: ${path}`);
		return file;
	}

	async getStatus(id: string) {
		try {
			return JSON.parse(await readFile(this.#file(statusPath(id)), 'utf8')) as LayerStatus;
		} catch {
			return null;
		}
	}

	async #write(path: string, data: string) {
		const file = this.#file(path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file + '.tmp', data);
		await rename(file + '.tmp', file);
	}

	async setStatus(id: string, status: LayerStatus) {
		await this.#write(statusPath(id), JSON.stringify(status));
	}

	async putData(id: string, json: string, hash: string) {
		const path = dataPath(id, hash);
		await this.#write(path, json);
		return path;
	}

	async readData(path: string) {
		try {
			return new Response(await readFile(this.#file(path))).body;
		} catch {
			return null;
		}
	}

	async deleteData(path: string) {
		await rm(this.#file(path), { force: true });
	}
}

let cached: { key: string; store: BoundaryStore | null } | undefined;

/**
 * The configured store: Vercel Blob if BLOB_READ_WRITE_TOKEN is set, a folder if BOUNDARY_STORE_DIR is.
 * `explicitToken` makes Blob calls use BLOB_READ_WRITE_TOKEN itself: for local scripts, where a pulled
 * VERCEL_OIDC_TOKEN (short-lived, development-only) would otherwise take precedence and be refused.
 */
export function storeFromEnv({ explicitToken = false } = {}): BoundaryStore | null {
	const token = process.env.BLOB_READ_WRITE_TOKEN;
	const key = `${token ? 'blob' : ''}|${explicitToken}|${process.env.BOUNDARY_STORE_DIR ?? ''}`;
	if (cached?.key !== key) {
		const store = token
			? new BlobStore(explicitToken ? token : undefined)
			: process.env.BOUNDARY_STORE_DIR
				? new FsStore(resolve(process.env.BOUNDARY_STORE_DIR))
				: null;
		cached = { key, store };
	}
	return cached.store;
}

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
	// Data from a Geofabrik extract is more reliable than an Overpass query, and is updated by
	// rerunning the upload script, so it is never replaced automatically.
	if (status.source === 'geofabrik' && status.dataPath) return false;
	if (status.state === 'error') return age(status.startedAt, now) > RETRY_ERROR_AFTER;
	return status.processing !== PROCESSING_VERSION || age(status.refreshedAt, now) > MAX_AGE;
}
