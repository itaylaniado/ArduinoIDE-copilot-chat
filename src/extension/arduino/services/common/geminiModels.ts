/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure helpers for using a personal Gemini API key (no VS Code dependency, unit-testable).
 */

import type { ChatMessageParam } from './chatMessages';
import type { CopilotModelInfo } from './copilotModels';

/**
 * Gemini models are stored in the model setting with this prefix, because Copilot offers
 * models with the same ids and the two must not be confused.
 */
const GEMINI_MODEL_PREFIX = 'gemini-key:';

/** Tried in order when a key is added. All have a free tier at the time of writing. */
const PREFERRED_MODELS = ['gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.6-flash'];

/** `generateContent` models that are not general chat models. */
const NOT_CHAT = /tts|image|banana|live|audio|embedding|robotics|computer-use|transcribe|translate|omni|decision|research/;

/** Google's documented value for tool calls that did not come from Gemini and so have no signature. */
const NO_SIGNATURE = 'skip_thought_signature_validator';

export function isGeminiKeyModel(modelId: string): boolean {
	return modelId.startsWith(GEMINI_MODEL_PREFIX);
}

/** The id the Gemini API expects. */
export function toGeminiApiModel(modelId: string): string {
	return isGeminiKeyModel(modelId) ? modelId.slice(GEMINI_MODEL_PREFIX.length) : modelId;
}

/** Parse Gemini's `GET /v1beta/models` response into picker entries, preferred models first. */
export function parseGeminiModels(body: unknown): CopilotModelInfo[] {
	const list = body && typeof body === 'object' ? (body as { models?: unknown }).models : undefined;
	if (!Array.isArray(list)) {
		return [];
	}
	const models: CopilotModelInfo[] = [];
	for (const entry of list as { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown }[]) {
		const id = typeof entry?.name === 'string' ? entry.name.replace(/^models\//, '') : '';
		if (!id.startsWith('gemini-') || NOT_CHAT.test(id)) {
			continue;
		}
		if (!Array.isArray(entry.supportedGenerationMethods) || !entry.supportedGenerationMethods.includes('generateContent')) {
			continue;
		}
		models.push({
			id: GEMINI_MODEL_PREFIX + id,
			name: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : id,
			vendor: 'Your Gemini key',
			isPreview: id.includes('preview'),
		});
	}
	const rank = (m: CopilotModelInfo) => {
		const i = PREFERRED_MODELS.indexOf(toGeminiApiModel(m.id));
		return i < 0 ? PREFERRED_MODELS.length : i;
	};
	return models.sort((a, b) => rank(a) - rank(b) || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

/** Gemini rejects tool calls without a thought signature; mark the ones another model made. */
export function toGeminiMessages(messages: readonly ChatMessageParam[]): ChatMessageParam[] {
	return messages.map(m => {
		if (m.role !== 'assistant') {
			return m;
		}
		if (!m.tool_calls?.length) {
			return { role: 'assistant', content: m.content ?? '' };
		}
		const [first, ...rest] = m.tool_calls;
		if (first.extra_content) {
			return m;
		}
		return { ...m, tool_calls: [{ ...first, extra_content: { google: { thought_signature: NO_SIGNATURE } } }, ...rest] };
	});
}

/** Remove Gemini-only fields before sending a conversation to Copilot. */
export function withoutExtraContent(messages: readonly ChatMessageParam[]): ChatMessageParam[] {
	return messages.map(m => m.role === 'assistant' && m.tool_calls?.some(c => c.extra_content)
		? { ...m, tool_calls: m.tool_calls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) }
		: m);
}

/** A message a student can act on, instead of raw JSON. */
export function describeGeminiError(status: number, body: string): string {
	let detail = '';
	try {
		const parsed: unknown = JSON.parse(body);
		// The chat endpoint wraps errors in an array, the models endpoint does not.
		const error = (Array.isArray(parsed) ? parsed[0] : parsed) as { error?: { message?: unknown } } | undefined;
		detail = typeof error?.error?.message === 'string' ? error.error.message : '';
	} catch {
		// Not JSON: the status is enough
	}
	detail = detail.trim().slice(0, 300);
	if (status === 401 || (status === 400 && /api key/i.test(detail))) {
		return 'Gemini did not accept your API key. Check that you copied the whole key, then add it again from the model menu in the header.';
	}
	if (status === 403) {
		return `Your Gemini key is not allowed to do this. ${detail}`.trim();
	}
	if (status === 404) {
		return 'This Gemini model is not available for your key. Pick another model in the header.';
	}
	if (status === 429) {
		return `You reached a Gemini usage limit, or this model needs a paid key. Wait a minute, try another model, or continue tomorrow if it is the daily limit.${detail ? `\n\nGoogle says: ${detail}` : ''}`;
	}
	if (status >= 500) {
		return `Gemini is overloaded or temporarily unavailable (error ${status}). Try again in a moment, or pick another model.${detail ? `\n\nGoogle says: ${detail}` : ''}`;
	}
	return `Gemini returned an error (${status})${detail ? `: ${detail}` : '.'}`;
}
