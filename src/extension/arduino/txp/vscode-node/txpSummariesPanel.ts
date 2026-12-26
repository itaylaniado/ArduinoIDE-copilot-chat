/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { ITxpCourseService, TXP_CONFIG_SECTION } from './txpCourseService';
import { TxpOpenSummariesArgs, TxpSummariesMode } from './txpAssistant';

/** A lesson counts as read after it was in view this long. */
const READ_AFTER_MS = 60_000;
const READ_CHECK_MS = 5_000;

const LAST_MODE_KEY = 'txp.summaries.lastMode';

/** Commands that make the editor area take the whole window, tried in order (VS Code, then Theia). */
const MAXIMIZE_COMMANDS = ['workbench.action.maximizeEditorHideSidebar', 'workbench.action.maximizeEditor'];

/**
 * Shows the course site (lesson summaries) inside the IDE, in a webview that frames txpclass.com.
 * "split" puts it beside the sketch; "main" makes it the main editor tab.
 */
export class TxpSummariesPanel extends Disposable {
	public static readonly viewType = 'txp.summaries';

	private _panel: vscode.WebviewPanel | undefined;
	private _mode: TxpSummariesMode = 'split';
	private _currentUrl = '';
	private _currentLesson: number | undefined;
	/** The lesson in the panel for the statistics, 0 for the first page of the site, undefined for other pages. */
	private _visit: { readonly lesson: number | undefined; inViewMs: number } | undefined;

	constructor(
		private readonly course: ITxpCourseService,
		private readonly globalState: vscode.Memento | undefined,
		private readonly askAssistant: (prompt: string) => Promise<void>,
		private readonly onDidOpenLesson: (lesson: number) => void,
		private readonly onDidReadLesson: (lesson: number) => void
	) {
		super();
		this._register(this.course.onDidChange(() => this.postLessons()));
		this._register({ dispose: () => this._panel?.dispose() });
		const timer = setInterval(() => this.checkReading(), READ_CHECK_MS);
		this._register({ dispose: () => clearInterval(timer) });
	}

	/** Counts a visit, unless this lesson is already open. */
	private countVisit(url: string): void {
		const lesson = lessonFromUrl(url) ?? (url === this.course.getSiteUrl() ? 0 : undefined);
		if (this._panel && this._visit?.lesson === lesson) {
			return;
		}
		this._visit = { lesson, inViewMs: 0 };
		if (lesson !== undefined) {
			this.onDidOpenLesson(lesson);
		}
	}

	private checkReading(): void {
		const visit = this._visit;
		if (visit?.lesson === undefined || visit.inViewMs >= READ_AFTER_MS || !this._panel?.visible || !vscode.window.state.focused) {
			return;
		}
		visit.inViewMs += READ_CHECK_MS;
		if (visit.inViewMs >= READ_AFTER_MS) {
			this.onDidReadLesson(visit.lesson);
		}
	}

	private defaultMode(): TxpSummariesMode {
		const configured = vscode.workspace.getConfiguration(TXP_CONFIG_SECTION).get<string>('summariesOpenMode', 'remember');
		if (configured === 'split' || configured === 'main') {
			return configured;
		}
		return this.globalState?.get<TxpSummariesMode>(LAST_MODE_KEY) ?? 'split';
	}

	public async open(args: TxpOpenSummariesArgs = {}): Promise<void> {
		const mode = args.mode ?? (this._panel ? this._mode : this.defaultMode());
		const url = args.url
			?? (args.lesson ? this.course.getLessonUrl(args.lesson, args.section) : (this._currentUrl || this.course.getSiteUrl()));
		this._currentLesson = args.lesson ?? lessonFromUrl(url) ?? this._currentLesson;
		this._currentUrl = url;
		this.countVisit(url);

		const column = mode === 'main' ? vscode.ViewColumn.One : vscode.ViewColumn.Beside;
		const modeChanged = mode !== this._mode;
		this._mode = mode;
		await this.globalState?.update(LAST_MODE_KEY, mode);

		if (this._panel && modeChanged) {
			// Moving between split and main: recreate the panel in the target column
			this._panel.dispose();
			this._panel = undefined;
		}

		if (this._panel) {
			this._panel.reveal(column, mode === 'split');
			this.postNavigate();
		} else {
			this.createPanel(column, mode === 'split');
		}

		if (mode === 'main') {
			await this.tryMaximize();
		}
	}

	private createPanel(column: vscode.ViewColumn, preserveFocus: boolean): void {
		const panel = vscode.window.createWebviewPanel(
			TxpSummariesPanel.viewType,
			'TXP · סיכומי שיעורים',
			{ viewColumn: column, preserveFocus },
			{ enableScripts: true, retainContextWhenHidden: true }
		);
		this._panel = panel;
		panel.webview.html = this.getHtml();

		panel.onDidDispose(() => {
			if (this._panel === panel) {
				this._panel = undefined;
			}
		});

		panel.webview.onDidReceiveMessage(async (message: { command: string; lesson?: number; mode?: string; url?: string }) => {
			switch (message.command) {
				case 'ready':
					this.postLessons();
					this.postNavigate();
					break;
				case 'selectLesson':
					if (typeof message.lesson === 'number') {
						this._currentLesson = message.lesson;
						this._currentUrl = this.course.getLessonUrl(message.lesson);
						this.postNavigate();
					} else {
						this._currentLesson = undefined;
						this._currentUrl = this.course.getSiteUrl();
						this.postNavigate();
					}
					this.countVisit(this._currentUrl);
					break;
				case 'setMode':
					await this.open({ mode: message.mode === 'main' ? 'main' : 'split', url: this._currentUrl });
					break;
				case 'openExternal':
					await vscode.env.openExternal(vscode.Uri.parse(this._currentUrl || this.course.getSiteUrl()));
					break;
				case 'askAboutLesson': {
					const n = this._currentLesson;
					const prompt = n
						? `תסכם לי בקצרה את שיעור ${n}: מה המושגים המרכזיים, ואיך הם קשורים לקוד שלי?`
						: 'מה המושגים המרכזיים שלמדנו עד עכשיו בקורס?';
					await this.askAssistant(prompt);
					break;
				}
			}
		});
	}

	private async tryMaximize(): Promise<void> {
		try {
			const available = new Set(await vscode.commands.getCommands(true));
			const cmd = MAXIMIZE_COMMANDS.find(c => available.has(c));
			if (cmd) {
				await vscode.commands.executeCommand(cmd);
			}
		} catch {
			// The host IDE has no maximize command; the panel is still the main tab.
		}
	}

	private postLessons(): void {
		const snapshot = this.course.getSnapshot();
		void this._panel?.webview.postMessage({
			type: 'lessons',
			lessons: snapshot.lessons.map(l => ({ n: l.n, title: l.title, deck: l.deck })),
		});
	}

	private postNavigate(): void {
		void this._panel?.webview.postMessage({
			type: 'navigate',
			url: this._currentUrl || this.course.getSiteUrl(),
			lesson: this._currentLesson ?? null,
			mode: this._mode,
		});
	}

	private getHtml(): string {
		const origin = new URL(this.course.getSiteUrl()).origin;
		const nonce = makeNonce();
		const csp = [
			`default-src 'none'`,
			`frame-src ${origin}`,
			`style-src 'unsafe-inline'`,
			`script-src 'nonce-${nonce}'`,
		].join('; ');

		return `<!DOCTYPE html>
<html lang="he">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
	:root {
		/* From the IDE's color theme, as in main.css */
		--accent: var(--vscode-button-background, #00979C);
		--text: var(--vscode-foreground, #cccccc);
		--border: var(--vscode-contrastBorder, color-mix(in srgb, var(--text) 18%, transparent));
		--orange: #E47128;
	}
	* { box-sizing: border-box; }
	html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
	body {
		display: flex;
		flex-direction: column;
		font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
		font-size: 12px;
		color: var(--text);
		background: var(--vscode-editor-background, #181b1e);
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 6px 10px;
		background: var(--vscode-editorWidget-background, #1E2327);
		border-bottom: 1px solid var(--border);
		flex-shrink: 0;
	}
	.logo {
		background: var(--orange);
		color: #fff;
		font-weight: 700;
		font-size: 10px;
		letter-spacing: .5px;
		padding: 1px 6px;
		border-radius: 3px;
	}
	select, button {
		font: inherit;
		font-size: 11px;
		color: var(--text);
		background: var(--vscode-dropdown-background, transparent);
		border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
		border-radius: 10px;
		padding: 2px 8px;
		cursor: pointer;
	}
	select { direction: rtl; max-width: 260px; }
	button:hover, select:hover { border-color: var(--accent); }
	button.active { background: var(--accent); color: var(--vscode-button-foreground, #fff); border-color: var(--accent); }
	button.ask { border-color: var(--orange); }
	.spacer { flex: 1; }
	.group { display: inline-flex; gap: 2px; }
	iframe { flex: 1; width: 100%; border: 0; background: #fcf1ee; }
</style>
</head>
<body>
	<div class="bar">
		<span class="logo">TXP</span>
		<select id="lesson" title="בחירת שיעור"><option value="">השיעור האחרון</option></select>
		<button id="ask" class="ask" title="Ask TXP Copilot about this lesson">🤖 שאלו על השיעור</button>
		<span class="spacer"></span>
		<span class="group">
			<button id="split" title="Show next to the code">◫ Split</button>
			<button id="main" title="Show as the main window">⛶ Main</button>
		</span>
		<button id="external" title="Open in the browser">↗</button>
	</div>
	<iframe id="site" title="TXP lesson summaries" referrerpolicy="no-referrer"></iframe>
	<script nonce="${nonce}">
	(function () {
		const vscode = acquireVsCodeApi();
		const frame = document.getElementById('site');
		// Same as in main.js: without this, Cmd+N opens two windows
		const isMac = /mac/i.test(navigator.platform);
		document.addEventListener('keydown', e => {
			const isMenuOnly = ['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyY', 'KeyZ', 'KeyH', 'KeyQ'].includes(e.code) || (e.code === 'KeyM' && !e.shiftKey);
			if ((isMac ? e.metaKey : e.ctrlKey && !e.altKey) && e.key.length === 1 && !isMenuOnly) {
				e.preventDefault();
			}
		});
		const select = document.getElementById('lesson');
		const splitBtn = document.getElementById('split');
		const mainBtn = document.getElementById('main');

		select.addEventListener('change', () => {
			const v = select.value;
			vscode.postMessage({ command: 'selectLesson', lesson: v ? Number(v) : undefined });
		});
		splitBtn.addEventListener('click', () => vscode.postMessage({ command: 'setMode', mode: 'split' }));
		mainBtn.addEventListener('click', () => vscode.postMessage({ command: 'setMode', mode: 'main' }));
		document.getElementById('external').addEventListener('click', () => vscode.postMessage({ command: 'openExternal' }));
		document.getElementById('ask').addEventListener('click', () => vscode.postMessage({ command: 'askAboutLesson' }));

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (!msg) return;
			if (msg.type === 'lessons') {
				const current = select.value;
				select.innerHTML = '<option value="">השיעור האחרון</option>';
				for (const l of msg.lessons) {
					const o = document.createElement('option');
					o.value = String(l.n);
					o.textContent = 'שיעור ' + l.n + ' · ' + l.title + (l.deck ? ' (מצגת)' : '');
					select.appendChild(o);
				}
				select.value = current;
			} else if (msg.type === 'navigate') {
				frame.setAttribute('src', msg.url);
				select.value = msg.lesson ? String(msg.lesson) : '';
				splitBtn.classList.toggle('active', msg.mode === 'split');
				mainBtn.classList.toggle('active', msg.mode === 'main');
			}
		});
		vscode.postMessage({ command: 'ready' });
	})();
	</script>
</body>
</html>`;
	}
}

function lessonFromUrl(url: string): number | undefined {
	const m = /lessons\/(\d+)/.exec(url);
	return m ? Number(m[1]) : undefined;
}

function makeNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let out = '';
	for (let i = 0; i < 32; i++) {
		out += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return out;
}
