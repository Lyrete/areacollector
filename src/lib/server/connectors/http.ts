/** Thrown when an API's rate limit is (nearly) exhausted; the sync should save progress and stop. */
export class RateLimitStop extends Error {}

export class HttpError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

type ClientOptions = {
	baseUrl: string;
	headers?: Record<string, string>;
	/** Minimum delay between requests. */
	minIntervalMs?: number;
	/** Stop when the server reports fewer remaining requests than this. */
	minRemaining?: number;
	/** Longest Retry-After we are willing to wait before giving up for now. */
	maxRetryAfterSec?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Small throttled JSON client that respects 429 / Retry-After and X-RateLimit-Remaining. */
export function createHttpClient({
	baseUrl,
	headers = {},
	minIntervalMs = 250,
	minRemaining = 25,
	maxRetryAfterSec = 120
}: ClientOptions) {
	let last = 0;
	let remaining: number | null = null;

	async function getJson<T>(
		path: string,
		params: Record<string, string> = {},
		{ allow404 = false } = {}
	): Promise<T | null> {
		const url = new URL(baseUrl.replace(/\/$/, '') + path);
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

		for (let attempt = 0; attempt < 4; attempt++) {
			const wait = last + minIntervalMs - Date.now();
			if (wait > 0) await sleep(wait);
			last = Date.now();

			const res = await fetch(url, { headers: { Accept: 'application/json', ...headers } });
			const rem = res.headers.get('x-ratelimit-remaining');
			if (rem !== null && !Number.isNaN(Number(rem))) remaining = Number(rem);

			if (res.status === 429) {
				const retryAfter = Number(res.headers.get('retry-after') ?? '60');
				if (retryAfter > maxRetryAfterSec)
					throw new RateLimitStop(`Rate limited for ${retryAfter}s, stopping for now`);
				await sleep(retryAfter * 1000);
				continue;
			}
			if (res.status >= 500 && attempt < 3) {
				await sleep(1000 * 2 ** attempt);
				continue;
			}
			if (res.status === 404 && allow404) return null;
			if (!res.ok) {
				throw new HttpError(
					res.status,
					`${res.status} ${res.statusText} for ${url.pathname}: ${(await res.text()).slice(0, 200)}`
				);
			}
			const body = (await res.json()) as T;
			if (remaining !== null && remaining < minRemaining)
				throw new RateLimitStop(`Only ${remaining} API requests left, stopping for now`);
			return body;
		}
		throw new HttpError(0, `Giving up on ${url.pathname} after retries`);
	}

	return {
		getJson,
		get remaining() {
			return remaining;
		}
	};
}
