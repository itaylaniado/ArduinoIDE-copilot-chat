/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { DisposableStore, IDisposable } from '../../../../util/vs/base/common/lifecycle';
import { rtl } from '../../txp/common/rtl';
import { StatRow } from '../common/stats';
import { IStatsService } from './statsService';

export const STATS_COMMAND = 'txp.statistics';

const DESCRIPTIONS: Record<StatRow['event'], string> = {
	active: 'ימים עם TXP Copilot',
	question: 'שאלות ששאלתי',
	request: 'סוג הבקשה',
	topic: 'נושא שהעוזר חיפש בסיכומים',
	summary_opened: 'סיכום שנפתח',
	summary_read: 'סיכום שהיה פתוח דקה או יותר',
	compile_error: 'שגיאת קומפילציה',
	fixed_after: 'קומפילציה שהצליחה אחרי כישלונות',
	feedback: 'דירוג תשובה',
};

/** "Usage Statistics": see what is sent, and turn it on or off. */
export function registerStatsCommand(stats: IStatsService): IDisposable {
	const store = new DisposableStore();
	store.add(vscode.commands.registerCommand(STATS_COMMAND, async () => {
		if (stats.state === 'unavailable') {
			await stats.sync(); // The teacher may have just turned it on
		}
		if (stats.state === 'unavailable') {
			vscode.window.showInformationMessage(rtl('כרגע לא נאספים ולא נשלחים נתוני שימוש, כי המרצה עוד לא חיבר גיליון לנתונים.'));
			return;
		}
		const isOn = stats.state !== 'off';
		const show = { label: 'להציג מה נשלח' };
		const toggle = isOn
			? { label: 'להפסיק לשלוח', description: 'הנתונים של השבוע יימחקו' }
			: { label: 'להתחיל לשלוח', description: 'מספרים בלבד, בלי שם, בלי שיחות ובלי קוד' };
		const choice = await vscode.window.showQuickPick([show, toggle], { placeHolder: isOn ? 'שיתוף נתוני שימוש: פעיל' : 'נתוני שימוש למרצה: כבוי' });
		if (choice?.label === show.label) {
			showReports(stats);
		} else if (choice?.label === toggle.label) {
			stats.setEnabled(!isOn);
			vscode.window.showInformationMessage(rtl(isOn ? 'הפסקנו לשלוח נתוני שימוש.' : 'תודה! נתוני השימוש יישלחו מעכשיו.'));
		}
	}));
	return store;
}

function showReports(stats: IStatsService): void {
	const reports = stats.getReports();
	const rows = reports.flatMap(report => report.rows.map(row =>
		`<tr><td>${report.week}</td><td>${DESCRIPTIONS[row.event]}</td><td>${row.lesson || ''}</td><td dir="ltr">${escapeHtml(row.detail)}</td><td>${row.count}</td></tr>`));
	const panel = vscode.window.createWebviewPanel('txp.statistics', 'TXP · נתוני שימוש', vscode.ViewColumn.Beside, { enableScripts: false });
	panel.webview.html = `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
	<style>
		body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); padding: 16px; line-height: 1.6; }
		table { border-collapse: collapse; } td, th { border: 1px solid var(--vscode-panel-border, #888); padding: 4px 10px; text-align: start; }
		td:first-child { white-space: nowrap; }
		pre { direction: ltr; text-align: left; white-space: pre-wrap; }
	</style>
</head>
<body>
	<h2>מה נשלח למרצה</h2>
	<p>${stats.state !== 'off' ? 'השליחה פעילה.' : 'השליחה כבויה, ושום דבר לא נשלח.'}</p>
	<p>למה? כדי להבין אילו נושאים ברורים ואילו קשים, ולשפר לפי זה את השיעורים הבאים ואת הקורס למחזורים הבאים.</p>
	<ul>
		<li>נשלחים רק הנתונים שבטבלה. השאלות, התשובות, הקוד, שמות הקבצים והמפתח שלך לא נשלחים.</li>
		<li>את סוג הבקשה קובע Gemini כשהוא עונה. השאלה עצמה לא נשמרת בנתונים ולא נשלחת למרצה.</li>
		<li>המספרים נשמרים בגיליון Google של המרצה.</li>
		<li>אפשר להפסיק בכל רגע.</li>
	</ul>
	${rows.length ? `<table><tr><th>שבוע שהתחיל ב-</th><th>מה נספר</th><th>שיעור</th><th>פירוט</th><th>כמה</th></tr>${rows.join('')}</table>
	<h3>בדיוק כמו שזה נשלח</h3>
	<pre>${escapeHtml(JSON.stringify(reports, undefined, 2))}</pre>` : '<p>עדיין אין נתונים.</p>'}
</body>
</html>`;
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
