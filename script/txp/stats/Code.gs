/**
 * TXP Copilot usage statistics: receives weekly totals and writes them to this Google Sheet.
 * Setup: see README.md next to this file. No need to edit anything here.
 *
 * The address is public, so everything that arrives is checked against fixed lists. Text that is not on
 * a list is refused, and nothing can be read from outside.
 *
 * @OnlyCurrentDoc
 */

const SITE = 'https://txpclass.com/';
const DATA_HEADER = ['Week starting', 'Random ID', 'Course', 'Event', 'Lesson', 'Detail', 'Already taught', 'Count'];
const MAX_ROWS_PER_REPORT = 300;
const MAX_STUDENTS_PER_WEEK = 40;

/** Allowed details of each event, and how it is called in the summary. */
const EVENTS = {
	active: { label: 'Days active', detail: /^(opened|used)$/ },
	request: { label: 'Kinds of request', detail: /^(code_edit|full_code|code_question|course_question|advanced_question|not_code|other)$/ },
	topic: { label: 'Topics looked up', detail: /^([a-z0-9][\w-]{0,59})?$/i },
	compile_error: { label: 'Compile errors', detail: /^(missing_library|missing_semicolon|missing_bracket|not_declared|wrong_arguments|wrong_type|defined_twice|too_big|other)$/ },
	fixed_after: { label: 'Failed compiles before it worked', detail: /^(once|twice|3_to_5|6_or_more)$/ },
	summary_opened: { label: 'Lesson summaries opened', detail: /^$/ },
	summary_read: { label: 'Lesson summaries read (a minute or more)', detail: /^$/ },
	question: { label: 'Questions asked', detail: /^$/ },
	feedback: { label: 'Answer ratings', detail: /^(helpful|not_helpful)$/ },
};

/** Columns of the Overview sheet that add up counts. */
const OVERVIEW_COUNTS = [
	['Questions', 'question'],
	['Code editing', 'request', 'code_edit'],
	['Complete code', 'request', 'full_code'],
	['About their code', 'request', 'code_question'],
	['About the course', 'request', 'course_question'],
	['Advanced material', 'request', 'advanced_question'],
	['Not about code', 'request', 'not_code'],
	['Other', 'request', 'other'],
	['Summaries opened', 'summary_opened'],
	['Summaries read', 'summary_read'],
	['Compile errors', 'compile_error'],
];

/** Open the web app address in a browser to check that it works. */
function doGet() {
	return answer({ ok: true, app: 'TXP Copilot statistics' });
}

function doPost(e) {
	const lock = LockService.getScriptLock();
	try {
		const report = checkReport(JSON.parse(e.postData.contents));
		lock.waitLock(20000);
		saveReport(report);
		updateSummaries();
		return answer({ ok: true });
	} catch (err) {
		return answer({ ok: false, error: String(err && err.message || err) });
	} finally {
		lock.releaseLock();
	}
}

function answer(value) {
	return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

/** Throws unless the report has only known values. */
function checkReport(report) {
	const isCount = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
	const refuse = what => { throw new Error('Not accepted: ' + what); };
	if (!report || report.version !== 1) { refuse('version'); }
	if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(report.id)) { refuse('id'); }
	const age = /^\d{4}-\d{2}-\d{2}$/.test(report.week) ? (Date.now() - Date.parse(report.week)) / 86400000 : NaN;
	if (!(age > -2 && age < 60)) { refuse('week'); }
	if (!/^([A-Za-z]{1,10}\d{2,4})?$/.test(report.course)) { refuse('course'); }
	if (!Array.isArray(report.rows) || report.rows.length > MAX_ROWS_PER_REPORT) { refuse('rows'); }
	for (const row of report.rows) {
		const event = Object.prototype.hasOwnProperty.call(EVENTS, row.event) ? EVENTS[row.event] : refuse('event');
		if (!isCount(row.lesson, 0, 60)) { refuse('lesson'); }
		if (typeof row.detail !== 'string' || !event.detail.test(row.detail)) { refuse('detail'); }
		if (typeof row.taught !== 'boolean') { refuse('taught'); }
		if (!isCount(row.count, 1, 5000)) { refuse('count'); }
	}
	return report;
}

/** The new totals replace the ones this ID sent before. No rows means: delete them. */
function saveReport(report) {
	const sheet = getSheet('Data', DATA_HEADER);
	const rows = readData(sheet);
	const isSame = row => row[0] === report.week && row[1] === report.id;
	const students = new Set(rows.filter(row => row[0] === report.week).map(row => row[1]));
	if (!students.has(report.id) && students.size >= MAX_STUDENTS_PER_WEEK) {
		throw new Error('Not accepted: too many reports this week');
	}
	for (let i = rows.length - 1; i >= 0; i--) {
		if (isSame(rows[i])) {
			sheet.deleteRow(i + 2);
		}
	}
	const added = report.rows.map(r => [report.week, report.id, report.course, r.event, r.lesson, r.detail, r.taught ? 'yes' : 'no', r.count]);
	if (added.length > 0) {
		const first = sheet.getLastRow() + 1;
		makeRoom(sheet, first + added.length);
		const range = sheet.getRange(first, 1, added.length, DATA_HEADER.length);
		// As plain text, or Sheets turns weeks and some details into dates
		range.setNumberFormat('@');
		range.setValues(added);
	}
}

/** A new sheet has 1000 rows, and writing below the last one fails. */
function makeRoom(sheet, rows) {
	const missing = rows - sheet.getMaxRows();
	if (missing > 0) {
		sheet.insertRowsAfter(sheet.getMaxRows(), missing);
	}
}

function readData(sheet) {
	const count = sheet.getLastRow() - 1;
	return count > 0 ? sheet.getRange(2, 1, count, DATA_HEADER.length).getValues().map(row => row.map(String)) : [];
}

function updateSummaries() {
	const rows = readData(getSheet('Data', DATA_HEADER));
	const weeks = [...new Set(rows.map(row => row[0]))].sort().reverse();

	const overview = weeks.map(week => {
		const inWeek = rows.filter(row => row[0] === week);
		// Everything except opening the IDE is use
		const used = inWeek.filter(row => !(row[3] === 'active' && row[5] === 'opened'));
		const count = (event, detail) => inWeek
			.filter(row => row[3] === event && (detail === undefined || row[5] === detail))
			.reduce((sum, row) => sum + Number(row[7]), 0);
		const students = list => new Set(list.map(row => row[1])).size;
		return [week, students(inWeek), students(used), ...OVERVIEW_COUNTS.map(([, event, detail]) => count(event, detail))];
	});
	writeSummary('Overview', ['Week starting', 'Students with TXP Copilot', 'Students who used it', ...OVERVIEW_COUNTS.map(([name]) => name)], overview);

	const byWeek = weeks.flatMap(week => {
		const inWeek = rows.filter(row => row[0] === week);
		const students = new Set(inWeek.map(row => row[1])).size;
		return summarize(inWeek).map(s => [week, s.label, s.lesson, s.topic, s.taught, s.ids.size + ' of ' + students, s.count]);
	});
	writeSummary('By week', ['Week starting', 'What', 'Lesson', 'Detail', 'Already taught', 'Students', 'Times'], byWeek);

	// IDs change every week, so students cannot be counted across weeks
	const courses = [...new Set(rows.map(row => row[2]))].sort().reverse();
	const byCourse = courses.flatMap(course => summarize(rows.filter(row => row[2] === course))
		.map(s => [course, s.label, s.lesson, s.topic, s.taught, s.weeks.size, s.count]));
	writeSummary('Whole course', ['Course', 'What', 'Lesson', 'Detail', 'Already taught', 'Weeks seen', 'Times'], byCourse);
}

/** One line per event, lesson and detail. What touched most students comes first. */
function summarize(rows) {
	const groups = new Map();
	for (const [week, id, , event, lesson, detail, taught, count] of rows) {
		const key = [event, lesson, detail, taught].join('|');
		if (!groups.has(key)) {
			groups.set(key, { event, label: EVENTS[event].label, lesson: Number(lesson) || '', topic: describe(event, Number(lesson), detail), taught, ids: new Set(), weeks: new Set(), count: 0 });
		}
		const group = groups.get(key);
		group.ids.add(week + id);
		group.weeks.add(week);
		group.count += Number(count);
	}
	const order = Object.keys(EVENTS);
	return [...groups.values()].sort((a, b) => order.indexOf(a.event) - order.indexOf(b.event) || b.ids.size - a.ids.size || b.count - a.count);
}

function describe(event, lesson, detail) {
	if (event === 'topic' && lesson > 0) {
		const url = SITE + 'lessons/' + String(lesson).padStart(2, '0') + '/' + (detail ? '#' + detail : '');
		return '=HYPERLINK("' + url + '","' + (detail || 'introduction') + '")';
	}
	if (event === 'active') {
		return detail === 'opened' ? 'opened Arduino IDE' : 'used TXP Copilot';
	}
	return detail.replace(/_/g, ' ');
}

function writeSummary(name, header, rows) {
	const sheet = getSheet(name, header);
	if (sheet.getLastRow() > 1) {
		sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length).clearContent();
	}
	if (rows.length > 0) {
		makeRoom(sheet, rows.length + 1);
		// Plain text, or Sheets turns weeks into dates
		sheet.getRange(2, 1, rows.length, 1).setNumberFormat('@');
		sheet.getRange(2, 1, rows.length, header.length).setValues(rows);
	}
}

function getSheet(name, header) {
	const file = SpreadsheetApp.getActiveSpreadsheet();
	let sheet = file.getSheetByName(name);
	if (!sheet) {
		sheet = file.insertSheet(name);
		sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
		sheet.setFrozenRows(1);
	}
	return sheet;
}
