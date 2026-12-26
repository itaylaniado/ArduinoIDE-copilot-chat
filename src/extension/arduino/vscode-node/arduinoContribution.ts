/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { IExtensionContribution } from '../../common/contributions';
import { Disposable } from '../../../util/vs/base/common/lifecycle';
import { IInstantiationService } from '../../../util/vs/platform/instantiation/common/instantiation';
import { IArduinoCliService } from '../services/vscode-node/arduinoCliService';
import { IBoardContextService } from '../services/vscode-node/boardContextService';
import { ISketchService } from '../services/vscode-node/sketchService';
import { ISerialSessionService } from '../services/vscode-node/serialSessionService';
import { ArduinoChatViewProvider } from '../webview/vscode-node/arduinoChatViewProvider';
import { IVSCodeExtensionContext } from '../../../platform/extContext/common/extensionContext';
import { registerGeminiKeyCommands } from './geminiKeyCommands';
import { IChatAccount, IChatModelService } from '../services/common/chatModelService';
import { IGeminiApiService } from '../services/vscode-node/geminiApiService';
import { IStatsService } from '../stats/vscode-node/statsService';
import { ITxpCourseService } from '../txp/vscode-node/txpCourseService';
import { TxpSummariesPanel } from '../txp/vscode-node/txpSummariesPanel';
import { TXP_OPEN_SUMMARIES_COMMAND, TxpOpenSummariesArgs } from '../txp/vscode-node/txpAssistant';

export class ArduinoContribution extends Disposable implements IExtensionContribution {
	readonly id = 'arduinoContribution';

	constructor(
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IArduinoCliService private readonly arduinoCliService: IArduinoCliService,
		@IBoardContextService private readonly boardContextService: IBoardContextService,
		@ISketchService private readonly sketchService: ISketchService,
		@ISerialSessionService private readonly serialSessionService: ISerialSessionService,
		@IVSCodeExtensionContext private readonly extensionContext: IVSCodeExtensionContext,
		@ITxpCourseService private readonly txpCourseService: ITxpCourseService,
		@IChatModelService private readonly chatModelService: IChatModelService,
		@IGeminiApiService private readonly geminiApiService: IGeminiApiService,
		@IStatsService private readonly statsService: IStatsService
	) {
		super();
		this.registerViewsAndCommands();
	}

	private registerViewsAndCommands(): void {
		const extensionUri = this.extensionContext?.extensionUri ||
			vscode.extensions.getExtension('GitHub.copilot-chat')?.extensionUri ||
			vscode.Uri.file(path.dirname(__dirname));

		const chatProvider = this.instantiationService.createInstance(
			ArduinoChatViewProvider,
			extensionUri
		);

		// Register the WebviewViewProvider for Arduino IDE 2.x
		this._register(
			vscode.window.registerWebviewViewProvider(
				ArduinoChatViewProvider.viewType,
				chatProvider,
				{ webviewOptions: { retainContextWhenHidden: true } }
			)
		);

		this.registerTxpCommands(chatProvider);
		this._register(registerGeminiKeyCommands(this.geminiApiService, this.chatModelService, () => chatProvider.postModels()));

		// Register Arduino Copilot Commands
		this._register(
			vscode.commands.registerCommand('arduinoCopilot.openChat', async () => {
				await vscode.commands.executeCommand(`${ArduinoChatViewProvider.viewType}.focus`);
			})
		);

		this._register(
			vscode.commands.registerCommand('arduinoCopilot.compile', async () => {
				const activeSketch = this.sketchService.getActiveSketchFolder();
				const activeBoard = this.boardContextService.getActiveBoard();
				if (!activeSketch) {
					vscode.window.showWarningMessage('No active Arduino sketch folder found.');
					return;
				}

				vscode.window.withProgress({
					location: vscode.ProgressLocation.Notification,
					title: `Compiling sketch for ${activeBoard.name}...`,
					cancellable: false
				}, async () => {
					const res = await this.arduinoCliService.compile(activeSketch, activeBoard.fqbn);
					if (res.success) {
						vscode.window.showInformationMessage(`Compilation SUCCESS for ${activeBoard.name}!`);
					} else {
						vscode.window.showErrorMessage(`Compilation FAILED. Open the chat to fix it.`);
					}
				});
			})
		);

		this._register(
			vscode.commands.registerCommand('arduinoCopilot.upload', async () => {
				const activeSketch = this.sketchService.getActiveSketchFolder();
				const activeBoard = this.boardContextService.getActiveBoard();
				const port = this.boardContextService.getActivePort();
				if (!activeSketch) {
					vscode.window.showWarningMessage('No active Arduino sketch folder found.');
					return;
				}
				if (!port) {
					vscode.window.showWarningMessage('No port selected for upload.');
					return;
				}

				vscode.window.withProgress({
					location: vscode.ProgressLocation.Notification,
					title: `Uploading to ${activeBoard.name} on ${port}...`,
					cancellable: false
				}, async () => {
					const res = await this.serialSessionService.runWithPortReleased(() => this.arduinoCliService.upload(activeSketch, activeBoard.fqbn, port));
					if (res.success) {
						vscode.window.showInformationMessage('Upload SUCCESS!');
					} else {
						vscode.window.showErrorMessage(`Upload FAILED: ${res.error || 'Unknown error'}`);
					}
				});
			})
		);

		if (this.chatModelService.account) {
			this.registerAccountCommands(this.chatModelService.account);
		}
	}

	private registerAccountCommands(account: IChatAccount): void {
		for (const prefix of ['arduinoCopilot', 'copilot']) {
			this._register(vscode.commands.registerCommand(`${prefix}.signIn`, () => account.signIn()));
			this._register(vscode.commands.registerCommand(`${prefix}.signOut`, () => account.signOut()));
		}
		this._register(
			vscode.commands.registerCommand('arduinoCopilot.authStatus', async () => {
				const user = account.getUser();
				if (user) {
					vscode.window.showInformationMessage(`Signed in to GitHub Copilot as ${user}`);
				} else {
					const signInOpt = 'Sign In';
					const pick = await vscode.window.showWarningMessage('Not signed in to GitHub Copilot.', signInOpt);
					if (pick === signInOpt) {
						await account.signIn();
					}
				}
			})
		);
	}

	/**
	 * TXP course commands: lesson summaries viewer (split / main) and the weekly course context.
	 */
	private registerTxpCommands(chatProvider: ArduinoChatViewProvider): void {
		const course = this.txpCourseService;
		const summaries = this._register(new TxpSummariesPanel(
			course,
			this.extensionContext?.globalState,
			prompt => chatProvider.askAssistant(prompt),
			lesson => this.statsService.record({ event: 'summary_opened', lesson }),
			lesson => this.statsService.record({ event: 'summary_read', lesson })
		));

		const ensureEnabled = (): boolean => {
			if (!course.isEnabled()) {
				vscode.window.showInformationMessage('TXP course mode is off. Turn on "arduino.copilot.txp.enabled" in Settings.');
				return false;
			}
			return true;
		};

		this._register(vscode.commands.registerCommand(TXP_OPEN_SUMMARIES_COMMAND, async (args?: TxpOpenSummariesArgs) => {
			if (ensureEnabled()) {
				await summaries.open(args ?? {});
			}
		}));
		this._register(vscode.commands.registerCommand('txp.openSummariesSplit', async () => {
			if (ensureEnabled()) {
				await summaries.open({ mode: 'split' });
			}
		}));
		this._register(vscode.commands.registerCommand('txp.openSummariesMain', async () => {
			if (ensureEnabled()) {
				await summaries.open({ mode: 'main' });
			}
		}));
		this._register(vscode.commands.registerCommand('txp.openLesson', async () => {
			if (!ensureEnabled()) {
				return;
			}
			const lessons = await course.getLessons();
			const pick = await vscode.window.showQuickPick(
				lessons.map(l => ({ label: `שיעור ${l.n}`, description: l.title, lesson: l.n })),
				{ placeHolder: 'Which lesson summary to open?' }
			);
			if (pick) {
				await summaries.open({ lesson: pick.lesson });
			}
		}));
		this._register(vscode.commands.registerCommand('txp.refreshCourse', async () => {
			if (!ensureEnabled()) {
				return;
			}
			const snapshot = await course.refresh(true);
			if (snapshot.lastError) {
				vscode.window.showWarningMessage(`Could not update the TXP course info: ${snapshot.lastError}`);
			} else {
				const m = snapshot.meta;
				vscode.window.showInformationMessage(`TXP course info updated${m.updated ? ` (${m.updated})` : ''}${m.lessonsCovered ? `: lessons 1–${m.lessonsCovered}` : ''}.`);
			}
		}));
		this._register(vscode.commands.registerCommand('txp.askAboutSelection', async () => {
			const editor = vscode.window.activeTextEditor;
			const selection = editor?.document.getText(editor.selection).trim();
			const prompt = selection
				? `תסביר לי את הקטע הזה מהקוד שלי, במילים של הקורס:\n\`\`\`cpp\n${selection}\n\`\`\``
				: 'תסביר לי את הקוד שלי, שורה אחרי שורה, במילים של הקורס';
			await chatProvider.askAssistant(prompt);
		}));
	}
}
