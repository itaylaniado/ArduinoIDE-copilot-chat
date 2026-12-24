/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServiceIdentifier } from '../../../../util/common/services';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { Emitter, Event } from '../../../../util/vs/base/common/event';
import { timeout } from '../../../../util/vs/base/common/async';
import { Disposable } from '../../../../util/vs/base/common/lifecycle';
import { IVSCodeExtensionContext } from '../../../../platform/extContext/common/extensionContext';
import { ChatMessageParam, ToolDefinition } from '../common/chatMessages';
import { ChatCompletionResponse } from '../common/chatStreamParser';
import { CopilotModelInfo } from '../common/copilotModels';
import { describeGeminiError, parseGeminiModels, toGeminiApiModel, toGeminiMessages } from '../common/geminiModels';
import { ChatRequestError, requestJson, streamChatCompletion } from './chatHttp';

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/';
const SECRET_KEY = 'arduinoCopilot.geminiApiKey';
const MODELS_TTL_MS = 10 * 60 * 1000;

/** Chat through the Gemini API with the student's own key. */
export interface IGeminiApiService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeKey: Event<void>;
	hasKey(): Promise<boolean>;
	/** Check the key with Google and store it. Returns the models it can use; throws if it is rejected. */
	setKey(key: string): Promise<CopilotModelInfo[]>;
	removeKey(): Promise<void>;
	/** Models for the picker; empty without a key. */
	getModels(): Promise<CopilotModelInfo[]>;
	streamChat(
		messages: readonly ChatMessageParam[],
		onText: (text: string) => void,
		tools: readonly ToolDefinition[] | undefined,
		model: string,
		token?: CancellationToken
	): Promise<ChatCompletionResponse>;
}

export const IGeminiApiService = createServiceIdentifier<IGeminiApiService>('IGeminiApiService');

export class GeminiApiService extends Disposable implements IGeminiApiService {
	declare _serviceBrand: undefined;

	private readonly _onDidChangeKey = this._register(new Emitter<void>());
	readonly onDidChangeKey = this._onDidChangeKey.event;

	/** Waits before asking again when Google's servers are overloaded. */
	protected readonly _retryDelaysMs: readonly number[] = [1000, 3000, 6000];

	private _models: { readonly key: string; readonly list: CopilotModelInfo[]; readonly fetchedAt: number } | undefined;

	constructor(@IVSCodeExtensionContext private readonly _extensionContext: IVSCodeExtensionContext) {
		super();
	}

	async hasKey(): Promise<boolean> {
		return !!await this._getKey();
	}

	async setKey(key: string): Promise<CopilotModelInfo[]> {
		const trimmed = key.trim();
		const list = await this._fetchModels(trimmed);
		if (list.length === 0) {
			throw new Error('This key works, but it has no Gemini chat models available.');
		}
		await this._extensionContext.secrets.store(SECRET_KEY, trimmed);
		this._onDidChangeKey.fire();
		return list;
	}

	async removeKey(): Promise<void> {
		await this._extensionContext.secrets.delete(SECRET_KEY);
		this._models = undefined;
		this._onDidChangeKey.fire();
	}

	async getModels(): Promise<CopilotModelInfo[]> {
		const key = await this._getKey();
		if (!key) {
			return [];
		}
		if (this._models?.key === key && Date.now() - this._models.fetchedAt < MODELS_TTL_MS) {
			return this._models.list;
		}
		return this._fetchModels(key);
	}

	async streamChat(
		messages: readonly ChatMessageParam[],
		onText: (text: string) => void,
		tools: readonly ToolDefinition[] | undefined,
		model: string,
		token?: CancellationToken
	): Promise<ChatCompletionResponse> {
		const key = await this._getKey();
		if (!key) {
			throw new Error('No Gemini API key is saved. Open the model menu in the header to add one.');
		}
		let hasText = false;
		const send = () => streamChatCompletion({
			url: new URL('openai/chat/completions', GEMINI_API),
			headers: { 'Authorization': `Bearer ${key}` },
			model: toGeminiApiModel(model),
			messages: toGeminiMessages(messages),
			tools,
			onText: text => {
				hasText = true;
				onText(text);
			},
			token,
			service: 'Gemini',
			describeError: describeGeminiError,
		});
		let response: ChatCompletionResponse | undefined;
		for (let attempt = 0; !response; attempt++) {
			try {
				response = await send();
			} catch (err) {
				// Asking again after part of the answer was shown would repeat it.
				const canRetry = err instanceof ChatRequestError && err.status >= 500 && !hasText && attempt < this._retryDelaysMs.length;
				if (!canRetry) {
					throw err;
				}
				const delay = this._retryDelaysMs[attempt] * (1 + Math.random() * 0.3);
				await (token ? timeout(delay, token) : timeout(delay));
			}
		}
		if (!response.content && !response.toolCalls) {
			throw new Error('Gemini returned an empty answer. Try rephrasing, or pick another model.');
		}
		return response;
	}

	private async _getKey(): Promise<string | undefined> {
		return this._extensionContext.secrets.get(SECRET_KEY);
	}

	private async _fetchModels(key: string): Promise<CopilotModelInfo[]> {
		// The key goes in a header, never in the URL.
		const body = await requestJson('GET', new URL('models?pageSize=1000', GEMINI_API), { 'x-goog-api-key': key }, undefined, describeGeminiError);
		const list = parseGeminiModels(body);
		this._models = { key, list, fetchedAt: Date.now() };
		return list;
	}
}
