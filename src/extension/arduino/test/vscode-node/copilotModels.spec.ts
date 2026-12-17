/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest';
import { AUTO_MODEL_ID, parseChatModels, pickAutoModel, withAutoModel } from '../../services/common/copilotModels';

const chat = (id: string, extra: Record<string, unknown> = {}) => ({
	id, name: id.toUpperCase(), vendor: 'OpenAI', model_picker_enabled: true, is_chat_default: false,
	capabilities: { type: 'chat', supports: { tool_calls: true, streaming: true } }, ...extra,
});

describe('copilot model list', () => {
	it('keeps only picker-enabled, tool-capable chat models', () => {
		const models = parseChatModels({
			data: [
				chat('gpt-5'),
				chat('gpt-5'), // duplicate
				{ id: 'gpt-4o-copilot', capabilities: { type: 'completion' }, model_picker_enabled: true },
				{ id: 'text-embedding-3-small', capabilities: { type: 'embeddings' } },
				chat('gpt-4o-mini-hidden', { model_picker_enabled: false }),
				chat('o1-no-tools', { capabilities: { type: 'chat', supports: { tool_calls: false } } }),
				chat('claude-sonnet', { vendor: 'Anthropic', billing: { is_premium: true, multiplier: 1 }, preview: true, supported_endpoints: ['/chat/completions', '/v1/messages'] }),
				chat('gpt-5.3-codex', { supported_endpoints: ['/responses', 'ws:/responses'] }),
			],
		});
		expect(models.map(m => m.id)).toEqual(['claude-sonnet', 'gpt-5']);
		expect(models[0]).toMatchObject({ multiplier: 1, isPreview: true });
	});

	it('puts Auto first', () => {
		const list = withAutoModel(parseChatModels([chat('gpt-5')]));
		expect(list.map(m => m.id)).toEqual([AUTO_MODEL_ID, 'gpt-5']);
	});

	it('Auto picks the first ranked model that is a usable chat model', () => {
		const models = parseChatModels([chat('gpt-5'), chat('claude-sonnet', { is_chat_default: true })]);
		expect(pickAutoModel(['unknown-model', 'claude-sonnet', 'gpt-5'], models)).toBe('claude-sonnet');
		expect(pickAutoModel([], models)).toBe('claude-sonnet'); // account default when the session fails
		expect(pickAutoModel([], [])).toBeUndefined();
		// A ranked model this client cannot call (e.g. /responses-only) is skipped.
		const filtered = parseChatModels([chat('gpt-5.3-codex', { supported_endpoints: ['/responses'] }), chat('gpt-5')]);
		expect(pickAutoModel(['gpt-5.3-codex', 'gpt-5'], filtered)).toBe('gpt-5');
		expect(pickAutoModel(['gpt-5.3-codex'], filtered)).toBe('gpt-5');
		expect(pickAutoModel(['x'], [])).toBe('x');
	});
});
