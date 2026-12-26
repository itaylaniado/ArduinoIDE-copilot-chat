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
import { IChatModelService } from '../../services/common/chatModelService';
import { IGeminiApiService } from '../../services/vscode-node/geminiApiService';
import { ISerialSessionService } from '../../services/vscode-node/serialSessionService';
import { CopilotCliAgentBridge } from '../../orchestrator/vscode-node/copilotCliAgentBridge';
import { ChatSession, ChatSummary } from '../../history/common/chatSession';
import { IChatHistoryService } from '../../history/vscode-node/chatHistoryService';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { createServiceIdentifier } from '../../../../util/common/services';
import { DEFAULT_MAIN_CSS, DEFAULT_MAIN_JS } from './webviewAssets';
import { IRecommendedExtensionsService, RECOMMENDED_EXTENSIONS_COMMAND } from '../../recommend/vscode-node/recommendedExtensionsService';
import { rtl } from '../../txp/common/rtl';
import { STATS_COMMAND } from '../../stats/vscode-node/statsCommand';
import { IStatsService } from '../../stats/vscode-node/statsService';
import { ITxpCourseService, TxpCourseSnapshot } from '../../txp/vscode-node/txpCourseService';
import { REMOVE_GEMINI_KEY_COMMAND, SET_GEMINI_KEY_COMMAND } from '../../vscode-node/geminiKeyCommands';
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
	private _chat = new ChatSession();
	/** Set once the last chat of this sketch was looked up. */
	private _lastChatRestored: Promise<void> | undefined;
	private _saveWarningShown = false;

	constructor(
		private readonly extensionUri: vscode.Uri,
		@IArduinoCliService private readonly arduinoCliService: IArduinoCliService,
		@IBoardContextService private readonly boardContextService: IBoardContextService,
		@ISketchService private readonly sketchService: ISketchService,
		@ISerialTelemetryService private readonly serialTelemetryService: ISerialTelemetryService,
		@ISerialSessionService private readonly serialSessionService: ISerialSessionService,
		@ISkillsService private readonly skillsService: ISkillsService,
		@IChatModelService private readonly chatModelService: IChatModelService,
		@IGeminiApiService private readonly geminiApiService: IGeminiApiService,
		@IChatHistoryService private readonly chatHistoryService: IChatHistoryService,
		@IStatsService private readonly statsService: IStatsService,
		@IRecommendedExtensionsService private readonly recommendedExtensions: IRecommendedExtensionsService,
		@ITxpCourseService private readonly txpCourseService?: ITxpCourseService
	) {
		super();
		this._agentBridge = this._register(new CopilotCliAgentBridge(
			this.arduinoCliService,
			this.boardContextService,
			this.sketchService,
			this.serialTelemetryService,
			this.serialSessionService,
			this.chatModelService,
			this.skillsService,
			this.txpCourseService,
			this.statsService
		));
		this._register(this.statsService.onDidChangeState(() => this.postStatsState()));
		this._register(this.recommendedExtensions.onDidChange(() => this.postRecommendedCount()));

		if (this.txpCourseService) {
			this._register(this.txpCourseService.onDidChange(snapshot => this.postCourseInfo(snapshot)));
		}

		// Pipe streaming events from Agent Bridge to Webview
		this._register(this._agentBridge.onDidReceiveChunk(event => {
			this._chat.appendText(event.messageId, event.chunk);
			this._view?.webview.postMessage({
				type: 'chunk',
				messageId: event.messageId,
				chunk: event.chunk
			});
		}));

		this._register(this._agentBridge.onDidUpdateToolStatus(event => {
			this._chat.setTool(event.messageId, event);
			this._view?.webview.postMessage({ type: 'toolStatus', ...event, result: event.result?.slice(0, 4000) });
		}));

		this._register(this._agentBridge.onDidEditFile(event => {
			this._chat.addEdit(event.messageId, event);
			this._view?.webview.postMessage({ type: 'fileEdited', ...event });
		}));

		this._register(this._agentBridge.onDidRequestConfirmation(event => {
			this._view?.webview.postMessage({ type: 'confirm', ...event });
		}));

		this._register(this._agentBridge.onDidFinishTurn(event => {
			this._view?.webview.postMessage({ type: 'turnDone', messageId: event.messageId });
			this._view?.webview.postMessage({ type: 'resolvedModel', model: this.chatModelService.lastResolvedModel });
			void this.saveChat();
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

		this._register(this.geminiApiService.onDidChangeKey(() => this.postModels()));

		if (this.chatModelService.account) {
			this._register(this.chatModelService.account.onDidChange(() => this.postAuthStatus()));
		}
	}

	private postStatsState(): void {
		this._view?.webview.postMessage({ type: 'statsState', state: this.statsService.state });
	}

	private postRecommendedCount(): void {
		this._view?.webview.postMessage({ type: 'recommendedCount', count: this.recommendedExtensions.count });
	}

	private postAuthStatus(): void {
		const user = this.chatModelService.account?.getUser();
		this._view?.webview.postMessage({ type: 'updateAuthStatus', signedIn: !!user, user: user ?? '' });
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
					if (/^\s*\/clear\b/i.test(message.text)) {
						this.openChat(new ChatSession());
						break;
					}
					if (!this._agentBridge.isBusy) {
						this._chat.startTurn(message.replyId, message.text);
						if (!message.text.trim().startsWith('/')) {
							this.statsService.record({ event: 'question' });
						}
						this._view?.webview.postMessage({ type: 'chatTitle', title: this._chat.title });
					}
					await this._agentBridge.sendMessage(message.text, message.replyId);
					break;
				}
				case 'getStatsState': {
					this.postStatsState();
					break;
				}
				case 'getRecommendedCount': {
					this.postRecommendedCount();
					break;
				}
				case 'showRecommended': {
					await vscode.commands.executeCommand(RECOMMENDED_EXTENSIONS_COMMAND);
					break;
				}
				case 'answerStats': {
					this.statsService.setEnabled(!!message.enabled);
					break;
				}
				case 'statsNoticeShown': {
					this.statsService.noticeShown();
					break;
				}
				case 'showStats': {
					await vscode.commands.executeCommand(STATS_COMMAND);
					break;
				}
				case 'feedback': {
					this.statsService.record({ event: 'feedback', helpful: !!message.helpful });
					break;
				}
				case 'getChat': {
					this._lastChatRestored ??= this.restoreLastChat();
					await this._lastChatRestored;
					this.postChat();
					break;
				}
				case 'newChat': {
					this.openChat(new ChatSession());
					break;
				}
				case 'showChatHistory': {
					await this.pickChat();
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
						vscode.window.showInformationMessage(`Changes to ${message.filename} reverted.`);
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
					await this.chatModelService.account?.signIn();
					break;
				}
				case 'signOut': {
					await this.chatModelService.account?.signOut();
					break;
				}
				case 'getAuthStatus': {
					this.postAuthStatus();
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
					await this.postModels();
					break;
				}
				case 'selectModel': {
					if (message.modelId) {
						await this.chatModelService.setSelectedModel(message.modelId);
						await this.postModels();
						vscode.window.showInformationMessage(`Model switched to ${message.modelName || message.modelId}`);
					}
					break;
				}
				case 'setGeminiKey': {
					await vscode.commands.executeCommand(SET_GEMINI_KEY_COMMAND);
					break;
				}
				case 'removeGeminiKey': {
					await vscode.commands.executeCommand(REMOVE_GEMINI_KEY_COMMAND);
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

	/** Continue where the student stopped in this sketch. */
	private async restoreLastChat(): Promise<void> {
		const [last] = await this.chatHistoryService.list();
		const saved = last && await this.chatHistoryService.load(last.id);
		if (saved) {
			this._chat = new ChatSession(saved);
			this._agentBridge.restoreHistory(saved.history);
		}
	}

	private openChat(chat: ChatSession, history: Parameters<CopilotCliAgentBridge['restoreHistory']>[0] = []): void {
		if (!this._agentBridge.isBusy) {
			this._chat = chat;
			this._agentBridge.restoreHistory(history);
		}
		this.postChat();
	}

	private postChat(): void {
		this._view?.webview.postMessage({ type: 'loadChat', title: this._chat.title, turns: this._chat.turns, busy: this._agentBridge.isBusy });
	}

	private async pickChat(): Promise<void> {
		const hebrew = !!this.txpCourseService?.isEnabled();
		const chats = await this.chatHistoryService.list();
		if (chats.length === 0) {
			vscode.window.showInformationMessage(hebrew ? rtl('עדיין אין שיחות שמורות בסקיצה הזאת.') : 'This sketch has no saved chats yet.');
			return;
		}
		const date = new Intl.DateTimeFormat(hebrew ? 'he-IL' : undefined, { dateStyle: 'medium', timeStyle: 'short' });
		const items = chats.map((chat: ChatSummary) => ({
			label: chat.title,
			description: date.format(chat.updatedAt),
			detail: chat.id === this._chat.id ? (hebrew ? 'השיחה הפתוחה' : 'Open now') : undefined,
			id: chat.id,
		}));
		const picked = await vscode.window.showQuickPick(items, { placeHolder: hebrew ? 'איזו שיחה להמשיך?' : 'Which chat do you want to continue?', matchOnDescription: true });
		if (!picked || picked.id === this._chat.id) {
			return;
		}
		const saved = await this.chatHistoryService.load(picked.id);
		if (saved) {
			this.openChat(new ChatSession(saved), saved.history);
		} else {
			vscode.window.showErrorMessage(hebrew ? rtl('לא הצלחתי לפתוח את השיחה.') : 'Could not open this chat.');
		}
	}

	private async saveChat(): Promise<void> {
		if (this._chat.turns.length === 0) {
			return;
		}
		try {
			await this.chatHistoryService.save(this._chat.toSavedChat(this._agentBridge.history));
		} catch (err) {
			// For example a built-in example sketch, which is read-only. Chat still works, so say it once.
			console.warn('[ArduinoChatViewProvider] Could not save the chat:', err);
			if (!this._saveWarningShown) {
				this._saveWarningShown = true;
				vscode.window.showWarningMessage(this.txpCourseService?.isEnabled()
					? rtl('אי אפשר לשמור את השיחה בתיקיית הסקיצה הזאת. היא תימחק כשתסגרו את החלון.')
					: 'This chat cannot be saved in the sketch folder. It will be lost when you close the window.');
			}
		}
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
			placeHolder: 'Select Arduino / Embedded Board for the chat and compile checks',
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
			vscode.window.showInformationMessage(`Target board set to ${activeBoard.name} (${selected.fqbn}).`);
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

	public async postModels(): Promise<void> {
		try {
			const [models, hasGeminiKey] = await Promise.all([this.chatModelService.getAvailableModels(), this.geminiApiService.hasKey()]);
			this._view?.webview.postMessage({
				type: 'updateModels',
				models,
				selectedModel: this.chatModelService.getSelectedModel(),
				hasGeminiKey
			});
		} catch (err: unknown) {
			console.error('[ArduinoChatViewProvider] Failed to get models:', err);
		}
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
		const account = this.chatModelService.account;
		const user = account?.getUser();
		const authChip = account ? `
			<button class="auth-chip ${user ? 'signed-in' : ''}" id="auth-btn" title="GitHub Account Status">
				<span id="auth-label">${user ? `👤 ${escapeHtml(user)}` : '🔑 Sign In'}</span>
			</button>` : '';
		const selectedModel = this.chatModelService.getSelectedModel();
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
			<button class="txp-btn" id="recommended-btn" title="תוספים מומלצים להתקנה" hidden>🧩</button>
			<button class="txp-btn" id="stats-btn" title="נתוני שימוש למרצה">📊</button>
		</div>
	</div>` : '';

		const greeting = txp
			? `<p dir="rtl">היי! אני <strong>TXP Copilot</strong>, העוזר של הקורס. אני יודע מה כבר למדנו בשיעורים ומה עוד לא, ואני יכול לחפש בסיכומי השיעורים.</p>
				<p dir="rtl">אפשר לשאול על הקוד, על החיווט, או על כל נושא מהסיכומים. הלוח הנוכחי: <strong>${board.name}</strong>.</p>`
			: `<p>Hello! I am your <strong>Arduino Copilot</strong>, tuned for physical computing and embedded microcontrollers on <strong>${board.name}</strong>.</p>
				<p>I can edit, compile, upload and test your sketch on the board over serial. Type <code>/</code> for commands or just ask.</p>`;

		// Without accounts a Gemini key is the only way to chat, so ask for it up front. main.js shows this when no key is saved.
		const geminiSetup = account ? '' : `
	<div class="gemini-setup" id="gemini-setup" hidden${txp ? ' dir="rtl"' : ''}>
		<span>${txp ? 'כדי להתחיל לשאול, צריך מפתח Gemini API אישי של Google (מגיל 18 ומעלה).' : 'To start chatting, add your own Gemini API key from Google (18 or older).'}</span>
		<button class="txp-btn" id="gemini-setup-btn">${txp ? 'הוספת מפתח' : 'Add key'}</button>
	</div>`;

		const statsBanner = txp ? `
	<div class="stats-banner" id="stats-banner" dir="rtl" hidden>
		<div>TXP Copilot שולח למרצה נתוני שימוש, מספרים בלבד: באילו ימים השתמשתם בו, איזה סוג עזרה ביקשתם, אילו סיכומים פתחתם, על אילו נושאים שאלתם ואילו שגיאות קומפילציה היו. זה עוזר להבין אילו נושאים ברורים ואילו קשים, ולשפר את השיעורים הבאים ואת הקורס למחזורים הבאים. בלי שמות, בלי שיחות ובלי קוד. אפשר להפסיק בכל רגע בלחיצה על 📊.</div>
		<div class="stats-actions">
			<button class="txp-btn" id="stats-yes">הבנתי</button>
			<button class="txp-btn" id="stats-no">להפסיק לשלוח</button>
			<button class="txp-btn" id="stats-what">מה נשלח?</button>
		</div>
	</div>` : '';

		const chatBar = `
	<div class="chat-bar"${txp ? ' dir="rtl"' : ''}>
		<span class="chat-title" id="chat-title" dir="auto"></span>
		<button class="txp-btn" id="chat-history-btn">${txp ? 'שיחות קודמות' : 'History'}</button>
		<button class="txp-btn" id="new-chat-btn">${txp ? 'שיחה חדשה' : 'New chat'}</button>
	</div>`;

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
			</button>${authChip}
		</div>
		<button class="refresh-btn" id="refresh-board-btn" title="Refresh Connected Board">↻</button>
	</div>

${chatBar}${geminiSetup}${statsBanner}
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
				Skills give the assistant specialized embedded rules and pinout guidance. Toggle active skills or add your own custom skill files in <code>.skills/</code>.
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
