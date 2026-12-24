/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import { ChatMessageParam, ToolDefinition } from '../common/chatMessages';
import { IChatModelService } from '../common/chatModelService';
import { ChatCompletionResponse } from '../common/chatStreamParser';
import { AUTO_MODEL_ID, CopilotModelInfo } from '../common/copilotModels';
import { isGeminiKeyModel } from '../common/geminiModels';
import { IGeminiApiService } from './geminiApiService';

/** Chat with the student's own Gemini key only: no Copilot models and no sign-in. */
export class GeminiChatModelService implements IChatModelService {
	declare _serviceBrand: undefined;

	private _selected: string | undefined;
	/** Used until the student picks a model. */
	private _default: string | undefined;
	private _lastResolvedModel: string | undefined;

	constructor(@IGeminiApiService private readonly _gemini: IGeminiApiService) { }

	get lastResolvedModel(): string | undefined {
		return this._lastResolvedModel;
	}

	async getAvailableModels(): Promise<CopilotModelInfo[]> {
		try {
			const models = await this._gemini.getModels();
			this._default = models[0]?.id;
			return models;
		} catch (err) {
			console.warn('[GeminiChatModelService] Could not fetch Gemini models:', err);
			return [];
		}
	}

	getSelectedModel(): string {
		// The setting may hold a Copilot model from the full extension; that cannot be used here.
		const saved = vscode.workspace.getConfiguration('arduino.copilot').get<string>('model')?.trim();
		return [saved, this._selected].find(m => m && isGeminiKeyModel(m)) ?? this._default ?? AUTO_MODEL_ID;
	}

	async setSelectedModel(modelId: string): Promise<void> {
		this._selected = modelId;
		await vscode.workspace.getConfiguration('arduino.copilot').update('model', modelId, vscode.ConfigurationTarget.Global);
	}

	async streamChatWithTools(
		messages: readonly ChatMessageParam[],
		onChunk: (chunk: string) => void,
		tools?: readonly ToolDefinition[],
		model: string = this.getSelectedModel(),
		token?: CancellationToken
	): Promise<ChatCompletionResponse> {
		if (!isGeminiKeyModel(model) && await this._gemini.hasKey()) {
			model = (await this._gemini.getModels())[0]?.id ?? model;
		}
		this._lastResolvedModel = model;
		return this._gemini.streamChat(messages, onChunk, tools, model, token);
	}
}
