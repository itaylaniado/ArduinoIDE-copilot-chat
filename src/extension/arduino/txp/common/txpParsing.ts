/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure parsing helpers for the TXP course site (https://txpclass.com).
 * Kept free of `vscode` imports so they can be unit tested in isolation.
 */

/** One lesson as listed by the course site. */
export interface TxpLesson {
	readonly n: number;
	readonly title: string;
	/** Path relative to the site root, e.g. `lessons/01/`. */
	readonly path: string;
	/** True when the lesson only links to a slide deck (no written summary yet). */
	readonly deck: boolean;
}

/** One `<section id="...">` of a lesson summary page, flattened to text. */
export interface TxpLessonSection {
	readonly lesson: number;
	readonly id: string;
	readonly title: string;
	readonly text: string;
}

/** Metadata read from the header of course.txt. */
export interface TxpCourseMeta {
	readonly courseName?: string;
	readonly updated?: string;
	readonly lessonsCovered?: number;
	readonly lessonsTotal?: number;
}

/** A search hit inside the lesson summaries. */
export interface TxpSearchHit {
	readonly section: TxpLessonSection;
	readonly score: number;
	readonly snippet: string;
}

/**
 * Read the header of course.txt: course name, "Updated: YYYY-MM-DD" and "Covers lessons 1–7 of 13".
 */
export function parseCourseMeta(courseText: string): TxpCourseMeta {
	const head = courseText.slice(0, 1500);
	const nameMatch = /^\s*([A-Za-z]+\d{2,4})\b/.exec(head);
	const updatedMatch = /Updated:\s*(\d{4}-\d{2}-\d{2})/i.exec(head);
	const coversMatch = /Covers lessons\s*\d+\s*[\u2013\u2014-]\s*(\d+)\s*of\s*(\d+)/i.exec(head);
	return {
		courseName: nameMatch?.[1],
		updated: updatedMatch?.[1],
		lessonsCovered: coversMatch ? Number(coversMatch[1]) : undefined,
		lessonsTotal: coversMatch ? Number(coversMatch[2]) : undefined,
	};
}

/**
 * A lesson with a published summary was taught, even if the "Covers lessons" line of course.txt was not updated yet.
 */
export function includePublishedLessons(meta: TxpCourseMeta, lessons: readonly TxpLesson[]): TxpCourseMeta {
	const newest = Math.max(0, ...lessons.filter(l => !l.deck).map(l => l.n));
	return newest > (meta.lessonsCovered ?? 0) ? { ...meta, lessonsCovered: newest } : meta;
}

/**
 * Parse the `LESSONS` array in the site's `assets/course.js`. This is the list the site itself
 * uses for its navigation bar, so it is updated every time a new summary is published.
 */
export function parseLessonsFromCourseJs(js: string): TxpLesson[] {
	const lessons: TxpLesson[] = [];
	const entry = /\{\s*n:\s*(\d+)\s*,\s*path:\s*'([^']+)'\s*,\s*title:\s*'([^']*)'([^}]*)\}/g;
	let m: RegExpExecArray | null;
	while ((m = entry.exec(js)) !== null) {
		lessons.push({
			n: Number(m[1]),
			path: m[2],
			title: m[3],
			deck: /deck:\s*true/.test(m[4]),
		});
	}
	return lessons;
}

/**
 * Fallback for when course.js cannot be read: the home page lists every lesson as
 * `<a href="lessons/NN/">שיעור N · title</a>`.
 */
export function parseLessonsFromHomeHtml(html: string): TxpLesson[] {
	const lessons: TxpLesson[] = [];
	const link = /<a href="(lessons\/(\d+)\/)">([^<]*)<\/a>/g;
	let m: RegExpExecArray | null;
	while ((m = link.exec(html)) !== null) {
		const label = decodeEntities(m[3]);
		const dot = label.indexOf('·');
		lessons.push({
			n: Number(m[2]),
			path: m[1],
			title: (dot >= 0 ? label.slice(dot + 1) : label).trim(),
			deck: false,
		});
	}
	return lessons;
}

/**
 * Split a lesson summary page into its `<section id>` blocks, flattened to plain text.
 * Pages without sections fall back to the whole `<main>` as one block.
 */
export function parseLessonSections(lesson: number, html: string): TxpLessonSection[] {
	const mainMatch = /<main[^>]*>([\s\S]*?)<\/main>/i.exec(html);
	const main = stripNonContent(mainMatch ? mainMatch[1] : html);
	const sections: TxpLessonSection[] = [];
	const sectionRe = /<section\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/section>/gi;
	let m: RegExpExecArray | null;
	while ((m = sectionRe.exec(main)) !== null) {
		const headingMatch = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/i.exec(m[2]);
		const title = headingMatch ? htmlToText(headingMatch[1]) : m[1];
		const text = htmlToText(m[2]);
		if (text) {
			sections.push({ lesson, id: m[1], title, text });
		}
	}

	// Abstract / intro text before the first section
	const firstSection = main.search(/<section\s+id="/i);
	const intro = htmlToText(firstSection > 0 ? main.slice(0, firstSection) : '');
	if (intro.length > 80) {
		sections.unshift({ lesson, id: '', title: 'תקציר', text: intro });
	}

	if (sections.length === 0) {
		const text = htmlToText(main);
		if (text) {
			sections.push({ lesson, id: '', title: `Lesson ${lesson}`, text });
		}
	}
	return sections;
}

function stripNonContent(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, '')
		.replace(/<style[\s\S]*?<\/style>/gi, '')
		.replace(/<nav[\s\S]*?<\/nav>/gi, '')
		.replace(/<!--[\s\S]*?-->/g, '');
}

/** Turn an HTML fragment into readable plain text (keeps code blocks and line breaks). */
export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<(br|\/p|\/li|\/h\d|\/pre|\/tr|\/div|\/figcaption)[^>]*>/gi, '\n')
			.replace(/<li[^>]*>/gi, '• ')
			.replace(/<[^>]+>/g, '')
	)
		.replace(/[ \t\u00a0]+/g, ' ')
		.replace(/\n\s*\n\s*\n+/g, '\n\n')
		.split('\n').map(l => l.trim()).join('\n')
		.trim();
}

function decodeEntities(s: string): string {
	return s
		.replace(/&nbsp;/g, ' ')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, '\'')
		.replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
		.replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
		.replace(/&amp;/g, '&');
}

/** Hebrew prefixes (ו, ה, ב, ל, מ, ש, כ) that commonly glue onto a word. */
const HEBREW_PREFIX = /^[והבלמשכ]{1,2}(?=[\u0590-\u05ff]{2,})/;

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[\u0591-\u05c7]/g, '') // niqqud
		.split(/[^\p{L}\p{N}_]+/u)
		.filter(t => t.length >= 2);
}

function normalizeToken(t: string): string {
	return t.replace(HEBREW_PREFIX, '');
}

/**
 * Keyword search over lesson sections. Works for Hebrew and English: matches whole terms,
 * Hebrew terms with their common one-letter prefixes removed, and substrings (e.g. `servo` in `servo.write`).
 */
export function searchSections(sections: readonly TxpLessonSection[], query: string, limit = 4): TxpSearchHit[] {
	const terms = [...new Set(tokenize(query).map(normalizeToken))].filter(t => t.length >= 2);
	if (terms.length === 0) {
		return [];
	}

	const hits: TxpSearchHit[] = [];
	for (const section of sections) {
		const title = section.title.toLowerCase();
		const body = section.text.toLowerCase();
		const bodyTokens = tokenize(section.text).map(normalizeToken);
		let score = 0;
		let matchedTerms = 0;
		for (const term of terms) {
			const exact = bodyTokens.filter(t => t === term).length;
			const partial = exact === 0 && body.includes(term) ? 1 : 0;
			const inTitle = title.includes(term) ? 3 : 0;
			if (exact || partial || inTitle) {
				matchedTerms++;
			}
			score += Math.min(exact, 6) + partial * 0.5 + inTitle;
		}
		if (score > 0) {
			// Prefer sections that match more of the distinct query terms
			score *= matchedTerms / terms.length;
			hits.push({ section, score, snippet: makeSnippet(section.text, terms) });
		}
	}
	return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

function makeSnippet(text: string, terms: readonly string[], radius = 600): string {
	const lower = text.toLowerCase();
	let pos = -1;
	for (const t of terms) {
		pos = lower.indexOf(t);
		if (pos >= 0) {
			break;
		}
	}
	if (text.length <= radius * 2) {
		return text;
	}
	const start = Math.max(0, pos - radius / 2);
	const end = Math.min(text.length, start + radius * 2);
	return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
}
