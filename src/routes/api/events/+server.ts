import { collectorState, subscribe } from '#lib/server/events.ts';
import type { ServerEvent } from '#lib/types.ts';
import type { RequestHandler } from './$types';

const PING_MS = 25_000;

/** Server-Sent Events: collector progress and data-change notifications. */
export const GET: RequestHandler = ({ request }) => {
	const encoder = new TextEncoder();
	let cleanup = () => {};
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const write = (chunk: string) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					cleanup(); // stream already closed
				}
			};
			const send = (e: ServerEvent) =>
				write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
			send({ type: 'collection', data: collectorState() });
			const unsubscribe = subscribe(send);
			const ping = setInterval(() => write(': ping\n\n'), PING_MS);
			cleanup = () => {
				unsubscribe();
				clearInterval(ping);
			};
			request.signal.addEventListener('abort', () => {
				cleanup();
				try {
					controller.close();
				} catch {
					// already closed
				}
			});
		},
		cancel() {
			cleanup();
		}
	});
	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream',
			'cache-control': 'no-store',
			'x-accel-buffering': 'no'
		}
	});
};
