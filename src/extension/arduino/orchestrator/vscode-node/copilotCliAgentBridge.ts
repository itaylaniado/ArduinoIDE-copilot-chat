/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { CancellationTokenSource } from '../../../../util/vs/base/common/cancellation';
import { isCancellationError } from '../../../../util/vs/base/common/errors';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { AgentTool, createAgentTools, FileEditEvent, ToolArgs } from '../../agent/vscode-node/agentTools';
import { buildSystemPrompt, buildTurnContext, trimHistory } from '../../agent/vscode-node/agentContext';
import { truncateMiddle } from '../../agent/common/textEdits';
import { ChatMessageParam } from '../../services/common/chatMessages';
import { IChatModelService } from '../../services/common/chatModelService';
import { ToolCallResult } from '../../services/common/chatStreamParser';
import { IArduinoCliService } from '../../services/vscode-node/arduinoCliService';
import { IBoardContextService } from '../../services/vscode-node/boardContextService';
import { ISerialSessionService } from '../../services/vscode-node/serialSessionService';
import { ISerialTelemetryService } from '../../services/vscode-node/serialTelemetryService';
import { ISketchService } from '../../services/vscode-node/sketchService';
import { ISkillsService } from '../../services/vscode-node/skillsService';
import { ArduinoCircuitDiagramTool } from '../../tools/vscode-node/arduinoCircuitDiagramTool';
import { REQUEST_KIND_PROMPT, RequestKindFilter } from '../../stats/common/requestKind';
import { IStatsService } from '../../stats/vscode-node/statsService';
import { ITxpCourseService } from '../../txp/vscode-node/txpCourseService';
import { buildTxpSystemPrompt, createTxpAgentTools, TXP_TOOLS } from '../../txp/vscode-node/txpAssistant';

export type ToolStatus = 'running' | 'done' | 'error' | 'skipped';

export interface ToolStatusEvent {
	readonly messageId: string;
	readonly callId: string;
	readonly toolName: string;
	readonly label: string;
	readonly status: ToolStatus;
	readonly result?: string;
}

export interface FileEditNotification extends FileEditEvent {
	readonly messageId: string;
}

export interface ConfirmationRequest {
	readonly messageId: string;
	readonly confirmationId: string;
	readonly message: string;
}

export type ConfirmationDecision = 'allow' | 'allowSession' | 'skip';

const MAX_AGENT_STEPS = 25;
const MAX_TOOL_RESULT_CHARS = 6000;

interface SlashCommand {
	readonly description: string;
	/** Either run directly (no model call) or expand into an agent prompt. */
	readonly run?: (arg: string, messageId: string) => Promise<string>;
	readonly prompt?: (arg: string) => string;
}

/**
 * Arduino agent: slash commands for direct actions, and a tool-calling loop for everything else.
 */
export class CopilotCliAgentBridge extends Disposable {
	private readonly _onDidReceiveChunk = this._register(new Emitter<{ messageId: string; chunk: string }>());
	readonly onDidReceiveChunk: Event<{ messageId: string; chunk: string }> = this._onDidReceiveChunk.event;

	private readonly _onDidUpdateToolStatus = this._register(new Emitter<ToolStatusEvent>());
	readonly onDidUpdateToolStatus: Event<ToolStatusEvent> = this._onDidUpdateToolStatus.event;

	private readonly _onDidEditFile = this._register(new Emitter<FileEditNotification>());
	readonly onDidEditFile: Event<FileEditNotification> = this._onDidEditFile.event;

	private readonly _onDidRequestConfirmation = this._register(new Emitter<ConfirmationRequest>());
	readonly onDidRequestConfirmation: Event<ConfirmationRequest> = this._onDidRequestConfirmation.event;

	private readonly _onDidFinishTurn = this._register(new Emitter<{ messageId: string }>());
	readonly onDidFinishTurn: Event<{ messageId: string }> = this._onDidFinishTurn.event;

	private readonly _tools: ReadonlyMap<string, AgentTool>;
	private readonly _slashCommands: ReadonlyMap<string, SlashCommand>;
	private _history: ChatMessageParam[] = [];
	private readonly _sentFileHashes = new Map<string, string>();
	private readonly _sessionAllowed = new Set<string>();
	private readonly _pendingConfirmations = new Map<string, (decision: ConfirmationDecision) => void>();
	private _cts: CancellationTokenSource | undefined;
	private _confirmationCounter = 0;
	private _hasEdited = false;

	constructor(
		arduinoCliService: IArduinoCliService,
		private readonly boardContextService: IBoardContextService,
		private readonly sketchService: ISketchService,
		serialTelemetryService: ISerialTelemetryService,
		private readonly serialSessionService: ISerialSessionService,
		private readonly chatModelService: IChatModelService,
		private readonly skillsService: ISkillsService,
		private readonly txpCourseService?: ITxpCourseService,
		private readonly statsService?: IStatsService
	) {
		super();
		const tools = createAgentTools({
			cli: arduinoCliService,
			board: boardContextService,
			sketch: sketchService,
			serial: serialSessionService,
			telemetry: serialTelemetryService,
			skills: skillsService,
		});
		if (txpCourseService) {
			for (const tool of createTxpAgentTools(txpCourseService, statsService)) {
				tools.set(tool.definition.function.name, tool);
			}
		}
		this._tools = tools;
		this._slashCommands = this._createSlashCommands();
		this._register({ dispose: () => this.cancel() });
	}

	get isBusy(): boolean {
		return this._cts !== undefined;
	}

	getSlashCommands(): { name: string; description: string }[] {
		return [...this._slashCommands].map(([name, c]) => ({ name, description: c.description }));
	}

	cancel(): void {
		this._cts?.cancel();
		for (const resolve of this._pendingConfirmations.values()) {
			resolve('skip');
		}
		this._pendingConfirmations.clear();
	}

	resolveConfirmation(confirmationId: string, decision: ConfirmationDecision): void {
		const resolve = this._pendingConfirmations.get(confirmationId);
		if (resolve) {
			this._pendingConfirmations.delete(confirmationId);
			resolve(decision);
		}
	}

	/** The conversation as the model sees it. */
	get history(): readonly ChatMessageParam[] {
		return this._history;
	}

	clearHistory(): void {
		this.restoreHistory([]);
	}

	/** Continue a saved conversation, or start a new one. The sketch files are sent again with the next question. */
	restoreHistory(history: readonly ChatMessageParam[]): void {
		this._history = [...history];
		this._sentFileHashes.clear();
		this._sessionAllowed.clear();
	}

	async sendMessage(text: string, messageId: string): Promise<void> {
		if (this._cts) {
			this._stream(messageId, '⚠️ Still working on the previous request. Press Stop first.');
			this._onDidFinishTurn.fire({ messageId });
			return;
		}
		const cts = new CancellationTokenSource();
		this._cts = cts;
		try {
			const trimmed = text.trim();
			const slash = trimmed.match(/^\/(\w+)\s*([\s\S]*)$/);
			const command = slash ? this._slashCommands.get(slash[1].toLowerCase()) : undefined;
			if (slash && !command) {
				this._stream(messageId, `Unknown command \`/${slash[1]}\`. Type \`/help\` for the list.`);
			} else if (command?.run) {
				const output = await command.run(slash![2].trim(), messageId);
				this._stream(messageId, output);
				if (slash![1].toLowerCase() !== 'clear' && slash![1].toLowerCase() !== 'help') {
					// Record so the model knows what happened, without a model call.
					this._history.push({ role: 'user', content: trimmed }, { role: 'assistant', content: truncateMiddle(output, 1500) });
				}
			} else {
				const prompt = command?.prompt ? command.prompt(slash![2].trim()) : trimmed;
				await this._runAgent(prompt, messageId, cts);
			}
		} catch (err) {
			if (!isCancellationError(err)) {
				this._stream(messageId, `\n\n⚠️ ${this._describeChatError(err)}`);
			}
		} finally {
			if (cts.token.isCancellationRequested) {
				this._stream(messageId, '\n\n_Stopped._');
			}
			cts.dispose();
			this._cts = undefined;
			this._onDidFinishTurn.fire({ messageId });
		}
	}

	private async _runAgent(prompt: string, messageId: string, cts: CancellationTokenSource): Promise<void> {
		const token = cts.token;

		const trimmedHistory = trimHistory(this._history);
		if (trimmedHistory.length !== this._history.length || trimmedHistory.some((m, i) => m !== this._history[i])) {
			// Older file contents may have been dropped from the transcript: re-send files next time.
			this._sentFileHashes.clear();
		}
		this._history = trimmedHistory;

		const context = await this._buildTurnContext();
		this._history.push({ role: 'user', content: `${context}\n\n${prompt}` });

		const skills = (await this.skillsService.getSkills()).filter(s => s.enabled);
		// TXP course mode: the course prompt goes first (it overrides the generic guidelines) and the course tools are offered.
		const txpEnabled = !!this.txpCourseService?.isEnabled();
		const txpPrompt = this.txpCourseService ? await buildTxpSystemPrompt(this.txpCourseService) : undefined;
		const isCounting = txpEnabled && (this.statsService?.state === 'on' || this.statsService?.state === 'notice');
		const system: ChatMessageParam = { role: 'system', content: `${txpPrompt ?? ''}${isCounting ? REQUEST_KIND_PROMPT : ''}${buildSystemPrompt(skills)}` };
		const txpToolNames = new Set(TXP_TOOLS.map(t => t.function.name));
		const toolDefinitions = [...this._tools.values()].map(t => t.definition).filter(d => txpEnabled || !txpToolNames.has(d.function.name));
		const model = this.chatModelService.getSelectedModel();
		// Also without counting: earlier answers in the conversation may lead the model to add a mark
		const kindFilter = new RequestKindFilter();
		this._hasEdited = false;

		for (let step = 0; step < MAX_AGENT_STEPS; step++) {
			if (token.isCancellationRequested) {
				return;
			}
			let streamedText = false;
			const response = await this.chatModelService.streamChatWithTools(
				[system, ...this._history],
				chunk => {
					const text = kindFilter.push(chunk);
					if (text) {
						streamedText = true;
						this._stream(messageId, text);
					}
				},
				toolDefinitions,
				model,
				token
			);

			const rest = kindFilter.end();
			if (rest) {
				this._stream(messageId, rest);
			}

			const toolCalls: ToolCallResult[] = (response.toolCalls ?? []).map((call, i) => ({
				...call,
				id: call.id || `call_${Date.now()}_${i}`,
			}));
			this._history.push({ role: 'assistant', content: response.content || null, tool_calls: toolCalls.length > 0 ? toolCalls : undefined });

			if (toolCalls.length === 0) {
				if (isCounting) {
					this.statsService?.record({ event: 'request', kind: kindFilter.kind ?? (this._hasEdited ? 'code_edit' : 'other') });
				}
				return;
			}
			if (streamedText) {
				this._stream(messageId, '\n\n');
			}

			const pending = [...toolCalls];
			try {
				while (pending.length > 0 && !token.isCancellationRequested) {
					const call = pending.shift()!;
					const result = await this._invokeTool(call, messageId, cts);
					this._history.push({ role: 'tool', tool_call_id: call.id, content: truncateMiddle(result, MAX_TOOL_RESULT_CHARS) });
				}
			} finally {
				// Every tool call needs a result, or the next request is rejected.
				for (const call of pending) {
					this._history.push({ role: 'tool', tool_call_id: call.id, content: 'Cancelled by user.' });
				}
			}
		}
		this._stream(messageId, `\n\n_Stopped after ${MAX_AGENT_STEPS} steps. Say "continue" to keep going._`);
	}

	private async _invokeTool(call: ToolCallResult, messageId: string, cts: CancellationTokenSource): Promise<string> {
		const tool = this._tools.get(call.function.name);
		if (!tool) {
			return `Unknown tool "${call.function.name}".`;
		}
		let args: ToolArgs;
		try {
			const parsed: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
			args = parsed && typeof parsed === 'object' ? parsed as ToolArgs : {};
		} catch {
			return 'Invalid JSON arguments. Retry with valid JSON.';
		}

		const label = tool.label(args);
		const base = { messageId, callId: call.id, toolName: call.function.name, label };
		this._onDidUpdateToolStatus.fire({ ...base, status: 'running' });

		const confirmation = tool.confirmation?.(args);
		if (confirmation && !this._sessionAllowed.has(confirmation.key)) {
			const decision = await this._requestConfirmation(messageId, confirmation.message);
			if (decision === 'allowSession') {
				this._sessionAllowed.add(confirmation.key);
			}
			if (decision === 'skip' || cts.token.isCancellationRequested) {
				this._onDidUpdateToolStatus.fire({ ...base, status: 'skipped', result: 'Skipped' });
				return 'The user declined this action. Do not retry it unless asked; continue or explain.';
			}
		}

		try {
			const result = await tool.invoke(args, {
				token: cts.token,
				onFileEdited: edit => {
					this._hasEdited = true;
					this._onDidEditFile.fire({ messageId, ...edit });
				},
			});
			this._onDidUpdateToolStatus.fire({ ...base, status: 'done', result });
			return result;
		} catch (err) {
			const message = describeError(err);
			this._onDidUpdateToolStatus.fire({ ...base, status: 'error', result: message });
			return `Error: ${message}`;
		}
	}

	private _requestConfirmation(messageId: string, message: string): Promise<ConfirmationDecision> {
		const confirmationId = `confirm_${++this._confirmationCounter}`;
		return new Promise(resolve => {
			this._pendingConfirmations.set(confirmationId, resolve);
			this._onDidRequestConfirmation.fire({ messageId, confirmationId, message });
		});
	}

	private async _buildTurnContext(): Promise<string> {
		const board = this.boardContextService.getActiveBoard();
		const serial = this.serialSessionService.state;
		const tabs = await this.sketchService.getSketchTabs();
		const editor = vscode.window.activeTextEditor;
		const activeFile = editor ? path.basename(editor.document.uri.fsPath) : undefined;
		// Prefer unsaved editor text over disk content.
		const files = tabs.map(t => {
			const open = vscode.workspace.textDocuments.find(d => d.uri.fsPath === t.uri.fsPath);
			return { name: t.name, content: open ? open.getText() : t.content };
		});
		const { text, inlined } = buildTurnContext({
			boardLine: `${board.name} (${board.fqbn}) ${board.architecture} ${board.voltage}V, flash ${Math.round(board.flashBytes / 1024)}KB, SRAM ${Math.round(board.sramBytes / 1024)}KB`,
			port: this.boardContextService.getActivePort(),
			serialLine: serial.connected ? `open @${serial.baudRate} (lastSeq=${this.serialSessionService.buffer.lastSeq})` : 'closed',
			sketchFolder: this.sketchService.getActiveSketchFolder(),
			activeFile,
			files,
		}, this._sentFileHashes);
		for (const [name, hash] of inlined) {
			this._sentFileHashes.set(name, hash);
		}
		return text;
	}

	private _describeChatError(err: unknown): string {
		const message = describeError(err);
		if (this.chatModelService.account && /Not authenticated|HTTP 401|HTTP 403/.test(message)) {
			return `${message}\n\nSign in with the account button in the header, and check that your GitHub account has Copilot access. You can also use your own Gemini API key instead: add it from the model menu.`;
		}
		return message;
	}

	private _stream(messageId: string, chunk: string): void {
		this._onDidReceiveChunk.fire({ messageId, chunk });
	}

	/**
	 * Run a tool directly for a slash command, showing it in the chat like an agent tool call.
	 */
	private async _runToolDirect(name: string, args: ToolArgs, messageId: string): Promise<string> {
		const tool = this._tools.get(name)!;
		const base = { messageId, callId: `direct_${Date.now()}`, toolName: name, label: tool.label(args) };
		this._onDidUpdateToolStatus.fire({ ...base, status: 'running' });
		try {
			const result = await tool.invoke(args, {
				token: this._cts!.token,
				onFileEdited: edit => this._onDidEditFile.fire({ messageId, ...edit }),
			});
			this._onDidUpdateToolStatus.fire({ ...base, status: 'done', result });
			return result;
		} catch (err) {
			const message = describeError(err);
			this._onDidUpdateToolStatus.fire({ ...base, status: 'error', result: message });
			return `⚠️ ${message}`;
		}
	}

	private _createSlashCommands(): Map<string, SlashCommand> {
		const circuitTool = new ArduinoCircuitDiagramTool(this.boardContextService);
		const commands = new Map<string, SlashCommand>();

		commands.set('compile', {
			description: 'Compile the sketch for the active board',
			run: async (_arg, id) => codeBlock(await this._runToolDirect('compile', {}, id)),
		});
		commands.set('upload', {
			description: 'Compile and upload to the board',
			run: async (_arg, id) => codeBlock(await this._runToolDirect('upload', {}, id)),
		});
		commands.set('fix', {
			description: 'Compile and fix errors until it builds',
			prompt: arg => `Compile the sketch and fix every error with minimal edits, recompiling until it builds.${arg ? ` Note: ${arg}` : ''}`,
		});
		commands.set('test', {
			description: 'Test the sketch on the board over serial',
			prompt: arg => `Test this on the real board: ${arg || 'verify the sketch behaves as intended'}. Load the serial-test-harness skill, add a minimal serial command harness if needed, upload, then use serial_exchange to run the checks and report pass/fail per check with measured values.`,
		});
		commands.set('calibrate', {
			description: 'Calibrate a sensor/actuator over serial',
			prompt: arg => `Calibrate ${arg || 'the sensor in this sketch'} on the real board. Load the serial-test-harness skill first. Use serial_capture_stats for measurements, ask me to set up each reference condition, compute the calibration constants, write them into the sketch, re-upload and verify. Report before/after error.`,
		});
		commands.set('serial', {
			description: 'Open serial (/serial 9600) or close it (/serial off)',
			run: async (arg, id) => {
				if (/^(off|close|stop)$/i.test(arg)) {
					return this._runToolDirect('serial_disconnect', {}, id);
				}
				const baud = parseInt(arg, 10);
				return this._runToolDirect('serial_connect', Number.isFinite(baud) ? { baudRate: baud } : {}, id);
			},
		});
		commands.set('pinout', {
			description: 'Show board pinout, or check a pin: /pinout 9 pwm',
			run: async (arg, id) => {
				const [pin, capability] = arg.split(/\s+/).filter(Boolean);
				return codeBlock(await this._runToolDirect('board_info', pin ? { pin, capability: capability?.toLowerCase() ?? 'pwm' } : {}, id));
			},
		});
		commands.set('board', {
			description: 'Set the target board: /board esp32',
			run: async (arg, id) => arg ? this._runToolDirect('set_board', { board: arg }, id) : `Active board: ${this.boardContextService.getActiveBoard().name}. Usage: \`/board <name or FQBN>\``,
		});
		commands.set('wire', {
			description: 'Wiring guide for a component: /wire DHT22',
			run: async arg => {
				const res = await circuitTool.execute({ componentName: arg || 'LED' });
				let out = `### Wiring: ${res.component}\n\n| Component pin | Connect to | Notes |\n| :--- | :--- | :--- |\n`;
				out += res.wiringTable.map(w => `| **${w.componentPin}** | \`${w.targetPin}\` | ${w.description} |`).join('\n');
				if (res.asciiDiagram) {
					out += `\n\n\`\`\`\n${res.asciiDiagram}\n\`\`\``;
				}
				if (res.safetyNotes.length > 0) {
					out += `\n\n${res.safetyNotes.map(n => `- ⚠️ ${n}`).join('\n')}`;
				}
				return out;
			},
		});
		commands.set('skills', {
			description: 'List agent skills',
			run: async () => {
				const skills = await this.skillsService.getSkills();
				return skills.map(s => `- ${s.enabled ? '✅' : '⚪'} **${s.name}** (\`${s.id}\`) — ${s.description}`).join('\n');
			},
		});
		commands.set('clear', {
			description: 'Start a new conversation',
			run: async () => {
				this.clearHistory();
				return 'Conversation cleared.';
			},
		});
		commands.set('help', {
			description: 'List commands',
			run: async () => [...commands].map(([name, c]) => `- \`/${name}\` — ${c.description}`).join('\n'),
		});
		return commands;
	}
}

function codeBlock(text: string): string {
	return text.includes('\n') ? `\`\`\`\n${text}\n\`\`\`` : text;
}

function describeError(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
