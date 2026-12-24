/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Chats saved in the sketch folder (pure, no VS Code dependency).
 *
 * Files can come from someone else's sketch, so everything read back is checked.
 */

import type { ChatMessageParam } from '../../services/common/chatMessages';
import type { ToolCallResult } from '../../services/common/chatStreamParser';

const FORMAT_VERSION = 1;
const MAX_TITLE_CHARS = 60;
const MAX_TOOL_RESULT_CHARS = 4000;
const TOOL_STATUSES = ['running', 'done', 'error', 'skipped'] as const;

type ToolBlockStatus = typeof TOOL_STATUSES[number];

/** One part of an answer, in the order it was shown. */
export type ChatBlock =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'tool'; readonly callId: string; readonly toolName: string; readonly label: string; readonly status: ToolBlockStatus; readonly result?: string }
	| { readonly type: 'edit'; readonly filename: string; readonly added: number; readonly removed: number; readonly explanation: string };

export interface ChatTurn {
	/** Message id of the answer in the chat panel. */
	readonly id: string;
	readonly user: string;
	readonly blocks: readonly ChatBlock[];
}

export interface ChatSummary {
	readonly id: string;
	readonly title: string;
	readonly updatedAt: number;
}

export interface SavedChat extends ChatSummary {
	readonly createdAt: number;
	/** What the student sees. */
	readonly turns: readonly ChatTurn[];
	/** What the model needs to continue the conversation. */
	readonly history: readonly ChatMessageParam[];
}

/** The chat that is open now. Records what is shown, so it can be saved and shown again. */
export class ChatSession {
	readonly id: string;
	private readonly _createdAt: number;
	private readonly _turns: { readonly id: string; readonly user: string; readonly blocks: ChatBlock[] }[];

	constructor(saved?: SavedChat, now = new Date()) {
		this.id = saved?.id ?? createChatId(now);
		this._createdAt = saved?.createdAt ?? now.getTime();
		this._turns = (saved?.turns ?? []).map(t => ({ ...t, blocks: [...t.blocks] }));
	}

	get turns(): readonly ChatTurn[] {
		return this._turns;
	}

	/** The first question, or empty for a new chat. */
	get title(): string {
		const text = (this._turns[0]?.user ?? '').replace(/\s+/g, ' ').trim();
		return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1)}…` : text;
	}

	startTurn(id: string, user: string): void {
		this._turns.push({ id, user, blocks: [] });
	}

	appendText(turnId: string, text: string): void {
		const blocks = this._blocks(turnId);
		const last = blocks?.at(-1);
		if (last?.type === 'text') {
			blocks![blocks!.length - 1] = { type: 'text', text: last.text + text };
		} else {
			blocks?.push({ type: 'text', text });
		}
	}

	setTool(turnId: string, tool: Omit<Extract<ChatBlock, { type: 'tool' }>, 'type'>): void {
		const blocks = this._blocks(turnId);
		const block: ChatBlock = {
			type: 'tool',
			callId: tool.callId,
			toolName: tool.toolName,
			label: tool.label,
			status: tool.status,
			result: tool.result?.slice(0, MAX_TOOL_RESULT_CHARS),
		};
		const index = blocks?.findIndex(b => b.type === 'tool' && b.callId === tool.callId) ?? -1;
		if (index >= 0) {
			blocks![index] = block;
		} else {
			blocks?.push(block);
		}
	}

	addEdit(turnId: string, edit: Omit<Extract<ChatBlock, { type: 'edit' }>, 'type'>): void {
		this._blocks(turnId)?.push({ type: 'edit', filename: edit.filename, added: edit.added, removed: edit.removed, explanation: edit.explanation });
	}

	toSavedChat(history: readonly ChatMessageParam[], now = Date.now()): SavedChat {
		return {
			id: this.id,
			title: this.title,
			createdAt: this._createdAt,
			updatedAt: now,
			turns: this._turns,
			history: history.map(withoutContext),
		};
	}

	private _blocks(turnId: string): ChatBlock[] | undefined {
		return this._turns.find(t => t.id === turnId)?.blocks;
	}
}

/** Ids are file names, so they must never point outside the chat folder. */
export function isChatId(id: string): boolean {
	return /^chat-[\w-]+$/.test(id);
}

export function serializeChat(chat: SavedChat): string {
	return JSON.stringify({ version: FORMAT_VERSION, ...chat }, undefined, '\t') + '\n';
}

/** Returns undefined for anything that is not a chat this version can show. */
export function parseChat(id: string, text: string): SavedChat | undefined {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isObject(data) || data.version !== FORMAT_VERSION || !Array.isArray(data.turns) || !data.turns.every(isTurn) || data.turns.length === 0) {
		return undefined;
	}
	return {
		id,
		title: typeof data.title === 'string' && data.title ? data.title : id,
		createdAt: toTime(data.createdAt),
		updatedAt: toTime(data.updatedAt),
		turns: data.turns,
		// The chat can still be shown if only this part is damaged; the model then starts fresh.
		history: isHistory(data.history) ? data.history : [],
	};
}

function createChatId(now: Date): string {
	const pad = (n: number, length = 2) => String(n).padStart(length, '0');
	return `chat-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
}

/** The board and sketch files are sent again with the next question, so old copies are not saved. */
function withoutContext(message: ChatMessageParam): ChatMessageParam {
	return message.role === 'user' && message.content.startsWith('<context>')
		? { ...message, content: message.content.replace(/^<context>[\s\S]*\n<\/context>\n*/, '') }
		: message;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object';
}

function toTime(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isTurn(value: unknown): value is ChatTurn {
	return isObject(value) && typeof value.id === 'string' && typeof value.user === 'string' && Array.isArray(value.blocks) && value.blocks.every(isBlock);
}

function isBlock(value: unknown): value is ChatBlock {
	if (!isObject(value)) {
		return false;
	}
	switch (value.type) {
		case 'text':
			return typeof value.text === 'string';
		case 'tool':
			return typeof value.callId === 'string' && typeof value.toolName === 'string' && typeof value.label === 'string'
				&& TOOL_STATUSES.some(s => s === value.status) && (value.result === undefined || typeof value.result === 'string');
		case 'edit':
			return typeof value.filename === 'string' && typeof value.added === 'number' && typeof value.removed === 'number' && typeof value.explanation === 'string';
		default:
			return false;
	}
}

function isToolCall(value: unknown): value is ToolCallResult {
	return isObject(value) && typeof value.id === 'string' && value.type === 'function' && isObject(value.function)
		&& typeof value.function.name === 'string' && typeof value.function.arguments === 'string';
}

/** Servers reject a conversation where a tool call has no result, or a result has no call. */
function isHistory(value: unknown): value is ChatMessageParam[] {
	if (!Array.isArray(value)) {
		return false;
	}
	const waiting = new Set<string>();
	for (const [i, message] of value.entries()) {
		if (!isObject(message)) {
			return false;
		}
		if (message.role === 'tool') {
			if (typeof message.content !== 'string' || typeof message.tool_call_id !== 'string' || !waiting.delete(message.tool_call_id)) {
				return false;
			}
			continue;
		}
		if (waiting.size > 0 || (i === 0 && message.role !== 'user')) {
			return false;
		}
		if (message.role === 'user') {
			if (typeof message.content !== 'string') {
				return false;
			}
		} else if (message.role === 'assistant') {
			if (message.content !== null && typeof message.content !== 'string') {
				return false;
			}
			if (message.tool_calls !== undefined) {
				if (!Array.isArray(message.tool_calls) || !message.tool_calls.every(isToolCall)) {
					return false;
				}
				message.tool_calls.forEach(call => waiting.add(call.id));
			}
		} else {
			return false; // System messages always come from the extension itself
		}
	}
	return waiting.size === 0;
}
