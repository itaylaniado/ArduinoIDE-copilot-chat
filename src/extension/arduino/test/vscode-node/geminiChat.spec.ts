/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServer, type ClientRequest, type IncomingMessage, type RequestOptions, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let port = 0;
const auth = vi.hoisted(() => ({ token: undefined as string | undefined }));
const config = vi.hoisted(() => new Map<string, unknown>());

vi.mock('vscode', () => ({
	workspace: { getConfiguration: () => ({ get: (k: string) => config.get(k), update: async (k: string, v: unknown) => { config.set(k, v); } }) },
	ConfigurationTarget: { Global: 1 },
}));
vi.mock('../../auth/vscode-node/githubDeviceFlowAuth', () => ({
	GitHubDeviceFlowAuth: { getInstance: () => ({ getCurrentSession: () => undefined, readSavedToken: () => auth.token ? { token: auth.token } : undefined }) },
}));
// Send the services' https requests to a local fake Google server.
vi.mock('https', async () => {
	const http = await import('http');
	const request = (url: URL, options: RequestOptions, cb: (res: IncomingMessage) => void): ClientRequest =>
		http.request({ ...options, host: '127.0.0.1', port, path: url.pathname + url.search, headers: { ...options.headers, 'x-original-host': url.host } }, cb);
	return { default: { request }, request, get: request };
});

import { CancellationTokenSource } from '../../../../util/vs/base/common/cancellation';
import type { IVSCodeExtensionContext } from '../../../../platform/extContext/common/extensionContext';
import type { ChatMessageParam } from '../../services/common/chatMessages';
import { ChatStreamParser } from '../../services/common/chatStreamParser';
import { describeGeminiError, parseGeminiModels, toGeminiMessages, withoutExtraContent } from '../../services/common/geminiModels';
import { CopilotApiService } from '../../services/vscode-node/copilotApiService';
import { GeminiApiService } from '../../services/vscode-node/geminiApiService';
import { GeminiChatModelService } from '../../services/vscode-node/geminiChatModelService';

const sse = (...chunks: object[]) => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const delta = (d: object) => ({ choices: [{ delta: d }] });
const bytes = (s: string) => new TextEncoder().encode(s);
const signature = { google: { thought_signature: 'SIG' } };
const call = (id: string, extra?: Record<string, unknown>) => ({ id, type: 'function' as const, function: { name: 'compile', arguments: '{}' }, ...(extra ? { extra_content: extra } : {}) });
const MODELS = {
	models: [
		{ name: 'models/gemini-4-carbon', displayName: 'Gemini Carbon', supportedGenerationMethods: ['generateContent'] },
		{ name: 'models/gemini-4-hydrogen', displayName: 'Gemini Hydrogen', supportedGenerationMethods: ['generateContent'] },
		{ name: 'models/gemini-3.8-flash-tts', displayName: 'TTS', supportedGenerationMethods: ['generateContent'] },
		{ name: 'models/gemini-embedding-2', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
	],
};

describe('ChatStreamParser', () => {
	it('keeps Hebrew intact when a letter is split between network chunks', () => {
		const data = bytes(sse(delta({ content: 'שלום' })));
		let text = '';
		const parser = new ChatStreamParser(t => text += t);
		for (const byte of data) {
			parser.push(Uint8Array.of(byte));
		}
		expect(text).toBe('שלום');
		expect(parser.end().content).toBe('שלום');
	});

	it('joins argument fragments and keeps the thought signature', () => {
		const parser = new ChatStreamParser(() => { });
		parser.push(bytes(sse(
			delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'edit', arguments: '{"x"' }, extra_content: signature }] }),
			delta({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] })
		)));
		expect(parser.end().toolCalls).toEqual([{ id: 'a', type: 'function', function: { name: 'edit', arguments: '{"x":1}' }, extra_content: signature }]);
	});

	it.each([[undefined], [0]])('separates parallel calls when every index is %s', index => {
		const parser = new ChatStreamParser(() => { });
		parser.push(bytes(sse(delta({ tool_calls: [{ index, id: 'a', function: { name: 'one', arguments: '{}' } }, { index, id: 'b', function: { name: 'two', arguments: '{}' } }] }))));
		expect(parser.end().toolCalls?.map(c => c.function.name)).toEqual(['one', 'two']);
	});
});

describe('Gemini helpers', () => {
	it('lists only chat models, a free-tier one first', () => {
		expect(parseGeminiModels(MODELS).map(m => m.id)).toEqual(['gemini-key:gemini-4-hydrogen', 'gemini-key:gemini-4-carbon']);
		expect(parseGeminiModels({})).toEqual([]);
	});

	it('keeps real signatures and marks tool calls made by another model', () => {
		const own: ChatMessageParam = { role: 'assistant', content: null, tool_calls: [call('a', signature), call('b')] };
		const foreign: ChatMessageParam = { role: 'assistant', content: null, tool_calls: [call('c')] };
		const [first, second] = toGeminiMessages([own, foreign]);
		expect(first).toEqual(own);
		expect(second).toMatchObject({ tool_calls: [{ extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } } }] });
		expect(withoutExtraContent([own])).toEqual([{ role: 'assistant', content: null, tool_calls: [call('a'), call('b')] }]);
	});

	it('explains errors, including the array form the chat endpoint returns', () => {
		expect(describeGeminiError(400, '[{"error":{"code":400,"message":"Please pass a valid API key"}}]')).toContain('did not accept your API key');
		expect(describeGeminiError(429, '{"error":{"message":"Quota exceeded"}}')).toContain('usage limit');
		expect(describeGeminiError(400, '{"error":{"message":"Bad schema"}}')).toContain('Bad schema');
		expect(describeGeminiError(502, '<html>')).toContain('overloaded');
		expect(describeGeminiError(503, '[{"error":{"message":"High demand"}}]')).toMatch(/503[^]*High demand/);
	});
});

class FastRetryGemini extends GeminiApiService {
	protected override readonly _retryDelaysMs: readonly number[] = [1, 1, 1];
}

describe('Gemini chat', () => {
	let server: Server;
	let requests: { url: string; headers: IncomingMessage['headers']; body: string }[];
	let respond: (url: string) => { status?: number; body: string };
	let secrets: Map<string, string>;
	let gemini: GeminiApiService;

	beforeEach(async () => {
		requests = [];
		secrets = new Map();
		config.clear();
		auth.token = undefined;
		respond = url => ({ body: url.includes('/models') ? JSON.stringify(MODELS) : sse(delta({ content: 'היי' })) });
		server = createServer((req, res) => {
			let body = '';
			req.on('data', c => body += c);
			req.on('end', () => {
				requests.push({ url: req.url!, headers: req.headers, body });
				const r = respond(req.url!);
				res.writeHead(r.status ?? 200).end(r.body);
			});
		});
		await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
		port = (server.address() as AddressInfo).port;
		const context = { secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } } };
		gemini = new FastRetryGemini(context as unknown as IVSCodeExtensionContext);
	});
	afterEach(() => {
		gemini.dispose();
		server.close();
	});

	it('stores a working key and never puts it in a URL', async () => {
		const models = await gemini.setKey('  secret-key \n');
		expect(models[0].name).toBe('Gemini Hydrogen');
		expect([...secrets.values()]).toEqual(['secret-key']);
		await gemini.streamChat([{ role: 'user', content: 'hi' }], () => { }, undefined, models[0].id);
		expect(requests.every(r => r.headers['x-original-host'] === 'generativelanguage.googleapis.com' && !r.url.includes('secret-key'))).toBe(true);
		expect(requests[1].url).toBe('/v1beta/openai/chat/completions');
		expect(requests[1].headers.authorization).toBe('Bearer secret-key');
		expect(JSON.parse(requests[1].body).model).toBe('gemini-4-hydrogen');
	});

	it('does not store a rejected key', async () => {
		respond = () => ({ status: 400, body: '{"error":{"message":"API key not valid."}}' });
		await expect(gemini.setKey('bad')).rejects.toThrow('did not accept your API key');
		expect(secrets.size).toBe(0);
	});

	it('uses Gemini when it is selected, even while signed in to Copilot', async () => {
		auth.token = 'github-token';
		const models = await gemini.setKey('k');
		const chat = new CopilotApiService(gemini);
		await chat.setSelectedModel(models[1].id);
		let text = '';
		await chat.streamChatWithTools([{ role: 'user', content: 'hi' }], t => text += t);
		expect(text).toBe('היי');
		expect(JSON.parse(requests.at(-1)!.body).model).toBe('gemini-4-carbon');
		expect(requests.some(r => JSON.stringify(r).includes('github-token'))).toBe(false);
	});

	it('uses Gemini for Auto when there is a key but no GitHub sign-in', async () => {
		await gemini.setKey('k');
		const chat = new CopilotApiService(gemini);
		expect((await chat.getAvailableModels()).map(m => m.id)).toEqual(['gemini-key:gemini-4-hydrogen', 'gemini-key:gemini-4-carbon']);
		await chat.streamChatWithTools([{ role: 'user', content: 'hi' }], () => { });
		expect(chat.lastResolvedModel).toBe('gemini-key:gemini-4-hydrogen');
	});

	it('keeps Copilot as the default without a key', async () => {
		const chat = new CopilotApiService(gemini);
		await expect(chat.streamChatWithTools([{ role: 'user', content: 'hi' }], () => { })).rejects.toThrow('Not authenticated with GitHub Copilot');
		expect(requests).toEqual([]);
	});

	describe('student package (Gemini only)', () => {
		it('has no account, and asks for a key instead of contacting anyone', async () => {
			auth.token = 'github-token';
			const chat = new GeminiChatModelService(gemini);
			expect('account' in chat).toBe(false);
			expect(await chat.getAvailableModels()).toEqual([]);
			await expect(chat.streamChatWithTools([{ role: 'user', content: 'hi' }], () => { })).rejects.toThrow('No Gemini API key is saved');
			expect(requests).toEqual([]);
		});

		it.each(['auto', 'gpt-4o'])('uses the default Gemini model when the setting holds "%s"', async saved => {
			config.set('model', saved);
			await gemini.setKey('k');
			const chat = new GeminiChatModelService(gemini);
			let text = '';
			await chat.streamChatWithTools([{ role: 'user', content: 'hi' }], t => text += t, undefined, chat.getSelectedModel());
			expect(text).toBe('היי');
			expect(chat.lastResolvedModel).toBe('gemini-key:gemini-4-hydrogen');
			await chat.getAvailableModels();
			expect(chat.getSelectedModel()).toBe('gemini-key:gemini-4-hydrogen');
			expect(new Set(requests.map(r => r.headers['x-original-host']))).toEqual(new Set(['generativelanguage.googleapis.com']));
		});

		it('keeps the model the student picked', async () => {
			const models = await gemini.setKey('k');
			const chat = new GeminiChatModelService(gemini);
			await chat.getAvailableModels();
			await chat.setSelectedModel(models[1].id);
			await chat.streamChatWithTools([{ role: 'user', content: 'hi' }], () => { });
			expect(JSON.parse(requests.at(-1)!.body).model).toBe('gemini-4-carbon');
		});
	});

	it('reports quota errors, empty answers and errors inside the stream', async () => {
		const [model] = await gemini.setKey('k');
		const ask = () => gemini.streamChat([{ role: 'user', content: 'hi' }], () => { }, undefined, model.id);
		respond = () => ({ status: 429, body: '[{"error":{"message":"Quota exceeded"}}]' });
		await expect(ask()).rejects.toThrow('usage limit');
		respond = () => ({ body: sse(delta({})) });
		await expect(ask()).rejects.toThrow('empty answer');
		respond = () => ({ body: sse({ error: { message: 'boom' } }) });
		await expect(ask()).rejects.toThrow('boom');
	});

	it.each([
		['a server error', { status: 503, body: '[{"error":{"code":503,"message":"High demand"}}]' }],
		['an error at the start of the stream', { body: sse({ error: { code: 503, message: 'High demand' } }) }],
	])('asks again by itself after %s', async (_name, failure) => {
		const [model] = await gemini.setKey('k');
		let failures = 2;
		respond = () => failures-- > 0 ? failure : { body: sse(delta({ content: 'היי' })) };
		let text = '';
		await gemini.streamChat([{ role: 'user', content: 'hi' }], t => text += t, undefined, model.id);
		expect(text).toBe('היי');
		expect(requests).toHaveLength(1 + 3);
	});

	it('gives up after a few tries, and does not retry other errors or a partly shown answer', async () => {
		const [model] = await gemini.setKey('k');
		const ask = async () => {
			requests = [];
			await expect(gemini.streamChat([{ role: 'user', content: 'hi' }], () => { }, undefined, model.id)).rejects.toThrow();
			return requests.length;
		};
		respond = () => ({ status: 503, body: '' });
		expect(await ask()).toBe(4);
		respond = () => ({ status: 429, body: '' });
		expect(await ask()).toBe(1);
		respond = () => ({ body: sse(delta({ content: 'Hel' }), { error: { code: 503, message: 'High demand' } }) });
		expect(await ask()).toBe(1);
	});

	it('can be stopped while waiting to ask again', async () => {
		const [model] = await gemini.setKey('k');
		const cts = new CancellationTokenSource();
		respond = () => {
			setTimeout(() => cts.cancel(), 50);
			return { status: 503, body: '' };
		};
		Object.assign(gemini, { _retryDelaysMs: [60_000] });
		await expect(gemini.streamChat([{ role: 'user', content: 'hi' }], () => { }, undefined, model.id, cts.token)).rejects.toMatchObject({ name: 'Canceled' });
		expect(requests).toHaveLength(2);
	});

	it('stops when the student presses Stop', async () => {
		const [model] = await gemini.setKey('k');
		const cts = new CancellationTokenSource();
		cts.cancel();
		await expect(gemini.streamChat([{ role: 'user', content: 'hi' }], () => { }, undefined, model.id, cts.token)).rejects.toMatchObject({ name: 'Canceled' });
		expect(requests).toHaveLength(1);
	});
});
