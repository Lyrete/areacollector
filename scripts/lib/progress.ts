/**
 * Tiny progress reporter for long-running CLI scripts (no dependencies).
 *
 * Modes:
 *  - bar: one line redrawn in place (interactive terminals)
 *  - ci:  a plain status line at regular intervals, never redrawn (CI logs, pipes)
 *
 * Flags (parsed by parseProgressArgs): --progress=auto|bar|ci, --progress-interval=<seconds>
 */

export type ProgressMode = 'bar' | 'ci';

export type ProgressArgs = {
	mode: 'auto' | ProgressMode;
	intervalSec: number;
	/** argv with the progress flags removed. */
	rest: string[];
};

export function parseProgressArgs(argv: string[]): ProgressArgs {
	let mode: ProgressArgs['mode'] = 'auto';
	let intervalSec = 10;
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const [key, inline] = a.split('=', 2);
		if (key === '--progress' || key === '--progress-interval') {
			const value = inline ?? argv[++i];
			if (key === '--progress') {
				if (value !== 'auto' && value !== 'bar' && value !== 'ci')
					throw new Error(`--progress must be auto, bar or ci (got ${value})`);
				mode = value;
			} else {
				intervalSec = Number(value);
				if (!(intervalSec > 0)) throw new Error(`--progress-interval must be > 0 (got ${value})`);
			}
		} else {
			rest.push(a);
		}
	}
	return { mode, intervalSec, rest };
}

export function resolveMode(mode: ProgressArgs['mode'], stream: NodeJS.WriteStream): ProgressMode {
	if (mode !== 'auto') return mode;
	return process.env.CI || !stream.isTTY ? 'ci' : 'bar';
}

export function formatDuration(ms: number) {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

export function formatBytes(n: number) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} kB`;
	return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

type Options = {
	/** Prefix for CI lines, e.g. "data:fetch". */
	name: string;
	mode?: ProgressArgs['mode'];
	intervalSec?: number;
	stream?: NodeJS.WriteStream;
};

type Update = {
	/** A new label for the current phase (keeps its timing and totals). */
	label?: string;
	done?: number;
	total?: number;
	detail?: string;
	/** Format done/total as data sizes. */
	unit?: 'bytes';
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const BAR_REFRESH_MS = 100;

export function createProgress({
	name,
	mode = 'auto',
	intervalSec = 10,
	stream = process.stderr
}: Options) {
	const resolved = resolveMode(mode, stream);
	const intervalMs = intervalSec * 1000;

	let label: string | null = null;
	let phaseStart = 0;
	let done: number | undefined;
	let total: number | undefined;
	let detail: string | undefined;
	let unit: Update['unit'];
	let updates = 0;
	let rateStart: { t: number; done: number } | null = null;
	let lastRender = 0;
	let spin = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let lineVisible = false;

	function eta(): string | null {
		if (total === undefined || done === undefined || !rateStart || updates < 3) return null;
		const dt = Date.now() - rateStart.t;
		const dd = done - rateStart.done;
		if (dd <= 0 || dt <= 0) return null;
		return formatDuration(((total - done) / dd) * dt);
	}

	function statusParts(): string[] {
		const parts: string[] = [];
		if (total !== undefined && done !== undefined) {
			const pct = total ? Math.floor((done / total) * 100) : 100;
			const fmt = (n: number) => (unit === 'bytes' ? formatBytes(n) : String(n));
			const amount = `${fmt(done)}/${fmt(total)}`;
			parts.push(resolved === 'bar' ? `${amount} ${pct}%` : `${amount} (${pct}%)`);
			const left = eta();
			if (left) parts.push(`${left} left`);
		}
		// Detail before elapsed: a narrow terminal cuts the line's end, and elapsed matters least.
		if (detail) parts.push(detail);
		const elapsed = formatDuration(Date.now() - phaseStart);
		parts.push(resolved === 'bar' ? elapsed : `${elapsed} elapsed`);
		return parts;
	}

	function barLine(): string {
		let head = `${SPINNER[spin % SPINNER.length]} ${label}`;
		if (total !== undefined && done !== undefined) {
			const width = 20;
			const filled = total ? Math.round((Math.min(done, total) / total) * width) : width;
			head += `  [${'█'.repeat(filled)}${'░'.repeat(width - filled)}]`;
		}
		const line = `${head} ${statusParts().join(' · ')}`;
		const cols = stream.columns || 100;
		return line.length > cols - 1 ? line.slice(0, cols - 2) + '…' : line;
	}

	function render(force = false) {
		if (!label) return;
		const now = Date.now();
		if (resolved === 'bar') {
			if (!force && now - lastRender < BAR_REFRESH_MS) return;
			stream.write(`\r\x1b[K${barLine()}`);
			lineVisible = true;
		} else {
			if (!force && now - lastRender < intervalMs) return;
			stream.write(`[${name}] ${label}… ${statusParts().join(' · ')}\n`);
		}
		lastRender = now;
	}

	function clearLine() {
		if (resolved === 'bar' && lineVisible) {
			stream.write('\r\x1b[K');
			lineVisible = false;
		}
	}

	function stopTimer() {
		if (timer) clearInterval(timer);
		timer = undefined;
	}

	return {
		mode: resolved,

		/** Starts a new phase (ends the previous one silently if still open). */
		phase(newLabel: string, init: Update = {}) {
			stopTimer();
			clearLine();
			label = newLabel;
			phaseStart = Date.now();
			done = init.done;
			total = init.total;
			detail = init.detail;
			unit = init.unit;
			updates = 0;
			rateStart = null;
			if (resolved === 'ci') {
				stream.write(`[${name}] ${label}…\n`);
				lastRender = Date.now();
			} else {
				render(true);
			}
			// CI: check often, but only print once a full interval has passed since the last line.
			timer = setInterval(
				() => {
					spin++;
					render();
				},
				resolved === 'bar' ? BAR_REFRESH_MS : Math.min(1000, intervalMs / 4)
			);
			timer.unref();
		},

		update(u: Update) {
			if (u.label !== undefined && label !== null) label = u.label;
			if (u.done !== undefined) done = u.done;
			if (u.total !== undefined) total = u.total;
			if (u.detail !== undefined) detail = u.detail;
			if (u.unit !== undefined) unit = u.unit;
			if (done !== undefined) {
				updates++;
				rateStart ??= { t: Date.now(), done };
			}
			// Also render here: synchronous work blocks the timer.
			render();
		},

		/** Prints a message without garbling the bar. */
		log(msg: string) {
			clearLine();
			stream.write(resolved === 'ci' ? `[${name}] ${msg}\n` : `${msg}\n`);
			if (resolved === 'bar') render(true);
		},

		/** Finishes the current phase. */
		end(msg?: string) {
			if (!label) return;
			stopTimer();
			clearLine();
			const line = `✓ ${label} · ${formatDuration(Date.now() - phaseStart)}${msg ? ` · ${msg}` : ''}`;
			stream.write(resolved === 'ci' ? `[${name}] ${line}\n` : `${line}\n`);
			label = null;
		},

		/** Stops any timer and clears the bar (e.g. before exiting on an error). */
		stop() {
			stopTimer();
			clearLine();
			label = null;
		}
	};
}

export type Progress = ReturnType<typeof createProgress>;
