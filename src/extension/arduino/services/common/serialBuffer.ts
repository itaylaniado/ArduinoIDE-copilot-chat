/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure (VS Code free) helpers for the serial session: a line ring buffer with
 * sequence numbers and waiters, and a numeric stats extractor used for calibration.
 */

export interface SerialLine {
	readonly seq: number;
	readonly time: number;
	readonly text: string;
}

export interface SerialReadOptions {
	/** Return only lines with seq greater than this. */
	readonly sinceSeq?: number;
	/** Maximum number of lines to return (the newest ones are kept). */
	readonly maxLines?: number;
	/** Case-insensitive regular expression lines must match. */
	readonly grep?: string;
}

export interface SerialReadResult {
	readonly lines: readonly SerialLine[];
	/** Number of matching lines dropped because of maxLines. */
	readonly omitted: number;
	/** Sequence number of the newest line in the buffer (use as next sinceSeq). */
	readonly lastSeq: number;
}

interface Waiter {
	readonly regex: RegExp;
	readonly resolve: (line: SerialLine | undefined) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_LINE_LENGTH = 1000;

/**
 * Creates a case-insensitive regex from user/model input, falling back to a literal match
 * when the pattern is not a valid regular expression.
 */
export function toRegex(pattern: string): RegExp {
	try {
		return new RegExp(pattern, 'i');
	} catch {
		return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
	}
}

export class SerialLineBuffer {
	private readonly _lines: SerialLine[] = [];
	private _partial = '';
	private _seq = 0;
	private readonly _waiters = new Set<Waiter>();

	constructor(private readonly _capacity = 5000) { }

	get lastSeq(): number {
		return this._seq;
	}

	/**
	 * Feed raw text from the port. Complete lines are stored; a trailing partial line is kept
	 * until its newline arrives (or {@link flushPartial} is called).
	 */
	push(chunk: string, now = Date.now()): SerialLine[] {
		const text = this._partial + chunk;
		const parts = text.split(/\r\n|\n|\r/);
		this._partial = parts.pop() ?? '';
		if (this._partial.length > MAX_LINE_LENGTH) {
			parts.push(this._partial);
			this._partial = '';
		}
		const added: SerialLine[] = [];
		for (const part of parts) {
			added.push(this._add(part, now));
		}
		return added;
	}

	/** Store any pending partial line (e.g. a prompt without newline). */
	flushPartial(now = Date.now()): SerialLine | undefined {
		if (!this._partial) {
			return undefined;
		}
		const line = this._add(this._partial, now);
		this._partial = '';
		return line;
	}

	read(options: SerialReadOptions = {}): SerialReadResult {
		const since = options.sinceSeq ?? 0;
		const regex = options.grep ? toRegex(options.grep) : undefined;
		const matching = this._lines.filter(l => l.seq > since && (!regex || regex.test(l.text)));
		const max = Math.max(1, options.maxLines ?? 50);
		const omitted = Math.max(0, matching.length - max);
		return { lines: matching.slice(omitted), omitted, lastSeq: this._seq };
	}

	/**
	 * Resolve with the first line (seq > sinceSeq) matching the pattern, or undefined on timeout.
	 */
	waitFor(pattern: string, timeoutMs: number, sinceSeq = this._seq): Promise<SerialLine | undefined> {
		const regex = toRegex(pattern);
		const existing = this._lines.find(l => l.seq > sinceSeq && regex.test(l.text));
		if (existing) {
			return Promise.resolve(existing);
		}
		return new Promise(resolve => {
			const waiter: Waiter = {
				regex,
				resolve: line => {
					clearTimeout(waiter.timer);
					this._waiters.delete(waiter);
					resolve(line);
				},
				timer: setTimeout(() => waiter.resolve(undefined), Math.max(0, timeoutMs)),
			};
			this._waiters.add(waiter);
		});
	}

	/** Cancel all pending waiters (resolving them with undefined). */
	cancelWaiters(): void {
		for (const waiter of [...this._waiters]) {
			waiter.resolve(undefined);
		}
	}

	clear(): void {
		this._lines.length = 0;
		this._partial = '';
	}

	private _add(rawText: string, now: number): SerialLine {
		const text = rawText.length > MAX_LINE_LENGTH ? rawText.slice(0, MAX_LINE_LENGTH) + '…' : rawText;
		const line: SerialLine = { seq: ++this._seq, time: now, text };
		this._lines.push(line);
		if (this._lines.length > this._capacity) {
			this._lines.splice(0, this._lines.length - this._capacity);
		}
		for (const waiter of [...this._waiters]) {
			if (waiter.regex.test(text)) {
				waiter.resolve(line);
			}
		}
		return line;
	}
}

export interface FieldStats {
	readonly count: number;
	readonly min: number;
	readonly max: number;
	readonly mean: number;
	readonly std: number;
	readonly last: number;
}

const NUMBER = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
const KEY_VALUE = new RegExp(`([A-Za-z_][\\w.\\[\\]-]*)\\s*[=:]\\s*(${NUMBER})(?![\\w.])`, 'g');
const PURE_NUMBERS = new RegExp(`^\\s*${NUMBER}(?:\\s*[,;\\t ]\\s*${NUMBER})*\\s*$`);

/**
 * Extract numeric fields from a line. Supports `key=value` / `key: value` pairs and
 * plain CSV / whitespace separated numbers (named field0, field1, ... or by a header row).
 */
export function parseNumericFields(line: string, header?: readonly string[]): Map<string, number> {
	const fields = new Map<string, number>();
	if (PURE_NUMBERS.test(line)) {
		const values = line.trim().split(/\s*[,;\t ]\s*/).filter(v => v.length > 0);
		values.forEach((v, i) => fields.set(header?.[i] ?? `field${i}`, Number(v)));
		return fields;
	}
	for (const match of line.matchAll(KEY_VALUE)) {
		fields.set(match[1], Number(match[2]));
	}
	return fields;
}

/** Detect a CSV header row like `ax,ay,az` (all identifiers, no numbers). */
function parseHeader(line: string): string[] | undefined {
	const parts = line.trim().split(/\s*[,;\t]\s*/);
	if (parts.length >= 2 && parts.every(p => /^[A-Za-z_][\w.-]*$/.test(p))) {
		return parts;
	}
	return undefined;
}

/**
 * Compute per-field statistics over a set of serial lines.
 */
export function computeSerialStats(lines: readonly string[]): Map<string, FieldStats> {
	const acc = new Map<string, number[]>();
	let header: string[] | undefined;
	for (const line of lines) {
		const maybeHeader = parseHeader(line);
		if (maybeHeader) {
			header = maybeHeader;
			continue;
		}
		for (const [key, value] of parseNumericFields(line, header)) {
			if (!Number.isFinite(value)) {
				continue;
			}
			let values = acc.get(key);
			if (!values) {
				values = [];
				acc.set(key, values);
			}
			values.push(value);
		}
	}

	const result = new Map<string, FieldStats>();
	for (const [key, values] of acc) {
		const count = values.length;
		const mean = values.reduce((a, b) => a + b, 0) / count;
		const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / count;
		result.set(key, {
			count,
			min: Math.min(...values),
			max: Math.max(...values),
			mean,
			std: Math.sqrt(variance),
			last: values[count - 1],
		});
	}
	return result;
}

/** Format a number compactly for model consumption. */
export function fmt(n: number): string {
	if (Number.isInteger(n)) {
		return String(n);
	}
	const abs = Math.abs(n);
	return abs !== 0 && (abs < 0.001 || abs >= 1e6) ? n.toExponential(3) : String(Number(n.toPrecision(5)));
}

export function formatStatsTable(stats: ReadonlyMap<string, FieldStats>): string {
	if (stats.size === 0) {
		return '(no numeric fields found)';
	}
	const rows = ['field | n | min | max | mean | std | last'];
	for (const [key, s] of stats) {
		rows.push(`${key} | ${s.count} | ${fmt(s.min)} | ${fmt(s.max)} | ${fmt(s.mean)} | ${fmt(s.std)} | ${fmt(s.last)}`);
	}
	return rows.join('\n');
}

/** Detect `Serial.begin(N)` in sketch code. */
export function detectBaudRate(code: string): number | undefined {
	const match = code.match(/Serial\s*\.\s*begin\s*\(\s*(\d+)/);
	return match ? parseInt(match[1], 10) : undefined;
}
