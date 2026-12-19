/** Requests to Geofabrik, retried on network errors and 429/5xx. */
import { RetryableError, withRetry } from '../../src/lib/server/retry';
import { describe, progress } from './context';

export const RETRY_BASE_MS = Number(process.env.GEOFABRIK_RETRY_BASE_MS) || 10_000;
export const RETRY_ATTEMPTS = 4;

/**
 * A request to Geofabrik, retried a few times with growing waits (and any Retry-After) on network
 * errors and 429/5xx, so a brief outage doesn't fail the run. `use` reads the response inside the
 * retry, so a transfer that breaks off is retried too. Other errors fail at once; a 404 is passed
 * to `use` when `allow404` is set.
 */
export async function geofabrik<T>(
	url: string,
	use: (res: Response) => Promise<T>,
	{ method = 'GET', allow404 = false }: { method?: string; allow404?: boolean } = {}
): Promise<T> {
	return withRetry(
		async () => {
			let res: Response;
			try {
				res = await fetch(url, { method, headers: { 'User-Agent': 'areacollector/0.1' } });
			} catch (e) {
				throw Object.assign(new RetryableError(e instanceof Error ? e.message : String(e)), {
					cause: e instanceof Error ? e.cause : undefined
				});
			}
			if (res.status === 429 || res.status >= 500) {
				const after = Number(res.headers.get('retry-after'));
				throw new RetryableError(
					`${url} responded ${res.status}`,
					res.status,
					after > 0 ? after * 1000 : undefined
				);
			}
			if (!res.ok && !(allow404 && res.status === 404))
				throw new Error(`${url} responded ${res.status}`);
			try {
				return await use(res);
			} catch (e) {
				throw Object.assign(
					new RetryableError(`${url}: transfer failed (${e instanceof Error ? e.message : e})`),
					{ cause: e }
				);
			}
		},
		{
			attempts: RETRY_ATTEMPTS,
			baseDelayMs: RETRY_BASE_MS,
			maxDelayMs: RETRY_BASE_MS * 6,
			onRetry: (err, next, delay, attempts) =>
				progress.log(
					`Geofabrik: ${describe(err)}; retrying in ${Math.round(delay / 1000)} s (attempt ${next} of ${attempts})`
				)
		}
	);
}

export const fetchText = (url: string) => geofabrik(url, (res) => res.text());
