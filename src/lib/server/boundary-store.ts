import { mkdir, readdir, readFile, rm, stat, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/**
 * Persistent store for the deployment's default boundary layers (see boundary-refresh.ts).
 * In production this is Vercel Blob; locally, BOUNDARY_STORE_DIR selects a folder (for testing).
 * Without either, the app works as before: local files, then live Overpass.
 */

/**
 * Bump only when the stored boundary basis (boundaries/<CC>/source.osm.pbf, see the Geofabrik upload
 * script) would hold different data: every stored layer then counts as outdated, and Geofabrik layers
 * are rebuilt from full extract downloads (Overpass layers are refreshed by the site). For changes
 * that only affect the generated layers (simplification, encoding, naming), don't bump it; rebuild
 * them with `pnpm data:geofabrik:docker --reprocess` instead, which reuses the stored basis.
 */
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
	/** Replication sequence of that extract (the number of Geofabrik's daily diff it includes). */
	sourceSequence?: number;
	/** Geofabrik's daily diffs up to this sequence were checked and didn't touch the boundaries. */
	checkedSequence?: number;
	/** Display name derived when the layer was built (layer-names.ts), for layers not in config.ts. */
	name?: { label: string; unit: string };
	/** Set on a soft-deleted layer's backup (see deletedPath): when it was deleted (ISO time). */
	deletedAt?: string;
};

export interface BoundaryStore {
	getStatus(id: string): Promise<LayerStatus | null>;
	setStatus(id: string, status: LayerStatus): Promise<void>;
	/** Stores the layer's data under its content hash and returns its path. */
	/** Stores a layer's encoded data (gzipped TopoJSON); returns its path. */
	putData(id: string, bytes: Uint8Array, hash: string): Promise<string>;
	/** The data at a path, or null if it doesn't exist. */
	readData(path: string): Promise<ReadableStream<Uint8Array> | null>;
	deleteData(path: string): Promise<void>;
	/** Ids of the layers that have a status in the store ("FI-8"), sorted. */
	listLayers(): Promise<string[]>;
	/** Other files (e.g. a country's boundary basis for the Geofabrik update check). */
	putFile(path: string, bytes: Uint8Array): Promise<void>;
	readFile(path: string): Promise<Uint8Array | null>;
	hasFile(path: string): Promise<boolean>;
	/** Any file; nothing happens if it doesn't exist. */
	deleteFile(path: string): Promise<void>;
	/** Moves a file to another path, replacing what is there. */
	moveFile(from: string, to: string): Promise<void>;
}

/** A country's boundary relations with their ways and nodes (osmium extract), from its last build. */
export const basisPath = (country: string) => `boundaries/${country}/source.osm.pbf`;

/**
 * Every layer in the store, written by the Geofabrik upload script so the app can list them with one
 * read (listing the store itself is a costlier Blob operation).
 */
const MANIFEST_PATH = 'boundaries/layers.json';

export async function readManifest(store: BoundaryStore): Promise<string[]> {
	const bytes = await store.readFile(MANIFEST_PATH);
	if (!bytes) return [];
	try {
		const { layers } = JSON.parse(new TextDecoder().decode(bytes)) as { layers?: unknown };
		return Array.isArray(layers) ? layers.filter((id) => typeof id === 'string') : [];
	} catch {
		return [];
	}
}

export async function writeManifest(store: BoundaryStore, layers: string[]) {
	const json = JSON.stringify({ layers, updatedAt: new Date().toISOString() });
	await store.putFile(MANIFEST_PATH, new TextEncoder().encode(json));
}

export const statusPath = (id: string) => `boundaries/${id.replace('-', '/')}.json`;

/**
 * Where a soft-deleted layer's files go (scripts/geofabrik/delete.ts): outside boundaries/, so the
 * app never lists or serves them, but a rebuild can restore them.
 */
export const deletedPath = (path: string) => `deleted/${path}`;
/** "FI-8" for boundaries/FI/8.json; null for data files and anything else. */
export function layerIdFromStatusPath(path: string): string | null {
	const m = /^boundaries\/([A-Z]{2})\/(\d{1,2})\.json$/.exec(path);
	return m ? `${m[1]}-${m[2]}` : null;
}
const sortedIds = (paths: string[]) =>
	[...new Set(paths.map(layerIdFromStatusPath).filter((id) => id !== null))].sort();
/** Named by content hash: identical data keeps its path (and its cached responses). */
const dataPath = (id: string, hash: string) =>
	`boundaries/${id.replace('-', '/')}-${hash}.topojson.gz`;

/** Whether stored data is gzipped (layers stored before TopoJSON are plain GeoJSON). */
export const isGzipped = (dataPath: string) => dataPath.endsWith('.gz');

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

	async putData(id: string, bytes: Uint8Array, hash: string) {
		const { put } = await this.#blob;
		// The path names the content hash, so a version's cached responses never see other data.
		// Served as it is (with content-encoding: gzip), so Blob must not decode it on the way.
		const { pathname } = await put(dataPath(id, hash), Buffer.from(bytes), {
			...this.#auth,
			access: 'private',
			addRandomSuffix: false,
			allowOverwrite: true,
			contentType: 'application/gzip'
		});
		return pathname;
	}

	async readData(path: string) {
		const { get } = await this.#blob;
		const res = await get(path, { ...this.#auth, access: 'private' });
		return res?.statusCode === 200 ? res.stream : null;
	}

	async deleteData(path: string) {
		await this.deleteFile(path);
	}

	async hasFile(path: string) {
		const { head, BlobNotFoundError } = await this.#blob;
		try {
			await head(path, this.#auth);
			return true;
		} catch (e) {
			if (e instanceof BlobNotFoundError) return false;
			throw e;
		}
	}

	async deleteFile(path: string) {
		const { del } = await this.#blob;
		await del(path, this.#auth);
	}

	async moveFile(from: string, to: string) {
		const { rename } = await this.#blob;
		await rename(from, to, {
			...this.#auth,
			access: 'private',
			addRandomSuffix: false,
			allowOverwrite: true
		});
	}

	async listLayers() {
		const { list } = await this.#blob;
		const paths: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await list({ ...this.#auth, prefix: 'boundaries/', cursor });
			paths.push(...page.blobs.map((b) => b.pathname));
			cursor = page.hasMore ? page.cursor : undefined;
		} while (cursor);
		return sortedIds(paths);
	}

	async putFile(path: string, bytes: Uint8Array) {
		const { put } = await this.#blob;
		await put(path, Buffer.from(bytes), {
			...this.#auth,
			access: 'private',
			addRandomSuffix: false,
			allowOverwrite: true,
			contentType: 'application/octet-stream'
		});
	}

	async readFile(path: string) {
		const { get } = await this.#blob;
		const res = await get(path, { ...this.#auth, access: 'private', useCache: false });
		return res?.statusCode === 200
			? new Uint8Array(await new Response(res.stream).arrayBuffer())
			: null;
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

	async #write(path: string, data: string | Uint8Array) {
		const file = this.#file(path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file + '.tmp', data);
		await rename(file + '.tmp', file);
	}

	async setStatus(id: string, status: LayerStatus) {
		await this.#write(statusPath(id), JSON.stringify(status));
	}

	async putData(id: string, bytes: Uint8Array, hash: string) {
		const path = dataPath(id, hash);
		await this.#write(path, bytes);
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
		await this.deleteFile(path);
	}

	async hasFile(path: string) {
		return stat(this.#file(path)).then(
			(s) => s.isFile(),
			() => false
		);
	}

	async deleteFile(path: string) {
		await rm(this.#file(path), { force: true });
	}

	async moveFile(from: string, to: string) {
		const target = this.#file(to);
		await mkdir(dirname(target), { recursive: true });
		await rename(this.#file(from), target);
	}

	async listLayers() {
		const countries = await readdir(resolve(this.dir, 'boundaries')).catch(() => []);
		const paths = await Promise.all(
			countries.map(async (cc) =>
				(await readdir(resolve(this.dir, 'boundaries', cc)).catch(() => [])).map(
					(f) => `boundaries/${cc}/${f}`
				)
			)
		);
		return sortedIds(paths.flat());
	}

	async putFile(path: string, bytes: Uint8Array) {
		await this.#write(path, bytes);
	}

	async readFile(path: string) {
		try {
			return new Uint8Array(await readFile(this.#file(path)));
		} catch {
			return null;
		}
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
