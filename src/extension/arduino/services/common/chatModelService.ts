/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServiceIdentifier } from '../../../../util/common/services';
import type { CancellationToken } from '../../../../util/vs/base/common/cancellation';
import type { IDisposable } from '../../../../util/vs/base/common/lifecycle';
import type { ChatMessageParam, ToolDefinition } from './chatMessages';
import type { ChatCompletionResponse } from './chatStreamParser';
import type { CopilotModelInfo } from './copilotModels';

/** Sign-in for services that use an account rather than an API key. */
export interface IChatAccount {
	onDidChange(listener: () => void): IDisposable;
	/** Name of the signed-in user, or undefined when signed out. */
	getUser(): string | undefined;
	signIn(): Promise<void>;
	signOut(): Promise<void>;
}

/**
 * The chat models behind the assistant. The full extension offers Copilot plus Gemini; the student
 * package offers Gemini only and must not import the Copilot implementation.
 */
export interface IChatModelService {
	readonly _serviceBrand: undefined;
	/** Undefined when chat needs no account; the UI then has no sign-in. */
	readonly account?: IChatAccount;
	/** The concrete model the last request used (differs from the selection when Auto is selected). */
	readonly lastResolvedModel?: string;
	getAvailableModels(forceRefresh?: boolean): Promise<CopilotModelInfo[]>;
	getSelectedModel(): string;
	setSelectedModel(modelId: string): Promise<void>;
	streamChatWithTools(
		messages: readonly ChatMessageParam[],
		onChunk: (chunk: string) => void,
		tools?: readonly ToolDefinition[],
		model?: string,
		token?: CancellationToken
	): Promise<ChatCompletionResponse>;
}

export const IChatModelService = createServiceIdentifier<IChatModelService>('IChatModelService');
