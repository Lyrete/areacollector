/** An error worth retrying (busy server, dropped connection, …). */
export class RetryableError extends Error {
	constructor(
		message: string,
		public status?: number,
		/** Minimum wait before the next attempt, e.g. from a Retry-After header. */
		public retryAfterMs?: number
	) {
		super(message);
	}
}

export type RetryOptions = {
	/** Total attempts, including the first. */
	attempts?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** Epoch ms. A wait that would end after this is not started; the last error is thrown instead. */
	deadline?: number;
	isRetryable?: (err: unknown) => boolean;
	onRetry?: (err: unknown, nextAttempt: number, delayMs: number, attempts: number) => void;
	signal?: AbortSignal;
};

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener('abort', () => {
			clearTimeout(t);
			reject(signal.reason);
		});
	});

/** Delay before attempt `n + 1` after `n` failed attempts: exponential with ±25 % jitter. */
export function backoffDelay(failedAttempts: number, baseDelayMs: number, maxDelayMs: number) {
	const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (failedAttempts - 1));
	return Math.round(exp * (0.75 + Math.random() * 0.5));
}

/** Runs `fn`, retrying with exponential backoff while `isRetryable(err)` holds. */
export async function withRetry<T>(
	fn: (attempt: number) => Promise<T>,
	{
		attempts = 5,
		baseDelayMs = 5000,
		maxDelayMs = 60_000,
		deadline,
		isRetryable = (err) => err instanceof RetryableError,
		onRetry,
		signal
	}: RetryOptions = {}
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await fn(attempt);
		} catch (err) {
			if (attempt >= attempts || signal?.aborted || !isRetryable(err)) throw err;
			let delay = backoffDelay(attempt, baseDelayMs, maxDelayMs);
			if (err instanceof RetryableError && err.retryAfterMs)
				delay = Math.max(delay, err.retryAfterMs);
			if (deadline !== undefined && Date.now() + delay > deadline) throw err;
			onRetry?.(err, attempt + 1, delay, attempts);
			await sleep(delay, signal);
		}
	}
}
