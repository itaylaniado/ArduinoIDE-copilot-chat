/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { IBoardContextService } from '../../services/vscode-node/boardContextService';
import { ISketchService } from '../../services/vscode-node/sketchService';
import { ISerialTelemetryService } from '../../services/vscode-node/serialTelemetryService';
import { ISkillsService } from '../../services/vscode-node/skillsService';
import { ICopilotApiService } from '../../services/vscode-node/copilotApiService';
import { ISerialSessionService } from '../../services/vscode-node/serialSessionService';
import { CopilotCliAgentBridge } from '../../orchestrator/vscode-node/copilotCliAgentBridge';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { createServiceIdentifier } from '../../../../util/common/services';
import { GitHubDeviceFlowAuth } from '../../auth/vscode-node/githubDeviceFlowAuth';
import { DEFAULT_MAIN_CSS, DEFAULT_MAIN_JS } from './webviewAssets';
import { ITxpCourseService, TxpCourseSnapshot } from '../../txp/vscode-node/txpCourseService';
import { TXP_OPEN_SUMMARIES_COMMAND, TxpOpenSummariesArgs } from '../../txp/vscode-node/txpAssistant';

export interface IArduinoChatViewProvider {
	readonly _serviceBrand: undefined;
}

export const IArduinoChatViewProvider = createServiceIdentifier<IArduinoChatViewProvider>('IArduinoChatViewProvider');

export class ArduinoChatViewProvider extends Disposable implements vscode.WebviewViewProvider, IArduinoChatViewProvider {
	declare _serviceBrand: undefined;
	public static readonly viewType = 'arduinoCopilot.chatView';

	private _view?: vscode.WebviewView;
	private readonly _agentBridge: CopilotCliAgentBridge;

	constructor(
		private readonly extensionUri: vscode.Uri,
		@IArduinoCliService private readonly arduinoCliService: IArduinoCliService,
		@IBoardContextService private readonly boardContextService: IBoardContextService,
		@ISketchService private readonly sketchService: ISketchService,
		@ISerialTelemetryService private readonly serialTelemetryService: ISerialTelemetryService,
		@ISerialSessionService private readonly serialSessionService: ISerialSessionService,
		@ISkillsService private readonly skillsService: ISkillsService,
		@ICopilotApiService private readonly copilotApiService: ICopilotApiService,
		@ITxpCourseService private readonly txpCourseService?: ITxpCourseService
	) {
		super();
		this._agentBridge = this._register(new CopilotCliAgentBridge(
			this.arduinoCliService,
			this.boardContextService,
			this.sketchService,
			this.serialTelemetryService,
			this.serialSessionService,
			this.copilotApiService,
			this.skillsService,
			this.txpCourseService
		));

		if (this.txpCourseService) {
			this._register(this.txpCourseService.onDidChange(snapshot => this.postCourseInfo(snapshot)));
		}

		// Pipe streaming events from Agent Bridge to Webview
		this._register(this._agentBridge.onDidReceiveChunk(event => {
			this._view?.webview.postMessage({
				type: 'chunk',
				messageId: event.messageId,
				chunk: event.chunk
			});
		}));

		this._register(this._agentBridge.onDidUpdateToolStatus(event => {
			this._view?.webview.postMessage({ type: 'toolStatus', ...event, result: event.result?.slice(0, 4000) });
		}));

		this._register(this._agentBridge.onDidEditFile(event => {
			this._view?.webview.postMessage({ type: 'fileEdited', ...event });
		}));

		this._register(this._agentBridge.onDidRequestConfirmation(event => {
			this._view?.webview.postMessage({ type: 'confirm', ...event });
		}));

		this._register(this._agentBridge.onDidFinishTurn(event => {
			this._view?.webview.postMessage({ type: 'turnDone', messageId: event.messageId });
			this._view?.webview.postMessage({ type: 'resolvedModel', model: this.copilotApiService.lastResolvedModel });
		}));

		this._register(this.serialSessionService.onDidReceiveLines(lines => {
			this._view?.webview.postMessage({ type: 'serialLines', lines: lines.map(l => l.text) });
		}));

		this._register(this.serialSessionService.onDidChangeState(state => {
			this._view?.webview.postMessage({ type: 'serialState', state });
		}));

		this._register(this.boardContextService.onDidChangeBoard(board => {
			this._view?.webview.postMessage({
				type: 'updateBoardInfo',
				boardName: board.name,
				port: this.boardContextService.getActivePort()
			});
		}));

		this._register(GitHubDeviceFlowAuth.getInstance().onDidChangeSessions(() => {
			const session = GitHubDeviceFlowAuth.getInstance().getCurrentSession();
			this._view?.webview.postMessage({
				type: 'updateAuthStatus',
				signedIn: !!session,
				user: session?.account.label || ''
			});
		}));
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		context: vscode.WebviewViewResolveContext,
		token: vscode.CancellationToken
	): void {
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this.extensionUri]
		};

		webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);

		// Handle messages from the Webview
		webviewView.webview.onDidReceiveMessage(async (message) => {
			switch (message.command) {
				case 'sendMessage': {
					await this._agentBridge.sendMessage(message.text, message.replyId);
					break;
				}
				case 'cancel': {
					this._agentBridge.cancel();
					break;
				}
				case 'confirmResponse': {
					this._agentBridge.resolveConfirmation(message.confirmationId, message.decision);
					break;
				}
				case 'getCommands': {
					this._view?.webview.postMessage({ type: 'updateCommands', commands: this._agentBridge.getSlashCommands() });
					this._view?.webview.postMessage({ type: 'serialState', state: this.serialSessionService.state });
					break;
				}
				case 'serialToggle': {
					try {
						if (this.serialSessionService.state.connected) {
							await this.serialSessionService.disconnect();
						} else {
							const port = this.boardContextService.getActivePort();
							if (!port) {
								vscode.window.showWarningMessage('Select a port in the Arduino IDE first.');
								break;
							}
							const baudRate = Number(message.baudRate) || 115200;
							await this.serialSessionService.connect({ port, baudRate, fqbn: this.boardContextService.getActiveBoard().fqbn });
						}
					} catch (err) {
						vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
					}
					break;
				}
				case 'serialSend': {
					try {
						await this.serialSessionService.write(String(message.data ?? ''), 'lf');
					} catch (err) {
						vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
					}
					break;
				}
				case 'applyToSketch': {
					await this.applyCodeToActiveSketch(message.code);
					break;
				}
				case 'revertEdit': {
					const success = await this.sketchService.revertFileEdit(message.filename, message.previousContent);
					if (success) {
						vscode.window.showInformationMessage(`Copilot changes to ${message.filename} reverted.`);
						this._view?.webview.postMessage({
							type: 'revertResult',
							filename: message.filename,
							success: true
						});
					} else {
						vscode.window.showWarningMessage(`Could not revert changes to ${message.filename}.`);
					}
					break;
				}
				case 'selectBoard': {
					await this.promptSelectBoard();
					break;
				}
				case 'refreshBoard': {
					await this.refreshBoard();
					break;
				}
				case 'signIn': {
					await GitHubDeviceFlowAuth.getInstance().signIn();
					break;
				}
				case 'signOut': {
					await GitHubDeviceFlowAuth.getInstance().signOut();
					break;
				}
				case 'getAuthStatus': {
					const session = GitHubDeviceFlowAuth.getInstance().getCurrentSession();
					this._view?.webview.postMessage({
						type: 'updateAuthStatus',
						signedIn: !!session,
						user: session?.account.label || ''
					});
					break;
				}
				case 'openSummaries': {
					const args: TxpOpenSummariesArgs = {
						lesson: typeof message.lesson === 'number' ? message.lesson : undefined,
						mode: message.mode === 'main' ? 'main' : 'split'
					};
					await vscode.commands.executeCommand(TXP_OPEN_SUMMARIES_COMMAND, args);
					break;
				}
				case 'openLink': {
					await this.openLink(String(message.url || ''));
					break;
				}
				case 'refreshCourse': {
					if (this.txpCourseService) {
						const snapshot = await this.txpCourseService.refresh(true);
						this.postCourseInfo(snapshot);
						if (snapshot.lastError) {
							vscode.window.showWarningMessage(`Could not update the TXP course info: ${snapshot.lastError}`);
						}
					}
					break;
				}
				case 'getCourseInfo': {
					if (this.txpCourseService) {
						this.postCourseInfo(this.txpCourseService.getSnapshot());
					}
					break;
				}
				case 'getModels': {
					try {
						const models = await this.copilotApiService.getAvailableModels();
						const selectedModel = this.copilotApiService.getSelectedModel();
						this._view?.webview.postMessage({
							type: 'updateModels',
							models,
							selectedModel
						});
					} catch (err: unknown) {
						console.error('[ArduinoChatViewProvider] Failed to get models:', err);
					}
					break;
				}
				case 'selectModel': {
					if (message.modelId) {
						this.copilotApiService.setSelectedModel(message.modelId);
						const models = await this.copilotApiService.getAvailableModels();
						const selectedModel = this.copilotApiService.getSelectedModel();
						this._view?.webview.postMessage({
							type: 'updateModels',
							models,
							selectedModel
						});
						vscode.window.showInformationMessage(`Copilot model switched to ${message.modelName || message.modelId}`);
					}
					break;
				}
				case 'getSkills': {
					try {
						const skills = await this.skillsService.getSkills();
						this._view?.webview.postMessage({
							type: 'updateSkills',
							skills
						});
					} catch (err: unknown) {
						console.error('[ArduinoChatViewProvider] Failed to get skills:', err);
					}
					break;
				}
				case 'toggleSkill': {
					if (message.skillId !== undefined) {
						await this.skillsService.toggleSkill(message.skillId, !!message.enabled);
						const skills = await this.skillsService.getSkills();
						this._view?.webview.postMessage({
							type: 'updateSkills',
							skills
						});
					}
					break;
				}
				case 'createSkill': {
					const result = await this.skillsService.createSkillTemplate(message.name || 'Custom Skill', message.description || '');
					if (result.success && result.filePath) {
						const skills = await this.skillsService.getSkills();
						this._view?.webview.postMessage({
							type: 'updateSkills',
							skills
						});
						vscode.window.showInformationMessage(`Created skill template: ${path.basename(result.filePath)}`);
						try {
							const doc = await vscode.workspace.openTextDocument(result.filePath);
							await vscode.window.showTextDocument(doc);
						} catch { }
					} else {
						vscode.window.showErrorMessage(`Could not create skill: ${result.error}`);
					}
					break;
				}
			}
		});
	}

	/**
	 * Apply a code block from chat. A complete sketch (setup + loop) replaces the file; anything else
	 * replaces the selection or is inserted at the cursor, so partial snippets never wipe the file.
	 */
	private async applyCodeToActiveSketch(code: string): Promise<void> {
		let editor = vscode.window.activeTextEditor;
		if (!editor) {
			const tabs = await this.sketchService.getSketchTabs();
			const mainTab = tabs.find(t => t.isMainIno) || tabs[0];
			if (!mainTab) {
				vscode.window.showWarningMessage('No active Arduino sketch tab found to apply code.');
				return;
			}
			editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(mainTab.uri));
		}
		const document = editor.document;
		const isFullSketch = /\bvoid\s+setup\s*\(/.test(code) && /\bvoid\s+loop\s*\(/.test(code);
		const target = isFullSketch
			? new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length))
			: editor.selection;
		await editor.edit(editBuilder => editBuilder.replace(target, code));
		vscode.window.showInformationMessage(isFullSketch
			? `Replaced ${path.basename(document.uri.fsPath)} with the suggested sketch (Undo to revert).`
			: `Inserted code into ${path.basename(document.uri.fsPath)}.`);
	}

	private async refreshBoard(): Promise<void> {
		// 1. Re-query IDE API in case IDE changed or finished loading
		await this.boardContextService.attachArduinoApi();

		// 2. Check physical USB detected boards
		try {
			const detected = await this.arduinoCliService.listDetectedBoards();
			if (detected.length > 0) {
				const b = detected[0];
				this.boardContextService.setActiveBoard(b.fqbn);
				if (b.port?.address) {
					this.boardContextService.setActivePort(b.port.address);
				}
			}
		} catch { }

		const board = this.boardContextService.getActiveBoard();
		const port = this.boardContextService.getActivePort();
		this._view?.webview.postMessage({
			type: 'updateBoardInfo',
			boardName: board.name,
			port: port || 'No port'
		});
	}

	private async promptSelectBoard(): Promise<void> {
		interface BoardItem extends vscode.QuickPickItem {
			fqbn: string;
			port?: string;
		}

		const items: BoardItem[] = [];

		// 1. Detected physical USB boards
		try {
			const detected = await this.arduinoCliService.listDetectedBoards();
			for (const d of detected) {
				items.push({
					label: `$(plug) ${d.name}`,
					description: `${d.fqbn} (${d.port.address})`,
					detail: 'Connected via USB port',
					fqbn: d.fqbn,
					port: d.port.address
				});
			}
		} catch { }

		// 2. Installed CLI boards
		try {
			const installed = await this.arduinoCliService.listAllInstalledBoards();
			for (const b of installed) {
				if (!items.some(i => i.fqbn === b.fqbn)) {
					items.push({
						label: `$(circuit-board) ${b.name}`,
						description: b.fqbn,
						detail: 'Installed Core Package',
						fqbn: b.fqbn
					});
				}
			}
		} catch { }

		// 3. Known popular boards as fallback
		const { KNOWN_BOARDS } = await import('../../services/vscode-node/boardContextService');
		for (const [fqbn, profile] of Object.entries(KNOWN_BOARDS)) {
			if (!items.some(i => i.fqbn === fqbn)) {
				items.push({
					label: `$(chip) ${profile.name}`,
					description: fqbn,
					detail: `${profile.architecture.toUpperCase()} • ${profile.voltage}V • ${Math.round(profile.flashBytes / 1024)}KB Flash`,
					fqbn: fqbn
				});
			}
		}

		const selected = await vscode.window.showQuickPick(items, {
			placeHolder: 'Select Arduino / Embedded Board for Copilot context & verification',
			matchOnDescription: true,
			matchOnDetail: true
		});

		if (selected) {
			this.boardContextService.setActiveBoard(selected.fqbn);
			if (selected.port) {
				this.boardContextService.setActivePort(selected.port);
			}
			const activeBoard = this.boardContextService.getActiveBoard();
			const activePort = this.boardContextService.getActivePort() || 'No port';
			this._view?.webview.postMessage({
				type: 'updateBoardInfo',
				boardName: activeBoard.name,
				port: activePort
			});
			vscode.window.showInformationMessage(`Copilot target board set to ${activeBoard.name} (${selected.fqbn}).`);
		}
	}

	/** Show the chat and send `prompt` as if the student had typed it. */
	public async askAssistant(prompt: string): Promise<void> {
		await vscode.commands.executeCommand(`${ArduinoChatViewProvider.viewType}.focus`);
		// The view may still be resolving; give it a moment before posting.
		for (let i = 0; i < 20 && !this._view; i++) {
			await new Promise(r => setTimeout(r, 100));
		}
		this._view?.webview.postMessage({ type: 'injectPrompt', text: prompt });
	}

	/** Course site links open in the summaries viewer; anything else goes to the system browser. */
	private async openLink(url: string): Promise<void> {
		if (!/^https?:\/\//i.test(url)) {
			return;
		}
		const site = this.txpCourseService?.getSiteUrl();
		if (site && this.txpCourseService?.isEnabled() && url.startsWith(site)) {
			const parsed = vscode.Uri.parse(url);
			const lessonMatch = /lessons\/(\d+)/.exec(parsed.path);
			const args: TxpOpenSummariesArgs = {
				lesson: lessonMatch ? Number(lessonMatch[1]) : undefined,
				section: parsed.fragment || undefined,
				url,
				mode: 'split'
			};
			await vscode.commands.executeCommand(TXP_OPEN_SUMMARIES_COMMAND, args);
			return;
		}
		await vscode.env.openExternal(vscode.Uri.parse(url));
	}

	private postCourseInfo(snapshot: TxpCourseSnapshot): void {
		this._view?.webview.postMessage({
			type: 'updateCourseInfo',
			enabled: snapshot.enabled,
			label: describeCourse(snapshot),
			lessons: snapshot.lessons.map(l => ({ n: l.n, title: l.title })),
			error: snapshot.lastError || ''
		});
	}

	private getHtmlForWebview(_webview: vscode.Webview): string {
		// Use bundled default assets (guaranteed non-empty, immune to path or I/O resolution errors)
		let inlineCss = DEFAULT_MAIN_CSS;
		let inlineJs = DEFAULT_MAIN_JS;

		// Check multiple candidate directories on disk in case updated assets exist
		const candidateDirs = [
			this.extensionUri.fsPath,
			path.join(this.extensionUri.fsPath, 'dist'),
			__dirname,
			path.join(__dirname, 'dist'),
			path.dirname(__dirname),
			path.join(path.dirname(__dirname), 'dist'),
			path.join(this.extensionUri.fsPath, 'src', 'extension', 'arduino', 'webview', 'common')
		];

		for (const dir of candidateDirs) {
			const cssPath = path.join(dir, 'main.css');
			try {
				if (fs.existsSync(cssPath)) {
					const content = fs.readFileSync(cssPath, 'utf8');
					if (content && content.length > 0) {
						inlineCss = content;
						break;
					}
				}
			} catch { }
		}

		for (const dir of candidateDirs) {
			const jsPath = path.join(dir, 'main.js');
			try {
				if (fs.existsSync(jsPath)) {
					const content = fs.readFileSync(jsPath, 'utf8');
					if (content && content.length > 0) {
						inlineJs = content;
						break;
					}
				}
			} catch { }
		}

		const board = this.boardContextService.getActiveBoard();
		const port = this.boardContextService.getActivePort() || 'No port';
		const session = GitHubDeviceFlowAuth.getInstance().getCurrentSession();
		const signedIn = !!session;
		const authLabel = signedIn ? `👤 ${session!.account.label}` : '🔑 Sign In';
		const selectedModel = this.copilotApiService.getSelectedModel();
		const course = this.txpCourseService?.getSnapshot();
		const txp = !!course?.enabled;
		const courseLabel = course ? escapeHtml(describeCourse(course)) : '';
		const assistantName = txp ? 'TXP Copilot' : 'Arduino Copilot';

		const txpBanner = txp ? `
	<div class="txp-banner" id="txp-banner">
		<button class="txp-course-chip" id="txp-course-chip" title="Click to update the course info now">
			<span class="txp-logo">TXP</span>
			<span id="txp-course-label">${courseLabel}</span>
		</button>
		<div class="txp-actions">
			<button class="txp-btn" id="txp-open-split" title="Open the lesson summaries next to your code">📖 Summaries</button>
			<button class="txp-btn" id="txp-open-main" title="Open the lesson summaries as the main window">⛶</button>
		</div>
	</div>` : '';

		const greeting = txp
			? `<p dir="rtl">היי! אני <strong>TXP Copilot</strong>, העוזר של הקורס. אני יודע מה כבר למדנו בשיעורים ומה עוד לא, ואני יכול לחפש בסיכומי השיעורים.</p>
				<p dir="rtl">אפשר לשאול על הקוד, על החיווט, או על כל נושא מהסיכומים. הלוח הנוכחי: <strong>${board.name}</strong>.</p>`
			: `<p>Hello! I am your <strong>Arduino Copilot</strong>, tuned for physical computing and embedded microcontrollers on <strong>${board.name}</strong>.</p>
				<p>I can edit, compile, upload and test your sketch on the board over serial. Type <code>/</code> for commands or just ask.</p>`;

		const txpChips = txp ? `
		<button class="action-chip txp-chip" data-action="מה כבר למדנו בקורס, ומה עוד לא?">🎓 מה למדנו?</button>
		<button class="action-chip txp-chip" data-action="תסביר לי את הקוד שלי, שורה אחרי שורה, במילים של הקורס">🧭 תסביר את הקוד</button>` : '';

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>${assistantName}</title>
	<style>${inlineCss}</style>
</head>
<body class="${txp ? 'txp-mode' : ''}">${txpBanner}
	<div class="board-banner">
		<div class="board-info">
			<span class="board-chip" id="active-board-chip" title="Click to switch or select target board">${board.name}</span>
			<span class="port-chip" id="active-port-chip">${port}</span>
			<button class="serial-chip" id="serial-chip" title="Show serial monitor">Serial: off</button>
			<div class="model-picker-container" id="model-picker-container">
				<button class="model-chip" id="model-selector-btn" title="Click to switch AI Model">
					<span id="active-model-icon">⚡</span>
					<span id="active-model-name">${selectedModel}</span>
					<span class="dropdown-arrow">▾</span>
				</button>
				<div class="model-dropdown-menu" id="model-dropdown-menu">
					<!-- Dynamically populated from JS -->
				</div>
			</div>
			<button class="skills-chip" id="skills-btn" title="View & Configure Agent Skills">
				<span>🧠</span>
				<span id="skills-count-label">Skills</span>
				<span class="dropdown-arrow">▾</span>
			</button>
			<button class="auth-chip ${signedIn ? 'signed-in' : ''}" id="auth-btn" title="GitHub Account Status">
				<span id="auth-label">${authLabel}</span>
			</button>
		</div>
		<button class="refresh-btn" id="refresh-board-btn" title="Refresh Connected Board">↻</button>
	</div>

	<div class="messages-container" id="messages">
		<div class="message-row assistant">
			<div class="message-sender"><span>${assistantName}</span></div>
			<div class="message-bubble">
				${greeting}
			</div>
		</div>
	</div>

	<div class="serial-panel" id="serial-panel">
		<div class="serial-panel-header">
			<span id="serial-status">Serial closed</span>
			<select id="serial-baud" title="Baud rate">
				<option>9600</option><option>19200</option><option>38400</option><option>57600</option><option selected>115200</option><option>230400</option><option>460800</option><option>921600</option>
			</select>
			<button class="serial-btn" id="serial-toggle-btn">Open</button>
			<button class="serial-btn" id="serial-clear-btn" title="Clear output">Clear</button>
		</div>
		<pre class="serial-output" id="serial-output"></pre>
		<input class="serial-input" id="serial-input" placeholder="Send to board (Enter)" />
	</div>

	<div class="chips-bar">${txpChips}
		<button class="action-chip" data-action="/compile">Compile</button>
		<button class="action-chip" data-action="/fix">Fix errors</button>
		<button class="action-chip" data-action="/upload">Upload</button>
		<button class="action-chip" data-action="/test ">Test on board</button>
		<button class="action-chip" data-action="/calibrate ">Calibrate</button>
		<button class="action-chip" data-action="/pinout">Pinout</button>
	</div>

	<div class="input-container">
		<div class="slash-menu" id="slash-menu"></div>
		<div class="input-box-wrapper">
			<textarea id="chat-input" rows="1" placeholder="${txp ? 'שאלו את TXP Copilot, או / לפקודות (Enter לשליחה)' : 'Ask, or type / for commands (Enter to send)'}" dir="auto"></textarea>
			<button class="send-btn" id="send-btn" title="Send">➤</button>
		</div>
	</div>

	<!-- Skills Modal Drawer -->
	<div class="skills-modal-backdrop" id="skills-modal-backdrop">
		<div class="skills-modal" id="skills-modal">
			<div class="skills-modal-header">
				<div class="skills-modal-title">
					<span>🧠 Agent Skills & Hardware Rules</span>
				</div>
				<button class="skills-modal-close-btn" id="close-skills-btn" title="Close">✕</button>
			</div>
			<div class="skills-modal-desc">
				Skills instruct Copilot with specialized embedded rules and pinout guidance. Toggle active skills or add your own custom skill files in <code>.skills/</code>.
			</div>
			<div class="skills-list" id="skills-list">
				<!-- Dynamically populated from JS -->
			</div>
			<div class="skills-modal-footer">
				<button class="btn-new-skill" id="new-skill-btn">➕ New Custom Skill</button>
			</div>
		</div>
	</div>

	<script>${inlineJs}</script>
</body>
</html>`;
	}
}

function describeCourse(snapshot: TxpCourseSnapshot): string {
	const name = snapshot.meta.courseName || 'TXP';
	const parts = [name];
	if (snapshot.meta.lessonsCovered) {
		parts.push(snapshot.meta.lessonsTotal ? `lessons 1–${snapshot.meta.lessonsCovered} of ${snapshot.meta.lessonsTotal}` : `up to lesson ${snapshot.meta.lessonsCovered}`);
	} else if (!snapshot.courseText) {
		parts.push(snapshot.lastError ? 'offline' : 'loading…');
	}
	if (snapshot.meta.updated) {
		parts.push(`updated ${snapshot.meta.updated}`);
	}
	return parts.join(' · ');
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
