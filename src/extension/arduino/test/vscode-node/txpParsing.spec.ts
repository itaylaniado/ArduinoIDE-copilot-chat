/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { htmlToText, includePublishedLessons, parseCourseMeta, parseLessonSections, parseLessonsFromCourseJs, parseLessonsFromHomeHtml, searchSections } from '../../txp/common/txpParsing';

const COURSE_HEADER = `TXP2027 · COURSE CONTEXT FOR AI ASSISTANTS
Physical computing for students.
Course site: https://txpclass.com
Updated: 2026-12-16 · Covers lessons 1–7 of 13 · Section 8: wiring diagrams
`;

const COURSE_JS = `const LESSONS = [
  { n: 1, path: 'lessons/01/', title: 'מכוונה למנגנון' },
  { n: 2, path: 'lessons/02/', title: 'מקליקים לקוד' },
  { n: 8, path: 'decks/08.pdf', title: 'חיישנים', deck: true },
];`;

const HOME_HTML = `<ul>
<li><a href="lessons/01/">שיעור 1 · מכוונה למנגנון</a></li>
<li><a href="lessons/04/">שיעור 4 · כפתורים, קלט ודיבאגינג</a></li>
</ul>`;

const LESSON_HTML = `<html><body><nav aria-label="toc"><a href="#a">skip me</a></nav>
<main id="main">
<h2 id="abstract-title"><small>תקציר</small>השיעור בהקשר</h2><p>${'מבוא ארוך לשיעור על כפתורים וקלט. '.repeat(5)}</p>
<section id="pullup"><h2>04 · נגד פול&#8209;אפ</h2><p>הכפתור מחובר עם <code>INPUT_PULLUP</code> ולכן לחוץ = LOW.</p></section>
<section id="debug"><h2>05 · דיבאגינג</h2><ul><li>בודקים חשמל</li><li>בודקים חיווט</li></ul><script>alert(1)</script></section>
</main></body></html>`;

describe('TXP parsing', () => {
	it('reads the course.txt header', () => {
		expect(parseCourseMeta(COURSE_HEADER)).toEqual({
			courseName: 'TXP2027',
			updated: '2026-12-16',
			lessonsCovered: 7,
			lessonsTotal: 13,
		});
	});

	it('reads the lesson list from course.js, including slide-only lessons', () => {
		const lessons = parseLessonsFromCourseJs(COURSE_JS);
		expect(lessons.map(l => l.n)).toEqual([1, 2, 8]);
		expect(lessons[1].title).toBe('מקליקים לקוד');
		expect(lessons[2].deck).toBe(true);
		expect(lessons[0].deck).toBe(false);
	});

	it('falls back to the home page links', () => {
		const lessons = parseLessonsFromHomeHtml(HOME_HTML);
		expect(lessons).toEqual([
			{ n: 1, path: 'lessons/01/', title: 'מכוונה למנגנון', deck: false },
			{ n: 4, path: 'lessons/04/', title: 'כפתורים, קלט ודיבאגינג', deck: false },
		]);
	});

	it('splits a lesson page into sections and drops nav and scripts', () => {
		const sections = parseLessonSections(4, LESSON_HTML);
		expect(sections.map(s => s.id)).toEqual(['', 'pullup', 'debug']);
		expect(sections[1].title).toBe('04 · נגד פול‑אפ');
		expect(sections[1].text).toContain('INPUT_PULLUP');
		expect(sections[2].text).toContain('• בודקים חיווט');
		expect(sections.some(s => s.text.includes('alert') || s.text.includes('skip me'))).toBe(false);
	});

	it('finds sections by English and by Hebrew words with prefixes', () => {
		const sections = parseLessonSections(4, LESSON_HTML);
		expect(searchSections(sections, 'INPUT_PULLUP')[0].section.id).toBe('pullup');
		// "בחיווט" = "in the wiring": the ב prefix is ignored
		expect(searchSections(sections, 'בחיווט')[0].section.id).toBe('debug');
		expect(searchSections(sections, 'xyzzy')).toEqual([]);
	});

	it('turns html into readable text', () => {
		expect(htmlToText('<p>a &amp; b</p><p>c&nbsp;d</p>')).toBe('a & b\nc d');
	});
});

describe('includePublishedLessons', () => {
	const lesson = (n: number, deck = false) => ({ n, title: '', path: '', deck });

	it('counts a published summary that course.txt does not mention yet, but not slides', () => {
		const meta = { courseName: 'TXP2027', lessonsCovered: 7, lessonsTotal: 13 };
		expect(includePublishedLessons(meta, [lesson(7), lesson(8), lesson(9, true)])).toEqual({ ...meta, lessonsCovered: 8 });
		expect(includePublishedLessons(meta, [lesson(1)])).toBe(meta);
		expect(includePublishedLessons({}, [])).toEqual({});
	});
});
