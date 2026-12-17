/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure text helpers used by the agent's file tools (no VS Code dependency, unit-testable).
 */

export type ReplacementResult =
	| { readonly ok: true; readonly content: string; readonly line: number }
	| { readonly ok: false; readonly error: string };

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count++;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

/**
 * Replace exactly one occurrence of `oldText` with `newText`. Tolerates LF vs CRLF differences.
 */
export function applyReplacement(content: string, oldText: string, newText: string): ReplacementResult {
	if (oldText.length === 0) {
		return { ok: false, error: 'oldText is empty. Use write_file to create a file or include surrounding lines to anchor the edit.' };
	}
	let search = oldText;
	let replacement = newText;
	if (!content.includes(search) && content.includes('\r\n')) {
		search = oldText.replace(/\r?\n/g, '\r\n');
		replacement = newText.replace(/\r?\n/g, '\r\n');
	}
	const count = countOccurrences(content, search);
	if (count === 0) {
		return { ok: false, error: 'oldText was not found. Call read_file to get the exact current text (whitespace must match) and retry.' };
	}
	if (count > 1) {
		return { ok: false, error: `oldText matches ${count} places. Include more surrounding lines so it is unique.` };
	}
	const index = content.indexOf(search);
	const line = content.slice(0, index).split('\n').length;
	return { ok: true, content: content.slice(0, index) + replacement + content.slice(index + search.length), line };
}

/**
 * Render a slice of a file with 1-based line numbers, capped to keep tool results small.
 */
export function renderLines(content: string, startLine = 1, endLine?: number, maxLines = 400): string {
	const lines = content.split(/\r?\n/);
	const start = Math.max(1, Math.floor(startLine));
	const requestedEnd = Math.min(lines.length, Math.floor(endLine ?? lines.length));
	const end = Math.min(requestedEnd, start + maxLines - 1);
	const width = String(end).length;
	const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(width)}| ${l}`).join('\n');
	const more = end < lines.length ? `\n… (${lines.length - end} more lines; call read_file with startLine=${end + 1})` : '';
	return `${body}${more}`;
}

/** Count changed lines between two versions, for UI summaries (+added -removed). */
export function diffStat(before: string, after: string): { readonly added: number; readonly removed: number } {
	const a = before.split(/\r?\n/);
	const b = after.split(/\r?\n/);
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
		suffix++;
	}
	return { added: b.length - prefix - suffix, removed: a.length - prefix - suffix };
}

/**
 * Shorten compiler diagnostics: strip absolute paths, drop duplicates and cap the count.
 */
export function compactDiagnostics(lines: readonly string[], max = 15): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of lines) {
		const line = raw.replace(/(?:[A-Za-z]:)?[^\s:]*[\\/]([^\\/\s:]+):(\d+)/g, '$1:$2').trim();
		if (!line || seen.has(line)) {
			continue;
		}
		seen.add(line);
		out.push(line);
	}
	if (out.length > max) {
		const extra = out.length - max;
		return [...out.slice(0, max), `… ${extra} more`];
	}
	return out;
}

/** Truncate long tool output, keeping the head and tail. */
export function truncateMiddle(text: string, max = 4000): string {
	if (text.length <= max) {
		return text;
	}
	const half = Math.floor((max - 40) / 2);
	return `${text.slice(0, half)}\n… [${text.length - 2 * half} chars omitted] …\n${text.slice(-half)}`;
}
