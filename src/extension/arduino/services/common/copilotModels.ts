/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Pure helpers for the Copilot model list (no VS Code dependency, unit-testable).
 */

export const AUTO_MODEL_ID = 'auto';

/** The only API this client implements. */
const CHAT_COMPLETIONS_ENDPOINT = '/chat/completions';

export interface CopilotModelInfo {
	readonly id: string;
	readonly name: string;
	readonly vendor?: string;
	readonly version?: string;
	readonly isDefault?: boolean;
	readonly isPreview?: boolean;
	/** Premium request multiplier, e.g. 1 or 0.33; undefined for included models. */
	readonly multiplier?: number;
}

export const AUTO_MODEL: CopilotModelInfo = { id: AUTO_MODEL_ID, name: 'Auto', vendor: 'Copilot picks the best model', isDefault: true };

/** Shown when the model list cannot be fetched (offline, signed out). */
export const FALLBACK_COPILOT_MODELS: readonly CopilotModelInfo[] = [AUTO_MODEL];

/** The subset of a `/models` entry this extension reads. */
interface ModelApiEntry {
	readonly id?: unknown;
	readonly name?: unknown;
	readonly vendor?: unknown;
	readonly version?: unknown;
	readonly preview?: unknown;
	readonly model_picker_enabled?: unknown;
	readonly is_chat_default?: unknown;
	readonly billing?: { readonly is_premium?: unknown; readonly multiplier?: unknown };
	readonly supported_endpoints?: unknown;
	readonly capabilities?: {
		readonly type?: unknown;
		readonly supports?: { readonly tool_calls?: unknown; readonly streaming?: unknown };
	};
}

/**
 * Keep only models that belong in a chat picker, the way VS Code's own picker does:
 * chat models (not completion/embedding models) that are enabled for the picker.
 * The agent needs tool calling, so models that declare no tool support are dropped too, and this
 * client only speaks `/chat/completions`, so models limited to other APIs (e.g. `/responses`) are dropped.
 */
export function parseChatModels(body: unknown): CopilotModelInfo[] {
	const list: unknown[] = Array.isArray(body)
		? body
		: (body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data) ? (body as { data: unknown[] }).data : []);

	const seen = new Set<string>();
	const models: CopilotModelInfo[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== 'object') {
			continue;
		}
		const entry = raw as ModelApiEntry;
		if (typeof entry.id !== 'string' || seen.has(entry.id)) {
			continue;
		}
		if (entry.capabilities?.type !== 'chat') {
			continue;
		}
		if (entry.model_picker_enabled === false) {
			continue;
		}
		if (entry.capabilities.supports && entry.capabilities.supports.tool_calls !== true) {
			continue;
		}
		if (Array.isArray(entry.supported_endpoints) && !entry.supported_endpoints.includes(CHAT_COMPLETIONS_ENDPOINT)) {
			continue;
		}
		seen.add(entry.id);
		const multiplier = entry.billing?.is_premium === true && typeof entry.billing.multiplier === 'number' ? entry.billing.multiplier : undefined;
		models.push({
			id: entry.id,
			name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
			vendor: typeof entry.vendor === 'string' ? entry.vendor : undefined,
			version: typeof entry.version === 'string' ? entry.version : undefined,
			isDefault: entry.is_chat_default === true,
			isPreview: entry.preview === true,
			multiplier,
		});
	}
	models.sort((a, b) => (a.vendor ?? '').localeCompare(b.vendor ?? '') || a.name.localeCompare(b.name));
	return models;
}

/** Auto first, then the chat models. */
export function withAutoModel(models: readonly CopilotModelInfo[]): CopilotModelInfo[] {
	return [AUTO_MODEL, ...models.filter(m => m.id !== AUTO_MODEL_ID)];
}

/**
 * Pick the model Auto should use: the first of the server's ranked `available_models`
 * that is a usable chat model here; otherwise the account's chat default.
 */
export function pickAutoModel(availableModels: readonly string[], chatModels: readonly CopilotModelInfo[]): string | undefined {
	if (chatModels.length === 0) {
		// Model list unknown (fetch failed): trust the server's ranking.
		return availableModels[0];
	}
	// Never pick a model outside the usable list (e.g. a /responses-only model).
	const usable = new Set(chatModels.map(m => m.id));
	return availableModels.find(id => usable.has(id))
		?? chatModels.find(m => m.isDefault)?.id
		?? chatModels[0].id;
}
