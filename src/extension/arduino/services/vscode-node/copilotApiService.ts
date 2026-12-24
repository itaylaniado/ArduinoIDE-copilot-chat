/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as https from 'https';
import { URL } from 'url';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { GitHubDeviceFlowAuth } from '../../auth/vscode-node/githubDeviceFlowAuth';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { ChatMessageParam, ToolDefinition } from '../common/chatMessages';
import { IChatAccount, IChatModelService } from '../common/chatModelService';
import { ChatCompletionResponse } from '../common/chatStreamParser';
import { AUTO_MODEL_ID, CopilotModelInfo, FALLBACK_COPILOT_MODELS, parseChatModels, pickAutoModel, withAutoModel } from '../common/copilotModels';
import { isGeminiKeyModel, withoutExtraContent } from '../common/geminiModels';
import { requestJson, streamChatCompletion } from './chatHttp';
import { IGeminiApiService } from './geminiApiService';

interface AutoModeSession {
	readonly available_models: readonly string[];
	readonly session_token: string;
	readonly expires_at: number;
}

const EDITOR_HEADERS = {
	'User-Agent': 'GitHubCopilotChat/0.44.0',
	'Editor-Version': 'vscode/1.95.0',
	'Editor-Plugin-Version': 'copilot-chat/0.44.0',
} as const;

export type { ChatMessageParam, ToolDefinition } from '../common/chatMessages';
export type { ChatCompletionResponse, ToolCallResult } from '../common/chatStreamParser';
export { AUTO_MODEL_ID, CopilotModelInfo, FALLBACK_COPILOT_MODELS } from '../common/copilotModels';

export const EDIT_SKETCH_FILE_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'edit_sketch_file',
		description: 'Directly modify, fix, or update an Arduino sketch file (.ino, .cpp, .h) in the active project. Call this tool whenever the user asks to fix compiler errors, modify code logic, adjust settings/baud rates, or add microcontroller features.',
		parameters: {
			type: 'object',
			properties: {
				filename: {
					type: 'string',
					description: 'The sketch filename to edit (e.g. spacemouse-2025.ino, config.h).'
				},
				explanation: {
					type: 'string',
					description: 'A brief, user-friendly explanation of what changes were made.'
				},
				updatedContent: {
					type: 'string',
					description: 'The entire updated source code for the file.'
				}
			},
			required: ['filename', 'explanation', 'updatedContent']
		}
	}
};

export const SET_ACTIVE_BOARD_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'set_active_board',
		description: 'Change or set the target microcontroller board for the sketch (e.g. Arduino Uno, ESP32, Uno R4 WiFi, Raspberry Pi Pico, Arduino Nano). Use this whenever the user asks to switch board, change target hardware, or compile for a different microcontroller.',
		parameters: {
			type: 'object',
			properties: {
				board: {
					type: 'string',
					description: 'Target board name or FQBN (e.g. "esp32", "uno r4", "arduino:avr:uno", "nano", "pico").'
				}
			},
			required: ['board']
		}
	}
};

export interface CopilotTokenData {
	token: string;
	endpoints?: {
		api?: string;
		[key: string]: string | undefined;
	};
	expires_at: number;
}

export class CopilotApiService extends Disposable implements IChatModelService {
	declare _serviceBrand: undefined;

	readonly account: IChatAccount = {
		onDidChange: listener => GitHubDeviceFlowAuth.getInstance().onDidChangeSessions(() => listener()),
		getUser: () => GitHubDeviceFlowAuth.getInstance().getCurrentSession()?.account.label,
		signIn: async () => { await GitHubDeviceFlowAuth.getInstance().signIn(); },
		signOut: () => GitHubDeviceFlowAuth.getInstance().signOut(),
	};

	private _cachedTokenData: CopilotTokenData | undefined;
	private _cachedModels: { models: CopilotModelInfo[]; timestamp: number } | undefined;
	private _selectedModel: string = AUTO_MODEL_ID;
	/** Chat models from the last successful /models fetch (without Auto). */
	private _chatModels: CopilotModelInfo[] = [];
	private _autoSession: AutoModeSession | undefined;

	constructor(@IGeminiApiService private readonly _gemini?: IGeminiApiService) {
		super();
	}

	/**
	 * Resolve effective Copilot API Base URL honoring user settings, environment variables,
	 * and ephemeral token endpoints (e.g. api.business.githubcopilot.com).
	 */
	public getApiBaseUrl(tokenApiEndpoint?: string): string {
		// 1. User configuration setting
		try {
			const config = vscode.workspace.getConfiguration('arduino.copilot');
			const configuredUrl = config.get<string>('apiBaseUrl');
			if (configuredUrl && configuredUrl.trim().length > 0) {
				return configuredUrl.trim().replace(/\/+$/, '');
			}
		} catch { }

		// 2. Environment variable overrides (e.g. COPILOT_API_URL or GITHUB_COPILOT_BASE_URL)
		const envUrl = process.env.COPILOT_API_URL || process.env.GITHUB_COPILOT_BASE_URL;
		if (envUrl && envUrl.trim().length > 0) {
			return envUrl.trim().replace(/\/+$/, '');
		}

		// 3. Token endpoints API from GitHub internal auth
		if (tokenApiEndpoint && tokenApiEndpoint.trim().length > 0) {
			return tokenApiEndpoint.trim().replace(/\/+$/, '');
		}

		// 4. Default standard endpoint
		return 'https://api.individual.githubcopilot.com';
	}

	public getSelectedModel(): string {
		try {
			const config = vscode.workspace.getConfiguration('arduino.copilot');
			const model = config.get<string>('model');
			if (model && model.trim().length > 0) {
				return model.trim();
			}
		} catch { }
		return this._selectedModel || AUTO_MODEL_ID;
	}

	public async setSelectedModel(modelId: string): Promise<void> {
		this._selectedModel = modelId;
		try {
			const config = vscode.workspace.getConfiguration('arduino.copilot');
			await config.update('model', modelId, vscode.ConfigurationTarget.Global);
		} catch { }
	}

	/**
	 * Models for the picker: Copilot's, plus the ones the student's own Gemini key can use.
	 */
	public async getAvailableModels(forceRefresh = false): Promise<CopilotModelInfo[]> {
		let gemini: CopilotModelInfo[] = [];
		try {
			gemini = await this._gemini?.getModels() ?? [];
		} catch (err) {
			console.warn('[CopilotApiService] Could not fetch Gemini models:', err);
		}
		if (gemini.length > 0 && !this.getGitHubToken()) {
			return gemini;
		}
		return [...await this.getCopilotModels(forceRefresh), ...gemini];
	}

	/**
	 * Dynamically discover models available from the Copilot API endpoint (/models).
	 * Falls back gracefully to standard supported models if unavailable or offline.
	 */
	private async getCopilotModels(forceRefresh = false): Promise<CopilotModelInfo[]> {
		const now = Date.now();
		if (!forceRefresh && this._cachedModels && (now - this._cachedModels.timestamp < 10 * 60 * 1000)) {
			return this._cachedModels.models;
		}

		try {
			const tokenInfo = await this.getCopilotToken();
			const body = await requestJson('GET', new URL('/models', tokenInfo.apiEndpoint), {
				...EDITOR_HEADERS,
				'Authorization': `Bearer ${tokenInfo.token}`,
				'Accept': 'application/json',
			});
			const chatModels = parseChatModels(body);
			if (chatModels.length === 0) {
				return [...FALLBACK_COPILOT_MODELS];
			}
			this._chatModels = chatModels;
			const models = withAutoModel(chatModels);
			this._cachedModels = { models, timestamp: now };
			return models;
		} catch (err) {
			console.warn('[CopilotApiService] Could not fetch models from Copilot API, offering Auto only:', err);
			return [...FALLBACK_COPILOT_MODELS];
		}
	}

	/**
	 * Resolve "Auto" the way VS Code Copilot does: ask `/models/session` for a session token and the
	 * server's ranked models, then send requests with that token and the first usable model.
	 */
	private async resolveModel(tokenInfo: { token: string; apiEndpoint: string }, model: string): Promise<{ model: string; headers: Record<string, string> }> {
		if (this._chatModels.length === 0) {
			await this.getCopilotModels();
		}
		if (model !== AUTO_MODEL_ID) {
			// A saved model this client cannot call (not in the usable list) falls back to Auto.
			if (this._chatModels.length === 0 || this._chatModels.some(m => m.id === model)) {
				return { model, headers: {} };
			}
			console.warn(`[CopilotApiService] Model "${model}" is not usable via /chat/completions here; using Auto instead.`);
		}
		try {
			const nowSec = Date.now() / 1000;
			if (!this._autoSession || this._autoSession.expires_at - nowSec < 5 * 60) {
				const body = await requestJson('POST', new URL('/models/session', tokenInfo.apiEndpoint), {
					...EDITOR_HEADERS,
					'Authorization': `Bearer ${tokenInfo.token}`,
					'Content-Type': 'application/json',
					'X-GitHub-Api-Version': '2025-10-01',
				}, { auto_mode: { model_hints: ['auto'] } });
				const session = body as Partial<AutoModeSession> | undefined;
				if (!session || typeof session.session_token !== 'string' || !Array.isArray(session.available_models)) {
					throw new Error('Unexpected /models/session response');
				}
				this._autoSession = { available_models: session.available_models, session_token: session.session_token, expires_at: Number(session.expires_at) || nowSec + 30 * 60 };
			}
			const picked = pickAutoModel(this._autoSession.available_models, this._chatModels);
			if (picked) {
				return { model: picked, headers: { 'Copilot-Session-Token': this._autoSession.session_token } };
			}
		} catch (err) {
			console.warn('[CopilotApiService] Auto mode session unavailable, using the default chat model:', err);
		}
		const fallback = pickAutoModel([], this._chatModels);
		if (!fallback) {
			throw new Error('No chat models are available for this account. Sign in again or pick a model in the header.');
		}
		return { model: fallback, headers: {} };
	}

	/** The concrete model the last request used (useful when Auto is selected). */
	public get lastResolvedModel(): string | undefined {
		return this._lastResolvedModel;
	}
	private _lastResolvedModel: string | undefined;

	/**
	 * Retrieve a valid, ephemeral GitHub Copilot API token.
	 * Exchanges the user's stored OAuth token from ~/.config/github-copilot/apps.json
	 * or current VS Code authentication session.
	 */
	public async getCopilotToken(forceRefresh = false): Promise<{ token: string; apiEndpoint: string }> {
		const nowSec = Math.floor(Date.now() / 1000);

		if (!forceRefresh && this._cachedTokenData && nowSec < this._cachedTokenData.expires_at - 120) {
			const apiEndpoint = this.getApiBaseUrl(this._cachedTokenData.endpoints?.api);
			return { token: this._cachedTokenData.token, apiEndpoint };
		}

		// 1. Obtain GitHub OAuth token
		const oauthToken = this.getGitHubToken();
		if (!oauthToken) {
			throw new Error('Not authenticated with GitHub Copilot.');
		}

		// 2. Exchange OAuth token for Copilot API token
		const tokenData = await this.fetchCopilotInternalToken(oauthToken);
		this._cachedTokenData = tokenData;

		const apiEndpoint = this.getApiBaseUrl(tokenData.endpoints?.api);
		return { token: tokenData.token, apiEndpoint };
	}

	private getGitHubToken(): string | undefined {
		const auth = GitHubDeviceFlowAuth.getInstance();
		return auth.getCurrentSession()?.accessToken || auth.readSavedToken()?.token;
	}

	/**
	 * Stream chat completions from the official Copilot chat API.
	 */
	public async streamChat(
		messages: ChatMessageParam[],
		onChunk: (chunk: string) => void,
		model?: string
	): Promise<string> {
		const effectiveModel = model || this.getSelectedModel();
		const res = await this.streamChatWithTools(messages, onChunk, undefined, effectiveModel);
		return res.content;
	}

	/**
	 * Stream chat completions with OpenAI-compatible tool definitions (e.g. edit_sketch_file).
	 */
	public async streamChatWithTools(
		messages: readonly ChatMessageParam[],
		onChunk: (chunk: string) => void,
		tools?: readonly ToolDefinition[],
		model?: string,
		token?: CancellationToken
	): Promise<ChatCompletionResponse> {
		const effectiveModel = model || this.getSelectedModel();
		const geminiModel = await this.resolveGeminiModel(effectiveModel);
		if (this._gemini && geminiModel) {
			this._lastResolvedModel = geminiModel;
			return this._gemini.streamChat(messages, onChunk, tools, geminiModel, token);
		}

		let tokenInfo = await this.getCopilotToken();
		let resolved = await this.resolveModel(tokenInfo, effectiveModel);
		this._lastResolvedModel = resolved.model;

		try {
			return await this.executeStreamChat(tokenInfo, messages, onChunk, tools, resolved.model, token, resolved.headers);
		} catch (error: unknown) {
			// If 401 Unauthorized, refresh token (and Auto session) and retry once
			const message = error instanceof Error ? error.message : undefined;
			if (message && message.includes('HTTP 401')) {
				console.warn('[CopilotApiService] Token expired or rejected (401). Refreshing token and retrying...');
				tokenInfo = await this.getCopilotToken(true);
				this._autoSession = undefined;
				resolved = await this.resolveModel(tokenInfo, effectiveModel);
				this._lastResolvedModel = resolved.model;
				return await this.executeStreamChat(tokenInfo, messages, onChunk, tools, resolved.model, token, resolved.headers);
			}
			throw error;
		}
	}

	/** The Gemini model to use, or undefined when the request goes to Copilot. */
	private async resolveGeminiModel(model: string): Promise<string | undefined> {
		if (isGeminiKeyModel(model)) {
			return model;
		}
		// A student with only a Gemini key has no Copilot to fall back to.
		if (this._gemini && !this.getGitHubToken() && await this._gemini.hasKey()) {
			return (await this._gemini.getModels())[0]?.id;
		}
		return undefined;
	}

	private executeStreamChat(
		tokenInfo: { token: string; apiEndpoint: string },
		messages: readonly ChatMessageParam[],
		onChunk: (chunk: string) => void,
		tools: readonly ToolDefinition[] | undefined,
		model: string,
		cancellationToken?: CancellationToken,
		extraHeaders: Record<string, string> = {}
	): Promise<ChatCompletionResponse> {
		return streamChatCompletion({
			url: new URL('/chat/completions', tokenInfo.apiEndpoint),
			headers: {
				...EDITOR_HEADERS,
				'Authorization': `Bearer ${tokenInfo.token}`,
				'Openai-Organization': 'github-copilot',
				'Openai-Intent': 'conversation-panel',
				...extraHeaders
			},
			model,
			messages: withoutExtraContent(messages),
			tools,
			onText: onChunk,
			token: cancellationToken,
			service: 'Copilot API',
			describeError: (status, body) => `Copilot API responded with HTTP ${status}: ${body}`,
		});
	}

	private fetchCopilotInternalToken(oauthToken: string): Promise<CopilotTokenData> {
		return new Promise((resolve, reject) => {
			let tokenUrl = 'https://api.github.com/copilot_internal/v2/token';
			try {
				const config = vscode.workspace.getConfiguration('arduino.copilot');
				const enterpriseHost = config.get<string>('enterpriseUrl');
				if (enterpriseHost && enterpriseHost.trim().length > 0) {
					tokenUrl = `${enterpriseHost.trim().replace(/\/+$/, '')}/api/v3/copilot_internal/v2/token`;
				}
			} catch { }

			const parsedUrl = new URL(tokenUrl);
			const req = https.get({
				hostname: parsedUrl.hostname,
				port: parsedUrl.port || 443,
				path: parsedUrl.pathname,
				headers: {
					'Authorization': `token ${oauthToken}`,
					'User-Agent': 'GitHubCopilotChat/0.44.0',
					'Accept': 'application/json'
				}
			}, (res) => {
				let body = '';
				res.on('data', c => body += c);
				res.on('end', () => {
					if (res.statusCode !== 200) {
						return reject(new Error(`Failed to exchange token with GitHub (HTTP ${res.statusCode}): ${body}`));
					}
					try {
						const json = JSON.parse(body) as CopilotTokenData;
						resolve(json);
					} catch (e: unknown) {
						reject(new Error(`Malformed response from GitHub token endpoint: ${e instanceof Error ? e.message : String(e)}`));
					}
				});
			});

			req.on('error', (err) => {
				reject(new Error(`Network error connecting to GitHub: ${err.message}`));
			});
		});
	}
}
