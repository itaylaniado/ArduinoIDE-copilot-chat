/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RequestKind } from './requestKind';

/**
 * Usage statistics for the teacher (pure, no VS Code dependency).
 *
 * Only counts of values from fixed lists. Never add free text here: no questions, answers, code,
 * file names or error messages. script/txp/stats/Code.gs accepts exactly these values.
 */

/** Raise when more is sent than the notice in the chat says, so students see it again before anything is sent. */
export const NOTICE_VERSION = 2;

/** The kind of the first error in a failed compile. */
const COMPILE_ERRORS: readonly (readonly [kind: string, pattern: RegExp])[] = [
	['missing_library', /No such file or directory/],
	['missing_semicolon', /expected (?:'[^']*' or |[^']*)?';'/],
	['missing_bracket', /expected (?:primary-expression before )?'[(){}]'|at end of input|function-definition is not allowed here|expected declaration before '}'|expected unqualified-id before '[{}]'|does not name a type.*[{}]/],
	['not_declared', /was not declared|has no member|does not name a type|undefined reference/],
	['wrong_arguments', /too (?:many|few) arguments|no matching function/],
	['wrong_type', /invalid conversion|cannot convert|invalid operands|incompatible types/],
	['defined_twice', /redefinition|redeclaration|multiple definition|conflicting declaration/],
	['too_big', /exceeds available space|will not fit|not enough memory|overflowed by/i],
];

export type StatEvent =
	/** Counted once a day: the IDE was opened with TXP Copilot, or something in TXP Copilot was used. */
	| { readonly event: 'active'; readonly how: 'opened' | 'used' }
	/** A question was asked. */
	| { readonly event: 'question' }
	/** The kind of help that a question or a command such as /fix asked for. */
	| { readonly event: 'request'; readonly kind: RequestKind }
	/** The assistant looked something up and this section of the summaries matched best. */
	| { readonly event: 'topic'; readonly lesson: number; readonly section: string }
	/** Lesson 0 is the first page of the course site. */
	| { readonly event: 'summary_opened'; readonly lesson: number }
	/** It was in view for a minute. */
	| { readonly event: 'summary_read'; readonly lesson: number }
	| { readonly event: 'compile_error'; readonly kind: string }
	/** A compile worked after this many failed ones. */
	| { readonly event: 'fixed_after'; readonly failures: number }
	| { readonly event: 'feedback'; readonly helpful: boolean };

export interface StatRow {
	readonly event: StatEvent['event'];
	/** What the event is about, or the last lesson taught if it is not about a lesson. */
	readonly lesson: number;
	readonly detail: string;
	/** False if the lesson was not taught yet. */
	readonly taught: boolean;
	readonly count: number;
}

/** Everything that is sent. The totals of a week replace the ones sent before, so sending twice is harmless. */
export interface StatsReport {
	readonly version: 1;
	/** Random, and a new one every week, so nobody can be followed through the course. */
	readonly id: string;
	/** First day (Sunday) of the week, e.g. 2026-12-20. */
	readonly week: string;
	readonly course: string;
	readonly rows: readonly StatRow[];
}

export function weekOf(date: Date): string {
	return dayOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay()));
}

/** The local date, e.g. 2026-12-20. */
export function dayOf(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Undefined if the output has no compiler error, e.g. when the board is not connected. */
export function classifyCompileError(output: string): string | undefined {
	const first = output.split(/\r?\n|\\n/).find(line => /\berror:|undefined reference|exceeds available space|overflowed by/i.test(line));
	if (first === undefined) {
		return undefined;
	}
	// GCC uses typographic quotes in some locales
	const line = first.replace(/[\u2018\u2019]/g, '\'');
	return COMPILE_ERRORS.find(([, pattern]) => pattern.test(line))?.[0] ?? 'other';
}

/** Add one event to the totals. `lessonsTaught` is 0 while it is not known. */
export function addEvent(rows: readonly StatRow[], event: StatEvent, lessonsTaught: number): StatRow[] {
	// Active days are not split by lesson, or students would be counted twice in a week with a lesson
	const lesson = event.event === 'active' ? 0 : 'lesson' in event ? event.lesson : lessonsTaught;
	const row: StatRow = { event: event.event, lesson, detail: toDetail(event), taught: lesson <= lessonsTaught, count: 1 };
	const same = (r: StatRow) => r.event === row.event && r.lesson === row.lesson && r.detail === row.detail && r.taught === row.taught;
	return rows.some(same) ? rows.map(r => same(r) ? { ...r, count: r.count + 1 } : r) : [...rows, row];
}

function toDetail(event: StatEvent): string {
	switch (event.event) {
		case 'topic':
			// Section ids come from the course site. Anything unexpected is left out.
			return /^[a-z0-9][\w-]{0,59}$/i.test(event.section) ? event.section : '';
		case 'compile_error':
		case 'request':
			return event.kind;
		case 'active':
			return event.how;
		case 'fixed_after':
			return event.failures === 1 ? 'once' : event.failures === 2 ? 'twice' : event.failures <= 5 ? '3_to_5' : '6_or_more';
		case 'feedback':
			return event.helpful ? 'helpful' : 'not_helpful';
		default:
			return '';
	}
}
