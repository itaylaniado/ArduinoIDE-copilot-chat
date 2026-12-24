/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure parsing of streamed OpenAI-style `/chat/completions` responses, shared by every chat provider.
 */

export interface ToolCallResult {
	id: string;
	type: 'function';
	function: {
		name: string;
		arguments: string;
	};
	/** Provider data that must be sent back unchanged, e.g. Gemini's thought signature. */
	extra_content?: Record<string, unknown>;
}

export interface ChatCompletionResponse {
	content: string;
	toolCalls?: ToolCallResult[];
}

/** One `data:` chunk of the stream. */
interface ChatCompletionStreamChunk {
	readonly error?: { readonly message?: string; readonly code?: number | string };
	readonly choices?: ReadonlyArray<{
		readonly delta?: {
			readonly content?: string | null;
			readonly tool_calls?: ReadonlyArray<{
				readonly index?: number;
				readonly id?: string;
				readonly function?: { readonly name?: string; readonly arguments?: string };
				readonly extra_content?: Record<string, unknown>;
			}>;
		};
	}>;
}

export class ChatStreamParser {
	/** Streaming decoder: a Hebrew letter split across two network chunks must not be corrupted. */
	private readonly _decoder = new TextDecoder('utf-8');
	private readonly _toolCalls: ToolCallResult[] = [];
	private readonly _callByIndex = new Map<number, ToolCallResult>();
	private _buffer = '';
	private _text = '';
	private _done = false;
	private _error: string | undefined;
	private _errorStatus = 0;

	constructor(private readonly _onText: (text: string) => void) { }

	/** True once the server sent `[DONE]`. */
	get isDone(): boolean {
		return this._done;
	}

	/** Error reported inside an otherwise successful stream. */
	get error(): string | undefined {
		return this._error;
	}

	/** HTTP-like status of {@link error}, or 0 if the server gave none. */
	get errorStatus(): number {
		return this._errorStatus;
	}

	push(chunk: Uint8Array): void {
		this._buffer += this._decoder.decode(chunk, { stream: true });
		const lines = this._buffer.split('\n');
		// Keep the incomplete trailing line in the buffer
		this._buffer = lines.pop() ?? '';
		for (const line of lines) {
			this._handleLine(line);
		}
	}

	/** Flush whatever is left and return the complete response. */
	end(): ChatCompletionResponse {
		this._handleLine(this._buffer);
		this._buffer = '';
		return { content: this._text, toolCalls: this._toolCalls.length > 0 ? this._toolCalls : undefined };
	}

	private _handleLine(line: string): void {
		const trimmed = line.trim();
		if (this._done || !trimmed.startsWith('data:')) {
			return;
		}
		const data = trimmed.slice(5).trim();
		if (data === '[DONE]') {
			this._done = true;
			return;
		}
		let parsed: ChatCompletionStreamChunk;
		try {
			parsed = JSON.parse(data);
		} catch {
			return; // Malformed chunk; ignore and proceed
		}
		if (parsed.error) {
			this._error = parsed.error.message || 'Unknown error';
			this._errorStatus = Number(parsed.error.code) || 0;
			return;
		}
		const delta = parsed.choices?.[0]?.delta;
		if (delta?.content) {
			this._text += delta.content;
			this._onText(delta.content);
		}
		for (const call of delta?.tool_calls ?? []) {
			this._handleToolCall(call);
		}
	}

	private _handleToolCall(delta: NonNullable<NonNullable<NonNullable<ChatCompletionStreamChunk['choices']>[number]['delta']>['tool_calls']>[number]): void {
		// Some servers omit `index`, or repeat it for parallel calls: a new id always starts a new call.
		let call = delta.index === undefined
			? (delta.id ? this._toolCalls.find(c => c.id === delta.id) : this._toolCalls.at(-1))
			: this._callByIndex.get(delta.index);
		if (!call || (delta.id && call.id && call.id !== delta.id)) {
			call = { id: '', type: 'function', function: { name: '', arguments: '' } };
			this._toolCalls.push(call);
			if (delta.index !== undefined) {
				this._callByIndex.set(delta.index, call);
			}
		}
		if (delta.id) {
			call.id = delta.id;
		}
		call.function.name += delta.function?.name ?? '';
		call.function.arguments += delta.function?.arguments ?? '';
		if (delta.extra_content) {
			call.extra_content = { ...call.extra_content, ...delta.extra_content };
		}
	}
}
