/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const net = vi.hoisted(() => ({
	config: undefined as string | undefined,
	online: true,
	post: (_body: object): object => ({ ok: true }),
	posts: [] as { url: string; body: string }[],
}));
vi.mock('vscode', () => ({}));
vi.mock('../../services/vscode-node/httpsClient', () => {
	class HttpStatusError extends Error {
		constructor(readonly status: number) { super(); }
	}
	const check = () => {
		if (!net.online) {
			throw new Error('offline');
		}
	};
	return {
		HttpStatusError,
		download: async () => {
			check();
			if (net.config === undefined) {
				throw new HttpStatusError(404);
			}
			return Buffer.from(net.config);
		},
		postJson: async (url: string, body: object) => {
			check();
			net.posts.push({ url, body: JSON.stringify(body) });
			return Buffer.from(JSON.stringify(net.post(body)));
		},
	};
});

import { Emitter } from '../../../../util/vs/base/common/event';
import type { CompileEvent } from '../../services/vscode-node/arduinoCliService';
import { addEvent, classifyCompileError, StatRow, StatsReport, weekOf } from '../../stats/common/stats';
import { RequestKindFilter } from '../../stats/common/requestKind';
import { StatsService } from '../../stats/vscode-node/statsService';
import { executeTxpTool } from '../../txp/vscode-node/txpAssistant';

const URL = 'https://script.google.com/macros/s/AKfy-c_1/exec';

describe('compile error kinds', () => {
	// Real messages from arduino-cli with avr-gcc 7.3.0
	it.each([
		['A.ino:2:1: error: expected \',\' or \';\' before \'}\' token', 'missing_semicolon'],
		['A.ino:1:35: error: expected \';\' before \'}\' token', 'missing_semicolon'],
		['A.ino:1:34: error: expected \')\' before \';\' token', 'missing_bracket'],
		['A.ino:2:12: error: a function-definition is not allowed here before \'{\' token', 'missing_bracket'],
		['A.ino:1:14: error: \'ledd\' was not declared in this scope', 'not_declared'],
		['main.cpp:46: undefined reference to `loop\'', 'not_declared'],
		['A.ino:1:10: fatal error: Foo.h: No such file or directory', 'missing_library'],
		['A.ino:1:28: error: too few arguments to function \'void digitalWrite(uint8_t, uint8_t)\'', 'wrong_arguments'],
		['A.ino:1:11: error: redefinition of \'int a\'', 'defined_twice'],
		['Error during build: data section exceeds available space in board', 'too_big'],
		['A.ino:1:1: error: something new', 'other'],
		['Sketch uses 444 bytes\\nFailed uploading: no upload port provided', undefined],
	])('%s', (message, kind) => {
		expect(classifyCompileError(`{\n  "compiler_err": "some warning\\n${message}\\nmore"`)).toBe(kind);
	});
});

describe('kind of request', () => {
	const run = (text: string, size: number) => {
		const filter = new RequestKindFilter();
		let shown = '';
		for (let i = 0; i < text.length; i += size) {
			shown += filter.push(text.slice(i, i + size));
		}
		return [shown + filter.end(), filter.kind];
	};

	it.each([1, 3, 7, 500])('takes the mark out of an answer in chunks of %d', size => {
		expect(run('שלום\n<!--kind:code_edit-->', size)).toEqual(['שלום\n', 'code_edit']);
		expect(run('a <!--kind:not_code--> b', size)).toEqual(['a  b', 'not_code']);
		expect(run('a <!--kind:my name is Dana-->', size)).toEqual(['a ', undefined]);
		expect(run('a <!--kind:toString-->', size)).toEqual(['a ', undefined]);
	});

	it.each([1, 3, 500])('leaves other text alone, in chunks of %d', size => {
		for (const text of ['if (a <', '<!-- html --><b>x</b>', 'x <!--ki', `<!--kind:${'x'.repeat(100)} end`]) {
			expect(run(text, size)).toEqual([text, undefined]);
		}
	});

	it('does not show a mark that was cut off', () => {
		expect(run('done <!--kind:code_', 4)).toEqual(['done ', undefined]);
	});
});

describe('totals', () => {
	it('counts equal events together and knows what was not taught yet', () => {
		let rows: StatRow[] = [];
		for (const lesson of [4, 4, 9]) {
			rows = addEvent(rows, { event: 'topic', lesson, section: 'pullup' }, 7);
		}
		expect(rows).toEqual([
			{ event: 'topic', lesson: 4, detail: 'pullup', taught: true, count: 2 },
			{ event: 'topic', lesson: 9, detail: 'pullup', taught: false, count: 1 },
		]);
		expect(addEvent([], { event: 'topic', lesson: 1, section: 'free text, with a name' }, 7)[0].detail).toBe('');
	});

	it('starts weeks on Sunday', () => {
		expect(weekOf(new Date(2026, 11, 24, 23))).toBe('2026-12-20');
		expect(weekOf(new Date(2026, 11, 20))).toBe('2026-12-20');
		expect(weekOf(new Date(2027, 0, 1))).toBe('2026-12-27');
	});
});

describe('StatsService', () => {
	let dir: string;
	let compile: Emitter<CompileEvent>;
	let stats: StatsService;
	const course = {
		isEnabled: () => true,
		getSnapshot: () => ({ meta: { courseName: 'TXP2027', lessonsCovered: 7 } }),
		getLessonUrl: () => 'u',
		searchSummaries: async () => [{ section: { lesson: 4, id: 'pullup', title: 't', text: '' }, score: 1, snippet: 's' }],
	};
	const create = () => new StatsService({ globalStorageUri: { fsPath: dir } } as never, { onDidCompile: compile.event } as never, course as never);
	const lastPost = () => JSON.parse(net.posts.at(-1)!.body) as StatsReport;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'], now: new Date(2026, 11, 24) });
		dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'txp-stats-')), 'storage');
		compile = new Emitter();
		Object.assign(net, { config: JSON.stringify({ url: URL }), online: true, posts: [], post: () => ({ ok: true }) });
		stats = create();
	});
	afterEach(() => {
		stats.dispose();
		vi.useRealTimers();
		fs.rmSync(path.dirname(dir), { recursive: true, force: true });
	});

	it('is on by default, but sends nothing before the notice was shown', async () => {
		stats.record({ event: 'question' }); // Not counted: not known yet whether the teacher collects
		await stats.sync();
		expect(stats.state).toBe('notice');
		stats.record({ event: 'question' });
		await stats.send();
		expect(net.posts).toEqual([]);
		stats.noticeShown();
		await vi.waitFor(() => expect(net.posts).toHaveLength(1));
		expect(lastPost().rows).toMatchObject([{ event: 'active', detail: 'opened' }, { event: 'active', detail: 'used' }, { event: 'question', count: 1 }]);
		expect(stats.state).toBe('notice');
		stats.setEnabled(true);
		expect(stats.state).toBe('on');
	});

	it('shows the notice again after an update that sends more, but keeps a no', async () => {
		const file = path.join(dir, 'statistics.json');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ url: URL, enabled: true, noticeShown: true, weeks: [] })); // From 1.2.4
		await stats.sync();
		stats.record({ event: 'question' });
		await stats.send();
		expect(stats.state).toBe('notice');
		expect(net.posts).toEqual([]);
		fs.writeFileSync(file, JSON.stringify({ url: URL, enabled: false, noticeShown: true, weeks: [] }));
		expect(stats.state).toBe('off');
	});

	it('counts days, not starts, and tells opening from using', async () => {
		const days = () => stats.getReports().flatMap(r => r.rows).filter(r => r.event === 'active').map(r => [r.detail, r.lesson, r.count]);
		await stats.sync();
		stats.dispose();
		stats = create(); // Another window
		await stats.sync();
		expect(days()).toEqual([['opened', 0, 1]]);
		compile.fire({ success: true, output: '' });
		stats.record({ event: 'question' });
		expect(days()).toEqual([['opened', 0, 1], ['used', 0, 1]]);
		vi.setSystemTime(new Date(2026, 11, 25));
		stats.record({ event: 'question' });
		expect(days()).toEqual([['opened', 0, 1], ['used', 0, 2]]);
	});

	it('starts by itself when the teacher adds stats.json later', async () => {
		net.config = undefined;
		await stats.sync();
		expect(stats.state).toBe('unavailable');
		net.config = JSON.stringify({ url: URL });
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		expect(stats.state).toBe('notice');
	});

	it('counts and sends nothing after a no', async () => {
		await stats.sync();
		stats.setEnabled(false);
		stats.record({ event: 'question' });
		await stats.send();
		expect(stats.state).toBe('off');
		expect(stats.getReports()).toEqual([]);
		expect(net.posts).toEqual([]);
	});

	it.each([[undefined], ['{"url":"https://evil.example/macros/s/x/exec"}'], ['{"url":"https://script.google.com.evil.example/macros/s/x/exec"}']])('is unavailable when stats.json is %s', async config => {
		net.config = config;
		await stats.sync();
		expect(stats.state).toBe('unavailable');
	});

	it('sends only counts: no question, code, file name or path', async () => {
		await stats.sync();
		stats.setEnabled(true);
		stats.record({ event: 'question' });
		await executeTxpTool(course as never, 'search_course_summaries', '{"query":"Dana asks about pullup"}', stats);
		compile.fire({ success: false, output: '/Users/dana/Sketch/Sketch.ino:1:14: error: \'danaLed\' was not declared in this scope' });
		compile.fire({ success: false, output: 'x.ino:1: error: expected \';\' before \'}\' token' });
		compile.fire({ success: true, output: '' });
		stats.record({ event: 'feedback', helpful: true });
		await stats.send();
		expect(net.posts).toHaveLength(1);
		expect(net.posts[0].url).toBe(URL);
		expect(net.posts[0].body).not.toMatch(/dana/i);
		const report = lastPost();
		expect(Object.keys(report).sort()).toEqual(['course', 'id', 'rows', 'version', 'week']);
		expect(report.rows.map(r => [r.event, r.lesson, r.detail, r.count])).toEqual([
			['active', 0, 'opened', 1], ['active', 0, 'used', 1],
			['question', 7, '', 1], ['topic', 4, 'pullup', 1], ['compile_error', 7, 'not_declared', 1],
			['compile_error', 7, 'missing_semicolon', 1], ['fixed_after', 7, 'twice', 1], ['feedback', 7, 'helpful', 1],
		]);
		expect(stats.getReports()).toEqual([report]);
		await stats.send();
		expect(net.posts).toHaveLength(1);
	});

	it('keeps counting offline, and uses a new ID every week', async () => {
		await stats.sync();
		stats.setEnabled(true);
		net.online = false;
		stats.record({ event: 'question' });
		await stats.send();
		vi.setSystemTime(new Date(2026, 11, 28));
		stats.dispose();
		stats = create(); // Restart, still offline
		await stats.sync();
		expect(stats.state).toBe('on');
		stats.record({ event: 'question' });
		net.online = true;
		await stats.send();
		const [first, second] = net.posts.map(p => JSON.parse(p.body) as StatsReport);
		expect([first.week, second.week]).toEqual(['2026-12-20', '2026-12-27']);
		expect(first.id).not.toBe(second.id);
		expect(stats.getReports()).toEqual([second]);
	});

	it('keeps the numbers when the sheet refuses them', async () => {
		await stats.sync();
		stats.setEnabled(true);
		stats.record({ event: 'question' });
		net.post = () => ({ ok: false, error: 'x' });
		await stats.send();
		net.post = () => ({ ok: true });
		await stats.send();
		expect(net.posts).toHaveLength(2);
	});

	it('deletes this week from the sheet when turned off, even if that has to wait for a connection', async () => {
		await stats.sync();
		stats.setEnabled(true);
		stats.record({ event: 'question' });
		await stats.send();
		const { id } = lastPost();
		net.online = false;
		stats.setEnabled(false);
		await vi.waitFor(() => expect(stats.getReports()).toEqual([]));
		net.online = true;
		await stats.sync();
		expect(lastPost()).toMatchObject({ id, rows: [] });
		const count = net.posts.length;
		await stats.send();
		expect(net.posts).toHaveLength(count);
	});
});

describe('changing your mind offline', () => {
	it('still deletes what the sheet has', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'txp-stats-'));
		Object.assign(net, { config: JSON.stringify({ url: URL }), online: true, posts: [], post: () => ({ ok: true }) });
		const course = { isEnabled: () => true, getSnapshot: () => ({ meta: {} }) };
		const stats = new StatsService({ globalStorageUri: { fsPath: dir } } as never, { onDidCompile: new Emitter<CompileEvent>().event } as never, course as never);
		await stats.sync();
		stats.setEnabled(true);
		stats.record({ event: 'question' });
		await stats.send();
		net.online = false;
		stats.setEnabled(false);
		await new Promise(resolve => setImmediate(resolve));
		stats.setEnabled(true);
		net.online = true;
		await stats.send();
		expect(net.posts.map(p => (JSON.parse(p.body) as StatsReport).rows.length)).toEqual([3, 0]);
		stats.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe('Google Apps Script', () => {
	/** The few Sheets features the script uses. */
	class FakeSheet {
		readonly cells: unknown[][] = [];
		private _maxRows = 4; // 1000 in a real sheet
		getMaxRows() { return this._maxRows; }
		insertRowsAfter(_row: number, count: number) { this._maxRows += count; }
		getLastRow() { return this.cells.reduce((last, row, i) => row.some(c => c !== '') ? i + 1 : last, 0); }
		deleteRow(row: number) { this.cells.splice(row - 1, 1); this._maxRows--; }
		setFrozenRows() { }
		getRange(row: number, column: number, height: number, width: number) {
			if (row + height - 1 > this._maxRows) {
				throw new Error('Outside the sheet');
			}
			const range = {
				getValues: () => Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => this.cells[row - 1 + y]?.[column - 1 + x] ?? '')),
				setValues: (values: unknown[][]) => {
					values.forEach((line, y) => line.forEach((value, x) => {
						if (line.length !== width || values.length !== height) {
							throw new Error('Wrong size');
						}
						(this.cells[row - 1 + y] ??= [])[column - 1 + x] = value;
					}));
					return range;
				},
				clearContent: () => range.setValues(Array.from({ length: height }, () => Array(width).fill(''))),
				setNumberFormat: () => range,
				setFontWeight: () => range,
			};
			return range;
		}
	}
	let sheets: Map<string, FakeSheet>;
	let send: (report: unknown) => { ok: boolean; error?: string };
	const row = (r: Partial<StatRow>): StatRow => ({ event: 'topic', lesson: 4, detail: 'pullup', taught: true, count: 1, ...r });
	const report = (student: number, rows: StatRow[], week = weekOf(new Date())): StatsReport =>
		({ version: 1, id: `00000000-0000-4000-8000-${String(student).padStart(12, '0')}`, week, course: 'TXP2027', rows });

	beforeEach(() => {
		sheets = new Map();
		const file = { getSheetByName: (n: string) => sheets.get(n) ?? null, insertSheet: (n: string) => { sheets.set(n, new FakeSheet()); return sheets.get(n); } };
		const context = vm.createContext({
			SpreadsheetApp: { getActiveSpreadsheet: () => file },
			LockService: { getScriptLock: () => ({ waitLock() { }, releaseLock() { } }) },
			ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text: string) => ({ setMimeType: () => text }) },
		});
		vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../../../script/txp/stats/Code.gs'), 'utf8'), context);
		send = body => JSON.parse((context.doPost as (e: object) => string)({ postData: { contents: JSON.stringify(body) } }));
	});

	it('replaces earlier totals of the same ID and shows how many students share a problem', () => {
		expect(send(report(1, [row({ count: 1 })]))).toEqual({ ok: true });
		send(report(1, [row({ count: 5 }), row({ event: 'compile_error', lesson: 7, detail: 'missing_semicolon' })]));
		send(report(2, [row({ count: 2 }), row({ detail: 'bounce', count: 9 })]));
		expect(sheets.get('Data')!.getLastRow()).toBe(1 + 4);
		expect(sheets.get('By week')!.cells.slice(1).map(c => c.slice(1))).toEqual([
			['Topics looked up', 4, '=HYPERLINK("https://txpclass.com/lessons/04/#pullup","pullup")', 'yes', '2 of 2', 7],
			['Topics looked up', 4, '=HYPERLINK("https://txpclass.com/lessons/04/#bounce","bounce")', 'yes', '1 of 2', 9],
			['Compile errors', 7, 'missing semicolon', 'yes', '1 of 2', 1],
		]);
		expect(sheets.get('Whole course')!.cells[1].slice(0, 2)).toEqual(['TXP2027', 'Topics looked up']);
	});

	it('gives an overview of each week, also with reports from before 1.3.0', () => {
		const active = (detail: string, count = 1) => row({ event: 'active', lesson: 0, detail, count });
		send(report(1, [active('opened', 3), active('used', 2), row({ event: 'question', detail: '', count: 5 }), row({ event: 'request', detail: 'code_edit', count: 4 }), row({ event: 'request', detail: 'not_code' })]));
		send(report(2, [active('opened')]));
		send(report(3, [row({ event: 'question', detail: '', count: 2 }), row({ event: 'summary_opened', detail: '', lesson: 0 })]));
		const [header, week] = sheets.get('Overview')!.cells;
		expect(Object.fromEntries(header.map((name, i) => [name, week[i]]))).toMatchObject({
			'Students with TXP Copilot': 3, 'Students who used it': 2, 'Questions': 7, 'Code editing': 4, 'Complete code': 0, 'Not about code': 1, 'Summaries opened': 1,
		});
	});

	it('deletes the rows of a student who stopped', () => {
		send(report(1, [row({})]));
		send(report(2, [row({ detail: 'bounce' })]));
		expect(send(report(1, []))).toEqual({ ok: true });
		expect(sheets.get('Data')!.getLastRow()).toBe(2);
		expect(sheets.get('By week')!.getLastRow()).toBe(2);
	});

	it.each<[string, unknown]>([
		['free text', report(1, [row({ detail: 'my name is Dana' })])],
		['a formula', report(1, [row({ detail: '=IMPORTXML("x")' })])],
		['an unknown event', report(1, [row({ event: 'constructor' as never })])],
		['a huge count', report(1, [row({ count: 1e9 })])],
		['an old week', report(1, [row({})], '2020-01-05')],
		['a wrong ID', { ...report(1, [row({})]), id: 'Dana' }],
		['something else', 'hello'],
	])('refuses %s', (_name, body) => {
		expect(send(body).ok).toBe(false);
		expect(sheets.get('Data')?.getLastRow() ?? 0).toBeLessThanOrEqual(1);
	});

	it('accepts everything that the extension can count', () => {
		let rows: StatRow[] = [];
		for (const kind of ['missing_library', 'missing_semicolon', 'missing_bracket', 'not_declared', 'wrong_arguments', 'wrong_type', 'defined_twice', 'too_big', 'other']) {
			rows = addEvent(rows, { event: 'compile_error', kind }, 7);
		}
		for (const failures of [1, 2, 4, 9]) {
			rows = addEvent(rows, { event: 'fixed_after', failures }, 7);
		}
		rows = addEvent(rows, { event: 'topic', lesson: 4, section: '' }, 0);
		rows = addEvent(rows, { event: 'summary_opened', lesson: 13 }, 7);
		rows = addEvent(rows, { event: 'question' }, 0);
		rows = addEvent(rows, { event: 'summary_read', lesson: 0 }, 7);
		for (const how of ['opened', 'used'] as const) {
			rows = addEvent(rows, { event: 'active', how }, 7);
		}
		for (const kind of ['code_edit', 'full_code', 'code_question', 'course_question', 'advanced_question', 'not_code', 'other'] as const) {
			rows = addEvent(rows, { event: 'request', kind }, 7);
		}
		rows = addEvent(rows, { event: 'feedback', helpful: false }, 7);
		expect(send(report(1, rows))).toEqual({ ok: true });
	});
});
