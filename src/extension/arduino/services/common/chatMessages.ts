/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ToolCallResult } from './chatStreamParser';

/**
 * OpenAI-compatible chat message. Assistant messages may carry tool calls,
 * and tool messages carry the result for a specific tool call id.
 */
export type ChatMessageParam =
	| { readonly role: 'system' | 'user'; readonly content: string }
	| { readonly role: 'assistant'; readonly content: string | null; readonly tool_calls?: readonly ToolCallResult[] }
	| { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string };

export interface ToolDefinition {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}
